import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runNightlyIssueRecheckForAllSites } from './job.js';
import { recheckOpenIssuesForSite } from './agents/lib/nightly-recheck.js';

const never = () => new Promise(() => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (siteId) => ({ siteId, fixed: 1, stillOpen: 0, unverified: 0, errors: 0 });
const ZENNLY = { id: 8872, name: 'Zennly' };
const OTHER = { id: 1, name: 'Zunkiree' };
const MOBILISE = { id: 8874, name: 'MOBILISE' };
const fast = { siteTimeoutMs: 40, graceMs: 20 };

// A stand-in for the worker's day: the pass under the lease, then the shipping stage. The lease must be free at the end whatever the re-check did.
async function workerDay(passOpts) {
  const log = { lockHeld: false, shipped: false, lockHeldAtShip: null, results: null };
  try {
    log.lockHeld = true;
    log.results = await runNightlyIssueRecheckForAllSites(passOpts);
    log.lockHeldAtShip = log.lockHeld; log.shipped = true;
  } finally { log.lockHeld = false; }
  return log;
}

describe('a hung call for one project', () => {
  test('Zennly hangs forever: it is marked timed out with its step, the others finish, shipping runs, the lock is freed', async () => {
    const alerts = []; const seen = [];
    const t0 = Date.now();
    const day = await workerDay({ ...fast, deps: {
      sites: [OTHER, ZENNLY, MOBILISE],
      recheck: async (id, { progress }) => { seen.push(id); if (id === ZENNLY.id) { progress.step = 'agent seo (3 page(s))'; return never(); } return ok(id); },
      closeIdeas: async () => ({ closed: 0 }),
      alert: async (site, info) => alerts.push({ site: site.id, ...info }),
    } });
    assert.ok(Date.now() - t0 < 1500, 'the pass is bounded, not stuck');
    assert.deepEqual(seen, [1, 8872, 8874], 'sites after the hung one still run');
    const z = day.results.find((r) => r.siteId === ZENNLY.id);
    assert.equal(z.timedOut, true);
    assert.equal(z.step, 'agent seo (3 page(s))');
    assert.match(z.reason, /site time limit.*agent seo/);
    assert.equal(day.results.filter((r) => r.timedOut).length, 1);
    assert.equal(day.results.find((r) => r.siteId === 1).fixed, 1);
    assert.equal(day.results.find((r) => r.siteId === 8874).fixed, 1);
    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].site, ZENNLY.id);
    assert.equal(alerts[0].step, 'agent seo (3 page(s))');
    assert.ok(alerts[0].elapsedMs >= 40);
    assert.equal(day.shipped, true, 'the shipping stage after the re-check runs');
    assert.equal(day.lockHeld, false, 'the lock is released');
  });

  test('a run abandoned by the timeout can never write afterwards (so releasing the lock is safe)', async () => {
    const writes = [];
    let release;
    const gate = new Promise((r) => { release = r; });
    const rows = [{ id: 1, page: '/a', recommendation_type: 'meta-title', detecting_agents: ['seo'], params: {}, last_rechecked_at: null }];
    const results = await runNightlyIssueRecheckForAllSites({ ...fast, deps: {
      sites: [ZENNLY],
      recheck: (id, opts) => recheckOpenIssuesForSite(id, { ...opts, deps: {
        query: async (sql, a) => { if (/^\s*SELECT/i.test(sql)) return { rows }; writes.push(['stamp', a[1]]); return { rows: [] }; },
        getSiteById: async () => ({ timezone: 'UTC' }),
        coord: { recommendationPageKey: ({ params }) => params.page },
        // The network call that finally comes back after the pass gave up: page re-read, issue gone.
        runAgent: async () => { await gate; return { status: 'ok', facts: { findings: [], checkedPages: ['/a'] } }; },
        providerFailureCount: () => 0,
        close: async (rid) => writes.push(['close', rid]),
      } }),
      closeIdeas: async () => ({ closed: 0 }),
      alert: async () => {},
    } });
    assert.equal(results[0].timedOut, true);
    assert.match(results[0].step, /^agent seo/);
    release(); await sleep(30);
    assert.deepEqual(writes, [], 'nothing was closed or stamped after the abandonment');
  });

  test('retry: what a timed-out site did not reach keeps its old date and is first in line; the next pass completes it', async () => {
    const stamped = [];
    const rows = [
      { id: 1, page: '/old', recommendation_type: 'meta-title', detecting_agents: ['seo'], params: {}, last_rechecked_at: '2026-12-01T00:00:00Z' },
      { id: 2, page: '/never', recommendation_type: 'meta-title', detecting_agents: ['seo'], params: {}, last_rechecked_at: null },
    ];
    let hang = true;
    const deps = (sig) => ({
      query: async (sql, a) => { if (/^\s*SELECT/i.test(sql)) return { rows }; stamped.push(...a[1]); return { rows: [] }; },
      getSiteById: async () => ({ timezone: 'UTC' }),
      coord: { recommendationPageKey: ({ params }) => params.page },
      runAgent: async () => (hang ? never() : { status: 'ok', facts: { findings: [{ recommendedAction: { generatorId: 'meta-title', params: { page: '/old' } } }], checkedPages: ['/old', '/never'] } }),
      providerFailureCount: () => 0, close: async () => {},
    });
    const pass = () => runNightlyIssueRecheckForAllSites({ ...fast, deps: { sites: [ZENNLY], recheck: (id, o) => recheckOpenIssuesForSite(id, { ...o, deps: deps() }), closeIdeas: async () => ({ closed: 0 }), alert: async () => {} } });
    const first = await pass();
    assert.equal(first[0].timedOut, true);
    assert.deepEqual(stamped, [], 'a timed-out night stamps nothing: tomorrow starts from the same oldest-first order');
    hang = false;
    const second = await pass();
    assert.equal(second[0].timedOut, undefined);
    assert.deepEqual(stamped.sort(), [1], 'the still-present issue is stamped');
  });
});

