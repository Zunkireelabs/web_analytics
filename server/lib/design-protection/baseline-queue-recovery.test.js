// A new client's first changes wait for a design baseline (enforce mode). The capture runs on the server cron, not the laptop worker. These pin that a STALLED queue is visible and recoverable:
// the age of a request is carried into the waiting verdict, the message names the way out, and the recovery script reports and runs only what it is asked to. No database, no browser.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { baselineUsability, BASELINE_OVERDUE_HOURS } from './store.js';
import { protectVisibleChange, describeProtection } from './protect.js';
import { runProtectionBaselineQueue, captureTemplateBaseline, captureWithRetry } from '../../design-agent/protection/capture-baseline.js';
import { reportQueue, runNow } from '../../scripts/capture-requested-baselines.js';

const NOW = new Date('2026-12-05T12:00:00Z');
const ago = (h) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

test('a fresh request is a normal wait; one older than the overdue limit says so, with the same reason string protect.js keys on', () => {
  const fresh = baselineUsability({ status: 'requested', requested_at: ago(2) }, { now: NOW });
  assert.deepEqual([fresh.usable, fresh.reason, fresh.detail.overdue, fresh.detail.requestedHoursAgo], [false, 'capture-requested', false, 2]);
  const old = baselineUsability({ status: 'requested', requested_at: ago(BASELINE_OVERDUE_HOURS() + 6) }, { now: NOW });
  assert.equal(old.reason, 'capture-requested'); assert.equal(old.detail.overdue, true);
  assert.equal(baselineUsability({ status: 'requested' }, { now: NOW }).detail, null, 'no timestamp: no claim about age');
});

const site = { id: 4242 };
const change = { generatorId: 'faq', pageUrl: 'https://example.test/blog/a', marker: 'E2E', html: '<section><h2>FAQ</h2><details><summary>Q?</summary><p>A.</p></details></section>' };
const storeWith = (row) => ({ getBaseline: async () => row, requestBaseline: async () => {}, recordProtectionDecision: async () => true, findSitePatterns: async () => [] });
const deps = (row) => ({ store: storeWith(row), quarantine: async () => {}, renderCheck: async () => { throw new Error('must not render without a baseline'); } });

test('a stalled request is held (never passed), and the message says it has not run and how to recover; a normal wait does not claim that', async () => {
  const stuck = await protectVisibleChange({ site, mode: 'enforce', change, deps: deps({ status: 'requested', requested_at: new Date(Date.now() - 40 * 3_600_000).toISOString() }) });
  assert.equal(stuck.pending, true); assert.notEqual(stuck.verdict, 'pass');
  const msg = describeProtection(stuck);
  assert.match(msg, /requested 40h ago and has not run/); assert.match(msg, /capture-requested-baselines\.js/); assert.match(msg, /not the laptop worker|server cron/);
  const normal = await protectVisibleChange({ site, mode: 'enforce', change, deps: deps({ status: 'requested', requested_at: new Date(Date.now() - 1 * 3_600_000).toISOString() }) });
  assert.equal(normal.pending, true); assert.doesNotMatch(describeProtection(normal), /has not run/);
});

const rows = [{ site_id: 1, template_key: 'site:library', requested_at: ago(30) }, { site_id: 2, template_key: 'page:/x', requested_at: ago(1) }, { site_id: 1, template_key: 'page:/y', requested_at: ago(26) }];
const fakeStore = (saved = []) => ({ BASELINE_OVERDUE_HOURS: () => 24, listRequestedBaselines: async ({ limit = 10 } = {}) => rows.slice(0, limit), saveBaseline: async (...a) => { saved.push(a); }, saveComponents: async () => {} });

test('the recovery report lists every request with its age and flags only the overdue ones; a site filter narrows it', async () => {
  const all = await reportQueue({ store: fakeStore(), now: NOW });
  assert.deepEqual(all.map((r) => [r.siteId, r.requestedHoursAgo, r.overdue]), [[1, 30, true], [2, 1, false], [1, 26, true]]);
  assert.deepEqual((await reportQueue({ store: fakeStore(), now: NOW, site: 2 })).map((r) => r.siteId), [2]);
});

test('--run for one site captures only that site\'s requests, through the production queue function', async () => {
  const seen = [];
  const res = await runNow({ store: fakeStore(), site: 1, limit: 5, run: async ({ deps: d }) => { const taken = await d.store.listRequestedBaselines({ limit: 5 }); seen.push(...taken); return taken.map((r) => ({ siteId: r.site_id, status: 'ready' })); } });
  assert.deepEqual(seen.map((r) => r.site_id), [1, 1]); assert.equal(res.ran.length, 2);
  assert.deepEqual((await runNow({ store: { ...fakeStore(), listRequestedBaselines: async () => [] }, run: async () => { throw new Error('nothing to run'); } })).ran, []);
});

test('the queue never leaves a request stuck on a failing capture: it becomes failed with the error, and the next request is still worked', async () => {
  const saved = [];
  const store = { listRequestedBaselines: async () => [{ site_id: 1, template_key: 'page:/a' }, { site_id: 2, template_key: 'page:/b' }], saveBaseline: async (id, key, v) => { saved.push([id, key, v.status, v.error || null]); }, saveComponents: async () => {} };
  let n = 0;
  const out = await runProtectionBaselineQueue({ limit: 5, deps: { store, loadSite: async (id) => ({ id, website_domain: 'example.test' }), originOf: () => 'https://example.test', capture: async () => { if (n++ === 0) throw new Error('browser crashed'); return { status: 'ready', tokens: { desktop: {} }, sampleUrls: ['x'] }; } } });
  assert.deepEqual(saved.map((s) => s.slice(0, 3)), [[1, 'page:/a', 'failed'], [2, 'page:/b', 'ready']]); assert.match(saved[0][3], /browser crashed/);
  assert.deepEqual(out.map((o) => o.status), ['failed', 'ready']);
});

// A capture where EVERY page failed to load used to be final: it returned `failed` without the skipped list, so the one retry (taken only for skipped pages) never ran.
const dead = () => ({ newContext: async () => ({ newPage: async () => ({ goto: async () => { throw new Error('net::ERR_TIMED_OUT'); } }), close: async () => {} }), close: async () => {} });
test('a capture whose every page failed to load reports what it skipped, so it is retried once and a good second capture wins', async () => {
  const first = await captureTemplateBaseline({ urls: ['https://a.test/x'], viewports: [{ name: 'desktop', width: 1280, height: 800 }], launchBrowserFn: async () => dead() });
  assert.equal(first.status, 'failed'); assert.equal(first.skipped.length, 1); assert.match(first.skipped[0].stage, /^navigation@/);
  const good = { status: 'ready', skipped: null, tokens: {} }; const calls = [];
  const seq = [first, good];
  const r = await captureWithRetry({}, { capture: async () => { calls.push(1); return seq.shift(); }, sleep: async () => {} });
  assert.equal(r, good); assert.equal(calls.length, 2);
  const still = await captureWithRetry({}, { capture: async () => first, sleep: async () => {} });
  assert.equal(still.status, 'failed', 'a second failure is stored as failed, never hidden');
});
test('a template with no pages or no browser is not retried (nothing to gain)', async () => {
  let n = 0; const r = await captureWithRetry({}, { capture: async () => { n++; return { status: 'failed', error: 'the template has no live pages to measure' }; }, sleep: async () => {} });
  assert.equal(r.status, 'failed'); assert.equal(n, 1);
});
