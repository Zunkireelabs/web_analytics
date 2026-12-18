// Opt-in real-database trace of EVERYTHING a re-planned row causes once the normal worker checks it (agents/lib/fix-verification.js runDueVerifications), for three sites
// shaped like production sites 1, 8864 (both merge into a stage branch) and 8871 (merges straight into its default branch).
// REPLAN_PG_URL must be the LOCAL container (localhost:55432), and DATABASE_URL the same value (the app's db module refuses anything else). Everything it creates it deletes.
// Only the live site (example.test) is stubbed; the planner, the transaction, the worker, the stores and the memory writer are the real ones.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

const url = process.env.REPLAN_PG_URL;
const skip = !url || process.env.DATABASE_URL !== url || !/@(localhost|127\.0\.0\.1):55432\//.test(url) ? 'set REPLAN_PG_URL and DATABASE_URL to the local sr-local-pg (localhost:55432)' : false;

const tag = `se${Date.now()}`;
const pool = skip ? null : new pg.Pool({ connectionString: url });
const sites = [];
const realFetch = globalThis.fetch;

after(async () => {
  globalThis.fetch = realFetch;
  if (skip) return;
  await pool.query('DELETE FROM sites WHERE id = ANY($1)', [sites]); // cascades the verifications that reference the memory rows
  await pool.query('DELETE FROM agent_fix_memory WHERE source_ref = $1', [tag]);
  await pool.end();
  (await import('../../db.js')).pool.end().catch(() => {});
});

