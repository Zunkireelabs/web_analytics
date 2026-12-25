import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routePrompts, pageHasFaq } from './prompt-route.js';

const rec = (id, params = {}) => ({ id, recommendation_type: 'blog-outline', finding_ids: [`ai-visibility:prompt:${id}`], params: { topic: `question ${id}`, ...params } });
const site = { id: 1 };
const PAGE = 'https://x.test/blog/question';
function setup(over = {}) {
  const c = { dismissed: [], marked: [], added: [] };
  return { c, deps: {
    listPages: async () => [PAGE], overlap: () => 1, analyze: async () => ({ ok: true, analysis: { title: 't', bodyText: 'b' } }),
    judge: async () => ({ action: 'new', page: null }), mayAdd: () => true,
    dismiss: async (id) => { c.dismissed.push(id); }, mark: async (id, r) => { c.marked.push([id, r.routed]); },
    addToPage: async (s, r, page) => { c.added.push([r.id, page]); return true; }, refusedFaqs: async () => [], ...over,
  } };
}
const run = async (list, over) => { const { c, deps } = setup(over); return { c, ids: (await routePrompts(site, list, { deps, log: () => {} })).map((r) => r.id) }; };

test('already answered: closed, nothing written', async () => {
  const { c, ids } = await run([rec(1)], { judge: async () => ({ action: 'covered', page: PAGE }) });
  assert.deepEqual([ids, c.dismissed, c.added], [[], [1], []]);
});

test('belongs on an existing page: added there, no new post', async () => {
  const { c, ids } = await run([rec(1)], { judge: async () => ({ action: 'add', page: PAGE }) });
  assert.deepEqual([ids, c.dismissed, c.added], [[], [1], [[1, PAGE]]]);
});

test('a page that cannot take the addition becomes a new post instead of being lost', async () => {
  const { c, ids } = await run([rec(1)], { judge: async () => ({ action: 'add', page: PAGE }), addToPage: async () => false });
  assert.deepEqual([ids, c.dismissed, c.marked], [[1], [], [[1, 'new']]]);
});

test('no page fits: stays a new post, without asking when the site has nothing close', async () => {
  assert.deepEqual((await run([rec(1)])).ids, [1]);
  assert.deepEqual((await run([rec(1)], { overlap: () => 0, judge: async () => { throw new Error('must not ask'); } })).ids, [1]);
});

test('worker down, bad answer, invented page or unreadable pages: held and left open, never guessed', async () => {
  for (const over of [
    { judge: async () => { throw new Error('worker not connected'); } }, { judge: async () => ({ action: 'maybe' }) },
    { judge: async () => ({ action: 'covered', page: 'https://x.test/other' }) }, { analyze: async () => { throw new Error('timeout'); } }, { listPages: async () => { throw new Error('db down'); } },
  ]) {
    const { c, ids } = await run([rec(1)], over);
    assert.deepEqual([ids, c.dismissed, c.marked], [[], [], []]);
  }
});

test('other fixes and already decided prompts pass through; only a batch is judged per pass', async () => {
  const fix = { id: 900, recommendation_type: 'faq', finding_ids: ['x'], params: {} };
  assert.deepEqual((await run([fix, rec(1, { routed: 'new' })], { judge: async () => { throw new Error('must not ask'); } })).ids, [900, 1]);
  assert.equal((await run(Array.from({ length: 40 }, (_, i) => rec(i + 1)))).ids.length, 25);
});

test('a refused prompt FAQ leaves the run (it came back as sections); one not refused stays', async () => {
  const faq = (id) => ({ id, recommendation_type: 'faq', finding_ids: ['ai-visibility:prompt:7'], params: { page: PAGE, questions: ['q'] } });
  assert.deepEqual((await run([faq(50), faq(51)], { refusedFaqs: async () => [50] })).ids, [51]);
});

test('a page that shows any FAQ, or has FAQ schema, never gets a second one', () => {
  assert.equal(pageHasFaq({ title: 't' }), false);
  for (const a of [{ hasFaqSchema: true }, { hasFaqHeading: true }, { faqVisibleQuestionCount: 1 }, { faqVisibleItems: [{}] }]) assert.equal(pageHasFaq(a), true);
});
