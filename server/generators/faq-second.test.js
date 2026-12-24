import { test } from 'node:test';
import assert from 'node:assert/strict';
import { refuseSecondFaq } from './faq.js';

test('a page that already shows an FAQ gets no newly written questions', () => {
  assert.throws(() => refuseSecondFaq({ ok: true, analysis: { faqVisibleItems: [{ question: 'Q?', answer: '' }] } }, '/p'), { refusal: true, alreadyResolved: true, reason: 'page-has-own-faq' });
  assert.doesNotThrow(() => refuseSecondFaq({ ok: true, analysis: { faqVisibleItems: [] } }, '/p'));
  assert.doesNotThrow(() => refuseSecondFaq({ ok: false }, '/p'));
});
