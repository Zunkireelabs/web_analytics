import { test } from 'node:test';
import assert from 'node:assert/strict';
import { recoverFromReadOnly } from './read-only-recovery.js';

// A fake pool. 'ro' connections carry the session default default_transaction_read_only=on: a write is refused (25006) unless the transaction said READ WRITE.
// 'hard' connections refuse every write (a real read-only server). Clients released with an error are the ones pg-pool destroys.
function fakePool(plan) {
  const log = { destroyed: 0, executed: 0, checkouts: 0, sql: [] };
  const refuse = () => Object.assign(new Error('cannot execute INSERT in a read-only transaction'), { code: '25006' });
  const pool = {
    async connect() {
      const mode = plan[Math.min(log.checkouts++, plan.length - 1)];
      let rw = false;
      return {
        async query(sql) {
          log.sql.push(sql);
          if (sql === 'BEGIN READ WRITE') { rw = true; return {}; }
          if (sql === 'COMMIT' || sql === 'ROLLBACK') { rw = false; return {}; }
          if (mode === 'boom') throw new Error('syntax error');
          if (mode === 'hard' || (mode === 'ro' && !rw)) throw refuse();
          log.executed++; return { rows: [{ sql }], rowCount: 1 };
        },
        release(err) { if (err) log.destroyed++; },
      };
    },
    async query() { throw new Error('original pool.query must not be used'); },
  };
  return { pool: recoverFromReadOnly(pool, { backoffMs: 1, log: () => {} }), log };
}

test('a write refused by a read-only session default is repeated in a READ WRITE transaction: it runs once and the bad connection is dropped', async () => {
  const { pool, log } = fakePool(['ro']);
  const r = await pool.query('INSERT x');
  assert.equal(r.rowCount, 1); assert.equal(log.executed, 1); assert.equal(log.destroyed, 1);
  assert.deepEqual(log.sql.filter((s) => /^(BEGIN|COMMIT)/.test(s)), ['BEGIN READ WRITE', 'COMMIT']);
});

test('when the server itself refuses writes the error reaches the caller after the retries, and nothing ran', async () => {
  const { pool, log } = fakePool(['hard']);
  await assert.rejects(() => pool.query('INSERT x'), (e) => e.code === '25006');
  assert.equal(log.executed, 0);
});

test('any other error is not retried', async () => {
  const { pool, log } = fakePool(['boom']);
  await assert.rejects(() => pool.query('SELEC'), /syntax/);
  assert.equal(log.checkouts, 1);
});

test('a statement that works the first time is not wrapped', async () => {
  const { pool, log } = fakePool(['ok']);
  await pool.query('SELECT 1'); assert.deepEqual(log.sql, ['SELECT 1']);
});

test('a transaction client that met a read-only backend is destroyed on release, not returned to the pool', async () => {
  const { pool, log } = fakePool(['ro']);
  const c = await pool.connect();
  await assert.rejects(() => c.query('UPDATE y'), (e) => e.code === '25006');
  c.release();
  assert.equal(log.destroyed, 1);
  const { pool: p2, log: l2 } = fakePool(['ok']);
  const c2 = await p2.connect(); await c2.query('SELECT 1'); c2.release(); assert.equal(l2.destroyed, 0);
});

test('a stand-in pool without connect() is left alone (tests that fake pg must still be able to import db.js)', () => {
  const fake = { query: async () => ({ rows: [] }) };
  const before = fake.query;
  assert.doesNotThrow(() => recoverFromReadOnly(fake));
  assert.equal(fake.query, before);
});
