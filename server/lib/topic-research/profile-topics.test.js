import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readProfileTopics, describeBusiness, proposeProfileTopics, profileFallbackMode } from './profile-topics.js';
import { evaluateTopic, collectEvidence } from '../blog-cycle/evidence-gate.js';
import { runTopicResearchForSite } from './research.js';
import { buildIndexEntries } from '../content-index/build.js';
import { checkTopicAgainstIndex } from '../content-index/check.js';
import { topicKey } from '../content-index/normalize.js';

const usable = { usable: true, description: 'Chayce Properties sells off-plan apartments in Kathmandu to young families and investors.', ownIndustry: 'real estate', slice: { audience: 'first-time buyers' }, documentsText: '' };

describe('reading the worker\'s answer', () => {
  test('keeps well-formed topics, drops duplicates, topics already considered, too-long and malformed ones', () => {
    const raw = { topics: [{ topic: 'How to choose an apartment in Kathmandu', angle: 'a' }, { topic: 'how to choose an apartment in kathmandu!' }, { topic: 'Already written topic here' }, { topic: 'x'.repeat(300) }, { angle: 'no topic' }, null, { topic: 'Off-plan vs ready apartments: what buyers should know' }] };
    const r = readProfileTopics(raw, { avoid: ['Already written topic here'] });
    assert.deepEqual(r.map((t) => t.topic), ['How to choose an apartment in Kathmandu', 'Off-plan vs ready apartments: what buyers should know']);
  });
  test('a non-answer gives nothing, never a guess', () => { assert.deepEqual(readProfileTopics(null), []); assert.deepEqual(readProfileTopics({ topics: 'x' }), []); });
  test('the limit holds', () => { assert.equal(readProfileTopics({ topics: Array.from({ length: 30 }, (_, i) => ({ topic: `Topic number ${i} about homes` })) }, { limit: 4 }).length, 4); });
});

describe('asking the worker', () => {
  test('no verified business profile: nothing is asked and nothing is invented', async () => {
    let asked = 0;
    const r = await proposeProfileTopics(1, { loadContext: async () => ({ usable: false }), ask: async () => { asked++; return { topics: [] }; } });
    assert.deepEqual([r.candidates.length, r.skipped, asked], [0, 'no-verified-business-profile', 0]);
    assert.equal(describeBusiness({ usable: true }), null);
  });
  test('topics come back in the shape research evaluates, marked as profile-based, and the prompt carries the business and the avoid list', async () => {
    let prompt = '';
    const r = await proposeProfileTopics(1, { want: 3, avoid: ['Existing blog topic'], loadContext: async () => usable, ask: async (_sys, user) => { prompt = user; return { topics: [{ topic: 'Off-plan apartments in Kathmandu: a buyer guide', angle: 'first-time buyers' }] }; } });
    assert.match(prompt, /off-plan apartments in Kathmandu/); assert.match(prompt, /real estate/); assert.match(prompt, /- Existing blog topic/); assert.match(prompt, /up to 6 blog topics/);
    const c = r.candidates[0];
    assert.equal(c.signals.profile, true); assert.deepEqual(c.origins, ['business-profile']); assert.equal(c.topicKey, topicKey(c.topic));
  });
  test('a worker failure is a reason, not a crash', async () => {
    const r = await proposeProfileTopics(1, { loadContext: async () => usable, ask: async () => { throw new Error('worker offline'); } });
    assert.equal(r.candidates.length, 0); assert.match(r.skipped, /could-not-ask: worker offline/);
  });
  test('the switch', () => { assert.equal(profileFallbackMode({}), 'on'); assert.equal(profileFallbackMode({ TOPIC_PROFILE_FALLBACK: 'off' }), 'off'); });
});

describe('the evidence gate treats the business profile as evidence, but keeps every other rule', () => {
  const relevant = { verdict: 'accept', reasons: ['fits'], anchors: ['apartments'], criteria: { addressesCustomerProblem: true } };
  test('with the profile signal and a relevant topic it is accepted; without any signal it is still rejected', () => {
    assert.deepEqual(collectEvidence({ signals: { profile: true } }).map((e) => e.kind), ['business-profile']);
    const base = { topic: 'off-plan apartments kathmandu guide', relevance: relevant, gsc: { relatedQueries: [], rankingPages: [] } };
    assert.equal(evaluateTopic({ ...base, signals: { profile: true } }).decision, 'accepted');
    assert.equal(evaluateTopic({ ...base, signals: {} }).decision, 'rejected');
  });
  test('an irrelevant or duplicate profile topic is still rejected', () => {
    const gsc = { relatedQueries: [], rankingPages: [] };
    assert.equal(evaluateTopic({ topic: 'bitcoin tips', relevance: { verdict: 'reject', reasons: ['no'] }, gsc, signals: { profile: true } }).decision, 'rejected');
    assert.equal(evaluateTopic({ topic: 'dup', relevance: relevant, index: { ok: false, reason: 'already published', matches: [] }, gsc, signals: { profile: true } }).decision, 'rejected');
  });
});

