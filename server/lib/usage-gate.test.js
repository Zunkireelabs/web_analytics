import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateVerdict, assertWithinUsageCap, clearUsageGateCache } from './usage-gate.js';

const limit = (at_limit, monthly_tokens = 100) => ({ at_limit, monthly_tokens });
test('warn and no cap never block', () => {
  assert.equal(gateVerdict({ limit: limit('warn'), used: 999 }).blocked, false);
  assert.equal(gateVerdict({ limit: limit('pause-all', null), used: 999 }).blocked, false);
  assert.equal(gateVerdict({ limit: null, used: 999 }).blocked, false);
});
test('under the cap never blocks', () => assert.equal(gateVerdict({ limit: limit('pause-all'), used: 99 }).blocked, false));
test('pause-blogs blocks blog work only', () => {
  assert.equal(gateVerdict({ limit: limit('pause-blogs'), used: 100 }, { generatorId: 'blog-day' }).blocked, true);
  assert.equal(gateVerdict({ limit: limit('pause-blogs'), used: 100 }, { generatorId: 'faq' }).blocked, false);
});
test('pause-all blocks everything at the cap', () => assert.equal(gateVerdict({ limit: limit('pause-all'), used: 100 }, { generatorId: 'faq' }).blocked, true));
test('assert throws when capped, fails open on a database error, ignores calls with no project', async () => {
  clearUsageGateCache();
  const run = async (sql) => (/FROM llm_usage_limits/.test(sql) ? { rows: [{ monthly_tokens: 10, at_limit: 'pause-all', reset_at: null }] } : { rows: [{ used: 50 }] });
  await assert.rejects(() => assertWithinUsageCap({ siteId: 5 }, { run }), (e) => e.usageCapped === true);
  clearUsageGateCache();
  await assertWithinUsageCap({ siteId: 6 }, { run: async () => { throw new Error('db down'); } });
  await assertWithinUsageCap({ siteId: null }, { run });
});
