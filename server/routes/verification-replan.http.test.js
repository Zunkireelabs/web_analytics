// Opt-in HTTP test of the two re-plan routes in routes/clients.js, with the REAL router, the REAL auth middleware and a REAL database.
// REPLAN_PG_URL must point at the LOCAL container (localhost:55432); it refuses anything else. It creates its own sites, users, drafts and rows and deletes them afterwards.
// Only the session (a header picks the user) and the live-page fetch (example.test) are stubbed.
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const url = process.env.REPLAN_PG_URL;
const skip = !url || !/@(localhost|127\.0\.0\.1):55432\//.test(url) ? 'set REPLAN_PG_URL to the local sr-local-pg (localhost:55432)' : false;

const tag = `rp${Date.now()}`;
const created = { sites: [], users: [] };
let pool; let server; let base; let realFetch;
let S; let T; let U; let C; let C2; // S,T,U: client sites; C: company (internal) site; C2: another site that is NOT the company
let admin; let nonCompanyAdmin; let tenantAdmin;
let onProbe = () => {};

const map = { newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}/' } } };

async function mkSite(label) {
  const { rows: [s] } = await pool.query(`INSERT INTO sites (name, website_domain, url_file_map) VALUES ($1, 'example.test', $2) RETURNING id`, [`${tag}-${label}`, JSON.stringify(map)]);
  created.sites.push(s.id);
  return s.id;
}
async function mkUser(label, role, siteId) {
  const { rows: [u] } = await pool.query(`INSERT INTO users (email, password_hash, role, site_id) VALUES ($1, 'x', $2, $3) RETURNING id`, [`${tag}-${label}@example.test`, role, siteId]);
  created.users.push(u.id);
  return u.id;
}
// One merged post: a draft and its 'unverifiable' verification row (the shape the re-plan selects).
async function mkPost(siteId, slug, file = `src/blog/${slug}.md`) {
  const { rows: [d] } = await pool.query(
    `INSERT INTO drafts (site_id, action_type, status, source, input, content, target_file_path) VALUES ($1, 'blog-outline', 'implemented', 'test', '{}', $2, $3) RETURNING id`,
    [siteId, JSON.stringify({ title: `A fine post called ${slug}`, appliedFiles: [] }), file]);
  const { rows: [v] } = await pool.query(
    `INSERT INTO fix_verifications (site_id, finding_id, draft_id, generator_id, verify_after, outcome, method, evidence, attempts) VALUES ($1, $2, $3, 'blog-outline', now(), 'unverifiable', 'unverifiable', '{"reason":"no url"}', 1) RETURNING id`,
    [siteId, `f-${tag}-${slug}`, d.id]);
  return v.id;
}
// What the worker does on its pass: the row leaves 'pending' and its evidence (with the replan marker) is replaced.
const settle = () => pool.query(`UPDATE fix_verifications SET outcome = 'verified-fixed', evidence = '{"live":true}' WHERE site_id = ANY($1) AND outcome = 'pending' AND evidence->'replan' IS NOT NULL`, [created.sites]);
const rowsOf = async (siteId) => (await pool.query(`SELECT id, outcome, method, page_url, expected, evidence, attempts, verify_after, checked_at FROM fix_verifications WHERE site_id = $1 ORDER BY id`, [siteId])).rows;
const auditOf = async (siteId, action) => (await pool.query(`SELECT * FROM audit_log WHERE tenant_site_id = $1 AND ($2::text IS NULL OR action = $2) ORDER BY id`, [siteId, action ?? null])).rows;

