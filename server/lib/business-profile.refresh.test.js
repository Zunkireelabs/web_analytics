import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mergeDetected, normalizeProfile, applyReview, dismissalKey } from './business-profile.js';
import { refreshAllBusinessProfiles, profileRefreshExcluded } from './business-intelligence.js';
import { reviewProfile } from './business-profile-service.js';

const ev = [{ source: 'page', ref: 'u', summary: 's', quote: 'q' }];
const prof = (fields) => normalizeProfile({ fields });
const f = (value, status = 'detected') => ({ value, status, confidence: 'high', evidence: ev });
const confirmed = (value) => ({ value, status: 'confirmed', confidence: 'high', evidence: ev, verifiedAt: '2026-12-01T00:00:00Z', verifiedBy: 1 });
const NOW = new Date('2026-12-14T00:00:00Z');

describe('mergeDetected: confirmed fields', () => {
  test('a confirmed field is never changed; a differing finding becomes pending', () => {
    const r = mergeDetected(prof({ description: confirmed('We sell SEO software.') }), prof({ description: f('We are a bakery.') }), { now: NOW });
    assert.equal(r.profile.fields.description.value, 'We sell SEO software.');
    assert.equal(r.profile.fields.description.status, 'confirmed');
    assert.equal(r.pending.length, 1); assert.equal(r.pending[0].proposed, 'We are a bakery.');
  });
  test('two identical runs produce no change and the same pending', () => {
    const cur = prof({ description: confirmed('A') });
    const det = prof({ description: f('B') });
    const a = mergeDetected(cur, det, { now: NOW });
    const b = mergeDetected(cur, det, { now: NOW, previousPending: a.pending });
    assert.deepEqual(b.pending.map((p) => p.proposed), ['B']);
    assert.deepEqual(b.changed, []);
  });
  test('wording-only differences (case, spacing) are not a finding', () => {
    const r = mergeDetected(prof({ description: confirmed('We sell  SEO software.') }), prof({ description: f('we sell seo software.') }), { now: NOW });
    assert.equal(r.pending.length, 0);
  });
});

describe('dismissal memory', () => {
  test('a dismissed finding does not come back, but a different one for the same field does', () => {
    const cur = prof({ description: confirmed('A') });
    const dismissed = [{ field: 'description', value: 'B' }];
    assert.equal(mergeDetected(cur, prof({ description: f('B') }), { now: NOW, dismissed }).pending.length, 0);
    assert.equal(mergeDetected(cur, prof({ description: f('C') }), { now: NOW, dismissed }).pending.length, 1);
  });
  test('a cleared (rejected) detected field is not silently repopulated with the same value', () => {
    const cleared = applyReview(prof({ description: f('Old claim') }), [{ field: 'description', accept: false }]).profile;
    const dismissed = [{ field: 'description', value: 'Old claim' }];
    const r = mergeDetected(cleared, prof({ description: f('Old claim') }), { now: NOW, dismissed });
    assert.equal(r.profile.fields.description.value, null);
    assert.equal(mergeDetected(cleared, prof({ description: f('Old claim') }), { now: NOW }).profile.fields.description.value, 'Old claim');
  });
  test('the review service records a dismissal and a rejection', async () => {
    const current = { profile: prof({ description: confirmed('A'), ownIndustry: f({ label: 'Retail' }) }), pending: [{ field: 'description', proposed: 'B' }], changeSummary: { dismissed: [{ field: 'x', value: 1 }] } };
    let saved;
    const r = await reviewProfile(1, { decisions: [{ field: 'description', decision: 'dismiss' }], edits: [{ field: 'ownIndustry', accept: false }] }, { id: 5 }, { getCurrent: async () => current, save: async (_id, body) => { saved = body; return {}; } });
    assert.equal(r.ok, true);
    assert.deepEqual(saved.dismissed.map((d) => d.field).sort(), ['description', 'ownIndustry', 'x']);
    assert.equal(dismissalKey('description', 'B'), dismissalKey('description', ' b '));
  });
});

describe('sticky pending', () => {
  test('an unreviewed finding stays when a later read does not repeat it, and goes once the confirmed value matches or it is dismissed', () => {
    const cur = prof({ description: confirmed('A') });
    const prev = [{ field: 'description', proposed: 'B' }];
    assert.equal(mergeDetected(cur, prof({}), { now: NOW, previousPending: prev }).pending.length, 1);
    assert.equal(mergeDetected(prof({ description: confirmed('B') }), prof({}), { now: NOW, previousPending: prev }).pending.length, 0);
    assert.equal(mergeDetected(cur, prof({}), { now: NOW, previousPending: prev, dismissed: [{ field: 'description', value: 'B' }] }).pending.length, 0);
  });
});

describe('refreshAllBusinessProfiles', () => {
  const sites = [
    { id: 1, status: 'active', website_domain: 'a.com' },
    { id: 8874, status: 'active', website_domain: 'm.com' },
    { id: 3, status: 'soft_deleted', website_domain: 'c.com' },
    { id: 4, status: 'active', website_domain: null },
    { id: 5, status: 'active', website_domain: 'e.com' },
    { id: 6, status: 'active', website_domain: 'f.com' },
  ];
  test('skips MOBILISE, removed and domain-less projects; one failure does not stop the rest', async () => {
    const seen = [];
    const out = await refreshAllBusinessProfiles({
      listSites: async () => sites, log: { error() {} },
      refresh: async (id) => { seen.push(id); if (id === 5) throw new Error('llm down'); return { saved: { version: 2 }, pending: id === 6 ? [{ field: 'x' }] : [] }; },
      notify: async () => {},
    });
    assert.deepEqual(seen, [1, 5, 6]);
    assert.deepEqual(out, { checked: 3, changed: 2, failed: 1, skipped: 3, notified: 1 });
  });
  test('the default exclusion is 8874, and the env list replaces it', () => {
    assert.deepEqual([...profileRefreshExcluded({})], [8874]);
    assert.deepEqual([...profileRefreshExcluded({ PROFILE_REFRESH_EXCLUDED_SITE_IDS: '' })], []);
  });
});
