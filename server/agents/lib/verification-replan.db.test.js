// Opt-in real-database test: REPLAN_PG_URL must point at the LOCAL container (localhost:55432). It creates its own site, drafts and rows and deletes them afterwards.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { applyReplan, rollbackReplan } from './verification-replan.js';

const url = process.env.REPLAN_PG_URL;
const skip = !url || !/@(localhost|127\.0\.0\.1):55432\//.test(url) ? 'set REPLAN_PG_URL to the local sr-local-pg (localhost:55432)' : false;

test('apply, idempotent re-apply, rollback and post-check rollback against a real database', { skip }, async () => {
  const pool = new pg.Pool({ connectionString: url });
  const name = `replan-test-${Date.now()}`;
  const map = { newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}/' } } };
  const { rows: [s] } = await pool.query(`INSERT INTO sites (name, website_domain, url_file_map) VALUES ($1, 'example.test', $2) RETURNING id`, [name, JSON.stringify(map)]);
  const site = { id: s.id, website_domain: 'example.test', url_file_map: map };
  try {
    const ids = [];
    for (const f of ['src/blog/one.md', 'src/blog/two.md', 'docs/three.md']) {
      const slug = f.split('/').pop().replace('.md', '');
      const { rows: [d] } = await pool.query(
        `INSERT INTO drafts (site_id, action_type, status, source, input, content, target_file_path) VALUES ($1, 'blog-outline', 'implemented', 'test', '{}', $2, $3) RETURNING id`,
        [s.id, JSON.stringify({ title: `A fine post called ${slug}`, appliedFiles: [] }), f]);
      const { rows: [v] } = await pool.query(
        `INSERT INTO fix_verifications (site_id, finding_id, draft_id, generator_id, verify_after, outcome, method, evidence, attempts) VALUES ($1, $2, $3, 'blog-outline', now(), 'unverifiable', 'unverifiable', '{"reason":"no url"}', 1) RETURNING id`,
        [s.id, `f${slug}`, d.id]);
      ids.push(v.id);
    }
    const common = { db: pool, getSite: async () => site, probe: async () => ({ ok: true }) };
    const state = async () => (await pool.query(`SELECT id, outcome, method, page_url, expected, evidence, attempts FROM fix_verifications WHERE site_id = $1 ORDER BY id`, [s.id])).rows;
    const before = await state();

    const dry = await applyReplan(s.id, { ...common, dryRun: true });
    assert.deepEqual([dry.wouldWrite, dry.held.length], [2, 1]);
    assert.deepEqual(await state(), before, 'dry run wrote nothing');

    const run = await applyReplan(s.id, { ...common, dryRun: false, runId: 'r1', by: 'test' });
    assert.equal(run.written, 2);
    const after1 = await state();
    assert.deepEqual(after1.map((r) => r.outcome), ['pending', 'pending', 'unverifiable']);
    assert.equal(after1[0].page_url, 'https://example.test/blog/one/');
    assert.deepEqual(after1[0].expected, { needle: 'A fine post called one' });
    assert.equal((await pool.query(`SELECT count(*) FROM fix_verifications WHERE site_id = $1`, [s.id])).rows[0].count, '3', 'no row inserted: still one per draft');

    const again = await applyReplan(s.id, { ...common, dryRun: false });
    assert.deepEqual([again.written, again.eligible.length], [0, 0]);
    assert.deepEqual(await state(), after1, 'second apply changed nothing');

    await pool.query(`UPDATE fix_verifications SET outcome = 'verified-fixed' WHERE id = $1`, [ids[1]]);
    const rb = await rollbackReplan(s.id, 'r1', { db: pool, dryRun: false });
    assert.deepEqual([rb.restored, rb.notRestored.map((n) => n.id)], [[ids[0]], [ids[1]]]);
    const after2 = await state();
    assert.deepEqual([after2[0].outcome, after2[0].method, after2[0].page_url, after2[0].evidence, after2[0].attempts], ['unverifiable', 'unverifiable', null, { reason: 'no url' }, 1]);
    assert.equal(after2[1].outcome, 'verified-fixed', 'a checked row is left exactly as the worker left it');
    assert.deepEqual((await rollbackReplan(s.id, 'r1', { db: pool, dryRun: false })).restored, [], 'rollback is idempotent');
  } finally {
    await pool.query('DELETE FROM sites WHERE id = $1', [s.id]);
    await pool.end();
  }
});
