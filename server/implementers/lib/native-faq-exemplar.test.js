import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nativeFaqTemplate } from './native-faq-exemplar.js';
import { renderFaqHtml } from './marker-merge.js';

const chayce = `<body><nav><details><summary>Product?</summary><a href="/x">X</a></details></nav>
<section class="home-section grey"><h2 class="home-h2">Frequently asked questions</h2><div class="faq-list">
<details class="faq-item"><summary><span class="q">Who does removals?</span><i class="plus">+</i></summary><div class="a"><p class="body-copy">Chayce does <b>removals</b>.</p></div></details>
<details class="faq-item"><summary><span class="q">What does it cost?</span><i class="plus">+</i></summary><div class="a"><p class="body-copy">From 995.</p></div></details></div></section>
<!-- SEOAI:FAQ:START --><details><summary>Our own block?</summary><p>no</p></details><!-- SEOAI:FAQ:END --></body>`;

test('clones the page accordion: wrapper, classes and icon kept, text replaced; nav menu and our own block never the exemplar', () => {
  const t = nativeFaqTemplate(chayce);
  assert.ok(t);
  const html = renderFaqHtml([{ question: 'Q one?', answer: 'A one.' }, { question: 'Q two?', answer: 'A two.' }], t);
  assert.match(html, /<section class="home-section grey"><h2 class="home-h2">Frequently asked questions<\/h2><div class="faq-list">/);
  assert.equal((html.match(/<details class="faq-item">/g) || []).length, 2);
  assert.match(html, /<span class="q">Q one\?<\/span><i class="plus">\+<\/i>/);
  assert.match(html, /<div class="a"><p class="body-copy">A one\.<\/p><\/div>/);
  assert.doesNotMatch(html, /Chayce does|Who does removals|Product\?|Our own block/);
});

test('a non-FAQ heading in the section is not carried over', () => {
  const t = nativeFaqTemplate(chayce.replace('Frequently asked questions', 'Why choose our removal team'));
  assert.doesNotMatch(t.wrapper, /Why choose/);
});

test('JS-driven accordions, pages without one, and answers holding widgets are not cloned (null, caller falls back)', () => {
  assert.equal(nativeFaqTemplate('<section><button aria-expanded="false">Is it?</button><div>Yes</div></section>'), null);
  assert.equal(nativeFaqTemplate('<p>nothing</p>'), null);
  assert.equal(nativeFaqTemplate(''), null);
  assert.equal(nativeFaqTemplate('<section><details><summary>Q?</summary><form><input></form></details></section>'), null);
});

// Real Zennly markup (zennly.io/about-us): the question is a bare text node and the "+" icon is a sibling span. The new question must replace the question, never the icon.
test('summary with a bare text node plus an icon span: the question is replaced, the icon is kept', () => {
  const zennly = `<main><section class="mx-auto max-w-4xl px-5 py-10"><h2 class="text-2xl font-semibold">Questions</h2><div class="mt-6 flex flex-col gap-3">
<details class="group rounded-[var(--radius-lg)] border border-border bg-card p-5"><summary class="flex cursor-pointer list-none items-center justify-between gap-4 font-semibold">What is Zennly?<span aria-hidden="true" class="text-muted-foreground group-open:rotate-45">+</span></summary><p class="mt-3 text-sm">Zennly is a marketplace.</p></details></div></section></main>`;
  const html = renderFaqHtml([{ question: 'Q one?', answer: 'A one.' }], nativeFaqTemplate(zennly));
  assert.match(html, /font-semibold">Q one\?<span aria-hidden="true" class="text-muted-foreground group-open:rotate-45">\+<\/span><\/summary>/);
  assert.doesNotMatch(html, /What is Zennly|Zennly is a marketplace/);
});

import { buildMergeValues } from './marker-merge.js';
const items = [{ question: 'New question?', answer: 'New answer.' }];
const draft = { items };
test('strict mode: with no native component the FAQ stops and says why; a verified stored component is used, behaviour included', () => {
  const prev = process.env.DESIGN_NATIVE_STRICT;
  try {
    process.env.DESIGN_NATIVE_STRICT = 'on';
    const none = buildMergeValues('faq', draft, 'visible', {}, null, { pageHtml: '<p>no faq here</p>' });
    assert.equal(none.ok, false); assert.equal(none.reason, 'no-reliable-tokens', 'strict stops only for want of tokens to style the standard FAQ');
    const TOK = { desktop: { p: { fontSize: 17, family: 'georgia', color: 'rgb(1, 1, 1)', fontWeight: '400', lineHeightRatio: 1.6 }, h2: { fontSize: 30, family: 'georgia', color: 'rgb(0, 0, 0)', fontWeight: '700' } }, mobile: null };
    const std = buildMergeValues('faq', draft, 'visible', {}, null, { pageHtml: '<p>no faq here</p>', designTokens: TOK });
    assert.equal(std.ok, true, 'strict does not block a missing component when tokens exist'); assert.match(std.values.faq, /<details/); assert.match(std.values.faq, /georgia/); assert.match(std.notes[0], /standard FAQ/);
    const stored = { wrapper: '<section><div data-seoai-acc="{{ACC}}" onclick="{{ONCLICK}}">{{ROWS}}</div></section>', row: '<div data-seoai-acc-item id="a-{{N}}"><button aria-expanded="false">{{QUESTION}}</button><div style="height:0"><p>{{ANSWER}}</p></div></div>', behaviour: { d: [{ i: 2, a: [], r: [], x: 1 }], single: true } };
    const ok = buildMergeValues('faq', draft, 'visible', {}, null, { pageHtml: '<p>no faq here</p>', storedFaq: stored });
    assert.equal(ok.ok, true);
    assert.match(ok.values.faq, /id="a-1"/); assert.match(ok.values.faq, /New question\?/); assert.match(ok.values.faq, /onclick="var b=event\.target\.closest/); assert.doesNotMatch(ok.values.faq, /<script>/, 'behaviour is an inline handler, not a script: a script set through innerHTML (JSX) never runs');
    process.env.DESIGN_NATIVE_STRICT = '';
    assert.equal(buildMergeValues('faq', draft, 'visible', {}, null, { pageHtml: '<p>no faq here</p>' }).ok, true, 'off by default: today\'s behaviour is unchanged');
  } finally { if (prev === undefined) delete process.env.DESIGN_NATIVE_STRICT; else process.env.DESIGN_NATIVE_STRICT = prev; }
});
