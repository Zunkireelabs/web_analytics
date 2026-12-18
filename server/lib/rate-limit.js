import { query } from '../db.js';
import { devFixedCode } from '../store/login-codes.js';
import { createRateLimiter } from '../free-audit/rateLimit.js';

// Fixed-window counters kept in Postgres (migration 209), so a limit holds across every app instance.
// A route is limited twice over — per IP and per normalised address — so neither one noisy IP
// guessing many accounts nor many IPs hammering one account gets through.

// When the store is unreachable the SAME limit still applies, counted in this process's memory (one limiter per rule). People can still sign in, but a store
// fault no longer lifts every limit: guessing codes or passwords stays throttled. shortcut: counts are per instance; APP_INSTANCES splits the limit so the total stays near the real one, still approximate until the store is back.
const memory = new Map();
function hitInMemory(key, limit, windowSec) {
  // APP_INSTANCES = how many app containers run; each counts alone while the store is down, so each takes its share of the limit.
  const instances = Math.max(1, Math.floor(Number(process.env.APP_INSTANCES) || 1));
  limit = Math.max(1, Math.floor(limit / instances));
  const rule = `${limit}:${windowSec}`;
  if (!memory.has(rule)) memory.set(rule, createRateLimiter({ windowMs: windowSec * 1000, max: limit }));
  const wait = memory.get(rule)(key);
  return { allowed: wait === 0, retryAfter: wait };
}

// Counts one hit and says whether it is within the limit. On a database error it degrades to the in-memory limit above instead of allowing everything.
export async function hit(key, limit, windowSec, { run = query } = {}) {
  try {
    const { rows } = await run(
      `INSERT INTO rate_limits (key, count, window_start) VALUES ($1, 1, now())
       ON CONFLICT (key) DO UPDATE SET
         count = CASE WHEN rate_limits.window_start < now() - ($2 || ' seconds')::interval THEN 1 ELSE rate_limits.count + 1 END,
         window_start = CASE WHEN rate_limits.window_start < now() - ($2 || ' seconds')::interval THEN now() ELSE rate_limits.window_start END
       RETURNING count, GREATEST(1, CEIL(EXTRACT(EPOCH FROM (window_start + ($2 || ' seconds')::interval - now()))))::int AS retry_after`,
      [key, String(windowSec)],
    );
    const { count, retry_after: retryAfter } = rows[0];
    if (Math.random() < 0.01) run(`DELETE FROM rate_limits WHERE window_start < now() - interval '1 day'`).catch(() => {});
    return { allowed: count <= limit, retryAfter };
  } catch (err) {
    console.error('[rate-limit] store unavailable, using the in-memory limit:', err.message);
    return hitInMemory(key, limit, windowSec);
  }
}

const normEmail = (v) => String(v || '').trim().toLowerCase();

// Rules per POST path: [limit, windowSec] for the caller's IP, and for the address in the body (when it has one).
export const AUTH_LIMITS = {
  '/login': { ip: [20, 900], email: [8, 900] },
  '/login/code/send': { ip: [10, 3600], email: [5, 3600] },
  '/login/code/verify': { ip: [30, 900], email: [10, 900] },
  '/get-started/code/send': { ip: [10, 3600], email: [5, 3600] },
  '/get-started/code/verify': { ip: [30, 900], email: [10, 900] },
  // Says whether an address already has a workspace, so it is the one route that could be used to sweep addresses: kept tight.
  '/get-started/email/check': { ip: [20, 3600], email: [10, 3600] },
  '/get-started/resume-link/redeem': { ip: [30, 900] },
  '/signup-requests': { ip: [5, 3600], email: [3, 3600], emailField: 'contactEmail' },
  '/signup/activate': { ip: [20, 900] },
  '/signup/verify': { ip: [20, 900] },
  '/contact-requests': { ip: [5, 3600], email: [3, 3600], emailField: 'contactEmail' },
};

export function authRateLimit({ limits = AUTH_LIMITS, hitFn = hit } = {}) {
  return async function authRateLimitMiddleware(req, res, next) {
    if (devFixedCode()) return next(); // local testing with a fixed code: no sign-in limits either
    // Express matches routes case-insensitively and ignores a trailing slash, so the lookup must too, or
    // `POST /login/` or `/LOGIN` would reach the route and skip its limit.
    const path = String(req.path || '').toLowerCase().replace(/\/+$/, '') || '/';
    const rule = req.method === 'POST' ? limits[path] : null;
    if (!rule) return next();
    try {
      const checks = [hitFn(`ip:${path}:${req.ip}`, ...rule.ip)];
      const email = rule.email ? normEmail(req.body?.[rule.emailField || 'email']) : '';
      if (email) checks.push(hitFn(`em:${path}:${email}`, ...rule.email));
      const results = await Promise.all(checks);
      const blocked = results.find((r) => !r.allowed);
      if (blocked) {
        res.set('Retry-After', String(blocked.retryAfter));
        const mins = Math.max(1, Math.ceil(blocked.retryAfter / 60));
        // The same answer whatever the address is, so it says nothing about which accounts exist.
        return res.status(429).json({ error: `Too many attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`, code: 'RATE_LIMITED' });
      }
    } catch (err) {
      console.error('[rate-limit] check failed, allowing the request:', err.message);
    }
    return next();
  };
}
