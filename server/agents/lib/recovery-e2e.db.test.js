// END-TO-END recovery flows, real SQL (throwaway database in RECOVERY_TEST_DATABASE_URL, never DATABASE_URL) and REAL client files read straight from git.
//   A. blocked item -> file discovery -> template preparation -> (policy hold | validated proposal) -> retry -> repeated failure -> resolved, with the recovery history asserted at each step
//   B. demoted generator -> root cause from real outcome rows -> code repair -> repair PR (GitHub calls recorded, nothing is pushed) -> lesson on record -> restoration; repeated repair failure stops for a person
// Real here: recovery-cases store, worker-led.js, template-preparer.js, insertion-engine.js, structural-detect.js, layout-slot.js, code-self-repair.js (PR assembly, bounded attempts, flagged_for_review),
// agent-memory.js, generator-learning.js. Stubbed (network / paid edges only): the live-page fetch, the GitHub write primitives, the repair agent (LLM). Nothing here writes to a client repo, GitHub or production.
// ENABLE_CODE_SELF_REPAIR is passed per call as an env object and is never set on the process: production self-repair stays off.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const url = process.env.RECOVERY_TEST_DATABASE_URL;
const BLUE = process.env.E2E_BLUESMOKE_REPO || join(homedir(), 'Projects/blue-smoke-landing');
const SUPER = process.env.E2E_SUPERRANK_REPO || join(homedir(), 'Projects/superrank-web');
const skip = !url ? 'set RECOVERY_TEST_DATABASE_URL (throwaway database with migrations through 284)' : (!existsSync(BLUE) || !existsSync(SUPER)) ? 'client repositories not found (E2E_BLUESMOKE_REPO, E2E_SUPERRANK_REPO)' : false;
if (url) { process.env.DATABASE_URL = url; process.env.DB_SSL = 'off'; }

const gitShow = (repo, ref, path) => execFileSync('git', ['-C', repo, 'show', `${ref}:${path}`], { encoding: 'utf8', maxBuffer: 20e6 });
const reader = (repo, ref) => async (_site, path) => { try { return { content: gitShow(repo, ref, path) }; } catch { throw new Error(`404 ${path}`); } };
const LIVE = (h1) => `<html><body><header>nav</header><main><h1>${h1}</h1><section><p>${'Real page text that visitors read. '.repeat(20)}</p></section></main><footer>f</footer></body></html>`;

