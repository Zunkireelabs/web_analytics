import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const resolve = (p) => new URL(p, import.meta.url).href;

// refreshBlockedRecommendations' own module transitively pulls in the same
// heavy chain recommendation-coordinator-lifecycle.test.js works around
// (recommendation-gates.js -> github/client.js -> ... -> runner.js -> llm.js
// -> openai). Every collaborator is mocked narrowly so that chain is never
// actually reached.
let closed = []; let inserted = null;
let blockedRows, refreshed, evaluateCalls, evaluateImpl, siteById, listBlockedArgs;

mock.module(resolve('../../store/recommendations.js'), {
  namedExports: {
    findOpenRecommendation: async () => null,
    insertRecommendation: async (_siteId, row) => { if (!inserted) throw new Error('must not be reached'); inserted.push(row); },
    mergeIntoRecommendation: async () => { throw new Error('must not be reached'); },
    refreshRecommendationBlockState: async (id, patch) => { refreshed.push({ id, ...patch }); return { id, ...patch }; },
    listOpenRecommendations: async () => [],
    listOpenBlockedRecommendations: async (siteId, opts) => { listBlockedArgs = { siteId, ...opts }; return blockedRows; },
    closeStaleRecommendations: async () => 0,
    markRecommendationsUnfixable: async () => 0,
    getRecommendationById: async () => null,
    closeRecommendation: async (id) => { closed.push(id); },
  },
});
mock.module(resolve('../../store/drafts.js'), { namedExports: {
  getDraftedFindingIds: async () => new Set(),
  // getRecommendations now derives each card's lifecycle from its live
  // draft rather than only asking whether one exists, so the mock has to
  // supply this too. Empty map = no drafts, which is what these tests mean.
  getLiveDraftsByFindingId: async () => new Map(),
} });
mock.module(resolve('../../store/recommendation-attempts.js'), { namedExports: {
  attemptSummaryByFinding: async () => new Map(),
} });
mock.module(resolve('./command-center.js'), { namedExports: { categoryByAgentId: async () => new Map() } });
mock.module(resolve('../runner.js'), { namedExports: { runAgent: async () => { throw new Error('must not be reached'); } } });
mock.module(resolve('../../store/read.js'), { namedExports: { getSiteById: async () => siteById } });
mock.module(resolve('./recommendation-gates.js'), {
  namedExports: {
    createRecommendationGates: (siteId, site) => ({
      evaluate: async (generatorId, params) => {
        evaluateCalls.push({ siteId, generatorId, params });
        return evaluateImpl(generatorId, params);
      },
    }),
  },
});

const { refreshBlockedRecommendations, CAPABILITY_GAP_BLOCK_PREFIX } = await import('./recommendation-coordinator.js');

beforeEach(() => {
  blockedRows = [];
  refreshed = [];
  closed = [];
  inserted = null;
  evaluateCalls = [];
  listBlockedArgs = null;
  siteById = { id: 1, repo_owner: 'Zunkireelabs', repo_name: 'zunkireelabs-web' };
  evaluateImpl = () => ({ drop: null, blockedReason: null });
});

describe('refreshBlockedRecommendations — a site with no repo connected', () => {
  test('never queries or writes anything', async () => {
    siteById = { id: 2, repo_owner: null, repo_name: null };
    const result = await refreshBlockedRecommendations(2);
    assert.deepEqual(result, { checked: 0, updated: 0 });
    assert.equal(listBlockedArgs, null);
    assert.equal(refreshed.length, 0);
  });
});

describe('refreshBlockedRecommendations — nothing open and blocked', () => {
  test('is a no-op', async () => {
    blockedRows = [];
    const result = await refreshBlockedRecommendations(1);
    assert.deepEqual(result, { checked: 0, updated: 0 });
    assert.equal(refreshed.length, 0);
  });
});

describe('refreshBlockedRecommendations — a blocker whose root cause is now fixed', () => {
  test('clears blocked_reason and restores the generator\'s real risk tier', async () => {
    blockedRows = [{ id: 285, recommendation_type: 'blog-outline', params: { topic: 'Data Privacy and Security in GaaS' }, detecting_agents: ['analyst-keyword-gaps'] }];
    evaluateImpl = () => ({ drop: null, blockedReason: null });

    const result = await refreshBlockedRecommendations(1, { onlyDetectingAgent: 'analyst-keyword-gaps' });

    assert.equal(result.checked, 1);
    assert.equal(result.updated, 1);
    assert.equal(refreshed.length, 1);
    assert.equal(refreshed[0].id, 285);
    assert.equal(refreshed[0].blockedReason, null);
    assert.equal(refreshed[0].riskTier, 'safe'); // riskTierForGenerator('blog-outline')
    assert.equal(listBlockedArgs.onlyDetectingAgent, 'analyst-keyword-gaps');
    assert.equal(listBlockedArgs.excludeDetectingAgent, undefined);
  });
});

