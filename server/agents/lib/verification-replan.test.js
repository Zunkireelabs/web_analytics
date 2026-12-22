import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { planReplan, applyReplan, rollbackReplan, liveProbe, autoReplan } from './verification-replan.js';

const site = (extra = {}) => ({ id: 7, website_domain: 'example.com', url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}/', ...extra } } } });
const row = (id, file, title = `Post number ${id} about something`) => ({
  id, site_id: 7, draft_id: 100 + id, generator_id: 'blog-outline', outcome: 'unverifiable', method: 'unverifiable', page_url: null,
  draft_status: 'implemented', action_type: 'blog-outline', target_file_path: file, content: { title, appliedFiles: [] }, input: {},
});
const dbWith = (rows) => ({ query: async () => ({ rows }) });
const live = async () => ({ ok: true });

describe('planReplan', () => {
  test('derives file, folder, URL and title needle per row; holds rows outside the folder, not live, or excluded', async () => {
    const rows = [row(1, 'src/blog/a-post.md'), row(2, 'docs/b-post.md'), row(3, 'src/blog/c-post.md'), row(4, 'src/blog/d-post.md')];
    const probe = async (url) => (url.endsWith('/c-post/') ? { ok: false, reason: 'page answers HTTP 404' } : { ok: true });
    const plan = await planReplan(7, { db: dbWith(rows), getSite: async () => site(), probe, excludeIds: [4] });
    assert.deepEqual(plan.eligible.map((e) => [e.id, e.file, e.dir, e.url, e.needle]), [[1, 'src/blog/a-post.md', 'src/blog', 'https://example.com/blog/a-post/', 'Post number 1 about something']]);
    assert.deepEqual(plan.held.map((h) => [h.id, h.reason.replace(/ \(or is not.*$/, '').replace(/: no public URL$/, '')]), [[2, 'file is not inside the configured folder "src/blog/"'], [3, 'page answers HTTP 404'], [4, 'excluded by the operator']]);
    assert.equal(plan.candidates, 4);
  });
  test('refuses a site with no urlPattern, and caps one run at maxRows', async () => {
    await assert.rejects(planReplan(7, { db: dbWith([]), getSite: async () => site({ urlPattern: undefined }), probe: live }), /no newContentTargets\["blog-outline"\]\.urlPattern/);
    const rows = [row(1, 'src/blog/a.md'), row(2, 'src/blog/b.md'), row(3, 'src/blog/c.md')];
    const plan = await planReplan(7, { db: dbWith(rows), getSite: async () => site(), probe: live, maxRows: 2 });
    assert.deepEqual([plan.eligible.length, plan.deferredByBatchLimit], [2, 1]);
  });
});

describe('liveProbe', () => {
  const html = '<html><title>Post number 1 about something</title></html>';
  test('ok only when the page answers 200 AND carries the needle', async () => {
    const f = (status, body) => async () => ({ ok: status === 200, status, text: async () => body });
    assert.equal((await liveProbe('https://x/', { needle: 'Post number 1 about something' }, { fetchImpl: f(200, html) })).ok, true);
    assert.match((await liveProbe('https://x/', { needle: 'Post number 1 about something' }, { fetchImpl: f(404, '') })).reason, /HTTP 404/);
    assert.match((await liveProbe('https://x/', { needle: 'Another title entirely' }, { fetchImpl: f(200, html) })).reason, /does not contain/);
    assert.match((await liveProbe('https://x/', {}, { fetchImpl: async () => { throw new Error('boom'); } })).reason, /boom/);
  });
});

// A scripted client: records every statement, answers the locking SELECT, counts UPDATE rows.
function fakeDb(lockedRows, { updateRowCount = 1, inFlight = [] } = {}) {
  const log = [];
  const client = {
    async query(sql, params) {
      const s = sql.trim().split(/\s+/)[0].toUpperCase();
      log.push({ s, sql, params });
      if (s === 'SELECT' && /pg_advisory_xact_lock/.test(sql)) return { rows: [] };
      if (s === 'SELECT' && /LIMIT 5/.test(sql)) return { rows: inFlight };
      if (s === 'SELECT') return { rows: lockedRows };
      if (s === 'UPDATE') return { rowCount: updateRowCount };
      return { rows: [], rowCount: 0 };
    },
    release() { log.push({ s: 'RELEASE' }); },
  };
  return { log, db: { query: async () => ({ rows: lockedRows.map((r) => ({ ...r, draft_status: 'implemented', action_type: 'blog-outline', target_file_path: `src/blog/p${r.id}.md`, content: { title: `Post number ${r.id} about something` }, input: {} })) }), connect: async () => client } };
}
const locked = (id) => ({ id, draft_id: 100 + id, method: 'unverifiable', outcome: 'unverifiable', page_url: null, expected: null, evidence: { reason: 'x' }, verify_after: 't', checked_at: 'c', attempts: 1 });

describe('applyReplan transaction', () => {
  test('dry run runs the statements and ROLLBACKs; apply COMMITs; each UPDATE is pinned and snapshots the previous values', async () => {
    const a = fakeDb([locked(1), locked(2)]);
    const dry = await applyReplan(7, { db: a.db, getSite: async () => site(), probe: live, dryRun: true });
    assert.deepEqual([dry.written, dry.wouldWrite], [0, 2]);
    assert.deepEqual(a.log.map((l) => l.s), ['BEGIN', 'SELECT', 'SELECT', 'SELECT', 'UPDATE', 'UPDATE', 'ROLLBACK', 'RELEASE']);
    const b = fakeDb([locked(1), locked(2)]);
    const run = await applyReplan(7, { db: b.db, getSite: async () => site(), probe: live, dryRun: false, by: 'tester', runId: 'run-1' });
    assert.equal(run.written, 2);
    assert.deepEqual(b.log.map((l) => l.s), ['BEGIN', 'SELECT', 'SELECT', 'SELECT', 'UPDATE', 'UPDATE', 'COMMIT', 'RELEASE']);
    const upd = b.log.find((l) => l.s === 'UPDATE');
    assert.match(upd.sql, /WHERE id = \$1 AND site_id = \$5 AND draft_id = \$6 AND outcome = \$7 AND method = \$8/);
    assert.doesNotMatch(upd.sql, /INSERT/i);
    const ev = JSON.parse(upd.params[3]);
    assert.deepEqual([ev.replan.runId, ev.replan.by, ev.replan.previous.outcome, ev.replan.previous.evidence], ['run-1', 'tester', 'unverifiable', { reason: 'x' }]);
    assert.equal(upd.params[1], 'https://example.com/blog/p1/');
    assert.deepEqual(JSON.parse(upd.params[2]), { needle: 'Post number 1 about something' });
  });
  test('drift (a planned row is no longer unverifiable) or a wrong row count rolls everything back', async () => {
    const a = fakeDb([locked(1)]);
    a.db.query = async () => ({ rows: [locked(1), locked(2)].map((r) => ({ ...r, draft_status: 'implemented', action_type: 'blog-outline', target_file_path: `src/blog/p${r.id}.md`, content: { title: `Post number ${r.id} about something` }, input: {} })) });
    await assert.rejects(applyReplan(7, { db: a.db, getSite: async () => site(), probe: live, dryRun: false }), /drift/);
    assert.deepEqual(a.log.map((l) => l.s), ['BEGIN', 'SELECT', 'SELECT', 'SELECT', 'ROLLBACK', 'RELEASE']);
    const b = fakeDb([locked(1)], { updateRowCount: 0 });
    await assert.rejects(applyReplan(7, { db: b.db, getSite: async () => site(), probe: live, dryRun: false }), /not updated exactly once/);
    assert.ok(b.log.some((l) => l.s === 'ROLLBACK') && !b.log.some((l) => l.s === 'COMMIT'));
  });
  test('an apply is refused while any site still has re-planned rows waiting for the worker; a dry run only reports them', async () => {
    const a = fakeDb([locked(1)], { inFlight: [{ id: 99, site_id: 8871 }] });
    await assert.rejects(applyReplan(7, { db: a.db, getSite: async () => site(), probe: live, dryRun: false }), /in flight.*site 8871.*nothing written/);
    assert.equal(a.log.at(-2).s, 'ROLLBACK');
    assert.ok(!a.log.some((l) => l.s === 'UPDATE' || l.s === 'COMMIT'));
    const dry = await applyReplan(7, { db: a.db, getSite: async () => site(), probe: live, dryRun: true });
    assert.deepEqual([dry.wouldWrite, dry.inFlight.length], [1, 1]);
  });

  test('nothing eligible opens no transaction (idempotent second run)', async () => {
    const a = fakeDb([]);
    const r = await applyReplan(7, { db: a.db, getSite: async () => site(), probe: live, dryRun: false });
    assert.deepEqual([r.written, a.log.length], [0, 0]);
  });
});

describe('rollbackReplan', () => {
  const marked = (id, outcome) => ({ id, outcome, method: 'page-content', evidence: { replan: { runId: 'run-1', previous: { method: 'unverifiable', page_url: null, expected: null, outcome: 'unverifiable', evidence: { reason: 'x' }, verify_after: 't', checked_at: 'c', attempts: 1 } } } });
  test('restores only rows still pending; a row the worker already checked is reported, never touched', async () => {
    const a = fakeDb([marked(1, 'pending'), marked(2, 'verified-fixed')]);
    const r = await rollbackReplan(7, 'run-1', { db: a.db, dryRun: false });
    assert.deepEqual([r.restored, r.notRestored.map((n) => n.id)], [[1], [2]]);
    assert.equal(a.log.filter((l) => l.s === 'UPDATE').length, 1);
    assert.match(a.log.find((l) => l.s === 'UPDATE').sql, /outcome = 'pending' AND evidence->'replan'->>'runId' = \$11/);
    assert.ok(a.log.some((l) => l.s === 'COMMIT'));
  });
});

describe('automatic re-plan', () => {
  test('re-queues a still-present blog judged on a body excerpt, holds one already judged on its title', async () => {
    const still = (id, needle) => ({ ...row(id, `src/blog/p${id}.md`), outcome: 'still-present', method: 'page-content', expected: { needle } });
    const plan = await planReplan(7, { db: dbWith([still(1, 'a testimonial from the page template'), still(2, 'Post number 2 about something')]), getSite: async () => site(), probe: live });
    assert.deepEqual([plan.eligible.map((e) => e.id), plan.held.map((h) => h.id)], [[1], [2]]);
  });
  test('writes for one site per pass and stops while a batch is still unchecked', async () => {
    const db = { query: async () => ({ rows: [{ site_id: 1 }, { site_id: 2 }, { site_id: 3 }] }) };
    const seen = [];
    const apply = async (id) => { seen.push(id); return { written: id === 2 ? 4 : 0, runId: 'r' }; };
    assert.deepEqual(await autoReplan({ db, apply }), { siteId: 2, written: 4, runId: 'r' });
    assert.deepEqual(seen, [1, 2]);
    assert.equal(await autoReplan({ db, apply: async () => { throw new Error('in flight: 1+ rows'); } }), null);
  });
});
