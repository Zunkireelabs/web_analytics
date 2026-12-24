import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { topicsAsLandingFor, retireBlogsForLanding, cleanupStageBlogsForLanding, enforceClientTopicsForSite, docHash, docTag } from './client-topics.js';

const LANDING = { url_file_map: { newContentTargets: { 'blog-outline': { topicsOnly: true }, 'landing-page': { mode: 'clone-sibling', topicsAsLandingPages: true } } } };
function fakeDb({ recs = [], drafts = [], docs = [], gaps = [], landingImplemented = false, requeued = 0 } = {}) {
  const log = [];
  const query = async (sql, params = []) => {
    log.push({ sql, params });
    if (/UPDATE keyword_gaps SET status = 'pending_review'/.test(sql)) return { rows: [], rowCount: requeued };
    if (/FROM brand_documents/.test(sql)) return { rows: docs };
    if (/SELECT topic, reason FROM keyword_gaps/.test(sql)) return { rows: gaps };
    if (/SELECT topic FROM keyword_gaps/.test(sql)) return { rows: gaps };
    if (/FROM recommendations/.test(sql)) return { rows: recs };
    if (/action_type = 'landing-page' AND status = 'implemented'/.test(sql)) return { rows: landingImplemented ? [{ '?column?': 1 }] : [] };
    if (/FROM drafts/.test(sql)) return { rows: drafts };
    return { rows: [], rowCount: 0 };
  };
  return { query, log };
}

describe('topicsAsLandingFor', () => {
  test('only a clone-sibling landing target with the flag', () => {
    assert.equal(topicsAsLandingFor(LANDING), true);
    assert.equal(topicsAsLandingFor({ url_file_map: { newContentTargets: { 'landing-page': { mode: 'clone-sibling' } } } }), false);
    assert.equal(topicsAsLandingFor({ url_file_map: { newContentTargets: { 'landing-page': { topicsAsLandingPages: true } } } }), false);
    assert.equal(topicsAsLandingFor(null), false);
  });
});

describe('retireBlogsForLanding', () => {
  test('dismisses open blog recommendations, abandons blog drafts, and re-queues the approved client topics behind a blog or behind nothing', async () => {
    const { query, log } = fakeDb({ recs: [{ id: 11 }, { id: 12 }], drafts: [{ id: 5 }, { id: 6 }], requeued: 14 });
    const abandoned = [];
    const r = await retireBlogsForLanding(8874, { query, deps: { markDraftAbandoned: async (site, id) => { abandoned.push([site, id]); return id === 5; } } });
    assert.deepEqual(r, { blogRecsDismissed: 2, blogDraftsAbandoned: 1, topicsRequeued: 14 });
    assert.deepEqual(abandoned, [[8874, 5], [8874, 6]]);
    const requeue = log.filter((l) => /UPDATE keyword_gaps SET status = 'pending_review'/.test(l.sql));
    assert.equal(requeue.length, 1);
    assert.ok(/status = 'accepted'/.test(requeue[0].sql) && /recommendation_type = 'blog-outline'/.test(requeue[0].sql));
    assert.deepEqual(requeue[0].params, [8874]);
    assert.ok(!log.some((l) => /DELETE/i.test(l.sql)), 'nothing is deleted');
  });
  test('a topic that already has a landing-page recommendation is outside the re-queue (safe to run every day)', async () => {
    const { query, log } = fakeDb({});
    await retireBlogsForLanding(1, { query, deps: { markDraftAbandoned: async () => true } });
    const sql = log.find((l) => /UPDATE keyword_gaps SET status = 'pending_review'/.test(l.sql)).sql;
    assert.match(sql, /recommendation_id IS NULL OR recommendation_id IN \(SELECT id FROM recommendations WHERE site_id = \$1 AND recommendation_type = 'blog-outline'\)/);
  });
  test('only blog-outline rows are read, so landing pages are never touched', async () => {
    const { query, log } = fakeDb({});
    await retireBlogsForLanding(1, { query, deps: { markDraftAbandoned: async () => true } });
    assert.ok(log.filter((l) => /FROM (recommendations|drafts)/.test(l.sql)).every((l) => /'blog-outline'/.test(l.sql)));
  });
});

describe('cleanupStageBlogsForLanding', () => {
  test('does nothing until a landing page has been merged', async () => {
    const { query } = fakeDb({ landingImplemented: false });
    const r = await cleanupStageBlogsForLanding(1, {}, { query, deps: { openTopicCleanupPr: async () => assert.fail('must not open') } });
    assert.deepEqual(r, { opened: false, reason: 'no-landing-page-merged-yet' });
  });
  test('then opens one removal PR in which every blog goes', async () => {
    const { query } = fakeDb({ landingImplemented: true });
    let seen;
    const r = await cleanupStageBlogsForLanding(1, { id: 1 }, { query, deps: { openTopicCleanupPr: async (site, o) => { seen = o; return { opened: true, prUrl: 'https://pr/1' }; } } });
    assert.equal(r.opened, true); assert.deepEqual(seen.subjects, []);
    const verdicts = await seen.judge([], ['A blog', 'Another']); assert.deepEqual([...verdicts.values()], [false, false]);
  });
  test('a failure is logged and never stops the daily step', async () => {
    const { query } = fakeDb({ landingImplemented: true });
    assert.equal(await cleanupStageBlogsForLanding(1, {}, { query, deps: { openTopicCleanupPr: async () => { throw new Error('x'); } } }), null);
  });
});

describe('enforceClientTopicsForSite on a landing-page-topics site', () => {
  test('no judge is called; blogs are retired and the cleanup is attempted', async () => {
    const content = 'topics\n\nA subject\n\nText.'; const hash = await docHash(content);
    const { query } = fakeDb({ docs: [{ id: 2, name: 'x', content }], gaps: [{ topic: 'A subject', reason: `${docTag(2, hash)} x`, source: 'user_request', status: 'pending_review' }], recs: [{ id: 11 }], drafts: [{ id: 5 }], landingImplemented: false });
    const r = await enforceClientTopicsForSite(8874, { site: LANDING, query, ask: { read: async () => assert.fail('already read'), judge: async () => assert.fail('no judge for landing topics') }, deps: { markDraftAbandoned: async () => true, createRequestedTopic: async () => {} } });
    assert.equal(r.enforced, true); assert.equal(r.asLanding, true);
    assert.equal(r.blogRecsDismissed, 1); assert.equal(r.blogDraftsAbandoned, 1); assert.equal(r.cleanup.reason, 'no-landing-page-merged-yet');
  });
});

test('a document topic marked as our own research is given back to the client before the topics are queued', async () => {
  const doc = { id: 2, name: 'Topics', content: 'x' };
  const { query, log } = fakeDb({ docs: [doc], gaps: [{ topic: 'T', reason: `${docTag(2, await docHash('x'))} Angle: a` }] });
  const r = await enforceClientTopicsForSite(8874, { site: LANDING, query, ask: {}, deps: { markDraftAbandoned: async () => true } });
  assert.equal(r.asLanding, true);
  const heal = log.findIndex((l) => /SET source = 'user_request'/.test(l.sql));
  assert.ok(heal >= 0 && heal < log.findIndex((l) => /SET status = 'pending_review'/.test(l.sql)));
  assert.match(log[heal].sql, /site_id = \$1 AND reason LIKE '\[doc %'/);
});
