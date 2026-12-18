import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const resolve = (p) => fileURLToPath(new URL(p, import.meta.url));

// A fake pool whose single client records every statement. `failOn` makes the first statement matching it throw.
let log; let failOn; let stored;
const client = {
  query: async (sql) => {
    const s = String(sql).trim().split(/\s+/).slice(0, 3).join(' ');
    log.push(s);
    if (failOn && String(sql).includes(failOn)) throw new Error('boom');
    if (String(sql).includes('SELECT impressions, clicks FROM gsc_daily')) return { rows: stored ? [stored] : [] };
    return { rows: [], rowCount: 0 };
  },
  release: () => log.push('RELEASE'),
};
mock.module(resolve('../db.js'), { namedExports: { query: async () => ({ rows: [] }), pool: { connect: async () => client } } });
const { upsertGsc } = await import('./upsert.js');

const day = (extra = {}) => ({ date: '2026-12-01', totals: { clicks: 0, impressions: 0, ctr: 0, position: 0 }, queries: [{ dim_value: 'q', clicks: 1, impressions: 1, ctr: 1, position: 1 }], pages: [], devices: [], countries: [], queryPages: [{ query: 'q', page: 'p', device: 'd', country: 'c', clicks: 1, impressions: 1, ctr: 1, position: 1 }], ...extra });

beforeEach(() => { log = []; failOn = null; stored = null; });

describe('upsertGsc', () => {
  test('writes the whole day in one transaction', async () => {
    await upsertGsc(1, day());
    assert.equal(log[0], 'BEGIN'); assert.ok(log.includes('COMMIT')); assert.equal(log.at(-1), 'RELEASE');
    assert.ok(!log.includes('ROLLBACK'));
  });
  test('a failure part-way rolls the whole day back (no day with totals but partial breakdowns)', async () => {
    failOn = 'INSERT INTO gsc_query_page';
    await assert.rejects(upsertGsc(1, day()), /boom/);
    assert.ok(log.includes('ROLLBACK')); assert.ok(!log.includes('COMMIT')); assert.equal(log.at(-1), 'RELEASE');
  });
  test('an empty API answer never overwrites a day that already has traffic', async () => {
    stored = { impressions: 50, clicks: 3 };
    const r = await upsertGsc(1, day({ meta: { empty: true } }));
    assert.equal(r.skipped, 'empty-response');
    assert.ok(!log.some((s) => s.startsWith('INSERT')));
  });
  test('an empty answer for a day with nothing stored still records the zero row', async () => {
    const r = await upsertGsc(1, day({ meta: { empty: true } }));
    assert.equal(r.skipped, null);
    assert.ok(log.some((s) => s.startsWith('INSERT')));
  });
});
