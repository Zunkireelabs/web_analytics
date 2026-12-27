import { test } from 'node:test';
import assert from 'node:assert/strict';
import { queuePredictedKeywords } from './analyst-predicted-keywords.js';

test('only relevant, never-seen predicted keywords are queued, at most three a night', async () => {
  const added = [];
  const keywords = ['off-topic', 'unjudged', 'seen', 'a', 'b', 'c', 'd'].map((keyword) => ({ keyword, position: 8, gainClicks: 5, actionable: true }));
  const { created } = await queuePredictedKeywords({ id: 1 }, {
    outlook: async () => ({ status: 'ok', keywords }),
    judge: async () => new Map(keywords.filter((k) => k.keyword !== 'unjudged').map((k) => [k.keyword, { verdict: k.keyword === 'off-topic' ? 'reject' : 'accept' }])),
    rankingPage: async () => null, alreadyRaised: async (_s, id) => id.endsWith(':seen'),
    findOpen: async () => null, findDraft: async () => null, claim: async () => ({ ok: true }),
    gates: () => ({ evaluate: async () => ({ drop: null, blockedReason: null }) }),
    insert: async (_s, rec) => added.push(rec.params.topic),
  });
  assert.equal(created, 3);
  assert.deepEqual(added, ['a', 'b', 'c']);
});

test('a landing-page site gets a landing page with the keyword, never a blog', async () => {
  const added = [], drafted = [];
  const site = { id: 2, url_file_map: { newContentTargets: { 'landing-page': { mode: 'clone-sibling', topicsAsLandingPages: true } } } };
  await queuePredictedKeywords(site, {
    outlook: async () => ({ status: 'ok', keywords: [{ keyword: 'office movers', position: 9, gainClicks: 4, actionable: true }] }),
    judge: async () => new Map([['office movers', { verdict: 'accept' }]]),
    rankingPage: async () => null, alreadyRaised: async () => false, findOpen: async () => null, findDraft: async () => null, claim: async () => ({ ok: true }),
    gates: () => ({ evaluate: async () => ({ drop: null, blockedReason: null }) }),
    insert: async (_s, rec) => added.push(rec), draft: async (_s, req) => drafted.push(req),
  });
  assert.equal(added[0].recommendationType, 'landing-page');
  assert.equal(added[0].riskTier, 'safe');
  assert.match(drafted[0].params.context, /"office movers"/);
});

test('a keyword a page already shows for is added to that page, even on a landing-page site: no new page', async () => {
  const added = [];
  await queuePredictedKeywords({ id: 2, url_file_map: { newContentTargets: { 'landing-page': { mode: 'clone-sibling', topicsAsLandingPages: true } } } }, {
    outlook: async () => ({ status: 'ok', keywords: [{ keyword: 'office movers', position: 9, gainClicks: 4, actionable: true }] }),
    judge: async () => new Map([['office movers', { verdict: 'accept' }]]),
    rankingPage: async () => 'https://x.com/blog/office-moving', alreadyRaised: async () => false, findOpen: async () => null, claim: async () => ({ ok: true }),
    gates: () => ({ evaluate: async () => ({ drop: null, blockedReason: null }) }),
    insert: async (_s, rec) => added.push(rec), draft: async () => { throw new Error('must not draft a landing page'); },
  });
  assert.equal(added[0].recommendationType, 'expand-content');
  assert.equal(added[0].riskTier, 'safe');
  assert.deepEqual(added[0].params, { page: 'https://x.com/blog/office-moving', query: 'office movers' });
});

test('a keyword the Analyst has not cleared (gate shut, or an older Analyst) never becomes a task', async () => {
  const { created } = await queuePredictedKeywords({ id: 1 }, {
    outlook: async () => ({ status: 'ok', keywords: [{ keyword: 'a', actionable: false }, { keyword: 'b' }] }),
    judge: async () => { throw new Error('nothing to judge'); },
  });
  assert.equal(created, 0);
});
