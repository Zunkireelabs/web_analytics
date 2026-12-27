import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shotUrlFor, itemContext, designShots, searchNote } from './design-shots.js';
import { withWorkerContext, workerContext } from '../../lib/worker-context.js';

const profile = { pages: [{ url: 'https://a.example/blog/one/', pageType: 'blog-article' }] };

test('an edit shows its own page, a new blog shows a real post, a foreign host shows nothing', () => {
  assert.equal(shotUrlFor(profile, 'faq', 'https://www.a.example/about'), 'https://www.a.example/about');
  assert.equal(shotUrlFor(profile, 'blog-outline', null), 'https://a.example/blog/one/');
  assert.equal(shotUrlFor(profile, 'faq', 'http://169.254.169.254/'), null);
});

test('the context carries the last refusal to the calls inside it only', async () => {
  const ctx = itemContext({}, { recommendation_type: 'faq', params: {} }, { lastReason: 'headings too large' });
  assert.match(ctx.note, /headings too large/);
  await withWorkerContext(ctx, async () => { await null; assert.equal(workerContext(), ctx); });
  assert.equal(workerContext(), null);
});

test('a page is photographed once, however many items use it', async () => {
  let launches = 0;
  const launchBrowserFn = async () => { launches++; return { newContext: async () => ({ newPage: async () => ({ goto: async () => {}, screenshot: async () => Buffer.from('x') }) }), close: async () => {} }; };
  const site = { url_file_map: { siteRoot: { designProfile: profile } } };
  for (let i = 0; i < 3; i++) assert.equal((await designShots(site, 'blog-outline', null, { launchBrowserFn })).length, 2);
  assert.equal(launches, 1);
});

test('the worker is told the page\'s own real searches, and only those', () => {
  const rows = [{ page: 'https://a.example/p', query: 'red shoes', impressions: 90, clicks: 1, avgPosition: 7.24 }, { page: 'https://a.example/other', query: 'hats', impressions: 500, clicks: 0, avgPosition: 3 }];
  const note = searchNote(rows, 'https://a.example/p/');
  assert.match(note, /"red shoes": 90 impressions, 1 clicks, position 7\.2/);
  assert.doesNotMatch(note, /hats/);
  assert.equal(searchNote(rows, null), '');
});

test('the worker gets the problem, the reason, when it is done, and who the client is', () => {
  const rec = { recommendation_type: 'faq', issue: 'No FAQ on this page', reason: '90 impressions for questions it does not answer', page: 'https://a.example/p', priority: 'high', params: {} };
  const { note } = itemContext({}, rec, null, [], { business: 'About this company: Removals in Northampton.' });
  for (const part of [/Problem: No FAQ on this page/, /90 impressions/, /Affected page: https:\/\/a\.example\/p/, /done when that problem is gone from the live page/, /Removals in Northampton/]) assert.match(note, part);
  assert.doesNotMatch(itemContext({}, { ...rec, recommendation_type: 'blog-outline' }, null, [], { business: 'About this company: X.' }).note, /About this company/);
  assert.doesNotMatch(itemContext({}, { recommendation_type: 'faq', params: {} }, null).note, /The task this is for|Who this is written for/);
});
