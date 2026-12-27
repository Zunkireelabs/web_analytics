import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildMergeValues } from './marker-merge.js';
import { extractRelatedGuidesCard, standardRelatedGuides } from './related-guides-card.js';
import { parseTargetMeta, enrichSuggestionsWithMeta } from './target-meta.js';
import { liveRelatedGuidesTemplate } from './related-guides-derive.js';
import { targetFits } from '../../generators/internal-links.js';

const grid = `<section class="py-14"><div><h2>Related Articles</h2><div class="grid">
${[1, 2, 3].map((n) => `<a class="group card" href="/p${n}"><img src="/i${n}.webp"><h3>Title ${n}</h3><p>Excerpt ${n}.</p></a>`).join('')}</div></div></section>`;
const own = extractRelatedGuidesCard(grid);
const suggestions = [
  { anchorText: 'visa costs', targetUrl: '/guides/visa-costs', rationale: 'r', meta: { title: 'Visa costs in 2027', description: 'What a UK visa really costs.', image: 'https://x.test/v.jpg' } },
  { anchorText: 'student housing', targetUrl: '/guides/housing', rationale: 'r' },
];
const build = (templates) => buildMergeValues('internal-links', { suggestions }, 'visible', templates, null, {});

describe('internal-links: cards in the site\'s own design when it has one', () => {
  test('a saved own card is used, filled with the target page\'s real data, and the site\'s classes are kept', () => {
    const r = build({ relatedGuidesCard: own });
    assert.equal(r.ok, true);
    assert.match(r.values.links, /class="group card"/);
    assert.match(r.values.links, /href="\/guides\/visa-costs"/); assert.match(r.values.links, /Visa costs in 2027/); assert.match(r.values.links, /What a UK visa really costs\./);
    assert.match(r.values.links, /src="https:\/\/x\.test\/v\.jpg"/);
    assert.doesNotMatch(r.values.links, /\{\{/);
  });
  test('a target with no lookup result still gets a card: its anchor text is the title, with no image or description', () => {
    const html = build({ relatedGuidesCard: own }).values.links;
    assert.match(html, /student housing/); assert.match(html, /href="\/guides\/housing"/);
  });
});

describe('a site with no card of its own: the standard card from its measured look, flagged for review', () => {
  const tokens = { bodyColor: 'rgb(30, 30, 40)', bodyBg: 'rgb(255, 255, 255)', radius: 16, h2Font: '"Plus Jakarta Sans"', h2Size: '32px', h2Weight: '700', h2Color: 'rgb(10, 10, 20)', container: 760, sectionPad: '80px' };
  test('built from the site\'s own measured values, with a review note', () => {
    const r = build({ relatedGuidesStandard: tokens });
    assert.equal(r.ok, true);
    assert.match(r.values.links, /data-seoai-standard-card/); assert.match(r.values.links, /border-radius:16px/); assert.match(r.values.links, /Plus Jakarta Sans/); assert.match(r.values.links, /max-width:760px/);
    assert.equal(r.notes.length, 1); assert.match(r.notes[0], /Check how it looks before approving/);
    assert.doesNotMatch(r.values.links, /<style/, 'no stylesheet is added to a client page');
  });
  test('a pill-button radius (40px) is kept in a range a card can carry, and a tiny one is not squared off to nothing', () => {
    assert.match(build({ relatedGuidesStandard: { ...tokens, radius: 40 } }).values.links, /border-radius:20px/);
    assert.match(build({ relatedGuidesStandard: { ...tokens, radius: 0 } }).values.links, /border-radius:4px/);
  });
  test('the site\'s own card wins over the standard when both exist', () => {
    const r = build({ relatedGuidesCard: own, relatedGuidesStandard: tokens });
    assert.match(r.values.links, /class="group card"/); assert.equal(r.notes?.length || 0, 0);
  });
  test('standardRelatedGuides escapes content, shortens long descriptions and drops a missing image', () => {
    const r = standardRelatedGuides([{ url: '/a', title: 'T <script>', description: 'x'.repeat(300) }], tokens);
    assert.match(r.html, /T &lt;script&gt;/); assert.doesNotMatch(r.html, /<img/); assert.match(r.html, /\.\.\.<\/p>/);
    assert.equal(standardRelatedGuides([], tokens).ok, false);
  });
});

describe('a site with no card of its own never gets a bare list (2026-12-07: stray unstyled text on zunkireelabs-web, Admizz before it)', () => {
  test('no relatedGuides settings, no captured list template and no measured tokens -> no block is built, no list', () => {
    const r = build({});
    assert.equal(r.ok, false); assert.equal(r.reason, 'no-reliable-tokens');
  });
  test('a list template CAPTURED from the site itself still renders that list', () => {
    const r = build({ internalLinks: { wrapper: '<nav class="site-links">\n{{ROWS}}\n</nav>', row: '<a class="site-link" href="{{URL}}">{{ANCHOR_TEXT}}</a>' } });
    assert.equal(r.ok, true); assert.match(r.values.links, /class="site-link"[^>]*href="\/guides\/visa-costs"|href="\/guides\/visa-costs"/);
    assert.doesNotMatch(r.values.links, /data-seoai-standard-card|group card/);
  });
});

describe('target page lookup', () => {
  const page = `<html><head><title>Visa costs 2027 | Admizz</title><meta property="og:title" content="Visa costs in 2027 | Admizz"><meta name="description" content="Plain description."><meta property="og:description" content="OG description."><meta property="og:image" content="/img/v.jpg"></head></html>`;
  test('reads title, description and image from the page\'s own tags, makes the image absolute and drops the site-name suffix', () => {
    const m = parseTargetMeta(page, 'https://admizzeducation.com/guides/visa-costs');
    assert.deepEqual(m, { title: 'Visa costs in 2027', description: 'OG description.', image: 'https://admizzeducation.com/img/v.jpg' });
  });
  test('a page with none of those tags gives nulls, never invented text', () => {
    assert.deepEqual(parseTargetMeta('<html><body>hi</body></html>', 'https://a.com/x'), { title: null, description: null, image: null });
  });
  test('one failed read is tried again before the card loses its picture', async () => {
    let calls = 0; const fetchHtml = async () => { if (++calls === 1) throw new Error('timeout'); return page; };
    const [s] = await enrichSuggestionsWithMeta({ website_domain: 'admizzeducation.com' }, [{ anchorText: 'a', targetUrl: '/ok' }], { fetchHtml, retryMs: 0 });
    assert.equal(calls, 2); assert.equal(s.meta.title, 'Visa costs in 2027');
  });
  test('enrich adds meta where the lookup works and leaves the suggestion alone where it does not (never throws)', async () => {
    const fetchHtml = async (url) => { if (url.endsWith('/bad')) throw new Error('blocked'); return page; };
    const out = await enrichSuggestionsWithMeta({ website_domain: 'admizzeducation.com' }, [{ anchorText: 'a', targetUrl: '/ok' }, { anchorText: 'b', targetUrl: '/bad' }, { anchorText: 'c' }], { fetchHtml, retryMs: 0 });
    assert.equal(out[0].meta.title, 'Visa costs in 2027'); assert.equal(out[1].meta, undefined); assert.equal(out[2].meta, undefined);
    assert.equal(out[0].targetUrl, '/ok', 'the link target itself is never rewritten');
  });
});

describe('publishing: internal links are cards or nothing', () => {
  const strictList = { internalLinks: { wrapper: '<ul>\n{{ROWS}}\n</ul>', row: '<li><a href="{{URL}}">{{ANCHOR_TEXT}}</a></li>' } };
  test('cardsOnly: a captured list template is never used', () => {
    const r = buildMergeValues('internal-links', { suggestions }, 'visible', strictList, null, { cardsOnly: true });
    assert.equal(r.ok, false); assert.equal(r.reason, 'no-card-design');
  });
  test('one card per target, however many anchors', () => {
    const r = buildMergeValues('internal-links', { suggestions: [suggestions[0], { ...suggestions[0], anchorText: 'UK visa costs' }] }, 'visible', { relatedGuidesCard: own }, null, { cardsOnly: true });
    assert.equal(r.values.links.match(/href=/g).length, 1);
  });
  test('a date line is never filled with the description', () => {
    const dated = extractRelatedGuidesCard(grid.replace(/<p>Excerpt (\d)\.<\/p>/g, '<p>12 Dec 2026</p>'));
    assert.equal(dated.ok, true); assert.equal(dated.hasDescription, false);
  });
  test('before the daily step has saved a card, it is read live; a held or multi-area site is left alone', async () => {
    const seen = [];
    const derive = async (_site, { urlFilter }) => { seen.push(urlFilter); return { kind: 'card', relatedGuidesCard: own }; };
    const at = (id, url_file_map, page) => liveRelatedGuidesTemplate({ id, website_domain: 'a.test', url_file_map }, page, { derive });
    assert.deepEqual(await at(901), { relatedGuidesCard: own });
    assert.equal(await at(902, { siteRoot: { sectionOrder: 'off' } }), null);
    const areas = { areas: [{ name: 'x', include: ['/x/'] }] };
    assert.deepEqual(await at(903, areas, 'https://a.test/x/p'), { relatedGuidesCard: own });
    assert.equal(seen.at(-1)('https://a.test/y/p'), false, 'only the area\'s own pages are read');
    assert.equal(await at(903, areas, 'https://a.test/y/p'), null);
  });
  test('pictures on every page, blog or not', () => {
    const html = (page) => buildMergeValues('internal-links', { suggestions }, 'visible', { relatedGuidesCard: own }, null, { page }).values.links;
    for (const page of ['https://z.test/blog/a-post/', 'https://z.test/about/']) assert.match(html(page), /<img/);
  });
  test('a heading the page already shows is not repeated', () => {
    const html = (pageHtml) => buildMergeValues('internal-links', { suggestions }, 'visible', { relatedGuidesCard: own }, null, { pageHtml }).values.links;
    assert.match(html('<h2>Related Articles</h2>'), />Related guides</);
    assert.match(html('<h1>Page</h1>'), />Related Articles</);
  });
  test('link targets: same language, no listing pages', () => {
    assert.equal(targetFits('https://z.test/about/', 'https://z.test/blog/a-post/'), true);
    for (const bad of ['https://z.test/blog/articles/', 'https://z.test/blog/', 'https://z.test/de/blog/a-post/']) assert.equal(targetFits('https://z.test/about/', bad), false, bad);
    assert.equal(targetFits('https://z.test/de/about/', 'https://z.test/de/blog/a-post/'), true);
  });
});

describe('a site with no related block: another card grid of its own is copied', () => {
  const services = (inner) => `<section class="svc"><div class="wrap"><h2>Our services</h2><p>What we do.</p><div class="grid">${[1, 2, 3].map((n) => `<a class="svc-card" href="/s${n}">${inner}<h3>Service ${n}</h3><p>About ${n}.</p></a>`).join('')}</div><a href="/all">All services</a></div></section>`;
  test('the grid is copied under "Related guides", without that section\'s own intro or button', () => {
    const c = extractRelatedGuidesCard(services(''), { anyGrid: true });
    assert.equal(c.ok, true); assert.match(c.card, /class="svc-card"/);
    assert.match(c.section, />Related guides</); assert.doesNotMatch(c.section, /What we do|All services|Our services/); assert.match(c.section, /class="grid">\{\{CARDS\}\}/);
  });
  test('picture cards are not copied', () => {
    assert.equal(extractRelatedGuidesCard(services('<img src="/a.jpg">'), { anyGrid: true }).ok, false);
  });
});

test('a hyphenated word in a title is not mistaken for the site-name separator', () => {
  assert.equal(parseTargetMeta('<title>A Step-by-Step Guide</title>', 'https://a.com/x').title, 'A Step-by-Step Guide');
  assert.equal(parseTargetMeta('<title>A Step-by-Step Guide - Acme</title>', 'https://a.com/x').title, 'A Step-by-Step Guide');
});

test('a card uses the article\'s own cover over the site-wide sharing picture', () => {
  const page = `<meta property="og:image" content="/og.png"><script type="application/ld+json">{"@type":"BlogPosting","image":"/cover.jpg"}</script>`;
  assert.equal(parseTargetMeta(page, 'https://a.com/blog/x').image, 'https://a.com/cover.jpg');
});
