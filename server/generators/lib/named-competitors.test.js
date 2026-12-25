import { test } from 'node:test';
import assert from 'node:assert/strict';
import { namedCompetitors } from './competitor-prominence.js';

const DOMAINS = ['idp.com', 'aecc.com', 'kiec.edu.np', 'f1soft.com', 'study.eu', 'edwise.com', 'admizz.com'];
const names = (body, extra = {}) => namedCompetitors({ sections: [{ heading: 'H', body }], ...extra }, DOMAINS, ['admizz']);

test('finds the names that reached Admizz PR 166', () => {
  assert.deepEqual(names('A large agency like IDP or AECC can hand you a list.'), ['IDP', 'AECC']);
  assert.deepEqual(names('Compared with KIEC and F1Soft, Admizz helps.'), ['KIEC', 'F1Soft']);
});
test('ordinary words, lower case, links, the brand and grounding text are not names', () => {
  assert.deepEqual(names('Study in Europe with Admizz. An idp login. See [this](https://www.idp.com/IDP).', { groundingContext: 'IDP' }), []);
});
test('a company the post was asked to be about is not reported', () => {
  assert.deepEqual(names('IDP runs the IELTS test.', { topic: 'IDP IELTS test dates in Nepal' }), []);
});
