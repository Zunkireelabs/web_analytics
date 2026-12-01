import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { findBlogImageIssues } from './blog-image-guard.js';

const ORIG_ENV = { ...process.env };

describe('findBlogImageIssues', () => {
  beforeEach(() => {
    process.env = { ...ORIG_ENV, PEXELS_API_KEY: 'k', BLOG_IMAGES_ENABLED: 'true' };
  });
  afterEach(() => { process.env = { ...ORIG_ENV }; });

  test('no-op for a generator other than blog-outline', () => {
    const { issues } = findBlogImageIssues('expand-content', {});
    assert.deepEqual(issues, []);
  });

  test('no-op when images are not configured for this deployment', () => {
    delete process.env.PEXELS_API_KEY;
    const { issues } = findBlogImageIssues('blog-outline', {});
    assert.deepEqual(issues, []);
  });

  test('no-op when the draft has a featuredImage', () => {
    const { issues } = findBlogImageIssues('blog-outline', { featuredImage: { url: 'https://images.pexels.com/photos/1/x.jpeg' } });
    assert.deepEqual(issues, []);
  });

  test('flags a missing featuredImage, blocking by default (enforce defaults true)', () => {
    const { issues } = findBlogImageIssues('blog-outline', { title: 'A post' });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].patternId, 'missing-featured-image');
    assert.equal(issues[0].blocking, true);
  });

  test('enforce:false (manual Generate) still reports the issue but non-blocking', () => {
    const { issues } = findBlogImageIssues('blog-outline', { title: 'A post' }, { enforce: false });
    assert.equal(issues.length, 1);
    assert.equal(issues[0].blocking, false);
  });

  test('a site with its own gradient cover is complete without a stock photo (the cover is built at apply time)', () => {
    const site = { url_file_map: { newContentTargets: { 'blog-outline': { featuredImage: 'insights-only', cover: { style: 'gradient', dir: 'src/assets/images/blog', urlBase: '/assets/images/blog' } } } } };
    assert.deepEqual(findBlogImageIssues('blog-outline', { title: 'An Insights post' }, { site }).issues, []);
  });

  test("featuredImage 'none' means the site's own cover block is the image: nothing is required", () => {
    const site = { url_file_map: { newContentTargets: { 'blog-outline': { featuredImage: 'none' } } } };
    assert.deepEqual(findBlogImageIssues('blog-outline', { title: 'A post' }, { site }).issues, []);
  });

  test('a site with neither is still held to the rule', () => {
    const site = { url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog' } } } };
    assert.equal(findBlogImageIssues('blog-outline', { title: 'A post' }, { site }).issues.length, 1);
  });
});
