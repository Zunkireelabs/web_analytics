import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveAudience, planFor, audienceFitIssues, findAudienceIssues, evidenceOfRec, stampOf, audienceFromText, destinationIssue } from './audience-fit.js';
import { policyProblems } from './site-policy.js';
import { applyBlogEvidenceGate } from './blog-cycle/select.js';

// Zennly's real audiences come from the roster (the source of truth), not from a copy in this test.
const roster = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url), 'utf8'));
const noTargets = (p) => ({ ...p, audiences: p.audiences.map(({ blogTarget, ...a }) => a) }); // these suites build their own blog targets; the roster's real Zennly one is asserted in client-roster.test.js
const zennly = { id: 8872, url_file_map: { sitePolicy: noTargets(roster.clients.find((c) => c.siteId === 8872).sitePolicy) } };
const other = (id) => ({ id: roster.clients.find((c) => c.siteId === id)?.siteId ?? id, url_file_map: { sitePolicy: roster.clients.find((c) => c.siteId === id)?.sitePolicy } });
const post = (body, extra = {}) => ({ title: 'A post', sections: [{ heading: 'One', body }], ...extra });
const ids = (r) => r.issues.map((i) => i.patternId);

describe('resolving the audience', () => {
  test('the longest matching section decides, in both directions', () => {
    assert.equal(resolveAudience(zennly, { path: '/businesses/blog/no-shows' }).audience.id, 'business');
    assert.equal(resolveAudience(zennly, { path: 'https://zennly.io/blog/best-massage' }).audience.id, 'marketplace');
    assert.equal(resolveAudience(zennly, { path: '/businesses-near-me' }).audience.id, 'marketplace'); // /businesses is a section, not a text prefix
  });
  test('a declared audience never overrides the section', () => {
    const r = resolveAudience(zennly, { declared: 'marketplace', path: '/businesses/blog/x' });
    assert.equal(r.audience.id, 'business'); assert.match(r.conflict, /overridden/);
  });
  test('a declared audience the topic text contradicts is not trusted', () => {
    const r = resolveAudience(zennly, { declared: 'marketplace', text: 'how to reduce no-shows and manage your staff schedule' });
    assert.equal(r.status, 'unresolved');
  });
  test('an unknown declared id is ignored; topic text settles it only when it points one way', () => {
    assert.equal(resolveAudience(zennly, { declared: 'nonsense', text: 'how to find a salon near me' }).audience.id, 'marketplace');
    assert.equal(resolveAudience(zennly, { text: 'how to reduce no-shows for your clients' }).audience.id, 'business');
  });
  test('missing evidence abstains instead of guessing', () => {
    assert.equal(resolveAudience(zennly, { text: 'seasonal trends' }).status, 'unresolved');
    assert.equal(resolveAudience(zennly, { text: 'find a salon and reduce no-shows for your clients' }).status, 'unresolved'); // mixed topic
    assert.equal(audienceFromText(zennly, 'nothing relevant').id, null);
  });
  test('a site without audiences has nothing to resolve', () => {
    assert.equal(resolveAudience({ id: 1 }, { path: '/businesses', text: 'no-shows' }).status, 'none');
  });
});

