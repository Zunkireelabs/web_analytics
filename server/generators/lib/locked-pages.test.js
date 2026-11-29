import test from 'node:test';
import assert from 'node:assert/strict';
import { lockedPagesFor, isLockedPage, targetPageOf } from './locked-pages.js';

const site = { url_file_map: { siteRoot: { lockedPages: ['/'] } } };

test('homepage is locked in every spelling', () => {
  for (const u of ['/', '', 'https://admizzeducation.com', 'https://admizzeducation.com/', 'https://admizzeducation.com/?x=1#a']) {
    if (u === '') { assert.equal(isLockedPage(site, u), false); continue; }
    assert.equal(isLockedPage(site, u), true, u);
  }
});
test('other pages are not locked', () => {
  assert.equal(isLockedPage(site, '/about'), false);
  assert.equal(isLockedPage(site, 'https://admizzeducation.com/blog/x'), false);
});
test('a site with no list is unaffected', () => {
  assert.deepEqual(lockedPagesFor({}), []);
  assert.equal(isLockedPage({ url_file_map: { siteRoot: {} } }, '/'), false);
  assert.equal(isLockedPage(null, '/'), false);
});
test('trailing slash and case on a locked inner page', () => {
  const s = { url_file_map: { siteRoot: { lockedPages: ['/About/'] } } };
  assert.equal(isLockedPage(s, 'https://x.com/about'), true);
});
test('targetPageOf reads the same keys as generateDraft', () => {
  assert.equal(targetPageOf({ page: '/a' }), '/a');
  assert.equal(targetPageOf({}), null);
});
