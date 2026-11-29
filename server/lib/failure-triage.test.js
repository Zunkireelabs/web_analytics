import test from 'node:test';
import assert from 'node:assert/strict';
import { groupUnrecognised, parseProposal, signatureFor, triageFailures, TRUST_AFTER } from './failure-triage.js';
import { classifyAbandonReason, failureShape, setLearnedRules, RETRY_POLICY } from './attempt-classification.js';

test('only failures no written rule recognises are grouped, by shape, most frequent first', () => {
  const g = groupUnrecognised([
    'Auto-ship failed: Cannot read properties of undefined (reading \'includes\')',
    'Auto-ship failed: Cannot read properties of undefined (reading \'includes\')',
    'Already on staging: the staging site already has this fix.', // recognised by a written rule
    'Widget 12 timed out at /a/b/c.js',
    'Widget 7 timed out at /x/y.js',
    'Widget 9 timed out at /q/r.js',
  ]);
  assert.equal(g.length, 2);
  assert.equal(g[0].count, 3);
  assert.match(g[0].shape, /Widget # timed out at <path>/);
  assert.equal(g[1].count, 2);
});

test('a worker answer is read only when it is a usable policy with a summary', () => {
  assert.deepEqual(parseProposal('Sure: {"policy":"needs_human","summary":"Sources are needed from the client."}'), { policy: 'needs_human', summary: 'Sources are needed from the client.' });
  assert.equal(parseProposal('{"policy":"delete_everything","summary":"x"}'), null);
  assert.equal(parseProposal('{"policy":"retry"}'), null);
  assert.equal(parseProposal('not json'), null);
});

test('a trusted learned rule makes the next identical failure recognised, but written rules still win', () => {
  const reason = 'Widget 5 timed out at /m/n.js';
  assert.equal(classifyAbandonReason(reason).recognised, false);
  setLearnedRules([{ shape: failureShape(reason), policy: RETRY_POLICY.RETRY, summary: 'A slow widget; a later attempt passes.' }]);
  const c = classifyAbandonReason('Widget 99 timed out at /other/file.js');
  assert.equal(c.recognised, true);
  assert.equal(c.retryPolicy, RETRY_POLICY.RETRY);
  // a written rule is untouched by learned ones
  assert.equal(classifyAbandonReason('Already on staging: x').retryPolicy, RETRY_POLICY.ALREADY_RESOLVED);
  setLearnedRules([]);
  assert.equal(classifyAbandonReason('Widget 99 timed out at /other/file.js').recognised, false);
});

// A tiny in-memory stand-in for the two tables the triage touches.
function fakeDb(reasons) {
  const mem = new Map(); let nextId = 1;
  const query = async (sql, params = []) => {
    if (/FROM delivery_items/.test(sql)) return { rows: reasons.map((r) => ({ blocked_reason: r })) };
    if (/SELECT id, status, occurrence_count/.test(sql)) { const r = [...mem.values()].find((m) => m.sig === params[0]); return { rows: r ? [r] : [] }; }
    if (/UPDATE agent_fix_memory SET occurrence_count = \$2/.test(sql)) { mem.get(params[0]).occurrence_count = params[1]; return { rows: [] }; }
    if (/SELECT status, occurrence_count, fix_pattern/.test(sql)) return { rows: [mem.get(params[0])] };
    if (/SET status = 'trusted'/.test(sql)) { mem.get(params[0]).status = 'trusted'; return { rows: [] }; }
    if (/FROM agent_fix_memory\s+WHERE problem_signature LIKE/.test(sql)) return { rows: [...mem.values()].filter((m) => m.status === 'trusted').map((m) => ({ shape: m.shape, fix_pattern: m.fix_pattern, summary: m.summary })) };
    throw new Error(`unexpected sql: ${sql.slice(0, 60)}`);
  };
  const record = async (a) => { const id = nextId++; mem.set(id, { id, sig: a.problemSignature, status: 'candidate', occurrence_count: 1, fix_pattern: a.fixPattern, shape: a.affectedPattern, summary: a.fixStrategy }); return id; };
  return { query, record, mem };
}

test('triage learns a needs_human failure and trusts it after enough sightings; already_resolved waits for approval', async () => {
  setLearnedRules([]);
  const reasons = [...Array(TRUST_AFTER)].map((_, i) => `Sources missing on post ${i}`).concat(['Sources missing on post 99'], [...Array(TRUST_AFTER)].map((_, i) => `Page ${i} is already published`));
  const db = fakeDb(reasons);
  const asked = [];
  const ask = async (_s, user) => { asked.push(user); return /Sources/.test(user) ? '{"policy":"needs_human","summary":"The client must supply sources."}' : '{"policy":"already_resolved","summary":"Already published."}'; };
  const r = await triageFailures({ query: db.query, ask, record: db.record });
  assert.equal(r.errors.length, 0, r.errors.join(';'));
  assert.equal(r.proposed, 2);
  assert.equal(r.trusted, 1); // only the needs_human one
  assert.equal(classifyAbandonReason('Sources missing on post 1234').retryPolicy, RETRY_POLICY.NEEDS_HUMAN);
  assert.equal(classifyAbandonReason('Page 8 is already published').recognised, false); // not applied until approved
  // a second pass does not ask the worker again about a shape it already holds
  const before = asked.length;
  await triageFailures({ query: db.query, ask, record: db.record });
  assert.equal(asked.length, before);
  setLearnedRules([]);
});

test('signatures are stable per shape', () => {
  assert.equal(signatureFor('a'), signatureFor('a'));
  assert.notEqual(signatureFor('a'), signatureFor('b'));
});

test('a person approves or rejects a pending rule; only pending learned rules can be decided', async () => {
  const calls = [];
  const query = async (sql, params = []) => {
    calls.push(sql.slice(0, 40));
    if (/UPDATE agent_fix_memory SET status = \$2/.test(sql)) return { rows: params[0] === 1 ? [{ id: 1 }] : [] };
    return { rows: [] };
  };
  const { decideRule } = await import('./failure-triage.js');
  assert.deepEqual(await decideRule(1, 'approve', { query }), { id: 1, status: 'trusted' });
  assert.deepEqual(await decideRule(1, 'reject', { query }), { id: 1, status: 'deprecated' });
  await assert.rejects(() => decideRule(2, 'approve', { query }), /No such pending rule/);
  await assert.rejects(() => decideRule(1, 'delete', { query }), /approve or reject/);
});
