import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureRequiredSources } from './ensure-sources.js';

const site = { url_file_map: { newContentTargets: { 'blog-outline': { postContract: { requiredContent: ['sources'] } } } } };
const draft = (content) => ({ action_type: 'blog-outline', content: { title: 'T', sections: [{ heading: 'h', body: 'b' }], ...content } });
const src = [{ label: 'GOV.UK', url: 'https://www.gov.uk/x' }];

test('finds and saves sources when the site requires them and the draft has none', async () => {
  let saved;
  const r = await ensureRequiredSources(site, draft({}), { build: async () => src, save: async (c) => (saved = { content: c }) });
  assert.deepEqual(saved.content.sources, src); assert.equal(r, saved);
});
test('nothing verified: draft unchanged, nothing saved', async () => {
  const d = draft({});
  const r = await ensureRequiredSources(site, d, { build: async () => [], save: async () => assert.fail('saved') });
  assert.equal(r, d);
});
test('already has sources, or site does not require them: untouched', async () => {
  const d1 = draft({ sources: src }), d2 = draft({});
  const none = { build: async () => assert.fail('built'), save: async () => assert.fail('saved') };
  assert.equal(await ensureRequiredSources(site, d1, none), d1);
  assert.equal(await ensureRequiredSources({ url_file_map: {} }, d2, none), d2);
});
