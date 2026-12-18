import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { destinationIssue, blogTargetFor, siteForAudience, publishTargetFor, audienceGateMode, findAudienceIssues } from './audience-fit.js';
import { policyProblems, gateModeFor } from './site-policy.js';

const roster = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url), 'utf8'));
const noTargets = (p) => ({ ...p, audiences: p.audiences.map(({ blogTarget, ...a }) => a) }); // these suites build their own blog targets; the roster's real Zennly one is asserted in client-roster.test.js
const policy = noTargets(roster.clients.find((c) => c.siteId === 8872).sitePolicy);
const MARKET_T = { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}' };
const BIZ_T = { dir: 'src/business/blog', extension: '.md', urlPattern: '/businesses/blog/{slug}' };
// Per-audience targets are layered on the roster's real audiences, never copied from it.
const withTargets = (targets = { business: BIZ_T }, base = MARKET_T) => ({
  id: 1,
  url_file_map: { sitePolicy: { ...policy, audiences: policy.audiences.map((a) => (targets[a.id] ? { ...a, blogTarget: targets[a.id] } : a)) }, newContentTargets: base ? { 'blog-outline': base } : {} },
});
const draft = (id, extra = {}) => ({ action_type: 'blog-outline', content: { title: 'T', audience: id ? { id } : undefined }, ...extra });

describe('per-audience blog targets', () => {
  test('each audience resolves to its own target; one without keeps the site target', () => {
    const s = withTargets();
    const a = (id) => s.url_file_map.sitePolicy.audiences.find((x) => x.id === id);
    assert.equal(blogTargetFor(s, a('business')).dir, 'src/business/blog');
    assert.equal(blogTargetFor(s, a('marketplace')).dir, 'src/blog');
    assert.equal(blogTargetFor(s, a('business')).extension, '.md'); // laid OVER the site target: unspecified keys are inherited
  });
  test('the business reader can ship once it has its own target, and the marketplace reader still ships on the site target', () => {
    const s = withTargets();
    assert.equal(destinationIssue(s, 'business'), null);
    assert.equal(destinationIssue(s, 'marketplace'), null);
  });
  test('a business target outside /businesses, or pointing into the other reader, is refused', () => {
    assert.equal(destinationIssue(withTargets({ business: { ...BIZ_T, urlPattern: '/blog/{slug}' } }), 'business').patternId, 'audience-wrong-destination');
    assert.equal(destinationIssue(withTargets({ marketplace: { ...MARKET_T, urlPattern: '/businesses/blog/{slug}' } }), 'marketplace').patternId, 'audience-wrong-destination');
  });
  test('missing or malformed destinations fail closed for a reader with its own section', () => {
    assert.equal(destinationIssue(withTargets({ business: { dir: 'src/business/blog', extension: '.md' } }), 'business').patternId, 'audience-wrong-destination'); // no address of its own inherits the site's /blog, the other reader's section
    assert.equal(destinationIssue(withTargets({ business: { ...BIZ_T, urlPattern: '/businesses/blog/' } }), 'business').patternId, 'audience-destination-unknown');
    assert.equal(destinationIssue(withTargets({ business: { ...BIZ_T, urlPattern: '/businesses/../blog/{slug}' } }), 'business').patternId, 'audience-destination-unknown');
    assert.equal(destinationIssue(withTargets({}, null), 'business').patternId, 'audience-destination-unknown');
  });
  test('two readers writing into one folder under different addresses is ambiguous, for both', () => {
    const s = withTargets({ business: { ...BIZ_T, dir: 'src/blog' } });
    assert.equal(destinationIssue(s, 'business').patternId, 'audience-destination-ambiguous');
    assert.equal(destinationIssue(s, 'marketplace').patternId, 'audience-destination-ambiguous');
  });
  test('siteForAudience changes only the blog target, only for an audience that has one', () => {
    const s = withTargets();
    assert.equal(siteForAudience(s, 'business').url_file_map.newContentTargets['blog-outline'].dir, 'src/business/blog');
    assert.equal(s.url_file_map.newContentTargets['blog-outline'].dir, 'src/blog'); // input not mutated
    assert.equal(siteForAudience(s, 'marketplace'), s);
  });
});

describe('publishTargetFor (what the publisher enforces)', () => {
  test('a valid stamp gets its own site; the others are refused with a reason and no site', () => {
    const s = withTargets();
    assert.equal(publishTargetFor(s, draft('business')).site.url_file_map.newContentTargets['blog-outline'].dir, 'src/business/blog');
    assert.equal(publishTargetFor(s, draft(null)).refusal.reason, 'audience-unstamped');
    assert.equal(publishTargetFor(s, draft('retired')).refusal.reason, 'audience-unresolved');
    assert.equal(publishTargetFor(withTargets({}), draft('business')).refusal.reason, 'audience-wrong-destination');
    // no address of its own: it inherits the site's /blog address, which is the other reader's section, so it is refused as that
    assert.equal(publishTargetFor(withTargets({ business: { dir: 'x', extension: '.md' } }), draft('business')).refusal.reason, 'audience-wrong-destination');
    for (const r of [publishTargetFor(s, draft(null)), publishTargetFor(withTargets({}), draft('business'))]) assert.equal(r.site, undefined);
  });
  test('no other site or action type is touched', () => {
    const one = { url_file_map: { sitePolicy: { audiences: [{ id: 'a', who: 'x' }] }, newContentTargets: { 'blog-outline': MARKET_T } } };
    const plain = { url_file_map: { newContentTargets: { 'blog-outline': MARKET_T } } };
    for (const s of [one, plain, {}, null]) assert.equal(publishTargetFor(s, draft(null)).site, s);
    const s = withTargets({});
    assert.equal(publishTargetFor(s, { action_type: 'meta-title', content: {} }).site, s);
    for (const c of roster.clients.filter((c) => c.siteId !== 8872)) {
      const site = { id: c.siteId, url_file_map: { sitePolicy: c.sitePolicy, newContentTargets: { 'blog-outline': MARKET_T } } };
      assert.equal(publishTargetFor(site, draft(null)).site, site, c.name);
    }
  });
});