describe('the plan carries the policy into the prompt', () => {
  test('names the reader, objective, tone and the other reader\'s language to avoid', () => {
    const t = planFor(zennly, resolveAudience(zennly, { path: '/businesses/blog/x' }), { topic: 'Fewer no-shows' });
    assert.match(t, /Business readers only/); assert.match(t, /business owners and managers/); assert.match(t, /Never use the other readers' language.*near me/);
    assert.equal(planFor({ id: 1 }, { status: 'none' }, { topic: 'x' }), '');
  });
});

describe('the finished article against its audience', () => {
  const market = 'Looking for a haircut near me? Find a salon, read reviews and book now to secure your appointment. Here is what to expect on your first visit.';
  const biz = 'Your clients forget appointments, and no-shows cost your business revenue. Booking software lets your staff fill the calendar. List your business and grow your business.';
  test('a clean article for each audience passes', () => {
    assert.deepEqual(ids(audienceFitIssues(zennly, post(market), 'marketplace')), []);
    assert.deepEqual(ids(audienceFitIssues(zennly, post(biz), 'business')), []);
  });
  test('business wording in a marketplace article is a wrong reader (and the reverse)', () => {
    assert.ok(ids(audienceFitIssues(zennly, post('Reduce no-shows and manage your staff and your clients with booking software.'), 'marketplace')).includes('audience-wrong-reader'));
    assert.ok(ids(audienceFitIssues(zennly, post('Find a salon near me, read reviews and compare prices.'), 'business')).includes('audience-wrong-reader'));
  });
  test('a mixed article is caught', () => {
    const r = audienceFitIssues(zennly, post(`${market} ${biz.replace('List your business and grow your business.', '')}`), 'marketplace');
    assert.ok(ids(r).includes('audience-mixed-messaging')); assert.ok(r.issues.every((i) => i.blocking && i.correction));
  });
  test('the other reader\'s call to action, or a link into its section, is wrong', () => {
    assert.ok(ids(audienceFitIssues(zennly, post(`${market} Own a salon? List your business today.`), 'marketplace')).includes('audience-wrong-cta'));
    assert.ok(ids(audienceFitIssues(zennly, post(`${market} [Join](/businesses/join)`), 'marketplace')).includes('audience-wrong-cta'));
    assert.ok(ids(audienceFitIssues(zennly, post(`${biz} Ready? Book now.`), 'business')).includes('audience-wrong-cta'));
  });
  test('one stray phrase is not enough to reject', () => {
    assert.deepEqual(ids(audienceFitIssues(zennly, post(`${market} Some owners say your business matters.`), 'marketplace')), []);
  });
  test('with no wording in the policy it abstains, non-blocking', () => {
    const bare = { url_file_map: { sitePolicy: { audiences: [{ id: 'a', who: 'x' }, { id: 'b', pathPrefix: '/b', who: 'y' }] } } };
    const r = audienceFitIssues(bare, post('anything'), 'a');
    assert.equal(r.abstained, true); assert.deepEqual(r.issues.map((i) => i.blocking), [false]);
  });
});

describe('the Quality Gate hook', () => {
  test('uses the stamped audience, not the text, and blocks in enforce, reports in log', () => {
    const c = post('Reduce no-shows and manage your staff and your clients.', { audience: { id: 'marketplace' } });
    assert.equal(findAudienceIssues('blog-outline', c, zennly, { mode: 'enforce' })[0].blocking, true);
    assert.equal(findAudienceIssues('blog-outline', c, zennly, { mode: 'log' })[0].blocking, false);
    assert.deepEqual(findAudienceIssues('blog-outline', c, zennly, { mode: 'off' }), []);
  });
  test('an unstamped post that cannot be classified is held', () => {
    const r = findAudienceIssues('blog-outline', post('Seasonal trends.', { topic: 'Seasonal trends' }), zennly, { mode: 'enforce' });
    assert.equal(r[0].patternId, 'audience-unresolved'); assert.equal(r[0].blocking, true);
  });
  test('only blog posts, and no other client is touched', () => {
    assert.deepEqual(findAudienceIssues('meta-title', post('x'), zennly, { mode: 'enforce' }), []);
    for (const c of roster.clients.filter((c) => c.siteId !== 8872)) {
      assert.deepEqual(findAudienceIssues('blog-outline', post('Reduce no-shows near me, list your business', { topic: 'x' }), other(c.siteId), { mode: 'enforce' }), [], c.name);
      assert.equal(resolveAudience(other(c.siteId), { path: '/businesses', text: 'no-shows' }).status, 'none', c.name);
    }
  });
});

describe('from topic to shipping decision', () => {
  const rec = (id, topic, params = {}) => ({ id, recommendation_type: 'blog-outline', params: { topic, ...params }, detecting_agents: ['content-gap'] });
  const gate = async (site, recs) => {
    const recorded = [];
    const r = await applyBlogEvidenceGate(site, recs, { mode: 'log', deps: {
      getIndex: async () => ({ entries: [] }),
      judge: async (_s, ts) => new Map(ts.map((t) => [t, { verdict: 'accept', source: 'judge', reasons: [], anchors: [] }])),
      gather: async () => ({ gsc: { relatedQueries: [], rankingPages: [] }, demand: { searchVolume: 40 }, coverage: null, signals: {} }),
      record: async (_s, d) => { recorded.push(d); }, recentRelevance: async () => new Map(), newsEnabled: async () => false,
    } });
    return { kept: r.kept, recorded };
  };
  const target = (urlPattern) => ({ ...zennly, url_file_map: { ...zennly.url_file_map, newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern } } } });
  const recs = () => [rec(1, 'How salons cut no-shows', { targetPath: '/businesses/blog/no-shows' }), rec(2, 'Finding a massage near me'), rec(3, 'Seasonal trends'),
    rec(4, 'Seasonal trends again', { clientRequested: true }), rec(5, 'Topic with wrong tag', { audience: 'marketplace', targetPath: '/businesses/blog/y' })];
  test('Zennly topics are stamped by section; unclassifiable ones are held; a person\'s request is left to the generator', async () => {
    // The blog target is the marketplace blog, so only marketplace posts can land in their own section; business topics are held for want of a destination.
    const { kept, recorded } = await gate(target('/blog/{slug}'), recs());
    assert.deepEqual(kept.map((r) => r.id), [2, 4]);
    assert.equal(kept[0].params.audience, 'marketplace');
    assert.equal(recorded.find((d) => d.recommendationId === 3).decision, 'rejected');
    assert.equal(recorded.find((d) => d.recommendationId === 1).decision, 'rejected');
  });
  test('with the blog target inside /businesses the business topics are stamped by section and kept', async () => {
    const { kept, recorded } = await gate(target('/businesses/blog/{slug}'), recs());
    assert.deepEqual(kept.map((r) => r.id), [1, 4, 5]);
    assert.equal(kept[0].params.audience, 'business');
    assert.equal(kept.find((r) => r.id === 5).params.audience, 'business'); // the section overrides the declared id
    assert.equal(recorded.find((d) => d.recommendationId === 1).audience, 'business');
  });
  test('a source page never decides: the topic does', async () => {
    const { kept } = await gate(target('/blog/{slug}'), [rec(7, 'Finding a massage near me', { page: '/businesses/pricing' })]);
    assert.equal(kept[0].params.audience, 'marketplace');
  });
  test('the stamp reaches the content and the gate with the same audience', () => {
    const r = resolveAudience(zennly, evidenceOfRec(rec(1, 'x', { audience: 'business', targetPath: '/businesses/blog/x' })));
    const c = post('Find a salon near me, read reviews, compare prices and book now.', { audience: stampOf(r) });
    assert.equal(c.audience.id, 'business');
    assert.ok(findAudienceIssues('blog-outline', c, zennly, { mode: 'enforce' }).some((i) => i.patternId === 'audience-wrong-reader' && i.blocking));
  });
  test('other clients\' topics and params pass through untouched', async () => {
    const recs = [rec(1, 'Topic one', { targetPath: '/businesses/x' }), rec(2, 'Topic two')];
    const before = JSON.stringify(recs);
    const { kept } = await gate({ id: 8874, url_file_map: { sitePolicy: { ownerRules: { stagingOnly: true } } } }, recs);
    assert.equal(JSON.stringify(kept), before);
  });
});

