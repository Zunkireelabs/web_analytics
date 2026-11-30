import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { formatTokens, statePill, ringOf, cardRows, monthLabel, emptyNote, parseAllowanceInput, orderProjects } from './usage-view.js';

describe('usage view', () => {
  test('token counts read short and exact where it matters', () => {
    assert.deepEqual([512, 1500, 12000, 940000, 1204000, 2e9].map(formatTokens), ['512', '1.5k', '12k', '94' + '0k', '1.20M', '2.00B']);
    assert.equal(formatTokens('x'), '0');
  });
  test('each state has its own wording and colour', () => {
    assert.deepEqual(statePill({ state: 'ahead' }), { label: 'Ahead of pace', tone: 'amber' });
    assert.deepEqual(statePill({ state: 'reached' }), { label: 'Limit reached', tone: 'red' });
    assert.deepEqual(statePill({ state: 'on-pace' }), { label: 'On pace', tone: 'green' });
    assert.equal(statePill({ state: 'no-limit' }).label, 'No limit set');
    assert.equal(statePill(null).label, 'No limit set');
  });
  test('no allowance means an empty ring with no percentage, never a fake 0%', () => {
    assert.deepEqual(ringOf({ percent: null, state: 'no-limit' }), { percent: 0, color: 'var(--border-canvas)', text: '' });
    assert.deepEqual(ringOf({ percent: 60, state: 'ahead' }), { percent: 60, color: '#d97706', text: '60%' });
    assert.equal(ringOf({ percent: 140, state: 'reached' }).percent, 100);
  });
  test('the card rows follow the approved layout', () => {
    assert.deepEqual(cardRows({ used: 1200000, allowance: 2000000, state: 'ahead', reachedLabel: '19 Dec' }),
      [{ label: 'Used this month', value: '1.20M tokens' }, { label: 'Allowance', value: '2.00M' }, { label: 'Reached at this pace', value: '19 Dec' }]);
    assert.deepEqual(cardRows({ used: 400000, allowance: null, state: 'no-limit' }).map((r) => r.value), ['400k tokens', 'Not set']);
    assert.equal(cardRows({ used: 2100000, allowance: 2000000, state: 'reached' })[2].value, '100k');
  });
  test('month label and the empty-month note', () => {
    assert.equal(monthLabel('2026-12'), 'December 2026');
    assert.equal(monthLabel('bad'), '');
    assert.match(emptyNote([{ used: 0, monthTotal: 0 }]), /Recording started/);
    assert.equal(emptyNote([{ used: 5, monthTotal: 5 }]), null);
  });
  test('the allowance box accepts commas, k and m, empty (no limit), and refuses the rest', () => {
    assert.deepEqual(parseAllowanceInput('2,000,000'), { value: 2000000 });
    assert.deepEqual(parseAllowanceInput('2m'), { value: 2000000 });
    assert.deepEqual(parseAllowanceInput('1.5M'), { value: 1500000 });
    assert.deepEqual(parseAllowanceInput('750k'), { value: 750000 });
    assert.deepEqual(parseAllowanceInput('  '), { value: null });
    for (const bad of ['abc', '-5', '2 million', '1e9']) assert.ok(parseAllowanceInput(bad).error, bad);
  });
  test('projects needing attention come first and "No project" is always last', () => {
    const o = orderProjects([{ siteId: null, state: 'no-limit', used: 9 }, { siteId: 1, state: 'on-pace', used: 5 }, { siteId: 2, state: 'ahead', used: 3 }, { siteId: 3, state: 'reached', used: 1 }]);
    assert.deepEqual(o.map((p) => p.siteId), [3, 2, 1, null]);
  });
});

import { usageByProvider, providerLabel } from './usage-view.js';
test('usageByProvider adds every project up per AI, biggest first', () => {
  const r = usageByProvider([
    { providers: [{ provider: 'openai', calls: 2, input: 10, output: 5 }, { provider: 'claude-worker', calls: 1, input: 100, output: 50 }] },
    { providers: [{ provider: 'openai', calls: 1, input: 1, output: 1 }] },
  ]);
  assert.deepEqual(r.map((x) => [x.label, x.tokens, x.calls]), [['Claude worker', 150, 1], ['OpenAI', 17, 3], ['Claude API (Anthropic)', 0, 0]]);
  assert.equal(providerLabel('anthropic'), 'Claude API (Anthropic)');
  // the worker, the Claude API and OpenAI always show, even at zero, and are never added together
  assert.deepEqual(usageByProvider(null).map((x) => x.label), ['Claude worker', 'Claude API (Anthropic)', 'OpenAI']);
});
