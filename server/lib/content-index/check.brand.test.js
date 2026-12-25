import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkTopicAgainstIndex } from './check.js';
import { tokensForEntry } from './normalize.js';

const post = (title, slug) => { const url = `https://admizzeducation.com/${slug}`; return { kind: 'blog', state: 'published', title, url, tokens: tokensForEntry({ title, url }) }; };
const entries = [
  post('Study in South Korea from Nepal: Your Complete Guide to GKS Scholarship & Tech Opportunities', 'study-in-south-korea-from-nepal-your-complete-guide-to-gks-scholarship-tech-opportunities'),
  post('Scholarships for Nepali Students to Study in India', 'scholarships-for-nepali-students-to-study-in-india'),
];
const ok = (topic) => checkTopicAgainstIndex({ topic, entries }).ok;

test('the site\'s own name does not hide a duplicate (Admizz PR 166)', () => {
  assert.equal(ok('Study in South Korea from Nepal: Admizz Guide'), false);
  assert.equal(ok('India Scholarships for Nepali Students: Admizz Guide'), false);
});
test('the same subject for another country is a different post', () => {
  assert.equal(ok('Canada Scholarships for Nepali Students: Admizz Guide'), true);
  assert.equal(ok('Easiest UK Universities to Get Into: Admizz Guide'), true);
});
