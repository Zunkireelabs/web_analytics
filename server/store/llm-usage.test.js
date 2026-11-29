import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { usageRow, withUsageContext, recordUsage, insertUsageRow, currentUsageContext } from './llm-usage.js';

describe('llm usage ledger', () => {
  test('a worker call keeps its tokens, cache tokens and the cost Claude Code reported', () => {
    const r = usageRow({ provider: 'claude-worker', model: 'claude-haiku-4-5', usage: { input: 1200, output: 300, cacheRead: 5000, cacheCreation: 40 }, costUsd: 0.004, costBasis: 'reported', source: 'worker', siteId: 8862, generatorId: 'faq' }, {});
    assert.deepEqual([r.site_id, r.provider, r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_creation_tokens, r.cost_usd, r.cost_basis, r.source], [8862, 'claude-worker', 1200, 300, 5000, 40, 0.004, 'reported', 'worker']);
  });
  test('OpenAI and Anthropic usage shapes both map, and an unknown cost stays NULL (never a guess)', () => {
    assert.equal(usageRow({ provider: 'openai', usage: { prompt_tokens: 10, completion_tokens: 5 } }, {}).input_tokens, 10);
    const a = usageRow({ provider: 'anthropic', usage: { input_tokens: 7, output_tokens: 3 } }, {});
    assert.deepEqual([a.output_tokens, a.cost_usd, a.cost_basis], [3, null, null]);
  });
  test('a call with no usage at all is not recorded', () => {
    assert.equal(usageRow({ provider: 'openai', usage: {} }, {}), null);
    assert.equal(usageRow({ provider: 'openai' }, {}), null);
    assert.equal(usageRow({ usage: { input_tokens: 5 } }, {}), null);
  });
  test('the project comes from the call context, and an inner context overrides it', async () => {
    await withUsageContext({ siteId: 5, generatorId: 'outer' }, async () => {
      assert.equal(usageRow({ provider: 'openai', usage: { prompt_tokens: 1 } }).site_id, 5);
      await withUsageContext({ generatorId: 'inner' }, async () => {
        const r = usageRow({ provider: 'openai', usage: { prompt_tokens: 1 } });
        assert.deepEqual([r.site_id, r.generator_id], [5, 'inner']);
      });
    });
    assert.deepEqual(currentUsageContext(), {});
  });
  test('a non-integer project id is stored as NULL, not as junk', () => {
    assert.equal(usageRow({ provider: 'openai', usage: { prompt_tokens: 1 }, siteId: 'abc' }, {}).site_id, null);
  });
  test('recording never throws and never waits, even when the database is down', async () => {
    const row = recordUsage({ provider: 'openai', usage: { prompt_tokens: 3 } }, { run: async () => { throw new Error('db down'); } });
    assert.equal(row.input_tokens, 3);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(recordUsage({}, { run: async () => { throw new Error('x'); } }), null);
  });
  test('the insert writes every column in order', async () => {
    let args;
    await insertUsageRow(usageRow({ provider: 'openai', model: 'gpt-4o-mini', usage: { prompt_tokens: 2, completion_tokens: 1 }, costUsd: 0.1, siteId: 9, generatorId: 'g' }, {}), async (_sql, p) => { args = p; });
    assert.equal(args.length, 13);
    assert.deepEqual([args[0], args[1], args[6], args[7], args[10]], [9, 'openai', 2, 1, 0.1]);
  });
});
