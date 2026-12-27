import test from 'node:test';
import assert from 'node:assert/strict';
import { buildHub, addHubCard } from './converted-landing-hub.js';

const origin = 'https://mobilise.agency';
const page = `---
{
  "layout": "layouts/base.njk",
  "permalink": "/locations/index.html",
  "headInclude": "heads/locations-index.njk",
  "title": "MOBILISE Locations: Bangalore", # SEOAI:TITLE
  "description": "Studios in Bangalore and Dubai.", # SEOAI:METADESCRIPTION
  "componentBase": "../"
}
---
    <main class="hub-main">
        <section class="hub-hero">
            <div class="hub-wrap"><h1>Four studios.</h1></div>
        </section>

        <section class="hub-section">
            <div class="hub-wrap">
                <div class="hub-grid"><article class="hub-card"><h3>Bangalore</h3></article></div>
            </div>
        </section>

        <section class="hub-section hub-map">
            <div class="hub-wrap"><h2>Map</h2></div>
        </section>

        <section class="faq-sec hub-section" id="faq">
            <div class="hub-wrap"><h2>FAQ</h2></div>
        </section>

        <section class="hub-cta">
            <div class="blog-cta"><h2>Ready</h2></div>
        </section>
</main>`;
const head = `<title>MOBILISE Locations: Bangalore</title>
<meta name="description" content="Studios in Bangalore and Dubai.">
<link rel="canonical" href="https://mobilise.agency/locations/">
<script type="application/ld+json">{"@type":"Old"}</script>`;
const hub = { path: 'src/solutions/index.njk', referencePage: 'src/locations/index.njk', title: 'B2B marketing solutions | MOBILISE', description: 'Solutions from MOBILISE.', eyebrow: 'Solutions', headline: 'Marketing solutions', subheadline: 'What we do.' };
const card = { slug: 'abm-for-saas', title: 'ABM for SaaS', description: 'Account-based marketing for SaaS.' };

test('buildHub copies the reference hub with the new page as first card', () => {
  const r = buildHub({ reference: { page, head }, hub, page: card, origin });
  assert.ok(r.ok, r.error);
  assert.match(r.page, /"permalink": "\/solutions\/index.html"/);
  assert.match(r.page, /href="abm-for-saas\/"/);
  assert.match(r.page, /hub-cta/);
  assert.doesNotMatch(r.page, /Bangalore|hub-map|faq-sec/);
  assert.match(r.head, /mobilise\.agency\/solutions\//);
  assert.doesNotMatch(r.head, /locations|"Old"/);
  assert.equal(r.headIncludePath, 'heads/solutions-index.njk');
});

test('buildHub points at the reference hub\'s own stylesheet, and keeps ../ addresses', () => {
  const r = buildHub({ reference: { page, head: `${head}\n<script src="../analytics.js"></script>\n<link rel="stylesheet" href="style.css">` }, hub, page: card, origin });
  assert.match(r.head, /href="\.\.\/locations\/style\.css"/);
  assert.match(r.head, /src="\.\.\/analytics\.js"/);
});

test('addHubCard adds once and keeps earlier cards', () => {
  const r = buildHub({ reference: { page, head }, hub, page: card, origin });
  const a = addHubCard(r.page, { slug: 'second', title: 'Second', description: 'd' });
  assert.ok(a.ok); assert.match(a.content, /href="abm-for-saas\/"/); assert.match(a.content, /href="second\/"/);
  assert.equal(addHubCard(a.content, { slug: 'second', title: 'Second', description: 'd' }).content, a.content);
});

test('buildHub refuses a hub with no config', () => {
  assert.equal(buildHub({ reference: { page, head }, hub: { path: 'x' }, page: card, origin }).ok, false);
});

import { addSitemapUrl, addNavLink } from './converted-landing-hub.js';
test('addSitemapUrl appends once', () => {
  const xml = '<urlset>\n  <url>\n    <loc>https://x/</loc>\n  </url>\n</urlset>\n';
  const a = addSitemapUrl(xml, { loc: 'https://x/solutions/', today: '2026-12-09' });
  assert.match(a.content, /<loc>https:\/\/x\/solutions\/<\/loc>\n    <lastmod>2026-12-09/);
  assert.ok(a.content.trimEnd().endsWith('</urlset>'));
  assert.equal(addSitemapUrl(a.content, { loc: 'https://x/solutions/', today: 'd' }).already, true);
});
test('addNavLink adds to desktop and mobile lists once, refuses without anchor', () => {
  const nav = '  <li><a href="{{ componentBase }}services/">Services</a></li>\n  <li><a href="{{ componentBase }}about-us/">About</a></li>\n<div>\n  <a href="{{ componentBase }}services/">Services</a>\n  <a href="{{ componentBase }}about-us/">About</a>\n</div>\n';
  const a = addNavLink(nav, { path: 'solutions/', label: 'Solutions', after: 'services/' });
  assert.equal((a.content.match(/solutions\//g) || []).length, 2);
  assert.ok(a.content.indexOf('solutions/') < a.content.indexOf('about-us/'));
  assert.equal(addNavLink(a.content, { path: 'solutions/', label: 'Solutions', after: 'services/' }).already, true);
  assert.equal(addNavLink('x', { path: 'solutions/', label: 'S', after: 'services/' }).ok, false);
});
