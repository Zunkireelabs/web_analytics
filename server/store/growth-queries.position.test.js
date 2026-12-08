import test from 'node:test';
import assert from 'node:assert/strict';
import { toIntPosition } from './growth-queries.js';

test('toIntPosition rounds fractional GSC averages and nulls non-numbers', () => {
  assert.equal(toIntPosition(12.5), 13);
  assert.equal(toIntPosition('7.4'), 7);
  assert.equal(toIntPosition(3), 3);
  assert.equal(toIntPosition(null), null);
  assert.equal(toIntPosition(undefined), null);
  assert.equal(toIntPosition(NaN), null);
});
