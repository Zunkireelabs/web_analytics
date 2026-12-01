import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseTopicsDoc, normalizeTopic, isClientTopic, syncClientTopics, holdOffTopicBlogs, enforceClientTopicsForSite, offTopicMergedBlogs } from './client-topics.js';

const DOC = `Proposed topic

Context

Your buyer has a business case. Do they have permission to act?

A purchase can make financial sense while creating risk.

What your price is saying before your sales team speaks

Explore how pricing shapes expectations.

When the founder’s conviction becomes the marketing strategy

Founders bring belief; the market has not confirmed it.`;

// A tiny fake database: answers the exact queries client-topics.js makes.
function fakeDb({ docs = [], gaps = [], recs = [], drafts = [] } = {}) {
  const log = [];
  const query = async (sql, params = []) => {
    log.push({ sql, params });
    if (/FROM brand_documents/.test(sql)) return { rows: docs };
    if (/SELECT topic FROM keyword_gaps WHERE site_id = \$1 AND source = 'user_request'/.test(sql)) return { rows: gaps.filter((g) => g.source === 'user_request') };
    if (/SELECT topic FROM keyword_gaps/.test(sql)) return { rows: gaps };
    if (/FROM keyword_gaps WHERE site_id = \$1 AND status = 'pending_review'/.test(sql)) return { rows: gaps.filter((g) => g.status === 'pending_review' && g.source !== 'user_request') };
    if (/FROM recommendations/.test(sql)) return { rows: recs };
    if (/FROM drafts/.test(sql) && /'implemented'/.test(sql)) return { rows: drafts.filter((d) => d.status === 'implemented') };
    if (/FROM drafts/.test(sql)) return { rows: drafts.filter((d) => d.status === 'draft') };
    return { rows: [] };
  };
  return { query, log };
}

describe('parseTopicsDoc', () => {
  test('reads heading/paragraph pairs after the title and the Context label', () => {
    const t = parseTopicsDoc(DOC);
    assert.deepEqual(t.map((x) => x.topic), ['Your buyer has a business case. Do they have permission to act?', 'What your price is saying before your sales team speaks', 'When the founder’s conviction becomes the marketing strategy']);
    assert.match(t[1].angle, /pricing shapes expectations/);
  });
  test('works without the Context label, drops duplicates, and ignores a document that is not in the format', () => {
    assert.equal(parseTopicsDoc('Title\n\nA topic\n\nIts angle\n\na topic!\n\nAgain').length, 1);
    assert.deepEqual(parseTopicsDoc('just one line'), []);
    assert.deepEqual(parseTopicsDoc(''), []);
  });
});

describe('isClientTopic', () => {
  test('matches the headline regardless of case, punctuation and curly quotes', () => {
    const t = parseTopicsDoc(DOC);
    assert.equal(isClientTopic("when the founder's conviction becomes the marketing strategy", t), true);
    assert.equal(isClientTopic('B2B email marketing best practices', t), false);
    assert.equal(isClientTopic(null, t), false);
    assert.equal(normalizeTopic('  A—B  '), 'a b');
  });
});

describe('syncClientTopics', () => {
  test('queues only topics not already in the queue, with the angle as the reason', async () => {
    const topics = parseTopicsDoc(DOC);
    const { query } = fakeDb({ gaps: [{ topic: 'What your price is saying before your sales team speaks' }] });
    const calls = [];
    const added = await syncClientTopics(8874, topics, { query, deps: { createUserKeywordGap: async (...a) => { calls.push(a); } } });
    assert.equal(added.length, 2);
    assert.equal(calls.length, 2);
    assert.match(calls[0][2], /Angle: A purchase can make financial sense/);
  });
});

describe('holdOffTopicBlogs', () => {
  test('sets aside other subjects, keeps the client topics and hand-requested ones, never deletes', async () => {
    const topics = parseTopicsDoc(DOC);
    const { query, log } = fakeDb({
      gaps: [{ id: 1, topic: 'b2b marketing agency bangalore', source: 'gsc_own_queries', status: 'pending_review' }, { id: 2, topic: 'My own request', source: 'user_request', status: 'pending_review' }],
      recs: [{ id: 10, params: { topic: 'b2b marketing agency bangalore' } }, { id: 11, params: { topic: 'my own request' } }, { id: 12, params: { topic: 'What your price is saying before your sales team speaks' } }],
      drafts: [{ id: 100, status: 'draft', input: { topic: 'AI influencer examples' } }, { id: 101, status: 'draft', input: { topic: 'What your price is saying before your sales team speaks' } }],
    });
    const abandoned = [];
    const r = await holdOffTopicBlogs(8874, topics, { query, deps: { markDraftAbandoned: async (site, id) => { abandoned.push(id); return { id }; } } });
    assert.deepEqual(r, { gapsRejected: 1, recommendationsDismissed: 1, draftsAbandoned: 1 });
    assert.deepEqual(abandoned, [100]);
    assert.ok(!log.some((l) => /DELETE/i.test(l.sql)));
  });
});

describe('enforceClientTopicsForSite', () => {
  test('a project with no topics document is left completely alone', async () => {
    const { query, log } = fakeDb({ docs: [{ name: 'Brand voice', content: DOC }] });
    assert.deepEqual(await enforceClientTopicsForSite(1, { query }), { enforced: false });
    assert.equal(log.length, 1); // only the brand-document lookup
  });
  test('a project with one queues its topics and holds the rest', async () => {
    const { query } = fakeDb({ docs: [{ name: 'Proposed topic', content: DOC }], drafts: [{ id: 5, status: 'draft', input: { topic: 'Off topic' } }] });
    const r = await enforceClientTopicsForSite(8874, { query, deps: { createUserKeywordGap: async () => {}, markDraftAbandoned: async () => ({}) } });
    assert.equal(r.enforced, true);
    assert.equal(r.topics, 3);
    assert.equal(r.queued, 3);
    assert.equal(r.draftsAbandoned, 1);
  });
});

describe('offTopicMergedBlogs', () => {
  test('lists merged blogs about other subjects and only lists them', async () => {
    const { query } = fakeDb({ drafts: [{ id: 1, status: 'implemented', input: { topic: 'B2B email' }, target_file_path: 'src/blog/a/index.njk' }, { id: 2, status: 'implemented', input: { topic: 'What your price is saying before your sales team speaks' } }] });
    assert.deepEqual(await offTopicMergedBlogs(8874, parseTopicsDoc(DOC), { query }), [{ id: 1, topic: 'B2B email', file: 'src/blog/a/index.njk' }]);
  });
});
