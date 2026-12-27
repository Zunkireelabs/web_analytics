import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@localhost:5432/test';
const { getAnalystSiteProfile } = await import('./analyst-site-profile.js');
const row = { industry: 'wellness', main_topics: [], site_type: null, profiled_at: 'T' };
const bc = (status) => ({ status, state: 'detected', description: 'Zennly sells booking software.', profile: { fields: { ownIndustry: { value: { label: 'Software (SaaS)' } }, productsServices: { value: [{ name: 'Booking' }] }, coreTopics: { value: ['No-shows'] }, geographicMarkets: { value: ['Nepal'] } } } });

test('a usable profile travels with the inferred row', async () => {
  const r = await getAnalystSiteProfile(8872, { getProfile: async () => row, loadContext: async () => bc('canonical') });
  assert.equal(r.industry, 'wellness');
  assert.deepEqual({ ...r.business, about: undefined }, { industry: 'Software (SaaS)', offers: ['Booking'], topics: ['No-shows'], markets: ['Nepal'], about: undefined });
  assert.match(r.business.about, /booking software/);
});
test('a profile that is not usable, or cannot be read, changes nothing', async () => {
  assert.equal(await getAnalystSiteProfile(1, { getProfile: async () => row, loadContext: async () => bc('partial') }), row);
  assert.equal(await getAnalystSiteProfile(1, { getProfile: async () => null, loadContext: async () => { throw new Error('x'); } }), null);
});
