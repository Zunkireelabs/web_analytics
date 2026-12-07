import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { applyPacing, applyConvergenceCap, applyRefusalCap, MAX_FAILED_ATTEMPTS, MAX_REFUSALS, MAX_RECOVERY_CYCLES, effectiveConvergenceCap } from './ship-pacing.js';

// Both collaborators are injectable, so this suite needs neither a database
// nor module mocks — the rules under test are pure candidate filtering.
const site = { id: 1, timezone: 'Asia/Kolkata' };
const never = async () => false;

function rec(id, { type = 'meta-title', findingIds = [`f${id}`] } = {}) {
  return { id, recommendation_type: type, finding_ids: findingIds };
}

// These two rules lived only on the unattended cron path. The manual bulk
// path (routes/action-center.js's executeSafeFixes) had neither, and it is
// the path that carries the volume: on 2026-09-01 three bulk runs drafted 61
// blog-outlines and opened one PR with 42 net-new blog posts. This module
// exists so both paths apply the identical rule.
describe('applyPacing: a topics-only site builds only its listed topics', () => {
  const mobilise = { id: 8874, timezone: 'Asia/Kathmandu', url_file_map: { newContentTargets: { 'blog-outline': { topicsOnly: true } } } };
  const blog = (id, topic) => ({ id, recommendation_type: 'blog-outline', params: { topic }, finding_ids: [`f${id}`] });
  const listed = async () => [{ topic: 'Can your positioning survive the comparison spreadsheet?' }];

  test('an old off-topic booking is held; the listed topic ships', async () => {
    const { paced, notes } = await applyPacing(mobilise, [blog(1, 'B2B marketing agency near me'), blog(2, 'Can your positioning survive the comparison spreadsheet?')], { recentDraftCheck: never, listedTopics: listed });
    assert.deepEqual(paced.map((r) => r.id), [2]);
    assert.match(notes.join(' '), /1 of 2 blog\(s\) held/);
  });
  test('fails closed: if the list cannot be read, no blog ships', async () => {
    const { paced } = await applyPacing(mobilise, [blog(2, 'Can your positioning survive the comparison spreadsheet?')], { recentDraftCheck: never, listedTopics: async () => { throw new Error('db down'); } });
    assert.deepEqual(paced, []);
  });
  test('other generators and other sites are untouched', async () => {
    const meta = { id: 3, recommendation_type: 'meta-title', finding_ids: ['f3'] };
    assert.deepEqual((await applyPacing(mobilise, [meta], { recentDraftCheck: never, listedTopics: listed })).paced.map((r) => r.id), [3]);
    assert.deepEqual((await applyPacing(site, [blog(9, 'anything')], { recentDraftCheck: never, listedTopics: async () => assert.fail('not read') })).paced.map((r) => r.id), [9]);
  });
});

