import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConvertedLanding } from './landing-page.js';
import { landingContentProblem } from '../implementers/lib/converted-landing-page.js';

test('normalizeConvertedLanding keeps only what the model gave, trimmed, and never fills in a missing layout', () => {
  const n = normalizeConvertedLanding({ layout: 'nope', headline: '  A   title ', sections: [{ heading: 'H', body: 'B', bullets: ['x', ' ', 'y'] }, { heading: 'no body' }], faqItems: [{ question: 'Q', answer: 'A' }, { question: 'only q' }] });
  assert.equal(n.layout, ''); assert.equal(n.headline, 'A title');
  assert.deepEqual(n.sections, [{ heading: 'H', body: 'B', bullets: ['x', 'y'] }]);
  assert.deepEqual(n.faqItems, [{ question: 'Q', answer: 'A' }]);
  assert.match(landingContentProblem(n), /layout/);   // the builder refuses it: the draft is not shipped half-made
});
test('a complete guide reply passes the builder\'s own check', () => {
  const n = normalizeConvertedLanding({ layout: 'guide', headline: 'Dark social', subheadline: 'Intro', metaTitle: 'T', metaDescription: 'D', sections: [1, 2, 3].map((i) => ({ heading: `H${i}`, body: `B${i}` })), tiles: [{ label: 'a', text: 'b' }] });
  assert.equal(landingContentProblem(n), null);
});
