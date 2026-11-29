import { test } from 'node:test';
import assert from 'node:assert/strict';
import { withAreaFaqAdapters, LOCAL_AREA_FAQ, REGION_PATTERN } from './add-chayce-area-faq-adapters.js';
import { LOCAL_AREA_PATTERN } from './add-chayce-local-area-title-adapter.js';

const before = { pages: { '/a': { file: 'src/a.njk' } }, patterns: [LOCAL_AREA_PATTERN, { match: '^/blog/([^/]+)/?$', file: 'src/blog/$1.md' }], siteRoot: { x: 1 } };

test('adds the local-area faq adapter beside the existing title adapter, plus the region pattern, and keeps everything else', () => {
  const r = withAreaFaqAdapters(before);
  assert.equal(r.changed, true);
  const local = r.urlFileMap.patterns.find((p) => p.match === LOCAL_AREA_PATTERN.match);
  assert.deepEqual(Object.keys(local.adapters), ['meta-title', 'faq']);
  assert.deepEqual(local.adapters['meta-title'], LOCAL_AREA_PATTERN.adapters['meta-title']);
  assert.equal(r.urlFileMap.patterns.length, 3);
  assert.deepEqual(r.urlFileMap.pages, before.pages);
  assert.deepEqual(r.urlFileMap.siteRoot, before.siteRoot);
  assert.deepEqual(before.patterns[0].adapters.faq, undefined, 'the input is not mutated');
});

test('is idempotent', () => {
  const once = withAreaFaqAdapters(before).urlFileMap;
  assert.equal(withAreaFaqAdapters(once).changed, false);
});

test('neither route maps the shared template as a file', () => {
  assert.equal('file' in REGION_PATTERN, false);
  assert.equal('file' in LOCAL_AREA_PATTERN, false);
});

test('the region pattern catches the 4 regions only; the 20 towns and real pages next to them are not caught', () => {
  const re = new RegExp(REGION_PATTERN.match);
  for (const p of ['/elderly-removals-home-counties/', '/elderly-removals-london-south-east', '/elderly-removals-cotswolds-midlands/']) assert.equal(re.test(p), true, p);
  for (const p of ['/elderly-removals-kettering/', '/elderly-removals-faq', '/elderly-removals-home-counties-x/']) assert.equal(re.test(p), false, p);
  const towns = new RegExp(LOCAL_AREA_PATTERN.match);
  assert.equal(towns.test('/elderly-removals-home-counties/'), false);
});

test('item keys match what the templates read (q and a)', () => {
  assert.deepEqual(LOCAL_AREA_FAQ.itemKeys, { question: 'q', answer: 'a' });
  assert.deepEqual(REGION_PATTERN.adapters.faq.itemKeys, { question: 'q', answer: 'a' });
});
