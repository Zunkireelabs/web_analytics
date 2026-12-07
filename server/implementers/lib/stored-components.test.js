import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectGroups, detectSections, detectTable, sanitizeHtml } from '../../lib/design-protection/component-detect.js';
import { buildMergeValues, plainParagraphs } from './marker-merge.js';

const P = (t) => `<p class="body">${t}</p>`;
const PAGE = `<html><body><main>
<section class="rel"><h2 class="h">Related guides</h2><div class="grid">
<a class="card" href="/a"><span class="t">Alpha guide to moving</span></a><a class="card" href="/b"><span class="t">Beta guide to downsizing</span></a><a class="card" href="/c"><span class="t">Gamma guide to storage</span></a></div></section>
<section class="cards"><h2 class="h">What we do</h2><div class="grid">
<a class="svc" href="/x"><h3 class="st">Removals</h3><p class="sp">We move whole homes with a careful, experienced crew.</p></a>
<a class="svc" href="/y"><h3 class="st">Storage</h3><p class="sp">Secure storage while you wait for completion on a sale.</p></a>
<a class="svc" href="/z"><h3 class="st">Clearance</h3><p class="sp">Respectful clearance of a home after a bereavement or move.</p></a></div></section>
<section class="prose"><h2 class="ph">Why a coordinator matters</h2>${P('A coordinator keeps the whole move on one timeline so nothing is left to chance on the day, and every question has one person to answer it.')}${P('They also handle the awkward parts, the paperwork, the keys and the neighbours, so you can concentrate on settling in and getting to know your new street and your new neighbours.')}</section>
<section><table class="tb"><thead><tr><th class="h1">Plan</th><th class="h1">Price</th></tr></thead><tbody><tr class="r"><td class="c0">Basic</td><td class="c">From 90</td></tr><tr class="r"><td class="c0">Plus</td><td class="c">From 140</td></tr></tbody></table></section>
</main></body></html>`;

const build = () => {
  const g = detectGroups(PAGE); const s = detectSections(PAGE); const t = detectTable(PAGE);
  const clean = (c) => c && { ...c, wrapper: sanitizeHtml(c.wrapper), row: sanitizeHtml(c.row), cells: c.cells };
  return { cards: clean(g.found.cards), 'related-links': clean(g.found['related-links']), 'content-section': clean(s.found['content-section']), table: clean(t) };
};
const sug = [{ targetUrl: '/guide-one', anchorText: 'Guide one', meta: { title: 'Guide one', description: 'About one' } }, { targetUrl: '/guide-two', anchorText: 'Guide two', meta: { title: 'Guide two', description: 'About two' } }];
const withStrict = (fn) => { const prev = process.env.DESIGN_NATIVE_STRICT; process.env.DESIGN_NATIVE_STRICT = 'on'; try { return fn(); } finally { if (prev === undefined) delete process.env.DESIGN_NATIVE_STRICT; else process.env.DESIGN_NATIVE_STRICT = prev; } };

test('the detector finds each kind in the fixture (the test below depends on it)', () => {
  const c = build();
  for (const k of ['cards', 'related-links', 'content-section', 'table']) assert.equal(c[k]?.status, 'candidate', k);
});

