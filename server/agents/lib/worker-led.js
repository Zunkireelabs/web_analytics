// WORKER-LED FIXING (owner's rule, 2026-12-02). What the overnight agents found is not filtered out as "not eligible" by the server: the Claude worker takes the top of the list,
// clears what is in the way, and fixes it. Three kinds of thing used to hold an issue back; each now has a recovery step instead of a refusal:
//
//   blocked (no file mapped, stale mapping, template/design not ready)
//        -> the gates run again with their self-heal on (discover tiers, the worker-assisted file lookup, stale-mapping repair, template and design repair). Only an item
//           whose blocker really cleared is drafted; one that is still blocked keeps its exact reason on the card and is reported, never forced.
//   generator not safe / demoted by what it did before
//        -> the fix IS prepared and validated (quality gate, rendering gate), but it is left as a draft for a person to approve (review-only) instead of shipping unattended.
//           A demoted generator gets at most a few such attempts a day; one that succeeds is what restores its standing (generator-learning.js), nothing here does.
//   failure / refusal caps (an item that failed or was refused many times)
//        -> one controlled retry per item per day, at most a few per site, never within 20 hours of the last attempt, and review-only. The reconciler's own re-detection
//           (action-center-reconciler.js) still runs and still raises the caps; this is the retry that follows it.
//
// NEVER bypassed: protected pages (a title/meta/canonical/content change to a page that already earns clicks or impressions), a fix measured to have made a page worse
// (suppressions), a draft that fails the quality or rendering gate, and the daily ceiling. Pure helpers here take everything as arguments so they test without a database.
import { riskTierForGenerator } from './risk-tiers.js';
import * as history from '../../store/recovery-cases.js';
import { MISLABELED_OUTAGE_DETAIL } from './generator-learning.js';
import { operatorDetail } from '../../lib/errors.js';

export const DEMOTED_ATTEMPTS_PER_DAY = Number(process.env.WORKER_DEMOTED_ATTEMPTS_PER_GENERATOR) || 3;
export const CAPPED_RETRIES_PER_DAY = Number(process.env.WORKER_CAPPED_RETRIES_PER_SITE) || 60;
export const RETRY_COOLDOWN_MS = 20 * 3_600_000;
export const BLOCKED_RESOLVE_LIMIT = Number(process.env.WORKER_BLOCKED_RESOLVE_LIMIT) || 60;

const PRIORITY = { critical: 0, high: 1, medium: 2, low: 3 };
const rank = (r) => PRIORITY[r?.priority] ?? 2;

/**
 * Re-runs the gates (with self-heal) for the blocked rows, highest priority first, and clears the block of every one that now resolves.
 * @param {object[]} rows open recommendations (mutated in place when a block clears)
 * @param {{evaluate:Function}} gates createRecommendationGates(...)
 * @param {{refresh:Function}} store refreshRecommendationBlockState
 * @returns {Promise<{tried:number, cleared:number, stillBlocked:{id:number,type:string,reason:string}[], dropped:number}>}
 */
/** Which kind of recovery a block is, from the reason the gates gave. */
export function blockedKind(reason) {
  const r = String(reason || '').toLowerCase();
  if (/stale|no longer exists|file.*(gone|missing|not found)|moved/.test(r)) return 'stale-mapping';
  if (/template|design|slot|marker|insertion|layout/.test(r)) return 'template';
  if (/no (source )?file|not mapped|url_file_map|no mapping|unmapped|mapping/.test(r)) return 'missing-mapping';
  return 'other';
}

