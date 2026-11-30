// Enforces a project's AI usage cap (llm_usage_limits.at_limit) at the one place every AI call enters (llm.js).
//  warn        nothing is stopped; the sidebar card shows the state.
//  pause-blogs blog work for that project stops once its month's usage reaches the allowance.
//  pause-all   every AI call for that project stops.
// Fails OPEN: a lookup error never blocks a call. Cached for a minute so it adds no database work per call.
import { monthBounds, periodStart } from './usage-pace.js';

const TTL_MS = 60_000;
const cache = new Map(); // siteId -> { at, state }

export const isBlogWork = ({ generatorId, task } = {}) => /blog/i.test(`${generatorId || ''} ${task || ''}`);

/** Pure. Should this call be refused, given the project's limit row and what it has used since its count started? */
export function gateVerdict({ limit, used }, ctx = {}) {
  if (!limit || limit.monthly_tokens == null || !limit.at_limit || limit.at_limit === 'warn') return { blocked: false };
  if (Number(used) < Number(limit.monthly_tokens)) return { blocked: false };
  if (limit.at_limit === 'pause-all' || (limit.at_limit === 'pause-blogs' && isBlogWork(ctx))) return { blocked: true, mode: limit.at_limit };
  return { blocked: false };
}

async function loadState(siteId, run, now) {
  const { rows } = await run('SELECT monthly_tokens, at_limit, reset_at FROM llm_usage_limits WHERE site_id = $1', [siteId]);
  const limit = rows[0];
  if (!limit || limit.monthly_tokens == null || limit.at_limit === 'warn') return { limit: null, used: 0 };
  const start = periodStart(monthBounds(null, now), limit.reset_at);
  const u = await run('SELECT COALESCE(sum(input_tokens + output_tokens), 0)::bigint AS used FROM llm_usage WHERE site_id = $1 AND created_at >= $2', [siteId, start]);
  return { limit, used: Number(u.rows[0]?.used || 0) };
}

/** Throws (err.usageCapped = true) when the project's cap says this call must not run. */
export async function assertWithinUsageCap(ctx, { run = null, now = new Date() } = {}) {
  if (!Number.isInteger(ctx?.siteId)) return;
  try {
    const q = run || (async (...a) => (await import('../db.js')).query(...a));
    let hit = cache.get(ctx.siteId);
    if (!hit || now - hit.at > TTL_MS) { hit = { at: +now, state: await loadState(ctx.siteId, q, now) }; cache.set(ctx.siteId, hit); }
    const v = gateVerdict(hit.state, ctx);
    if (!v.blocked) return;
    const err = new Error(v.mode === 'pause-all' ? 'AI work for this project is paused: its monthly usage cap was reached.' : 'Blog work for this project is paused: its monthly usage cap was reached.');
    err.usageCapped = true;
    throw err;
  } catch (e) { if (e.usageCapped) throw e; /* fail open */ }
}
export const clearUsageGateCache = () => cache.clear();
