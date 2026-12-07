import { test } from 'node:test';
import assert from 'node:assert/strict';
import { photoReuseAllowed, searchImageAllowingReuse, uniquePhotoSites } from './blog-image-reuse.js';

const photo = { url: 'https://img/1.jpg', alt: 'a' };
const used = new Set([1, 2, 3]);
const mkSearch = (answers) => { const calls = []; return { calls, fn: async (q, o) => { calls.push(o); return answers.shift() ?? null; } }; };

test('only Chayce (8864) keeps unique photos by default; every other client may reuse', () => {
  assert.deepEqual([...uniquePhotoSites({})], [8864]);
  for (const id of [1, 8862, 8871, 8872, 8874]) assert.equal(photoReuseAllowed({ id }, {}), true, String(id));
  assert.equal(photoReuseAllowed({ id: 8864 }, {}), false);
});
test('per-site config and the env list can also demand unique photos', () => {
  assert.equal(photoReuseAllowed({ id: 8871, url_file_map: { newContentTargets: { 'blog-outline': { uniquePhotos: true } } } }, {}), false);
  assert.equal(photoReuseAllowed({ id: 8871 }, { BLOG_IMAGE_UNIQUE_SITES: '8864,8871' }), false);
  assert.equal(photoReuseAllowed({ id: 8864 }, { BLOG_IMAGE_UNIQUE_SITES: '' }), true);
});
test('a new photo is used when one exists: no second search', async () => {
  const s = mkSearch([photo]);
  assert.equal(await searchImageAllowingReuse(['q'], { site: { id: 8871 }, excludePhotoIds: used, perPage: 20, search: s.fn }), photo);
  assert.equal(s.calls.length, 1);
});
test('no new photo: a reusing client searches again with nothing excluded and gets an already-used one', async () => {
  const s = mkSearch([null, photo]);
  assert.equal(await searchImageAllowingReuse(['q'], { site: { id: 8871 }, excludePhotoIds: used, perPage: 20, search: s.fn }), photo);
  assert.equal(s.calls[0].excludePhotoIds, used); assert.equal(s.calls[1].excludePhotoIds, undefined);
});
test('Chayce is never given a reused photo: still refused when no new relevant photo exists', async () => {
  const s = mkSearch([null, photo]);
  assert.equal(await searchImageAllowingReuse(['q'], { site: { id: 8864 }, excludePhotoIds: used, perPage: 20, search: s.fn }), null);
  assert.equal(s.calls.length, 1);
});
test('no relevant photo at all is still a refusal: reuse does not lower the relevance bar', async () => {
  const s = mkSearch([null, null]);
  assert.equal(await searchImageAllowingReuse(['q'], { site: { id: 8872 }, excludePhotoIds: used, perPage: 20, search: s.fn }), null);
});
test('nothing was excluded: no pointless second search', async () => {
  const s = mkSearch([null, photo]);
  assert.equal(await searchImageAllowingReuse(['q'], { site: { id: 8872 }, excludePhotoIds: new Set(), perPage: 20, search: s.fn }), null);
  assert.equal(s.calls.length, 1);
});
