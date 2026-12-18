import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildMcpServer } from './index.js';

const names = (level) => Object.keys(buildMcpServer(1, level, 1)._registeredTools || {});

describe('each tier is a strict superset of the one below', () => {
  const tiers = ['read_only', 'ai_actions', 'automation', 'admin'];
  test('tool sets only grow with the tier', () => {
    for (let i = 1; i < tiers.length; i++) {
      const lower = new Set(names(tiers[i - 1]));
      const upper = new Set(names(tiers[i]));
      for (const n of lower) assert.ok(upper.has(n), `${tiers[i]} lost ${n}`);
      assert.ok(upper.size > lower.size, `${tiers[i]} adds nothing over ${tiers[i - 1]}`);
    }
  });
  test('a read-only token has no tool that changes state (names: create/update/delete/approve/apply/run)', () => {
    const mutating = names('read_only').filter((n) => /^(create|update|delete|approve|apply|run|set|add|remove|trigger)_/.test(n));
    assert.deepEqual(mutating, []);
  });
  test('an unknown level gets no more than read_only', () => {
    assert.ok(names('bogus').length <= names('read_only').length);
  });
});
