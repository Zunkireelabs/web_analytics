import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { healthHandler } from './health.js';
import { dbSslOption } from './db-ssl.js';

const serve = async (pool) => {
  const app = express(); app.get('/api/health', healthHandler(pool));
  const srv = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  const get = async (q = '') => { const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/health${q}`); return { status: res.status, body: await res.json() }; };
  return { get, close: () => srv.close() };
};

test('plain health is liveness only: never touches the database, even when it is down', async () => {
  let calls = 0; const s = await serve({ query: async () => { calls++; throw new Error('down'); } });
  assert.deepEqual(await s.get(), { status: 200, body: { ok: true } });
  assert.equal(calls, 0); s.close();
});
test('deep health: 200 when the database answers, 503 when it does not (no error text leaked)', async () => {
  const up = await serve({ query: async () => ({}) });
  assert.deepEqual(await up.get('?deep=1'), { status: 200, body: { ok: true, db: 'up' } }); up.close();
  const down = await serve({ query: async () => { throw new Error('password authentication failed for user x'); } });
  assert.deepEqual(await down.get('?deep=1'), { status: 503, body: { ok: false, db: 'down' } }); down.close();
});
test('deep=anything-else is plain', async () => {
  const s = await serve({ query: async () => { throw new Error('x'); } });
  assert.equal((await s.get('?deep=true')).status, 200); s.close();
});
test('ssl option: off, default (TLS without verify, as before), verify on', () => {
  assert.equal(dbSslOption({ DB_SSL: 'off' }), false);
  assert.deepEqual(dbSslOption({}), { rejectUnauthorized: false });
  assert.deepEqual(dbSslOption({ DB_SSL_VERIFY: 'on' }), { rejectUnauthorized: true });
  assert.deepEqual(dbSslOption({ DB_SSL_VERIFY: 'yes' }), { rejectUnauthorized: false });
  assert.equal(dbSslOption({ DB_SSL: 'off', DB_SSL_VERIFY: 'on' }), false);
});
