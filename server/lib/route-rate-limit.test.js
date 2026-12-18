import test from 'node:test';
import assert from 'node:assert/strict';
import { routeRateLimit } from './route-rate-limit.js';

const call = (mw, siteId) => {
  const res = { code: 200, headers: {}, set(k, v) { this.headers[k] = v; }, status(c) { this.code = c; return this; }, json() { return this; } };
  let passed = false;
  mw({ siteId }, res, () => { passed = true; });
  return { passed, res };
};

test('blocks after max per site, keeps other sites open, sets Retry-After', () => {
  const mw = routeRateLimit({ windowMs: 60000, max: 2 });
  assert.ok(call(mw, 1).passed && call(mw, 1).passed);
  const blocked = call(mw, 1);
  assert.equal(blocked.passed, false);
  assert.equal(blocked.res.code, 429);
  assert.ok(Number(blocked.res.headers['Retry-After']) > 0);
  assert.ok(call(mw, 2).passed);
});
