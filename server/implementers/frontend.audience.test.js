import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { apply, preview, resolveTargetAndBody } from './frontend.js';

// The publisher's own audience check (lib/audience-fit.js publishTargetFor), reached WITHOUT the Quality Gate: it must refuse by itself, before any GitHub call.
// A refused draft touches nothing, so these run with no network and no database; a call that did reach GitHub would fail the test by throwing.
const roster = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url), 'utf8'));
const noTargets = (p) => ({ ...p, audiences: p.audiences.map(({ blogTarget, ...a }) => a) }); // these suites build their own blog targets; the roster's real Zennly one is asserted in client-roster.test.js
const policy = noTargets(roster.clients.find((c) => c.siteId === 8872).sitePolicy);
const MARKET_T = { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}' };
const BIZ_T = { dir: 'src/business/blog', extension: '.md', urlPattern: '/businesses/blog/{slug}' };
const site = (targets) => ({ id: 1, repo_owner: 'acme', repo_name: 'web', url_file_map: { sitePolicy: { ...policy, audiences: policy.audiences.map((a) => (targets[a.id] ? { ...a, blogTarget: targets[a.id] } : a)) }, newContentTargets: { 'blog-outline': MARKET_T } } });
const draft = (audience, extra = {}) => ({ id: 9, action_type: 'blog-outline', content: { title: 'How to cut no-shows', ...(audience ? { audience: { id: audience } } : {}) }, ...extra });

describe('the publisher refuses on its own', () => {
  for (const [label, s, d, reason] of [
    ['no audience stamp', site({ business: BIZ_T }), draft(null), 'audience-unstamped'],
    ['an audience the site does not have', site({ business: BIZ_T }), draft('retired'), 'audience-unresolved'],
    ['a business post when the business reader has no target (it would land in /blog)', site({}), draft('business'), 'audience-wrong-destination'],
    ['a marketplace post whose target is in /businesses', site({ marketplace: { ...MARKET_T, urlPattern: '/businesses/blog/{slug}' } }), draft('marketplace'), 'audience-wrong-destination'],
    ['a business target with no usable address', site({ business: { dir: 'src/business/blog', extension: '.md', urlPattern: '/businesses/blog/' } }), draft('business'), 'audience-destination-unknown'],
  ]) {
    test(`${label}: resolveTargetAndBody, preview and apply all refuse, even with a prepared body`, async () => {
      const prepared = { ...d, rendered_body: '---\ntitle: x\n---\nbody', target_file_path: 'src/business/blog/x.md' };
      for (const dd of [d, prepared]) {
        for (const r of [await resolveTargetAndBody(s, dd), await preview(s, dd), await apply(s, dd)]) { assert.equal(r.ok, false); assert.equal(r.reason, reason); assert.match(r.error, /Nothing was written/); }
      }
    });
  }

  test('a prepared file outside the reader\'s own folder is refused; inside it, it is used as is', async () => {
    const s = site({ business: BIZ_T });
    const bad = await resolveTargetAndBody(s, draft('business', { rendered_body: 'b', target_file_path: 'src/blog/x.md' }));
    assert.equal(bad.ok, false); assert.equal(bad.reason, 'audience-wrong-destination');
    const good = await resolveTargetAndBody(s, draft('business', { rendered_body: 'b', target_file_path: 'src/business/blog/x.md' }));
    assert.equal(good.ok, true); assert.equal(good.filePath, 'src/business/blog/x.md');
    // a folder that merely starts with the same letters is not inside it
    assert.equal((await resolveTargetAndBody(s, draft('business', { rendered_body: 'b', target_file_path: 'src/business/blog-old/x.md' }))).ok, false);
  });

  test('a client with no audiences, and any other action type, is not affected', async () => {
    const plain = { id: 2, url_file_map: { newContentTargets: { 'blog-outline': MARKET_T } } };
    const r = await resolveTargetAndBody(plain, { action_type: 'blog-outline', rendered_body: 'b', target_file_path: 'src/blog/x.md', content: {} });
    assert.equal(r.ok, true);
    const other = await resolveTargetAndBody(site({}), { action_type: 'privacy-policy', rendered_body: 'b', target_file_path: 'src/pages/p.njk', content: {} });
    assert.equal(other.ok, true);
  });
});

