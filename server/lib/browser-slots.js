// GLOBAL BROWSER CONCURRENCY — across every worker process, not just within one.
//
// Root cause being fixed: each process limited its own headless browsers, so N workers could run
// N x the limit at once and exhaust memory on the shared host. Each running browser now holds one of
// BROWSER_GLOBAL_SLOTS job_locks leases for its whole lifetime (not Postgres session advisory locks, which break behind
// the transaction pooler: "you don't own a lock of type ExclusiveLock", and the slot leaked). A lease is renewed while
// held and expires on its own if the worker crashes, so a slot is freed within leaseMs.
//
// If the database cannot be reached, launches fall back to a per-process limit (logged once) rather
// than stopping all browser work.
import { acquireLease } from './job-lock.js';
const LOCK_KEY = 'browser-slot';
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

export class BrowserCapacityError extends Error {
  constructor(message) { super(message); this.name = 'BrowserCapacityError'; this.code = 'BROWSER_CAPACITY'; this.transient = true; }
}

function localLimiter(max) {
  let active = 0; const waiters = [];
  return {
    async acquire() {
      if (active >= max) await new Promise((r) => waiters.push(r));
      active++;
      let done = false;
      return async () => { if (done) return; done = true; active--; waiters.shift()?.(); };
    },
  };
}

export function createBrowserSlots({
  run = null, // (text, params) => rows; defaults to the app's pooled query
  slots = num(process.env.BROWSER_GLOBAL_SLOTS, 3),
  waitMs = num(process.env.BROWSER_SLOT_WAIT_MS, 120_000),
  pollMs = 400,
  leaseMs = 2 * 60 * 1000,
  log = console,
} = {}) {
  const fallback = localLimiter(slots);
  let warned = false;
  return {
    slots,
    /** Resolves to an async release() once a global slot is held; rejects with BrowserCapacityError after waitMs. */
    async acquire() {
      const deadline = Date.now() + waitMs;
      for (;;) {
        for (let s = 0; s < slots; s++) {
          let release;
          try { release = await acquireLease(`${LOCK_KEY}:${s}`, { leaseMs, heartbeatMs: Math.max(1000, Math.floor(leaseMs / 4)), ...(run ? { run } : {}) }); } catch (err) {
            if (!warned) { warned = true; log.warn?.(`[browser-slots] database unavailable (${err.message}) — limiting browsers per process only`); }
            return fallback.acquire();
          }
          if (release) return release;
        }
        if (Date.now() >= deadline) throw new BrowserCapacityError(`All ${slots} browser slots are busy across workers; try again shortly.`);
        // eslint-disable-next-line no-await-in-loop
        await new Promise((r) => setTimeout(r, pollMs + Math.floor(Math.random() * pollMs)));
      }
    },
  };
}

let shared = null;
export const browserSlots = () => { shared = shared || createBrowserSlots(); return shared; };

/** Launch through a held slot; the slot is released when the browser closes OR dies. */
export async function launchWithSlot(launch) {
  const release = await browserSlots().acquire();
  try {
    const browser = await launch();
    browser.on?.('disconnected', () => { release().catch(() => {}); });
    return browser;
  } catch (err) {
    await release().catch(() => {});
    throw err;
  }
}
