import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  checkDataSettings, correctSettings,
  parsePagination, permalinkShape, inferFaqField, inferMetaFields, inferDataFamilies, proposeAdapterPatterns,
  inferNextMetadataPages, proposeAdapterPages, inferKeyedRecordSources, keyedRecordImports, inferHugoDataLookups,
} from './content-sources.js';

const repo = (obj) => ({ files: Object.keys(obj), readFile: (p) => obj[p] ?? null });

test('pagination front matter: data, alias, permalink and computed title are read', () => {
  const p = parsePagination('---\npagination:\n  data: towns\n  size: 1\n  alias: town\npermalink: "/movers-{{ town.slug }}/"\neleventyComputed:\n  title: "{{ town.seoTitle }}"\n---\n<h1>x</h1>');
  assert.deepEqual([p.data, p.alias, p.size, p.permalink, p.title], ['towns', 'town', 1, '/movers-{{ town.slug }}/', '{{ town.seoTitle }}']);
  assert.equal(parsePagination('---\ntitle: plain\n---'), null);
});

test('permalink shape: prefix and directory are split; filters, two expressions and whole-URL fields are refused', () => {
  assert.deepEqual(permalinkShape('/movers-{{ town.slug }}/', 'town'), { ok: true, idField: 'slug', dir: '/', idPrefix: 'movers-' });
  assert.deepEqual(permalinkShape('/glossary/{{ term.id }}/', 'term'), { ok: true, idField: 'id', dir: '/glossary/', idPrefix: null });
  assert.equal(permalinkShape('/x/{{ t.name | slug }}/', 't').ok, false);
  assert.equal(permalinkShape('/{{ a.x }}/{{ a.y }}/', 'a').ok, false);
  assert.equal(permalinkShape('{{ page.permalink }}', 'page').ok, true); // shape is fine; the caller then needs readable ids for a root route
});

test('FAQ field: only a q/a array the template really loops over or hands on; nested parent supported; ambiguity refused', () => {
  const entries = [{ id: 'a', faqs: [{ q: 'Q', a: 'A' }], other: [{ question: 'x', answer: 'y' }], objections: { items: [{ q: 'q', a: 'a' }] } }];
  assert.deepEqual(inferFaqField(entries, '{% for f in t.faqs %}{{ f.q }}{% endfor %}'), { itemsField: 'faqs', itemKeys: { question: 'q', answer: 'a' } });
  assert.deepEqual(inferFaqField(entries, '{% set items = t.objections.items %}'), { itemsParentField: 'objections', itemsField: 'items', itemKeys: { question: 'q', answer: 'a' } });
  assert.equal(inferFaqField(entries, '{% if t.faqs %}shown?{% endif %}'), null, 'an if alone does not render it');
  assert.equal(inferFaqField(entries, '{% for f in t.faqs %}{% endfor %}{% for f in t.other %}{% endfor %}'), null, 'two rendered candidates: not guessed');
  assert.equal(inferFaqField(entries, ''), null, 'data alone is not evidence');
});

test('title/description fields: plain or override expressions only; a composed title is refused', () => {
  assert.deepEqual(inferMetaFields({ alias: 'a', title: '{{ a.title }}', description: '{{ a.description | safe }}' }), { title: 'title', metaDescription: 'description' });
  assert.deepEqual(inferMetaFields({ alias: 'a', title: '{% if a.seoTitle %}{{ a.seoTitle }}{% else %}{{ a.name }} | Brand{% endif %}' }), { title: 'seoTitle' });
  assert.equal(inferMetaFields({ alias: 'a', title: '{{ a.title }} | Brand' }), null);
});