describe('applyPacing', () => {
  test('thins a paced generator to one per run, keeping the highest-priority candidate', async () => {
    const candidates = [rec(1, { type: 'blog-outline' }), rec(2, { type: 'blog-outline' }), rec(3, { type: 'blog-outline' })];
    const { paced, notes } = await applyPacing(site, candidates, { recentDraftCheck: never });

    assert.deepEqual(paced.map((r) => r.id), [1], 'candidates arrive in priority order — the first survives');
    assert.match(notes[0], /taking 1 of 3/);
  });

  test('holds a paced generator entirely when one was published inside the gap window', async () => {
    const candidates = [rec(1, { type: 'blog-outline' }), rec(2, { type: 'blog-outline' })];
    const { paced, notes } = await applyPacing(site, candidates, { recentDraftCheck: async () => true });

    assert.deepEqual(paced, []);
    assert.match(notes[0], /held/);
  });

  test('never touches an unpaced generator — pacing is about publishing cadence, not throughput', async () => {
    const candidates = [rec(1, { type: 'meta-title' }), rec(2, { type: 'faq' }), rec(3, { type: 'meta-title' })];
    const { paced, notes } = await applyPacing(site, candidates, { recentDraftCheck: async () => true });

    assert.deepEqual(paced.map((r) => r.id), [1, 2, 3]);
    assert.deepEqual(notes, []);
  });

  test('a held blog does not take an ordinary fix down with it', async () => {
    const candidates = [rec(1, { type: 'blog-outline' }), rec(2, { type: 'meta-title' })];
    const { paced } = await applyPacing(site, candidates, { recentDraftCheck: async (siteId, type) => type === 'blog-outline' });

    assert.deepEqual(paced.map((r) => r.id), [2]);
  });

  // A blog someone asked for on the Analyst page is a request, not the agent
  // choosing what to publish next — so the cadence gap (which exists to pace
  // the agent's own initiative) doesn't apply, while the one-per-run rule,
  // which is what actually stops a burst, still does.
  test('a requested blog no longer jumps the gap: it waits for the project\'s blog day like every other blog', async () => {
    const requested = { ...rec(1, { type: 'blog-outline' }), params: { topic: 'best travel insurance', clientRequested: true } };
    const { paced, notes } = await applyPacing(site, [requested], { recentDraftCheck: async () => true });

    assert.deepEqual(paced, []);
    assert.match(notes[0], /held/);
  });

  test('a requested blog wins the single slot over agent-chosen ones, and only one ships', async () => {
    const candidates = [
      rec(1, { type: 'blog-outline' }),
      { ...rec(2, { type: 'blog-outline' }), params: { topic: 'best travel insurance', clientRequested: true } },
      { ...rec(3, { type: 'blog-outline' }), params: { topic: 'cheap flights', clientRequested: true } },
    ];
    const { paced } = await applyPacing(site, candidates, { recentDraftCheck: never });

    assert.deepEqual(paced.map((r) => r.id), [2], 'the first requested topic ships; the agent-chosen one and the second request wait');
  });

  test('two requested blogs never ship on the same run — the second waits for the next day', async () => {
    const candidates = [
      { ...rec(1, { type: 'blog-outline' }), params: { topic: 'a', clientRequested: true } },
      { ...rec(2, { type: 'blog-outline' }), params: { topic: 'b', clientRequested: true } },
    ];
    const { paced } = await applyPacing(site, candidates, { recentDraftCheck: never });

    assert.equal(paced.length, 1);
  });
});

