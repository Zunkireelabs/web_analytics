import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRoster, rosterProblems, planClient } from './client-roster.js';

test('the shipped roster is valid and lists only known keys', () => {
  const r = loadRoster();
  assert.deepEqual(rosterProblems(r), []);
  const by = Object.fromEntries(r.clients.map((c) => [c.siteId, c]));
  assert.equal(by[8862].sitePolicy.ownerRules.keepLoadMore, true);   // Admizz keeps Load more
  assert.equal(by[8874].sitePolicy.ownerRules.stagingOnly, true);    // MOBILISE merges to staging only
  assert.deepEqual(by[1].sitePolicy, { keepTopics: ['companies in Nepal', 'company in Nepal'] }); // Zunkiree keeps its "top companies" subjects (owner, 2026-12-27)
  for (const id of [8864, 8871]) assert.equal(by[id].sitePolicy, undefined); // nobody else gets a rule by accident
  assert.deepEqual(Object.keys(by[8872].sitePolicy), ['audiences']); // Zennly: audiences only, no owner rule or gate override
  assert.deepEqual(by[8872].sitePolicy.audiences.map((a) => a.id), ['marketplace', 'business']);
});
test('Zennly: business section is /businesses with its own blog target; marketplace keeps the site target; generator is nextjs', () => {
  const z = loadRoster().clients.find((c) => c.siteId === 8872);
  const [market, biz] = [z.sitePolicy.audiences.find((a) => a.id === 'marketplace'), z.sitePolicy.audiences.find((a) => a.id === 'business')];
  assert.equal(biz.pathPrefix, '/businesses');
  const marketTarget = market.blogTarget;
  assert.deepEqual(biz.blogTarget, { dir: 'src/content/business-blog', extension: '.json', urlPattern: '/businesses/blog/{slug}', categoriesSource: { fromPosts: true } });
  assert.deepEqual(marketTarget, { dir: 'src/content/blog', extension: '.json', urlPattern: '/blogs/{slug}', categoriesSource: { fromPosts: true } });
  // Business posts are one JSON file each, found by the site by itself, and the publisher writes that format (implementers/lib/json-post.js): no hold.
  // The marketplace blog is no longer held: Zennly's main lists a post file by itself (scripts/generate-blog-index.mjs, run by prebuild), so the publisher only writes the one JSON file (implementers/lib/marketplace-post.js).
  assert.equal(biz.blogTarget.holdReason, undefined);
  assert.equal(market.blogTarget.holdReason, undefined);
  assert.equal(z.renderCapabilities.generator, 'nextjs');
});
test('validator rejects duplicates, missing names, unknown keys and bad policy', () => {
  const bad = { clients: [{ siteId: 5, name: 'A' }, { siteId: 5, name: '' }, { siteId: 6, name: 'B', extra: 1, sitePolicy: { gateModes: { designGate: 'loud' } }, renderCapabilities: { generator: 'x', foo: 1 }, siteRoot: { neverSayPhrases: [1], other: [] } }] };
  const p = rosterProblems(bad).join('\n');
  for (const m of ['listed twice', 'name is required', 'unknown key "extra"', 'mode must be', 'may only set', 'list of phrases', 'not a roster key']) assert.match(p, new RegExp(m));
  assert.equal(rosterProblems({}).length, 1);
});
test('7th client: a new entry plans onto an empty map with no code change', () => {
  const e = { siteId: 9001, name: 'New', sitePolicy: { schedule: { blogGapDays: 5 } }, siteRoot: { visibleClaimBans: ['best'] } };
  assert.deepEqual(rosterProblems({ clients: [e] }), []);
  const { next, changes } = planClient(e, {});
  assert.deepEqual(next, { sitePolicy: { schedule: { blogGapDays: 5 } }, siteRoot: { visibleClaimBans: ['best'] } });
  assert.deepEqual(changes, ['sitePolicy', 'siteRoot.visibleClaimBans']);
});
test('planClient is idempotent, preserves every other key, and never overwrites a person-set generator', () => {
  const cur = { _rev: 4, pages: { '/a': 1 }, siteRoot: { designProfile: { x: 1 }, neverSayPhrases: ['old'] }, renderCapabilities: { generator: 'nextjs', extensions: { '.md': {} } } };
  const e = { siteId: 1, name: 'Z', renderCapabilities: { generator: 'eleventy' }, sitePolicy: { ownerRules: { stagingOnly: true } } };
  const a = planClient(e, cur);
  assert.equal(a.next.renderCapabilities.generator, 'nextjs');
  assert.equal(a.conflicts.length, 1);
  assert.deepEqual(a.next.pages, cur.pages); assert.equal(a.next._rev, 4); assert.deepEqual(a.next.siteRoot, cur.siteRoot);
  assert.deepEqual(planClient(e, a.next).changes, []);
  assert.deepEqual(cur.sitePolicy, undefined); // input not mutated
});
test('a generator gap is filled and keeps the existing capability keys', () => {
  const { next } = planClient({ siteId: 1, name: 'Z', renderCapabilities: { generator: 'eleventy' } }, { renderCapabilities: { extensions: { '.md': { markdown: true } } } });
  assert.deepEqual(next.renderCapabilities, { extensions: { '.md': { markdown: true } }, generator: 'eleventy' });
});

test('trustedSourceDomains: merged into an existing blog target only, idempotent, validated', () => {
  const e = { siteId: 1, name: 'X', trustedSourceDomains: ['canada.ca', 'ucas.com'] };
  assert.deepEqual(planClient(e, {}).changes, []); // no blog target: nothing is created
  const cur = { newContentTargets: { 'blog-outline': { dir: 'a', trustedSourceDomains: ['ucas.com'] } } };
  const a = planClient(e, cur);
  assert.deepEqual(a.next.newContentTargets['blog-outline'].trustedSourceDomains, ['ucas.com', 'canada.ca']);
  assert.deepEqual(planClient(e, a.next).changes, []);
  assert.match(rosterProblems({ clients: [{ ...e, trustedSourceDomains: ['https://bad'] }] }).join(), /bare host names/);
});

test('a stored policy with the same content in a different key order is no change', () => {
  const entry = { siteId: 1, name: 'X', sitePolicy: { b: 1, a: { y: 2, x: [{ q: 1, p: 2 }] } } };
  assert.equal(planClient(entry, { sitePolicy: { a: { x: [{ p: 2, q: 1 }], y: 2 }, b: 1 } }).next, null);
});
