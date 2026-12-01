import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTopic, docHash, docTag, parseDocTag, isListedTopic, readExtraction, readJudgement, syncDocumentTopics, topicsOnlyFor, currentSubjects, judgeAround, holdOffTopicBlogs, offTopicMergedBlogs, enforceClientTopicsForSite } from './client-topics.js';

// A tiny fake database answering the exact queries client-topics.js makes.
function fakeDb({ docs = [], gaps = [], recs = [], drafts = [] } = {}) {
  const log = [];
  const query = async (sql, params = []) => {
    log.push({ sql, params });
    if (/FROM brand_documents/.test(sql)) return { rows: docs };
    if (/reason LIKE '\[doc %'/.test(sql)) return { rows: gaps.filter((g) => String(g.reason || '').startsWith('[doc ')) };
    if (/source = 'user_request'/.test(sql)) return { rows: gaps.filter((g) => g.source === 'user_request') };
    if (/status = 'pending_review' AND source <> 'user_request'/.test(sql)) return { rows: gaps.filter((g) => g.status === 'pending_review' && g.source !== 'user_request') };
    if (/SELECT topic, reason FROM keyword_gaps/.test(sql)) return { rows: gaps };
    if (/FROM recommendations/.test(sql)) return { rows: recs };
    if (/FROM drafts/.test(sql) && /'implemented'/.test(sql)) return { rows: drafts.filter((d) => d.status === 'implemented') };
    if (/FROM drafts/.test(sql)) return { rows: drafts.filter((d) => d.status === 'draft') };
    return { rows: [] };
  };
  return { query, log };
}

const STRICT = { url_file_map: { newContentTargets: { 'blog-outline': { topicsOnly: true } } } };
const TOPIC_LIST = { id: 2, name: 'Anything at all', content: 'Our content wishlist\n\nWhat your price says\n\nHow pricing shapes expectations.\n\nWhen founders drive strategy\n\nFounder belief versus market proof.' };
const VOICE = { id: 1, name: 'Writing rules', content: 'Never use the word studio.' };
const extractionFor = (doc) => (doc.id === 2 ? { listsTopics: true, topics: [{ topic: 'What your price says', angle: 'Pricing shapes expectations.' }, { topic: 'When founders drive strategy', angle: 'Founder belief versus market proof.' }] } : { listsTopics: false, topics: [] });
const readerFor = (docs) => async (system, user) => extractionFor(docs.find((d) => user.includes(d.content.slice(0, 30))));

describe('pure helpers', () => {
  test('headlines compare regardless of case, punctuation and curly quotes', () => {
    assert.equal(isListedTopic("when the founder's conviction rules", [{ topic: 'When the founder’s conviction rules!' }]), true);
    assert.equal(isListedTopic('something else', [{ topic: 'x' }]), false);
    assert.equal(normalizeTopic('  A—B  '), 'a b');
  });
  test('the document tag round-trips and an edit changes the hash', async () => {
    const h = await docHash('abc');
    assert.deepEqual(parseDocTag(`${docTag(7, h)} Angle: x`), { docId: 7, hash: h });
    assert.equal(parseDocTag('plain reason'), null);
    assert.notEqual(await docHash('abc'), await docHash('abd'));
  });
  test('an extraction is read only when it says the document lists topics; junk is ignored', () => {
    assert.equal(readExtraction({ listsTopics: false, topics: [{ topic: 'x' }] }).length, 0);
    assert.equal(readExtraction({ listsTopics: true, topics: [{ topic: 'A' }, { topic: 'a!' }, { topic: '' }, { topic: 'x'.repeat(300) }] }).length, 1);
    assert.deepEqual(readExtraction(null), []);
  });
  test('a judgement must answer every candidate or it is not used', () => {
    assert.equal(readJudgement({ results: [{ index: 0, around: true }] }, 2), null);
    assert.equal(readJudgement({ results: [{ index: 0, around: true }, { index: 1, around: false }] }, 2).get(1), false);
    assert.equal(readJudgement({}, 1), null);
  });
});