const edited = new Set(); // slugs whose page is edited AFTER the re-plan (the title is gone)
// What each slug looks like live: "gone" = 404; a slug in `edited` is up but its title is gone.
globalThis.fetch = async (u, opts) => {
  if (!String(u).startsWith('https://example.test/')) return realFetch(u, opts);
  const slug = new URL(u).pathname.split('/').filter(Boolean).pop();
  if (slug.includes('gone')) return new Response('nope', { status: 404, headers: { 'content-type': 'text/html' } });
  const title = edited.has(slug) ? 'Something else entirely' : `A fine post called ${slug}`;
  return new Response(`<html><head><title>${title}</title></head><body><h1>${title}</h1></body></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
};

const DAY = 24 * 3600 * 1000;
async function mkSite(label, { stage, pattern }) {
  const map = { newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: pattern } } };
  const { rows: [s] } = await pool.query(
    `INSERT INTO sites (name, website_domain, url_file_map, repo_owner, repo_name, repo_default_branch, pr_target_branch) VALUES ($1, 'example.test', $2, 'acme', 'site', 'main', $3) RETURNING id`,
    [`${tag}-${label}`, JSON.stringify(map), stage ? 'stage' : null]);
  sites.push(s.id);
  return s.id;
}
const mkDeployment = async (site, { status = 'pending', ageDays = 3, evidence = null } = {}) => (await pool.query(
  `INSERT INTO deployments (site_id, commit_sha, pr_number, status, merged_at, deployed_at, evidence) VALUES ($1, $2, 1, $3, now() - ($4 * interval '1 day'), CASE WHEN $3 = 'deployed' THEN now() - interval '2 days' END, $5) RETURNING id`,
  [site, `sha-${Math.random().toString(16).slice(2)}`, status, ageDays, evidence ? JSON.stringify(evidence) : null])).rows[0].id;
const mkMemory = async (site, { status, confidence, successes }) => (await pool.query(
  `INSERT INTO agent_fix_memory (category, scope, site_id, generator_id, status, confidence, successful_reuse_count, problem_signature, symptoms, affected_pattern, fix_strategy, source_ref)
   VALUES ('content', 'client', $1, 'blog-outline', $2, $3, $4, $5, 's', 'a', 'f', $6) RETURNING id`, [site, status, confidence, successes, `sig-${tag}-${Math.random()}`, tag])).rows[0].id;
async function mkPost(site, slug, { deployment, memory, ageDays = 30 }) {
  const { rows: [d] } = await pool.query(
    `INSERT INTO drafts (site_id, action_type, status, source, input, content, target_file_path) VALUES ($1, 'blog-outline', 'implemented', 'test', '{}', $2, $3) RETURNING id`,
    [site, JSON.stringify({ title: `A fine post called ${slug}`, appliedFiles: [] }), `src/blog/${slug}.md`]);
  const { rows: [v] } = await pool.query(
    `INSERT INTO fix_verifications (site_id, finding_id, draft_id, generator_id, verify_after, outcome, method, evidence, attempts, deployment_id, memory_ref_id, created_at)
     VALUES ($1, $2, $3, 'blog-outline', now(), 'unverifiable', 'unverifiable', '{"reason":"no url"}', 1, $4, $5, now() - ($6 * interval '1 day')) RETURNING id`,
    [site, `f-${tag}-${slug}`, d.id, deployment, memory, ageDays]);
  return { slug, draftId: d.id, id: v.id };
}
const dep = async (id) => (await pool.query('SELECT status, deployed_at, evidence FROM deployments WHERE id = $1', [id])).rows[0];
const mem = async (id) => (await pool.query('SELECT * FROM agent_fix_memory WHERE id = $1', [id])).rows[0];
const verified = async (draftId) => (await pool.query('SELECT production_verified_at FROM drafts WHERE id = $1', [draftId])).rows[0].production_verified_at;
const fv = async (id) => (await pool.query('SELECT outcome, method, attempts, evidence FROM fix_verifications WHERE id = $1', [id])).rows[0];
const counts = async () => Object.fromEntries(await Promise.all(['fix_verifications', 'drafts', 'deployments', 'agent_fix_memory', 'recommendations', 'recommendation_attempts', 'sites'].map(
  async (t) => [t, (await pool.query(`SELECT count(*)::int AS n FROM ${t}`)).rows[0].n])));

test('re-plan then one worker pass, for a stage site (1), a stage site (8864) and a direct site (8871): every write is accounted for', { skip }, async () => {
  const { applyReplan } = await import('./verification-replan.js');
  const { runDueVerifications } = await import('./fix-verification.js');
  const { getSiteById } = await import('../../store/read.js');

  const fixtures = [];
  for (const [label, stage, pattern] of [['site1', true, '/blog/{slug}/'], ['site8864', true, '/blog/{slug}/'], ['site8871', false, '/blog/{slug}']]) {
    const site = await mkSite(label, { stage, pattern });
    const other = await mkSite(`${label}-other-tenant`, { stage: false, pattern: '/blog/{slug}/' });
    const live = await mkDeployment(site);                                                       // pending: flips to deployed when a post is seen live
    const already = await mkDeployment(site, { status: 'deployed', evidence: { via: 'earlier' } }); // already deployed: must not be rewritten
    const failing = await mkDeployment(site, { ageDays: 5 });                                    // its only post lost its title: grace elapsed
    const young = await mkDeployment(site, { ageDays: 0 });                                      // its only post lost its title: still inside the grace window
    const memLive = await mkMemory(site, { status: 'trusted', confidence: 0.95, successes: 21 });
    const memAlready = await mkMemory(site, { status: 'candidate', confidence: 0.7, successes: 3 });
    const memFail = await mkMemory(site, { status: 'trusted', confidence: 0.95, successes: 5 });
    const memOtherTenant = await mkMemory(other, { status: 'trusted', confidence: 0.6, successes: 9 });
    const good = [await mkPost(site, `${label}-g1`, { deployment: live, memory: memLive }), await mkPost(site, `${label}-g2`, { deployment: live, memory: memLive }), await mkPost(site, `${label}-g3`, { deployment: live, memory: memLive })];
    const goodAlready = await mkPost(site, `${label}-ga`, { deployment: already, memory: memAlready });
    const held = await mkPost(site, `${label}-gone`, { deployment: live, memory: memLive });   // 404: held by the planner, never touched
    const outside = await mkPost(site, `${label}-out`, { deployment: live, memory: memLive }); // file outside the folder
    await pool.query(`UPDATE drafts SET target_file_path = 'docs/${label}-out.md' WHERE id = $1`, [outside.draftId]);
    const staleOld = await mkPost(site, `${label}-stale-old`, { deployment: failing, memory: memFail, ageDays: 30 }); // page lost its title, wait used up
    const staleYoung = await mkPost(site, `${label}-stale-young`, { deployment: young, memory: memFail, ageDays: 2 }); // page lost its title, merged 2 days ago
    fixtures.push({ label, stage, site, other, live, already, failing, young, memLive, memAlready, memFail, memOtherTenant, good, goodAlready, held, outside, staleOld, staleYoung });
  }

  const MS = 10 * 60 * 1000;
  for (const f of fixtures) {
    const common = { db: pool, getSite: getSiteById };
    const all = [...f.good, f.goodAlready, f.held, f.outside, f.staleOld, f.staleYoung];
    const goodRows = [...f.good, f.goodAlready];
    const snap = async () => ({
      counts: await counts(),
      dep: { live: await dep(f.live), already: await dep(f.already), failing: await dep(f.failing), young: await dep(f.young) },
      mem: { live: await mem(f.memLive), already: await mem(f.memAlready), fail: await mem(f.memFail), other: await mem(f.memOtherTenant) },
      pv: await Promise.all(all.map((p) => verified(p.draftId))),
    });
    const s0 = await snap();

    // 1. dry run: the real transaction, then ROLLBACK
    const dry = await applyReplan(f.site, { ...common, dryRun: true });
    assert.deepEqual([dry.wouldWrite, dry.held.map((h) => h.id).sort()], [6, [f.held.id, f.outside.id].sort()], `${f.label}: 6 eligible, the 404 page and the file outside the folder are held`);
    assert.deepEqual(await snap(), s0, `${f.label}: dry run wrote nothing anywhere`);

    // 2. apply: ONLY fix_verifications changes, in place
    const run = await applyReplan(f.site, { ...common, dryRun: false, by: 'test' });
    assert.equal(run.written, 6);
    const s1 = await snap();
    assert.deepEqual(s1.counts, s0.counts, `${f.label}: no row inserted or deleted in any table`);
    assert.deepEqual({ dep: s1.dep, mem: s1.mem, pv: s1.pv }, { dep: s0.dep, mem: s0.mem, pv: s0.pv }, `${f.label}: deployments, memory and production_verified_at are not touched by the re-plan`);
    assert.deepEqual((await fv(f.held.id)).outcome, 'unverifiable', 'held row untouched');
    assert.deepEqual((await fv(f.outside.id)).outcome, 'unverifiable');
    assert.equal((await fv(f.good[0].id)).outcome, 'pending');

    // 3. the live pages of two posts are edited before the worker looks (title gone)
    edited.add(f.staleOld.slug); edited.add(f.staleYoung.slug);
    const results = await runDueVerifications();
    const byId = new Map(results.map((r) => [r.id, r.outcome]));
    for (const p of goodRows) assert.equal(byId.get(p.id), 'verified-fixed', `${f.label} ${p.slug}`);
    assert.equal(byId.get(f.staleYoung.id), f.stage ? 'awaiting-deployment' : 'awaiting-deployment');
    assert.equal(byId.get(f.staleOld.id), 'still-present');
    const s2 = await snap();

    // fix_verifications: verified rows carry live-page evidence, attempts +1, and the replan marker (the rollback snapshot) is gone
    for (const p of goodRows) { const r = await fv(p.id); assert.deepEqual([r.outcome, r.method, r.attempts, r.evidence.replan], ['verified-fixed', 'page-content', 2, undefined], `${f.label} ${p.slug}`); }
    assert.equal((await fv(f.held.id)).outcome, 'unverifiable');

    // deployments: pending -> deployed once (deployed_at set, evidence replaced); the already-deployed one is byte-identical; the failing one is not-detected; the young one stays pending
    assert.deepEqual([s2.dep.live.status, s2.dep.live.evidence.via, s2.dep.live.deployed_at !== null], ['deployed', 'page-content', true]);
    assert.deepEqual(s2.dep.already, s0.dep.already, `${f.label}: an already-deployed deployment is not rewritten`);
    assert.equal(s2.dep.failing.status, 'not-detected');
    assert.equal(s2.dep.young.status, 'pending');

    // production_verified_at: only the rows seen live; never the held, outside, stale or awaiting ones
    const pvNow = Object.fromEntries(all.map((p, i) => [p.slug.replace(f.label + '-', ''), s2.pv[i] !== null]));
    assert.deepEqual(pvNow, { g1: true, g2: true, g3: true, ga: true, gone: false, out: false, 'stale-old': false, 'stale-young': false });
    assert.ok(s2.pv.every((t, i) => t === null || Math.abs(Date.now() - new Date(t).getTime()) < MS));

    // agent_fix_memory: the SAME row is updated in place (no insert), +1 success per verified post, confidence capped at 0.95, status unchanged; a failure costs -0.15; another tenant's row is identical
    const m = (k) => ({ n: Number(s2.mem[k].successful_reuse_count) - Number(s0.mem[k].successful_reuse_count), h: s2.mem[k].reuse_history.length - s0.mem[k].reuse_history.length, c: Number(s2.mem[k].confidence), st: s2.mem[k].status, f: s2.mem[k].failed_reuse_count - s0.mem[k].failed_reuse_count });
    assert.deepEqual(m('live'), { n: 3, h: 3, c: 0.95, st: 'trusted', f: 0 }, `${f.label}: 3 successes on the live memory row`);
    assert.deepEqual(m('already'), { n: 1, h: 1, c: 0.8, st: 'candidate', f: 0 });
    assert.deepEqual(m('fail'), { n: 0, h: 1, c: 0.8, st: 'trusted', f: 1 }, `${f.label}: one failure (still-present), the awaiting row wrote nothing`);
    assert.deepEqual(s2.mem.other, s0.mem.other, `${f.label}: another tenant's memory row is byte-identical`);
    assert.ok(s2.mem.live.reuse_history.slice(-3).every((h) => h.outcome === 'success' && h.siteId === f.site && h.agentId === 'fix-verification'));

    // table counts: the only inserts in the whole pass are the failure's recommendation_attempts row
    const d = Object.fromEntries(Object.keys(s2.counts).map((t) => [t, s2.counts[t] - s0.counts[t]]).filter(([, n]) => n));
    assert.deepEqual(d, { recommendation_attempts: 1 }, `${f.label}: nothing else inserted anywhere`);

    // the guard: the worker has checked every row, so the next site may be applied
    edited.clear();
  }
});
