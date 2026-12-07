import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { localImageRefs, assetInTree, validateReferencedAssets } from './referenced-asset-gate.js';

const post = (img) => `---\ntitle: "x"\nfeaturedImage: "${img}"\nfeaturedImageAlt: "Abstract gradient background"\n---\nbody`;
const tree = (files, truncated = false) => async () => ({ files, truncated });

describe('localImageRefs', () => {
  test('finds a local image in front matter, ignores remote, protocol-relative, non-image and non-page files', () => {
    assert.deepEqual(localImageRefs('src/blog/a.md', post('/assets/images/blog/a.svg')), ['/assets/images/blog/a.svg']);
    assert.deepEqual(localImageRefs('src/blog/a.md', post('https://images.pexels.com/a.jpg')), []);
    assert.deepEqual(localImageRefs('src/blog/a.md', post('//cdn.example/a.jpg')), []);
    assert.deepEqual(localImageRefs('src/blog/a.md', post('/assets/doc.pdf')), []);
    assert.deepEqual(localImageRefs('src/data/a.json', post('/assets/a.svg')), []);
    assert.deepEqual(localImageRefs('src/blog/a.md', 'no front matter'), []);
  });
  test('reads a trailing YAML comment and single quotes', () => {
    assert.deepEqual(localImageRefs('a.md', "---\nimage: '/img/a.png'\n---\n"), ['/img/a.png']);
    assert.deepEqual(localImageRefs('a.md', '---\nimage: /img/a.png # SEOAI:IMAGE\n---\n'), ['/img/a.png']);
  });
});

describe('assetInTree', () => {
  test('matches exactly or under src/ or public/', () => {
    assert.equal(assetInTree('/assets/a.svg', ['src/assets/a.svg']), true);
    assert.equal(assetInTree('/assets/a.svg', ['public/assets/a.svg']), true);
    assert.equal(assetInTree('/assets/a.svg', ['src/assets/b.svg']), false);
    assert.equal(assetInTree('/assets/a.svg', ['src/other-assets/a.svg']), false);
  });
});

describe('validateReferencedAssets', () => {
  const page = { path: 'src/blog/a.md', content: post('/assets/images/blog/a.svg') };
  test('refuses a post whose cover is in neither the repo nor the change (the zunkireelabs-web #170 case)', async () => {
    const r = await validateReferencedAssets({ id: 1 }, [page], { ref: 'main', getTree: tree(['src/blog/old.md']) });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'referenced-asset-missing');
    assert.match(r.error, /Nothing was pushed.*a\.svg/);
  });
  test('passes when the cover is in the same change, in the repo, or already staged in this batch', async () => {
    const cover = { path: 'src/assets/images/blog/a.svg', content: '<svg/>' };
    assert.equal((await validateReferencedAssets({ id: 1 }, [page, cover], { ref: 'main', getTree: tree([]) })).ok, true);
    assert.equal((await validateReferencedAssets({ id: 1 }, [page], { ref: 'main', getTree: tree(['src/assets/images/blog/a.svg']) })).ok, true);
    assert.equal((await validateReferencedAssets({ id: 1 }, [page], { ref: 'main', pending: ['src/assets/images/blog/a.svg'], getTree: async () => { throw new Error('not needed'); } })).ok, true);
  });
  test('does not read the repo at all when nothing local is referenced', async () => {
    const r = await validateReferencedAssets({ id: 1 }, [{ path: 'src/blog/b.md', content: post('https://x.example/a.jpg') }], { ref: 'main', getTree: async () => { throw new Error('should not be called'); } });
    assert.equal(r.ok, true);
  });
  test('a failed or truncated tree read lets the push through rather than stalling every client', async () => {
    assert.equal((await validateReferencedAssets({ id: 1 }, [page], { ref: 'main', getTree: async () => { throw new Error('boom'); } })).ok, true);
    assert.equal((await validateReferencedAssets({ id: 1 }, [page], { ref: 'main', getTree: tree([], true) })).ok, true);
  });
  test('a deleted file is never judged', async () => {
    assert.equal((await validateReferencedAssets({ id: 1 }, [{ ...page, delete: true }], { ref: 'main', getTree: tree([]) })).ok, true);
  });
});
