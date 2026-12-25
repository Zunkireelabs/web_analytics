import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blogDayMode, applyBlogDay, blogDayEvery } from './blog-day.js';

const DAY = 86_400_000;
const ON = { BLOG_DAY_EVERY_N_DAYS: '3' };
const rec = (id, type, priority = 'medium') => ({ id, recommendation_type: type, priority });
const pool = [rec(1, 'blog-outline'), rec(2, 'faq'), rec(3, 'meta-title', 'high'), rec(4, 'expand-content', 'low'), rec(5, 'blog-outline', 'high')];

test('every third day is a blog day, and it is the same day for every project', () => {
  const modes = [0, 1, 2, 3, 4, 5, 6].map((d) => blogDayMode({ now: (18000 + d) * DAY, env: ON }));
  const idx = modes.map((m, i) => (m === 'blog' ? i : -1)).filter((i) => i >= 0);
  assert.ok(idx.every((v, i) => i === 0 || v - idx[i - 1] === 3), `blog days must be 3 apart: ${idx}`);
  assert.deepEqual(new Set(modes), new Set(['blog', 'normal']));
});
test('a blog day keeps the blogs AND every fix (blogs run first, fixes follow)', () => {
  assert.deepEqual(applyBlogDay(pool, 'blog').map((r) => r.id), [1, 2, 3, 4, 5]);
});
test('every other day has no blog and keeps all the normal fixes', () => {
  assert.deepEqual(applyBlogDay(pool, 'normal').map((r) => r.id), [2, 3, 4]);
});
test('off unless set: nothing is filtered and a blog is queued daily as before', () => {
  assert.equal(blogDayMode({ env: {} }), 'off');
});
test('turned off (0 or 1), nothing is filtered: a blog is queued daily as before', () => {
  assert.equal(blogDayMode({ env: { BLOG_DAY_EVERY_N_DAYS: '0' } }), 'off');
  assert.equal(blogDayMode({ env: { BLOG_DAY_EVERY_N_DAYS: '1' } }), 'off');
  assert.equal(applyBlogDay(pool, 'off'), pool);
  assert.equal(blogDayEvery({ BLOG_DAY_EVERY_N_DAYS: 'x' }), 0);
});
test('a blog day with no blog candidate still runs every fix', () => {
  assert.deepEqual(applyBlogDay([rec(2, 'faq'), rec(3, 'meta-title', 'high')], 'blog').map((r) => r.id), [2, 3]);
});
test('the input list is never mutated', () => {
  const copy = [...pool]; applyBlogDay(pool, 'blog'); assert.deepEqual(pool, copy);
});

test('BLOG_DAY_START makes that date the first blog day, then every Nth day; 2026-11-25 starts the owner\'s rule', async () => {
  const { blogDayMax } = await import('./blog-day.js');
  const env = { BLOG_DAY_EVERY_N_DAYS: '3', BLOG_DAY_START: '2026-11-25' };
  const at = (iso) => blogDayMode({ now: Date.parse(`${iso}T06:00:00Z`), env });
  assert.deepEqual(['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-12-01'].map(at), ['blog', 'normal', 'normal', 'blog', 'blog']);
  assert.equal(at('2026-11-22'), 'blog', 'counting back from the start keeps the same rhythm');
  assert.equal(blogDayMax({}), 6);
  assert.equal(blogDayMax({ BLOG_DAY_MAX_BLOGS: '5' }), 5);
  assert.equal(blogDayMax({ BLOG_DAY_MAX_BLOGS: '99' }), 12);
  assert.equal(blogDayMax({ BLOG_DAY_MAX_BLOGS: 'x' }), 6);
});

// PROMPT DAYS: the AI-visibility prompt blogs run on their own 3-day rhythm, one day off the blog days.
import { promptDayMode, promptDayMax, isPromptBlog } from './blog-day.js';
const PROMPT_ENV = { PROMPT_DAY_EVERY_N_DAYS: '3', PROMPT_DAY_START: '2026-12-08' };
const day = (iso) => Date.parse(`${iso}T12:00:00Z`);
const promptRec = (id) => ({ id, recommendation_type: 'blog-outline', finding_ids: [`ai-visibility:prompt:${id}`] });

test('prompt days start tomorrow (2026-12-08), repeat every third day, and never fall on a blog day', () => {
  const env = { ...ON, BLOG_DAY_START: '2026-11-25', ...PROMPT_ENV };
  const prompt = ['2026-12-08', '2026-12-11', '2026-12-14'];
  for (const d of prompt) { assert.equal(promptDayMode({ now: day(d), env }), 'prompt', d); assert.notEqual(blogDayMode({ now: day(d), env }), 'blog', d); }
  for (const d of ['2026-12-09', '2026-12-10', '2026-12-07']) assert.equal(promptDayMode({ now: day(d), env }), 'normal', d);
  for (const b of ['2026-12-07', '2026-12-10', '2026-12-13']) assert.equal(blogDayMode({ now: day(b), env }), 'blog', b);
});

test('prompt days are off unless configured, and the batch size is bounded', () => {
  assert.equal(promptDayMode({ now: day('2026-12-08'), env: {} }), 'off');
  assert.equal(promptDayMax({}), 5);
  assert.equal(promptDayMax({ PROMPT_DAY_MAX: '999' }), 100);
  assert.equal(promptDayMax({ PROMPT_DAY_MAX: 'x' }), 5);
});

test('a prompt blog is kept on a prompt day only, and is no part of a blog day; other blogs are untouched', () => {
  const list = [promptRec(1), rec(2, 'blog-outline'), rec(3, 'faq')];
  assert.deepEqual(applyBlogDay(list, 'blog', 'normal').map((r) => r.id), [2, 3]);
  assert.deepEqual(applyBlogDay(list, 'normal', 'normal').map((r) => r.id), [3]);
  assert.deepEqual(applyBlogDay(list, 'normal', 'prompt').map((r) => r.id), [1, 3]);
  assert.deepEqual(applyBlogDay(list, 'off', 'normal').map((r) => r.id), [2, 3]);
  assert.deepEqual(applyBlogDay(list, 'blog', 'off').map((r) => r.id), [1, 2, 3], 'prompt days off: a prompt blog is an ordinary blog');
  assert.equal(isPromptBlog(rec(9, 'blog-outline')), false);
});

test('PROMPT_DAY_EVERY_N_DAYS=1 makes every day a prompt day, blog days included (clearing the backlog)', () => {
  const env = { ...ON, BLOG_DAY_START: '2026-11-25', PROMPT_DAY_EVERY_N_DAYS: '1', PROMPT_DAY_START: '2026-12-08' };
  for (const d of ['2026-12-25', '2026-12-26', '2026-12-28']) assert.equal(promptDayMode({ now: day(d), env }), 'prompt', d);
});
