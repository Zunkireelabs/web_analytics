import { AsyncLocalStorage } from 'node:async_hooks';
// Loaded on use: every agent imports this file, and llm.js's SDK chain fails to load under Node 20's test module mocks.
const callLLM = async (...args) => (await import('../../llm.js')).callLLM(...args);
import { workerMode, workerFallback } from '../../lib/claude-worker-provider.js';
import { workerOnline } from '../../store/llm-requests.js';

// AN AGENT'S WRITTEN SUMMARY. The agents run at about 07:00 and the worker (the only AI) starts at 10:30, so nine runs in ten had no summary. Worse, each
// failed call was counted as "the AI was down during this run", which marked complete findings as incomplete and stopped fixed issues from closing.
// With the worker closed the summary is now left for later: the runner stores what is needed to write it, and writePendingSummaries does it in worker hours.
const run = new AsyncLocalStorage();
export const withSummaryContext = async (fn) => { const ctx = { pending: null }; const output = await run.run(ctx, fn); return { output, pendingSummary: ctx.pending }; };

/** The summary text, or `fallback` when it cannot be written now. Never throws. */
export async function narrate(system, facts, { maxTokens = 300, fallback = null, label = 'agent' } = {}, { llm = callLLM, online = workerOnline, env = process.env } = {}) {
  const later = () => { const ctx = run.getStore(); if (ctx) ctx.pending = { system, maxTokens }; return fallback; };
  try {
    if (workerMode(env) && workerFallback(env) !== 'api' && !(await online())) return later();
    return await llm(system, `Facts: ${JSON.stringify(facts)}`, { maxTokens });
  } catch (err) {
    console.warn(`[agents] ${label} narrative failed:`, err.message);
    return later();
  }
}

/** Writes the summaries the newest runs are still waiting for, a few at a time, until the budget is used. The rest wait for the next day's runs. */
export async function writePendingSummaries({ budgetMs = 8 * 60_000, parallel = 3, now = Date.now } = {}, { list, save, llm = callLLM } = {}) {
  if (!list || !save) { const s = await import('../../store/agent-runs.js'); list ||= s.listRunsAwaitingSummary; save ||= s.saveRunSummary; }
  const queue = await list();
  const deadline = now() + budgetMs;
  const out = { waiting: queue.length, written: 0, failed: 0 };
  const lane = async () => {
    while (queue.length && now() < deadline) {
      const r = queue.shift();
      try {
        const text = String(await llm(r.pending.system, `Facts: ${JSON.stringify(r.facts)}`, { maxTokens: r.pending.maxTokens, siteId: r.site_id }) || '').trim();
        if (!text) throw new Error('empty answer');
        await save(r.id, text);
        out.written++;
      } catch (err) { out.failed++; console.warn(`[agents] summary for run ${r.id} not written: ${err.message}`); }
    }
  };
  await Promise.all(Array.from({ length: parallel }, lane));
  return out;
}
