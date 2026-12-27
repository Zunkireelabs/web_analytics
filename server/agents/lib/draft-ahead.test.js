import test from 'node:test';
import assert from 'node:assert/strict';
import { alternateBlogsAndFixes, draftAheadCount, makeDraftAhead } from './draft-ahead.js';

const item = (id, type = 'meta-title', page = `/p${id}`) => ({ rec: { id, recommendation_type: type, page } });
const tick = () => new Promise((r) => setImmediate(r));
const make = (over = {}) => {
  const started = [];
  const d = makeDraftAhead({ ahead: 2, targetOf: (r) => r.page, write: async (r) => { started.push(r.id); return { id: `d${r.id}` }; }, ...over });
  return { d, started };
};

test('a prompt day alternates blogs and fixes, each kind in its own order', () => {
  const q = [item(1, 'blog-outline'), item(2, 'blog-outline'), item(3, 'blog-outline'), item(4), item(5)];
  assert.deepEqual(alternateBlogsAndFixes(q).map((i) => i.rec.id), [1, 4, 2, 5, 3]);
});

test('writes at most `ahead` drafts and hands each over once', async () => {
  const { d, started } = make();
  d.start([item(1), item(2), item(3), item(4)], 0, () => true); await tick();
  assert.deepEqual(started, [2, 3]);
  assert.deepEqual(await d.take({ id: 2 }), { id: 'd2' });
  assert.equal(d.take({ id: 2 }), null);
});

test('never two items on one target, and never two new pages, side by side', async () => {
  const { d, started } = make();
  d.start([item(1, 'blog-outline'), item(2, 'blog-outline'), item(3, 'faq', '/a'), item(4, 'expand-content', '/a'), item(5)], 0, () => true); await tick();
  assert.deepEqual(started, [3, 5]);
});

test('the loop can refuse, and 0 switches it off', async () => {
  const a = make(); a.d.start([item(1), item(2)], 0, () => false);
  const b = make({ ahead: 0 }); b.d.start([item(1), item(2)], 0, () => true); await tick();
  assert.deepEqual([...a.started, ...b.started], []);
  assert.equal(draftAheadCount({ DRAFT_AHEAD: '0' }), 0);
  assert.equal(draftAheadCount({}), 2);
});

test('a refusal is thrown at the item\'s own turn; leftovers returns only finished drafts', async () => {
  const { d } = make({ write: async (r) => { if (r.id === 2) throw new Error('refused'); return { id: `d${r.id}` }; } });
  d.start([item(1), item(2), item(3)], 0, () => true);
  await assert.rejects(d.take({ id: 2 }), /refused/);
  assert.deepEqual(await d.leftovers(), [{ id: 'd3' }]);
});
