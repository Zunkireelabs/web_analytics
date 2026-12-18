import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dateStr, jsonResult, requireLevel, errorResult, withErrorHandling } from './shared.js';

test('dateStr accepts YYYY-MM-DD only', () => {
  assert.equal(dateStr.safeParse('2026-12-17').success, true);
  for (const bad of ['2026-12-1', '17-12-2026', '2026/12/17', '', '2026-12-17T00:00']) assert.equal(dateStr.safeParse(bad).success, false, bad);
});

test('requireLevel: a lower tier is refused, an equal or higher one passes, and an unknown level fails closed', () => {
  assert.equal(requireLevel('automation', 'ai_actions'), null);
  assert.equal(requireLevel('ai_actions', 'ai_actions'), null);
  assert.equal(requireLevel('read_only', 'ai_actions').isError, true);
  assert.equal(requireLevel('root', 'read_only').isError, true, 'a corrupt level must not match read_only');
  assert.equal(requireLevel(undefined, 'read_only').isError, true);
  assert.match(requireLevel('read_only', 'admin').content[0].text, /"admin"/);
});

test('jsonResult wraps data as one text block', () => assert.deepEqual(JSON.parse(jsonResult({ a: 1 }).content[0].text), { a: 1 }));

test('errorResult carries the httpError fields that exist and no others', () => {
  const e = Object.assign(new Error('nope'), { status: 409, reason: 'busy', draftStatus: 'approved' });
  assert.deepEqual(JSON.parse(errorResult(e).content[0].text), { error: 'nope', reason: 'busy', status: 'approved' });
});

test('withErrorHandling: a recognised httpError keeps its detail; anything else is a generic message with no internals leaked', async (t) => {
  t.mock.method(console, 'error', () => {});
  const known = await withErrorHandling('x', async () => { throw Object.assign(new Error('draft is locked'), { status: 409 }); })();
  assert.match(known.content[0].text, /draft is locked/);
  const raw = await withErrorHandling('x', async () => { throw new Error('connection to db.internal:5432 refused'); })();
  assert.equal(raw.isError, true); assert.equal(raw.content[0].text, 'Internal server error.');
  assert.deepEqual(await withErrorHandling('x', async (a) => ({ ok: a }))(3), { ok: 3 });
});
