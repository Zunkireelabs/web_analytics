import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { isEditablePage, runOnboarding, localRepo, classify, routeFor, siteRoots, CLASSIFICATION, PROBE } from './run-onboarding.js';

// The same pass for every architecture: an in-memory Eleventy data site, the on-disk Hugo fixture, a repo with no known generator,
// and one that cannot be read. Nothing here touches a database, GitHub or the network.
const memRepo = (obj) => ({ kind: 'memory', async files() { return Object.keys(obj); }, async read(p) { return obj[p] ?? null; } });

const ELEVENTY = {
  'package.json': JSON.stringify({ scripts: { build: 'eleventy' }, devDependencies: { '@11ty/eleventy': '^3' } }),
  '.eleventy.js': 'module.exports = () => ({ dir: { input: "src", output: "_site" } });',
  'src/_data/towns.json': JSON.stringify([{ slug: 'leeds', seoTitle: 'Leeds movers', faqs: [{ q: 'Q?', a: 'A.' }] }, { slug: 'york', seoTitle: 'York movers' }], null, 2),
  'src/towns.njk': '---\npagination:\n  data: towns\n  size: 1\n  alias: town\npermalink: "/movers-{{ town.slug }}/"\neleventyComputed:\n  title: "{{ town.seoTitle }}"\n---\n<main>{% for f in town.faqs %}<details><summary>{{ f.q }}</summary>{{ f.a }}</details>{% endfor %}</main>',
  'src/about.md': '---\ntitle: About us\ndescription: Who we are\n---\nWe move people.',
  'old-static/index.html': '<html><head><title>old</title></head></html>',
};

test('Eleventy data site: discovered, mapped, every method proven by a probe through the real adapters, fully supported', async () => {
  const r = await runOnboarding({ id: 1, name: 'fixture', website_domain: 'movers.example', url_file_map: {} }, { repo: memRepo(ELEVENTY) });
  assert.equal(r.stages.discover.framework.id, 'eleventy');
  assert.deepEqual(r.stages.map.siteRoots, ['src']);
  assert.ok(r.stages.map.ignoredOutsideRoots.includes('old-static'), 'a folder outside the generator input is not taken for site pages');
  const faq = r.probes.find((p) => p.method === 'data-file' && p.actionType === 'faq');
  assert.equal(faq.ok, true);
  assert.equal(faq.file, 'src/_data/towns.json');
  assert.ok(faq.checks.every((c) => c.ok));
  assert.equal(r.probes.find((p) => p.actionType === 'meta-title' && p.method === 'data-file').ok, true);
  assert.equal(r.probes.find((p) => p.file === 'src/about.md').ok, true);
  assert.ok(!r.probes.some((p) => p.file === 'src/towns.njk'), 'a paginated template is never a per-page marker target');
  assert.deepEqual(r.proposedMap.added.map((a) => a.actionType).sort(), ['faq', 'meta-title']);
  assert.equal(r.classification.level, CLASSIFICATION.SUPPORTED, JSON.stringify(r.classification));
  assert.ok(r.probes.every((p) => !('newContent' in p)), 'probe edits are not returned or kept');
  assert.equal(JSON.stringify(r.proposedMap).includes(PROBE.question), false, 'no probe text in the proposal');
});

test('Hugo fixture (isolated, on disk): same pass; markdown pages proven, the YAML data lookup reported with the adapter it needs', async () => {
  const dir = fileURLToPath(new URL('./__fixtures__/hugo-site', import.meta.url));
  const r = await runOnboarding({ name: 'hugo-fixture', website_domain: 'fixture-hugo.example' }, { repo: localRepo(dir) });
  assert.equal(r.stages.discover.framework.id, 'hugo');
  assert.equal(r.probes.find((p) => p.method === 'markdown-front-matter').ok, true);
  const need = r.unresolved.find((u) => u.adapterNeeded);
  assert.deepEqual([need.adapterNeeded.format, need.adapterNeeded.shape, need.adapterNeeded.dataFile], ['yaml', 'keyed-map', 'data/faqs.yaml']);
  assert.equal(r.classification.level, CLASSIFICATION.PARTIAL);
});

test('no known generator: unsupported architecture, stated', async () => {
  const r = await runOnboarding({ name: 'x' }, { repo: memRepo({ 'README.md': '# hi', 'build.sh': 'cat a b > c' }) });
  assert.equal(r.classification.level, CLASSIFICATION.UNSUPPORTED);
});

