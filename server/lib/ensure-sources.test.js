import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureRequiredSources, loadSourceLibrary } from './ensure-sources.js';

const site = { url_file_map: { newContentTargets: { 'blog-outline': { postContract: { requiredContent: ['sources'] } } } } };
const draft = (content) => ({ action_type: 'blog-outline', content: { title: 'T', sections: [{ heading: 'h', body: 'b' }], ...content } });
const src = [{ label: 'GOV.UK', url: 'https://www.gov.uk/x' }];

test('finds and saves sources when the site requires them and the draft has none', async () => {
  let saved;
  const r = await ensureRequiredSources(site, draft({}), { build: async (_s, _t, o) => (assert.deepEqual(o.library, ['lib']), src), loadLibrary: async () => ['lib'], save: async (c) => (saved = { content: c }) });
  assert.deepEqual(saved.content.sources, src); assert.equal(r, saved);
});
test('nothing verified: draft unchanged, nothing saved', async () => {
  const d = draft({});
  const r = await ensureRequiredSources(site, d, { build: async () => [], loadLibrary: async () => [], save: async () => assert.fail('saved') });
  assert.equal(r, d);
});
test('already has sources, or site does not require them: untouched', async () => {
  const d1 = draft({ sources: src }), d2 = draft({});
  const none = { build: async () => assert.fail('built'), save: async () => assert.fail('saved') };
  assert.equal(await ensureRequiredSources(site, d1, none), d1);
  assert.equal(await ensureRequiredSources({ url_file_map: {} }, d2, none), d2);
});
test("the client's source list is read from their repo; a missing or unreadable file is an empty list", async () => {
  assert.deepEqual(await loadSourceLibrary({}, async (_s, path) => ({ content: `- [${path}](https://www.gov.uk/x): what it says` })), [{ url: 'https://www.gov.uk/x', claim: 'what it says' }]);
  assert.deepEqual(await loadSourceLibrary({}, async () => null), []);
  assert.deepEqual(await loadSourceLibrary({}, async () => { throw new Error('down'); }), []);
});
