import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { positioningCorrection } from './positioning-guard.js';
import { buildCorrectionFeedback } from './design-repair-feedback.js';
import { repairableIssues } from './gate-repair.js';

// SRANK-49: Chayce's landing pages were refused 48 times in 30 days because a positioning issue carried no fix, so every retry was a blind re-roll and repair never ran.
const CAPS = [{ name: 'Home Sorting' }, { name: 'Packing & Removals' }, { name: 'Home Sorting' }, { name: null }];
const issue = (correction) => ({ path: 'positioning', patternId: 'positioning-mismatch', snippet: 'Offers storage units', detail: 'Offers storage units', correction });

describe('a positioning issue says how to fix it', () => {
  test('the fix names only the verified offerings, once each, and the CTA', () => {
    const c = positioningCorrection(CAPS);
    assert.match(c, /Home Sorting; Packing & Removals\)/);
    assert.equal(c.match(/Home Sorting/g).length, 1);
    assert.match(c, /CTA/);
  });
  test('the retry gets a correction instead of re-rolling blind', () => {
    const fb = buildCorrectionFeedback([issue(positioningCorrection(CAPS))]);
    assert.ok(fb, 'feedback is built');
    assert.match(fb, /Offers storage units -> Describe only these verified offerings/);
    assert.equal(buildCorrectionFeedback([issue(undefined)]), null, 'without a correction it is dropped, which was the bug');
  });
  test('after the retries it is sent to repair (blocking issues only)', () => {
    assert.equal(repairableIssues([issue('x')]).length, 1);
    assert.equal(repairableIssues([{ ...issue('x'), blocking: false }]).length, 0);
  });
});