describe('policy shape', () => {
  test('the roster policy is valid, and terms/ctas must be lists of phrases', () => {
    assert.deepEqual(policyProblems(zennly.url_file_map.sitePolicy), []);
    assert.match(policyProblems({ audiences: [{ id: 'a', who: 'x', terms: 'no' }] })[0], /terms must be a list/);
  });
});

describe('source page is not the destination', () => {
  test('evidence keeps the page an idea came from apart from where the post is published', () => {
    const e = evidenceOfRec({ params: { topic: 'x', page: '/businesses/pricing', targetPath: '/blog/x' } });
    assert.equal(e.path, '/blog/x'); assert.equal(e.sourcePath, '/businesses/pricing');
    assert.equal(evidenceOfRec({ params: { topic: 'x', page: '/businesses/pricing' } }).path, null);
  });
  test('the topic text beats the source page; the source page only breaks a tie', () => {
    const a = resolveAudience(zennly, { text: 'how to find a salon near me', sourcePath: '/businesses/pricing' });
    assert.equal(a.audience.id, 'marketplace'); assert.equal(a.source, 'topic-text'); assert.match(a.conflict, /source page/);
    const b = resolveAudience(zennly, { text: 'seasonal trends', sourcePath: '/businesses/pricing' });
    assert.equal(b.audience.id, 'business'); assert.equal(b.source, 'source-page');
  });
  test('a source page in the default section says nothing', () => {
    assert.equal(resolveAudience(zennly, { text: 'seasonal trends', sourcePath: '/blog/some-post' }).status, 'unresolved');
  });
  test('the destination still decides over everything', () => {
    assert.equal(resolveAudience(zennly, { text: 'find a salon near me', sourcePath: '/blog/x', path: '/businesses/blog/y' }).audience.id, 'business');
  });
});

