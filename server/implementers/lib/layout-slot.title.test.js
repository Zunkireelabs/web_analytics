import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { layoutTitleKeys, layoutTitleKeysFor } from './layout-slot.js';

// Lines 20 and 44 of Chayce's real src/_includes/base.njk (read from its repo, 2026-12-10).
const CHAYCE_BASE = '<head>\n<title>{{ title | safe }}</title>\n<meta property="og:title" content="{{ ogTitle or title | safe }}">\n</head>\n<body>{{ content | safe }}</body>';

describe('SRANK-49: which front-matter keys a layout prints in <title>', () => {
  test("Chayce's base.njk: only `title` (og:title's ogTitle is not the browser title)", () => assert.deepEqual(layoutTitleKeys(CHAYCE_BASE), ['title']));
  test('an override with a fallback, filters and dotted names ignored', () => {
    assert.deepEqual(layoutTitleKeys('<title>{{ seoTitle or title | safe }} | {{ site.name }}</title>'), ['seoTitle', 'title']);
  });
  test('commented-out titles do not count; no <title> is null (look in the parent layout)', () => {
    assert.equal(layoutTitleKeys('{# <title>{{ x }}</title> #}<main>{{ content }}</main>'), null);
  });
  test('follows the layout chain: blog-post.njk -> base.njk', async () => {
    const files = {
      'src/_includes/blog-post.njk': '---\nlayout: base.njk\n---\n<h1>{{ title }}</h1>{{ content | safe }}',
      'src/_includes/base.njk': CHAYCE_BASE,
    };
    const fetchFile = async (_s, path) => (files[path] != null ? { content: files[path] } : null);
    assert.deepEqual(await layoutTitleKeysFor({}, '---\nlayout: blog-post.njk\ntitle: x\n---\nbody', 'src/blog/post.md', { fetchFile, ref: 'main' }), ['title']);
  });
  test("a post with no layout of its own uses its folder's (Chayce src/blog/blog.json); a layout kept in _includes/layouts is found (Zunkiree)", async () => {
    const files = {
      'src/blog/blog.json': '{ "layout": "blog-post.njk" }',
      'src/_includes/blog-post.njk': '---\nlayout: base.njk\n---\n<h1>{{ title }}</h1>',
      'src/_includes/layouts/base.njk': '<title>{{ (seoTitle or title) | safe }}</title>',
    };
    const fetchFile = async (_s, path) => (files[path] != null ? { content: files[path] } : null);
    const keys = (content, path) => layoutTitleKeysFor({}, content, path, { fetchFile, ref: 'main' });
    assert.deepEqual(await keys('---\ntitle: x\n---\nbody', 'src/blog/post.md'), ['seoTitle', 'title']);
    assert.deepEqual(await keys('---\nlayout: base.njk\ntitle: x\n---\n', 'src/pages/a.njk'), ['seoTitle', 'title']);
    assert.equal(await keys('---\nlayout: false\ntitle: x\n---\n', 'src/blog/post.md'), null);
  });
  test('an unreadable layout proves nothing (null), never throws', async () => {
    const fetchFile = async () => { throw new Error('403'); };
    assert.equal(await layoutTitleKeysFor({}, '---\nlayout: base.njk\n---\n', 'src/a.njk', { fetchFile, ref: 'main' }), null);
  });
});
