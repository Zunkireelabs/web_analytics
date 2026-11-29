// THE SYSTEM LEARNS FROM ITS OWN FAILURES.
//
// A failure reason no written rule recognises (lib/attempt-classification.js) used to be labelled "agent logic is wrong" and shown as
// blocked/retry on the dashboard forever, until a person wrote a new rule. This module closes that loop, inside the worker's day:
//   1. collect the failure reasons nothing recognises (recent blocked delivery items), grouped by SHAPE (paths/numbers/URLs removed);
//   2. ask the Claude worker what each shape means: already done / needs a person / worth retrying, and why;
//   3. store the answer in agent_fix_memory (category 'other', source 'runtime-auto') as a candidate lesson;
//   4. trust it: retry / needs_human proposals become trusted after TRUST_AFTER sightings, because neither can hide a real problem.
//      'already_resolved' proposals stay candidates until a person approves them, because that is the one answer that removes an
//      item from view. Trusted rules reach the classifier through setLearnedRules, so the next run recognises the failure.
// Nothing here writes to a client's repo, and the stored text goes through sanitizeLessonText (rows can reach other clients' prompts).
import { createHash } from 'node:crypto';
import { query as defaultQuery } from '../db.js';
import { classifyAbandonReason, failureShape, setLearnedRules, RETRY_POLICY } from './attempt-classification.js';
import { recordFixOutcome } from '../agent-memory.js';

export const SIGNATURE_PREFIX = 'failure-triage:';
export const TRUST_AFTER = 3;
export const MAX_SHAPES_PER_RUN = 10;
const PROPOSABLE = new Set([RETRY_POLICY.ALREADY_RESOLVED, RETRY_POLICY.NEEDS_HUMAN, RETRY_POLICY.RETRY]);
const SAFE_TO_TRUST = new Set([RETRY_POLICY.NEEDS_HUMAN, RETRY_POLICY.RETRY]);

export const signatureFor = (shape) => `${SIGNATURE_PREFIX}${createHash('sha1').update(shape).digest('hex').slice(0, 16)}`;

/** Pure. Group raw failure reasons by shape, drop what a written rule already recognises, most frequent first. */
export function groupUnrecognised(reasons) {
  const byShape = new Map();
  for (const raw of reasons) {
    const text = String(raw || '').trim();
    if (!text || classifyAbandonReason(text).recognised) continue;
    const shape = failureShape(text);
    const g = byShape.get(shape) || { shape, count: 0, example: text.slice(0, 300) };
    g.count += 1;
    byShape.set(shape, g);
  }
  return [...byShape.values()].sort((a, b) => b.count - a.count);
}

/** Pure. Read the worker's JSON answer; null when it is not a usable proposal. */
export function parseProposal(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let o; try { o = JSON.parse(m[0]); } catch { return null; }
  if (!o || !PROPOSABLE.has(o.policy)) return null;
  const summary = String(o.summary || '').replace(/\s+/g, ' ').trim().slice(0, 240);
  if (!summary) return null;
  return { policy: o.policy, summary };
}

const SYSTEM = 'You triage failures of an automated website-fixing system. Reply with ONLY a JSON object: '
  + '{"policy":"already_resolved"|"needs_human"|"retry","summary":"<one plain sentence a client could read>"}. '
  + 'already_resolved = the work is already done or nothing is left to do (not a failure). '
  + 'needs_human = only a person can supply or decide something (sources, access, a design decision). '
  + 'retry = a transient problem (rate limit, network, a service being down) that a later attempt can pass. '
  + 'Never choose already_resolved unless the reason says the change is already present.';

/** Load the trusted learned rules into the classifier. Returns how many. */
export async function loadLearnedRules({ query = defaultQuery } = {}) {
  const { rows } = await query(
    `SELECT affected_pattern AS shape, fix_pattern, fix_strategy AS summary
       FROM agent_fix_memory
      WHERE problem_signature LIKE $1 AND status = 'trusted'`, [`${SIGNATURE_PREFIX}%`]);
  const rules = [];
  for (const r of rows) {
    let policy; try { policy = JSON.parse(r.fix_pattern || '{}').policy; } catch { policy = null; }
    if (policy) rules.push({ shape: r.shape, policy, summary: r.summary });
  }
  setLearnedRules(rules);
  return rules.length;
}

/**
 * One triage pass. `ask(system, user)` is the Claude worker call (injected, so this is testable). Failures are returned, never thrown:
 * the day's shipping must not depend on the learning step.
 */
