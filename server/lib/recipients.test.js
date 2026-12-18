import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseRecipients } from './recipients.js';

test('trims, lower-cases, de-duplicates and joins', () => {
  assert.deepEqual(parseRecipients('  A@Example.com ;b@example.com, a@example.com '), { ok: true, value: 'a@example.com, b@example.com' });
});
test('empty or null clears the recipient', () => {
  for (const v of [null, undefined, '', '  ', ' , ']) assert.deepEqual(parseRecipients(v), { ok: true, value: null });
});
test('rejects malformed addresses', () => {
  for (const v of ['nope', 'a@b', 'a b@c.com', 'Name <a@b.com>', 'a@b.com, bad']) assert.equal(parseRecipients(v).ok, false, v);
});
