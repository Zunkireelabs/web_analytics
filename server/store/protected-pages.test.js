import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { getProtectedPageSet, clearProtectedPagesCache } from './protected-pages.js';

beforeEach(() => clearProtectedPagesCache());

describe('getProtectedPageSet', () => {
  test('a failed lookup fails CLOSED (unknown) and is cached, so one hiccup is not retried per call', async () => {
    const err = console.error; console.error = () => {};
    try {
      let calls = 0;
      const run = async () => { calls++; throw new Error('db down'); };
      const a = await getProtectedPageSet(1, { run, now: 1000 });
      const b = await getProtectedPageSet(1, { run, now: 2000 });
      assert.equal(a.unknown, true);
      assert.equal(a.pages.size, 0);
      assert.equal(b, a);
      assert.equal(calls, 1);
    } finally { console.error = err; }
  });
  test('a site with no GSC rows is known-empty, not unknown', async () => {
    const r = await getProtectedPageSet(2, { run: async () => ({ rows: [] }), now: 1 });
    assert.equal(r.unknown, false);
    assert.equal(r.pages.size, 0);
  });
  test('the cache expires after ten minutes and is per site', async () => {
    let calls = 0;
    const run = async () => { calls++; return { rows: [] }; };
    await getProtectedPageSet(3, { run, now: 0 });
    await getProtectedPageSet(3, { run, now: 9 * 60_000 });
    await getProtectedPageSet(4, { run, now: 9 * 60_000 });
    assert.equal(calls, 2);
    await getProtectedPageSet(3, { run, now: 11 * 60_000 });
    assert.equal(calls, 3);
  });
});
