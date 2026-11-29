import { AsyncLocalStorage } from 'node:async_hooks';

// Persists every AI call's token usage per project (migration 278). Two rules:
//  1. NEVER block or fail the call being measured: recording is fire-and-forget and swallows its own errors.
//  2. The project comes from the call's own context (withUsageContext), set once where a call enters llm.js, so no provider call site has to carry a siteId.

// The database is loaded on first use, not at import: llm.js imports this module, and importing db.js pulls in .env, which must not happen just because a model was asked a question.
const query = async (...args) => (await import('../db.js')).query(...args);

const als = new AsyncLocalStorage();

/** Runs fn with { siteId, generatorId, task, source } attached to every usage row recorded inside it. Inner contexts override outer ones field by field. */
export const withUsageContext = (ctx, fn) => als.run({ ...(als.getStore() || {}), ...Object.fromEntries(Object.entries(ctx || {}).filter(([, v]) => v != null)) }, fn);
export const currentUsageContext = () => als.getStore() || {};

const int = (v) => (Number.isFinite(Number(v)) ? Math.max(0, Math.round(Number(v))) : 0);

/** Pure. The row to store, or null when the call carried no usage at all (nothing worth a row). */
export function usageRow({ provider, model = null, usage = {}, costUsd = null, costBasis = null, fallback = false, source, siteId, generatorId, task } = {}, ctx = currentUsageContext()) {
  if (!provider) return null;
  const input = int(usage.input_tokens ?? usage.prompt_tokens ?? usage.input);
  const output = int(usage.output_tokens ?? usage.completion_tokens ?? usage.output);
  const cacheRead = int(usage.cache_read_input_tokens ?? usage.cacheRead);
  const cacheCreate = int(usage.cache_creation_input_tokens ?? usage.cacheCreation);
  if (!input && !output && !cacheRead && !cacheCreate) return null;
  const cost = costUsd == null || !Number.isFinite(Number(costUsd)) ? null : Number(costUsd);
  return {
    site_id: Number.isInteger(siteId ?? ctx.siteId) ? (siteId ?? ctx.siteId) : null,
    provider, model: model ? String(model).slice(0, 80) : null,
    source: source || ctx.source || 'api',
    generator_id: (generatorId ?? ctx.generatorId) || null, task: (task ?? ctx.task) || null,
    input_tokens: input, output_tokens: output, cache_read_tokens: cacheRead, cache_creation_tokens: cacheCreate,
    cost_usd: cost, cost_basis: cost == null ? null : (costBasis || 'estimated'), fallback: Boolean(fallback),
  };
}