// The churn this ends, measured on site 1 over three days: 623 drafts for 496
// distinct findings, single findings redrafted up to TEN times, every attempt
// abandoned. Abandoning un-hides a finding so it can be retried — right for a
// transient failure, wrong for a permanent one, and nothing told them apart.
describe('applyConvergenceCap', () => {
  test('drops a finding that has already failed the maximum number of times, with no recovery cycles yet earned', async () => {
    const attemptCounts = new Map([['f2', MAX_FAILED_ATTEMPTS]]);
    const { converged, notes } = await applyConvergenceCap(site, [rec(1), rec(2), rec(3)], { attemptCounts, recoveryCounts: new Map() });

    assert.deepEqual(converged.map((r) => r.id), [1, 3]);
    assert.match(notes[0], /held after 3 failed attempt/);
    assert.match(notes[0], /cap 3 after 0 recovery cycle/);
  });

  test('keeps a finding still under the cap — an early failure can genuinely be bad luck', async () => {
    const attemptCounts = new Map([['f1', MAX_FAILED_ATTEMPTS - 1]]);
    const { converged, notes } = await applyConvergenceCap(site, [rec(1)], { attemptCounts, recoveryCounts: new Map() });

    assert.deepEqual(converged.map((r) => r.id), [1]);
    assert.deepEqual(notes, []);
  });

  // A recommendation can carry several findings; one permanently-unfixable
  // component is enough to make the whole thing fail identically every run.
  test('uses the highest attempt count among a recommendation\'s findings', async () => {
    const attemptCounts = new Map([['fa', 0], ['fb', MAX_FAILED_ATTEMPTS + 4]]);
    const { converged } = await applyConvergenceCap(site, [rec(1, { findingIds: ['fa', 'fb'] })], { attemptCounts, recoveryCounts: new Map() });

    assert.deepEqual(converged, []);
  });

  test('a finding with no failure history is untouched', async () => {
    const { converged, notes } = await applyConvergenceCap(site, [rec(1), rec(2)], { attemptCounts: new Map() });

    assert.deepEqual(converged.map((r) => r.id), [1, 2]);
    assert.deepEqual(notes, []);
  });

  test('an empty candidate list short-circuits without consulting the store', async () => {
    let consulted = false;
    const { converged } = await applyConvergenceCap(site, [], {
      attemptCounts: new Proxy(new Map(), { get: () => { consulted = true; return undefined; } }),
    });

    assert.deepEqual(converged, []);
    assert.equal(consulted, false);
  });

  // The whole point of the 2026-09-06 autonomous-recovery change: a finding
  // that has already earned recovery cycles (lib/action-center-reconciler.js
  // re-detected it against live content and refreshed its params) gets a
  // HIGHER cap, not the same flat one — each cycle is a genuinely fresh,
  // independently-evidenced attempt, not a repeat of the one that already
  // failed 3 times.
  test('a finding that has already earned a recovery cycle survives past the flat cap', async () => {
    const attemptCounts = new Map([['f1', MAX_FAILED_ATTEMPTS]]);
    const recoveryCounts = new Map([['f1', 1]]);
    const { converged } = await applyConvergenceCap(site, [rec(1)], { attemptCounts, recoveryCounts });

    assert.deepEqual(converged.map((r) => r.id), [1], 'one recovery cycle raises the cap to 2*MAX_FAILED_ATTEMPTS — 3 attempts is still under it');
  });

  test('is held again once attempts exhaust the raised cap from an earned recovery cycle', async () => {
    const attemptCounts = new Map([['f1', MAX_FAILED_ATTEMPTS * 2]]);
    const recoveryCounts = new Map([['f1', 1]]);
    const { converged, notes } = await applyConvergenceCap(site, [rec(1)], { attemptCounts, recoveryCounts });

    assert.deepEqual(converged, []);
    assert.match(notes[0], /cap 6 after 1 recovery cycle/);
  });

  test('never fetches recovery history for a site with no failed attempts at all', async () => {
    let consulted = false;
    const { converged } = await applyConvergenceCap(site, [rec(1)], {
      attemptCounts: new Map(),
      recoveryCounts: new Proxy(new Map(), { get: () => { consulted = true; return undefined; } }),
    });

    assert.deepEqual(converged.map((r) => r.id), [1]);
    assert.equal(consulted, false, 'counts.size === 0 short-circuits before recovery history is ever read');
  });
});

describe('effectiveConvergenceCap', () => {
  test('is the flat cap with zero recovery cycles', () => {
    assert.equal(effectiveConvergenceCap(0), MAX_FAILED_ATTEMPTS);
    assert.equal(effectiveConvergenceCap(undefined), MAX_FAILED_ATTEMPTS);
  });

  test('grows by one full MAX_FAILED_ATTEMPTS per recovery cycle', () => {
    assert.equal(effectiveConvergenceCap(1), MAX_FAILED_ATTEMPTS * 2);
    assert.equal(effectiveConvergenceCap(MAX_RECOVERY_CYCLES), MAX_FAILED_ATTEMPTS * (MAX_RECOVERY_CYCLES + 1));
  });
});

