import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFaqCandidate, componentRecord, usableComponent } from './component-reference.js';

const details = '<section class="s"><h2>FAQ</h2><details class="i"><summary>Q one?<span>+</span></summary><p>A one</p></details></section>';
// Admizz /test-prep: a React-state accordion (button aria-expanded + inline-height panel). A static copy renders but never opens.
const reactAcc = '<section><h2>FAQ</h2><h3 class="contents"><button aria-expanded="false"><span>How do I know which test is right for me?</span></button></h3><div style="height:0"><p>x</p></div></section>';

test('a static <details> FAQ is a candidate; a JS-driven one is recorded as unsupported with the reason; a page with none says so', () => {
  assert.equal(buildFaqCandidate(details).status, 'candidate');
  assert.deepEqual(buildFaqCandidate(reactAcc), { status: 'unsupported', reason: 'js-driven-accordion' });
  assert.deepEqual(buildFaqCandidate('<p>nothing</p>'), { status: 'unsupported', reason: 'no-faq-accordion-on-page' });
  // nav dropdown buttons are not FAQs (the earlier audit counted them as such)
  assert.equal(buildFaqCandidate('<nav><button aria-expanded="false">Menu?</button></nav><p>x</p>').reason, 'no-faq-accordion-on-page');
});

test('a record is verified only when BOTH viewports verified; a missing viewport is a failure, never a pass', () => {
  const c = buildFaqCandidate(details); const ok = { ok: true };
  assert.equal(componentRecord(c, { desktop: ok, mobile: ok }).status, 'verified');
  const r = componentRecord(c, { desktop: ok });
  assert.equal(r.status, 'failed-verification'); assert.match(r.reason, /mobile/);
  assert.match(componentRecord(c, { desktop: ok, mobile: { ok: false, diffs: [{ part: 'summary', prop: 'size' }] } }).reason, /mobile: summary size/);
  assert.equal(componentRecord(buildFaqCandidate(reactAcc), {}).status, 'unsupported');
});

test('only a verified, fresh component with an unchanged design fingerprint is usable', () => {
  const now = new Date('2026-12-02T00:00:00Z'); const base = { ...componentRecord(buildFaqCandidate(details), { desktop: { ok: true }, mobile: { ok: true } }, { designFingerprint: 'fp1', now }) };
  assert.equal(usableComponent(base, { siteFingerprint: 'fp1', now }).usable, true);
  assert.equal(usableComponent(base, { siteFingerprint: 'fp2', now }).reason, 'design-changed');
  assert.equal(usableComponent(base, { now: new Date('2027-02-01T00:00:00Z') }).reason, 'stale');
  assert.equal(usableComponent({ ...base, status: 'failed-verification' }, { now }).usable, false);
  assert.equal(usableComponent(null).reason, 'missing');
});

import { pickComponentExamples } from '../../design-agent/protection/capture-baseline.js';
const ok = { desktop: { ok: true }, mobile: { ok: true } };
const cand = (cls, score) => ({ status: 'candidate', wrapper: `<div class="${cls}">{{ROWS}}</div>`, score });
test('pickComponentExamples: a structure that recurs across pages beats a one-off decoy with a higher score; unverified is never preferred over verified', () => {
  const real = [{ cand: cand('real', 2), url: '/b', verified: ok }, { cand: cand('real', 2), url: '/c', verified: ok }];
  const decoy = { cand: cand('decoy', 5), url: '/a', verified: ok };
  assert.match(pickComponentExamples({ cards: [decoy, ...real] }).cards.cand.wrapper, /class="real"/);
  const unverifiedRecurring = [{ cand: cand('flaky', 5), url: '/a', verified: { desktop: { ok: true }, mobile: { ok: false } } }, { cand: cand('flaky', 5), url: '/b', verified: { desktop: { ok: false }, mobile: { ok: false } } }];
  assert.match(pickComponentExamples({ cards: [...unverifiedRecurring, { cand: cand('solid', 1), url: '/c', verified: ok }] }).cards.cand.wrapper, /class="solid"/);
  const none = pickComponentExamples({ cards: unverifiedRecurring }).cards; assert.equal(none.cand.status, 'candidate', 'with nothing verified the best candidate is kept so its failure is recorded');
  assert.equal(pickComponentExamples({ cta: [{ cand: { status: 'unsupported', reason: 'x' }, url: '/a', verified: {} }] }).cta.cand.status, 'unsupported');
});

import { discoverComponents } from './component-reference.js';
const grid = (extra) => `<section><h2>Our guides</h2>${extra}<div><div><b>Alpha guide</b><p>First description long enough to count as text.</p></div><div><b>Beta guide</b><p>Second description long enough to count as text.</p></div><div><b>Gamma guide</b><p>Third description long enough to count as text.</p></div></div></section>`;
test('a cards section that also holds a working widget is not a cards component (SuperRank chat demo); a text-less "view all" link is dropped, not shipped empty', async () => {
  const plain = (await discoverComponents(grid(''))).cards;
  assert.equal(plain.status, 'candidate', `baseline must detect: ${JSON.stringify(plain)}`);
  const widget = (await discoverComponents(grid('<div class="chat"><button class="ask">Ask</button></div>'))).cards;
  assert.deepEqual([widget.status, widget.reason], ['unsupported', 'interactive-widget-in-section']);
  const withLink = (await discoverComponents(grid('<a href="/all">View all</a>'))).cards;
  assert.equal(withLink.status, 'candidate'); assert.doesNotMatch(withLink.wrapper, /<a /);
});

test('a related-links / cards section that still holds the original page\'s picture links outside the rows is not a component (Admizz blog grid around the tag pills)', async () => {
  const withCards = grid('<div class="cards"><a href="/blog/one"><img src="/one.webp" alt="One"></a><a href="/blog/two"><img src="/two.webp" alt="Two"></a></div>');
  const r = (await discoverComponents(withCards)).cards;
  assert.deepEqual([r.status, r.reason], ['unsupported', 'original-content-in-section']);
});

test('pickComponentExamples: the same candidates give the same pick in any order, ties included (discovery must not depend on which page was sampled first)', () => {
  const list = [{ cand: cand('a', 2), url: '/z', verified: ok }, { cand: cand('b', 2), url: '/m', verified: ok }, { cand: cand('c', 2), url: '/a', verified: ok }];
  const picks = new Set();
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0], [0, 2, 1], [2, 0, 1]]) picks.add(pickComponentExamples({ cards: order.map((i) => list[i]) }).cards.url);
  assert.deepEqual([...picks], ['/a']);
});