describe('where the post will really be published', () => {
  const withTarget = (urlPattern) => ({ ...zennly, url_file_map: { ...zennly.url_file_map, newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', ...(urlPattern ? { urlPattern } : {}) } } } });
  test('a business post cannot go live in the marketplace section, and the reverse', () => {
    assert.equal(destinationIssue(withTarget('/blog/{slug}'), 'business').patternId, 'audience-wrong-destination');
    assert.equal(destinationIssue(withTarget('/blog/{slug}'), 'marketplace'), null);
    assert.equal(destinationIssue(withTarget('/businesses/blog/{slug}'), 'business'), null);
    assert.equal(destinationIssue(withTarget('/businesses/blog/{slug}'), 'marketplace').patternId, 'audience-wrong-destination');
  });
  test('a reader with its own section needs a destination that proves it; the default reader does not', () => {
    assert.equal(destinationIssue(withTarget(null), 'business').patternId, 'audience-destination-unknown');
    assert.equal(destinationIssue(withTarget(null), 'marketplace'), null);
  });
  test('the gate applies it to the finished post, and a site with one audience is never touched', () => {
    const c = post('Reduce no-shows and manage your staff and your clients with booking software, list your business.', { audience: { id: 'business' }, title: 'Fewer no-shows' });
    assert.ok(findAudienceIssues('blog-outline', c, withTarget('/blog/{slug}'), { mode: 'enforce' }).some((i) => i.patternId === 'audience-wrong-destination' && i.blocking));
    assert.deepEqual(findAudienceIssues('blog-outline', c, withTarget('/businesses/blog/{slug}'), { mode: 'enforce' }), []);
    assert.equal(destinationIssue({ id: 1 }, 'business'), null);
  });
});

describe('wrong-audience validation beyond one phrase', () => {
  const market = 'Looking for a haircut near me? Find a salon, read reviews and book online to secure your appointment. Here is what to expect on your first visit.';
  const long = (extra) => `${market} ${Array(60).fill('Pick a place you trust and take your time over the choice.').join(' ')} ${extra}`;
  test('whole words only: "near media" is not "near me"', () => {
    assert.deepEqual(ids(audienceFitIssues(zennly, post('Our near media partners help you reduce staff costs somewhere. Reduce staff costs.'), 'business')), []);
  });
  test('plural, singular and hyphen spellings are the same phrase', () => {
    assert.ok(ids(audienceFitIssues(zennly, post(`${market} Fewer No Shows and a fuller calendar: cut no-show rates with your client reminders and your staff rota.`), 'marketplace')).length > 0);
  });
  test('one phrase said again and again is a reader even though it is one phrase', () => {
    const r = audienceFitIssues(zennly, post(`${market} Remember, your clients matter. Your clients choose. Your clients return. Your clients pay.`), 'marketplace');
    assert.ok(ids(r).some((i) => i.startsWith('audience-')), JSON.stringify(ids(r)));
  });
  test('the other reader\'s wording in the title and a heading outweighs a scattering in the body', () => {
    const c = { title: 'Reduce no-shows and win back your clients', sections: [{ heading: 'Manage your staff', body: market }, { heading: 'More', body: 'Nothing else here.' }] };
    assert.ok(ids(audienceFitIssues(zennly, c, 'marketplace')).some((i) => i.startsWith('audience-')));
  });
  test('when the other reader\'s language dominates, it is the wrong reader even if some of this reader\'s words are present', () => {
    const body = `Find a salon and read reviews. ${Array(5).fill('Reduce no-shows, train your staff, win your clients and manage your schedule with booking software.').join(' ')}`;
    assert.ok(ids(audienceFitIssues(zennly, post(body), 'marketplace')).includes('audience-wrong-reader'));
  });
  test('a stray phrase in a long, on-audience post is still not enough', () => {
    assert.deepEqual(ids(audienceFitIssues(zennly, post(long('Some owners say your business matters.')), 'marketplace')), []);
  });
});

describe('a stamp the site cannot honour', () => {
  test('a stamp naming an audience the site does not have is held, not passed', () => {
    const r = findAudienceIssues('blog-outline', post('Find a salon near me.', { audience: { id: 'retired' } }), zennly, { mode: 'enforce' });
    assert.equal(r[0].patternId, 'audience-unresolved'); assert.equal(r[0].blocking, true);
  });
});