describe('recovery end to end (real SQL, real client files)', { skip }, async () => {
  const { pool, query } = await import('../../db.js');
  const store = await import('../../store/recovery-cases.js');
  const { resolveBlockedRows, diagnoseDemotedGenerator, blockedKind } = await import('./worker-led.js');
  const { prepareTemplate } = await import('../../implementers/lib/template-preparer.js');
  const { maybeEscalateToCodeRepair, openPlatformRepairPr, codeSelfRepairEnabled } = await import('./code-self-repair.js');
  const { restoreGeneratorIfValidated, getLearnedConfidenceMap } = await import('./generator-learning.js');
  const siteIds = [];
  const mkSite = async (extra = {}) => {
    const { rows } = await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, timezone, website_domain) VALUES ('recovery-e2e', $1, $1, 'UTC', 'x.test') RETURNING *`, [`e2e-${Math.random()}`]);
    siteIds.push(rows[0].id); return { ...rows[0], ...extra };
  };
  after(async () => {
    for (const id of siteIds) await query('DELETE FROM sites WHERE id = $1', [id]);
    await query(`DELETE FROM agent_fix_memory WHERE problem_signature LIKE 'e2e-gen:%'`);
    await pool.end();
  });

  const bluePages = { pages: { '/privacy': { file: 'src/pages/privacy.astro' }, '/terms': { file: 'src/pages/terms.astro' }, '/': { file: 'src/pages/index.astro' } } };
  const blueRead = reader(BLUE, 'origin/feature/legal-pages');
  const blockRow = (site, id, page, reason = 'template: no insertion marker for the FAQ block') => ({ id, site_id: site.id, recommendation_type: 'faq', priority: 'high', blocked_reason: reason, page, params: { page } });
  const stillBlocked = { evaluate: async () => ({ blockedReason: 'template: still no insertion marker' }) };
  const prepareFor = (site, file, h1) => (rec) => prepareTemplate({ ...site, url_file_map: { ...(site.url_file_map || {}), pages: { [rec.page]: { file } } } }, `https://x.test${rec.page}`, { faqMarkup: 'FAQ' },
    { fetchFile: file.includes('login') ? reader(SUPER, 'origin/main') : blueRead, fetchLivePage: async () => ({ html: LIVE(h1) }), branch: 'x' });

  test('A1. a legal page is structurally ready but HELD for policy: the case records the exact reason and what a person must do; nothing is written', async () => {
    const site = await mkSite({ url_file_map: bluePages });
    const rec = blockRow(site, 501, '/privacy');
    assert.equal(blockedKind(rec.blocked_reason), 'template');
    const res = await resolveBlockedRows([rec], stillBlocked, { refresh: async () => {}, siteId: site.id, prepare: prepareFor(site, 'src/pages/privacy.astro', 'Privacy Policy') });
    assert.deepEqual([res.tried, res.cleared, res.stillBlocked.length, res.prepared || 0], [1, 0, 1, 0]);
    const [c] = await store.listCases(site.id);
    assert.equal(c.status, 'needs-intervention'); assert.equal(c.kind, 'template'); assert.equal(c.recommendation_id, 501); assert.equal(c.closed_at, null);
    const prep = c.steps.find((s) => s.step === 'repair');
    assert.equal(prep.ok, false); assert.match(prep.detail, /legal-page-needs-policy/);
    assert.match(c.required_intervention, /person must fix the mapping or template for \/privacy/);
  });

  test('A2. with an approved legal-page policy the SAME item is prepared and validated against the real Legal.astro layout, the original is preserved, and the history shows file, validation and the approval needed', async () => {
    const site = await mkSite({ url_file_map: { ...bluePages, contentPolicy: { legalPages: { approved: true } } } });
    const rec = blockRow(site, 502, '/privacy');
    const prep = await prepareFor(site, 'src/pages/privacy.astro', 'Privacy Policy')(rec);
    assert.equal(prep.status, 'prepared', prep.reason);
    assert.equal(prep.layouts.printsBody, true);
    assert.ok(prep.validation.checks.every((k) => k.ok), JSON.stringify(prep.validation.checks));
    const original = gitShow(BLUE, 'origin/feature/legal-pages', 'src/pages/privacy.astro');
    assert.equal(prep.content.replace(/\n?<!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->\n?/, ''), original, 'removing the marker gives the real file back byte for byte');
    assert.ok(prep.content.indexOf('</Legal>') > prep.content.indexOf('SEOAI:FAQ:START'));
    const res = await resolveBlockedRows([rec], stillBlocked, { refresh: async () => {}, siteId: site.id, prepare: async () => prep });
    assert.equal(res.prepared, 1);
    const [c] = await store.listCases(site.id);
    assert.deepEqual([c.status, c.affected_files, c.validation.passed], ['validated', ['src/pages/privacy.astro'], true]);
    assert.match(c.required_intervention, /Approve applying the prepared, validated template change to src\/pages\/privacy.astro \(adds FAQ\)/);
  });

  test('A3. an ambiguous page is never forced: the real index.astro (raw body.html with its own footer and FAQ) and the real login.astro (redirect stub) stay blocked with an honest reason', async () => {
    const site = await mkSite({ url_file_map: { pages: { '/': { file: 'src/pages/index.astro' }, '/login': { file: 'src/pages/login.astro' } } } });
    const home = await prepareFor(site, 'src/pages/index.astro', 'KEYON')(blockRow(site, 503, '/'));
    assert.equal(home.status, 'blocked'); assert.equal(home.content, undefined);
    const login = await prepareFor(site, 'src/pages/login.astro', 'Opening sign in')(blockRow(site, 504, '/login'));
    assert.equal(login.status, 'blocked'); assert.equal(login.content, undefined); assert.match(login.reason, /redirect stub/);
    await resolveBlockedRows([blockRow(site, 504, '/login')], stillBlocked, { refresh: async () => {}, siteId: site.id, prepare: async () => login });
    const [c] = await store.listCases(site.id);
    assert.match(c.steps.find((s) => s.step === 'repair').detail, /redirect stub/); assert.equal(c.status, 'needs-intervention');
  });

  test('A4. repeated failures join ONE open case; retries are counted; the case says exactly what a person must do after the limit; a later success closes it as resolved; a new failure after that is a new case', async () => {
    const site = await mkSite();
    const open = () => store.openCase(site.id, { kind: 'template', recommendationId: 505, generatorId: 'faq', page: '/privacy', originalFailure: 'no marker' });
    const id = await open(); assert.equal(await open(), id);
    for (const n of [1, 2, 3]) await store.settleCasesForRecommendation(site.id, 505, { ok: false, detail: `retry ${n}: PR build failed` });
    let [c] = await store.listCases(site.id);
    assert.deepEqual([c.retries, c.status], [3, 'needs-intervention']); assert.match(c.required_intervention, /failed 3 times after its repair\. Last error: retry 3/);
    assert.equal(c.closed_at, null, 'still open: a person has not closed it');
    await store.settleCasesForRecommendation(site.id, 505, { ok: true, detail: 'PR #9 merged to stage' });
    [c] = await store.listCases(site.id);
    assert.deepEqual([c.status, c.retries], ['resolved', 4]); assert.ok(c.closed_at); assert.match(c.final_outcome, /Original fix shipped after the repair/);
    assert.notEqual(await open(), id);
  });

  describe('B. generator code repair, repair PR, recovery and restoration', () => {
    const gen = 'e2e-gen', reason = 'bad json in faq output';
    const outcome = (site, o, hoursAgo, detail = reason) => query(`INSERT INTO generator_outcomes (site_id, generator_id, outcome, detail, created_at) VALUES ($1,$2,$3,$4, now() - ($5 || ' hours')::interval)`, [site.id, gen, o, detail, String(hoursAgo)]);
    const prCalls = [];
    const ghStubs = { getBranchShaFn: async (_r, b) => { prCalls.push(['sha', b]); return 'abc123'; }, createBranchFn: async (_r, b, sha) => { prCalls.push(['branch', b, sha]); }, commitFilesAtomicFn: async (_r, b, files, msg) => { prCalls.push(['commit', b, files.map((f) => f.path), msg]); }, openPullRequestFn: async (_r, o) => { prCalls.push(['pr', o.base, o.branch, o.title]); return { number: 4242, url: 'https://github.example/pr/4242' }; }, listOpenPullRequestsForBranchFn: async () => [] };
    const fixedHandler = async () => ({ testsPassed: true, filesChanged: [{ path: 'server/generators/faq.js', newContent: '// fixed\n' }], summary: 'tolerate trailing commas in faq JSON', rootCause: 'model output had a trailing comma', testOutput: 'ok', patch: 'diff --git a/server/generators/faq.js b/server/generators/faq.js\n' });

    test('B1. production default: self-repair is OFF, and the diagnosis still lands in the history with the exact intervention', async () => {
      assert.equal(codeSelfRepairEnabled({}), false); assert.equal(codeSelfRepairEnabled(process.env), false, 'the test process itself must not have it on');
      const site = await mkSite();
      for (const h of [100, 99, 30, 29, 28]) await outcome(site, 'failed', h);
      await outcome(site, 'shipped', 97);
      assert.equal((await getLearnedConfidenceMap(site.id)).get(gen).demote, true);
      const d = await diagnoseDemotedGenerator(site.id, gen, { queryFn: query, escalate: (a) => maybeEscalateToCodeRepair(a, { env: {} }), restore: restoreGeneratorIfValidated });
      assert.equal(d.status, 'needs-intervention'); assert.equal(d.rootCause, reason);
      const [c] = await store.listCases(site.id);
      assert.equal(c.kind, 'generator'); assert.equal(c.status, 'needs-intervention'); assert.match(c.required_intervention, /disabled/); assert.equal(prCalls.length, 0);
    });

    test('B2. enabled for the test only: investigation -> validated repair -> real PR assembly into STAGE cut from main -> code lesson with the PR on record -> case repaired', async () => {
      const site = await mkSite();
      for (const h of [100, 99, 30, 29, 28]) await outcome(site, 'failed', h);
      await outcome(site, 'shipped', 97);
      const deps = { env: { ENABLE_CODE_SELF_REPAIR: 'true' }, codeSelfRepairHandlerFn: fixedHandler, openPlatformRepairPrFn: (a) => openPlatformRepairPr({ ...a, ...ghStubs }) };
      const d = await diagnoseDemotedGenerator(site.id, gen, { queryFn: query, escalate: (a) => maybeEscalateToCodeRepair(a, deps), restore: restoreGeneratorIfValidated });
      assert.equal(d.status, 'escalated', JSON.stringify(d.escalation));
      assert.equal(d.escalation.prUrl, 'https://github.example/pr/4242');
      assert.deepEqual(prCalls.map((p) => p[0]), ['sha', 'branch', 'commit', 'pr']);
      assert.equal(prCalls[0][1], 'main', 'cut from main'); assert.equal(prCalls.at(-1)[1], 'stage', 'PR goes into stage, never main'); assert.match(prCalls[1][1], /^fix\/self-repair-/);
      const { rows } = await query(`SELECT status, source_ref FROM agent_fix_memory WHERE category='code' AND generator_id=$1 AND source_ref IS NOT NULL`, [gen]);
      assert.equal(rows[0].source_ref, 'https://github.example/pr/4242');
      const [c] = await store.listCases(site.id);
      assert.deepEqual([c.status, c.steps.map((s) => s.step)], ['repaired', ['investigate', 'repair']]);
      // recovery: later attempts succeed with none failing -> standing restored, case closed resolved
      await query(`UPDATE agent_fix_memory SET updated_at = now() - interval '27 hours' WHERE generator_id = $1`, [gen]);
      await query(`DELETE FROM generator_outcomes WHERE site_id=$1 AND outcome='failed' AND created_at > now() - interval '27 hours'`, [site.id]);
      for (const h of [20, 10, 5]) await outcome(site, 'shipped', h);
      const after2 = await diagnoseDemotedGenerator(site.id, gen, { queryFn: query, escalate: async () => { throw new Error('must not escalate again'); }, restore: restoreGeneratorIfValidated });
      assert.equal(after2.status, 'restored');
      assert.equal((await getLearnedConfidenceMap(site.id)).get(gen).demote, false);
      const done = (await store.listCases(site.id)).find((x) => x.status === 'resolved'); assert.ok(done?.closed_at);
    });

    test('B3. repeated repair failure is bounded: attempts stop, the problem is flagged for a person, and the next escalation refuses instead of looping', async () => {
      const site = await mkSite(); const g = 'e2e-gen'; const r2 = 'unfixable parse error';
      for (const h of [100, 99, 30, 29]) await outcome(site, 'failed', h, r2);
      let attempts = 0;
      const deps = { env: { ENABLE_CODE_SELF_REPAIR: 'true' }, codeSelfRepairHandlerFn: async () => { attempts++; return { testsPassed: false, filesChanged: [], detail: 'tests still red' }; }, openPlatformRepairPrFn: async () => { throw new Error('no PR for an unvalidated fix'); } };
      const first = await maybeEscalateToCodeRepair({ generatorId: g, reason: r2, errorMessage: r2, siteId: site.id }, deps);
      assert.deepEqual([first.ok, first.reason, first.attempts, attempts], [false, 'flagged_for_review', 2, 2]);
      const second = await maybeEscalateToCodeRepair({ generatorId: g, reason: r2, errorMessage: r2, siteId: site.id }, deps);
      assert.deepEqual([second.escalated, second.reason, attempts], [false, 'already-flagged-for-human-review', 2]);
      const { rows } = await query(`SELECT status FROM agent_fix_memory WHERE category='code' AND generator_id=$1 AND problem_signature = $2`, [g, `${g}:${r2}`]);
      assert.equal(rows[0].status, 'flagged_for_review');
    });
  });
});
