import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildConvertedLandingPage, rebaseRelative, landingContentProblem, LANDING_CTA_CSS } from './converted-landing-page.js';
import { resolveConvertedLandingPage } from './converted-landing-resolve.js';

const ORIGIN = 'https://client.example';
const fm = (permalink, headInclude, base) => `---
{
  "layout": "layouts/base.njk",
  "permalink": "${permalink}",
  "headInclude": "${headInclude}",
  "title": "Old Reference Page | ACME", # SEOAI:TITLE
  "bodyAttributes": "",
  "documentStart": "<!DOCTYPE html>\\n<html lang=\\"en\\">\\n",
  "headBodyGap": "\\n",
  "documentEnd": "\\n</html>\\n",
  "description": "A reference description that must never leak into another page.", # SEOAI:METADESCRIPTION
  "componentBase": "${base}"
}
---
`;
const page = (permalink, headInclude, base, main) => `${fm(permalink, headInclude, base)}<div id="navbar-placeholder" data-path="${base}nav.html">{% include "components/nav.njk" %}</div>
<main class="x">${main}</main>
<div id="footer-placeholder" data-path="${base}footer.html">{% include "components/footer.njk" %}</div>
<script src="${base}shared-components.js"></script>
`;
const REFS = {
  offer: { path: 'src/services/index.njk', url: '/services/', base: '../', sheet: 'style.css', main: '<section class="services-hero"><h1 class="hero-title"><span>Reference Services</span></h1></section><section class="where-sec"><a href="../locations/">Places</a></section>' },
  guide: { path: 'src/locations/city/index.njk', url: '/locations/city/', base: '../../', sheet: '../style.css', main: '<section class="hub-hero"><h1>Reference city page</h1></section>' },
  checklist: { path: 'src/compare/index.njk', url: '/compare/', base: '../', sheet: 'style.css', main: '<section class="cmp-hero"><h1>Reference compare page</h1></section><section class="cmp-facts"><div class="fact"><strong>4</strong><a href="../about/">about</a></div></section>' },
};
const headFor = (r) => `<title>Old</title><link rel="canonical" href="${ORIGIN}${r.url}"><meta name="description" content="old description"><meta property="og:title" content="Old Reference Page | ACME"><meta property="og:url" content="${ORIGIN}${r.url}"><meta name="twitter:title" content="Old Reference Page | ACME"><link rel="stylesheet" href="${r.sheet}"><script defer src="${r.base}analytics.js"></script><script type="application/ld+json">{"@type":"WebPage","name":"Reference"}</script>`;
const ref = (layout) => { const r = REFS[layout]; return { page: page(`${r.url}index.html`, `heads/${layout}-ref.njk`, r.base, r.main), head: headFor(r) }; };

const section = (i) => ({ heading: `Heading ${i}`, body: `Body text ${i}.`, bullets: ['one', 'two', 'three'] });
const CONTENT = {
  headline: 'Dark social attribution', subheadline: 'A short intro.', metaTitle: 'Dark social attribution for B2B', metaDescription: 'A description of the topic.',
  faqItems: [{ question: 'What is it?', answer: 'An answer with <b>markup</b> & more.' }],
  tiles: [{ label: 'Best for', text: 'Teams' }, { label: 'Hides in', text: 'Chat' }], relatedServices: ['Full-service marketing'], related: [{ title: 'A related post', href: 'blog/related/' }],
};
const content = (layout, n = layout === 'checklist' ? 6 : 3) => ({ ...CONTENT, layout, sections: Array.from({ length: n }, (_, i) => section(i + 1)) });
const build = (layout, over = {}) => buildConvertedLandingPage({ reference: ref(layout), content: { ...content(layout), ...over }, target: { slug: 'dark-social-attribution', urlPattern: '/solutions/{slug}/' }, origin: ORIGIN, today: '2026-12-09' });

