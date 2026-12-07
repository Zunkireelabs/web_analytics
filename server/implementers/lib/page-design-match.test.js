import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { pageConventions, groundBlockInPage, markerInsideContainer } from './page-design-match.js';
import { buildMergeValues } from './marker-merge.js';

// REAL markup: an excerpt of https://zunkireelabs.com/products/orca/ (2026-12-02) with the expanded-content block the platform shipped. The page is dark; the block came out in
// navy heading text, a narrow indented hero-subtitle paragraph, and a second container nested inside the page's own.
// The fixture is a local-only capture of a live page (kept out of git); without it the tests that need it skip.
const FIXTURE = new URL('./fixtures/zunkireelabs-orca-live-excerpt.html', import.meta.url);
const HAS_LIVE = existsSync(FIXTURE);
const LIVE = HAS_LIVE ? readFileSync(FIXTURE, 'utf8') : '';
const SHIPPED_BLOCK = '<div class="container-custom py-12 md:py-20 max-w-2xl px-4 sm:px-6 sm:py-16 lg:px-8 lg:py-20">\n  <section class="space-y-3">\n'
  + '    <h2 class="text-[28px] font-semibold leading-[1.2] tracking-tight sm:text-[32px]">Why Orca stays above your stack</h2>\n'
  + '    <div class="mt-4 max-w-[560px] px-4 text-left text-balance text-[18px] font-medium leading-relaxed sm:text-[20px]"><p class="mt-4 max-w-[560px] px-4 text-left text-balance text-[18px] font-medium leading-relaxed text-[#6B7280] sm:text-[20px]">Orca is the layer.</p></div>\n'
  + '  </section>\n</div>';

test('the live Orca page: the marker sits inside the page\'s own container, and the neighbours are dark-theme (white text)', { skip: !HAS_LIVE }, () => {
  assert.equal(markerInsideContainer(LIVE, 'EXPANDEDCONTENT'), true);
  const c = pageConventions(LIVE);
  assert.equal(c.h2.color, 'text-white');
  assert.match(c.p.color, /^text-white/);
});

test('REGRESSION zunkireelabs /products/orca/: the shipped block is repaired - white heading, page paragraph colour, no nested container, no hero-subtitle indent', { skip: !HAS_LIVE }, () => {
  const { html, changes } = groundBlockInPage(SHIPPED_BLOCK, LIVE, { markerName: 'EXPANDEDCONTENT' });
  assert.ok(changes.length > 0);
  assert.match(html, /<h2 class="[^"]*\btext-white\b/);
  assert.doesNotMatch(html, /<h2[^>]*#6B7280|navy/);
  assert.match(html, /<p class="[^"]*\btext-white(?:\/\d+)?\b/);
  assert.doesNotMatch(html, /<p class="[^"]*(px-4|max-w-\[560px\]|text-balance|#6B7280)/);
  assert.doesNotMatch(html, /container-custom|max-w-2xl|md:py-20/);
  assert.match(html, /Orca is the layer\./);
});

test('a block that already matches the page is left byte-for-byte alone', { skip: !HAS_LIVE }, () => {
  const ok = '<section class="space-y-3"><h2 class="text-[28px] font-medium text-white">T</h2><p class="text-[14px] leading-relaxed text-white/60">B</p></section>';
  assert.equal(groundBlockInPage(ok, LIVE, { markerName: 'EXPANDEDCONTENT' }).html, ok);
});

test('no evidence, no change: a markdown page, a bare-tag page or no page leaves the block exactly as built', () => {
  const block = '<h2>T</h2><p>Body</p>';
  assert.equal(groundBlockInPage(block, '# Title\n\nSome markdown\n').html, block);
  assert.equal(groundBlockInPage(block, '<h2>x</h2><p>y</p>').html, block);
  assert.equal(groundBlockInPage(block, null).html, block);
});

test('templated classes are not treated as page evidence', () => {
  assert.deepEqual(pageConventions('<h2 class="{{ cls }}">x</h2><p class="${a}">y</p>'), {});
});

test('buildMergeValues grounds expand-content against the live page and lists what it changed', { skip: !HAS_LIVE }, () => {
  const content = { focus: 'depth', sections: [{ heading: 'Why us', body: 'We ship.' }] };
  const tpl = { expandContent: { wrapper: '<div class="container-custom max-w-2xl">\n{{ROWS}}\n</div>', row: '  <h2 class="text-2xl font-bold text-navy-900">{{HEADING}}</h2>\n  {{BODY}}' } };
  const r = buildMergeValues('expand-content', content, 'visible', tpl, null, { page: '/products/orca/', pageHtml: LIVE });
  assert.ok(r.ok, r.error);
  assert.match(r.values.expandedContent, /<h2 class="[^"]*text-white/);
  assert.doesNotMatch(r.values.expandedContent, /navy-900|container-custom/);
  assert.ok(r.notes?.length);
});

test('internal-links: a site with a related-guides card never gets a plain list instead', { skip: !HAS_LIVE }, () => {
  const content = { suggestions: [{ targetUrl: '/a/', anchorText: 'A guide', meta: { title: 'A guide' } }] };
  const r = buildMergeValues('internal-links', content, 'visible', { relatedGuidesCard: { card: '<a>{{TITLE}}</a>' } }, null, { page: '/products/orca/', pageHtml: LIVE });
  assert.equal(r.ok, false);
  assert.match(r.error, /cards/);
});