// The refusal cap. Refusals are excluded from the learned score AND
// invisible to the convergence cap (which counts abandoned drafts, and a
// refusal never creates one), so before this a refusing item had no brake at
// all — site 1 had one direct-answer recommendation refused 22 times and
// still being re-drafted every hour.
describe('applyRefusalCap', () => {
  test('holds a recommendation once it has been refused MAX_REFUSALS times', async () => {
    const candidates = [rec(1), rec(2)];
    const refusalCounts = new Map([[1, MAX_REFUSALS]]);
    const { kept, notes } = await applyRefusalCap(site, candidates, { refusalCounts });

    assert.deepEqual(kept.map((r) => r.id), [2]);
    assert.match(notes[0], /held after 5 honest refusal/);
  });

  test('keeps one still under the cap — a refusal can start succeeding when the page changes', async () => {
    const refusalCounts = new Map([[1, MAX_REFUSALS - 1]]);
    const { kept, notes } = await applyRefusalCap(site, [rec(1)], { refusalCounts });

    assert.deepEqual(kept.map((r) => r.id), [1]);
    assert.equal(notes.length, 0, 'nothing was held, so nothing is reported');
  });

  test('is a no-op when the site has no refusal history at all', async () => {
    const { kept, notes } = await applyRefusalCap(site, [rec(1)], { refusalCounts: new Map() });
    assert.deepEqual(kept.map((r) => r.id), [1]);
    assert.equal(notes.length, 0);
  });
});

describe('applyPacing — one blog lane with booked days (owner decision 2026-11-18)', () => {
  const trend = (id, extra = {}) => ({ id, recommendation_type: 'blog-outline', finding_ids: [`t${id}`], params: { topic: `trend ${id}`, category: 'Insights', ...extra } });
  const keyword = (id, extra = {}) => ({ id, recommendation_type: 'blog-outline', finding_ids: [`k${id}`], params: { topic: `keyword ${id}`, ...extra } });
  const iso = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  const utc = { id: 1, timezone: 'UTC' };

  test('trend, keyword and hand-added blogs share ONE gap: a recent blog of any kind holds them all', async () => {
    const { paced } = await applyPacing(site, [trend(1), keyword(2)], { recentDraftCheck: async () => true });
    assert.deepEqual(paced, []);
  });

  test('one per run across both kinds, highest priority first', async () => {
    const { paced, notes } = await applyPacing(site, [trend(1), keyword(2), trend(3)], { recentDraftCheck: never });
    assert.deepEqual(paced.map((r) => r.id), [1]);
    assert.match(notes[0], /taking 1 of 3/);
  });

  test('the gap is the site\'s own blog_min_gap_days, for every kind', async () => {
    const seen = [];
    await applyPacing({ ...site, blog_min_gap_days: 7 }, [trend(1), keyword(2)], {
      recentDraftCheck: async (id, type, days, tz, filter) => { seen.push([days, filter]); return false; },
    });
    assert.deepEqual(seen, [[7, undefined]]);
  });

  test('a blog booked for a later day is held until that day', async () => {
    const { paced, notes } = await applyPacing(utc, [keyword(1, { scheduledFor: iso(2) })], { recentDraftCheck: never });
    assert.deepEqual(paced, []);
    assert.match(notes[0], /booked for later days/);
  });

  test('a blog whose day has come ships even though a blog was published inside the gap: the booking IS the gap', async () => {
    const { paced } = await applyPacing(utc, [keyword(1, { scheduledFor: iso(0) })], { recentDraftCheck: async () => true });
    assert.deepEqual(paced.map((r) => r.id), [1]);
  });

  test('overdue booked blogs go earliest day first, one per run, and unbooked blogs wait behind them', async () => {
    const { paced } = await applyPacing(utc, [keyword(5), keyword(2, { scheduledFor: iso(-1) }), trend(3, { scheduledFor: iso(-3) })], { recentDraftCheck: never });
    assert.deepEqual(paced.map((r) => r.id), [3]);
  });

  test('with blogs booked ahead and none due, an unbooked blog does not sneak in', async () => {
    const { paced } = await applyPacing(utc, [keyword(1, { scheduledFor: iso(3) }), keyword(2)], { recentDraftCheck: never });
    assert.deepEqual(paced, []);
  });

  test('a project with nothing booked is paced exactly as before', async () => {
    const { paced, notes } = await applyPacing(site, [keyword(1), keyword(2), keyword(3)], { recentDraftCheck: never });
    assert.deepEqual(paced.map((r) => r.id), [1]);
    assert.match(notes[0], /^blog-outline: taking 1 of 3/);
  });

  test('five blogs fit a fortnight: booked days 0, 3, 6, 9, 12', () => {
    const slots = []; for (let d = 0; d < 14; d += 3) slots.push(d);
    assert.deepEqual(slots, [0, 3, 6, 9, 12]);
  });
});