async function call(path, { user, body, method = 'POST' } = {}) {
  const r = await realFetch(base + path, { method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': String(user.id) + ':' + String(user.site) } : {}) }, body: body === undefined ? '{}' : JSON.stringify(body) });
  const text = await r.text();
  let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
}
const replan = (siteId, opts) => call(`/api/internal/clients/${siteId}/verification-replan`, opts);
const rollback = (siteId, runId, opts) => call(`/api/internal/clients/${siteId}/verification-replan/${runId}/rollback`, opts);

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = url; process.env.DB_SSL = 'off';
  const pg = (await import('pg')).default;
  pool = new pg.Pool({ connectionString: url });
  C = await mkSite('company'); C2 = await mkSite('not-company');
  process.env.COMPANY_SITE_ID = String(C);
  S = await mkSite('S'); T = await mkSite('T'); U = await mkSite('U');
  admin = { id: await mkUser('admin', 'platform_admin', C), site: C };
  nonCompanyAdmin = { id: await mkUser('padmin2', 'platform_admin', C2), site: C2 };
  tenantAdmin = { id: await mkUser('tenant', 'tenant_admin', S), site: S };

  // The live site, as the probe sees it: every page answers 200 with its title, except a slug containing "gone" (404). onProbe lets a test act at the moment of the probe.
  realFetch = globalThis.fetch;
  globalThis.fetch = async (u, opts) => {
    if (!String(u).startsWith('https://example.test/')) return realFetch(u, opts);
    onProbe(String(u));
    const slug = new URL(u).pathname.split('/').filter(Boolean).pop();
    if (slug.includes('gone')) return new Response('not found', { status: 404 });
    return new Response(`<html><head><title>A fine post called ${slug}</title></head></html>`, { status: 200 });
  };

  const router = (await import('./clients.js')).default;
  const app = express();
  app.use(express.json());
  // A header stands in for the login session; requireAuth and requirePlatformRole below are the real ones.
  app.use((req, _res, next) => { const h = req.get('x-test-user'); if (h) { const [userId, siteId] = h.split(':').map(Number); req.session = { userId, siteId, homeSiteId: siteId, save: (cb) => cb() }; } next(); });
  app.use('/api', router);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  globalThis.fetch = realFetch;
  server?.close();
  await pool.query(`DELETE FROM audit_log WHERE tenant_site_id = ANY($1)`, [created.sites]).catch(() => {});
  await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [created.users]);
  await pool.query(`DELETE FROM sites WHERE id = ANY($1)`, [created.sites]);
  await pool.end();
  (await import('../db.js')).pool.end().catch(() => {});
});

test('authorization: no session 401; tenant admin and a non-company platform admin get 404; nothing is read or written', { skip }, async () => {
  const id1 = await mkPost(S, 'auth-one');
  const before1 = await rowsOf(S);
  for (const who of [undefined, tenantAdmin, nonCompanyAdmin]) {
    for (const body of [{}, { apply: true }]) {
      const a = await replan(S, { user: who, body });
      const b = await rollback(S, 'any-run', { user: who, body });
      const want = who ? 404 : 401;
      assert.deepEqual([a.status, b.status], [want, want], `who=${who?.id}`);
      assert.ok(!/eligible|restored|wouldWrite/.test(a.text + b.text), 'no report in a refusal');
    }
  }
  assert.deepEqual(await rowsOf(S), before1, 'nothing written');
  assert.equal((await auditOf(S)).length, 0, 'a refused call is not a re-plan event');
  // a disabled platform admin is refused too
  await pool.query(`UPDATE users SET status = 'disabled' WHERE id = $1`, [admin.id]);
  assert.equal((await replan(S, { user: admin, body: { apply: true } })).status, 403);
  await pool.query(`UPDATE users SET status = 'active' WHERE id = $1`, [admin.id]);
  assert.equal((await rowsOf(S))[0].id, id1);
});

test('input checks: unknown site 404, non-numeric id 400; a body cannot name another site', { skip }, async () => {
  assert.equal((await replan(999999999, { user: admin })).status, 404);
  assert.equal((await rollback(999999999, 'r', { user: admin })).status, 404);
  assert.equal((await replan('abc', { user: admin })).status, 400);
  assert.equal((await rollback('abc', 'r', { user: admin })).status, 400);
  await mkPost(T, 't-body-ignored');
  const tBefore = await rowsOf(T);
  const r = await replan(S, { user: admin, body: { apply: true, siteId: T, siteIds: [S, T], site_id: T } });
  assert.equal(r.status, 200);
  assert.equal(r.json.siteId, S);
  assert.deepEqual(await rowsOf(T), tBefore, 'the other site is untouched whatever the body says');
  await rollback(S, r.json.runId, { user: admin, body: { apply: true } });
});

