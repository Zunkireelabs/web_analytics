import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
const { workerSessionTimezone, sessionWindow, deferToWorker, describeSession, workerSessionTick, resetSessionStateForTests, minuteOfDay, msUntilWindowOpens, sessionState, workerSessionCron, SESSION_START_MINUTE, SESSION_CUTOFF_MINUTE, deliveryHeld, DELIVERY_MINUTE, stagePromotionCron } = await import('./worker-session.js');

const ON = { LLM_WORKER_MODE: 'on' };
const at = (hhmm) => new Date(`2026-11-24T${hhmm}:00Z`); // timezone UTC in these tests
beforeEach(() => resetSessionStateForTests());

describe('the window', () => {
  test('closed before 10:30, open from 10:30 until 16:00, closed from 16:00', () => {
    assert.equal(sessionWindow('UTC', at('10:29')).open, false);
    assert.equal(sessionWindow('UTC', at('10:30')).open, true);
    assert.equal(sessionWindow('UTC', at('15:59')).open, true);
    assert.equal(sessionWindow('UTC', at('16:00')).open, false);
  });
  test('it ends at 16:00 sharp and counts minutes left', () => {
    const now = at('14:30'); const w = sessionWindow('UTC', now);
    assert.equal(w.minutesLeft, 90);
    assert.equal(w.endsAt, now.getTime() + 90 * 60_000);
  });
  test('uses the site\'s time zone', () => {
    assert.equal(minuteOfDay('Asia/Kathmandu', at('05:00')), 10 * 60 + 45); // UTC+5:45
    assert.equal(sessionWindow('Asia/Kathmandu', at('05:00')).open, true);
  });
});

describe('deferToWorker', () => {
  test('only in worker mode without the API fallback', () => {
    assert.equal(deferToWorker({}), false);
    assert.equal(deferToWorker(ON), true);
    assert.equal(deferToWorker({ ...ON, LLM_WORKER_FALLBACK: 'api' }), false);
  });
});

describe('workerSessionTick', () => {
  const mk = (over = {}) => { const calls = []; return { calls, args: { timezone: 'UTC', now: at('11:00'), env: ON, isOnline: async () => true, runPass: async (o) => { calls.push(o); return [{ shipped: 2, attempted: 3 }]; }, log: () => {}, ...over } }; };
  test('runs a pass when the worker is online inside the window, with the 16:00 end', async () => {
    const { args, calls } = mk(); const r = await workerSessionTick(args);
    assert.deepEqual(r, { ran: true, shipped: 2, attempted: 3 });
    assert.equal(calls[0].windowEndsAt, at('16:00').getTime());
  });
  test('does nothing with the worker off, outside the window, or with no worker connected', async () => {
    assert.equal((await workerSessionTick(mk({ env: {} }).args)).why, 'worker-off');
    assert.equal((await workerSessionTick(mk({ now: at('16:05') }).args)).why, 'outside-window');
    assert.equal((await workerSessionTick(mk({ now: at('09:00') }).args)).why, 'outside-window');
    const { args, calls } = mk({ isOnline: async () => false });
    assert.equal((await workerSessionTick(args)).why, 'worker-offline');
    assert.equal(calls.length, 0);
  });
  test('never two passes at once', async () => {
    let release; const gate = new Promise((r) => { release = r; });
    const { args } = mk({ runPass: async () => { await gate; return []; } });
    const first = workerSessionTick(args);
    assert.equal((await workerSessionTick(args)).why, 'already-running');
    release(); await first;
  });
  test('a pass that found nothing is not repeated straight away, but one that did work is', async () => {
    const idle = mk({ runPass: async () => [{ shipped: 0, attempted: 0 }] });
    await workerSessionTick(idle.args);
    assert.equal((await workerSessionTick(idle.args)).why, 'nothing-left-recently');
    resetSessionStateForTests();
    const busy = mk(); await workerSessionTick(busy.args);
    assert.equal((await workerSessionTick(busy.args)).ran, true);
  });
  test('a pass cut short because the worker went away is started again as soon as it is back, without the pause', async () => {
    const cut = mk({ runPass: async () => [{ shipped: 0, attempted: 0, stoppedReason: 'worker-offline' }] });
    await workerSessionTick(cut.args);
    assert.equal((await workerSessionTick({ ...cut.args, isOnline: async () => false })).why, 'worker-offline');
    assert.equal((await workerSessionTick(cut.args)).ran, true);
  });
  test('an error in the pass is reported and does not throw or leave the lock held', async () => {
    const { args } = mk({ runPass: async () => { throw new Error('boom'); } });
    assert.deepEqual(await workerSessionTick(args), { ran: true, error: 'boom' });
    assert.equal((await workerSessionTick(args)).why, 'nothing-left-recently', 'backs off after an error');
    assert.equal((await workerSessionTick(mk({ now: at('11:30') }).args)).ran, true, 'and the lock was released');
  });
});