describe('research fills a short pool from the business profile', () => {
  const site = { id: 8872, name: 'Client', timezone: 'Asia/Kolkata' };
  const NOW = new Date('2026-12-07T07:00:00Z');
  const entries = buildIndexEntries({ inventory: [], snapshots: [] });
  const mk = (over = {}) => {
    const rec = { proposals: [], decisions: [], judged: [] };
    return { rec, deps: {
      poolCount: async () => 0, recentProposals: async () => 0, loadSeries: async () => [], loadMonthly: async () => ({}), loadBestPages: async () => new Map(), loadGaps: async () => [], loadOpenTopics: async () => [],
      getIndex: async () => ({ entries }), recentRelevance: async () => new Map(),
      judge: async (_s, ts) => { rec.judged.push(...ts); return new Map(ts.map((t) => [t, /bitcoin/.test(t) ? { verdict: 'reject', reasons: ['off business'] } : { verdict: 'accept', reasons: ['fits'], anchors: ['apartments'], criteria: { addressesCustomerProblem: true } }])); },
      gather: async () => ({ gsc: { relatedQueries: [], rankingPages: [] }, demand: null, coverage: { status: 'opportunity' }, signals: { detectors: [] } }),
      checkIndex: checkTopicAgainstIndex,
      record: async (_s, d) => { rec.decisions.push(d); return rec.decisions.length; },
      createProposal: async (_s, c) => { rec.proposals.push(c.topic); return { eligible: true, recommendationId: 1000 + rec.proposals.length }; },
      setDecisionRec: async () => {},
      profileTopics: async (_id, o) => proposeProfileTopics(_id, { ...o, loadContext: async () => usable, ask: async () => ({ topics: ['Off-plan versus ready apartments for first-time buyers', 'Hidden costs when buying an apartment in Kathmandu', 'How to check a developer before you pay a deposit', 'Apartment loan eligibility for salaried buyers', 'Questions to ask at an apartment site visit', 'Renting out an apartment you bought as an investment'].map((topic) => ({ topic, angle: 'a' })).concat([{ topic: 'bitcoin exchange comparison for buyers', angle: 'x' }]) }) }),
      ...over } };
  };
  const quiet = () => {};
  test('a client with NO search data still gets its pool filled to 5, off-business topics are turned away, every decision is logged', async () => {
    const m = mk();
    const r = await runTopicResearchForSite(site, { mode: 'on', deps: m.deps, now: NOW, log: quiet });
    assert.equal(r.proposed, 5); assert.equal(m.rec.proposals.length, 5);
    assert.ok(!m.rec.proposals.some((t) => /bitcoin/.test(t)));
    assert.equal(r.profile.returned, 7);
    const bit = m.rec.decisions.find((d) => /bitcoin/.test(d.topic)); assert.equal(bit.decision, 'rejected');
    const ok = m.rec.decisions.find((d) => d.decision === 'accepted'); assert.deepEqual(ok.evidence.origins, ['business-profile']); assert.equal(ok.evidence.items[0].kind, 'business-profile');
  });
  test('only the shortfall is asked for: 3 already accepted from data means 2 more from the profile', async () => {
    let want = null;
    const m = mk({
      loadGaps: async () => ['mortgage rates for apartment buyers', 'legal documents needed before buying land', 'apartment parking and maintenance fees'].map((topic, i) => ({ id: i + 1, topic, status: 'pending_review', search_volume: 50, coverage_status: 'opportunity' })),
      profileTopics: async (_id, o) => { want = o.want; return { candidates: [], skipped: 'x' }; },
    });
    await runTopicResearchForSite(site, { mode: 'on', deps: m.deps, now: NOW, log: quiet });
    assert.equal(want, 2);
  });
  test('not in "log" mode (nothing is created, so the worker is not asked), not with the switch off, and never for a topics-only site', async () => {
    let calls = 0; const over = { profileTopics: async () => { calls++; return { candidates: [], skipped: 'x' }; } };
    await runTopicResearchForSite(site, { mode: 'log', deps: mk(over).deps, now: NOW, log: quiet });
    const prev = process.env.TOPIC_PROFILE_FALLBACK; process.env.TOPIC_PROFILE_FALLBACK = 'off';
    try { await runTopicResearchForSite(site, { mode: 'on', deps: mk(over).deps, now: NOW, log: quiet }); } finally { if (prev === undefined) delete process.env.TOPIC_PROFILE_FALLBACK; else process.env.TOPIC_PROFILE_FALLBACK = prev; }
    const mobilise = { ...site, url_file_map: { newContentTargets: { 'blog-outline': { topicsOnly: true } } } };
    const r = await runTopicResearchForSite(mobilise, { mode: 'on', deps: mk(over).deps, now: NOW, log: quiet });
    assert.equal(calls, 0); assert.equal(r.skipped, 'no-candidates');
  });
  test('a worker that gives nothing proposes nothing and the run says why', async () => {
    const m = mk({ profileTopics: async () => ({ candidates: [], skipped: 'no-verified-business-profile' }) });
    const r = await runTopicResearchForSite(site, { mode: 'on', deps: m.deps, now: NOW, log: quiet });
    assert.equal(r.skipped, 'no-candidates'); assert.equal(m.rec.proposals.length, 0); assert.equal(m.rec.decisions[0].evidence.businessProfile.skipped, 'no-verified-business-profile');
  });
});
