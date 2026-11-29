import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildUsageSummary, parseLimitInput, saveUsageLimit, resetUsageCount, AT_LIMIT_CHOICES } from './llm-usage.js';

const NOW = new Date('2026-12-12T06:00:00Z');
const row = (site_id, provider, generator_id, inp, out, extra = {}) => ({ site_id, provider, generator_id, month_input: inp, month_output: out, since_input: inp, since_output: out, since_cache: 0, since_calls: 3, since_cost: null, ...extra });

describe('usage panel: summary', () => {
  const sites = [{ id: 1, name: 'Zunkiree' }, { id: 2, name: 'Admizz' }];
  test('one entry per project, plus "No project" for platform-level calls, each against its own allowance', () => {
    const r = buildUsageSummary({ sites, now: NOW, month: null,
      rows: [row(1, 'claude-worker', 'faq', 900000, 300000), row(2, 'openai', 'ai-visibility', 100000, 20000), row(null, 'claude-worker', null, 50000, 5000)],
      limits: [{ site_id: 1, monthly_tokens: '2000000', at_limit: 'warn' }] });
    const by = Object.fromEntries(r.projects.map((p) => [p.name, p]));
    assert.equal(by.Zunkiree.used, 1200000); assert.equal(by.Zunkiree.state, 'ahead'); assert.equal(by.Zunkiree.percent, 60);
    assert.equal(by.Admizz.state, 'no-limit'); assert.equal(by.Admizz.percent, null);
    assert.equal(by['No project'].used, 55000); assert.equal(by['No project'].generators[0].generator, '(none named)');
  });
  test('a reset counts from the reset, but the month total still includes everything (nothing is hidden)', () => {
    const r = buildUsageSummary({ sites, now: NOW, month: null,
      rows: [row(1, 'claude-worker', 'faq', 1000000, 200000, { since_input: 100000, since_output: 20000 })],
      limits: [{ site_id: 1, monthly_tokens: '2000000', at_limit: 'warn', reset_at: new Date('2026-12-10T00:00:00Z') }] });
    const p = r.projects.find((x) => x.siteId === 1);
    assert.equal(p.used, 120000); assert.equal(p.monthTotal, 1200000);
    assert.equal(p.resetAt, '2026-12-10T00:00:00.000Z');
  });
  test('a reset from an earlier month is not shown as this month\'s', () => {
    const r = buildUsageSummary({ sites, now: NOW, month: null, rows: [], limits: [{ site_id: 1, monthly_tokens: '1000', at_limit: 'warn', reset_at: new Date('2026-10-01T00:00:00Z') }] });
    assert.equal(r.projects.find((x) => x.siteId === 1).resetAt, null);
  });
  test('top generators are ranked, and providers carry calls and tokens', () => {
    const r = buildUsageSummary({ sites, now: NOW, month: null, rows: [row(1, 'claude-worker', 'faq', 100, 50), row(1, 'claude-worker', 'blog-outline', 900, 100), row(1, 'openai', 'faq', 10, 5)], limits: [] });
    const p = r.projects.find((x) => x.siteId === 1);
    assert.deepEqual(p.generators.map((g) => g.generator), ['blog-outline', 'faq']);
    assert.equal(p.providers[0].provider, 'claude-worker');
  });
});

describe('usage panel: input rules', () => {
  test('an allowance is a whole number of tokens; commas and spaces are accepted, empty means no limit', () => {
    assert.deepEqual(parseLimitInput({ monthlyTokens: '2,000,000' }), { ok: true, monthlyTokens: 2000000, atLimit: 'warn' });
    assert.equal(parseLimitInput({ monthlyTokens: '' }).monthlyTokens, null);
    assert.equal(parseLimitInput({ monthlyTokens: null }).monthlyTokens, null);
    assert.equal(parseLimitInput({}).monthlyTokens, null);
  });
  test('junk, negatives, decimals and absurd values are refused with a plain message', () => {
    for (const bad of ['abc', '-5', '1.5', '1e15', '99999999999999']) assert.equal(parseLimitInput({ monthlyTokens: bad }).ok, false, bad);
    assert.match(parseLimitInput({ monthlyTokens: 'abc' }).error, /whole number/);
  });
  test('only the known limit actions are accepted', () => {
    assert.deepEqual(AT_LIMIT_CHOICES, ['warn', 'pause-blogs', 'pause-all']);
    assert.equal(parseLimitInput({ monthlyTokens: 1, atLimit: 'delete-everything' }).ok, false);
    assert.equal(parseLimitInput({ monthlyTokens: 1, atLimit: 'pause-all' }).atLimit, 'pause-all');
  });
});

describe('usage panel: writes use parameters and touch only the settings table', () => {
  test('saving an allowance upserts llm_usage_limits and never llm_usage', async () => {
    const calls = [];
    await saveUsageLimit(7, { monthlyTokens: 2000000, atLimit: 'warn' }, 'a@b.c', { run: async (sql, p) => { calls.push({ sql, p }); } });
    assert.match(calls[0].sql, /INSERT INTO llm_usage_limits/); assert.doesNotMatch(calls[0].sql, /llm_usage\s/);
    assert.deepEqual(calls[0].p, [7, 2000000, 'warn', 'a@b.c']);
  });
  test('a reset only writes reset_at; it never deletes or updates usage rows', async () => {
    const calls = [];
    await resetUsageCount(7, 'a@b.c', { now: NOW, run: async (sql, p) => { calls.push({ sql, p }); } });
    assert.equal(calls.length, 1);
    assert.match(calls[0].sql, /reset_at/); assert.doesNotMatch(calls[0].sql, /DELETE|UPDATE llm_usage\b|TRUNCATE/i);
    assert.deepEqual(calls[0].p, [7, NOW, 'a@b.c']);
  });
});
