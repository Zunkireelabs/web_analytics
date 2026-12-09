import test from 'node:test';
import assert from 'node:assert/strict';
import { stripLongDashes } from './no-long-dashes.js';

test('replaces long dashes with commas, hyphens for ranges', () => {
  assert.equal(stripLongDashes('a tool — the SaaS model — hands you'), 'a tool, the SaaS model, hands you');
  assert.equal(stripLongDashes('word—word'), 'word, word');
  assert.equal(stripLongDashes('in 2020–2024 and 3 – 5 days'), 'in 2020-2024 and 3-5 days');
  assert.equal(stripLongDashes('two ——  dashes'), 'two, dashes');
});
test('leaves text without long dashes alone, and keeps JSON valid', () => {
  assert.equal(stripLongDashes('plain-text, no dash'), 'plain-text, no dash');
  const raw = '{"a":"x — y","b":["p – q"]}';
  assert.deepEqual(JSON.parse(stripLongDashes(raw)), { a: 'x, y', b: ['p, q'] });
  assert.equal(stripLongDashes(null), null);
});
