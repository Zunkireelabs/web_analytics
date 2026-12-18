import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveTargetAndBody } from './frontend.js';
import { validateRendering } from './lib/rendering-gate.js';

// MOBILISE landing pages are stored with a prepared body, which used to be reused and labelled 'markdown': the render check then refused the .njk target and the client could not approve (drafts 4735/4736).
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

const CFG = { mode: 'clone-sibling', dir: 'src/solutions', filename: 'index.njk', extension: '.njk', urlPattern: '/solutions/{slug}/', headDir: 'src/_includes', layouts: { guide: { referencePage: 'src/locations/city/index.njk' } } };
const site = { id: 8874, name: 'M', website_domain: 'client.example', repo_owner: 'o', repo_name: 'r', url_file_map: { newContentTargets: { 'landing-page': CFG }, renderCapabilities: { extensions: { '.njk': { markdown: false }, '.md': { markdown: true } } } } };
const files = { 'src/locations/city/index.njk': ref('guide').page, 'src/_includes/heads/guide-ref.njk': ref('guide').head };
const deps = { getFileContent: async (_s, p) => (p in files ? { content: files[p] } : null) };
const draft = { id: 4735, action_type: 'landing-page', content: content('guide'), rendered_body: '---\nstored page only\n---\n', target_file_path: 'src/solutions/dark-social-attribution/index.njk' };

test('a prepared converted landing page is rebuilt: html-page, with its head file, and the render check passes', async () => {
  const r = await resolveTargetAndBody(site, draft, deps);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.contentFormat, 'html-page');
  assert.ok(r.extraFiles?.some((f) => /heads\/solution-/.test(f.path)), 'head file is shipped with the page');
  assert.notEqual(r.body, draft.rendered_body);
  assert.equal((await validateRendering(site, { path: r.filePath, content: r.body, contentFormat: r.contentFormat, actionType: 'landing-page' })).ok, true);
});

test('a prepared body on any other site/type is still reused as before', async () => {
  const plain = { ...site, url_file_map: { newContentTargets: { 'landing-page': { dir: 'src/pages', extension: '.md' } } } };
  const r = await resolveTargetAndBody(plain, { ...draft, target_file_path: 'src/pages/x.md' }, deps);
  assert.equal(r.body, draft.rendered_body); assert.equal(r.contentFormat, 'markdown');
});

// The site's own config names a listing page, a sitemap and a footer link; they were silently dropped on the way in (resolveNewContentTargetConfig), so approved pages shipped orphaned.
test('the listing page card, sitemap lines and footer link come with the page', async () => {
  const hubPage = '---\n{\n  "permalink": "/solutions/index.html",\n  "headInclude": "heads/solutions-index.njk"\n}\n---\n<main><section class="hub-section"><div class="hub-wrap"><div class="hub-grid"><article class="hub-card"><h3>Existing</h3></article></div></div></section></main>';
  const full = { ...site, url_file_map: { ...site.url_file_map, newContentTargets: { 'landing-page': { ...CFG,
    hub: { path: 'src/solutions/index.njk', referencePage: 'src/locations/index.njk' }, sitemap: 'src/assets/sitemap.xml', nav: { file: 'src/_includes/components/footer.njk', path: 'solutions/', after: 'compare/', label: 'Solutions' } } } } };
  const more = { ...files, 'src/solutions/index.njk': hubPage, 'src/assets/sitemap.xml': '<urlset>\n</urlset>\n', 'src/_includes/components/footer.njk': '<ul>\n<li><a href="{{ componentBase }}compare/">Compare</a></li>\n</ul>\n' };
  const r = await resolveTargetAndBody(full, { ...draft, rendered_body: null, target_file_path: null }, { getFileContent: async (_s, p) => (p in more ? { content: more[p] } : null) });
  assert.equal(r.ok, true, r.error);
  const by = Object.fromEntries(r.extraFiles.map((f) => [f.path, f.content]));
  assert.match(by['src/solutions/index.njk'], /Dark social attribution/);
  assert.match(by['src/assets/sitemap.xml'], /client\.example\/solutions\/dark-social-attribution-for-b2b\//);
  assert.match(by['src/_includes/components/footer.njk'], /solutions\//);
});