describe('the pass cap', () => {
  test('every site hangs: the pass ends within budget + grace and the sites it could not reach are skipped', async () => {
    const t0 = Date.now(); const seen = [];
    const results = await runNightlyIssueRecheckForAllSites({ deadlineAt: Date.now() + 60, siteTimeoutMs: 10_000, graceMs: 30, deps: {
      sites: [OTHER, ZENNLY, MOBILISE],
      recheck: async (id) => { seen.push(id); return never(); },
      closeIdeas: async () => ({ closed: 0 }), alert: async () => {},
    } });
    assert.ok(Date.now() - t0 < 400, `took ${Date.now() - t0}ms`);
    assert.deepEqual(seen, [1], 'the first site used the whole budget');
    assert.match(results[0].reason, /pass budget used up/);
    assert.deepEqual(results.slice(1).map((r) => r.skipped), ['deadline', 'deadline']);
  });

  test('no deadline given still applies a cap (the fixed-clock cron was unbounded before)', async () => {
    const results = await runNightlyIssueRecheckForAllSites({ ...fast, deps: { sites: [OTHER], recheck: async (id) => ok(id), closeIdeas: async () => ({ closed: 0 }), alert: async () => {} } });
    assert.equal(results[0].fixed, 1);
  });
});

describe('partial failures', () => {
  test('one site throwing is a failure for that site only; the next site runs; nothing is called timed out', async () => {
    const alerts = [];
    const results = await runNightlyIssueRecheckForAllSites({ ...fast, deps: {
      sites: [ZENNLY, OTHER],
      recheck: async (id) => { if (id === ZENNLY.id) throw new Error('db gone'); return ok(id); },
      closeIdeas: async () => ({ closed: 0 }), alert: async (s) => alerts.push(s.id),
    } });
    assert.equal(results[0].failed, true);
    assert.equal(results[1].fixed, 1);
    assert.deepEqual(alerts, []);
  });

  test('inside one site a failing link and a failing agent are counted and the rest still run', async () => {
    const closed = [];
    const rows = [
      { id: 1, page: '/l', recommendation_type: 'broken-link-fix', detecting_agents: ['links'], params: { href: 'https://x.test/l' }, last_rechecked_at: null },
      { id: 2, page: '/a', recommendation_type: 'meta-title', detecting_agents: ['seo'], params: {}, last_rechecked_at: null },
      { id: 3, page: '/b', recommendation_type: 'h1', detecting_agents: ['headings'], params: {}, last_rechecked_at: null },
    ];
    const out = await recheckOpenIssuesForSite(1, { deps: {
      query: async (sql) => (/^\s*SELECT/i.test(sql) ? { rows } : { rows: [] }),
      getSiteById: async () => ({ timezone: 'UTC' }),
      coord: { recommendationPageKey: ({ params }) => params.page },
      recheckLink: async () => { throw new Error('socket hang up'); },
      runAgent: async (agent) => { if (agent === 'seo') throw new Error('boom'); return { status: 'ok', facts: { findings: [], checkedPages: ['/b'] } }; },
      providerFailureCount: () => 0, close: async (id) => closed.push(id),
    } });
    assert.equal(out.errors, 2);
    assert.deepEqual(closed, [3]);
  });
});