test('dry run is the default: only a literal true applies; nothing is written; the audit row says wouldWrite', { skip }, async () => {
  const before1 = await rowsOf(S);
  for (const body of [{}, { apply: 'true' }, { apply: 1 }, { apply: false }, { apply: null }, { dryRun: false }]) {
    const r = await replan(S, { user: admin, body });
    assert.equal(r.status, 200, JSON.stringify(body));
    assert.equal(r.json.dryRun, true, JSON.stringify(body));
    assert.equal(r.json.written, 0);
    assert.ok(r.json.wouldWrite >= 1);
  }
  assert.deepEqual(await rowsOf(S), before1, 'six dry runs wrote nothing');
  const a = await auditOf(S, 'verification.replan_dry_run');
  assert.equal(a.length, 6);
  assert.equal(a[0].success, true);
  assert.equal(a[0].actor_id, admin.id);
  assert.equal(a[0].metadata.wouldWrite, before1.length);
  assert.equal(a[0].metadata.written, 0);
});

test('apply, audit row, idempotent re-apply, wrong-site rollback, dry-run rollback, real rollback, second rollback', { skip }, async () => {
  await settle();
  const sOnly = await mkSite('S2'); // a fresh site so row ids are known
  const ids = [await mkPost(sOnly, 'ap-one'), await mkPost(sOnly, 'ap-two'), await mkPost(sOnly, 'ap-gone'), await mkPost(sOnly, 'ap-out', 'docs/ap-out.md')];
  const original = await rowsOf(sOnly);
  const run = await replan(sOnly, { user: admin, body: { apply: true } });
  assert.equal(run.status, 200);
  assert.deepEqual([run.json.written, run.json.eligible.map((e) => e.id)], [2, [ids[0], ids[1]]]);
  assert.deepEqual(run.json.held.map((h) => h.id).sort(), [ids[2], ids[3]].sort(), 'a 404 page and a file outside the folder are held');
  const after1 = await rowsOf(sOnly);
  assert.deepEqual(after1.map((r) => r.outcome), ['pending', 'pending', 'unverifiable', 'unverifiable']);
  assert.equal(after1[0].page_url, 'https://example.test/blog/ap-one/');
  assert.equal(after1[0].evidence.replan.runId, run.json.runId);
  assert.equal(after1[0].evidence.replan.by, `user:${admin.id}`);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM fix_verifications WHERE site_id = $1`, [sOnly])).rows[0].n, 4, 'no row inserted');

  const au = (await auditOf(sOnly, 'verification.replan_applied'))[0];
  assert.deepEqual([au.success, au.actor_id, au.target_id, au.metadata.runId, au.metadata.written, au.metadata.rowIds], [true, admin.id, String(sOnly), run.json.runId, 2, [ids[0], ids[1]]]);

  const again = await replan(sOnly, { user: admin, body: { apply: true } });
  assert.deepEqual([again.status, again.json.written, again.json.eligible.length], [200, 0, 0], 'second apply writes nothing');
  assert.deepEqual(await rowsOf(sOnly), after1);

  // wrong site: the run belongs to sOnly, so the same run id through another site restores nothing
  const wrong = await rollback(T, run.json.runId, { user: admin, body: { apply: true } });
  assert.deepEqual([wrong.status, wrong.json.restored], [200, []]);
  assert.deepEqual(await rowsOf(sOnly), after1, 'rolling back through another site changed nothing');

  const dryRb = await rollback(sOnly, run.json.runId, { user: admin });
  assert.deepEqual([dryRb.json.dryRun, dryRb.json.restored], [true, [ids[0], ids[1]]]);
  assert.deepEqual(await rowsOf(sOnly), after1, 'a rollback dry run changed nothing');
  assert.equal((await auditOf(sOnly, 'verification.replan_rollback_dry_run')).length, 1);

  // the worker checked one row in the meantime: it is not restored, the other is
  await pool.query(`UPDATE fix_verifications SET outcome = 'verified-fixed', evidence = '{"live":true}' WHERE id = $1`, [ids[1]]);
  const rb = await rollback(sOnly, run.json.runId, { user: admin, body: { apply: true } });
  assert.deepEqual([rb.json.restored, rb.json.notRestored], [[ids[0]], []], 'a checked row has lost its marker: it is not even listed');
  const after2 = await rowsOf(sOnly);
  assert.deepEqual(after2[0], original[0], 'restored row is byte-for-byte what it was');
  assert.equal(after2[1].outcome, 'verified-fixed', 'a checked row is left as the worker left it');
  const ra = (await auditOf(sOnly, 'verification.replan_rolled_back'))[0];
  assert.deepEqual([ra.success, ra.metadata.restored, ra.metadata.notRestored], [true, [ids[0]], []]);
  assert.deepEqual((await rollback(sOnly, run.json.runId, { user: admin, body: { apply: true } })).json.restored, [], 'second rollback restores nothing');
});

test('stale rows: a row the worker moved between plan and write aborts the whole run (409 drift, nothing written, failure audited)', { skip }, async () => {
  await settle();
  const site = await mkSite('stale');
  const ids = [await mkPost(site, 'st-one'), await mkPost(site, 'st-two'), await mkPost(site, 'st-three')];
  const before1 = await rowsOf(site);
  // at the moment the LAST page is probed, another process finishes row 1
  onProbe = (u) => { if (u.includes('st-three')) pool.query(`UPDATE fix_verifications SET outcome = 'verified-fixed' WHERE id = $1`, [ids[0]]).catch(() => {}); };
  await pool.query('SELECT 1');
  const r = await replan(site, { user: admin, body: { apply: true } });
  onProbe = () => {};
  assert.equal(r.status, 409);
  assert.match(r.json.error, /drift.*nothing written/);
  const now = await rowsOf(site);
  assert.deepEqual(now.map((x) => x.outcome), ['verified-fixed', 'unverifiable', 'unverifiable'], 'only the other process changed anything');
  assert.deepEqual(now.slice(1), before1.slice(1), 'rows 2 and 3 were not re-planned');
  assert.equal((await auditOf(site, 'verification.replan_applied')).filter((a) => a.success).length, 0);
  const failed = (await auditOf(site, 'verification.replan_applied')).filter((a) => !a.success);
  assert.equal(failed.length, 1);
  assert.match(failed[0].error_message, /drift/);
  // a row that is no longer unverifiable is simply not selected next time
  const next = await replan(site, { user: admin, body: { apply: true } });
  assert.deepEqual([next.status, next.json.written, next.json.eligible.map((e) => e.id)], [200, 2, [ids[1], ids[2]]]);
  // a stale rollback: unknown run id restores nothing and writes nothing
  assert.deepEqual((await rollback(site, 'no-such-run', { user: admin, body: { apply: true } })).json, { runId: 'no-such-run', siteId: site, dryRun: false, restored: [], notRestored: [] });
});

test('transaction rollback: a failure on the 2nd UPDATE leaves every row as it was (500, failure audited), then the same call succeeds once the fault is gone', { skip }, async () => {
  await settle();
  const site = await mkSite('boom');
  await mkPost(site, 'bm-one'); await mkPost(site, 'bm-boom'); await mkPost(site, 'bm-three');
  const before1 = await rowsOf(site);
  await pool.query(`CREATE OR REPLACE FUNCTION ${tag}_boom() RETURNS trigger AS $$ BEGIN IF NEW.page_url LIKE '%bm-boom%' THEN RAISE EXCEPTION 'injected failure'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
  await pool.query(`CREATE TRIGGER ${tag}_boom BEFORE UPDATE ON fix_verifications FOR EACH ROW EXECUTE FUNCTION ${tag}_boom()`);
  try {
    const r = await replan(site, { user: admin, body: { apply: true } });
    assert.equal(r.status, 500);
    assert.match(r.json.error, /injected failure/);
    assert.deepEqual(await rowsOf(site), before1, 'row 1 was updated inside the transaction and is back as it was');
    const failed = (await auditOf(site, 'verification.replan_applied')).filter((a) => !a.success);
    assert.equal(failed.length, 1);
    assert.match(failed[0].error_message, /injected failure/);
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE c.relname = 'fix_verifications' AND l.mode LIKE '%RowExclusive%' AND l.pid <> pg_backend_pid()`)).rows[0].n, 0, 'no transaction left open');
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${tag}_boom ON fix_verifications`);
    await pool.query(`DROP FUNCTION IF EXISTS ${tag}_boom()`);
  }
  const ok = await replan(site, { user: admin, body: { apply: true } });
  assert.deepEqual([ok.status, ok.json.written], [200, 3]);
});