test('internal-links render through the verified cards (description present), the site\'s own classes, no probe markers', () => {
  const c = build();
  const r = buildMergeValues('internal-links', { suggestions: sug }, 'visible', {}, null, { storedComponents: { cards: c.cards } });
  assert.equal(r.ok, true);
  assert.match(r.values.links, /class="svc"/); assert.match(r.values.links, /href="\/guide-one"/); assert.match(r.values.links, /Guide one/); assert.match(r.values.links, /About one/);
  assert.doesNotMatch(r.values.links, /data-vrole|Removals|{{/);
});

test('internal-links without descriptions use the related-links component instead; with neither, no block is built (strict or not)', () => {
  const c = build();
  const bare = sug.map((x) => ({ ...x, meta: { title: x.meta.title } }));
  const r = buildMergeValues('internal-links', { suggestions: bare }, 'visible', {}, null, { storedComponents: { cards: c.cards, 'related-links': c['related-links'] } });
  assert.equal(r.ok, true); assert.match(r.values.links, /class="card"/);
  const none = withStrict(() => buildMergeValues('internal-links', { suggestions: sug }, 'visible', {}, null, {}));
  assert.equal(none.ok, false); assert.equal(none.reason, 'no-reliable-tokens');
  const outside = buildMergeValues('internal-links', { suggestions: sug }, 'visible', {}, null, {});
  assert.equal(outside.ok, false, 'default mode never ships a bare list either'); assert.equal(outside.reason, 'no-reliable-tokens');
  assert.equal(buildMergeValues('internal-links', { suggestions: sug }, 'visible', { internalLinks: { wrapper: '<ul>{{ROWS}}</ul>', row: '<li><a href="{{URL}}">{{ANCHOR_TEXT}}</a></li>' } }, null, {}).ok, true, 'a list template captured from the site still renders');
});

test('expand-content through the verified prose section; its table through the verified table', () => {
  const c = build();
  const sections = [{ heading: 'Costs explained', body: 'First paragraph about **costs** and what drives them.\n\nSecond paragraph about timing.', table: [{ plan: 'Basic', price: 'From 90' }, { plan: 'Plus', price: 'From 140' }] }];
  const r = buildMergeValues('expand-content', { sections }, 'visible', {}, null, { storedComponents: { 'content-section': c['content-section'], table: c.table } });
  assert.equal(r.ok, true);
  const h = r.values.expandedContent;
  assert.match(h, /class="ph"/); assert.match(h, /<strong>costs<\/strong>/); assert.match(h, /<table class="tb">/); assert.match(h, /From 140/);
  assert.doesNotMatch(h, /coordinator|Basic<\/td><td class="c">From 90<\/td><\/tr><tr class="r"><td class="c0">Basic/);
});

test('bodies a paragraph component cannot carry (lists, links) are refused, not flattened: strict stops, default falls back to today\'s render', () => {
  const c = build();
  assert.equal(plainParagraphs('- one\n- two'), null); assert.equal(plainParagraphs('See [this](https://x.test) page.'), null); assert.ok(plainParagraphs('Plain.\n\nAlso plain.'));
  const sections = [{ heading: 'H', body: '- a\n- b' }];
  const strict = withStrict(() => buildMergeValues('expand-content', { sections }, 'visible', {}, null, { storedComponents: { 'content-section': c['content-section'] } }));
  assert.equal(strict.ok, false); assert.equal(strict.reason, 'native-component-unfillable');
  assert.equal(buildMergeValues('expand-content', { sections }, 'visible', {}, null, { storedComponents: { 'content-section': c['content-section'] } }).ok, true);
});

test('a draft that needs an image the stored card has a slot for does not get a placeholder image', () => {
  const imgCard = { wrapper: '<div>{{ROWS}}</div>', row: '<a href="{{URL}}"><img src="{{IMAGE}}" alt="{{TITLE}}"><h3>{{TITLE}}</h3><p>{{TEXT}}</p></a>' };
  const r = withStrict(() => buildMergeValues('internal-links', { suggestions: sug }, 'visible', {}, null, { storedComponents: { cards: imgCard } }));
  assert.equal(r.ok, false); assert.match(r.error, /needs-image/);
});

import { detectGroups as dg } from '../../lib/design-protection/component-detect.js';
test('a container left holding only decoration after the strip is removed (no empty shells), while a decoration that was empty from the start is kept as aria-hidden', () => {
  const html = `<html><body><section class="s"><div class="eyebrow"><span class="dot"></span>Eyebrow words</div><h2>Head</h2><div class="g"><a class="c" href="/1"><h3>One</h3><p>First card text that is long enough to count.</p></a><a class="c" href="/2"><h3>Two</h3><p>Second card text that is long enough to count.</p></a></div><div class="blob"></div></section></body></html>`;
  const c = dg(html).found.cards;
  assert.ok(c, 'candidate'); assert.doesNotMatch(c.wrapper, /Eyebrow|class="eyebrow"/);
  assert.match(c.wrapper, /class="blob" aria-hidden="true"/);
});

test('sanitizeHtml drops scroll-reveal hooks that would start a copy at opacity 0', () => {
  const out = sanitizeHtml('<div class="a" data-reveal x-data="{i:null}"><div class="b" data-reveal-stagger><div class="c">Q</div></div></div>');
  assert.ok(!/data-reveal|x-data/.test(out));
  assert.match(out, /class="b"/);
});
