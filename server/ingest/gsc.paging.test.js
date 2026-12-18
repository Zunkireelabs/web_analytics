import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const resolve = (p) => fileURLToPath(new URL(p, import.meta.url));

// The Search Console client is faked per test through this variable.
let sc;
mock.module(resolve('../auth/google.js'), { namedExports: { getSearchConsole: async () => sc } });
const { fetchAllRows, fetchGscForDate } = await import('./gsc.js');

const rows = (n, offset = 0) => Array.from({ length: n }, (_, i) => ({ keys: [`k${offset + i}`], clicks: 1, impressions: 2, ctr: 0.5, position: 3 }));
const fake = (handler) => ({ searchanalytics: { query: async (arg) => ({ data: { rows: handler(arg.requestBody) } }) } });

describe('fetchAllRows', () => {
  test('pages with startRow until a short page, and is not truncated', async () => {
    const calls = [];
    const client = fake((b) => { calls.push([b.startRow, b.rowLimit]); const all = rows(120); return all.slice(b.startRow, b.startRow + b.rowLimit); });
    const r = await fetchAllRows(client, { siteUrl: 's', startDate: 'd' }, 1000, { pageSize: 50 });
    assert.equal(r.rows.length, 120); assert.equal(r.truncated, false);
    assert.deepEqual(calls, [[0, 50], [50, 50], [100, 50]]);
  });
  test('stops at the cap with a full page and reports truncated', async () => {
    const client = fake((b) => rows(b.rowLimit, b.startRow));
    const r = await fetchAllRows(client, { siteUrl: 's' }, 100, { pageSize: 50 });
    assert.equal(r.rows.length, 100); assert.equal(r.truncated, true);
  });
  test('a hard page ceiling stops a response that never ends', async () => {
    let n = 0;
    const client = fake((b) => { n++; return rows(b.rowLimit, b.startRow); });
    const r = await fetchAllRows(client, { siteUrl: 's' }, 1e9, { pageSize: 10, maxPages: 3 });
    assert.equal(n, 3); assert.equal(r.rows.length, 30);
  });
});

describe('fetchGscForDate meta', () => {
  const site = { id: 5, gsc_property: 'sc-domain:example.com', website_domain: null };
  test('an empty API answer is flagged empty, not silently stored as traffic', async () => {
    sc = fake(() => []);
    const d = await fetchGscForDate(site, '2026-12-01');
    assert.equal(d.meta.empty, true); assert.equal(d.meta.status, 'empty');
    assert.equal(d.totals.clicks, 0);
  });
  test('a request that returns exactly its row cap is flagged truncated', async () => {
    sc = fake((b) => (b.dimensions.length === 0 ? rows(1) : b.dimensions.join() === 'query' ? rows(b.rowLimit) : rows(3)));
    const d = await fetchGscForDate(site, '2026-12-01');
    assert.equal(d.meta.status, 'truncated'); assert.deepEqual(d.meta.truncated, ['query']);
  });
  test('a normal day is ok', async () => {
    sc = fake((b) => rows(b.dimensions.length === 0 ? 1 : 3));
    const d = await fetchGscForDate(site, '2026-12-01');
    assert.equal(d.meta.status, 'ok'); assert.deepEqual(d.meta.truncated, []);
  });
});
