import test from 'node:test';
import assert from 'node:assert/strict';
import { gateModeFor, blogGapDaysFor, ownerRulesFor, policyProblems } from './site-policy.js';

const site = (sitePolicy, extra = {}) => ({ url_file_map: { sitePolicy }, ...extra });

test('a site with no policy gets exactly the fallbacks (defaults unchanged)', () => {
  for (const s of [null, {}, { url_file_map: null }, { url_file_map: { sitePolicy: [] } }]) {
    assert.equal(gateModeFor(s, 'designProtection', 'log'), 'log');
    assert.equal(blogGapDaysFor(s, 3), 3);
    assert.deepEqual(ownerRulesFor(s), { keepLoadMore: false, stagingOnly: false });
  }
});
test('gate mode: site override wins, bad mode or unknown gate is ignored', () => {
  assert.equal(gateModeFor(site({ gateModes: { designProtection: 'enforce' } }), 'designProtection', 'log'), 'enforce');
  assert.equal(gateModeFor(site({ gateModes: { designProtection: 'ENFORCE' } }), 'designProtection', 'log'), 'enforce');
  assert.equal(gateModeFor(site({ gateModes: { designProtection: 'loud' } }), 'designProtection', 'log'), 'log');
  assert.equal(gateModeFor(site({ gateModes: { nope: 'off' } }), 'nope', 'log'), 'log');
  assert.equal(gateModeFor(site({ gateModes: { designGate: 'off' } }), 'designProtection', 'log'), 'log');
});
test('blog gap: policy, then column, then default; out-of-range ignored', () => {
  assert.equal(blogGapDaysFor(site({ schedule: { blogGapDays: 7 } }, { blog_min_gap_days: 2 }), 3), 7);
  assert.equal(blogGapDaysFor(site({}, { blog_min_gap_days: 2 }), 3), 2);
  assert.equal(blogGapDaysFor(site({ schedule: { blogGapDays: 0 } }), 3), 3);
  assert.equal(blogGapDaysFor(site({ schedule: { blogGapDays: 99 } }), 3), 3);
});
test('owner rules only when exactly true; cross-client isolation', () => {
  const admizz = site({ ownerRules: { keepLoadMore: true } });
  const other = site({});
  assert.equal(ownerRulesFor(admizz).keepLoadMore, true);
  assert.equal(ownerRulesFor(admizz).stagingOnly, false);
  assert.equal(ownerRulesFor(other).keepLoadMore, false);
  assert.equal(ownerRulesFor(site({ ownerRules: { stagingOnly: 'yes' } })).stagingOnly, false);
});
test('policyProblems', () => {
  assert.deepEqual(policyProblems(undefined), []);
  assert.deepEqual(policyProblems({ gateModes: { designGate: 'log' }, schedule: { blogGapDays: 5 }, ownerRules: { stagingOnly: true } }), []);
  assert.equal(policyProblems({ gateModes: { x: 'log' } }).length, 1);
  assert.equal(policyProblems({ gateModes: { designGate: 'x' } }).length, 1);
  assert.equal(policyProblems({ schedule: { blogGapDays: 0 } }).length, 1);
  assert.equal(policyProblems({ ownerRules: { y: true }, extra: 1 }).length, 2);
});

const zennly = { url_file_map: { sitePolicy: { audiences: [
  { id: 'marketplace', label: 'Marketplace', who: 'customers who book', goal: 'book' },
  { id: 'business', label: 'Business', pathPrefix: '/business/', who: 'business owners', goal: 'join', voice: 'commercial' },
] } } };

test('audiences: the section of the site decides the audience; the default covers everything else', async () => {
  const { audienceForPath, audiencesFor } = await import('./site-policy.js');
  assert.equal(audiencesFor(zennly).length, 2);
  for (const p of ['/business', '/business/', '/business/blog/how-to-list', 'https://x.io/business/pricing?a=1']) assert.equal(audienceForPath(zennly, p.replace(/^https?:\/\/[^/]+/, '')).id, 'business', p);
  for (const p of ['/', '/blog/book-a-haircut', '/businesses-near-me', '/businessx']) assert.equal(audienceForPath(zennly, p).id, 'marketplace', p);
});

test('audiences: a site without them is untouched (no note, no audience); other sites never inherit them', async () => {
  const { audienceForPath, audienceNoteFor } = await import('./site-policy.js');
  for (const s of [null, {}, site({ ownerRules: { keepLoadMore: true } }), site({ audiences: [{ id: 'a', who: 'x' }] })]) { assert.equal(audienceNoteFor(s), ''); }
  assert.equal(audienceForPath({}, '/business'), null);
});

test('audience note tells the agent both audiences and to never mix them', async () => {
  const { audienceNoteFor } = await import('./site-policy.js');
  const n = audienceNoteFor(zennly);
  assert.match(n, /Marketplace \(everything else on the site\): written for customers who book/);
  assert.match(n, /Business \(the \/business section\): written for business owners/);
  assert.match(n, /Never write business-owner material for the customer audience/);
});

test('audiences validation: required fields, duplicates, one default only, unknown keys', async () => {
  const { policyProblems } = await import('./site-policy.js');
  assert.deepEqual(policyProblems(zennly.url_file_map.sitePolicy), []);
  const bad = policyProblems({ audiences: [{ id: 'a', who: 'x' }, { id: 'a', who: 'y', color: 'red' }, { id: 'c' }, { id: 'd', who: 'z', pathPrefix: '/' }] });
  for (const re of [/listed twice/, /unknown key "color"/, /who .* is required/, /only one may be the default/, /real path/]) assert.ok(bad.some((m) => re.test(m)), String(re));
});

test('the audience note reaches the shared business-context prompt on every path; absent it, the prompt is exactly as before', async () => {
  const { businessContextPrompt } = await import('./tenant-context.js');
  const { audienceNoteFor } = await import('./site-policy.js');
  const audienceNote = audienceNoteFor(zennly);
  assert.match(businessContextPrompt({ status: 'canonical', state: 'confirmed', description: 'Zennly is a marketplace.', audienceNote }), /About this company: Zennly is a marketplace\..*serves 2 different audiences/s);
  assert.match(businessContextPrompt({ status: 'none', audienceNote }), /serves 2 different audiences/);
  assert.match(businessContextPrompt({ status: 'none', siblingNote: 'sib', audienceNote }), /^sib.*serves 2 different audiences/s);
  assert.equal(businessContextPrompt({ status: 'none' }), '');
  assert.equal(businessContextPrompt({ status: 'canonical', state: 'confirmed', description: 'D.' }), 'About this company: D.');
});
