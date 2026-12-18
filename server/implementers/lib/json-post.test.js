import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { isJsonPostTarget, postProblems, checkJsonPost, parseJsonPost, renderJsonPost, readJsonSiblings } from './json-post.js';
import { resolveTargetAndBody } from '../frontend.js';

// Synthetic posts in the shape of a JSON-blog site's own files (the field rules mirror Zennly's postSchema; the real schema is run over real output in the session report).
const cta = (h) => ({ heading: h, text: 'Book a 20-minute demo.' });
const sibling = (over = {}) => ({
  title: 'Salon billing | Acme', h1: 'Salon billing', description: 'About billing.', published: '2026-11-01', updated: '2026-11-02', category: 'Booking', categoryAnchor: 'booking',
  readTime: '4 min read', subtitle: 'Sub.', excerpt: 'Excerpt.', image: '/assets/a.png', imageAlt: 'Alt', sidebarCta: cta('Ready for booking?'), bottomCta: cta('Ready for booking?'),
  body: '<p>Hello <a href="/x">x</a></p>', faq: [{ question: 'Q?', answer: 'A.' }], related: [{ url: '/pricing', label: 'Pricing' }],
  keepReading: [{ url: '/blog/z', image: '/assets/z.png', tag: 'Booking', title: 'Z', readTime: '3 min read', tone: 2 }], ...over,
});
const posts = (list = [['older', {}], ['newer', { published: '2026-12-01', image: '/assets/new.png', imageAlt: 'New alt' }], ['ops', { category: 'Operations', categoryAnchor: 'operations' }]]) =>
  list.map(([slug, over]) => ({ slug, ...parseJsonPost(JSON.stringify(sibling(over))) }));
const content = (over = {}) => ({
  title: 'How reminders cut no-shows', category: 'Booking', quickAnswer: 'Reminders cut no-shows because clients remember.',
  metaDescription: 'How reminders cut no-shows at salons.', sections: [{ heading: 'Why', body: 'Clients forget.\n\n- one\n- two\n\nSee [booking](/features/booking).' }],
  faqItems: [{ question: 'Do they work?', answer: 'Yes.' }], ...over,
});
const TODAY = new Date('2026-12-18T10:00:00Z');

describe('postProblems mirrors the site schema', () => {
  test('a valid post has none, and so does one with the optional fields', () => {
    assert.deepEqual(postProblems(sibling()), []);
    assert.deepEqual(postProblems({ ...sibling(), cardImage: '/c.png' }), []);
    const { keepReading, ...noKeep } = sibling(); assert.deepEqual(postProblems(noKeep), []);
  });
  for (const [label, over, re] of [
    ['an extra field', { slug: 'x' }, /unknown field/],
    ['a bad date', { published: '18-12-2026' }, /published/],
    ['an impossible date', { updated: '2026-13-45' }, /updated/],
    ['an empty title', { title: '  ' }, /title/],
    ['an anchor with capitals', { categoryAnchor: 'Booking' }, /categoryAnchor/],
    ['a protocol-relative image', { image: '//evil.test/a.png' }, /image/],
    ['an http image', { image: 'http://x.test/a.png' }, /image/],
    ['a cta with an extra key', { sidebarCta: { ...cta('x'), extra: 1 } }, /sidebarCta/],
    ['an faq item without an answer', { faq: [{ question: 'Q?' }] }, /faq/],
    ['a javascript link in related', { related: [{ url: 'javascript:alert(1)', label: 'x' }] }, /related/],
    ['a script tag', { body: '<p>x</p><script>x</script>' }, /tag not allowed/],
    ['a div', { body: '<div>x</div>' }, /tag not allowed/],
    ['a style attribute', { body: '<p style="color:red">x</p>' }, /attribute not allowed/],
    ['a class attribute', { body: '<p class="x">x</p>' }, /attribute not allowed/],
    ['a javascript href', { body: '<a href="javascript:x">x</a>' }, /attribute not allowed/],
    ['an html comment', { body: '<!-- x --><p>x</p>' }, /tag not allowed/],
    ['an image tag', { body: '<img src="/a.png">' }, /tag not allowed/],
  ]) test(`rejects ${label}`, () => assert.match(postProblems(sibling(over)).join('; '), re));
  test('a missing required field is named', () => { const { faq, ...rest } = sibling(); assert.match(postProblems(rest).join(), /missing field "faq"/); });
  test('allows the trial-popup hook, target and rel, and self-closing br', () => assert.deepEqual(postProblems(sibling({ body: '<p><a href="#try" data-trial-open>t</a> <a href="https://x.test" target="_blank" rel="noopener">y</a><br/></p>' })), []));
});