export async function triageFailures({ query = defaultQuery, ask, days = 14, maxShapes = MAX_SHAPES_PER_RUN, record = recordFixOutcome } = {}) {
  const out = { shapes: 0, proposed: 0, trusted: 0, skipped: 0, errors: [] };
  const { rows } = await query(
    `SELECT blocked_reason FROM delivery_items
      WHERE retry_policy = 'item_defect' AND blocked_reason IS NOT NULL
        AND created_at > now() - ($1 || ' days')::interval`, [String(days)]).catch((err) => { out.errors.push(err.message); return { rows: [] }; });
  const groups = groupUnrecognised(rows.map((r) => r.blocked_reason));
  out.shapes = groups.length;

  for (const g of groups.slice(0, maxShapes)) {
    const signature = signatureFor(g.shape);
    try {
      const { rows: known } = await query('SELECT id, status, occurrence_count FROM agent_fix_memory WHERE problem_signature = $1 AND status != $2 LIMIT 1', [signature, 'deprecated']);
      let id = known[0]?.id;
      if (!id) {
        const answer = await ask(SYSTEM, `Failure reason (seen ${g.count} time(s) recently):\n${g.example}`);
        const proposal = parseProposal(answer);
        if (!proposal) { out.skipped += 1; continue; }
        id = await record({
          category: 'other', scope: 'repo', problemSignature: signature,
          symptoms: g.shape, affectedPattern: g.shape, fixStrategy: proposal.summary,
          fixPattern: JSON.stringify({ policy: proposal.policy }), outcome: 'success', sourceType: 'runtime-auto',
        });
        out.proposed += 1;
        // A row recorded now has been seen g.count times already.
        if (g.count > 1) await query('UPDATE agent_fix_memory SET occurrence_count = $2 WHERE id = $1', [id, g.count]);
      } else if (g.count > (known[0].occurrence_count || 0)) {
        await query('UPDATE agent_fix_memory SET occurrence_count = $2, updated_at = now() WHERE id = $1', [id, g.count]);
      }
      const { rows: cur } = await query('SELECT status, occurrence_count, fix_pattern FROM agent_fix_memory WHERE id = $1', [id]);
      const row = cur[0];
      let policy; try { policy = JSON.parse(row?.fix_pattern || '{}').policy; } catch { policy = null; }
      if (row && row.status === 'candidate' && row.occurrence_count >= TRUST_AFTER && SAFE_TO_TRUST.has(policy)) {
        await query("UPDATE agent_fix_memory SET status = 'trusted', updated_at = now() WHERE id = $1 AND status = 'candidate'", [id]);
        out.trusted += 1;
      }
    } catch (err) { out.errors.push(err.message); }
  }
  await loadLearnedRules({ query }).catch((err) => out.errors.push(err.message));
  return out;
}

/** What the system has learned and is waiting on a person for: "already done" proposals (the one answer that hides an item). */
export async function listPendingRules({ query = defaultQuery } = {}) {
  const { rows } = await query(
    `SELECT id, affected_pattern AS shape, fix_strategy AS summary, fix_pattern, occurrence_count, created_at
       FROM agent_fix_memory WHERE problem_signature LIKE $1 AND status = 'candidate' ORDER BY occurrence_count DESC, id DESC LIMIT 50`, [`${SIGNATURE_PREFIX}%`]);
  return rows.map((r) => { let policy = null; try { policy = JSON.parse(r.fix_pattern || '{}').policy; } catch { /* keep null */ } return { id: r.id, shape: r.shape, summary: r.summary, policy, seen: r.occurrence_count }; });
}

/** A person's decision on a proposed rule. Approve trusts it (and loads it into the classifier now); reject retires it. */
export async function decideRule(id, decision, { query = defaultQuery } = {}) {
  if (decision !== 'approve' && decision !== 'reject') throw Object.assign(new Error('decision must be approve or reject'), { status: 400 });
  const status = decision === 'approve' ? 'trusted' : 'deprecated';
  const { rows } = await query(
    `UPDATE agent_fix_memory SET status = $2, updated_at = now() WHERE id = $1 AND problem_signature LIKE $3 AND status = 'candidate' RETURNING id`,
    [Number(id), status, `${SIGNATURE_PREFIX}%`]);
  if (!rows.length) throw Object.assign(new Error('No such pending rule.'), { status: 404 });
  await loadLearnedRules({ query });
  return { id: rows[0].id, status };
}