describe('refreshBlockedRecommendations — a blocker that is still genuinely blocked', () => {
  test('re-writes the (possibly changed) reason and keeps the manual tier', async () => {
    blockedRows = [{ id: 471, recommendation_type: 'expand-content', params: { page: 'https://zunkireelabs.com/agentic-as-a-service/' }, detecting_agents: ['ai-visibility'] }];
    evaluateImpl = () => ({ drop: null, blockedReason: 'Design Agent setup has failed 5 times in a row.' });

    const result = await refreshBlockedRecommendations(1, { excludeDetectingAgent: 'analyst-keyword-gaps' });

    assert.equal(result.updated, 1);
    assert.equal(refreshed[0].blockedReason, 'Design Agent setup has failed 5 times in a row.');
    assert.equal(refreshed[0].riskTier, 'manual');
    assert.equal(listBlockedArgs.excludeDetectingAgent, 'analyst-keyword-gaps');
  });
});

describe('refreshBlockedRecommendations — the gate could not be evaluated this run', () => {
  test('leaves the row untouched rather than guessing', async () => {
    blockedRows = [{ id: 9, recommendation_type: 'expand-content', params: { page: 'https://x.com/a' }, detecting_agents: ['ai-visibility'] }];
    evaluateImpl = () => { throw new Error('GitHub API unreachable'); };

    const result = await refreshBlockedRecommendations(1);

    assert.equal(result.checked, 1);
    assert.equal(result.updated, 0);
    assert.equal(refreshed.length, 0);
  });
});

describe('refreshBlockedRecommendations — a gate that proves the page is gone (drop)', () => {
  test('is not acted on here — lifecycle closing is out of scope for this pass', async () => {
    blockedRows = [{ id: 12, recommendation_type: 'alt-text', params: { page: 'https://x.com/docs/gone/' }, detecting_agents: ['ai-visibility'] }];
    evaluateImpl = () => ({ drop: 'soft-404', blockedReason: null });

    const result = await refreshBlockedRecommendations(1);

    assert.equal(result.checked, 1);
    // Still gets its block state synced to the gate's own blockedReason
    // (null here) rather than being skipped outright — closing the row is a
    // different concern this function deliberately doesn't own.
    assert.equal(refreshed.length, 1);
    assert.equal(refreshed[0].blockedReason, null);
  });
});

// Regression coverage for a real report: a query-cannibalization
// recommendation's blocked_reason went from its real, correct text to null
// within minutes of being created — the gate re-evaluation this pass runs
// falls through to "not blocked" for a generatorId with no real generator,
// silently clearing a block that was never a gate verdict to begin with.
// This left a dead "Generate Solution Draft" button on the card that 404s
// with `Unknown generator "query-cannibalization"` on click.
describe('refreshBlockedRecommendations — a reportOnly-kind row (no real generator)', () => {
  test('never reaches gates.evaluate and is left exactly as detection set it', async () => {
    blockedRows = [{ id: 6628, recommendation_type: 'query-cannibalization', params: { page: 'https://zunkireelabs.com/' }, detecting_agents: ['query-intelligence'] }];
    evaluateImpl = () => { throw new Error('must not be reached — reportOnly kinds skip gates entirely'); };

    const result = await refreshBlockedRecommendations(1);

    assert.equal(result.checked, 1);
    assert.equal(result.updated, 0);
    assert.equal(refreshed.length, 0);
    assert.equal(evaluateCalls.length, 0);
  });
});

// Regression coverage for a real report on site 1 (recommendations #42 and
// #5994): recommendation-gates.js's evaluate() explicitly excludes
// broken-link-fix from every page gate it runs, so gate.blockedReason is
// unconditionally null for it. Before this fix, this refresh pass read that
// as "verified clear" and wiped out the real needs_human block
// action-center.js had set hours earlier after a genuine failed ship
// attempt — the recommendation flapped blocked -> unblocked -> retried ->
// failed identically -> blocked again, forever, and the Action Center card
// never settled into a stable blocked state.
describe('refreshBlockedRecommendations — a broken-link-fix row (gates has no opinion on it)', () => {
  test('never reaches gates.evaluate and is left exactly as the ship-time block set it', async () => {
    blockedRows = [{
      id: 5994, recommendation_type: 'broken-link-fix',
      params: { page: 'https://zunkireelabs.com/contact/?source=newsletter', href: 'https://twitter.com/zunkiree' },
      detecting_agents: ['technical-seo'],
    }];
    evaluateImpl = () => { throw new Error('must not be reached — broken-link-fix skips gates entirely'); };

    const result = await refreshBlockedRecommendations(1);

    assert.equal(result.checked, 1);
    assert.equal(result.updated, 0);
    assert.equal(refreshed.length, 0);
    assert.equal(evaluateCalls.length, 0);
  });
});