describe('checkJsonPost', () => {
  test('refuses text that is not JSON, and a description over 160 characters, before anything is written', () => {
    assert.equal(checkJsonPost('{nope').ok, false);
    const long = checkJsonPost(JSON.stringify(sibling({ description: 'x'.repeat(161) })));
    assert.equal(long.ok, false); assert.match(long.error, /over 160/); assert.match(long.error, /Nothing was written/);
    assert.equal(checkJsonPost(JSON.stringify(sibling())).ok, true);
  });
  test('parseJsonPost: an invalid sibling is not used as a model', () => { assert.equal(parseJsonPost('{"title":"x"}'), null); assert.equal(parseJsonPost('nope'), null); });
});

describe('isJsonPostTarget', () => {
  test('only a plain .json target', () => {
    assert.equal(isJsonPostTarget({ dir: 'a', extension: '.json' }), true);
    for (const cfg of [{ extension: '.md' }, { extension: '.njk' }, { extension: '.json', mode: 'clone-sibling' }, { extension: '.json', filename: 'page.json' }, {}, null]) assert.equal(isJsonPostTarget(cfg), false, JSON.stringify(cfg));
  });
});

describe('renderJsonPost', () => {
  test('writes a post that passes the schema, from the draft and the same-category post', () => {
    const r = renderJsonPost(content(), {}, { posts: posts(), slug: 'how-reminders-cut-no-shows', today: TODAY });
    assert.equal(r.ok, true, r.error);
    assert.ok(r.body.endsWith('}\n')); const p = JSON.parse(r.body);
    assert.deepEqual(postProblems(p), []);
    assert.equal(p.title, 'How reminders cut no-shows | Acme'); assert.equal(p.h1, 'How reminders cut no-shows'); // brand suffix learned from the site's own titles
    assert.equal(p.published, '2026-12-18'); assert.equal(p.updated, '2026-12-18');
    assert.equal(p.category, 'Booking'); assert.equal(p.categoryAnchor, 'booking');
    assert.equal(r.exemplar, 'newer'); assert.equal(p.image, '/assets/new.png'); assert.equal(p.imageAlt, 'New alt'); // the NEWEST same-category post
    assert.deepEqual(p.sidebarCta, cta('Ready for booking?')); assert.deepEqual(p.related, sibling().related); assert.deepEqual(p.keepReading, sibling().keepReading);
    assert.match(p.body, /^<p><strong>Reminders cut no-shows/); assert.match(p.body, /<h2>Why<\/h2>/); assert.match(p.body, /<ul>\n<li>one<\/li>/); assert.match(p.body, /<a href="\/features\/booking">booking<\/a>/);
    assert.deepEqual(p.faq, [{ question: 'Do they work?', answer: 'Yes.' }]);
    assert.deepEqual(Object.keys(p), Object.keys(sibling())); // the same keys in the same order as the site's own files
  });
  test('refuses what a person must decide: unknown category, ambiguous category, unknown cover, no title, no posts', () => {
    const run = (c, o = {}) => renderJsonPost(c, {}, { posts: posts(), today: TODAY, ...o });
    for (const r of [run(content({ category: 'Astrology' })), run(content({ category: undefined, title: 'Quarterly review', topic: undefined })), run(content({ coverImage: '/assets/made-up.png' })), run(content({ title: '', topic: '' })), run(content(), { posts: [] })]) {
      assert.equal(r.ok, false); assert.equal(r.reason, 'draft-not-ready'); assert.match(r.error, /Nothing was written|person must|no title|has no/i);
    }
  });
  test('an existing address is never overwritten', () => {
    const r = renderJsonPost(content(), {}, { posts: posts(), slug: 'older', today: TODAY });
    assert.equal(r.ok, false); assert.match(r.error, /already exists/);
  });
  test('markup the site cannot show is refused, never written', () => {
    for (const body of ['| a | b |\n|---|---|\n| 1 | 2 |', '```\ncode\n```', '> quoted', '![x](/a.png)']) {
      const r = renderJsonPost(content({ sections: [{ heading: 'H', body }] }), {}, { posts: posts(), today: TODAY });
      assert.equal(r.ok, false, body); assert.equal(r.reason, 'draft-not-ready');
    }
    const raw = renderJsonPost(content({ sections: [{ heading: 'H', body: '<script>alert(1)</script> and {{ x }}' }] }), {}, { posts: posts(), today: TODAY });
    if (raw.ok) assert.doesNotMatch(raw.body, /<script|\{\{/); // raw HTML is escaped to text, template syntax refused
  });
  test('a meta description over 160 characters is refused rather than published', () => {
    const r = renderJsonPost(content({ metaDescription: 'x'.repeat(170) }), {}, { posts: posts(), today: TODAY });
    assert.equal(r.ok, false); assert.match(r.error, /160/);
  });
  test('a post with no FAQ is refused only when every sibling carries one', () => {
    assert.equal(renderJsonPost(content({ faqItems: [] }), {}, { posts: posts(), today: TODAY }).ok, false);
    const some = posts([['a', {}], ['b', { faq: [] }]]);
    assert.equal(renderJsonPost(content({ faqItems: [] }), {}, { posts: some, today: TODAY }).ok, true);
  });
});

describe('resolveTargetAndBody for a .json blog target', () => {
  const files = { 'src/content/blog/older.json': sibling(), 'src/content/blog/newer.json': sibling({ published: '2026-12-01', image: '/assets/new.png' }), 'src/content/blog/ops.json': sibling({ category: 'Operations', categoryAnchor: 'operations' }), 'src/content/blog/broken.json': { title: 'x' } };
  const deps = {
    today: TODAY,
    getRepoTree: async () => ({ files: [...Object.keys(files), 'src/content/blog/README.md'] }),
    getFileContent: async (s, p) => (files[p] ? { content: JSON.stringify(files[p]) } : null),
  };
  const site = { id: 9, repo_owner: 'acme', repo_name: 'web', url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/content/blog', extension: '.json', urlPattern: '/blog/{slug}' } } } };
  const draft = (c = content()) => ({ action_type: 'blog-outline', content: c });

  test('draft to file: a .json path, format json, valid body; the broken sibling and README are not used', async () => {
    const r = await resolveTargetAndBody(site, draft(), deps);
    assert.equal(r.ok, true, r.error); assert.equal(r.filePath, 'src/content/blog/how-reminders-cut-no-shows.json'); assert.equal(r.contentFormat, 'json');
    assert.deepEqual(postProblems(JSON.parse(r.body)), []); assert.match(r.notes[0], /newer/);
  });
  test('an existing slug is refused', async () => {
    const r = await resolveTargetAndBody(site, draft(content({ title: 'older' })), deps);
    assert.equal(r.ok, false); assert.match(r.error, /already exists/);
  });
  test('a prepared body is checked again: a valid one is used as is, a tampered one is refused', async () => {
    const good = JSON.stringify(sibling(), null, 2);
    const ok = await resolveTargetAndBody(site, { ...draft(), rendered_body: good, target_file_path: 'src/content/blog/x.json' }, deps);
    assert.equal(ok.ok, true); assert.equal(ok.contentFormat, 'json'); assert.equal(ok.body, good);
    for (const bad of [JSON.stringify(sibling({ body: '<script>x</script>' })), '---\ntitle: x\n---\nbody', JSON.stringify({ ...sibling(), extra: 1 })]) {
      const r = await resolveTargetAndBody(site, { ...draft(), rendered_body: bad, target_file_path: 'src/content/blog/x.json' }, deps);
      assert.equal(r.ok, false); assert.equal(r.reason, 'draft-not-ready'); assert.match(r.error, /nothing was written/i);
    }
  });
  test('readJsonSiblings skips files the site itself would reject', async () => {
    const got = await readJsonSiblings(site, { dir: 'src/content/blog', extension: '.json' }, { ...deps, noCache: true });
    assert.deepEqual(got.map((p) => p.slug).sort(), ['newer', 'older', 'ops']);
  });
  test('a .md target is untouched by all of this', async () => {
    const md = { ...site, url_file_map: { newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}' } } } };
    const r = await resolveTargetAndBody(md, { ...draft(), rendered_body: 'b', target_file_path: 'src/blog/x.md' }, deps);
    assert.equal(r.ok, true); assert.equal(r.contentFormat, 'markdown');
  });
});

describe('category is the generator\'s own validated pick', () => {
  test('content.categories[0] decides, even when the title says otherwise', () => {
    const r = renderJsonPost(content({ category: undefined, title: 'Booking tips for operations', categories: [{ title: 'Operations', slug: 'operations' }] }), {}, { posts: posts(), today: TODAY });
    assert.equal(r.ok, true); assert.equal(r.category, 'Operations');
  });
  test('a pick that is not one of the site\'s categories is refused, never created', () => {
    const r = renderJsonPost(content({ category: undefined, categories: [{ title: 'Astrology', slug: 'astrology' }] }), {}, { posts: posts(), today: TODAY });
    assert.equal(r.ok, false); assert.match(r.error, /not one of this site's existing blog categories/);
  });
});

import { marketplaceProblems, renderMarketplacePost, looksLikeMarketplace } from './marketplace-post.js';
describe('marketplace posts (src/content/blog shape)', () => {
  const m = (slug, over = {}) => ({ slug, ...parseJsonPost(JSON.stringify({ image: '/i.jpg', slug, title: 'Lash lift price', description: 'x'.repeat(130), h1: 'Lash lift', keyword: 'lash lift', category: 'Lashes', published: '2026-12-01', readMinutes: 3, answer: 'a'.repeat(70), intro: ['hi'], sections: [{ h2: 'H', body: ['b'] }], faq: [{ q: 'q', a: 'a' }, { q: 'q', a: 'a' }, { q: 'q', a: 'a' }], studios: [], related: [], sources: [], ...over })) });
  const siblings = [m('lash-a'), m('lash-b', { published: '2026-11-01' }), m('spa-a', { category: 'Spa' })];
  const draft = (over = {}) => ({ title: 'Lash lift aftercare', categories: [{ title: 'Lashes' }], quickAnswer: 'Keep lashes dry for a full day after a lash lift and avoid rubbing your eyes.', metaDescription: 'y'.repeat(130),
    sections: [{ heading: 'First day', body: 'One paragraph here.\n\nTwo here.\n\n- dry\n- gentle' }], faqItems: [{ question: 'a?', answer: 'b' }, { question: 'c?', answer: 'd' }, { question: 'e?', answer: 'f' }], ...over });
  test('shape is told apart, and siblings are parsed with the site\'s own rules', () => {
    assert.equal(siblings.every((p) => p.data && looksLikeMarketplace(p.data)), true);
    assert.equal(parseJsonPost(JSON.stringify({ ...siblings[0].data, title: 'x'.repeat(63) })), null); // an existing post that breaks the site's rules is not a model
  });
  test('writes a valid plain-text post; related = real same-category posts only; studios and sources stay empty', () => {
    const r = renderJsonPost(draft(), {}, { posts: siblings, slug: 'lash-aftercare', today: TODAY }); assert.equal(r.ok, true, r.error);
    const p = JSON.parse(r.body); assert.deepEqual(marketplaceProblems(p), []); assert.deepEqual(p.related, ['lash-a', 'lash-b']);
    assert.deepEqual([p.studios, p.sources], [[], []]); assert.deepEqual(p.sections[0].bullets, ['dry', 'gentle']); assert.equal(p.intro[0], 'One paragraph here.');
  });
  for (const [label, over, re] of [
    ['a table', { sections: [{ heading: 'P', body: '| a | b |\n|---|---|\n| 1 | 2 |' }] }, /table/],
    ['unknown category', { categories: [{ title: 'Astrology' }] }, /not one of this site's existing blog categories/],
    ['title over 62', { title: 'T'.repeat(63) }, /over 62/],
    ['description out of range', { metaDescription: 'short' }, /120 to 160/],
    ['fewer than 3 FAQ', { faqItems: [{ question: 'a?', answer: 'b' }] }, /at least 3/],
    ['a competitor name', { quickAnswer: 'Better than Fresha for any lash lift in Kathmandu today.' }, /competitor/],
  ]) test(`refuses ${label}`, () => { const r = renderJsonPost(draft(over), {}, { posts: siblings, slug: 'new-one', today: TODAY }); assert.equal(r.ok, false); assert.match(r.error, re); });
  test('an existing address is never replaced', () => assert.match(renderJsonPost(draft(), {}, { posts: siblings, slug: 'lash-a', today: TODAY }).error, /already exists/));
});
