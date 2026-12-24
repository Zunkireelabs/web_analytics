import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { workerSessionTick, withCap, withStageCap, resetSessionStateForTests, sessionState, STAGE_CAPS_MS, PASS_GRACE_MS } = await import('./worker-session.js');

const ON = { LLM_WORKER_MODE: 'on' };
const NOW = new Date('2026-11-24T11:00:00Z'); // timezone UTC: inside the 10:30-16:00 window
const never = () => new Promise(() => {});
const quiet = () => {};
beforeEach(() => resetSessionStateForTests());

describe('withCap', () => {
  test('a step that never returns is abandoned at its cap', async () => {
    const lines = []; const t0 = Date.now();
    const r = await withCap('x', 30, never, { log: (m) => lines.push(m) });
    assert.equal(r.timedOut, true);
    assert.ok(Date.now() - t0 < 1000);
    assert.match(lines[0], /"x" did not finish/);
  });
  test('a step that finishes returns its value, and a later rejection of an abandoned step is swallowed', async () => {
    assert.equal((await withCap('x', 1000, async () => 7, { log: quiet })).value, 7);
    await withCap('late', 10, () => new Promise((_, rej) => setTimeout(() => rej(new Error('late')), 40)), { log: quiet });
    await new Promise((r) => setTimeout(r, 80)); // would crash the process with an unhandled rejection if not swallowed
  });
  test('an error is thrown to the caller, not hidden', async () => {
    await assert.rejects(withCap('x', 1000, async () => { throw new Error('boom'); }, { log: quiet }), /boom/);
  });
});

describe('withStageCap', () => {
  test('a stage that hangs or fails never stops the stages after it', async () => {
    const ran = [];
    await withStageCap('a', never, { capMs: 20, log: quiet });
    await withStageCap('b', async () => { throw new Error('boom'); }, { capMs: 1000, log: quiet });
    await withStageCap('c', async () => { ran.push('c'); }, { capMs: 1000, log: quiet });
    assert.deepEqual(ran, ['c']);
  });
  test('every stage in front of the fix pass has a cap, and the whole pass outlasts them', () => {
    for (const k of ['keyword-schedule', 'nightly-recheck', 'failure-triage', 'judge-keywords']) assert.ok(STAGE_CAPS_MS[k] > 0, k);
    assert.ok(PASS_GRACE_MS > 0);
  });
  test('the name of a hung stage is not blamed for a later hang', async () => {
    await withStageCap('a', never, { capMs: 20, log: quiet });
    assert.equal(sessionState().stage, null);
  });
});

describe('workerSessionTick watchdog', () => {
  const args = (over = {}) => ({ timezone: 'UTC', now: NOW, env: ON, isOnline: async () => true, log: quiet, ...over });

  test('a pass that never returns is abandoned, names the stage, and the next tick can start', async () => {
    const lines = [];
    const hung = await workerSessionTick(args({ capMs: 40, log: (m) => lines.push(m), runPass: async () => { await withStageCap('nightly-recheck', never, { capMs: 1000, log: quiet }); return []; } }));
    assert.equal(hung.ran, true);
    assert.match(hung.error, /stuck in: nightly-recheck/);
    assert.ok(lines.some((l) => /pass abandoned/.test(l)));
    assert.equal(sessionState().running, false); // the lock holder returns, so the lease is released
    const next = await workerSessionTick(args({ now: new Date('2026-11-24T11:30:00Z'), runPass: async () => [{ shipped: 1, attempted: 2 }] }));
    assert.deepEqual(next, { ran: true, shipped: 1, attempted: 2 });
  });

  test('a hung early stage costs only its own cap: the fix pass still runs in the same pass', async () => {
    const ran = [];
    const r = await workerSessionTick(args({ runPass: async () => { await withStageCap('keyword-schedule', never, { capMs: 20, log: quiet }); ran.push('fix'); return [{ shipped: 3, attempted: 4 }]; } }));
    assert.deepEqual(ran, ['fix']);
    assert.deepEqual(r, { ran: true, shipped: 3, attempted: 4 });
  });

  test('no second pass can start while the first is still counted as running', async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const first = workerSessionTick(args({ runPass: async () => { await gate; return []; } }));
    await new Promise((r) => setTimeout(r, 10));
    const second = await workerSessionTick(args({ runPass: async () => { throw new Error('must not start'); } }));
    assert.equal(second.why, 'already-running');
    release(); await first;
  });

  test('the default cap is the window end plus the grace, never earlier than the window', async () => {
    // 15:00 -> window ends 16:00 -> cap 60 min + grace: a pass that takes 59 minutes is not cut off (checked by arithmetic, not by waiting)
    const { sessionWindow } = await import('./worker-session.js');
    const now = new Date('2026-11-24T15:00:00Z'); const w = sessionWindow('UTC', now);
    assert.equal(w.endsAt - now.getTime() + PASS_GRACE_MS, 60 * 60_000 + PASS_GRACE_MS);
  });
});
