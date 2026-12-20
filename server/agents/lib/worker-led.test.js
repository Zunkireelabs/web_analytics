import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveBlockedRows, pickControlledRetries, reviewOnlyDecision, DEMOTED_ATTEMPTS_PER_DAY } from './worker-led.js';

const rec = (id, type, priority = 'medium', extra = {}) => ({ id, recommendation_type: type, priority, params: { page: `https://a.com/p${id}` }, finding_ids: [`f${id}`], ...extra });

test('a blocked item whose blocker clears is made eligible and persisted; one still blocked keeps its reason', async () => {
  const rows = [rec(1, 'meta-title', 'high', { blocked_reason: 'No url_file_map entry' }), rec(2, 'faq', 'low', { blocked_reason: 'template not designed' }), rec(3, 'meta-title')];
  const gates = { evaluate: async (type, params) => (params.page.endsWith('p1') ? { drop: null, blockedReason: null } : { drop: null, blockedReason: 'template not designed' }) };
  const saved = [];
  const out = await resolveBlockedRows(rows, gates, { refresh: async (id, v) => { saved.push([id, v]); } });
  assert.deepEqual({ tried: out.tried, cleared: out.cleared }, { tried: 2, cleared: 1 });
  assert.equal(rows[0].blocked_reason, null);
  assert.deepEqual(saved, [[1, { blockedReason: null, riskTier: 'safe' }]]);
  assert.equal(rows[1].blocked_reason, 'template not designed');
  assert.equal(out.stillBlocked[0].id, 2);
});

test('high priority blockers are resolved first, a throwing gate never aborts the rest, a dropped finding is left to the closer', async () => {
  const order = [];
  const rows = [rec(1, 'faq', 'low', { blocked_reason: 'x' }), rec(2, 'faq', 'high', { blocked_reason: 'x' }), rec(3, 'faq', 'medium', { blocked_reason: 'x' })];
  const gates = { evaluate: async (_t, p) => { order.push(p.page.slice(-2)); if (p.page.endsWith('p2')) throw new Error('boom'); if (p.page.endsWith('p3')) return { drop: 'soft-404' }; return { blockedReason: 'x' }; } };
  const out = await resolveBlockedRows(rows, gates, { refresh: async () => { throw new Error('must not write'); } });
  assert.deepEqual(order, ['p2', 'p3', 'p1']);
  assert.equal(out.dropped, 1);
  assert.equal(out.cleared, 0);
});

test('only the first N blocked items are re-checked (the day takes the top of the list)', async () => {
  const rows = Array.from({ length: 5 }, (_, i) => rec(i + 1, 'faq', 'medium', { blocked_reason: 'x' }));
  let calls = 0;
  await resolveBlockedRows(rows, { evaluate: async () => { calls++; return { blockedReason: 'x' }; } }, { refresh: async () => {}, limit: 2 });
  assert.equal(calls, 2);
});

test('capped items get a controlled retry: highest priority first, not within 20h of the last attempt, bounded per day', () => {
  const now = Date.parse('2026-12-03T06:00:00Z');
  const before = [rec(1, 'faq', 'low'), rec(2, 'faq', 'high'), rec(3, 'faq', 'high'), rec(4, 'faq', 'medium'), rec(5, 'faq')];
  const after = [before[4]]; // 5 passed the caps; 1-4 were held
  const summary = new Map([['f2', { lastAt: new Date(now - 2 * 3_600_000) }], ['f3', { lastAt: new Date(now - 30 * 3_600_000) }]]);
  const picked = pickControlledRetries(before, after, summary, { now, limit: 2 });
  assert.deepEqual(picked.map((r) => r.id), [3, 4], '#2 was tried 2h ago so it waits; the rest by priority up to the limit');
});

test('review-only decision: protected is taken for approval only, still-blocked never; a demoted generator is limited per day; the rest are prepared for approval', () => {
  const state = { demoted: new Map() };
  assert.deepEqual(reviewOnlyDecision(rec(1, 'meta-title'), null, { protectedHeld: true, isDemoted: false, state }), { take: true, reviewOnly: true, needsApproval: true });
  assert.equal(reviewOnlyDecision(rec(2, 'faq', 'medium', { blocked_reason: 'x' }), null, { protectedHeld: false, isDemoted: false, state }).take, false);
  const manual = reviewOnlyDecision(rec(3, 'translation'), { reason: "tier 'manual'" }, { protectedHeld: false, isDemoted: false, state });
  assert.deepEqual({ take: manual.take, reviewOnly: manual.reviewOnly }, { take: true, reviewOnly: true });
  let taken = 0;
  for (let i = 0; i < DEMOTED_ATTEMPTS_PER_DAY + 3; i++) if (reviewOnlyDecision(rec(10 + i, 'schema'), null, { protectedHeld: false, isDemoted: true, state }).take) taken++;
  assert.equal(taken, DEMOTED_ATTEMPTS_PER_DAY);
});