describe('syncDocumentTopics: any document, any name', () => {
  test('a topic list is read and queued with its tag; a voice guide yields nothing', async () => {
    const docs = [TOPIC_LIST, VOICE];
    const { query } = fakeDb({ docs });
    const calls = [];
    const r = await syncDocumentTopics(8874, { query, ask: readerFor(docs), deps: { createUserKeywordGap: async (...a) => { calls.push(a); } } });
    assert.deepEqual(r, { docsRead: 2, queued: 2 });
    assert.equal(calls.length, 2);
    assert.match(calls[0][2], /^\[doc 2:[0-9a-f]{8}\] Angle: Pricing shapes expectations/);
  });
  test('a document already read is not read again, and an edited one is', async () => {
    const hash = await docHash(TOPIC_LIST.content);
    const gaps = [{ topic: 'What your price says', reason: `${docTag(2, hash)} Angle: x`, source: 'user_request', status: 'pending_review' }];
    let asked = 0;
    const ask = async () => { asked++; return { listsTopics: false, topics: [] }; };
    await syncDocumentTopics(1, { query: fakeDb({ docs: [TOPIC_LIST], gaps }).query, ask, deps: { createUserKeywordGap: async () => {} } });
    assert.equal(asked, 0, 'unchanged: no model call');
    await syncDocumentTopics(1, { query: fakeDb({ docs: [{ ...TOPIC_LIST, content: `${TOPIC_LIST.content}\n\nNew one\n\nIts angle.` }], gaps }).query, ask, deps: { createUserKeywordGap: async () => {} } });
    assert.equal(asked, 1, 'edited: read again');
  });
  test('a topic already in the queue under any status is never queued twice', async () => {
    const docs = [TOPIC_LIST];
    const gaps = [{ topic: 'what your price says', reason: 'older', source: 'claude_research', status: 'dismissed' }];
    const calls = [];
    await syncDocumentTopics(1, { query: fakeDb({ docs, gaps }).query, ask: readerFor(docs), deps: { createUserKeywordGap: async (...a) => { calls.push(a[1]); } } });
    assert.deepEqual(calls, ['When founders drive strategy']);
  });
  test('a failed read changes nothing and is retried next run', async () => {
    const r = await syncDocumentTopics(1, { query: fakeDb({ docs: [TOPIC_LIST] }).query, ask: async () => { throw new Error('worker offline'); }, deps: { createUserKeywordGap: async () => assert.fail('must not queue') } });
    assert.deepEqual(r, { docsRead: 0, queued: 0 });
  });
});

describe('currentSubjects', () => {
  test('only topics from documents as they are now count', async () => {
    const hash = await docHash(TOPIC_LIST.content);
    const gaps = [{ topic: 'Current', reason: `${docTag(2, hash)} x` }, { topic: 'From an old edit', reason: `${docTag(2, 'deadbeef')} x` }, { topic: 'From a deleted doc', reason: `${docTag(99, hash)} x` }];
    assert.deepEqual(await currentSubjects(1, { query: fakeDb({ docs: [TOPIC_LIST], gaps }).query }), [{ topic: 'Current' }]);
  });
});

describe('holdOffTopicBlogs: around the subjects, not exactly them', () => {
  const subjects = [{ topic: 'What your price says' }];
  const verdictBy = (map) => async (system, user) => ({ results: [...user.split('Candidates:\n')[1].split('\n')].map((l) => { const m = /^(\d+)\. (.*)$/.exec(l); return { index: Number(m[1]), around: map[m[2]] === true }; }) });

  test('sets aside what is not around, keeps what is, keeps hand-requested, and never deletes', async () => {
    const { query, log } = fakeDb({
      gaps: [{ id: 1, topic: 'b2b agency bangalore', source: 'gsc_own_queries', status: 'pending_review' }, { id: 2, topic: 'My own request', source: 'user_request', status: 'pending_review' }, { id: 3, topic: 'How a price tier changes what buyers expect', source: 'claude_research', status: 'pending_review' }],
      recs: [{ id: 10, params: { topic: 'b2b agency bangalore' } }, { id: 11, params: { topic: 'my own request' } }],
      drafts: [{ id: 100, status: 'draft', input: { topic: 'AI influencer examples' } }, { id: 101, status: 'draft', input: { topic: 'What your price says' } }],
    });
    const abandoned = [];
    const r = await holdOffTopicBlogs(1, subjects, { query, ask: verdictBy({ 'How a price tier changes what buyers expect': true }), deps: { markDraftAbandoned: async (s, id) => { abandoned.push(id); return { id }; } } });
    assert.deepEqual(r, { gapsRejected: 1, recommendationsDismissed: 1, draftsAbandoned: 1, judged: true });
    assert.deepEqual(abandoned, [100]);
    assert.ok(!log.some((l) => /DELETE/i.test(l.sql)));
  });
  test('when the judge is unavailable nothing is set aside', async () => {
    const { query, log } = fakeDb({ gaps: [{ id: 1, topic: 'unrelated', source: 'gsc_own_queries', status: 'pending_review' }], drafts: [{ id: 5, status: 'draft', input: { topic: 'unrelated' } }] });
    const r = await holdOffTopicBlogs(1, subjects, { query, ask: async () => { throw new Error('offline'); }, deps: { markDraftAbandoned: async () => assert.fail('must not abandon') } });
    assert.deepEqual(r, { gapsRejected: 0, recommendationsDismissed: 0, draftsAbandoned: 0, judged: false }); // judged:false tells the schedule it is not cleared, so it writes nothing new
    assert.ok(!log.some((l) => /UPDATE/i.test(l.sql)));
  });
  test('a judgement that skips a candidate is not used', async () => {
    assert.equal(await judgeAround(1, subjects, ['a', 'b'], { ask: async () => ({ results: [{ index: 0, around: false }] }) }), null);
  });
});

