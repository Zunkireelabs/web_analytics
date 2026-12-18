// Phase 4b content fit: what is blocked, and just as important, what is not.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { applyBlogEvidenceGate } from './select.js';
import { newsHookReason } from '../../agents/lib/topic-relevance.js';
import { feedsForProfile, withMarketFeeds } from '../../agents/lib/profile-feeds.js';
import { normalizeProfile } from '../business-profile.js';
import { stripFurniture, withholdResultStats, validateResultStats, findContentFitIssues } from '../../generators/lib/content-fit-guard.js';
import { findUngroundedClaims } from '../../generators/lib/claim-grounding-guard.js';

describe('topics, in the default log mode', () => {
  const rec = (id, topic, params = {}) => ({ id, recommendation_type: 'blog-outline', params: { topic, ...params }, detecting_agents: ['content-gap'] });
  const run = async (recs, { verdicts = {}, site = { id: 1 }, newsEnabled = async () => false } = {}) => {
    const recorded = [];
    const r = await applyBlogEvidenceGate(site, recs, { mode: 'log', deps: {
      getIndex: async () => ({ entries: [] }),
      judge: async (_s, ts) => new Map(ts.map((t) => [t, verdicts[t] || { verdict: 'accept', source: 'judge', reasons: [], anchors: [] }])),
      gather: async () => ({ gsc: { relatedQueries: [], rankingPages: [] }, demand: { searchVolume: 40 }, coverage: null, signals: {} }),
      record: async (_s, d) => { recorded.push(d); }, recentRelevance: async () => new Map(), newsEnabled,
    } });
    return { ids: r.kept.map((x) => x.id), recorded };
  };
  const off = { verdict: 'reject', source: 'judge', reasons: ['a removals company does not sell window cleaning'], anchors: [] };

  test('an off-service topic the judge rejected does not ship, and the decision says it was enforced', async () => {
    const t = 'commercial window cleaning schedules';
    const r = await run([rec(1, t), rec(2, 'house removals checklist')], { verdicts: { [t]: off } });
    assert.deepEqual(r.ids, [2]);
    const d = r.recorded.find((x) => x.recommendationId === 1);
    assert.equal(d.decision, 'rejected');
    assert.equal(d.enforced, true);
  });
  test('a held topic, and a fallback rejection made without the judge, are left alone', async () => {
    const r = await run([rec(1, 'packing fragile furniture'), rec(2, 'storage between tenancies')], { verdicts: {
      'packing fragile furniture': { verdict: 'unknown', reasons: [] },
      'storage between tenancies': { verdict: 'reject', source: 'deterministic', reasons: [] },
    } });
    assert.deepEqual(r.ids, [1, 2]);
  });
  test('a topic a person asked for is never blocked', async () => {
    const t = 'commercial window cleaning schedules';
    assert.deepEqual((await run([rec(1, t, { clientRequested: true })], { verdicts: { [t]: off } })).ids, [1]);
  });
  test("a topics-only project keeps the client's own topics whatever the judge says", async () => {
    const t = 'what your price says before your sales team speaks';
    const site = { id: 1, url_file_map: { newContentTargets: { 'blog-outline': { topicsOnly: true } } } };
    assert.deepEqual((await run([rec(1, t)], { verdicts: { [t]: off }, site })).ids, [1]);
  });
  test('a news-event topic is blocked unless news is switched on; a failed read of the switch means off', async () => {
    const recs = [rec(1, 'Rightmove announces new removals booking tool')];
    assert.deepEqual((await run(recs)).ids, []);
    assert.deepEqual((await run(recs, { newsEnabled: async () => true })).ids, [1]);
    assert.deepEqual((await run(recs, { newsEnabled: async () => { throw new Error('db'); } })).ids, []);
  });
  test('the second of two near-identical topics in one batch is dropped, a different one and other fixes stay', async () => {
    const fix = { id: 9, recommendation_type: 'meta-title', params: {} };
    const r = await run([rec(1, 'office removals checklist northampton'), rec(2, 'northampton office removals checklist'), fix, rec(3, 'piano storage costs')]);
    assert.deepEqual(r.ids, [1, 9, 3]);
  });
  test('BLOG_FIT_GATE=off restores the old behaviour', async () => {
    const t = 'commercial window cleaning schedules';
    process.env.BLOG_FIT_GATE = 'off';
    try { assert.deepEqual((await run([rec(1, t)], { verdicts: { [t]: off } })).ids, [1]); } finally { delete process.env.BLOG_FIT_GATE; }
  });
});

describe('news-hook wording', () => {
  for (const t of ['Google unveils AI Mode for salons', 'OpenAI launches a booking agent', 'Fresha raises $31m', 'UK housing: latest news for movers', 'What the new visa rules mean for Nepali students']) {
    test(`blocked: ${t}`, () => assert.ok(newsHookReason(t)));
  }
  for (const t of ['how a salon launches a loyalty scheme', 'How to announce a price rise to clients', 'UK student visa requirements in 2026', 'office removals checklist', 'what AI search visibility means for B2B']) {
    test(`allowed: ${t}`, () => assert.equal(newsHookReason(t), null));
  }
});

