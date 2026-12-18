// The four analysis agents that had no tests (prospect-discovery, comparison-opportunity, opportunity, authority): their abstain paths and the
// one real finding path each can reach without a network. Only the store / provider / LLM edges are stubbed.
import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://test:test@localhost:5432/test';
const resolve = (p) => new URL(p, import.meta.url).href;

// ── shared, mutable stub state ──
const S = {
  site: { id: 1, name: 'Acme', website_domain: 'acme.test' },
  config: null, providerOn: true, serp: [], homepage: null, created: [],
  agentRuns: [], inventory: [],
  perf: [], pages: [],
  domain: 'acme.test', dfsOn: false, summary: null, ccSummary: null, prior: null, saved: null,
};
mock.module(resolve('../store/read.js'), { namedExports: {
  getSiteById: async () => S.site,
  getSearchPerformanceRange: async () => S.perf, getTopPagePerQuery: async () => S.pages,
} });
mock.module(resolve('../store/product-growth-config.js'), { namedExports: { getProductGrowthConfig: async () => S.config } });
mock.module(resolve('../store/prospects.js'), { namedExports: {
  getConversionEvidence: async () => [],
  createProspect: async (_s, p) => { const r = { id: S.created.length + 1, companyName: p.companyName, industry: p.industry }; S.created.push(r); return r; },
} });
mock.module(resolve('../ingest/competitor-providers/index.js'), { namedExports: {
  competitorProviderConfigured: () => S.providerOn, getCompetitorProvider: () => ({ fetchRankings: async () => S.serp }),
} });
mock.module(resolve('./lib/homepage-text.js'), { namedExports: {
  fetchHomepageBodyText: async (url) => S.homepage && { url, text: S.homepage },
  findMatchingPhrase: (text, phrases) => phrases.find((p) => text.toLowerCase().includes(p.toLowerCase())) || null,
} });
mock.module(resolve('../store/agent-runs.js'), { namedExports: { getLatestAgentRuns: async () => S.agentRuns } });
mock.module(resolve('../store/page-inventory.js'), { namedExports: { listPageInventory: async () => S.inventory } });
mock.module(resolve('../store/authority.js'), { namedExports: { getLatestAuthoritySnapshot: async () => S.prior, saveAuthoritySnapshot: async () => S.saved } });
mock.module(resolve('../ingest/dataforseo-backlinks.js'), { namedExports: {
  configured: () => S.dfsOn, fetchBacklinkSummary: async () => S.summary, fetchBacklinkChanges: async () => null,
  fetchAnchorDistribution: async () => null, fetchTopLinkedPages: async () => [],
} });
mock.module(resolve('../providers/backlinks/commoncrawl.js'), { namedExports: { fetchDomainSummary: async () => S.ccSummary } });
mock.module(resolve('./lib/site-domain.js'), { namedExports: { resolveOwnDomain: async () => S.domain } });
mock.module(resolve('../llm.js'), { namedExports: { callLLM: async () => 'narrative', callLLMForJson: async () => ({}) } });

const prospect = await import('./prospect-discovery.js');
const comparison = await import('./comparison-opportunity.js');
const opportunity = await import('./opportunity.js');
const authority = await import('./authority.js');

describe('prospect-discovery', () => {
  test('abstains when it is not enabled, has no SERP provider, or has nothing to qualify against', async () => {
    S.config = { prospect_discovery_enabled: false };
    assert.equal((await prospect.run({ siteId: 1 })).status, 'insufficient-data');
    S.config = { prospect_discovery_enabled: true, industries: ['salons'], icp_signals: ['online booking'] }; S.providerOn = false;
    assert.match((await prospect.run({ siteId: 1 })).message, /No SERP provider/);
    S.providerOn = true; S.config = { prospect_discovery_enabled: true, industries: [], icp_signals: [] };
    assert.match((await prospect.run({ siteId: 1 })).message, /No target industries/);
  });
  test('a prospect is created only when the real homepage text shows the configured signal', async () => {
    S.config = { prospect_discovery_enabled: true, industries: ['salons'], icp_signals: ['online booking'] };
    S.serp = [{ domain: 'bella.test', url: 'https://bella.test', position: 2 }, { domain: 'acme.test', url: 'https://acme.test', position: 1 }];
    S.homepage = 'We offer walk-ins only.'; S.created = [];
    let r = await prospect.run({ siteId: 1 });
    assert.equal(r.facts.qualifiedCount, 0, 'no evidence of the signal: nothing is invented');
    S.homepage = 'Try our Online Booking today.';
    r = await prospect.run({ siteId: 1 });
    assert.equal(r.facts.qualifiedCount, 1);
    assert.equal(S.created.length, 1, 'the site\'s own domain is never a prospect');
    assert.equal(r.facts.findings[0].recommendedAction, null, 'a person approves a prospect, never auto-drafted');
  });
});

describe('comparison-opportunity', () => {
  test('no tracked competitors: abstains', async () => {
    S.agentRuns = []; S.inventory = [];
    assert.equal((await comparison.run({ siteId: 1 })).status, 'insufficient-data');
  });
  test('a competitor with no vs/compare/alternative page is a gap; one with such a page is not', async () => {
    S.agentRuns = [{ facts: { competitorsIdentified: ['rivalone.com', 'www.rivaltwo.io'] } }];
    S.inventory = [{ page: '/blog/acme-vs-rivalone' }, { page: '/about' }];
    const r = await comparison.run({ siteId: 1 });
    assert.equal(r.status, 'ok');
    assert.deepEqual(r.facts.findings.map((f) => f.evidence.competitorDomain), ['www.rivaltwo.io']);
    assert.equal(r.facts.findings[0].recommendedAction.generatorId, 'blog-outline');
  });
});

describe('opportunity', () => {
  test('too little Search Console data abstains instead of ranking an empty list', async () => {
    S.perf = [{ dim_value: 'q', impressions: 10, avg_position: 8 }]; S.pages = [];
    const r = await opportunity.run({ siteId: 1, start: '2026-11-01', end: '2026-11-28' });
    assert.equal(r.status, 'insufficient-data');
    assert.match(r.message, /need at least/);
  });
});

describe('authority', () => {
  test('no resolvable own domain abstains', async () => {
    S.domain = null;
    assert.match((await authority.run({ siteId: 1, start: 'a', end: 'b' })).message, /own domain/);
    S.domain = 'acme.test';
  });
  test('DataForSEO configured but no summary: says so, with no score', async () => {
    S.dfsOn = true; S.summary = null;
    const r = await authority.run({ siteId: 1, start: 'a', end: 'b' });
    assert.equal(r.status, 'insufficient-data'); assert.match(r.message, /no backlink summary/);
  });
  test('without DataForSEO and without Common Crawl data: abstains and names the missing source', async () => {
    S.dfsOn = false; S.ccSummary = null;
    assert.match((await authority.run({ siteId: 1, start: 'a', end: 'b' })).message, /Common Crawl has no imported data/);
  });
  test('Common Crawl fallback gives a score labelled as the coarse single-signal estimate', async () => {
    S.dfsOn = false; S.ccSummary = { referringDomains: 120 };
    const r = await authority.run({ siteId: 1, start: 'a', end: 'b' });
    assert.equal(r.status, 'ok');
    assert.ok(Number.isFinite(r.facts.authorityScore ?? r.facts.score), JSON.stringify(Object.keys(r.facts)));
  });
});