// Third instance of the same failure class as the two regressions above
// (2026-09 lifecycle-gap audit, "capability-gap recovery" finding): a
// capability-gap block (action-center-reconciler.js's surfaceCapabilityGaps)
// is a diagnosis about the GENERATOR, not a condition gates.evaluate() can
// see. Before this fix, this refresh pass read the generic gate's "clean"
// verdict (there is nothing wrong with THIS page) as "verified clear" and
// silently cleared a block that diagnosed a shared defect no single page's
// gate check could ever confirm or deny — letting the row retry, fail
// identically against the same undiagnosed generator bug, and re-cluster
// into a fresh capability gap on the next reconcile pass.
describe('refreshBlockedRecommendations — a capability-gap-blocked row (gates has no opinion on a generator-level defect)', () => {
  test('never reaches gates.evaluate and is left exactly as surfaceCapabilityGaps set it', async () => {
    blockedRows = [{
      id: 9001, recommendation_type: 'expand-content',
      params: { page: 'https://zunkireelabs.com/agentic-as-a-service/' },
      detecting_agents: ['ai-visibility'],
      blocked_reason: `${CAPABILITY_GAP_BLOCK_PREFIX}expand-content" affecting 3 item(s): This fix could not be applied automatically.`,
    }];
    evaluateImpl = () => { throw new Error('must not be reached — a capability-gap block skips gates entirely'); };

    const result = await refreshBlockedRecommendations(1);

    assert.equal(result.checked, 1);
    assert.equal(result.updated, 0);
    assert.equal(refreshed.length, 0);
    assert.equal(evaluateCalls.length, 0);
  });

  test('a blocked row whose reason merely MENTIONS the phrase mid-sentence is not excluded (prefix match only)', async () => {
    blockedRows = [{
      id: 9002, recommendation_type: 'expand-content',
      params: { page: 'https://zunkireelabs.com/a/' },
      detecting_agents: ['ai-visibility'],
      blocked_reason: 'Design Agent setup has failed — see also: Part of a shared capability gap discussion in the team channel.',
    }];
    evaluateImpl = () => ({ drop: null, blockedReason: null });

    const result = await refreshBlockedRecommendations(1);

    assert.equal(evaluateCalls.length, 1, 'not a real capability-gap block — must still reach gates normally');
    assert.equal(result.updated, 1);
  });
});

describe('refreshBlockedRecommendations — a gate answer that ends the row', () => {
  test('page-moved: is closed instead of staying blocked for ever', async () => {
    blockedRows = [{ id: 5, recommendation_type: 'expand-content', params: { page: 'https://x.test/old/' }, blocked_reason: 'moved' }];
    evaluateImpl = () => ({ drop: 'page-moved', blockedReason: null });
    assert.deepEqual(await refreshBlockedRecommendations(1), { checked: 1, updated: 1 });
    assert.deepEqual(closed, [5]);
    assert.equal(refreshed.length, 0);
  });

  const faqRow = { id: 6, recommendation_type: 'qa-content', params: { page: 'https://x.test/p/' }, finding_ids: ['f1'], blocked_reason: 'template' };
  test('page-already-shows-faq: the need moves to new page content, and the old row closes', async () => {
    blockedRows = [faqRow]; inserted = [];
    evaluateImpl = (type) => ({ drop: type === 'qa-content' ? 'page-already-shows-faq' : null, blockedReason: null });
    assert.deepEqual(await refreshBlockedRecommendations(1), { checked: 1, updated: 1 });
    assert.deepEqual(inserted.map((r) => [r.recommendationType, r.findingId]), [['expand-content', 'f1']]);
    assert.deepEqual(closed, [6]);
  });

  test('qa-is-page-content moves to page content; a sign-in screen and a category list just close', async () => {
    for (const [drop, moves] of [['qa-is-page-content', ['expand-content']], ['app-screen', []], ['category-list-qa', []]]) {
      blockedRows = [faqRow]; inserted = []; closed.length = 0;
      evaluateImpl = (type) => ({ drop: type === 'qa-content' ? drop : null, blockedReason: null });
      assert.deepEqual(await refreshBlockedRecommendations(1), { checked: 1, updated: 1 });
      assert.deepEqual(inserted.map((r) => r.recommendationType), moves);
      assert.deepEqual(closed, [6]);
    }
  });

  test('page-already-shows-faq with no page content route either: the row stays visible', async () => {
    blockedRows = [faqRow]; inserted = [];
    evaluateImpl = () => ({ drop: 'page-already-shows-faq', blockedReason: null });
    assert.deepEqual(await refreshBlockedRecommendations(1), { checked: 1, updated: 0 });
    assert.deepEqual([inserted, closed], [[], []]);
  });
});