const ELEVENTY = {
  'src/areas/town.njk': '---\npagination:\n  data: towns\n  size: 1\n  alias: town\npermalink: "/movers-{{ town.slug }}/"\neleventyComputed:\n  title: "{{ town.seoTitle }}"\n---\n{% for f in town.faqs %}<details><summary>{{ f.q }}</summary>{{ f.a }}</details>{% endfor %}',
  'src/_data/towns.json': JSON.stringify([{ slug: 'leeds', seoTitle: 'L', faqs: [{ q: 'Q', a: 'A' }] }, { slug: 'york', seoTitle: 'Y' }]),
  'src/compare/a.njk': '---\npagination:\n  data: compA\n  size: 1\n  alias: c\npermalink: /compare/{{ c.id }}/\n---\n',
  'src/compare/b.njk': '---\npagination:\n  data: compB\n  size: 1\n  alias: c\npermalink: /compare/{{ c.id }}/\nlayout: cmp.njk\n---\n',
  'src/_includes/cmp.njk': '{% for f in c.faq %}{{ f.q }}{% endfor %}',
  'src/_data/compA.js': 'export default [{ id: "x-vs-y", title: "t" }];',
  'src/_data/compB.js': 'export default [\n  { id: "p-vs-q", faq: [{ q: "Q", a: "A" }] },\n];',
  'src/blog/index.njk': '---\npagination:\n  data: collections.posts\n  size: 10\n---\n',
  'src/features/booking.njk': '---\nlayout: feature.njk\n---\n',
  'src/features/payments.njk': '---\nlayout: feature.njk\n---\n',
  'src/features/features.11tydata.js': 'module.exports = { eleventyComputed: { feature: (data) => (data.features || []).find((item) => item.slug === data.page.fileSlug) } };',
  'src/_includes/feature.njk': '{% set items = feature.objections.items %}',
  'src/_data/features.json': JSON.stringify([{ slug: 'booking', objections: { items: [{ q: 'Q', a: 'A' }] } }, { slug: 'payments' }]),
};

