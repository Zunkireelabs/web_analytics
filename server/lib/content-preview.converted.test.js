import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertedLandingPreview, draftPreviewFor } from './content-preview.js';

const REF_HTML = `<!DOCTYPE html><html><head><title>x</title><script src="a.js"></script><link rel="stylesheet" href="style.css"><base href="https://evil.example/"></head>
<body class="theme-black" onload="steal()"><div id="navbar-placeholder" data-rendered="true"><nav>NAV-HTML</nav></div><main class="m"><section class="where-sec"><a href="../locations/">Where</a></section></main>
<div id="footer-placeholder"><footer>FOOT-HTML</footer></div><script>boom()</script></body></html>`;
const fetchOk = async (url) => ({ ok: true, text: async () => { fetchOk.last = url; return REF_HTML; } });
const site = { website_domain: 'client.example', url_file_map: { newContentTargets: { 'landing-page': { mode: 'clone-sibling', layouts: { offer: { referencePage: 'src/services/index.njk' } } } } } };
const draft = (over = {}) => ({ action_type: 'landing-page', content: { layout: 'offer', headline: 'Topic <b>', subheadline: 'Intro', metaTitle: 'T', metaDescription: 'D', faqItems: [], sections: [1, 2, 3].map((i) => ({ heading: `H${i}`, body: `B${i}`, bullets: ['a'] })), ...over } });

test('draws the whole page: the site\'s own nav, footer, stylesheet and the layout, with scripts and a foreign <base> dropped', async () => {
  const html = await convertedLandingPreview(site, draft(), { fetchImpl: fetchOk });
  assert.equal(fetchOk.last, 'https://client.example/services/');
  assert.match(html, /<base href="https:\/\/client\.example\/services\/">/); assert.doesNotMatch(html, /evil\.example|boom|steal|a\.js/);
  assert.match(html, /NAV-HTML[\s\S]*<main class="m">[\s\S]*services-hero[\s\S]*landing-cta[\s\S]*<\/main>[\s\S]*FOOT-HTML/);
  assert.match(html, /<link rel="stylesheet" href="style.css">/); assert.match(html, /<body class="theme-black">/);
  assert.match(html, /where-sec/); assert.ok(html.includes('Topic &lt;b&gt;'));
});
test('says what is missing instead of drawing a half page', async () => {
  assert.match(await convertedLandingPreview(site, draft({ sections: [] }), { fetchImpl: fetchOk }), /not complete yet/);
  assert.match(await convertedLandingPreview(site, draft({ layout: 'guide' }), { fetchImpl: fetchOk }), /No reference page is set/);
  assert.match(await convertedLandingPreview(site, draft(), { fetchImpl: async () => { throw new Error('offline'); } }), /could not be read/);
});
test('is not used for any other site or draft type: they keep their own preview', async () => {
  assert.equal(await convertedLandingPreview({ ...site, url_file_map: {} }, draft(), { fetchImpl: fetchOk }), null);
  assert.equal(await convertedLandingPreview(site, { ...draft(), action_type: 'blog-outline' }, { fetchImpl: fetchOk }), null);
  assert.ok((await draftPreviewFor(site, draft(), { fetchImpl: fetchOk })).includes('services-hero'));
});
test('reads the reference pages from previewOrigin when the site sets one', async () => {
  const s2 = { ...site, url_file_map: { newContentTargets: { 'landing-page': { ...site.url_file_map.newContentTargets['landing-page'], previewOrigin: 'https://stage.client.example/' } } } };
  await convertedLandingPreview(s2, draft(), { fetchImpl: fetchOk }); assert.equal(fetchOk.last, 'https://stage.client.example/services/');
});
