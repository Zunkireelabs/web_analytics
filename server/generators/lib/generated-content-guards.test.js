// C5, C11, C12: claim grounding for the non-section generators, translation checks, and the report-only readability check.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { findGeneratedClaims } from './claim-grounding-guard.js';
import { findTranslationIssues } from './translation-guard.js';
import { findReadabilityIssues } from './readability-guard.js';

const page = 'Our counselling costs $1,200. 92 percent of our students get an offer. We have helped 500 students in 12 years.';
const item = (answer) => ({ items: [{ question: 'What do you offer?', answer }], groundingContext: page });

describe('claim grounding for FAQ, Q&A, expanded content, meta and translation', () => {
  for (const id of ['faq', 'qa-content']) {
    test(`${id}: an invented price, percentage or superlative is refused`, () => {
      for (const bad of ['It costs $499.', '87% of applicants succeed.', 'We are an award-winning agency.']) assert.ok(findGeneratedClaims(id, item(bad)).length, bad);
    });
    test(`${id}: numbers that are on the page pass, however they are written`, () => {
      for (const good of ['It costs $1,200.', 'It costs $ 1200.', '92% of our students get an offer.', '92 per cent get an offer.', 'We have 12 years of experience.']) assert.deepEqual(findGeneratedClaims(id, item(good)), [], good);
    });
  }
  test('expand-content checks sections and table cells', () => {
    assert.ok(findGeneratedClaims('expand-content', { groundingContext: page, sections: [{ heading: 'Fees', body: 'Compare.', table: [{ plan: 'Basic', price: '$99' }] }] }).length);
  });
  test('meta-title checks every title option and the description', () => {
    assert.ok(findGeneratedClaims('meta-title', { groundingContext: page, titles: ['Counselling', '#1 counselling in town'], metaDescription: '' }).length);
    assert.deepEqual(findGeneratedClaims('meta-title', { groundingContext: page, titles: ['Counselling from $1,200'], metaDescription: '92% get an offer' }), []);
  });
  test('translation is checked against the source-language text', () => {
    const base = { sourceContent: page, translatedTitle: '', translatedMetaDescription: '' };
    assert.deepEqual(findGeneratedClaims('translation', { ...base, translatedContent: 'Unsere Beratung kostet $1.200. 92 % erhalten ein Angebot.' }), []);
    assert.ok(findGeneratedClaims('translation', { ...base, translatedContent: 'Unsere Beratung kostet $900.' }).length);
  });
  test('content with no recorded grounding, and other generators, are not checked', () => {
    assert.deepEqual(findGeneratedClaims('faq', { items: [{ question: 'Price?', answer: '$5' }] }), []);
    assert.deepEqual(findGeneratedClaims('schema', item('$5')), []);
  });
});

describe('translation quality', () => {
  const src = 'Apply before 15 March 2027. The fee is 1,200 rupees and the form is at https://example.org/apply for every student. ' + 'This sentence adds ordinary length to the source text. '.repeat(6);
  const good = 'Bewerben Sie sich vor dem 15. März 2027. Die Gebühr beträgt 1.200 Rupien und das Formular ist unter https://example.org/apply für alle. ' + 'Dieser Satz gibt dem Text ganz normale zusätzliche Länge. '.repeat(6);
  const ids = (translatedContent, over = {}) => findTranslationIssues({ sourceContent: src, targetLanguage: 'German', translatedContent, ...over }).map((i) => i.patternId);
  test('a faithful translation passes, with localised thousands separators', () => assert.deepEqual(ids(good), []));
  test('Devanagari digits count as the same numbers', () => {
    assert.deepEqual(findTranslationIssues({ sourceContent: 'Open since 2018.', targetLanguage: 'Nepali', translatedContent: '२०१८ देखि खुला।' }), []);
  });
  test('empty, untranslated, lost link, lost number and a large length mismatch each block with a correction', () => {
    assert.deepEqual(ids(''), ['translation-empty']);
    assert.deepEqual(ids(src), ['translation-untranslated']);
    assert.deepEqual(ids(good.replace('https://example.org/apply', 'der Website')), ['translation-lost-links']);
    assert.deepEqual(ids(good.replace('2027', 'nächstes Jahr')), ['translation-lost-numbers']);
    assert.ok(ids('15 2027 1200 https://example.org/apply').includes('translation-length-mismatch'));
    for (const i of findTranslationIssues({ sourceContent: src, targetLanguage: 'German', translatedContent: '' })) assert.ok(i.blocking && i.correction);
  });
  test('a whole post is compared with its source file body, not its front matter', () => {
    const groundingContext = '---\ntitle: "A"\ndate: "2026-11-20"\n---\n\nRead [our guide](/guide/) from 2019.';
    assert.deepEqual(ids('Lesen Sie [unseren Leitfaden](/guide/) von 2019.', { wholePost: true, groundingContext }), []);
    assert.deepEqual(ids('Lesen Sie unseren Leitfaden von 2019.', { wholePost: true, groundingContext }), ['translation-lost-links']);
  });
});

describe('readability is reported and never blocks', () => {
  const long = `${Array.from({ length: 220 }, (_, i) => `word${i}`).join(' ')}.`;
  test('long sentences and a wall of text are reported as non-blocking', () => {
    const issues = findReadabilityIssues('blog-outline', { sections: [{ heading: 'A', body: long }] });
    assert.deepEqual(issues.map((i) => i.patternId), ['readability-long-sentences', 'readability-long-paragraph']);
    assert.ok(issues.every((i) => i.blocking === false));
  });
  test('ordinary prose, short text and other generators are silent', () => {
    assert.deepEqual(findReadabilityIssues('blog-outline', { sections: [{ body: Array(5).fill('This is a short clear sentence about applying early. '.repeat(5)).join('\n\n') }] }), []);
    assert.deepEqual(findReadabilityIssues('blog-outline', { sections: [{ body: 'short' }] }), []);
    assert.deepEqual(findReadabilityIssues('faq', { sections: [{ body: long }] }), []);
  });
});
