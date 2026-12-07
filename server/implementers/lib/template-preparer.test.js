import { test } from 'node:test';
import assert from 'node:assert/strict';
// The insertion engine READS its strategy cache from the database (the preparer never writes it). These tests need a throwaway database with migration 094, named in RECOVERY_TEST_DATABASE_URL.
const url = process.env.RECOVERY_TEST_DATABASE_URL;
const needsDb = url ? false : 'set RECOVERY_TEST_DATABASE_URL (throwaway database with migration 094)';
if (url) { process.env.DATABASE_URL = url; process.env.DB_SSL = 'off'; }
const { prepareTemplate, syntaxCheck, liveStructure, checkPlacement } = await import('./template-preparer.js');

const site = { id: 1, website_domain: 'x.test', repo_owner: 'o', repo_name: 'r', url_file_map: { pages: { '/about': { file: 'src/about.njk' }, '/gone': { file: 'src/gone.njk' } } } };
const PAGE = `---\ntitle: About\n---\n<main>\n  <h1>About our team</h1>\n  <section><p>${'We build things for clients and we like it. '.repeat(8)}</p></section>\n</main>\n`;
const LIVE = `<html><body><header>nav</header><main><h1>About our team</h1><section><p>${'We build things. '.repeat(30)}</p></section></main><footer>f</footer></body></html>`;
const deps = (files) => ({ branch: 'main', fetchFile: async (_s, p) => (p in files ? { content: files[p] } : Promise.reject(new Error('404'))), fetchLivePage: async () => ({ html: LIVE }) });

test('a page with no placement gets one prepared and validated: only insertions, still parses, after the heading, inside main', { skip: needsDb }, async () => {
  const r = await prepareTemplate(site, 'https://x.test/about', { faqMarkup: 'FAQ' }, deps({ 'src/about.njk': PAGE }));
  assert.equal(r.status, 'prepared', r.reason);
  assert.equal(r.file, 'src/about.njk');
  assert.match(r.content, /SEOAI:FAQ:START/);
  assert.ok(r.validation.checks.every((c) => c.ok), JSON.stringify(r.validation.checks));
  assert.deepEqual(r.mappingProposal, { page: 'https://x.test/about', file: 'src/about.njk', markers: { faqMarkup: 'FAQ' } });
  assert.ok(r.content.indexOf('<h1>') < r.content.indexOf('SEOAI:FAQ:START')); // after the heading
});

test('already-prepared pages are ready and untouched; unmapped or unreadable files are blocked with the reason', async () => {
  const withMarker = PAGE.replace('</main>', '<!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->\n</main>');
  assert.equal((await prepareTemplate(site, 'https://x.test/about', { faqMarkup: 'FAQ' }, deps({ 'src/about.njk': withMarker }))).status, 'ready');
  const un = await prepareTemplate(site, 'https://x.test/nothing', { faqMarkup: 'FAQ' }, deps({}));
  assert.equal(un.status, 'blocked'); assert.match(un.reason, /no mapped source file/);
  const stale = await prepareTemplate(site, 'https://x.test/gone', { faqMarkup: 'FAQ' }, deps({}));
  assert.equal(stale.status, 'blocked'); assert.match(stale.reason, /stale/);
});

test('a placement that fails validation is blocked and carries no content: unreadable live page, insertion inside a footer', { skip: needsDb }, async () => {
  const noLive = await prepareTemplate(site, 'https://x.test/about', { faqMarkup: 'FAQ' }, { ...deps({ 'src/about.njk': PAGE }), fetchLivePage: async () => { throw new Error('down'); } });
  assert.equal(noLive.status, 'blocked'); assert.equal(noLive.content, undefined); assert.match(noLive.reason, /live-page-read/);
  const before = '<footer><p>x</p>'; const after = '<footer><p>x</p>\n<!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->\n';
  assert.equal(checkPlacement(before, after, { structure: liveStructure(LIVE), filePath: 'a.njk' }).find((c) => c.name === 'not-in-header-or-footer').ok, false);
});

test('syntaxCheck: broken template tags and broken JSX fail; unknown types are reported as not checked, never as passed', () => {
  assert.equal(syntaxCheck('{% if a %}x', 'a.njk').ok, false);
  assert.equal(syntaxCheck('{% if a %}x{% endif %}{% set y = 1 %}', 'a.njk').ok, true);
  assert.equal(syntaxCheck('export default () => <div>', 'a.tsx').ok, false);
  assert.equal(syntaxCheck('export default () => <div/>', 'a.tsx').ok, true);
  const astro = syntaxCheck('---\n---\n<div/>', 'a.astro'); assert.deepEqual([astro.ok, astro.checked], [true, false]);
});

test('markers already in the file (other generators\') are part of the original: only the added pair is stripped in the preservation check', { skip: needsDb }, async () => {
  const withOther = PAGE.replace('</main>', '<!-- SEOAI:BREADCRUMBSCHEMA:START --><!-- SEOAI:BREADCRUMBSCHEMA:END -->\n</main>');
  const r = await prepareTemplate(site, 'https://x.test/about', { faqMarkup: 'FAQ' }, deps({ 'src/about.njk': withOther }));
  assert.equal(r.status, 'prepared', r.reason);
  assert.match(r.content, /BREADCRUMBSCHEMA:START/); assert.match(r.content, /SEOAI:FAQ:START/);
});
