import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { libraryModeFor, libraryImagesFor, pickLibraryImage } from './blog-image-library.js';
import { stockPhotoWanted } from './blog-image-policy.js';

const target = { featuredImage: 'library', imageLibrary: [{ url: '/assets/images/a.png', alt: 'A' }, '/assets/images/b.png', { url: 'https://x/y.jpg' }, null] };

describe('blog image library', () => {
  test('only a featuredImage: library target is in library mode', () => {
    assert.equal(libraryModeFor(target), true);
    assert.equal(libraryModeFor({ featuredImage: 'none' }), false);
    assert.deepEqual(libraryImagesFor({ imageLibrary: ['/a.png'] }), []);
  });
  test('keeps only site-local paths', () => {
    assert.deepEqual(libraryImagesFor(target).map((i) => i.url), ['/assets/images/a.png', '/assets/images/b.png']);
  });
  test('picks the least-used image, list order breaks ties', () => {
    const lib = libraryImagesFor(target);
    assert.equal(pickLibraryImage(lib).url, '/assets/images/a.png');
    assert.equal(pickLibraryImage(lib, new Map([['/assets/images/a.png', 1]])).url, '/assets/images/b.png');
    assert.equal(pickLibraryImage(lib, new Map([['/assets/images/a.png', 2], ['/assets/images/b.png', 2]])).url, '/assets/images/a.png');
    assert.equal(pickLibraryImage([]), null);
  });
  test('a library site never wants a stock photo', () => {
    assert.equal(stockPhotoWanted(target, { category: 'Insights' }), false);
  });
});
