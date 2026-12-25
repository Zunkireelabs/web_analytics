import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { hit, authRateLimit } from './rate-limit.js';

const mkRes = () => ({ code: 200, headers: {}, body: null, set(k, v) { this.headers[k] = v; return this; }, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } });

describe('hit', () => {
  test('within the limit is allowed, past it is not', async () => {
    let n = 0;
    // hit() now and then also sends a cleanup DELETE through `run`; it must not count.
    const run = async (sql) => ({ rows: [{ count: sql.startsWith('DELETE') ? n : ++n, retry_after: 120 }] });
    assert.equal((await hit('k', 2, 60, { run })).allowed, true);
    assert.equal((await hit('k', 2, 60, { run })).allowed, true);
    const third = await hit('k', 2, 60, { run });
    assert.deepEqual([third.allowed, third.retryAfter], [false, 120]);
  });
  test('a broken store still lets people in, but the limit holds (it no longer fails open)', async () => {
    const run = async () => { throw new Error('db down'); };
    assert.equal((await hit('mem-a', 2, 60, { run })).allowed, true);
    assert.equal((await hit('mem-a', 2, 60, { run })).allowed, true);
    const third = await hit('mem-a', 2, 60, { run });
    assert.equal(third.allowed, false);
    assert.ok(third.retryAfter > 0 && third.retryAfter <= 60);
  });
  test('the in-memory fallback counts per key: one noisy address does not block another', async () => {
    const run = async () => { throw new Error('db down'); };
    for (let i = 0; i < 3; i++) await hit('mem-b', 1, 60, { run });
    assert.equal((await hit('mem-b', 1, 60, { run })).allowed, false);
    assert.equal((await hit('mem-c', 1, 60, { run })).allowed, true);
  });
  test('APP_INSTANCES splits the fallback limit so N instances together stay near the real limit', async () => {
    const run = async () => { throw new Error('db down'); };
    process.env.APP_INSTANCES = '4';
    try {
      assert.equal((await hit('mem-e', 8, 60, { run })).allowed, true);
      assert.equal((await hit('mem-e', 8, 60, { run })).allowed, true);
      assert.equal((await hit('mem-e', 8, 60, { run })).allowed, false, '8 / 4 instances = 2 per instance');
      assert.equal((await hit('mem-f', 2, 60, { run })).allowed, true, 'a split never drops below one');
    } finally { delete process.env.APP_INSTANCES; }
  });
  test('once the store is back its count rules again', async () => {
    const down = async () => { throw new Error('db down'); };
    await hit('mem-d', 1, 60, { run: down }); await hit('mem-d', 1, 60, { run: down });
    const up = async () => ({ rows: [{ count: 1, retry_after: 60 }] });
    assert.equal((await hit('mem-d', 1, 60, { run: up })).allowed, true);
  });
});

describe('authRateLimit', () => {
  const mk = (hitFn) => authRateLimit({ hitFn, limits: { '/login': { ip: [2, 60], email: [1, 60] } } });
  test('other paths and methods pass through untouched', async () => {
    let called = 0; const mw = mk(async () => { called++; return { allowed: true }; });
    await mw({ method: 'GET', path: '/login', ip: '1.1.1.1', body: {} }, mkRes(), () => {});
    await mw({ method: 'POST', path: '/other', ip: '1.1.1.1', body: {} }, mkRes(), () => {});
    assert.equal(called, 0);
  });
  test('limits by IP and by normalised address, and 429s with Retry-After', async () => {
    const seen = [];
    const mw = mk(async (key) => { seen.push(key); return key.startsWith('em:') ? { allowed: false, retryAfter: 90 } : { allowed: true }; });
    const res = mkRes(); let nexted = false;
    await mw({ method: 'POST', path: '/login', ip: '9.9.9.9', body: { email: ' A@B.com ' } }, res, () => { nexted = true; });
    assert.deepEqual(seen, ['ip:/login:9.9.9.9', 'em:/login:a@b.com']);
    assert.equal(res.code, 429);
    assert.equal(res.headers['Retry-After'], '90');
    assert.equal(res.body.code, 'RATE_LIMITED');
    assert.equal(nexted, false);
  });
  test('case and a trailing slash do not slip past the limit', async () => {
    for (const path of ['/LOGIN', '/login/', '/Login//']) {
      const seen = [];
      const mw = mk(async (key) => { seen.push(key); return { allowed: false, retryAfter: 60 }; });
      const res = mkRes();
      await mw({ method: 'POST', path, ip: '9.9.9.9', body: { email: 'a@b.com' } }, res, () => {});
      assert.equal(res.code, 429, path);
      assert.equal(seen[0], 'ip:/login:9.9.9.9');
    }
  });
  test('an allowed request goes on', async () => {
    const mw = mk(async () => ({ allowed: true })); let nexted = false;
    await mw({ method: 'POST', path: '/login', ip: '1.1.1.1', body: { email: 'a@b.com' } }, mkRes(), () => { nexted = true; });
    assert.equal(nexted, true);
  });
});
