import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFrontMatterPage, referenceFields } from './front-matter-page.js';

const REF = `---
modified: '2026-01-01'
layout: v2-page.njk
title: "Old topic"
permalink: /old/
hero: { title: Old hero, image: a.jpg }
stories: [{ text: real client }]
storiesTitle: Real moves
faqs: [{ q: Old?, a: Yes. }]
crumbs: [[/services/, Services], [/old/, Old]]
---
<p>old body</p>
`;
const cfg = { urlPattern: '/{slug}/' };
const at = { slug: 'new-topic', today: '2026-12-21' };

test('new words go into the reference shape; layout kept, stories and old body left out', () => {
  assert.deepEqual(Object.keys(referenceFields(REF, cfg)), ['title', 'hero', 'faqs']);
  const r = buildFrontMatterPage(REF, { title: 'New: "topic"', hero: { title: 'H', image: 'a.jpg' }, faqs: [{ q: 'Q?', a: 'A' }, { q: 'R?', a: 'B' }] }, cfg, at);
  assert.equal(r.ok, true);
  assert.match(r.body, /layout: v2-page\.njk/);
  assert.match(r.body, /permalink: \/new-topic\//);
  assert.doesNotMatch(r.body, /old|real client/i);
});

test('a draft that does not fit the template is refused', () => {
  const r = buildFrontMatterPage(REF, { title: 'T', hero: { image: 'a.jpg' }, faqs: [{ q: 'Q?', a: 'A' }] }, cfg, at);
  assert.equal(r.ok, false);
  assert.match(r.error, /hero\.title/);
});

test('coverage: words drawn from front matter count, a page whose text lives elsewhere does not', async () => {
  const { frontMatterCoverage, bodyIsEmpty } = await import('./front-matter-page.js');
  const src = `---\nlayout: x\nintro: { text: "one two three four five six", more: "seven eight nine ten eleven" }\nsteps: [a, b]\n---\n`;
  const fed = '<main>' + ['one two three four five six', 'seven eight nine ten eleven'].map((t) => `<p>${t}</p>`).join('').repeat(3) + '</main>';
  const other = '<main>' + '<p>words that are not in the file at all</p>'.repeat(6) + '</main>';
  assert.equal(bodyIsEmpty(src), true);
  assert.ok(frontMatterCoverage(src, fed) > 0.9);
  assert.equal(frontMatterCoverage(src, other), 0);
});

test('the reference follows the new page\'s purpose: place, service and hub pages are not interchanged', async () => {
  const { findFrontMatterTarget } = await import('./front-matter-page.js');
  const page = (slug, extra) => `---\nlayout: v2.njk\ntitle: "${slug.replaceAll('-', ' ')}"\npermalink: /${slug}/\nhero: { title: "${slug.replaceAll('-', ' ')} one two three four five" }\nintro: { text: "${slug} six seven eight nine ten" }\nfaqs: [{ q: "q one two three four five", a: "a one two three four five" }]\nsteps: ["s one two three four five", "t one two three four five", "u one two three four five"]\n${extra}---\n`;
  const files = {
    'src/packing.njk': page('packing-service', 'service: { name: Packing Services }\n'),
    'src/storage.njk': page('storage-when-moving', 'service: { name: Storage }\n'),
    'src/town.njk': page('removals-northampton', 'service: { name: Removals, town: Northampton }\n'),
    'src/guides.njk': page('moving-questions-answered', ''),
  };
  const site = { id: 77001, website_domain: 'x.test', url_file_map: { pages: Object.fromEntries(Object.keys(files).map((f) => [`/${f.slice(4, -4)}/`, { file: f }])) } };
  // The live page shows the words of its own front matter.
  const fetchPage = async (url) => { const f = `src/${url.split('/').filter(Boolean).pop()}.njk`; return { ok: true, html: `<main>${[...files[f].matchAll(/"([^"]{20,})"/g)].map((m) => `<p>${m[1]}</p>`).join('')}</main>` }; };
  const pick = (opts) => findFrontMatterTarget(site, { readFile: async (_s, p) => ({ content: files[p] }), fetchPage, ...opts }).then((r) => r?.referencePage);
  assert.equal(await pick({ topic: 'storage during a house move' }), 'src/storage.njk');
  assert.equal(await pick({ topic: 'piano packing' }), 'src/packing.njk');
  assert.equal(await pick({ topic: 'Kettering', place: 'Kettering' }), 'src/town.njk');
  assert.equal(await pick({ topic: 'removals in Daventry' }), 'src/town.njk');
  assert.equal(await pick({ topic: 'common moving questions answered' }), 'src/guides.njk');
  assert.equal(await pick({ topic: 'storage', referencePage: 'src/packing.njk' }), 'src/packing.njk', 'a draft is rebuilt from its own reference');
  assert.equal(await pick({ topic: 'x', referencePage: 'src/gone.njk' }), undefined);
});

test('strict: "no template" is only said when every page could be read; a failed read is not remembered', async () => {
  const { findFrontMatterTarget } = await import('./front-matter-page.js');
  const site = { id: 77002, website_domain: 'x.test', url_file_map: { pages: { '/a/': { file: 'src/a.njk' } } } };
  const ask = (readFile) => findFrontMatterTarget(site, { readFile, fetchPage: async () => ({ ok: false }), strict: true });
  await assert.rejects(ask(async () => { throw new Error('GitHub 502'); }), /could not be read/);
  assert.equal(await ask(async () => ({ content: '<h1>markup page</h1>' })), null);
});