export async function resolveBlockedRows(rows, gates, { refresh, limit = BLOCKED_RESOLVE_LIMIT, log = () => {}, cases = history, siteId = null, prepare = null } = {}) {
  const blocked = rows.filter((r) => r.blocked_reason).sort((a, b) => rank(a) - rank(b)).slice(0, limit);
  const out = { tried: 0, cleared: 0, stillBlocked: [], dropped: 0 };
  for (const rec of blocked) {
    out.tried++;
    let verdict;
    try { verdict = await gates.evaluate(rec.recommendation_type, rec.params); } catch (err) { verdict = { drop: null, blockedReason: rec.blocked_reason, error: err.message }; }
    if (verdict.drop) { out.dropped++; continue; } // the existing reconciler/close path owns closing a finding that is no longer real
    const sid = siteId ?? rec.site_id ?? rec.params?.siteId ?? null;
    const caseId = sid != null ? await cases.openCase(sid, { kind: blockedKind(rec.blocked_reason), recommendationId: rec.id, generatorId: rec.recommendation_type, page: rec.page || rec.params?.page || null, originalFailure: rec.blocked_reason }) : null;
    if (!verdict.blockedReason) {
      const was = String(rec.blocked_reason).slice(0, 120);
      const riskTier = riskTierForGenerator(rec.recommendation_type);
      await refresh(rec.id, { blockedReason: null, riskTier });
      rec.blocked_reason = null;
      rec.risk_tier = riskTier;
      out.cleared++;
      // the gates re-ran with their repair on and the block is gone: that re-run IS the validation; the retry of the original item follows in this same pass
      await cases.recordStep(caseId, 'repair', `blocker cleared by the gates' self-repair (was: ${was})`, { ok: true, status: 'repaired', rootCause: was });
      await cases.recordStep(caseId, 'validate', 'gates re-evaluated the item with no remaining blocker', { ok: true, status: 'validated', validation: { passed: true, checks: [{ name: 'gates-reevaluated', ok: true }] } });
      log(`${rec.recommendation_type} #${rec.id}: blocker cleared (was: "${was}"), now eligible.`);
    } else {
      out.stillBlocked.push({ id: rec.id, type: rec.recommendation_type, reason: String(verdict.blockedReason).slice(0, 240) });
      await cases.recordStep(caseId, 'investigate', 'repair ran, still blocked', { ok: false, rootCause: String(verdict.blockedReason).slice(0, 300),
        requiredIntervention: `Still blocked after the self-repair: ${String(verdict.blockedReason).slice(0, 300)}. A person must fix the mapping or template for ${rec.page || rec.params?.page || 'this page'}.`, status: 'needs-intervention' });
      // A template block gets one more repair: inspect the real page and file and prepare the placement (template-preparer.js). It is validated and stored, never applied here.
      if (prepare && blockedKind(rec.blocked_reason) === 'template') {
        const prep = await prepare(rec).catch((err) => ({ status: 'blocked', reason: `preparer error: ${operatorDetail(err)}` }));
        if (prep?.status === 'prepared') {
          await cases.recordStep(caseId, 'repair', prep.reason, { ok: true, affectedFiles: [prep.file], status: 'validated', validation: prep.validation, rootCause: `no AI-managed placement in ${prep.file}`,
            requiredIntervention: `Approve applying the prepared, validated template change to ${prep.file} (adds ${prep.plan.map((p) => p.marker).join(', ')}).` });
          out.prepared = (out.prepared || 0) + 1;
        } else if (prep) {
          await cases.recordStep(caseId, 'repair', `template preparation did not pass: ${prep.reason}`, { ok: false, validation: prep.validation });
        }
      }
    }
  }
  return out;
}

/**
 * Of the items the caps held back, which get a controlled retry today. Pure.
 * @param {object[]} before  candidates before the caps ran
 * @param {object[]} after   candidates the caps kept
 * @param {Map<string,{lastAt:Date|string}>} attemptSummary attemptSummaryByFinding
 */
export function pickControlledRetries(before, after, attemptSummary, { now = Date.now(), limit = CAPPED_RETRIES_PER_DAY, cooldownMs = RETRY_COOLDOWN_MS } = {}) {
  const kept = new Set(after.map((r) => r.id));
  const held = before.filter((r) => !kept.has(r.id)).sort((a, b) => rank(a) - rank(b));
  const retry = [];
  for (const rec of held) {
    if (retry.length >= limit) break;
    const lastAt = Math.max(0, ...(rec.finding_ids || []).map((f) => new Date(attemptSummary?.get(f)?.lastAt || 0).getTime()));
    if (now - lastAt < cooldownMs) continue; // already tried within the cooldown: no loop within a day
    retry.push(rec);
  }
  return retry;
}

/**
 * Splits what the old filter excluded into "prepare it for approval" (review-only) and "still held".
 * Called per recommendation from the eligibility filter; counters live in `state`.
 */
export function reviewOnlyDecision(rec, classified, { protectedHeld, isDemoted, state }) {
  if (rec.blocked_reason) return { take: false, why: 'still blocked' }; // the blocker did not clear: nothing to write to, so nothing to draft
  if (protectedHeld) return { take: true, reviewOnly: true, needsApproval: true }; // a page that earns clicks: drafted for a person to approve, never shipped unattended
  if (isDemoted) {
    const n = state.demoted.get(rec.recommendation_type) || 0;
    if (n >= DEMOTED_ATTEMPTS_PER_DAY) return { take: false, why: 'demoted generator, today\'s attempts used' };
    state.demoted.set(rec.recommendation_type, n + 1);
  }
  return { take: true, reviewOnly: true, why: classified?.reason || 'not in the safe tier' };
}

/**
 * ROOT CAUSE OF A DEMOTED GENERATOR. A demotion says "this generator fails"; it does not say why. This reads the generator's own recent failures and rejections (the same rows the
 * demotion was computed from), finds the one failure reason that dominates, and hands that reason to the platform's code self-repair (code-self-repair.js), which investigates the
 * generator's prompt/code/validation in a sandbox, writes the fix with its regression test, validates it independently, and opens a pull request a person merges. Nothing here
 * edits code or weakens a rule. Standing is restored only by generator-learning.js restoreGeneratorIfValidated: a repair on record plus enough later successes with no failure (written as 'repair-validated', migration 283).
 * Without ENABLE_CODE_SELF_REPAIR the diagnosis is still made and recorded, with the exact intervention needed.
 * @returns {Promise<{generatorId:string, status:'escalated'|'needs-intervention'|'no-evidence', rootCause:string|null, count:number, total:number, evidence:string[], escalation:object|null, intervention:string|null}>}
 */