describe('buildConvertedLandingPage', () => {
  for (const layout of ['offer', 'guide', 'checklist']) {
    test(`${layout}: builds a page at the new address with the new text and none of the reference's`, () => {
      const r = build(layout); assert.equal(r.ok, true, r.error);
      assert.match(r.page, /"permalink": "\/solutions\/dark-social-attribution\/index\.html"/);
      assert.match(r.page, /"componentBase": "\.\.\/\.\.\/"/);
      assert.match(r.page, /Dark social/); assert.match(r.page, /Body text 1\./);
      assert.doesNotMatch(r.page + r.head, /Reference (Services|city page|compare page)|Old Reference Page|must never leak/);
      assert.doesNotMatch(r.head, /client\.example\/(services|locations|compare)\//);
      assert.match(r.head, /<link rel="canonical" href="https:\/\/client\.example\/solutions\/dark-social-attribution\/">/);
    });
    test(`${layout}: relative addresses are re-based to the new folder`, () => {
      const r = build(layout); const sheet = { offer: '../../services/style.css', guide: '../../locations/style.css', checklist: '../../compare/style.css' }[layout];
      assert.ok(r.head.includes(`href="${sheet}"`), r.head);
      assert.ok(r.head.includes('src="../../analytics.js"'));
      assert.ok(r.page.includes('data-path="../../nav.html"') && r.page.includes('src="../../shared-components.js"'));
    });
    test(`${layout}: ends in the one shared call-to-action, whose rules go in the head file`, () => {
      const r = build(layout); assert.equal((r.page.match(/class="landing-cta"/g) || []).length, 1);
      assert.match(r.page, /Ready to <span>MOBILISE\?<\/span>/); assert.match(r.page, /href="\.\.\/\.\.\/contact\/" class="btn-main"/);
      assert.ok(r.head.includes(LANDING_CTA_CSS));
    });
    test(`${layout}: draft text is escaped, FAQ and schema are written`, () => {
      const r = build(layout); assert.ok(r.page.includes('An answer with &lt;b&gt;markup&lt;/b&gt; &amp; more.'));
      assert.match(r.head, /"@type":"FAQPage"/); assert.match(r.head, /"@type":"BreadcrumbList"/);
    });
  }
  test('offer: cards follow the site\'s own colour cycle and kept blocks are re-based', () => {
    const r = build('offer'); assert.match(r.page, /s-card white-card[\s\S]*s-card gray-card[\s\S]*s-card teal-card[\s\S]*<h2 class="white-text">/);
    assert.match(r.page, /href="\.\.\/\.\.\/locations\/"/);
  });
  test('checklist: the reference\'s stat band is kept, re-based', () => {
    const r = build('checklist'); assert.match(r.page, /<section class="cmp-facts">/); assert.match(r.page, /href="\.\.\/\.\.\/about\/"/);
  });
  test('guide: outlined last word, tiles, related reading link under the new base', () => {
    const r = build('guide'); assert.match(r.page, /<h1>Dark social <span>attribution<\/span><\/h1>/); assert.match(r.page, /class="city-tile"/);
    assert.match(r.page, /href="\.\.\/\.\.\/blog\/related\/"/);
  });
  test('refuses content that does not fit its layout, and nothing is built', () => {
    assert.equal(build('offer', { sections: [section(1)] }).reason, 'no-content');
    assert.equal(build('checklist', { sections: [section(1), section(2), section(3)] }).reason, 'no-content');
    assert.equal(build('offer', { headline: '' }).reason, 'no-content');
    assert.equal(build('offer', { layout: 'nope' }).reason, 'no-content');
    assert.match(landingContentProblem({ ...content('offer'), metaTitle: '' }), /metaTitle/);
  });
  test('refuses a reference with no <main>, no front matter, or a head that does not describe it', () => {
    const t = { slug: 's', urlPattern: '/solutions/{slug}/' };
    const r = ref('guide');
    assert.equal(buildConvertedLandingPage({ reference: { ...r, page: r.page.replace(/<main[\s\S]*<\/main>/, '') }, content: content('guide'), target: t, origin: ORIGIN }).reason, 'reference-shape');
    assert.equal(buildConvertedLandingPage({ reference: { ...r, page: 'no front matter' }, content: content('guide'), target: t, origin: ORIGIN }).reason, 'reference-shape');
    assert.equal(buildConvertedLandingPage({ reference: { ...r, head: '<title>x</title>' }, content: content('guide'), target: t, origin: ORIGIN }).reason, 'reference-shape');
  });
  test('refuses when text of the reference is still in the result', () => {
    const r = ref('guide'); const r2 = buildConvertedLandingPage({ reference: r, content: { ...content('guide'), headline: 'Reference city page' }, target: { slug: 's', urlPattern: '/solutions/{slug}/' }, origin: ORIGIN });
    assert.equal(r2.reason, 'leftover');
  });
});

describe('rebaseRelative', () => {
  test('re-bases relative addresses only; absolute, anchor, template and root-relative stay', () => {
    const h = '<a href="style.css"></a><a href="../x/y.js"></a><a href="https://a.b/c"></a><a href="#top"></a><a href="/abs"></a><a href="{{ u }}"></a><a href="mailto:a@b.c"></a>';
    assert.equal(rebaseRelative(h, '/services/', '/solutions/s/'), '<a href="../../services/style.css"></a><a href="../../x/y.js"></a><a href="https://a.b/c"></a><a href="#top"></a><a href="/abs"></a><a href="{{ u }}"></a><a href="mailto:a@b.c"></a>');
  });
  test('same depth keeps a sibling address working', () => { assert.equal(rebaseRelative('<a href="../style.css"></a>', '/locations/bangalore/', '/solutions/x/'), '<a href="../../locations/style.css"></a>'); });
});

describe('resolveConvertedLandingPage', () => {
  const site = { website_domain: 'client.example' };
  const cfg = { mode: 'clone-sibling', dir: 'src/solutions', urlPattern: '/solutions/{slug}/', headDir: 'src/_includes', layouts: { guide: { referencePage: 'src/locations/city/index.njk' } } };
  const files = () => ({ 'src/locations/city/index.njk': ref('guide').page, 'src/_includes/heads/guide-ref.njk': ref('guide').head });
  const run = (c, f = files(), cf = cfg) => resolveConvertedLandingPage(site, c, cf, { filePath: 'src/solutions/dark-social-attribution/index.njk', readFile: async (_s, p) => (p in f ? { content: f[p] } : null) });
  test('returns the page and its head file as an html-page', async () => {
    const r = await run(content('guide')); assert.equal(r.ok, true, r.error); assert.equal(r.contentFormat, 'html-page');
    assert.equal(r.extraFiles[0].path, 'src/_includes/heads/solution-dark-social-attribution-index.njk');
  });
  test('blocks on an existing slug, a layout with no reference, and a draft that is not ready', async () => {
    assert.equal((await run(content('guide'), { ...files(), 'src/solutions/dark-social-attribution/index.njk': 'x' })).reason, 'slug-conflict');
    assert.equal((await run(content('offer'))).reason, 'no-file-mapping');
    assert.equal((await run({ ...content('guide'), sections: [] })).reason, 'draft-not-ready');
  });
});

describe('guide: two looks', () => {
  const q = 'The question that stays in the room.';
  const sums = ['Aa', 'Ab'].map((h) => build('guide', { headline: h, pullQuote: q }).page);
  test('with a pull-quote, one headline shows the quote and a neighbour shows the tiles', () => {
    assert.equal(sums.filter((p) => p.includes('class="landing-quote"')).length, 1);
    assert.equal(sums.filter((p) => p.includes('class="city-tile"')).length, 1);
  });
  test('without a pull-quote the tiles always show', () => { assert.match(build('guide', { headline: 'Ab' }).page, /class="city-tile"/); });
  test('the quote css rides in the head', () => { assert.match(build('guide', { pullQuote: q }).head, /\.landing-quote\{/); });
});
