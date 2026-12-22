import test from 'node:test';
import assert from 'node:assert/strict';
import { assertValidContent } from '../adapters/lib/js-data-splice.js';
import { validatePageDesignIntegrity } from './page-design-integrity-gate.js';

test('a data file that imports another file is valid; a broken one is not', () => {
  assert.equal(assertValidContent("import a from './a.js';\nexport default [{ id: a }];").ok, true);
  assert.equal(assertValidContent('export default [{ id: 1 }];').ok, true);
  assert.equal(assertValidContent("import a from './a.js';\nexport default [{ id: a }").ok, false);
});

test('link cards read from the live site are the site design, not new classes', async () => {
  const card = { relatedGuidesCard: { card: '<a class="zk-card" href="{{URL}}">{{TITLE}}</a>', section: '<section class="bg-warm">{{CARDS}}</section>' } };
  const opts = (liveCards) => ({ fetchFile: async () => ({ content: '<div class="x"></div>' }), ref: 'main', mode: 'enforce', savedMarkup: async () => [], liveCards });
  const files = [{ path: 'a.njk', content: '<div class="x"></div><section class="not-prose bg-warm"><a class="zk-card" href="/b">B</a></section>' }];
  const draft = { action_type: 'internal-links', input: { page: 'https://x.test/a' } };
  assert.equal((await validatePageDesignIntegrity({ id: 1 }, draft, files, opts(async () => card))).ok, true);
  assert.equal((await validatePageDesignIntegrity({ id: 1 }, draft, files, opts(async () => null))).ok, false);
});