describe('Zennly as the roster really configures it: both blogs publish JSON', () => {
  const real = roster.clients.find((c) => c.siteId === 8872).sitePolicy;
  const zennly = { id: 8872, repo_owner: 'acme', repo_name: 'web', url_file_map: { sitePolicy: real, newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: '/blogs/{slug}' } } } };
  // The marketplace blog is no longer held: Zennly's main lists a post file by itself (scripts/generate-blog-index.mjs), so one JSON file is all the publisher writes.
  const market = { image: '/images/a.jpg', slug: 'x', title: 'Hot stone massage in Kathmandu', description: 'Hot stone massage in Kathmandu: what the treatment involves, how long it lasts and what spas list for it. Compare options and book online.', h1: 'Hot stone massage in Kathmandu', keyword: 'hot stone massage kathmandu', category: 'Massage', published: '2026-12-18', readMinutes: 3, answer: 'A hot stone massage uses warmed stones on your back and legs, usually for sixty to ninety minutes.', intro: ['Warm stones are used with oil.'], sections: [{ h2: 'What it involves', body: ['Warm stones are placed along the back.'] }], faq: [{ q: 'Is it painful?', a: 'No.' }, { q: 'How long?', a: 'About 90 minutes.' }, { q: 'Can I book online?', a: 'Yes.' }], studios: [], related: [], sources: [] };
  test('marketplace: a valid prepared JSON post in its own folder is used as JSON; one in the business folder is refused', async () => {
    const d = draft('marketplace');
    const ok = await resolveTargetAndBody(zennly, { ...d, rendered_body: JSON.stringify(market), target_file_path: 'src/content/blog/x.json' });
    assert.equal(ok.ok, true); assert.equal(ok.contentFormat, 'json'); assert.equal(ok.filePath, 'src/content/blog/x.json');
    const wrong = await resolveTargetAndBody(zennly, { ...d, rendered_body: JSON.stringify(market), target_file_path: 'src/content/business-blog/x.json' });
    assert.equal(wrong.ok, false); assert.equal(wrong.reason, 'audience-wrong-destination');
  });
  const post = { title: 'x', h1: 'x', description: 'd', published: '2026-12-18', updated: '2026-12-18', category: 'Booking', categoryAnchor: 'booking', readTime: '1 min read', subtitle: 's', excerpt: 'e', image: '/a.png', imageAlt: 'a', sidebarCta: { heading: 'h', text: 't' }, bottomCta: { heading: 'h', text: 't' }, body: '<p>x</p>', faq: [], related: [] };
  test('business: a valid prepared JSON post in its own folder is used as JSON; an invalid one, or one in the wrong folder, is refused', async () => {
    const d = draft('business');
    const ok = await resolveTargetAndBody(zennly, { ...d, rendered_body: JSON.stringify(post), target_file_path: 'src/content/business-blog/x.json' });
    assert.equal(ok.ok, true); assert.equal(ok.contentFormat, 'json'); assert.equal(ok.filePath, 'src/content/business-blog/x.json');
    const bad = await resolveTargetAndBody(zennly, { ...d, rendered_body: JSON.stringify({ ...post, body: '<script>x</script>' }), target_file_path: 'src/content/business-blog/x.json' });
    assert.equal(bad.ok, false); assert.equal(bad.reason, 'draft-not-ready');
    const wrong = await resolveTargetAndBody(zennly, { ...d, rendered_body: JSON.stringify(post), target_file_path: 'src/content/blog/x.json' });
    assert.equal(wrong.ok, false); assert.equal(wrong.reason, 'audience-wrong-destination');
  });
});
