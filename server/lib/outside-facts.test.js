import { test } from 'node:test';
import assert from 'node:assert/strict';
import { statesOutsideFacts, postText } from './outside-facts.js';

test('outside facts need a source', () => {
  for (const s of ['The fee is £558.', 'About 40% are refused.', 'Apply before November 30, 2026.', 'It takes six to twelve months.', 'You need IELTS 6.5.', 'Most students need the D-2 student visa.',
    'Nepal requires an NOC before you leave.', 'Over 43,000 students enrolled last year.', 'It is ranked in the top 100.']) assert.equal(statesOutsideFacts(s, 'Admizz'), true, s);
});
test("advice and the client's own claims do not", () => {
  for (const s of ['Write in your own voice and ask for feedback.', 'Admizz has helped more than 2,000 students.', 'See [scholarships in 2026](https://x.com/a-10-percent-5-days).', 'Keep it to one or two pages.', 'Admizz helps with visa paperwork.'])
    assert.equal(statesOutsideFacts(s, 'Admizz'), false, s);
});
test('postText reads the summary, the sections and the answers', () => {
  assert.equal(postText({ quickAnswer: 'q', sections: [{ heading: 'h', body: 'b' }], faqItems: [{ question: 'x', answer: 'a' }] }), 'q\nb\na');
});
