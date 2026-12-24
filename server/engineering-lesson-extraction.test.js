import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
mock.module('openai', { defaultExport: class { constructor() { throw new Error('a paid API must not be used'); } } }); // the real one does not load under the mocking loader
let online = true; const sent = [];
const real = await import('./lib/claude-worker-provider.js');
mock.module(new URL('./lib/claude-worker-provider.js', import.meta.url).href, { namedExports: {
  ...real,
  routeCall: (o) => real.routeCall(o, { online: async () => online }),
  callViaWorker: async (o) => { sent.push(o); return '{"isCodeBugFix": true, "reason": "r"}'; },
} });
const { classifyBugFix } = await import('./engineering-lesson-extraction.js');

test('the lesson step asks the Claude worker, and with it offline fails instead of calling a paid API', async () => {
  assert.equal((await classifyBugFix({ message: 'fix', diff: 'd' })).isCodeBugFix, true);
  assert.equal(sent.length, 1);
  online = false;
  await assert.rejects(() => classifyBugFix({ message: 'fix', diff: 'd' }), /worker is not connected/);
  assert.equal(sent.length, 1);
});
