import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPageCache } from './fetch-cache.js';

test('100 pages asked for at once are fetched a few at a time, each page once', async () => {
  let now = 0; let peak = 0; let calls = 0;
  const get = createPageCache({ fetchPage: async (u) => { calls++; peak = Math.max(peak, ++now); await new Promise((r) => setTimeout(r, 2)); now--; return { ok: true, u }; } });
  const urls = Array.from({ length: 100 }, (_, i) => `https://a.test/${i}`);
  const out = await Promise.all([...urls, ...urls].map(get));
  assert.equal(calls, 100); assert.ok(peak <= 5, `peak ${peak}`); assert.equal(out[0], out[100]);
});