test('data families: pagination with prefix gets an exact id list; two families on one route are narrowed; listings skipped; directory data bound', () => {
  const { families, unresolved } = inferDataFamilies(repo(ELEVENTY));
  const town = families.find((f) => f.dataFile === 'src/_data/towns.json');
  assert.equal(town.match, '^/movers-(leeds|york)/?$');
  assert.deepEqual(town.adapters.faq, { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/towns.json', idField: 'slug', idPrefix: 'movers-', itemsField: 'faqs', itemKeys: { question: 'q', answer: 'a' } });
  assert.deepEqual(town.adapters['meta-title'].fields, { title: 'seoTitle' });
  const a = families.find((f) => f.dataFile === 'src/_data/compA.js'); const b = families.find((f) => f.dataFile === 'src/_data/compB.js');
  assert.equal(a.match, '^/compare/(x-vs-y)/?$');
  assert.equal(b.match, '^/compare/(p-vs-q)/?$');
  assert.equal(b.adapters.faq.itemsField, 'faq', 'found through the layout chain');
  assert.ok(unresolved.some((u) => /listing page/.test(u.reason)));
  const feat = families.find((f) => f.mechanism === 'directory-data');
  assert.equal(feat.match, '^/features/(booking|payments)/?$');
  assert.deepEqual([feat.adapters.faq.itemsParentField, feat.adapters.faq.itemsField, feat.pageDir], ['objections', 'items', 'src/features']);
});

test('proposal: never replaces a configured adapter, joins a directory pattern by its file, and goes before a broader pattern that would shadow it', () => {
  const { families } = inferDataFamilies(repo(ELEVENTY));
  const existing = {
    patterns: [
      { match: '^/(?:shop/)?features/([^/]+)/?$', file: 'src/features/$1.njk' },
      { match: '^/compare/([^/]+)/?$', adapters: { faq: { id: 'hand-made' } } },
      { match: '^/movers-(leeds|york)/?$', adapters: { faq: { id: 'hand-made' } } },
    ],
  };
  const { map, added } = proposeAdapterPatterns(existing, families);
  assert.equal(map.patterns.find((p) => p.match === '^/movers-(leeds|york)/?$').adapters.faq.id, 'hand-made');
  assert.ok(added.some((x) => x.match === '^/movers-(leeds|york)/?$' && x.actionType === 'meta-title'));
  assert.equal(map.patterns.find((p) => p.file === 'src/features/$1.njk').adapters.faq.dataFile, 'src/_data/features.json');
  const idx = (m) => map.patterns.findIndex((p) => p.match === m);
  assert.ok(idx('^/compare/(p-vs-q)/?$') < idx('^/compare/([^/]+)/?$'), 'exact pattern placed before the broader one');
  assert.equal(existing.patterns[1].adapters.faq.id, 'hand-made', 'input map not mutated');
});

test('Next.js: static metadata pages are proposed; generateMetadata is listed; an existing page keeps its file', () => {
  const r = repo({ 'app/about/page.tsx': 'export const metadata = { title: "A", openGraph: { title: "A" } };', 'app/x/page.tsx': 'export async function generateMetadata() {}' });
  const { pages, unresolved } = inferNextMetadataPages({ routes: [{ route: '/about', file: 'app/about/page.tsx' }, { route: '/x', file: 'app/x/page.tsx' }], readFile: r.readFile });
  assert.deepEqual(Object.keys(pages[0].adapters).sort(), ['meta-title', 'open-graph']);
  assert.match(unresolved[0].reason, /generateMetadata/);
  const { map } = proposeAdapterPages({ pages: { '/about': { file: 'other.tsx' } } }, pages);
  assert.deepEqual(map.pages['/about'], { file: 'other.tsx' });
});

test('keyed records: a dynamic route indexing an imported record by its param gives the matching adapter', () => {
  const files = {
    'src/app/[slug]/page.tsx': 'import { seo } from "@/data/seo";\nimport { faqs } from "../../data/faqs";\nconst o = seo[post.slug.current]; const f = faqs[slug];',
    'src/data/seo.ts': 'export const seo: Record<string, { title: string }> = {\n  "a-post": { title: "T", description: "D" },\n};',
    'src/data/faqs.ts': 'export const faqs = {\n  "a-post": [{ q: "Q", a: "A" }],\n};',
  };
  const families = [{ routePattern: '^/([^/]+)/?$', templateFile: 'src/app/[slug]/page.tsx' }];
  assert.deepEqual(keyedRecordImports({ families, ...repo(files) }).sort(), ['src/data/faqs.ts', 'src/data/seo.ts']);
  const { sources } = inferKeyedRecordSources({ families, ...repo(files) });
  assert.deepEqual(sources.map((s) => [s.exportName, s.actionType, s.adapter.id]).sort(), [['faqs', 'faq', 'ts-named-export-content'], ['seo', 'meta-title', 'ts-keyed-record-fields']]);
  assert.equal(sources.find((s) => s.exportName === 'faqs').adapter.shape, 'keyed-record');
});

test('Hugo data lookup is reported as an adapter specification, never proposed', () => {
  const { unresolved } = inferHugoDataLookups(repo({ 'layouts/s/single.html': '{{ with index .Site.Data.faqs .File.ContentBaseName }}{{ end }}', 'data/faqs.yaml': 'a: []' }));
  assert.deepEqual(unresolved[0].adapterNeeded, { format: 'yaml', shape: 'keyed-map', dataFile: 'data/faqs.yaml', keyedBy: 'page file name (.File.ContentBaseName)', actionTypes: ['faq'] });
});

test('content platforms: a CMS with an adapter, one without, and a runtime database are told apart', async () => {
  const { detectContentPlatforms } = await import('./detect-technology.js');
  const found = detectContentPlatforms({ 'next-sanity': '^9', contentful: '^10', '@supabase/supabase-js': '^2', react: '^19' });
  assert.deepEqual(found.map((c) => [c.id, c.kind, c.adapter]), [['sanity', 'headless-cms', 'sanity-document'], ['contentful', 'headless-cms', null], ['supabase', 'runtime-database', null]]);
});

test('existing settings: wrong field and item keys corrected, unread fields removed, composed title dropped, good ones left alone', () => {
  const repo = {
    'src/c.njk': '---\npagination:\n  data: comparisons\n  size: 1\n  alias: c\nlayout: c.njk\npermalink: /compare/{{ c.id }}/\neleventyComputed:\n  title: "{{ c.title }} | Brand"\n---',
    'src/_includes/c.njk': '{% for f in comp.faq %}{{ f.q }}{% endfor %}{{ comp.title }}{{ comp.description }}',
    'src/_data/comparisons.js': 'export default [{ id: "a", title: "A", description: "d", faq: [{ q: "x?", a: "y" }] }];',
  };
  const base = { id: 'data-array-content', format: 'js-export-array', idField: 'id', dataFile: 'src/_data/comparisons.js' };
  const map = { patterns: [{ match: '^/compare/([^/]+)/?$', adapters: {
    faq: { ...base, itemsField: 'faqs' }, 'meta-title': { ...base, fields: { title: 'title', metaDescription: 'description' } },
    'expand-content': { ...base, fields: { expandedContent: 'expandedContent' } },
  } }] };
  const args = { files: Object.keys(repo), readFile: (p) => repo[p] ?? null };
  const { problems } = checkDataSettings({ ...args, map });
  assert.equal(problems.length, 3);
  const { map: fixed } = correctSettings(map, problems);
  const a = fixed.patterns[0].adapters;
  assert.deepEqual([a.faq.itemsField, a.faq.itemKeys], ['faq', { question: 'q', answer: 'a' }]);
  assert.deepEqual(a['meta-title'].fields, { metaDescription: 'description' });
  assert.equal(a['expand-content'], undefined);
  assert.equal(map.patterns[0].adapters.faq.itemsField, 'faqs', 'the input map is not changed');
  assert.deepEqual(checkDataSettings({ ...args, map: fixed }).problems, []);
});
