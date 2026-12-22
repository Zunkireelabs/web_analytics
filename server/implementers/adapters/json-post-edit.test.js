import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { resolveAdapter } from '../lib/url-file-map.js';
import { jsonPostConfigFor } from '../lib/json-post-target.js';
import { resolveFaqRenderMode } from '../lib/faq-render-mode.js';
import { computeChange, editPost, verifyEdit, meta } from './json-post-edit.js';

const cta = (h) => ({ heading: h, text: 'Book a demo.' });
const post = (over = {}) => ({
  title: 'Multi-location booking | Zennly', h1: 'Multi-location booking', description: 'About booking.', published: '2026-11-01', updated: '2026-11-02', category: 'Booking', categoryAnchor: 'booking',
  readTime: '4 min read', subtitle: 'Sub.', excerpt: 'Excerpt.', image: '/assets/a.png', imageAlt: 'Alt', sidebarCta: cta('Ready?'), bottomCta: cta('Ready?'),
  body: '<h2>Why</h2>\n<p>Hello <a href="/x">x</a></p>', faq: [{ question: 'Is it fast?', answer: 'Yes.' }], related: [{ url: '/pricing', label: 'Pricing' }], ...over,
});
const raw = (p) => `${JSON.stringify(p, null, 2)}\n`;
const site = { id: 8872, url_file_map: {
  newContentTargets: { 'blog-outline': { dir: 'src/content/blog', extension: '.json', urlPattern: '/blog/{slug}', holdReason: 'hand-written imports' } },
  sitePolicy: { audiences: [{ id: 'business', pathPrefix: '/businesses', blogTarget: { dir: 'src/content/business-blog', extension: '.json', urlPattern: '/businesses/blog/{slug}', holdReason: undefined } }] },
  pages: { '/businesses/blog/multi-location-booking-software': { file: 'src/app/businesses/blog/multi-location-booking-software/page.tsx' } },
} };
const PAGE = 'https://zennly.io/businesses/blog/multi-location-booking-software';
const files = (map) => async (_s, path) => (path in map ? { content: map[path] } : null);
const FILE = 'src/content/business-blog/multi-location-booking-software.json';
const draft = (action_type, content) => ({ action_type, content: { page: PAGE, ...content } });
const run = (d, p = post()) => computeChange(site, d, files({ [FILE]: raw(p) }), 'main', new Date('2026-12-22T00:00:00Z'));

describe('finding the post file from the blog settings', () => {
  test('a business blog address resolves, with or without a trailing slash, for every edit type', () => {
    for (const t of ['meta-title', 'faq', 'expand-content', 'qa-content', 'internal-links']) assert.equal(resolveAdapter(site, PAGE + '/', t).filePath, FILE);
  });
  test('other addresses and other action types do not', () => {
    assert.equal(jsonPostConfigFor(site, 'https://zennly.io/providers/sami'), null);
    assert.equal(jsonPostConfigFor(site, 'https://zennly.io/businesses/blog'), null);
    assert.equal(resolveAdapter(site, PAGE, 'schema'), null);
  });
  test('a target on hold (marketplace) is never edited, and an explicit map adapter still wins', () => {
    assert.equal(jsonPostConfigFor(site, 'https://zennly.io/blog/some-post'), null);
    const own = { id: 'data-array-content' };
    const s = { ...site, url_file_map: { ...site.url_file_map, pages: { '/businesses/blog/multi-location-booking-software': { adapters: { faq: own } } } } };
    assert.equal(resolveAdapter(s, PAGE, 'faq'), own);
  });
  test('a FAQ on such a post is visible by construction', async () => {
    assert.equal((await resolveFaqRenderMode(site, draft('faq', {}), { fetchFile: async () => null })).mode, 'visible');
  });
});