export async function insertUsageRow(row, run = query) {
  await run(
    `INSERT INTO llm_usage (site_id, provider, model, source, generator_id, task, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, cost_basis, fallback)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [row.site_id, row.provider, row.model, row.source, row.generator_id, row.task, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_creation_tokens, row.cost_usd, row.cost_basis, row.fallback],
  );
}

/** Fire-and-forget. Returns the row it tried to store (or null), never throws, never waits for the database. */
export function recordUsage(args, { run = query } = {}) {
  let row = null;
  try {
    row = usageRow(args);
    if (row) insertUsageRow(row, run).catch((err) => console.warn(`[llm-usage] could not record usage: ${err.message}`));
  } catch (err) { console.warn(`[llm-usage] could not record usage: ${err.message}`); }
  return row;
}

/** Usage per project and provider since `since` (default: the start of this month). Read-only. */
export async function usageSummary({ since = null, run = query } = {}) {
  const { rows } = await run(
    `SELECT s.name AS project, u.site_id, u.provider, count(*)::int AS calls,
            sum(u.input_tokens)::bigint AS input_tokens, sum(u.output_tokens)::bigint AS output_tokens,
            sum(u.cache_read_tokens)::bigint AS cache_read_tokens, sum(u.cost_usd) AS cost_usd,
            count(*) FILTER (WHERE u.cost_usd IS NULL)::int AS calls_without_cost
       FROM llm_usage u LEFT JOIN sites s ON s.id = u.site_id
      WHERE u.created_at >= COALESCE($1::timestamptz, date_trunc('month', now()))
      GROUP BY 1, 2, 3 ORDER BY (sum(u.input_tokens) + sum(u.output_tokens)) DESC`,
    [since],
  );
  return rows;
}

// ---- AI usage panel (platform admins): read every project's usage against its allowance, set the allowance, reset the count -------------------------------------
import { monthBounds, periodStart, paceOf, shortDate } from '../lib/usage-pace.js';

export const AT_LIMIT_CHOICES = ['warn', 'pause-blogs', 'pause-all'];
const num = (v) => Number(v || 0);

/**
 * Pure. Shapes the grouped rows of one month into one entry per project. `rows` are { site_id, provider, generator_id, calls, in_month_*, since_*: sums } from loadUsageRows.
 * "Used" is counted from the later of the month start and the project's reset; `monthTotal` always counts the whole month, so a reset never hides anything.
 */
export function buildUsageSummary({ sites, rows, limits, month, now = new Date() }) {
  const bounds = monthBounds(month, now);
  const limitOf = new Map((limits || []).map((l) => [l.site_id, l]));
  const out = [];
  const keys = [...sites.map((s) => ({ id: s.id, name: s.name })), { id: null, name: 'No project' }];
  for (const s of keys) {
    const mine = rows.filter((r) => (r.site_id ?? null) === s.id);
    const lim = s.id == null ? null : limitOf.get(s.id) || null;
    const start = periodStart(bounds, lim?.reset_at);
    const used = mine.reduce((a, r) => a + num(r.since_input) + num(r.since_output), 0);
    const monthTotal = mine.reduce((a, r) => a + num(r.month_input) + num(r.month_output), 0);
    const allowance = lim?.monthly_tokens == null ? null : Number(lim.monthly_tokens);
    const pace = paceOf({ used, allowance, start, end: bounds.end, now });
    const byProvider = new Map(); const byGenerator = new Map();
    for (const r of mine) {
      const p = byProvider.get(r.provider) || { provider: r.provider, calls: 0, input: 0, output: 0, cacheRead: 0, costUsd: 0, costKnown: false };
      p.calls += num(r.since_calls); p.input += num(r.since_input); p.output += num(r.since_output); p.cacheRead += num(r.since_cache);
      if (r.since_cost != null) { p.costUsd += num(r.since_cost); p.costKnown = true; }
      byProvider.set(r.provider, p);
      const g = r.generator_id || '(none named)';
      byGenerator.set(g, (byGenerator.get(g) || 0) + num(r.since_input) + num(r.since_output));
    }
    out.push({
      siteId: s.id, name: s.name, month: bounds.label,
      used, monthTotal, allowance, atLimit: lim?.at_limit || 'warn',
      resetAt: lim?.reset_at && lim.reset_at > bounds.start && lim.reset_at < bounds.end ? new Date(lim.reset_at).toISOString() : null,
      state: pace.state, percent: pace.percent, expectedPercent: pace.expectedPercent, projected: pace.projected,
      reachedAt: pace.reachedAt ? pace.reachedAt.toISOString() : null, reachedLabel: shortDate(pace.reachedAt),
      updatedBy: lim?.updated_by || null, updatedAt: lim?.updated_at ? new Date(lim.updated_at).toISOString() : null,
      providers: [...byProvider.values()].filter((p) => p.calls > 0 || p.input || p.output).sort((a, b) => (b.input + b.output) - (a.input + a.output)),
      generators: [...byGenerator.entries()].filter(([, t]) => t > 0).map(([generator, tokens]) => ({ generator, tokens })).sort((a, b) => b.tokens - a.tokens).slice(0, 6),
    });
  }
  return { month: bounds.label, from: bounds.start.toISOString(), to: bounds.end.toISOString(), projects: out };
}

/** The month's usage grouped by project, provider and generator, each with its whole-month and since-reset sums. */
export async function loadUsageRows({ month, now = new Date(), run = query } = {}) {
  const b = monthBounds(month, now);
  const { rows } = await run(
    `WITH per AS (
       SELECT u.*, GREATEST($1::timestamptz, CASE WHEN l.reset_at IS NOT NULL AND l.reset_at > $1 AND l.reset_at < $2 THEN l.reset_at ELSE $1::timestamptz END) AS counted_from
         FROM llm_usage u LEFT JOIN llm_usage_limits l ON l.site_id = u.site_id
        WHERE u.created_at >= $1 AND u.created_at < $2)
     SELECT site_id, provider, generator_id,
            sum(input_tokens)::bigint AS month_input, sum(output_tokens)::bigint AS month_output,
            sum(input_tokens) FILTER (WHERE created_at >= counted_from)::bigint AS since_input,
            sum(output_tokens) FILTER (WHERE created_at >= counted_from)::bigint AS since_output,
            sum(cache_read_tokens) FILTER (WHERE created_at >= counted_from)::bigint AS since_cache,
            count(*) FILTER (WHERE created_at >= counted_from)::int AS since_calls,
            sum(cost_usd) FILTER (WHERE created_at >= counted_from) AS since_cost
       FROM per GROUP BY 1, 2, 3`,
    [b.start, b.end],
  );
  return rows;
}

export async function loadUsageLimits({ run = query } = {}) {
  const { rows } = await run('SELECT site_id, monthly_tokens, at_limit, reset_at, updated_by, updated_at FROM llm_usage_limits');
  return rows;
}

/** @param {{id:number,name:string}[]} sites the active projects */
export async function usageOverview({ sites, month = null, now = new Date(), run = query } = {}) {
  const [rows, limits] = await Promise.all([loadUsageRows({ month, now, run }), loadUsageLimits({ run })]);
  return buildUsageSummary({ sites, rows, limits, month, now });
}

/** Pure. Validates an allowance change; { ok, monthlyTokens, atLimit } or { ok:false, error }. monthlyTokens null/'' means no limit. */
export function parseLimitInput(body = {}) {
  const raw = body.monthlyTokens;
  let monthlyTokens = null;
  if (raw !== null && raw !== undefined && String(raw).trim() !== '') {
    const n = Number(String(raw).replace(/[,\s_]/g, ''));
    if (!Number.isInteger(n) || n < 0 || n > 1e12) return { ok: false, error: 'The allowance must be a whole number of tokens, 0 or more.' };
    monthlyTokens = n;
  }
  const atLimit = body.atLimit === undefined ? 'warn' : body.atLimit;
  if (!AT_LIMIT_CHOICES.includes(atLimit)) return { ok: false, error: 'Choose what happens at the limit: warn only, pause blogs or pause all.' };
  return { ok: true, monthlyTokens, atLimit };
}

export async function saveUsageLimit(siteId, { monthlyTokens, atLimit }, actor, { run = query } = {}) {
  await run(
    `INSERT INTO llm_usage_limits (site_id, monthly_tokens, at_limit, updated_by, updated_at) VALUES ($1,$2,$3,$4,now())
     ON CONFLICT (site_id) DO UPDATE SET monthly_tokens = EXCLUDED.monthly_tokens, at_limit = EXCLUDED.at_limit, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [siteId, monthlyTokens, atLimit, actor || null],
  );
}

/** Starts a fresh count from `now` for one project. Deletes nothing: llm_usage is untouched. */
export async function resetUsageCount(siteId, actor, { now = new Date(), run = query } = {}) {
  await run(
    `INSERT INTO llm_usage_limits (site_id, reset_at, updated_by, updated_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (site_id) DO UPDATE SET reset_at = EXCLUDED.reset_at, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [siteId, now, actor || null],
  );
}
