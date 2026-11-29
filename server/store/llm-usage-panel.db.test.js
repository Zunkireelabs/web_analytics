import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, query } from '../db.js';
import { insertUsageRow, usageRow, usageOverview, saveUsageLimit, resetUsageCount } from './llm-usage.js';

// The real SQL against a real Postgres (migrations 278 and 279): totals per project, the allowance, and a reset that hides nothing.
let site;
const NOW = new Date('2026-12-12T06:00:00Z');
const add = (created, inp, out, gen = 'faq') => insertUsageRow({ ...usageRow({ provider: 'claude-worker', model: 'm', usage: { input: inp, output: out }, siteId: site.id, generatorId: gen }, {}) }).then(() => query('UPDATE llm_usage SET created_at = $1 WHERE id = (SELECT max(id) FROM llm_usage WHERE site_id = $2)', [created, site.id]));

before(async () => {
  site = (await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, repo_owner, repo_name) VALUES ('usage-panel-test','sc-domain:usage-panel.example','x','o','r') RETURNING id, name`)).rows[0];
  await add('2026-12-02T05:00:00Z', 600000, 100000);
  await add('2026-12-09T05:00:00Z', 400000, 100000, 'blog-outline');
  await add('2026-11-20T05:00:00Z', 7000000, 1000000); // last month: never counted in December
});
after(async () => { await query('DELETE FROM llm_usage WHERE site_id = $1', [site.id]); await query('DELETE FROM llm_usage_limits WHERE site_id = $1', [site.id]); await query('DELETE FROM sites WHERE id = $1', [site.id]); await pool.end(); });

const mine = async (month = null) => (await usageOverview({ sites: [{ id: site.id, name: site.name }], now: NOW, month })).projects.find((p) => p.siteId === site.id);

describe('AI usage panel against a real database', () => {
  test('counts only this month, grouped by generator, with no allowance set', async () => {
    const p = await mine();
    assert.equal(p.used, 1200000); assert.equal(p.monthTotal, 1200000);
    assert.deepEqual(p.generators.map((g) => g.generator), ['faq', 'blog-outline']);
    assert.deepEqual([p.state, p.percent], ['no-limit', null]);
  });
  test('an allowance gives a percentage and a pace; November stays separate', async () => {
    await saveUsageLimit(site.id, { monthlyTokens: 2000000, atLimit: 'warn' }, 'test');
    const p = await mine();
    assert.equal(p.percent, 60); assert.equal(p.state, 'ahead'); assert.equal(p.updatedBy, 'test');
    assert.equal((await mine('2026-11')).used, 8000000);
  });
  test('a reset counts from now but every earlier row is still there and still in the month total', async () => {
    await resetUsageCount(site.id, 'test', { now: new Date('2026-12-10T00:00:00Z') });
    await add('2026-12-11T05:00:00Z', 50000, 10000);
    const p = await mine();
    assert.equal(p.used, 60000); assert.equal(p.monthTotal, 1260000); assert.equal(p.resetAt, '2026-12-10T00:00:00.000Z');
    const { rows } = await query('SELECT count(*)::int n FROM llm_usage WHERE site_id = $1', [site.id]);
    assert.equal(rows[0].n, 4, 'a reset deletes nothing');
    assert.equal((await mine('2026-11')).used, 8000000, 'and a reset in December does not touch November');
  });
});
