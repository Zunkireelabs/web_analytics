import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withFetchDeadline } from './fetch-deadline.js';

test('a request that ignores its cancel signal still ends at the deadline, as a timeout', async () => {
  let aborted = false;
  const started = Date.now();
  await assert.rejects(withFetchDeadline(30, (signal) => { signal.addEventListener('abort', () => { aborted = true; }); return new Promise(() => {}); }), { name: 'AbortError' });
  assert.ok(Date.now() - started < 1000); assert.equal(aborted, true);
});
test('a normal answer and a normal error pass through', async () => {
  assert.equal(await withFetchDeadline(1000, async () => 'ok'), 'ok');
  await assert.rejects(withFetchDeadline(1000, async () => { throw new TypeError('network'); }), TypeError);
});
