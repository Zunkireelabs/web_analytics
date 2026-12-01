import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { removalPaths, removeCardFromListing, linksToPost, planRemoval } from './blog-removal.js';

const SITE = { url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog', filename: 'index.njk', headDir: 'src/_includes', listingPage: 'src/blog/all/index.njk', cover: { dir: 'src/assets/images/blog', urlBase: '/images/blog' } } } } };
const card = (slug, title) => `            <a href="../${slug}/" class="blog-card"><img src="../../images/blog/${slug}.svg" alt="x"><div><h2>${title}</h2></div></a>\n`;
const LISTING = `<div class="grid">\n${card('keep-me', 'Keep')}${card('drop-me', 'Drop')}${card('drop-too', 'Drop two')}</div>\n`;
const post = (slug, extra = '') => `---\n{\n  "headInclude": "heads/blog-${slug}-index.njk",\n  "permalink": "/blog/${slug}/index.html"\n}\n---\n<main>${extra}</main>`;

function io(files) {
  return { listFiles: async () => Object.keys(files), readFile: async (p) => (p in files ? files[p] : null) };
}
const repo = (over = {}) => ({
  'src/blog/all/index.njk': LISTING,
  'src/blog/keep-me/index.njk': post('keep-me'),
  'src/blog/drop-me/index.njk': post('drop-me'),
  'src/blog/drop-too/index.njk': post('drop-too'),
  'src/_includes/heads/blog-drop-me-index.njk': '<title>x</title>',
  'src/_includes/heads/blog-drop-too-index.njk': '<title>y</title>',
  'src/assets/images/blog/drop-me.svg': '<svg/>',
  ...over,
});

describe('removalPaths', () => {
  test('derives the four pieces from the site config', () => {
    assert.deepEqual(removalPaths(SITE, 'drop-me'), { post: 'src/blog/drop-me/index.njk', head: 'src/_includes/heads/blog-drop-me-index.njk', cover: 'src/assets/images/blog/drop-me.svg', listing: 'src/blog/all/index.njk' });
  });
  test("uses the post's own headInclude when it has one", () => {
    assert.equal(removalPaths(SITE, 'a', { headInclude: 'heads/custom.njk' }).head, 'src/_includes/heads/custom.njk');
  });
  test('refuses an unsafe slug or a site with no blog config', () => {
    assert.equal(removalPaths(SITE, '../etc'), null);
    assert.equal(removalPaths(SITE, 'a/b'), null);
    assert.equal(removalPaths({}, 'a'), null);
  });
});

describe('removeCardFromListing', () => {
  test('removes exactly one card and leaves the others byte for byte', () => {
    const r = removeCardFromListing(LISTING, 'drop-me');
    assert.equal(r.removed, true);
    assert.equal(r.html, `<div class="grid">\n${card('keep-me', 'Keep')}${card('drop-too', 'Drop two')}</div>\n`);
  });
  test('a slug that is a prefix of another does not touch the longer one', () => {
    const r = removeCardFromListing(`${card('b2b', 'Short')}${card('b2b-long', 'Long')}`, 'b2b');
    assert.equal(r.html, card('b2b-long', 'Long'));
  });
  test('no card, or two cards, changes nothing', () => {
    assert.equal(removeCardFromListing(LISTING, 'nope').removed, false);
    assert.equal(removeCardFromListing(`${card('x', 'a')}${card('x', 'b')}`, 'x').removed, false);
  });
});

describe('linksToPost', () => {
  test('finds relative and absolute links, not mere word matches', () => {
    assert.equal(linksToPost('<a href="../drop-me/">r</a>', 'drop-me'), true);
    assert.equal(linksToPost('<a href="/blog/drop-me/">r</a>', 'drop-me'), true);
    assert.equal(linksToPost('<p>we wrote about drop-me yesterday</p>', 'drop-me'), false);
    assert.equal(linksToPost('<a href="../drop-me-more/">r</a>', 'drop-me'), false);
  });
});

describe('planRemoval', () => {
  test('removes the post, its head include and cover, and its listing card', async () => {
    const r = await planRemoval(SITE, ['drop-me'], io(repo()));
    assert.deepEqual(r.removed, ['drop-me']);
    assert.deepEqual(r.files.filter((f) => f.delete).map((f) => f.path).sort(), ['src/_includes/heads/blog-drop-me-index.njk', 'src/assets/images/blog/drop-me.svg', 'src/blog/drop-me/index.njk']);
    const listing = r.files.find((f) => f.path === 'src/blog/all/index.njk');
    assert.ok(!listing.content.includes('drop-me'));
    assert.ok(listing.content.includes('keep-me'));
    assert.ok(r.files.every((f) => f.allowRemoval === true));
  });
  test('several posts: one listing edit, all cards gone, and only files that exist are deleted', async () => {
    const r = await planRemoval(SITE, ['drop-me', 'drop-too'], io(repo()));
    assert.deepEqual(r.removed.sort(), ['drop-me', 'drop-too']);
    assert.equal(r.files.filter((f) => f.path === 'src/blog/all/index.njk').length, 1);
    assert.ok(!r.files.some((f) => f.path === 'src/assets/images/blog/drop-too.svg'), 'drop-too has no cover to delete');
    const listing = r.files.find((f) => f.path === 'src/blog/all/index.njk').content;
    assert.ok(!listing.includes('drop-me') && !listing.includes('drop-too') && listing.includes('keep-me'));
  });
  test('a post that a kept post links to is NOT removed, and says which page links to it', async () => {
    const r = await planRemoval(SITE, ['drop-me'], io(repo({ 'src/blog/keep-me/index.njk': post('keep-me', '<a href="../drop-me/">related</a>') })));
    assert.deepEqual(r.removed, []);
    assert.equal(r.files.length, 0);
    assert.equal(r.skipped[0].reason, 'linked-from-kept-posts');
    assert.match(r.skipped[0].detail, /keep-me/);
  });
  test('two posts that link only to each other are both removable', async () => {
    const r = await planRemoval(SITE, ['drop-me', 'drop-too'], io(repo({ 'src/blog/drop-me/index.njk': post('drop-me', '<a href="../drop-too/">x</a>'), 'src/blog/drop-too/index.njk': post('drop-too', '<a href="../drop-me/">x</a>') })));
    assert.deepEqual(r.removed.sort(), ['drop-me', 'drop-too']);
  });
  test('a post that is already gone is skipped, and re-running changes nothing more', async () => {
    const files = repo();
    delete files['src/blog/drop-me/index.njk'];
    const r = await planRemoval(SITE, ['drop-me'], io(files));
    assert.equal(r.skipped[0].reason, 'already-gone');
    assert.equal(r.files.length, 0);
  });
  test('a site with no listing page or blog config removes nothing', async () => {
    const noListing = { url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog' } } } };
    assert.equal((await planRemoval(noListing, ['drop-me'], io(repo()))).skipped[0].reason, 'no-listing-page');
    assert.equal((await planRemoval({}, ['drop-me'], io(repo()))).skipped[0].reason, 'no-blog-config');
  });
});
