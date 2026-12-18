// Global browser slots against a REAL Postgres, with separate pools standing in for separate workers.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { createBrowserSlots, BrowserCapacityError } from './browser-slots.js';

const mkPool = () => new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: false, max: 4 });
const runOn = (pool) => (t, p) => pool.query(t, p);
const workerA = mkPool(); const workerB = mkPool(); const workerC = mkPool();
after(async () => { await Promise.all([workerA.end(), workerB.end(), workerC.end()].map((p) => p.catch(() => {}))); });

describe('global browser slots across workers', () => {
  test('2 slots shared by 3 workers: the third waits until one is released', async () => {
    const opts = { slots: 2, waitMs: 3000, pollMs: 20 };
    const a = createBrowserSlots({ ...opts, run: runOn(workerA) });
    const b = createBrowserSlots({ ...opts, run: runOn(workerB) });
    const c = createBrowserSlots({ ...opts, run: runOn(workerC) });
    const relA = await a.acquire(); const relB = await b.acquire();
    let cGot = false;
    const pending = c.acquire().then((rel) => { cGot = true; return rel; });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(cGot, false, 'no third browser while two are running anywhere');
    await relA();
    const relC = await pending;
    assert.equal(cGot, true);
    await relB(); await relC();
  });

  test('a full house times out with a TRANSIENT capacity error (the item is pending, not failed)', async () => {
    const a = createBrowserSlots({ slots: 1, waitMs: 3000, pollMs: 20, run: runOn(workerA) });
    const b = createBrowserSlots({ slots: 1, waitMs: 150, pollMs: 20, run: runOn(workerB) });
    const rel = await a.acquire();
    await assert.rejects(b.acquire(), (e) => e instanceof BrowserCapacityError && e.transient === true);
    await rel();
  });

  test('a worker that CRASHES (never releases, never renews) frees its slot when the lease expires — no leaked capacity', async () => {
    const a = createBrowserSlots({ slots: 1, waitMs: 3000, pollMs: 20, leaseMs: 300, run: runOn(workerA) });
    await a.acquire(); // held, never released: the worker is about to die mid-capture (its renewals stop with it)
    // the heartbeat would keep renewing in this live process, so emulate the death by expiring the row, as a dead process's lease would
    await workerB.query("UPDATE job_locks SET expires_at = now() - interval '1 second' WHERE job_key LIKE 'browser-slot:%'");
    const b = createBrowserSlots({ slots: 1, waitMs: 3000, pollMs: 20, run: runOn(workerB) });
    const rel = await b.acquire();
    await rel();
  });

  test('releasing through a transaction pooler cannot warn or leak: no session locks are used at all', async () => {
    const a = createBrowserSlots({ slots: 1, waitMs: 300, pollMs: 20, run: runOn(workerA) });
    const rel = await a.acquire();
    const { rows } = await workerB.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'");
    assert.equal(rows[0].n, 0);
    await rel();
    const left = await workerB.query("SELECT count(*)::int AS n FROM job_locks WHERE job_key LIKE 'browser-slot:%'");
    assert.equal(left.rows[0].n, 0, 'released slot leaves no row behind');
  });

  test('database unavailable -> falls back to a per-process limit instead of stopping browser work', async () => {
    const warns = [];
    const s = createBrowserSlots({ slots: 1, run: async () => { throw new Error('ECONNREFUSED'); }, log: { warn: (m) => warns.push(m) } });
    const r1 = await s.acquire();
    let second = false; const p = s.acquire().then((r) => { second = true; return r; });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(second, false); await r1(); await (await p)();
    assert.equal(warns.length, 1);
  });
});

describe('one worker per page (design validation page lock)', () => {
  test('the second worker waits for the first, then gets the page; nothing leaks', async () => {
    const { defaultPageLock } = await import('../design-agent/lib/design-validation-stage.js');
    const relA = await defaultPageLock(1, '/p', { run: runOn(workerA) });
    let got = false;
    const pending = defaultPageLock(1, '/p', { run: runOn(workerB), waitMs: 3000 }).then((r) => { got = true; return r; });
    await new Promise((r) => setTimeout(r, 450));
    assert.equal(got, false, 'second worker waits while the first holds the page');
    await relA();
    await (await pending)();
    const left = await workerC.query("SELECT count(*)::int AS n FROM job_locks WHERE job_key LIKE 'page-validate:%'");
    assert.equal(left.rows[0].n, 0);
  });
});