const nullCases = { openCase: async () => 1, recordStep: async () => {}, closeCase: async () => {} };
test('diagnoseDemotedGenerator: dominant reason goes to code repair; no reason or disabled repair is recorded as needing a person', async () => {
  const { diagnoseDemotedGenerator } = await import('./worker-led.js');
  const rows = [{ detail: 'schema JSON missing @type', n: 6 }, { detail: 'timeout', n: 1 }];
  const calls = [];
  const ok = await diagnoseDemotedGenerator(1, 'faq', { queryFn: async () => ({ rows }), escalate: async (a) => { calls.push(a); return { escalated: true }; }, cases: nullCases });
  assert.equal(ok.status, 'escalated'); assert.equal(ok.rootCause, 'schema JSON missing @type'); assert.equal(ok.count, 6); assert.equal(ok.total, 7);
  assert.deepEqual([calls[0].generatorId, calls[0].reason], ['faq', 'schema JSON missing @type']);
  const off = await diagnoseDemotedGenerator(1, 'faq', { queryFn: async () => ({ rows }), escalate: async () => ({ escalated: false, reason: 'disabled' }), cases: nullCases });
  assert.equal(off.status, 'needs-intervention'); assert.match(off.intervention, /disabled/);
  const none = await diagnoseDemotedGenerator(1, 'faq', { queryFn: async () => ({ rows: [{ detail: null, n: 4 }] }), escalate: async () => { throw new Error('must not be called'); }, cases: nullCases });
  assert.equal(none.status, 'no-evidence'); assert.match(none.intervention, /person/);
  const quiet = await diagnoseDemotedGenerator(1, 'faq', { queryFn: async () => ({ rows: [] }), escalate: async () => { throw new Error('unused'); }, cases: { openCase: async () => { throw new Error('no case for a quiet generator'); }, recordStep: async () => {}, closeCase: async () => {} } });
  assert.deepEqual([quiet.status, quiet.intervention], ['no-evidence', null]);
});

const fakeCases = () => { const log = []; return { log, openCase: async (sid, c) => { log.push(['open', c.kind, c.recommendationId]); return log.length; }, recordStep: async (id, k, d, o) => { log.push(['step', k, o?.status || null, o?.requiredIntervention || null, o?.affectedFiles || null]); }, closeCase: async (id, o) => { log.push(['close', o.status]); } }; };

test('blockedKind classifies the gates\' reasons', async () => {
  const { blockedKind } = await import('./worker-led.js');
  assert.equal(blockedKind('mapped file no longer exists on the base branch'), 'stale-mapping');
  assert.equal(blockedKind('No url_file_map entry matches this page'), 'missing-mapping');
  assert.equal(blockedKind('no insertion marker in the template'), 'template');
  assert.equal(blockedKind('something else'), 'other');
});

test('resolveBlockedRows records a case: a cleared blocker is repaired+validated; a still-blocked one says what a person must do; a template block is prepared and stored', async () => {
  const { resolveBlockedRows } = await import('./worker-led.js');
  const rows = [{ id: 1, recommendation_type: 'faq', priority: 'high', blocked_reason: 'No url_file_map entry matches', page: '/a', params: {} },
    { id: 2, recommendation_type: 'faq', priority: 'high', blocked_reason: 'no insertion marker in the template', page: '/b', params: {} }];
  const gates = { evaluate: async (_t, _p) => (_p === 'clear' ? {} : { blockedReason: 'still: no insertion marker in the template' }) };
  rows[0].params = 'clear';
  const cases = fakeCases();
  const res = await resolveBlockedRows(rows, gates, { refresh: async () => {}, cases, siteId: 9, prepare: async () => ({ status: 'prepared', file: 'src/b.njk', reason: 'prepared', plan: [{ marker: 'FAQ' }], validation: { passed: true, checks: [] } }) });
  assert.equal(res.cleared, 1); assert.equal(res.prepared, 1);
  const steps = cases.log.filter((l) => l[0] === 'step');
  assert.deepEqual(steps.filter((s) => s[2]).map((s) => s[2]), ['repaired', 'validated', 'needs-intervention', 'validated']);
  assert.match(steps.at(-1)[3], /Approve applying the prepared, validated template change to src\/b.njk/);
  assert.deepEqual(steps.at(-1)[4], ['src/b.njk']);
});

test('diagnoseDemotedGenerator records the case, and a proven repair restores the generator and closes it', async () => {
  const { diagnoseDemotedGenerator } = await import('./worker-led.js');
  const c1 = fakeCases();
  const d = await diagnoseDemotedGenerator(1, 'faq', { queryFn: async () => ({ rows: [{ detail: 'bad json', n: 5 }] }), escalate: async () => ({ escalated: true, prUrl: 'u' }), cases: c1 });
  assert.equal(d.status, 'escalated'); assert.deepEqual(c1.log.map((l) => l[0] + ':' + (l[1] || '')), ['open:generator', 'step:investigate', 'step:repair']);
  const c2 = fakeCases();
  const r = await diagnoseDemotedGenerator(1, 'faq', { queryFn: async () => { throw new Error('unused'); }, escalate: async () => { throw new Error('unused'); }, cases: c2, restore: async () => ({ restored: true, evidence: { ok: 3, repairRef: 'pr1' } }) });
  assert.equal(r.status, 'restored'); assert.deepEqual(c2.log.at(-1), ['close', 'resolved']);
});

test('diagnoseDemotedGenerator groups failures that differ only in quoted text or numbers (real data: blog-image carried a page title in every message), and ignores refusals', async () => {
  const { diagnoseDemotedGenerator } = await import('./worker-led.js');
  const rows = [1, 2, 3, 4].map((i) => ({ detail: `output-guard-failed: bad title "Page ${i}" at 4${i}`, n: 1 })).concat([{ detail: 'timeout', n: 2 }]);
  let sql = ''; const calls = [];
  const d = await diagnoseDemotedGenerator(1, 'g', { queryFn: async (q) => { sql = q; return { rows: rows.map((r) => ({ ...r })) }; }, escalate: async (a) => { calls.push(a); return { escalated: true }; }, cases: { openCase: async () => 1, recordStep: async () => {}, closeCase: async () => {} } });
  assert.doesNotMatch(sql, /refused/);
  assert.equal(d.count, 4); assert.equal(d.total, 6); assert.match(d.evidence[0], /^4x output-guard-failed/);
  assert.match(calls[0].reason, /^output-guard-failed: bad title "Page \d" at 4\d$/); // an exact stored message, so the code repair's own lookup still matches
});
