import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@localhost:5432/test';
const { narrate, withSummaryContext, writePendingSummaries } = await import('./run-summary.js');
const ON = { LLM_WORKER_MODE: 'on' };

test('with the worker closed the summary is left for later and the AI is not called', async () => {
  let calls = 0;
  const r = await withSummaryContext(() => narrate('SYS', { a: 1 }, { maxTokens: 250, fallback: 'plain' }, { llm: async () => { calls++; }, online: async () => false, env: ON }));
  assert.deepEqual([r.output, r.pendingSummary, calls], ['plain', { system: 'SYS', maxTokens: 250 }, 0]);
});

test('with the worker open it is written at once; a failed call is left for later', async () => {
  const ok = await withSummaryContext(() => narrate('SYS', { a: 1 }, {}, { llm: async (s, u) => `${s} ${u}`, online: async () => true, env: ON }));
  assert.deepEqual([ok.output, ok.pendingSummary], ['SYS Facts: {"a":1}', null]);
  const bad = await withSummaryContext(() => narrate('SYS', {}, {}, { llm: async () => { throw new Error('down'); }, online: async () => true, env: ON }));
  assert.equal(bad.output, null); assert.ok(bad.pendingSummary);
});

test('two agents running together keep their own pending summaries', async () => {
  const go = (s) => withSummaryContext(async () => { await null; return narrate(s, {}, {}, { online: async () => false, env: ON }); });
  assert.deepEqual((await Promise.all([go('A'), go('B')])).map((r) => r.pendingSummary.system), ['A', 'B']);
});

test('waiting summaries are written, an empty answer or an error is not saved, and the budget stops the work', async () => {
  const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: i + 1, site_id: 1, facts: { i }, pending: { system: 'S', maxTokens: 9 } }));
  const saved = [];
  const r = await writePendingSummaries({}, { list: async () => rows(4), save: async (id, t) => saved.push([id, t]), llm: async (s, u) => { if (u.includes('"i":1')) return ' '; if (u.includes('"i":2')) throw new Error('x'); return 'text'; } });
  assert.deepEqual([r, saved.map((x) => x[0]).sort()], [{ waiting: 4, written: 2, failed: 2 }, [1, 4]]);
  let t = 0;
  const cut = await writePendingSummaries({ budgetMs: 10, parallel: 1, now: () => t }, { list: async () => rows(5), save: async () => {}, llm: async () => { t += 6; return 'x'; } });
  assert.equal(cut.written, 2);
});