describe('offTopicMergedBlogs', () => {
  test('lists merged blogs that are not around the subjects, and only lists', async () => {
    const hash = await docHash(TOPIC_LIST.content);
    const { query, log } = fakeDb({ docs: [TOPIC_LIST], gaps: [{ topic: 'What your price says', reason: `${docTag(2, hash)} x` }], drafts: [{ id: 1, status: 'implemented', input: { topic: 'B2B email tips' }, target_file_path: 'src/blog/a/index.njk' }, { id: 2, status: 'implemented', input: { topic: 'What your price says' } }] });
    const out = await offTopicMergedBlogs(1, { query, ask: async () => ({ results: [{ index: 0, around: false }] }) });
    assert.deepEqual(out, [{ id: 1, topic: 'B2B email tips', file: 'src/blog/a/index.njk' }]);
    assert.ok(!log.some((l) => /UPDATE|DELETE/i.test(l.sql)));
  });
});

describe('strict is per site', () => {
  test('only a site that opts in is held to its documents', () => {
    assert.equal(topicsOnlyFor(STRICT), true);
    assert.equal(topicsOnlyFor({ url_file_map: { newContentTargets: { 'blog-outline': {} } } }), false);
    assert.equal(topicsOnlyFor(null), false);
  });
  test('another client with a topic-list document is left completely alone: nothing read, queued or set aside', async () => {
    const { query, log } = fakeDb({ docs: [TOPIC_LIST], drafts: [{ id: 5, status: 'draft', input: { topic: 'General B2B tips' } }] });
    const r = await enforceClientTopicsForSite(8862, { site: { url_file_map: {} }, query, ask: { read: async () => assert.fail('must not read'), judge: async () => assert.fail('must not judge') }, deps: { createUserKeywordGap: async () => assert.fail('no queue'), markDraftAbandoned: async () => assert.fail('no abandon') } });
    assert.equal(r.enforced, false);
    assert.equal(log.length, 0, 'no database access at all');
  });
});

describe('enforceClientTopicsForSite', () => {
  test('a project whose documents list no subjects is left alone', async () => {
    const { query, log } = fakeDb({ docs: [VOICE], drafts: [{ id: 5, status: 'draft', input: { topic: 'anything' } }] });
    const r = await enforceClientTopicsForSite(1, { site: STRICT, query, ask: { read: async () => ({ listsTopics: false, topics: [] }), judge: async () => assert.fail('must not judge') }, deps: { createUserKeywordGap: async () => assert.fail('no queue'), markDraftAbandoned: async () => assert.fail('no abandon') } });
    assert.equal(r.enforced, false);
    assert.ok(!log.some((l) => /UPDATE/i.test(l.sql)));
  });
  test('a project with a topic list queues it and holds what is not around it', async () => {
    const created = [];
    // After the first sync the queue holds the tagged topics, so build the fake to reflect them for the second step.
    const hash = await docHash(TOPIC_LIST.content);
    const gaps = [{ topic: 'What your price says', reason: `${docTag(2, hash)} x`, source: 'user_request', status: 'pending_review' }];
    const { query } = fakeDb({ docs: [TOPIC_LIST], gaps, drafts: [{ id: 5, status: 'draft', input: { topic: 'Off topic' } }] });
    const r = await enforceClientTopicsForSite(8874, { site: STRICT, query, ask: { read: async () => assert.fail('already read'), judge: async () => ({ results: [{ index: 0, around: false }] }) }, deps: { createUserKeywordGap: async (...a) => created.push(a), markDraftAbandoned: async () => ({}) } });
    assert.equal(r.enforced, true);
    assert.equal(r.subjects, 1);
    assert.equal(r.draftsAbandoned, 1);
  });
});
