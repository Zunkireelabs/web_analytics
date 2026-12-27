// THE WORKER'S DAY. Fixes are written by Claude Code on a laptop (claude-worker-provider.js), so they can only be written while that laptop is open.
// This decides WHEN the day's generation pass runs:

//   - not before 10:30 (site time), and never after 16:00: the day's PR must be ready by then, and an approval after the cut-off waits for tomorrow's PR

//   - only while a worker is connected: the pass starts when the laptop's worker reports in, and stops at the cut-off or when the worker goes away
//   - what is left over is not "failed": the next tick, or tomorrow, picks it up, because the pass reads the same open list each time
// With the worker off (LLM_WORKER_MODE not "on") none of this applies and the cron runs behave as before.
import { workerMode, workerFallback } from './claude-worker-provider.js';
import { hourInTimezone } from './ship-window.js';

// The window is counted in the laptop's own time zone (Nepal), NOT the server's: the server runs on India time (+05:30, TZ=Asia/Kolkata), which would make

// "17:00" 5:15 PM in Nepal. Override with WORKER_SESSION_TZ.
export const workerSessionTimezone = (env = process.env) => env.WORKER_TIMEZONE || env.WORKER_SESSION_TZ || 'Asia/Kathmandu'; // WORKER_SESSION_TZ is the older name, still honoured

