import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ingestDates, summarizeIngest } from './isolate.js';

const quiet = { error() {} };
const ok = (date) => ({ date, meta: { status: 'ok' } });

describe('ingestDates', () => {
  test('a throw on date 2 still ingests dates 3 and 4', async () => {
    const written = [];
    const r = await ingestDates({
      source: 'gsc', siteId: 1, dates: ['d1', 'd2', 'd3', 'd4'], log: quiet,
      fetchDay: async (d) => { if (d === 'd2') throw new Error('quota'); return ok(d); },
      writeDay: async (x) => { written.push(x.date); },
    });
    assert.deepEqual(written, ['d1', 'd3', 'd4']);
    assert.equal(r.failed, 1);
    assert.deepEqual(r.errors, [{ source: 'gsc', date: 'd2', error: 'quota' }]);
    assert.equal(r.days.find((d) => d.date === 'd2').status, 'error');
  });
  test('a failing WRITE is isolated the same way', async () => {
    const r = await ingestDates({
      source: 'ga4', siteId: 1, dates: ['a', 'b'], log: quiet,
      fetchDay: async (d) => ok(d),
      writeDay: async (x) => { if (x.date === 'a') throw new Error('db down'); },
    });
    assert.equal(r.failed, 1); assert.equal(r.ok, 1);
  });
  test('reports empty and truncated days, and records every date (also the failed one)', async () => {
    const recorded = [];
    const r = await ingestDates({
      source: 'gsc', siteId: 7, dates: ['a', 'b', 'c'], log: quiet,
      fetchDay: async (d) => (d === 'c' ? Promise.reject(new Error('x')) : { date: d, meta: d === 'a' ? { status: 'truncated', truncated: ['query'], rowCount: 5, rowLimit: 5 } : { status: 'empty' } }),
      writeDay: async () => ({}),
      record: async (siteId, e) => { recorded.push([siteId, e.date, e.status]); },
    });
    assert.deepEqual(recorded, [[7, 'a', 'truncated'], [7, 'b', 'empty'], [7, 'c', 'error']]);
    assert.match(summarizeIngest([r]), /1 of 3 day\(s\) failed.*row cap.*came back empty/);
  });
  test('a skipped (empty-response) write is reported as empty, and a failing recorder never fails the ingest', async () => {
    const r = await ingestDates({
      source: 'gsc', siteId: 1, dates: ['a'], log: quiet,
      fetchDay: async (d) => ok(d), writeDay: async () => ({ skipped: 'empty-response' }),
      record: async () => { throw new Error('table missing'); },
    });
    assert.equal(r.days[0].status, 'empty'); assert.equal(r.failed, 0);
  });
  test('summarizeIngest is null when everything is fine', async () => {
    const r = await ingestDates({ source: 'gsc', siteId: 1, dates: ['a'], fetchDay: async (d) => ok(d), writeDay: async () => {} });
    assert.equal(summarizeIngest([r]), null);
  });
});