test('the 50-row cap is enforced by the server whatever the caller sends', { skip }, async () => {
  await settle();
  const site = await mkSite('cap');
  for (let i = 0; i < 55; i++) await mkPost(site, `cap-${String(i).padStart(2, '0')}`);
  for (const maxRows of [9999, 51, '10', 0, -3, 1.5, null, 'all', undefined]) {
    const r = await replan(site, { user: admin, body: { maxRows } });
    assert.equal(r.status, 200, String(maxRows));
    assert.deepEqual([r.json.wouldWrite, r.json.deferredByBatchLimit], [50, 5], `maxRows=${JSON.stringify(maxRows)}`);
  }
  const three = await replan(site, { user: admin, body: { maxRows: 3 } });
  assert.deepEqual([three.json.wouldWrite, three.json.deferredByBatchLimit], [3, 52], 'maxRows can only lower the cap');
  const run = await replan(site, { user: admin, body: { apply: true, maxRows: 9999 } });
  assert.deepEqual([run.status, run.json.written, run.json.deferredByBatchLimit], [200, 50, 5]);
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM fix_verifications WHERE site_id = $1 AND outcome = 'pending'`, [site])).rows[0].n, 50);

  // one site at a time: while those 50 wait for the worker, NO apply is accepted, on this site or any other
  const more = await replan(site, { user: admin, body: { apply: true } });
  assert.equal(more.status, 409);
  assert.match(more.json.error, /in flight/);
  await mkPost(U, 'cap-other');
  const uBefore = await rowsOf(U);
  const other = await replan(U, { user: admin, body: { apply: true } });
  assert.equal(other.status, 409);
  assert.match(other.json.error, new RegExp(`site ${site}`));
  assert.deepEqual(await rowsOf(U), uBefore, 'the second site was not touched');
  assert.equal((await replan(U, { user: admin })).status, 200, 'a dry run is still allowed and reports what is in flight');
  assert.ok((await replan(U, { user: admin })).json.inFlight.length >= 1);

  // two applies at the same instant: the advisory lock lets exactly one through
  const pair = await Promise.all([replan(U, { user: admin, body: { apply: true } }), replan(U, { user: admin, body: { apply: true } })]);
  assert.deepEqual(pair.map((p) => p.status), [409, 409], 'still blocked by the first site');

  // the worker finishes the batch (outcome moves, replan marker replaced): the next site can go
  await settle();
  const race = await Promise.all([replan(U, { user: admin, body: { apply: true } }), replan(U, { user: admin, body: { apply: true } })]);
  // Either the second call waits on the lock and is refused (409 in flight) or it plans after the first committed and finds nothing (200, written 0). Never two writes.
  assert.ok(race.every((p) => p.status === 200 || (p.status === 409 && /in flight/.test(p.json.error))), JSON.stringify(race.map((p) => p.status)));
  assert.equal(race.reduce((n, p) => n + (p.json.written || 0), 0), 1, 'two simultaneous applies write the one row once');
  assert.equal((await pool.query(`SELECT count(*)::int AS n FROM fix_verifications WHERE site_id = $1 AND outcome = 'pending'`, [U])).rows[0].n, 1, 'exactly one row written');
});
