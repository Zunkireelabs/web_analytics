import test from 'node:test';
import assert from 'node:assert/strict';
import { topUpBlogTopics } from './top-up.js';

const rec = (id) => ({ id, recommendation_type: 'blog-outline' });
const run = (site, over = {}) => {
  const asked = [];
  return topUpBlogTopics(site, {
    have: 2, ceiling: 5, knownIds: new Set([1]), log: () => {},
    research: async (_s, o) => { asked.push(o.want); return { proposed: 4 }; },
    listOpen: async () => [rec(1), rec(2), rec(3), rec(4), rec(5)], usable: () => true, gate: async (_s, l) => ({ kept: l }), ...over,
  }).then((kept) => ({ kept: kept.map((r) => r.id), asked }));
};

test('a short blog day asks for the shortfall once, and never counts topics it already had', async () => {
  assert.deepEqual(await run({ id: 1 }), { kept: [2, 3, 4], asked: [3] });
  assert.deepEqual(await run({ id: 1 }), { kept: [], asked: [] });
  assert.deepEqual(await run({ id: 2 }, { have: 1, written: 4 }), { kept: [], asked: [] });
});
