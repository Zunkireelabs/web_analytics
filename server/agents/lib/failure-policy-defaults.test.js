import { test } from 'node:test';
import assert from 'node:assert/strict';

// Owner, 2026-12-08: no generator is paused for the rest of a pass unless the limit is set on purpose.
test('the per-pass generator pause is off unless FAMILY_FAILURE_LIMIT / REFUSAL_FAMILY_LIMIT are set', async () => {
  delete process.env.FAMILY_FAILURE_LIMIT;
  delete process.env.REFUSAL_FAMILY_LIMIT;
  const off = await import('./failure-policy.js?defaults');
  assert.equal(off.FAMILY_FAILURE_LIMIT, Infinity);
  assert.equal(off.REFUSAL_FAMILY_LIMIT, Infinity);
  assert.equal(off.SYSTEMIC_FAILURE_LIMIT, 3, 'a real outage still stops the pass');
  process.env.REFUSAL_FAMILY_LIMIT = '2';
  const on = await import('./failure-policy.js?set');
  assert.equal(on.REFUSAL_FAMILY_LIMIT, 2);
  delete process.env.REFUSAL_FAMILY_LIMIT;
});
