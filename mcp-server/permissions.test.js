import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { atLeast, PERMISSION_LEVELS } from './permissions.js';
import { requireLevel, errorResult, withErrorHandling, jsonResult, dateStr } from './tools/shared.js';

describe('permission tiers', () => {
  test('every tier is at least itself and every lower tier, never a higher one', () => {
    PERMISSION_LEVELS.forEach((a, i) => PERMISSION_LEVELS.forEach((b, j) => assert.equal(atLeast(a, b), i >= j, `${a} vs ${b}`)));
  });
  test('an unknown or missing level fails closed, even against read_only', () => {
    for (const bad of [undefined, null, '', 'root', 'ADMIN']) assert.equal(atLeast(bad, 'read_only'), false);
  });
  test('requireLevel passes null when allowed and an error result when not', () => {
    assert.equal(requireLevel('admin', 'automation'), null);
    const r = requireLevel('read_only', 'admin');
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /"admin"/);
  });
});

describe('tool result helpers', () => {
  test('errorResult carries the structured fields only when present', () => {
    const body = JSON.parse(errorResult(Object.assign(new Error('nope'), { status: 409, reason: 'held', draftStatus: 'pending' })).content[0].text);
    assert.deepEqual(body, { error: 'nope', reason: 'held', status: 'pending' });
  });
  test('an httpError keeps its detail; any other error is reported generically and never leaks its message', async () => {
    const log = console.error; console.error = () => {};
    try {
      const known = await withErrorHandling('t', async () => { throw Object.assign(new Error('bad input'), { status: 400 }); })();
      assert.match(known.content[0].text, /bad input/);
      const raw = await withErrorHandling('t', async () => { throw new Error('connect ECONNREFUSED db.internal:5432'); })();
      assert.equal(raw.isError, true);
      assert.equal(raw.content[0].text, 'Internal server error.');
    } finally { console.error = log; }
  });
  test('a successful handler result passes through untouched', async () => {
    const out = jsonResult({ a: 1 });
    assert.deepEqual(await withErrorHandling('t', async () => out)(), out);
  });
  test('dateStr accepts YYYY-MM-DD only', () => {
    assert.equal(dateStr.safeParse('2026-12-17').success, true);
    for (const bad of ['2026-12-1', '17-12-2026', '2026-12-17T00:00', '']) assert.equal(dateStr.safeParse(bad).success, false);
  });
});
