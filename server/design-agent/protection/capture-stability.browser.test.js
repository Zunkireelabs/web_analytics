// Two captures of the SAME site must agree. Real pages break that in two ways: they come back degraded on some loads (a data request fails, the page renders without its body region) and they
// can still be building their region when `load` fires. Pinned here on a local server that behaves exactly like that, plus the honest report when a page never yields a region.
// Run: DATABASE_URL=postgres://test:test@localhost:5432/test node --experimental-test-module-mocks --test <file>. No database, nothing leaves 127.0.0.1. Skipped when no browser can launch.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { captureTemplateBaseline, measureBodyWhenReady, captureWithRetry } from './capture-baseline.js';

const SENT = 'A representative sentence of real article copy that is long enough to count as a body paragraph and to wrap across several lines in the column. ';
const P = (n = 2) => `<p>${SENT.repeat(n)}</p>`;
const CSS = 'body{margin:0;font:17px/1.6 Georgia,serif;color:#222}.post{max-width:640px;margin:0 auto;padding:0 20px}.post h2{font-size:28px}';
const FULL = `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${CSS}</style></head><body><main><article class="post"><h1>Post</h1>${P()}${P()}<h2>One</h2>${P()}${P()}</article></main></body></html>`;
const DEGRADED = `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${CSS}</style></head><body><p>Loading</p></body></html>`;
// renders its article only 900 ms after load, like a client-rendered page
const LATE = `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${CSS}</style></head><body><main id="m"></main><script>window.addEventListener('load',function(){setTimeout(function(){document.getElementById('m').innerHTML=${JSON.stringify(`<article class="post"><h1>Post</h1>${P()}${P()}<h2>One</h2>${P()}${P()}</article>`)}},900)})</script></body></html>`;

let server; let base; let canLaunch = true; const hits = {};
const launch = () => chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
before(async () => {
  server = http.createServer((req, res) => {
    const path = req.url.split('?')[0]; hits[path] = (hits[path] || 0) + 1; let html = 'nope';
    if (path.startsWith('/flaky')) html = hits[path] <= 2 ? DEGRADED : FULL; // the first two loads of each page are degraded, the third is complete
    else if (path === '/broken') html = DEGRADED; else if (path === '/late') html = LATE; else if (path === '/ok') html = FULL;
    res.writeHead(html === 'nope' ? 404 : 200, { 'content-type': 'text/html' }); res.end(html);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  try { const b = await launch(); await b.close(); } catch { canLaunch = false; }
});
after(() => server?.close());
const cap = (paths) => captureTemplateBaseline({ urls: paths.map((p) => `${base}${p}`), launchBrowserFn: launch, navTimeoutMs: 20000 });

describe('a page that is degraded on some loads, or late, is still sampled, the same way every time', () => {
  test('degraded on its first two loads: re-loaded until it has its region, so it IS sampled (a capture that used to drop it)', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    for (let run = 0; run < 3; run++) {
      const b = await cap([`/flaky${run}`, '/ok']);
      assert.equal(b.sampleUrls.length, 2, `run ${run}: both pages sampled, got ${JSON.stringify(b.sampleUrls)} skipped ${JSON.stringify(b.skipped)}`);
      assert.equal(b.skipped, null); assert.notEqual(b.confidence, 'partial-sample');
    }
  });
  test('a page that builds its region after load is waited for', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await cap(['/late', '/ok']); assert.equal(b.sampleUrls.length, 2, JSON.stringify(b.skipped));
  });
  test('three captures of the same pair agree on tokens and sample set', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const sig = (b) => JSON.stringify({ s: b.sampleUrls.map((u) => new URL(u).pathname), st: b.status, d: b.tokens.desktop?.p, m: b.tokens.mobile?.p });
    const runs = []; for (let i = 0; i < 3; i++) runs.push(sig(await cap(['/late', '/ok'])));
    assert.equal(new Set(runs).size, 1, runs.join('\n'));
  });
});

describe('a page that never yields a region is reported, not silently dropped', () => {
  test('always degraded: not sampled, and `skipped` names the page and the stage; the capture does not claim a full sample', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await cap(['/broken', '/ok']);
    assert.deepEqual(b.sampleUrls.map((u) => new URL(u).pathname), ['/ok']);
    assert.deepEqual(b.skipped.map((x) => x.stage).sort(), ['body-region@desktop', 'body-region@mobile']); assert.ok(b.skipped.every((x) => /\/broken$/.test(x.url)));
    assert.equal(b.confidence, 'partial-sample', 'a capture that could not read a page says so');
    const only = await cap(['/broken']); assert.equal(only.status, 'failed');
  });
  test('a page that is unreachable is reported with its navigation error', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await captureTemplateBaseline({ urls: ['http://127.0.0.1:1/x', `${base}/ok`], launchBrowserFn: launch, navTimeoutMs: 3000 });
    assert.ok(b.skipped?.some((x) => /^navigation@/.test(x.stage) && /127\.0\.0\.1:1/.test(x.url)), JSON.stringify(b.skipped));
  });
});

test('measureBodyWhenReady: no reload when the region is there; reloads only as needed and never more than asked', async () => {
  const mk = (foundAfterReloads) => { let reloads = 0; const page = { reload: async () => { reloads++; }, waitForTimeout: async () => {}, evaluate: async (fn) => (fn.name === 'measureBodyInPage' ? { found: reloads >= foundAfterReloads } : undefined) }; return { page, count: () => reloads }; };
  let m = mk(0); assert.equal((await measureBodyWhenReady(m.page)).found, true); assert.equal(m.count(), 0);
  m = mk(2); assert.equal((await measureBodyWhenReady(m.page)).found, true); assert.equal(m.count(), 2);
  m = mk(99); assert.equal((await measureBodyWhenReady(m.page, { reloads: 2 })).found, false); assert.equal(m.count(), 2);
});

test('captureWithRetry: one more capture only when pages were skipped; keeps the one that read more, the first on a tie; still partial stays labelled partial', async () => {
  const seq = (...rs) => { let i = 0; const calls = []; return { capture: async () => { calls.push(i); return rs[i++]; }, calls }; };
  const no = { sleep: async () => {} };
  const clean = { status: 'ready', skipped: null, confidence: 'agreeing-samples' };
  let q = seq(clean, { status: 'ready', skipped: [1] }); assert.equal(await captureWithRetry({}, { ...q, ...no }), clean); assert.equal(q.calls.length, 1, 'a complete capture is not repeated');
  const partial = { status: 'ready', skipped: [1, 2], confidence: 'partial-sample' }; const better = { status: 'ready', skipped: [1] }; const worse = { status: 'ready', skipped: [1, 2, 3] };
  q = seq(partial, better); assert.equal(await captureWithRetry({}, { ...q, ...no }), better);
  q = seq(partial, worse); assert.equal(await captureWithRetry({}, { ...q, ...no }), partial, 'a worse second capture is not taken');
  q = seq(partial, { status: 'ready', skipped: [3, 4] }); assert.equal(await captureWithRetry({}, { ...q, ...no }), partial, 'a tie keeps the first');
  q = seq(partial, { status: 'failed', error: 'x' }); assert.equal(await captureWithRetry({}, { ...q, ...no }), partial, 'a failed retry never replaces a usable capture');
  q = seq(partial, better, clean); assert.equal(q.calls.length === 0 && (await captureWithRetry({}, { ...q, ...no, attempts: 2 })) === better, true); assert.equal(q.calls.length, 2, 'bounded by attempts');
});