describe('editing', () => {
  test('meta-title keeps the brand suffix, changes only title+description (+updated)', async () => {
    const r = await run(draft('meta-title', { selectedTitle: 'Multi-location salon booking software', metaDescription: 'Run every branch from one calendar.' }));
    assert.equal(r.ok, true, r.error);
    const next = JSON.parse(r.newContent);
    assert.equal(next.title, 'Multi-location salon booking software | Zennly');
    assert.equal(next.description, 'Run every branch from one calendar.');
    assert.equal(next.updated, '2026-12-22'); assert.equal(next.h1, 'Multi-location booking'); assert.equal(next.body, post().body);
  });
  test('meta-title with no selected title, or nothing new, is not written', async () => {
    assert.equal((await run(draft('meta-title', {}))).reason, 'draft-not-ready');
    assert.equal((await run(draft('meta-title', { selectedTitle: 'Multi-location booking | Zennly' }))).reason, 'already-satisfied');
  });
  test('faq appends only new questions', async () => {
    const r = await run(draft('faq', { items: [{ question: 'Is it fast?', answer: 'Dup.' }, { question: 'Does it sync?', answer: 'Yes, live.' }] }));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(JSON.parse(r.newContent).faq.map((f) => f.question), ['Is it fast?', 'Does it sync?']);
    assert.equal((await run(draft('faq', { items: [{ question: 'is it fast', answer: 'x' }] }))).reason, 'already-satisfied');
  });
  test('expand-content appends sections after the body, skipping a heading already there', async () => {
    const r = await run(draft('expand-content', { sections: [{ heading: 'Why', body: 'dup' }, { heading: 'Staff rotas', body: 'Plan **shifts** per branch.' }] }));
    assert.equal(r.ok, true, r.error);
    const body = JSON.parse(r.newContent).body;
    assert.ok(body.startsWith(post().body)); assert.match(body, /<h2>Staff rotas<\/h2>\n<p>Plan <strong>shifts<\/strong> per branch\.<\/p>$/); assert.equal((body.match(/<h2>Why<\/h2>/g) || []).length, 1);
  });
  test('qa-content adds question headings; markup the site cannot show is refused', async () => {
    const r = await run(draft('qa-content', { items: [{ question: 'Can branches share clients?', answer: 'Yes.' }] }));
    assert.equal(r.ok, true, r.error); assert.match(JSON.parse(r.newContent).body, /<h2>Can branches share clients\?<\/h2>/);
    assert.equal((await run(draft('expand-content', { sections: [{ heading: 'T', body: '| a | b |\n|---|---|\n| 1 | 2 |' }] }))).reason, 'draft-not-ready');
  });
  test('internal-links appends site paths to related, never duplicates, itself or an external address', async () => {
    const r = await run(draft('internal-links', { suggestions: [
      { targetUrl: 'https://zennly.io/pricing/', anchorText: 'Pricing again' }, { targetUrl: PAGE, anchorText: 'self' },
      { targetUrl: 'https://zennly.io/features/rotas', anchorText: 'Staff rotas' }, { targetUrl: 'https://other.test//evil', anchorText: 'x' }] }));
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(JSON.parse(r.newContent).related, [{ url: '/pricing', label: 'Pricing' }, { url: '/features/rotas', label: 'Staff rotas' }]);
  });
});

describe('refusals', () => {
  test('a post that does not exist is never created', async () => {
    const r = await computeChange(site, draft('faq', { items: [{ question: 'Q?', answer: 'A.' }] }), files({}), 'main');
    assert.equal(r.ok, false); assert.equal(r.reason, 'target-not-identified');
  });
  test('a file not in the standard layout is not reformatted', async () => {
    const r = await computeChange(site, draft('faq', { items: [{ question: 'Q?', answer: 'A.' }] }), files({ [FILE]: JSON.stringify(post()) }), 'main');
    assert.equal(r.reason, 'no-insertion-marker');
  });
  test('an edit that would leave the post failing the site rules (description over 160 is skipped; bad body is refused)', async () => {
    const r = await run(draft('meta-title', { selectedTitle: 'New title', metaDescription: 'x'.repeat(200) }));
    assert.equal(r.ok, true); assert.equal(JSON.parse(r.newContent).description, 'About booking.');
    assert.equal((await run(draft('faq', { items: [{ question: 'Q?', answer: 'A.' }] }), post({ body: '<script>x</script>' }))).ok, false);
  });
  test('the proof catches a change outside the edited fields', () => {
    assert.equal(verifyEdit(raw(post()), raw(post({ h1: 'Other' })), ['title']).ok, false);
    assert.equal(verifyEdit(raw(post()), raw(post({ title: 'x' })), ['title']).ok, true);
  });
  test('an unsupported action', () => { assert.equal(editPost(post(), { action_type: 'schema', content: {} }).reason, 'unsupported-action'); assert.equal(meta.id, 'json-post-edit'); });
});