test('no repository access: missing access, and nothing else runs', async () => {
  const r = await runOnboarding({ name: 'x' }, { repo: { kind: 'github', async files() { throw new Error('401 Bad credentials'); }, async read() { return null; } } });
  assert.equal(r.classification.level, CLASSIFICATION.MISSING_ACCESS);
  assert.equal(r.stages.discover, undefined);
});

test('classification: a failed probe, an unmapped source, a missing build check or an ambiguous stack each block "fully supported"', () => {
  const base = { stages: { connect: { status: 'ok' }, discover: { framework: { id: 'eleventy', confidence: 0.98 } }, test: { status: 'skipped' } }, probes: [{ ok: true }], unresolved: [] };
  assert.equal(classify(base).level, CLASSIFICATION.SUPPORTED);
  assert.equal(classify({ ...base, probes: [{ ok: true }, { ok: false }] }).level, CLASSIFICATION.PARTIAL);
  assert.equal(classify({ ...base, unresolved: [{}] }).level, CLASSIFICATION.PARTIAL);
  assert.equal(classify({ ...base, stages: { ...base.stages, test: { status: 'ok', missing: [{}], unintended: [] } } }).level, CLASSIFICATION.PARTIAL);
  assert.equal(classify({ ...base, stages: { ...base.stages, discover: { framework: { id: 'nextjs', confidence: 0.6 } } } }).level, CLASSIFICATION.PARTIAL);
  const built = (unintended) => ({ ...base, stages: { ...base.stages, test: { status: 'ok', missing: [], introduced: [], unintended } } });
  assert.equal(classify(built([{ url: '/blog/page/2', causedBy: ['markdown-front-matter meta-title (src/blog/a.md)'] }])).level, CLASSIFICATION.SUPPORTED, 'a listing showing the edited title is field reuse, reported not blocking');
  assert.equal(classify(built([{ url: '/x', causedBy: ['not attributable to one probe from the page text'] }])).level, CLASSIFICATION.PARTIAL);
  assert.equal(classify({ ...base, probes: [{ ok: false }], stages: { ...base.stages, discover: { framework: { id: 'x', confidence: 0.3 } } } }).level, CLASSIFICATION.INSUFFICIENT);
});

test('routeFor follows the URL style; siteRoots reads the Eleventy input and nested projects', () => {
  assert.equal(routeFor('^/category/([^/]+)/?$', 'visa'), '/category/visa/');
  assert.equal(routeFor('^/([^/]+)/?$', 'a-post', { trailingSlash: false }), '/a-post');
  assert.equal(routeFor('^/(?:shop/)?x/([^/]+)/?$', 'k'), null);
  const read = (p) => ({ 'site/.eleventy.js': 'dir: { input: "src" }' }[p] ?? null);
  assert.deepEqual(siteRoots({ id: 'nextjs', nestedProjects: [{ id: 'eleventy', at: 'site' }] }, read), ['app', 'src/app', 'pages', 'src/pages', 'site/src']);
});

test('a redirect stub or an HTML fragment is not taken as a page sample', () => {
  assert.equal(isEditablePage('src/report.astro', '<html><meta http-equiv="refresh" content="0"></html>'), false);
  assert.equal(isEditablePage('src/assets/footer.html', '<style></style><footer></footer>'), false);
  assert.equal(isEditablePage('src/about.html', '---\ntitle: A\n---\n<h1>A</h1>'), true);
  assert.equal(isEditablePage('src/index.html', '<!doctype html><html></html>'), true);
});

test('a re-ranked link block is told apart from a real change to another page', async () => {
  const { onlyLinksDiffer } = await import('./build-check.js');
  const page = (cards, text = 'Body') => `<main><p>${text}</p>${cards.map((c) => `<a href="/${c}/"><img alt="${c}"><p>${c}</p></a>`).join('')}</main>`;
  assert.equal(onlyLinksDiffer(page(['a', 'b']), page(['c', 'a'])), true);
  assert.equal(onlyLinksDiffer(page(['a', 'b']), page(['a'])), false, 'a lost link is not a re-rank');
  assert.equal(onlyLinksDiffer(page(['a']), page(['a'], 'Changed')), false);
});
