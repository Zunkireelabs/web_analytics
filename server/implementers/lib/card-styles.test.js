import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relatedTemplatesFor } from './card-styles.js';

const blog = 'https://a.com/blog/x'; const about = 'https://a.com/about-us';
const card = { card: '<a class="zb-card sm:p-5 js-hook" href="{{URL}}"><h3>{{TITLE}}</h3></a>', section: '<section class="zb-w"><h2>More guides</h2><div class="zb-grid">{{CARDS}}</div></section>', source: blog };
const blogCss = '.zb-card,.zb-grid{x:y}.zb-w{x:y}.sm\\:p-5{x:y}';
const site = (over = {}) => { const pages = { [blog]: '<link rel="stylesheet" href="/blog.css">', 'https://a.com/blog.css': blogCss, [about]: '<link rel="stylesheet" href="/app.css"><style>.other{x:y}</style>', 'https://a.com/app.css': '.sm\\:p-5{x:y}', ...over }; return async (url) => pages[url] ?? null; };
const look = { h2Size: '24px' };
const run = (over, measured = look) => relatedTemplatesFor(about, { relatedGuidesCard: card, faq: 1 }, { get: site(over), measure: async () => measured });

test('a card copied from the blog is not used on a page that does not load the blog styles (Zennly About us); that page\'s own look is used', async () => {
  assert.deepEqual(await run(), { ok: true, replaced: true, templates: { faq: 1, relatedGuidesStandard: look } });
});
test('the card stays where the page styles every class it needs; a class styled nowhere does not count', async () => {
  assert.equal((await run({ 'https://a.com/app.css': blogCss })).templates.relatedGuidesCard, card);
});
test('one missing style is enough to refuse the card', async () => {
  assert.equal((await run({ 'https://a.com/app.css': '.zb-card{x:y}.zb-w{x:y}.sm\\:p-5{x:y}' })).replaced, true);
});
test('a page, a stylesheet or a look that cannot be read makes the draft wait, never a guess', async () => {
  for (const r of [await run({ [about]: null }), await run({ 'https://a.com/app.css': null }), await run({}, null)]) assert.equal(r.reason, 'target-page-unreadable');
});
test('with the source page gone, a card none of whose classes this page styles is still refused', async () => {
  assert.equal((await run({ [blog]: null, 'https://a.com/app.css': '.x{x:y}' })).replaced, true);
  assert.equal((await run({ [blog]: null })).templates.relatedGuidesCard, card);
});