export async function diagnoseDemotedGenerator(siteId, generatorId, { queryFn, escalate, restore = null, cases = history, days = 30 } = {}) {
  // 1. Has an earlier repair already been proven? Then the generator is restored and the case closed; nothing else to do.
  if (restore) {
    const r = await restore(siteId, generatorId).catch((err) => ({ restored: false, reason: `restore check failed: ${operatorDetail(err)}` }));
    if (r.restored) {
      const id = await cases.openCase(siteId, { kind: 'generator', generatorId, originalFailure: 'generator demoted for failing' });
      await cases.recordStep(id, 'validate', `${r.evidence.ok} successful attempts after repair ${r.evidence.repairRef}, none failed`, { ok: true, status: 'validated', validation: { passed: true, checks: [{ name: 'post-repair-attempts', ok: true, detail: r.evidence }] } });
      await cases.closeCase(id, { status: 'resolved', finalOutcome: `Eligibility restored: validated after repair ${r.evidence.repairRef}` });
      return { generatorId, status: 'restored', rootCause: null, count: 0, total: 0, evidence: [], escalation: null, intervention: null, restored: r };
    }
  }
  const { rows } = await queryFn(
    `SELECT detail, COUNT(*)::int AS n FROM generator_outcomes
     WHERE site_id = $1 AND generator_id = $2 AND outcome IN ('failed', 'rejected') AND created_at > now() - ($3 || ' days')::interval
       AND COALESCE(detail, '') NOT ILIKE $4 -- the known mislabelled-outage message (generator-learning.js): a provider outage, not a fault in the generator
     GROUP BY detail ORDER BY n DESC LIMIT 200`,
    [siteId, generatorId, String(days), MISLABELED_OUTAGE_DETAIL],
  );
  // A refusal is the generator declining on purpose (no real image found, a safety rule), not a fault in it, so only failures and rejections are diagnosed. Failures that differ only in the
  // quoted text or numbers they carry (a page title, a count) are one cause: grouped by shape, the cause named is the most frequent exact message in the biggest group.
  const shapeOf = (d) => String(d).replace(/"[^"]*"|'[^']*'/g, '"…"').replace(/\d+/g, '#').replace(/\s+/g, ' ').trim().slice(0, 120);
  const groups = new Map();
  for (const r of rows) if (r.detail && String(r.detail).trim()) { const k = shapeOf(r.detail); const g = groups.get(k) || { n: 0, best: r }; g.n += r.n; if (r.n > g.best.n) g.best = r; groups.set(k, g); }
  const total = rows.reduce((s, r) => s + r.n, 0);
  const biggest = [...groups.entries()].sort((a, b) => b[1].n - a[1].n)[0];
  const top = biggest ? { detail: biggest[1].best.detail, n: biggest[1].n } : null;
  rows.length = 0; for (const [k, g] of [...groups.entries()].sort((a, b) => b[1].n - a[1].n)) rows.push({ detail: k, n: g.n });
  if (!top && total === 0) return { generatorId, status: 'no-evidence', rootCause: null, count: 0, total, evidence: [], escalation: null, intervention: null }; // nothing diagnosable is failing (only outages or refusals): not a case
  if (!top) {
    const intervention = 'No failure reason was recorded for this generator, so the cause cannot be identified. A person needs to run one of its items and read the error.';
    const id = await cases.openCase(siteId, { kind: 'generator', generatorId, originalFailure: 'generator demoted; no failure reason recorded' });
    await cases.recordStep(id, 'investigate', `${total} failures, none with a recorded reason`, { ok: false, status: 'needs-intervention', requiredIntervention: intervention });
    return { generatorId, status: 'no-evidence', rootCause: null, count: 0, total, evidence: [], escalation: null, intervention };
  }
  const evidence = rows.filter((r) => r.detail).slice(0, 5).map((r) => `${r.n}x ${String(r.detail).slice(0, 200)}`);
  const id = await cases.openCase(siteId, { kind: 'generator', generatorId, originalFailure: `generator demoted: ${top.n} of ${total} recent failures: ${String(top.detail).slice(0, 300)}` });
  await cases.recordStep(id, 'investigate', evidence.join(' | '), { ok: true, rootCause: String(top.detail).slice(0, 300) });
  const escalation = await escalate({ generatorId, reason: top.detail, errorMessage: top.detail, siteId }).catch((err) => ({ escalated: false, reason: `error: ${operatorDetail(err)}` }));
  const escalated = !!escalation?.escalated;
  const intervention = escalated ? null : `Dominant failure (${top.n} of ${total}): "${String(top.detail).slice(0, 200)}". Automatic code repair did not run (${escalation?.reason || 'unknown'}); a person must fix the generator and its regression test.`;
  await cases.recordStep(id, 'repair', escalated ? `code repair started (${escalation.prUrl || escalation.reason || 'pull request'})` : `code repair not started: ${escalation?.reason || 'unknown'}`,
    { ok: escalated, status: escalated ? 'repaired' : 'needs-intervention', requiredIntervention: intervention || undefined });
  return {
    generatorId, status: escalated ? 'escalated' : 'needs-intervention', rootCause: String(top.detail).slice(0, 300), count: top.n, total, evidence, escalation, intervention,
  };
}
