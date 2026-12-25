import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBlogCycleIssues } from './article-gate.js';
import { tokensForEntry } from '../content-index/normalize.js';

const url = 'https://admizzeducation.com/scholarships-for-nepali-students-to-study-in-india';
const title = 'Scholarships for Nepali Students to Study in India';
const live = [{ kind: 'blog', state: 'published', title, url, tokens: tokensForEntry({ title, url }) }];
const overlap = async (content, mode = 'log') => (await findBlogCycleIssues('blog-outline', { sections: [], ...content }, 1, { mode, getEntries: async () => live }))
  .find((i) => i.patternId === 'blog-duplicates-existing-content');

test('a title that repeats a live post blocks by default, with a correction to rewrite from', async () => {
  const i = await overlap({ title: 'India Scholarships for Nepali Students: Admizz Guide' });
  assert.equal(i.blocking, true);
  assert.match(i.correction, /different angle/);
  assert.equal(await overlap({ title: 'How Compex Marks Are Calculated' }), undefined);
});
test('a repeated topic with a new title, and a client\'s own request, are only reported', async () => {
  for (const mode of ['log', 'enforce']) {
    assert.equal((await overlap({ title: 'How Compex Marks Are Calculated', topic: title }, mode)).blocking, false);
    assert.equal((await overlap({ title, clientRequested: true }, mode)).blocking, false);
  }
});
test('every other issue still only reports by default', async () => {
  const all = await findBlogCycleIssues('blog-outline', { title: '', sections: [] }, 1, { mode: 'log', getEntries: async () => live });
  assert.ok(all.length && all.every((i) => !i.blocking));
});
