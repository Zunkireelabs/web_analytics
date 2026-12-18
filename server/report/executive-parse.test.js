import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSections, MIN_REAL_SECTIONS } from './executive-doc.js';

const KEYS = ['whatImproved', 'whatDeclined', 'whyItHappened', 'highestOpportunities', 'highestRisks', 'recommendedActions', 'estimatedImpact'];
const full = (n = 7) => JSON.stringify(Object.fromEntries(KEYS.slice(0, n).map((k) => [k, `text for ${k}`])));

test('a complete response is parsed', () => {
  const s = parseSections(full());
  assert.equal(s.whatImproved, 'text for whatImproved');
});
test('a fenced response is parsed', () => {
  assert.equal(parseSections('```json\n' + full() + '\n```').estimatedImpact, 'text for estimatedImpact');
});
test('junk (not JSON) is rejected instead of becoming a report with six "Not available" sections', () => {
  assert.throws(() => parseSections('Sorry, I cannot help with that.'), /valid JSON/);
  assert.throws(() => parseSections(''), /valid JSON/);
});
test('JSON with too few real sections is rejected', () => {
  assert.throws(() => parseSections(full(MIN_REAL_SECTIONS - 1)), /only 3 of 7/);
  assert.doesNotThrow(() => parseSections(full(MIN_REAL_SECTIONS)));
});