/** WORKER_CUTOFF_TIME "HH:MM" (24h) -> minute of day. A missing or malformed value falls back to 16:00 rather than moving the day's delivery by accident. */
export function parseCutoffMinute(value) {
  const m = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/.exec(String(value ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 16 * 60;
}
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;

export const SESSION_START_MINUTE = 10 * 60 + 30; // 10:30
// THE DAY (owner's rule, 2026-11-29): the worker writes fixes from 10:30 to 16:00. Nothing opens a pull request on a client's repo before 16:00; at 16:00 each client gets ONE commit,
// ONE push and ONE pull request holding the whole day's work. From 16:00 to 17:00 people review and merge on stage, and at 17:00 the batches that were merged are promoted to main.
export const SESSION_CUTOFF_MINUTE = parseCutoffMinute(process.env.WORKER_CUTOFF_TIME); // default 16:00 = the delivery time; read once at start, like the crons derived from it
export const CUTOFF_LABEL = hhmm(SESSION_CUTOFF_MINUTE);
/**
 * The cron expression that ticks the session, DERIVED from the window so the two can never disagree. They were two hand-edited numbers:
 * on 2026-11-25 the cut-off in code said 16:00 while the deployed cron line still stopped at 13:55, so no pass could start after 14:00.
 * Fires every five minutes from the hour the window opens to the last hour before it closes.
 */
export const workerSessionCron = () => `*/5 ${Math.floor(SESSION_START_MINUTE / 60)}-${Math.ceil(SESSION_CUTOFF_MINUTE / 60) - 1} * * *`;
/**
 * The deadline steps, derived from the window like the session cron so they can never drift from it:
 *   consolidation  30 minutes before the cut-off: every project's validated work is brought to one pull request, or preserved with the exact reason
 *   close          at the cut-off and again 10 and 20 minutes later: every project's day record is closed. A project whose pass is still running is deferred to the
 *                  next run; the last run (CLOSE_FORCE_AFTER_MIN) closes whatever is left.
 */
export const CONSOLIDATION_LEAD_MIN = 0;   // delivery IS the cut-off: the PRs open at 16:00 (a pass still running at 16:00 defers a project to the next close retry)
export const CLOSE_RETRY_MIN = [0, 10, 20];
export const CLOSE_FORCE_AFTER_MIN = 20;
export const deliveryConsolidationCron = () => { const m = SESSION_CUTOFF_MINUTE - CONSOLIDATION_LEAD_MIN; return `${m % 60} ${Math.floor(m / 60)} * * *`; };
export const deliveryCloseCron = () => `${CLOSE_RETRY_MIN.map((x) => (SESSION_CUTOFF_MINUTE % 60) + x).join(',')} ${Math.floor(SESSION_CUTOFF_MINUTE / 60)} * * *`;
/** True on the close run that must close everything left (the last of the retries). */
export const closeIsForced = (timezone, now = new Date()) => minuteOfDay(timezone, now) >= SESSION_CUTOFF_MINUTE + CLOSE_FORCE_AFTER_MIN;

export const DELIVERY_MINUTE = SESSION_CUTOFF_MINUTE;
export const PROMOTION_MINUTE = SESSION_CUTOFF_MINUTE + 60; // an hour after the cut-off (17:00 by default): the batches merged on stage are promoted to main (lib/stage-promotion.js)
export const stagePromotionCron = () => `${PROMOTION_MINUTE % 60} ${Math.floor(PROMOTION_MINUTE / 60)} * * *`;

/**
 * True while a client's pull request must NOT be opened yet: before the delivery time, with the worker mode on. DELIVERY_HOLD=off turns the rule off (the old behaviour: a PR
 * opens at the end of the first pass). Only the autonomous passes ask; a person's own click ("Execute Safe Fixes", "Retry PR") is never held.
 */
export function deliveryHeld(timezone = workerSessionTimezone(), now = new Date(), env = process.env) {
  if (!workerMode(env)) return false;
  if (String(env.DELIVERY_HOLD || '').toLowerCase() === 'off') return false;
  return minuteOfDay(timezone, now) < DELIVERY_MINUTE;
}

export const MIN_GAP_MS = 20 * 60_000;            // a pass that found nothing to do is not repeated for this long

export function minuteOfDay(timezone, now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: timezone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  return Number(parts.find((p) => p.type === 'hour').value) * 60 + Number(parts.find((p) => p.type === 'minute').value);
}

/**
 * Wraps `fn` so it runs at most once per calendar day in `timezone`, the first time it is called that day (a later call the same day returns undefined). Used to put the day's issue
 * re-check in front of the day's first fix pass: the laptop (and so the worker) is only on from about 10:30, so the re-check runs the moment the worker is up and the fixes follow it.
 */
export function oncePerDay(timezone, fn, { now = () => new Date(), retryAfterMs = 30 * 60_000 } = {}) {
  let doneFor = null;
  let retryAt = 0;
  return async (...args) => {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now());
    const day = `${parts.find((p) => p.type === 'year').value}-${parts.find((p) => p.type === 'month').value}-${parts.find((p) => p.type === 'day').value}`;
    if (doneFor === day) return undefined;
    if (retryAt && now().getTime() < retryAt) return undefined;
    doneFor = day; // taken before the run so an overlapping call the same day cannot start a second one
    try {
      const r = await fn(...args);
      retryAt = 0;
      return r;
    } catch (err) {
      // A run that threw did not happen: the day is given back, and it is tried again after a pause (not on every tick), so one failure does not cost the whole day.
      doneFor = null; retryAt = now().getTime() + retryAfterMs;
      throw err;
    }
  };
}

/** @returns {{open:boolean, endsAt:number|null, minutesLeft:number}} Is the generation window open right now, and when does it close. */
export function sessionWindow(timezone, now = new Date()) {
  const m = minuteOfDay(timezone, now);
  const open = m >= SESSION_START_MINUTE && m < SESSION_CUTOFF_MINUTE;
  const minutesLeft = open ? SESSION_CUTOFF_MINUTE - m : 0;
  return { open, endsAt: open ? now.getTime() + minutesLeft * 60_000 : null, minutesLeft };
}

/**
 * Milliseconds from `now` until the worker window should be CLEAR of other heavy jobs (5 minutes before it opens), or null when it is
 * already open / past the cut-off today. Used to give the nightly re-check a deadline: on 2026-11-25 it started at 09:30 and ran for
 * more than five hours, straight through the 10:30-17:00 window the day's PRs depend on.
 */
export function msUntilWindowOpens(timezone, now = new Date(), leadMinutes = 5) {
  const m = minuteOfDay(timezone, now);
  const target = SESSION_START_MINUTE - leadMinutes;
  if (m >= target) return null;
  return (target - m) * 60_000;
}

/** True when generation is the worker's job, so the plain cron runs must not start it (they would only fail while the laptop is closed). */
export function deferToWorker(env = process.env) {
  return workerMode(env) && workerFallback(env) !== 'api';
}

/** For the dashboard: where the day's pass stands. Pure. */
export function describeSession({ timezone, now = new Date(), workerOnline, last, env = process.env }) {
  if (!workerMode(env)) return { mode: 'api', message: 'Fixes are written by the AI provider API.' };
  const w = sessionWindow(timezone, now);

  if (workerOnline && w.open) return { mode: 'worker', state: last?.running ? 'writing' : 'connected', message: last?.running ? 'The laptop worker is writing today\'s fixes.' : `The laptop worker is connected. Today\'s fixes are written until ${CUTOFF_LABEL} (${w.minutesLeft} min left).` };
  if (workerOnline) return { mode: 'worker', state: 'connected-outside-window', message: `The laptop worker is connected. Fixes are written between 10:30 and ${CUTOFF_LABEL}; anything left is picked up then.` };
  if (w.open) return { mode: 'worker', state: 'waiting', message: `Waiting for the laptop worker. Open the laptop and start it: the day's fixes are written until ${CUTOFF_LABEL} (${w.minutesLeft} min left).` };

  return { mode: 'worker', state: 'idle', message: 'The laptop worker is not connected. It is next needed from 10:30.' };
}

const state = { running: false, stage: null, lastFinishedAt: 0, lastShipped: 0, lastAttempted: 0, workLeft: false, lastStartedAt: 0, lastTick: null, skippedTicks: [] };
export const sessionState = () => ({ ...state, skippedTicks: [...state.skippedTicks] });
export function resetSessionStateForTests() { Object.assign(state, { running: false, stage: null, lastFinishedAt: 0, lastShipped: 0, lastAttempted: 0, workLeft: false, lastStartedAt: 0, lastTick: null, skippedTicks: [] }); }

// WATCHDOG (2026-12-18). On 2026-12-17 one step of the day's pass never returned (no error, no timeout), the pass kept the job lock (its heartbeat renews the lease for as long as the
// pass is pending), and every later tick, today's included, was skipped: no client got a fix pass or a PR. Nothing may wait forever any more:
//   - every stage in front of the fix pass has its own cap (withStageCap): a stage that overruns is abandoned, logged by name, and the pass moves on to the next stage;
//   - the whole pass has a cap of the window end plus PASS_GRACE_MS (runTick): it is abandoned, the lock is released by the caller, and the next window starts clean.
// Overlap is impossible by construction: the whole-pass cap ends AFTER the window closes, so no tick of the same window can start a second pass while the first is still counted as running,
// and an abandoned stage is a once-a-day stage (oncePerDay marks the day taken before it runs), so it is never started a second time.
export const PASS_GRACE_MS = 10 * 60_000;
export const STAGE_CAPS_MS = Object.freeze({
  'keyword-schedule': 25 * 60_000,
  'nightly-recheck': ((Number(process.env.NIGHTLY_RECHECK_BUDGET_MIN) || 45) + 10) * 60_000, // its own budget plus the grace its per-site limit already allows
  'failure-triage': 10 * 60_000,
  'judge-keywords': 12 * 60_000, // its own 10 minute budget (cron.js) plus the call in progress
  'run-summaries': 12 * 60_000, // its own 8 minute budget plus the calls in progress
});

/** Races `fn` against `capMs`. Resolves { value } or { timedOut: true } (and the abandoned call's later rejection is swallowed). Records the stage name in state while it runs. */
export async function withCap(label, capMs, fn, { log = console.log, onTimeout = null } = {}) {
  let timer;
  const previous = state.stage;
  state.stage = label;
  const cap = new Promise((resolve) => { timer = setTimeout(() => resolve({ timedOut: true }), capMs); });
  const work = Promise.resolve().then(fn).then((value) => ({ value }), (error) => ({ error }));
  const out = await Promise.race([work, cap]);
  clearTimeout(timer);
  if (out.timedOut) {
    log(`[worker-session] "${label}" did not finish within ${Math.round(capMs / 60_000)} min and was abandoned; the pass moves on (its lock/lease is not held for it).`);
    work.catch(() => {});
    try { onTimeout?.(); } catch { /* the cap itself must never throw */ }
  }
  // The whole-pass cap keeps the innermost stage name (that is where it was stuck); a stage cap gives the name back so a later hang is not blamed on it.
  if (!out.timedOut || label !== 'pass') state.stage = previous;
  if (out.error) throw out.error;
  return out;
}

/** A stage in front of the fix pass: capped, and a stage that errors or overruns never stops the stages after it. */
export async function withStageCap(label, fn, { log = console.log, capMs = STAGE_CAPS_MS[label] } = {}) {
  try { return await withCap(label, capMs, fn, { log }); }
  catch (err) { log(`[worker-session] stage "${label}" failed: ${err?.message || err}; the pass moves on.`); return { error: err }; }
}

// Every tick that did NOT start a pass is recorded with its reason. Before this a skipped tick left no trace at all, so "the worker did
// nothing today" and "the worker was never asked" looked the same. The log line is written when the REASON CHANGES (a tick every five
// minutes for seven hours would bury it); the in-memory list keeps the run of identical reasons as one entry with a count.
// 'outside-window' is not logged: it is the normal state for 17 hours a day. Database persistence of this list arrives with Phase 1.
const SKIP_LOG_MAX = 50;
export const QUIET_SKIPS = new Set(['outside-window']);
function recordTick(result, now, log) {
  const at = now.getTime();
  const prev = state.lastTick;
  state.lastTick = { at, ran: !!result.ran, why: result.why || (result.ran ? 'ran' : 'unknown'), error: result.error || null };
  if (result.ran) return result;
  const why = state.lastTick.why;
  const last = state.skippedTicks[state.skippedTicks.length - 1];
  if (last && last.why === why) { last.count += 1; last.lastAt = at; }
  else {
    state.skippedTicks.push({ why, error: result.error || null, firstAt: at, lastAt: at, count: 1 });
    if (state.skippedTicks.length > SKIP_LOG_MAX) state.skippedTicks.shift();
    if (!QUIET_SKIPS.has(why) && !(prev && !prev.ran && prev.why === why)) {
      log(`[worker-session] tick skipped: ${why}${result.error ? ` (${result.error})` : ''}`);
    }
  }
  return result;
}

/**
 * One tick (run every few minutes by cron, and when a worker reports in). Starts a pass when everything lines up; otherwise says why not.
 * @param {object} d  injected: timezone, now, isOnline(), runPass({windowEndsAt}) -> results[]
 */
export async function workerSessionTick(opts = {}) {
  const { now = new Date(), log = console.log } = opts;
  return recordTick(await runTick(opts), now, log);
}

async function runTick({ timezone, now = new Date(), env = process.env, isOnline, runPass, log = console.log, capMs: capOverride = null } = {}) {
  if (!deferToWorker(env)) return { ran: false, why: 'worker-off' };
  if (state.running) return { ran: false, why: 'already-running' };
  const w = sessionWindow(timezone, now);
  if (!w.open) return { ran: false, why: 'outside-window' };
  // Claimed BEFORE the first await: two ticks arriving together must not both pass the check above.
  state.running = true;
  try {
    if (!(await isOnline())) { state.running = false; return { ran: false, why: 'worker-offline' }; }
    if (state.lastFinishedAt && state.lastAttempted === 0 && !state.workLeft && now.getTime() - state.lastFinishedAt < MIN_GAP_MS) { state.running = false; return { ran: false, why: 'nothing-left-recently' }; }
  } catch (err) {
    state.running = false;
    return { ran: false, why: 'check-failed', error: err.message };
  }
  state.lastStartedAt = now.getTime(); state.workLeft = false;
  log(`[worker-session] pass started, closes in ${w.minutesLeft} min`);
  try {
    // The whole pass is capped at the window's end plus a grace (see WATCHDOG above): a pass that hangs is abandoned, named by the stage it was in, and the lock is released by the caller.
    const capMs = capOverride ?? (Math.max(0, w.endsAt - now.getTime()) + PASS_GRACE_MS);
    const done = await withCap('pass', capMs, () => runPass({ windowEndsAt: w.endsAt }), { log, onTimeout: () => { state.lastAttempted = 0; } });
    if (done.timedOut) {
      const where = state.stage === 'pass' ? 'fix pass' : state.stage;
      log(`[worker-session] pass abandoned: still running ${Math.round(capMs / 60_000)} min after it started (stuck in: ${where}). The lock is released so the next window starts clean.`);
      return { ran: true, error: `pass exceeded its cap (stuck in: ${where})` };
    }
    const results = done.value;
    const sum = (k) => results.reduce((n, r) => n + (r[k] || 0), 0);
    state.lastShipped = sum('shipped'); state.lastAttempted = sum('attempted');
    // Work was left because the worker went away, not because there was none: the next tick with the worker back starts at once, without the MIN_GAP_MS pause.
    state.workLeft = results.some((r) => r.stoppedReason === 'worker-offline');
    log(`[worker-session] pass finished: ${state.lastAttempted} attempted, ${state.lastShipped} shipped across ${results.length} site(s)`);
    return { ran: true, shipped: state.lastShipped, attempted: state.lastAttempted };
  } catch (err) {
    log('[worker-session] pass error:', err.message);
    return { ran: true, error: err.message };
  } finally {
    state.running = false; state.stage = null; state.lastFinishedAt = now.getTime();
  }
}