describe('enforcement cannot be relaxed by accident', () => {
  const prod = { NODE_ENV: 'production' };
  test('production ignores a global log/off and stays enforce', () => {
    assert.equal(audienceGateMode(null, { ...prod, AUDIENCE_GATE: 'log' }), 'enforce');
    assert.equal(audienceGateMode(null, { ...prod, AUDIENCE_GATE: 'off' }), 'enforce');
    assert.equal(audienceGateMode(null, { ...prod, AUDIENCE_GATE: 'typo' }), 'enforce');
    assert.equal(audienceGateMode(null, { ...prod }), 'enforce');
  });
  test('outside production the switch still works (local testing)', () => {
    assert.equal(audienceGateMode(null, { AUDIENCE_GATE: 'log' }), 'log');
    assert.equal(audienceGateMode(null, { AUDIENCE_GATE: 'off' }), 'off');
  });
  test('a relaxed mode is only ever a reviewed per-site policy value', () => {
    const site = { url_file_map: { sitePolicy: { gateModes: { audience: 'log' } } } };
    assert.equal(audienceGateMode(site, { ...prod, AUDIENCE_GATE: 'enforce' }), 'log');
    assert.equal(gateModeFor(site, 'audience', 'enforce'), 'log');
    assert.deepEqual(policyProblems({ gateModes: { audience: 'sometimes' } }), ['gate "audience": mode must be one of off/log/enforce']);
  });
  test('log and off soften the wording checks only; stamp and destination still block', () => {
    const wrongWords = 'Reduce no-shows and manage your staff and your clients with booking software, list your business.';
    const c = { title: 'T', sections: [{ heading: 'h', body: wrongWords }], audience: { id: 'marketplace' } };
    const s = withTargets();
    for (const mode of ['log', 'off']) {
      assert.ok(findAudienceIssues('blog-outline', c, s, { mode }).every((i) => i.blocking === false), mode);
      assert.ok(findAudienceIssues('blog-outline', { ...c, audience: { id: 'retired' } }, s, { mode })[0].blocking, `${mode}: unknown stamp`);
      assert.ok(findAudienceIssues('blog-outline', { ...c, audience: { id: 'business' } }, withTargets({}), { mode }).some((i) => i.patternId === 'audience-wrong-destination' && i.blocking), `${mode}: destination`);
    }
    assert.deepEqual(findAudienceIssues('blog-outline', c, s, { mode: 'off' }), []);
  });
});

describe('policy validation of blogTarget', () => {
  const ok = (bt) => policyProblems({ audiences: policy.audiences.map((a) => (a.id === 'business' ? { ...a, blogTarget: bt } : a)) });
  test('the real roster policy and a well-formed target pass', () => { assert.deepEqual(policyProblems(policy), []); assert.deepEqual(ok(BIZ_T), []); });
  test('bad targets are listed', () => {
    assert.match(ok({ urlPattern: '/businesses/blog/{slug}' }).join(), /dir is required/);
    assert.match(ok({ dir: 'a' }).join(), /urlPattern is required/);
    assert.match(ok({ dir: 'a', urlPattern: '/blog/{slug}' }).join(), /outside this audience's section/);
    assert.match(ok('x').join(), /must be an object/);
    assert.match(policyProblems({ audiences: policy.audiences.map((a) => (a.id === 'marketplace' ? { ...a, blogTarget: { dir: 'a', urlPattern: '/businesses/blog/{slug}' } } : a)) }).join(), /"business" audience's section/);
  });
});

test('holdReason: a target that says it cannot be written yet is refused by the publisher, and must be a real sentence', async () => {
  const { policyProblems } = await import('./site-policy.js');
  const aud = (bt) => ({ audiences: [{ id: 'a', label: 'A', who: 'x', goal: 'y' }, { id: 'b', label: 'B', pathPrefix: '/b', who: 'x', goal: 'y', blogTarget: bt }] });
  assert.deepEqual(policyProblems(aud({ dir: 'd', urlPattern: '/b/blog/{slug}', holdReason: 'Not yet.' })), []);
  assert.match(policyProblems(aud({ dir: 'd', urlPattern: '/b/blog/{slug}', holdReason: ' ' })).join(), /holdReason/);
  const site = { url_file_map: { sitePolicy: aud({ dir: 'd', urlPattern: '/b/blog/{slug}', holdReason: 'Not yet.' }), newContentTargets: { 'blog-outline': { dir: 'x', extension: '.md', urlPattern: '/blog/{slug}' } } } };
  const r = publishTargetFor(site, { action_type: 'blog-outline', content: { audience: { id: 'b' } } });
  assert.equal(r.refusal.reason, 'audience-publishing-unsupported'); assert.match(r.refusal.error, /Not yet\. Nothing was written/);
  assert.ok(publishTargetFor(site, { action_type: 'blog-outline', content: { audience: { id: 'a' } } }).site); // the other audience is untouched
});
