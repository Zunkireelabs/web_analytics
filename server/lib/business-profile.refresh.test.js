import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mergeDetected, normalizeProfile, applyReview, dismissalKey } from './business-profile.js';
import { refreshAllBusinessProfiles, ensureBusinessProfile, profileRefreshExcluded } from './business-intelligence.js';
import { reviewProfile } from './business-profile-service.js';

const ev = [{ source: 'page', ref: 'u', summary: 's', quote: 'q' }];
const prof = (fields) => normalizeProfile({ fields });
const f = (value, status = 'detected') => ({ value, status, confidence: 'high', evidence: ev });
const confirmed = (value) => ({ value, status: 'confirmed', confidence: 'high', evidence: ev, verifiedAt: '2026-12-01T00:00:00Z', verifiedBy: 1 });
const NOW = new Date('2026-12-14T00:00:00Z');

describe('mergeDetected: confirmed fields', () => {
  test('a confirmed field is never changed and never questioned', () => {
    const r = mergeDetected(prof({ description: confirmed('We sell SEO software.') }), prof({ description: f('We are a bakery.') }));
    assert.equal(r.profile.fields.description.value, 'We sell SEO software.');
    assert.equal(r.profile.fields.description.status, 'confirmed');
    assert.deepEqual(r.pending, []);
    assert.deepEqual(r.changed, []);
  });
});

describe('dismissal memory', () => {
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

describe('refreshAllBusinessProfiles', () => {
  const sites = [
    { id: 1, status: 'active', website_domain: 'a.com' },
    { id: 8874, status: 'active', website_domain: 'm.com' },
    { id: 3, status: 'soft_deleted', website_domain: 'c.com' },
    { id: 4, status: 'active', website_domain: null },
    { id: 5, status: 'active', website_domain: 'e.com' },
    { id: 6, status: 'active', website_domain: 'f.com' },
  ];
  test('skips excluded, removed and domain-less projects; one failure does not stop the rest', async () => {
    const seen = [];
    const out = await refreshAllBusinessProfiles({
      listSites: async () => sites, log: { error() {} },
      refresh: async (id) => { seen.push(id); if (id === 5) throw new Error('llm down'); return { saved: { version: 2 }, pending: id === 6 ? [{ field: 'x' }] : [] }; },
      notify: async () => {}, excluded: new Set([8874]),
    });
    assert.deepEqual(seen, [1, 5, 6]);
    assert.deepEqual(out, { checked: 3, changed: 2, failed: 1, skipped: 3, notified: 1 });
  });
  test('nothing is excluded by default; the env list excludes', () => {
    assert.deepEqual([...profileRefreshExcluded({})], []);
    assert.deepEqual([...profileRefreshExcluded({ PROFILE_REFRESH_EXCLUDED_SITE_IDS: '8874, 5' })], [8874, 5]);
  });
});

describe('ensureBusinessProfile', () => {
  const run = async (current) => {
    const reads = [];
    const out = await ensureBusinessProfile(7, { getCurrent: async () => current, refresh: async (id, o) => { reads.push([id, o.reason]); return { ok: true }; } });
    return { out, reads };
  };
  test('reads the website when there is no profile, or only an imported description', async () => {
    assert.deepEqual((await run(null)).reads, [[7, 'onboarding']]);
    assert.deepEqual((await run({ profile: prof({ description: confirmed('Booking software') }) })).reads, [[7, 'onboarding']]);
  });
  test('leaves a usable profile alone', async () => {
    const { out, reads } = await run({ profile: prof({ ownIndustry: confirmed({ label: 'Software' }), productsServices: confirmed([{ name: 'Booking' }]) }) });
    assert.deepEqual(reads, []);
    assert.equal(out.skipped, 'usable');
  });
});