describe('applyPacing on a blog day', () => {
  const site = { id: 7, timezone: 'UTC' };
  const blogs = Array.from({ length: 9 }, (_, i) => ({ id: i + 1, recommendation_type: 'blog-outline', priority: 'medium', params: {} }));
  const fix = { id: 100, recommendation_type: 'meta-title', params: {} };
  test('takes a batch of up to 6, whatever the gap rule says, and leaves other kinds alone', async () => {
    const { paced, notes } = await applyPacing(site, [...blogs, fix], { recentDraftCheck: async () => true, countToday: async () => 0, blogMode: 'blog', blogMax: 6 });
    assert.deepEqual(paced.filter((r) => r.recommendation_type === 'blog-outline').map((r) => r.id), [1, 2, 3, 4, 5, 6]);
    assert.ok(paced.some((r) => r.id === 100));
    assert.match(notes.join(' '), /blog day, taking 6 of 9/);
  });
  test('blogs already drafted today count, so repeated passes cannot exceed the batch', async () => {
    const { paced } = await applyPacing(site, blogs, { countToday: async () => 4, blogMode: 'blog', blogMax: 6 });
    assert.deepEqual(paced.map((r) => r.id), [1, 2]);
    const none = await applyPacing(site, blogs, { countToday: async () => 6, blogMode: 'blog', blogMax: 6 });
    assert.equal(none.paced.length, 0);
  });
  test('booked-and-due blogs go first (earliest day), then hand-added topics, then the rest', async () => {
    const mix = [
      { id: 1, recommendation_type: 'blog-outline', params: {} },
      { id: 2, recommendation_type: 'blog-outline', params: { clientRequested: true } },
      { id: 3, recommendation_type: 'blog-outline', params: { scheduledFor: '2000-01-02' } },
      { id: 4, recommendation_type: 'blog-outline', params: { scheduledFor: '2000-01-01' } },
    ];
    const { paced } = await applyPacing(site, mix, { countToday: async () => 0, blogMode: 'blog', blogMax: 3 });
    assert.deepEqual(paced.map((r) => r.id).sort(), [2, 3, 4]);
  });
});

describe('prompt blogs have their own lane and day', () => {
  const prompt = (id) => ({ id, recommendation_type: 'blog-outline', params: { topic: `p${id}` }, finding_ids: [`ai-visibility:prompt:${id}`] });
  const keyword = (id) => ({ id, recommendation_type: 'blog-outline', params: { topic: `k${id}` }, finding_ids: [`f${id}`] });
  const base = { recentDraftCheck: async () => false, countToday: async () => 0, blogMax: 5, promptMax: 5 };

  test('on a prompt day a batch of up to promptMax ships, counting what was already drafted today', async () => {
    const list = Array.from({ length: 14 }, (_, i) => prompt(i + 1));
    const out = await applyPacing(site, list, { ...base, blogMode: 'normal', promptMode: 'prompt', countPromptToday: async () => 0 });
    assert.equal(out.paced.length, 5);
    const more = await applyPacing(site, list, { ...base, blogMode: 'normal', promptMode: 'prompt', countPromptToday: async () => 3 });
    assert.equal(more.paced.length, 2);
  });

  test('on any other day no prompt blog ships, and a blog day keeps its own ceiling for keyword blogs', async () => {
    const list = [prompt(1), prompt(2), keyword(3), keyword(4)];
    const out = await applyPacing(site, list, { ...base, blogMode: 'blog', promptMode: 'normal' });
    assert.deepEqual(out.paced.map((r) => r.id).sort(), [3, 4]);
  });

  test('prompt days off: prompt blogs are ordinary blogs and share the blog day batch', async () => {
    const list = [prompt(1), keyword(2)];
    const out = await applyPacing(site, list, { ...base, blogMode: 'blog', promptMode: 'off' });
    assert.deepEqual(out.paced.map((r) => r.id).sort(), [1, 2]);
  });
});
