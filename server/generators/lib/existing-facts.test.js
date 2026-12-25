import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closestPages, readExistingPages, existingFactsPrompt } from './existing-facts.js';

const body = `COMPEX is an undergraduate scheme and it does not cover medicine. ${'It has its own rules and dates each year. '.repeat(20)}`;
const analyze = async (page) => {
  if (page.endsWith('/down')) throw new Error('timeout');
  return { ok: true, analysis: { bodyText: page.endsWith('/thin') ? 'Menu' : body, wordCount: page.endsWith('/thin') ? 1 : 200 } };
};

test('gives the writer what the live pages say, skipping pages that cannot be read', async () => {
  const read = await readExistingPages(['https://a.com/compex', 'https://a.com/down', 'https://a.com/thin'], { analyze });
  assert.deepEqual(read.map((r) => r.page), ['https://a.com/compex']);
  const prompt = existingFactsPrompt(read);
  assert.match(prompt, /Never contradict them/);
  assert.match(prompt, /does not cover medicine/);
  assert.equal(existingFactsPrompt([]), '');
});

test('the closest pages share the rare words, and a page about another country is left out', () => {
  const rows = ['canada-scholarships-for-nepali-students', 'fulbright-scholarship-for-nepal-complete-application-guide', 'student-visa-tips', 'students-in-nepal',
    'student-loans', 'compex-scholarship-guide-to-study-in-india', 'contact'].map((s) => ({ page: `https://a.com/${s}` }));
  assert.ok(closestPages(rows, 'Fulbright for Nepali Students', { limit: 2 }).includes('https://a.com/fulbright-scholarship-for-nepal-complete-application-guide'));
  const india = closestPages(rows, 'India Scholarships for Nepali Students');
  assert.equal(india[0], 'https://a.com/compex-scholarship-guide-to-study-in-india');
  assert.ok(!india.includes('https://a.com/canada-scholarships-for-nepali-students'));
  assert.deepEqual(closestPages([], 'x'), []);
});