describe('describeSession (what the dashboard says)', () => {
  const d = (o) => describeSession({ timezone: 'UTC', env: ON, ...o });
  test('api mode says so', () => assert.equal(describeSession({ timezone: 'UTC', env: {}, workerOnline: false }).mode, 'api'));
  test('waiting for the laptop inside the window', () => { const r = d({ now: at('11:00'), workerOnline: false }); assert.equal(r.state, 'waiting'); assert.match(r.message, /Open the laptop/); });
  test('connected and writing', () => { const r = d({ now: at('11:00'), workerOnline: true, last: { running: true } }); assert.equal(r.state, 'writing'); });
  test('outside the window it is idle or connected-outside-window', () => {
    assert.equal(d({ now: at('16:00'), workerOnline: false }).state, 'idle');
    assert.equal(d({ now: at('16:00'), workerOnline: true }).state, 'connected-outside-window');
  });
});

test('the window is counted in Nepal time by default, so it closes at 4 PM Nepal, not 4:15 PM', () => {
  assert.equal(workerSessionTimezone({}), 'Asia/Kathmandu');
  assert.equal(workerSessionTimezone({ WORKER_SESSION_TZ: 'Asia/Kolkata' }), 'Asia/Kolkata');
  // 15:55 Nepal = 10:10 UTC: still open with 5 minutes left; 16:00 Nepal = 10:15 UTC: closed. In India time that second moment would still read 15:45 (open).
  assert.deepEqual([sessionWindow('Asia/Kathmandu', new Date('2026-11-24T10:10:00Z')).open, sessionWindow('Asia/Kathmandu', new Date('2026-11-24T10:10:00Z')).minutesLeft], [true, 5]);
  assert.equal(sessionWindow('Asia/Kathmandu', new Date('2026-11-24T10:15:00Z')).open, false);
  assert.equal(sessionWindow('Asia/Kathmandu', new Date('2026-11-24T05:00:00Z')).open, true);  // 10:45 Nepal, open (opens 10:30)
  assert.equal(sessionWindow('Asia/Kathmandu', new Date('2026-11-24T04:40:00Z')).open, false); // 10:25 Nepal, not yet
});

describe('msUntilWindowOpens (the re-check\'s deadline)', () => {
  test('counts down to five minutes before 10:30, and is null once that moment has passed', () => {
    assert.equal(msUntilWindowOpens('UTC', at('09:30')), 55 * 60_000);
    assert.equal(msUntilWindowOpens('UTC', at('10:24')), 1 * 60_000);
    assert.equal(msUntilWindowOpens('UTC', at('10:25')), null);
    assert.equal(msUntilWindowOpens('UTC', at('14:00')), null);
  });
  test('uses the Nepal clock, not the server\'s', () => {
    assert.equal(msUntilWindowOpens('Asia/Kathmandu', new Date('2026-11-25T04:00:00Z')), 40 * 60_000); // 09:45 Nepal
  });
});

describe('skipped ticks are recorded, not silent', () => {
  const mk = (over = {}) => ({ timezone: 'UTC', now: at('11:00'), env: ON, isOnline: async () => true, runPass: async () => [{ shipped: 1, attempted: 1 }], log: () => {}, ...over });
  test('a worker that is offline all morning is one logged line and one counted entry, not 80 lines', async () => {
    const lines = []; let t = at('10:30').getTime();
    for (let i = 0; i < 20; i++) { await workerSessionTick(mk({ now: new Date(t), isOnline: async () => false, log: (m) => lines.push(m) })); t += 5 * 60_000; }
    assert.equal(lines.length, 1);
    assert.match(lines[0], /tick skipped: worker-offline/);
    const s = sessionState().skippedTicks;
    assert.equal(s.length, 1); assert.equal(s[0].count, 20); assert.equal(s[0].why, 'worker-offline');
  });
  test('a change of reason is logged again, outside-window is never logged, a pass is not a skip', async () => {
    const lines = []; const log = (m) => lines.push(m);
    await workerSessionTick(mk({ now: at('09:00'), log }));
    await workerSessionTick(mk({ isOnline: async () => false, log }));
    await workerSessionTick(mk({ isOnline: async () => { throw new Error('db down'); }, now: at('11:05'), log }));
    await workerSessionTick(mk({ now: at('11:10'), log }));
    assert.equal(lines.filter((l) => /tick skipped/.test(l)).length, 2);
    assert.ok(lines.some((l) => /check-failed \(db down\)/.test(l)));
    assert.deepEqual(sessionState().skippedTicks.map((x) => x.why), ['outside-window', 'worker-offline', 'check-failed']);
    assert.equal(sessionState().lastTick.ran, true);
  });
  test('the list is capped', async () => {
    for (let i = 0; i < 80; i++) await workerSessionTick(mk({ now: at('11:00'), env: i % 2 ? {} : ON, isOnline: async () => false }));
    assert.ok(sessionState().skippedTicks.length <= 50);
  });
});

describe('the cron line follows the window', () => {
  test('ticks every five minutes from 10:00 to 15:55, so the 10:30-16:00 window is fully covered', () => {
    assert.equal(workerSessionCron(), '*/5 10-15 * * *');
  });
  test('every minute the window is open falls inside the cron hours (no gap like the 13:55 stop of 2026-11-25)', () => {
    const [, hours] = workerSessionCron().split(' ');
    const [from, to] = hours.split('-').map(Number);
    for (let m = SESSION_START_MINUTE; m < SESSION_CUTOFF_MINUTE; m += 5) { const h = Math.floor(m / 60); assert.ok(h >= from && h <= to, `minute ${m} (hour ${h}) is outside ${hours}`); }
  });
});

