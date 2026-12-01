import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recordStepFailure, recentStepFailures } from './cron-step-errors.js';

test('a crash is recorded as one upsert keyed by step and error shape', async () => {
  const calls = [];
  await recordStepFailure('keyword schedule', new Error("Unexpected token 'export'"), { run: async (sql, params) => { calls.push({ sql, params }); return { rows: [] }; } });
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /ON CONFLICT \(step, shape\) DO UPDATE SET count = cron_step_errors\.count \+ 1/);
  assert.equal(calls[0].params[0], 'keyword schedule');
  assert.match(calls[0].params[2], /Unexpected token/);
});

test('recording never throws, even when the table or database is missing', async () => {
  await assert.doesNotReject(() => recordStepFailure('x', new Error('boom'), { run: async () => { throw new Error('relation "cron_step_errors" does not exist'); } }));
});

test('recent failures are read for a window of days', async () => {
  let seen;
  const rows = await recentStepFailures({ days: 2, run: async (sql, params) => { seen = params; return { rows: [{ step: 's', message: 'm', count: 1 }] }; } });
  assert.deepEqual(seen, [2]); assert.equal(rows.length, 1);
});
