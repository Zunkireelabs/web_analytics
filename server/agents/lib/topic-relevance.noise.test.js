import { test } from 'node:test';
import assert from 'node:assert/strict';
import { noiseReason, validateTopics } from './topic-relevance.js';

const NOISE = ['12345', 'xx', 'https://example.com/page', 'chaycepropertiesnorthampton.co.uk', 'login', 'sdfghjkl property', '£ $ % ^', 'a '.repeat(15)];
const VALID = ['how to buy a first home in Northampton', 'landlord checklist for a tenancy start', 'property management fees explained', 'what is an EPC rating'];

test('noise keywords are rejected, real topics are not noise', () => {
  for (const n of NOISE) assert.ok(noiseReason(n), `should be noise: ${n}`);
  for (const v of VALID) assert.equal(noiseReason(v), null, `should not be noise: ${v}`);
});

test('noise is rejected even with no business profile, and never reaches the judge', async () => {
  const out = await validateTopics([...NOISE.slice(0, 3), VALID[0]], { status: 'none', profile: null }, { judge: async () => { throw new Error('judge must not see noise'); } });
  assert.deepEqual(out.map((o) => o.verdict), ['reject', 'reject', 'reject', 'unknown']);
});

test('with a profile, noise is rejected and valid topics still reach the judge and pass', async () => {
  const ctx = { status: 'canonical', profile: { fields: { description: { value: 'Acme sells later-life moving help.', status: 'confirmed', evidence: [{ ref: 'r', source: 'human', summary: 's' }], confidence: 'high' } } } };
  let judged = [];
  const judge = async (_p, topics) => { judged = topics; return { results: topics.map((_, index) => ({ index, relatesToProduct: true, addressesCustomerProblem: true, matchesAudience: true, supportsGoals: true, hasOpportunity: true, verdict: 'accept', reason: 'ok' })) }; };
  const out = await validateTopics(['12345', VALID[1]], ctx, { judge });
  assert.deepEqual(judged, [VALID[1]]);
  assert.deepEqual(out.map((o) => o.verdict), ['reject', 'accept']);
});

test('valid but unusual keywords are not noise', () => {
  for (const k of ['uPVC windows', '4x4 hire', 'x-ray equipment servicing', '3d printing service', 'ev charger install', 'tv wall mounting', 'PAT testing', 'rhythm gymnastics club', 'hvac']) assert.equal(noiseReason(k), null, k);
});

// The 19 analyst-keyword-gap drafts Chayce (site 8864) received, read from production 2026-12-13 (read-only). The profile mirrors the real one:
// only the description is filled in (11 of 12 fields insufficient), status 'partial'.
const CHAYCE_19 = ['moving experience', 'moving and handling scenarios', 'moving to new place', 'moving and handling procedures', 'porters cleaning services', 'adjust services',
  'services offered by progress way tidy tip', 'thrust staging', 'warehouse cleaning services', 'how long is ready or not', 'transport cleaning service', 'contract cleaning services',
  'window cleaning contracts', 'cleaning service contract', 'things to do before moving', 'declutter before moving', 'packing house tips', 'decluttering before moving', 'help for moving out'];
const EMPTY = { value: null, status: 'insufficient', evidence: [], confidence: null, verifiedAt: null, verifiedBy: null };
const CHAYCE_PROFILE = { fields: new Proxy({ description: { ...EMPTY, status: 'confirmed', value: 'Chayce Properties is an elderly removals and downsizing company serving Northampton and Northamptonshire.' } }, { get: (t, k) => t[k] || EMPTY }) };

test('replay of the 19 Chayce drafts: none is noise, and with no model judge none is accepted (fail closed)', async () => {
  assert.equal(CHAYCE_19.length, 19);
  for (const t of CHAYCE_19) assert.equal(noiseReason(t), null, t);
  const out = await validateTopics(CHAYCE_19, { status: 'partial', profile: CHAYCE_PROFILE }, { judge: async () => { throw new Error('judge down'); } });
  assert.equal(out.filter((o) => o.verdict === 'accept').length, 0);
});

test('replay with a judge applying the owner-confirmed business (elderly removals, downsizing): cleaning/handling topics rejected, moving-help topics accepted', async () => {
  // The model call is stubbed by that rule: this proves the decision wiring, not the model.
  const OFF = /cleaning|handling|staging|adjust services|ready or not|tidy tip|experience$|new place/;
  const judge = async (_p, topics) => ({ results: topics.map((t, index) => { const ok = !OFF.test(t); return { index, relatesToProduct: ok, addressesCustomerProblem: ok, matchesAudience: ok, supportsGoals: ok, hasOpportunity: true, reason: ok ? 'moving help for later life' : 'not what the company does' }; }) });
  const out = await validateTopics(CHAYCE_19, { status: 'partial', profile: CHAYCE_PROFILE }, { judge });
  const accepted = out.filter((o) => o.verdict === 'accept').map((o) => o.topic);
  assert.deepEqual(accepted, ['things to do before moving', 'declutter before moving', 'packing house tips', 'decluttering before moving', 'help for moving out']);
});

test('a profile with no readable content holds topics as unknown and never calls the judge (never "reject everything")', async () => {
  const out = await validateTopics(['help for moving out', '12345'], { status: 'partial', profile: { fields: new Proxy({}, { get: () => EMPTY }) } }, { judge: async () => { throw new Error('judge must not run'); } });
  assert.deepEqual(out.map((o) => [o.verdict, o.source]), [['unknown', 'empty-profile'], ['reject', 'noise']]);
});