describe('grounding text', () => {
  test('decorative symbol runs are removed, ordinary punctuation is not', () => {
    assert.equal(stripFurniture('+ + + + We build AI agents • • • for schools'), 'We build AI agents for schools');
    const plain = 'Removals & storage - Northampton, since 2014. Call 07708 925432.';
    assert.equal(stripFurniture(plain), plain);
  });
  for (const t of ['Admizz saw 45% faster response times', 'How Admizz Reduced Response Time by 45%', 'a 30 percent increase in leads', 'cut admin time by up to 60%']) {
    test(`figure withheld: ${t}`, () => assert.doesNotMatch(withholdResultStats(t), /\d/));
  }
  test('prices, years and non-result percentages survive', () => {
    const t = 'Founded in 2018. Plans from $95. A 20% deposit secures the date.';
    assert.equal(withholdResultStats(t), t);
  });
  test('once withheld, a draft that repeats the homepage figure is caught as ungrounded', () => {
    const groundingContext = withholdResultStats('Our client Admizz saw 45% faster response times');
    assert.ok(findUngroundedClaims({ groundingContext, sections: [{ heading: 'Results', body: 'We deliver 45% faster response times for our clients.' }] }).length);
  });
});

describe('figures in the finished post', () => {
  const post = (body, extra = {}) => ({ title: 'AI orchestration', sections: [{ heading: 'Why', body }], ...extra });
  const src = { sources: [{ label: 'ONS', url: 'https://www.ons.gov.uk/x' }] };
  const ids = (c, others = []) => validateResultStats(c, others).map((i) => i.patternId);

  test('an unsourced performance figure blocks, including one only in the quick answer', () => {
    assert.deepEqual(ids(post('Admizz reports 45% faster response times.')), ['unsourced-result-statistic']);
    assert.deepEqual(ids(post('Plain words.', { quickAnswer: 'Admizz reports 45% faster response times.' })), ['unsourced-result-statistic']);
  });
  test('with a verified source it passes; a post with no figures passes', () => {
    assert.deepEqual(ids(post('Response times fell, a 45% reduction.', src)), []);
    assert.deepEqual(ids(post('Replies arrive much sooner.')), []);
  });
  test('the same figure is allowed in one other post and blocked at two, even when sourced', () => {
    const c = post('45% faster replies.', src);
    const other = post('Teams were 45 percent faster.');
    assert.deepEqual(ids(c, [other]), []);
    assert.deepEqual(ids(c, [other, other]), ['repeated-statistic']);
    assert.deepEqual(ids(c, [post('12% faster.'), post('12% faster.')]), []);
  });
  test('the gate hook: blog posts only, and a failed database read still applies the unsourced rule', async () => {
    const c = post('45% faster replies.');
    const boom = { getPosts: async () => { throw new Error('db'); } };
    assert.deepEqual(await findContentFitIssues('faq', c, 1, boom), []);
    assert.deepEqual((await findContentFitIssues('blog-outline', c, 1, boom)).map((i) => i.patternId), ['unsourced-result-statistic']);
  });
});

describe('feeds follow the markets the company serves', () => {
  const F = (value) => ({ value, status: 'detected', confidence: 'high', evidence: [{ source: 'page', ref: 'u', summary: 's', quote: 'q' }] });
  const ids = (label, markets) => feedsForProfile(normalizeProfile({ fields: { ownIndustry: F({ label }), ...(markets ? { geographicMarkets: F(markets) } : {}) } })).map((x) => x.id);

  test('a UK property business gets UK property news and no American housing feeds', () => {
    const got = ids('Property and removals', ['Northampton', 'United Kingdom']);
    assert.ok(got.includes('propertyindustryeye'));
    assert.ok(!got.some((id) => ['housingwire', 'realtor-news', 'rismedia'].includes(id)));
  });
  test('a Nepali software company gets Nepali tech news; a Nepali education company gets no tech-only feed', () => {
    assert.ok(ids('Software (SaaS)', ['Nepal']).includes('ictframe'));
    const edu = ids('Education', ['Nepal']);
    assert.ok(edu.includes('nepalitimes') && !edu.includes('ictframe'));
  });
  test('the same adjustment applies to catalog feeds chosen without a canonical profile', () => {
    const catalog = [{ id: 'housingwire', category: 'real-estate' }, { id: 'propmodo', category: 'real-estate' }];
    assert.equal(withMarketFeeds(catalog, null), catalog);
    const got = withMarketFeeds(catalog, { fields: { geographicMarkets: F(['UK']) } }).map((x) => x.id);
    assert.ok(got.includes('propmodo') && got.includes('propertywire') && !got.includes('housingwire'));
  });
  test('an Indian agency gets Indian business and marketing news', () => {
    assert.ok(ids('Marketing and advertising services', ['India']).includes('afaqs'));
  });
  test('no markets recorded changes nothing, and a company that also serves the US keeps its US feeds', () => {
    assert.ok(ids('Real estate').includes('housingwire'));
    assert.ok(!ids('Real estate').includes('propertywire'));
    assert.ok(ids('Real estate', ['UK', 'USA']).includes('housingwire'));
  });
});
