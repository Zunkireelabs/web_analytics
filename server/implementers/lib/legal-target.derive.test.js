import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deriveBuiltPageTarget } from './legal-target.js';

const site = (pages) => ({ url_file_map: { pages } });
const P = (o) => Object.fromEntries(Object.entries(o).map(([u, f]) => [u, { file: f }]));

test('top-level pages beat a bigger sub-folder (Chayce: src/*.njk over src/areas)', () => {
  const pages = P({ '/about/': 'src/about.njk', '/services/': 'src/services.njk', '/faq/': 'src/faq.njk', '/a/': 'src/areas/a.njk', '/b/': 'src/areas/b.njk', '/c/': 'src/areas/c.njk', '/d/': 'src/areas/d.njk', '/blog/x/': 'src/blog/x.md' });
  assert.deepEqual(deriveBuiltPageTarget(site(pages)), { dir: 'src', extension: '.njk', urlPattern: '/{slug}/' });
});

test('a shared URL prefix is kept (Zennly: /businesses/{slug}, no trailing slash)', () => {
  const pages = P({ '/businesses/faq': 'marketing/src/faq.njk', '/businesses/terms': 'marketing/src/terms.njk', '/businesses/privacy': 'marketing/src/privacy.njk', '/businesses/blog': 'marketing/src/blog.njk', '/terms': 'src/app/terms/page.tsx' });
  assert.deepEqual(deriveBuiltPageTarget(site(pages)), { dir: 'marketing/src', extension: '.njk', urlPattern: '/businesses/{slug}' });
});

test('an Astro/React site has no template pages to learn from: null, never a guess', () => {
  assert.equal(deriveBuiltPageTarget(site(P({ '/about': 'src/pages/about.astro', '/docs': 'src/pages/docs.astro' }))), null);
  assert.equal(deriveBuiltPageTarget(site({})), null);
});

test('placeholder folders and blogs are never learned from', () => {
  assert.equal(deriveBuiltPageTarget(site(P({ '/a/': 'docs/a.md', '/b/': 'docs/b.md', '/blog/c/': 'src/blog/c.md' }))), null);
});