test('oncePerDay: runs the first call of a calendar day (in its own time zone) and not the rest of that day', async () => {
  const { oncePerDay } = await import('./worker-session.js');
  let t = new Date('2026-11-27T05:00:00Z'); let calls = 0;
  const f = oncePerDay('Asia/Kathmandu', async () => { calls++; return 'ran'; }, { now: () => t });
  assert.equal(await f(), 'ran'); assert.equal(await f(), undefined); assert.equal(calls, 1);
  t = new Date('2026-11-27T17:00:00Z');                       // still 27 Nov in UTC, but 22:45 Nepal: same Nepal day
  assert.equal(await f(), undefined);
  t = new Date('2026-11-27T18:30:00Z');                       // 00:15 on 28 Nov in Nepal: a new day
  assert.equal(await f(), 'ran'); assert.equal(calls, 2);
});

test('oncePerDay: a run that threw is not counted as the day\'s run; it is retried after a pause, not on every tick', async () => {
  const { oncePerDay } = await import('./worker-session.js');
  let t = new Date('2026-11-28T05:00:00Z'); let calls = 0;
  const f = oncePerDay('Asia/Kathmandu', async () => { calls++; if (calls === 1) throw new Error('worker dropped'); return 'ran'; }, { now: () => t, retryAfterMs: 30 * 60_000 });
  await assert.rejects(f(), /worker dropped/);
  assert.equal(await f(), undefined, 'inside the pause: not again');
  t = new Date(t.getTime() + 31 * 60_000);
  assert.equal(await f(), 'ran', 'after the pause: tried again the same day');
  assert.equal(await f(), undefined, 'and then done for the day');
  assert.equal(calls, 2);
});

describe('the delivery hold (no client PR before 16:00) and the 17:00 promotion', () => {
  const ON_ = { LLM_WORKER_MODE: 'on' };
  const nepal = (hhmm) => new Date(`2026-11-29T${hhmm}:00+05:45`);
  test('held until 16:00 Nepal with the worker on, released from 16:00', () => {
    assert.equal(deliveryHeld('Asia/Kathmandu', nepal('10:30'), ON_), true);
    assert.equal(deliveryHeld('Asia/Kathmandu', nepal('15:59'), ON_), true);
    assert.equal(deliveryHeld('Asia/Kathmandu', nepal('16:00'), ON_), false);
    assert.equal(deliveryHeld('Asia/Kathmandu', nepal('18:00'), ON_), false);
  });
  test('never held with the worker off, or with DELIVERY_HOLD=off (the old behaviour)', () => {
    assert.equal(deliveryHeld('Asia/Kathmandu', nepal('11:00'), {}), false);
    assert.equal(deliveryHeld('Asia/Kathmandu', nepal('11:00'), { ...ON_, DELIVERY_HOLD: 'off' }), false);
  });
  test('delivery is the cut-off, and the stage promotion runs at 17:00', () => {
    assert.equal(DELIVERY_MINUTE, SESSION_CUTOFF_MINUTE);
    assert.equal(DELIVERY_MINUTE, 16 * 60);
    assert.equal(stagePromotionCron(), '0 17 * * *');
  });
});

test('WORKER_CUTOFF_TIME / WORKER_TIMEZONE configure the cut-off, with 16:00 and Asia/Kathmandu as defaults', async () => {
  const { parseCutoffMinute, workerSessionTimezone: tz } = await import('./worker-session.js');
  assert.equal(parseCutoffMinute(undefined), 16 * 60);
  assert.equal(parseCutoffMinute('garbage'), 16 * 60);   // a typo must not move the day's delivery
  assert.equal(parseCutoffMinute('25:00'), 16 * 60);
  assert.equal(parseCutoffMinute('15:30'), 15 * 60 + 30);
  assert.equal(tz({}), 'Asia/Kathmandu');
  assert.equal(tz({ WORKER_TIMEZONE: 'UTC', WORKER_SESSION_TZ: 'Asia/Kolkata' }), 'UTC');
  const prev = process.env.WORKER_CUTOFF_TIME;
  process.env.WORKER_CUTOFF_TIME = '15:30';
  try {
    const m = await import('./worker-session.js?cutoff=1530');
    assert.equal(m.SESSION_CUTOFF_MINUTE, 15 * 60 + 30);
    assert.equal(m.sessionWindow('UTC', new Date('2026-11-25T15:29:00Z')).open, true);
    assert.equal(m.sessionWindow('UTC', new Date('2026-11-25T15:30:00Z')).open, false);
    assert.equal(m.deliveryConsolidationCron(), '30 15 * * *');
    assert.equal(m.PROMOTION_MINUTE, 16 * 60 + 30);
  } finally { if (prev === undefined) delete process.env.WORKER_CUTOFF_TIME; else process.env.WORKER_CUTOFF_TIME = prev; }
});
