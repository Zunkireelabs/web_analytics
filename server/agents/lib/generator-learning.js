import { query } from '../../db.js';
import { classifyAbandonReason, RETRY_POLICY } from '../../lib/attempt-classification.js';
import { impactByGenerator } from '../../store/fix-impact.js';
import { analystPredictionAccuracyByGenerator } from '../../store/analyst-evidence.js';

// Phase 5: the system learns from outcomes instead of making the same
// decision forever, without becoming machine-learning infrastructure.
//
// The whole mechanism is: log a plain outcome when one becomes known (§Phase
// 5 goal), then read a bounded trailing window and score it on demand. There
// is no separate "confidence" value kept in sync by an update path — that
// would be a second source of truth that can drift from the log itself. A
// score computed fresh from real rows can never disagree with its own
// evidence.

// 'refused' deliberately excluded from both success and failure — a
// principled refusal (auto-remediation.js's own no-fabrication policy
// firing) says nothing about whether the generator is trustworthy. Counting
// it either way would punish or reward the generator for behaving correctly.
const POSITIVE = new Set(['shipped', 'merged']);
const NEGATIVE = new Set(['failed', 'rejected']);

// 'infra' is the same kind of non-verdict as 'refused': logged in full, but
// scored neither way. It exists because the shipping loop's 'failed' branch
// could not tell "this generator produced something unusable" from "GitHub
// was rate-limited", "the shared batch PR failed for all 54 items at once",
// "the citation provider was out of quota", or "a human sent the draft back"
// — and recorded all of them identically as this generator's own failure.
//
// The convergence cap (store/drafts.js's countFailedAttemptsByFinding) had
// always excluded exactly these causes; this scorer had not, so the two
// disagreed about what a failure even was. Measured on site 1, 2026-09-04:
// of 42 failures in the live scoring window, 3 were genuine, and the other
// 39 had demoted SEVEN generators covering 398 open recommendations — 70% of
// the backlog — while the daily budget sat at 5 of 60 used.
//
// Attribution is decided by lib/attempt-classification.js, the module the
// convergence cap already uses, so the two can no longer drift apart.
export const NON_SCORING = new Set(['refused', 'infra', 'repair-validated']);

// OUTAGE ERRORS THAT WERE RECORDED AS "the model returned bad JSON". Until the labeling fix of 2026-11-19 (generators/lib/llm-error.js),
// every generator turned ANY failed model call, including the OpenAI "no credits remaining" / "enforced spend limit" outage of
// 2026-11-06..19, into "<X> generation failed: model did not return valid JSON". attributeOutcome could not tell them apart (that text
// reads as an item defect), so about 130 outage failures were scored against the generators and demoted nearly all of them: on
// 2026-11-21 chayce held 20 of its 26 open fixes, admizz held 12 generator types, and zunkireelabs held 9, none of it a real defect.
// Rows written before the fix and carrying that exact label are therefore not scored. Genuine invalid-JSON failures after the cutoff
// are still scored; the cutoff is the deploy time of the labeling fix (git: bfc0ad8, 2026-11-19 11:52 UTC, rounded up to noon).
export const MISLABELED_OUTAGE_CUTOFF = '2026-11-19T12:00:00Z';

// TECHNICAL EVIDENCE AGES OUT. The scoring window is a generator's last WINDOW_SIZE attempts with no age limit, and a demoted
// generator is barely attempted (one probation probe a day), so its old failures never left the window: on 2026-11-21 canonical,
// expand-content, broken-link-fix, qa-content and others were held on September failures whose causes were long fixed ("module
// ... does not provide an export", "Incorrect API key", "Unknown generator"). A generator with no recent evidence is simply
// untested again (below MIN_SAMPLES it is not demoted), and one that keeps failing is demoted again by its fresh failures.
// Impact outcomes arrive 31+ days after a merge, so they keep their own, unaged window.
export const TECHNICAL_EVIDENCE_DAYS = 14;
export const MISLABELED_OUTAGE_DETAIL = '%did not return valid JSON%';

// A recorded outcome is this generator's own fault only when the reason
// classifies as a real, item-specific defect. Everything else — transient
// infrastructure, a config gap a human must close, a human's own decision,
// work another draft already did — is logged as 'infra' instead.
//
// 'rejected' is re-attributed on the same rule as 'failed', because not every
// rejected row is a human's verdict. A human's own reject click records their
// free-text reason, which classifies as ITEM_DEFECT (the default) and so stays
// 'rejected' — a real negative signal, correctly kept. But the reconciler
// writes the SENTINEL 'sent_back_to_recommendations' (action-center-
// reconciler.js's RECLAIM_REASON) through the same outcome, and that means
// only "the attempt was withdrawn and returned to the board". Those eight
// sentinel rows alone were still demoting alt-text, broken-link-fix and
// schema-repair after the failure-side fix, holding 43 more recommendations.
//
// An outcome with NO detail at all is left alone: we cannot attribute what we
// cannot read, and this file's existing stance (see MIN_SAMPLES) is that an
// unexplained negative is real until evidence says otherwise.
const ATTRIBUTABLE = new Set(['failed', 'rejected']);

export function attributeOutcome(outcome, detail) {
  if (!ATTRIBUTABLE.has(outcome)) return outcome;
  const text = typeof detail === 'string' ? detail.trim() : '';
  if (!text) return outcome;
  const c = classifyAbandonReason(text);
  // A reason NO rule recognised is not proof of a content defect: it is logged as 'infra' (outside the quality ratio) and surfaces
  // through the capability-gap investigation of unclassified failures instead, so a new failure mode cannot demote a generator unseen.
  // Only for a system 'failed' reason: a human's own free-text 'rejected' reason is unrecognised by design and is a real signal.
  if (outcome === 'failed' && c.recognised === false) { warnUnrecognised(text); return 'infra'; }
  return c.retryPolicy === RETRY_POLICY.ITEM_DEFECT ? outcome : 'infra';
}

const warnedShapes = new Set();
function warnUnrecognised(text) {
  const shape = text.replace(/[\w.-]*\/[\w./-]+/g, '<path>').replace(/\d+/g, '#').slice(0, 160);
  if (warnedShapes.has(shape) || warnedShapes.size > 200) return;
  warnedShapes.add(shape);
  console.warn(`[generator-learning] unrecognised failure reason, not counted against the generator until classified: "${shape}"`);
}

// A SEPARATE signal from the technical POSITIVE/NEGATIVE above — "did it
// ship/merge" and "did it move the metric" are different questions (see
// fix-impact.js, which is the only writer of these three values) and are
// never mixed into the same ratio, so a generator that reliably ships
// technically-valid fixes with weak real-world impact is still visible as
// two distinct numbers, not one blended one. 'impact-neutral' is excluded
// from the ratio for the same reason 'refused' is excluded above — a
// neutral measurement says nothing about whether the generator's impact is
// trustworthy, it would just dilute the ratio toward 0.5 for a generator
// that is neither helping nor hurting.
const IMPACT_POSITIVE = new Set(['impact-positive']);
const IMPACT_NEGATIVE = new Set(['impact-negative']);

// Never blocks or fails the caller — every call site is on a real execution
// path (the auto-remediation loop, a human's reject click, a PR merging) and
// learning must never be why a real action failed. A logging failure is
// itself logged and swallowed.
export async function recordOutcome(siteId, generatorId, outcome, { recommendationId = null, draftId = null, detail = null } = {}) {
  try {
    // Attributed HERE rather than at each call site so no future caller can
    // reintroduce the misattribution by recording a raw 'failed' — there are
    // two such call sites in auto-remediation.js alone, and the batch one
    // (finalizeBatchPr) fails every pending item in the batch at once.
    const attributed = attributeOutcome(outcome, detail);
    await query(
      `INSERT INTO generator_outcomes (site_id, generator_id, outcome, recommendation_id, draft_id, detail)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [siteId, generatorId, attributed, recommendationId, draftId, detail]
    );
  } catch (err) {
    console.error(`[generator-learning] could not record outcome for site ${siteId}/${generatorId}:`, err.message);
  }
}

// recommendation_id -> how many times this exact recommendation has been
// refused inside the window, for ship-pacing.js's refusal cap.
//
// Refusals are deliberately excluded from the learned score above and from
// the convergence cap (store/drafts.js counts abandoned DRAFTS, and a refusal
// never produces one), which between them left a refusing item with no brake
// at all. Confirmed live on site 1: one direct-answer recommendation had
// refused 22 times and was still being re-drafted every hour, and because the
// eligible pool had collapsed to exactly one candidate it was consuming the
// entire run, every run.
// Only refusals the ITEM itself caused are counted. A refusal recorded
// because an EXTERNAL dependency was unavailable — 'citation-grounding-
// unavailable' when Tavily is down or past its daily query cap — says
// nothing about the item and must never retire it: site 1 has 92 open
// external-citations recommendations, and counting quota refusals would
// permanently retire all of them after five days of hitting the cap, which
// is the same misattribution this module was just fixed for on the failure
// side. Classified through lib/attempt-classification.js so the failure and
// refusal paths share one definition of "the item's own fault".
export async function countRefusalsByRecommendation(siteId, { windowDays = 30 } = {}) {
  const { rows } = await query(
    `SELECT recommendation_id, detail
       FROM generator_outcomes
      WHERE site_id = $1 AND outcome = 'refused' AND recommendation_id IS NOT NULL
        AND created_at > now() - make_interval(days => $2)`,
    [siteId, windowDays]
  );
  const counts = new Map();
  for (const row of rows) {
    // A refusal with no recorded reason counts: unattributable, so treated as
    // real, the same stance attributeOutcome takes for a detail-less failure.
    const text = typeof row.detail === 'string' ? row.detail.trim() : '';
    if (text && classifyAbandonReason(text).retryPolicy !== RETRY_POLICY.ITEM_DEFECT) continue;
    counts.set(row.recommendation_id, (counts.get(row.recommendation_id) || 0) + 1);
  }
  return counts;
}

// How many samples before a score is trusted at all. Below this, one bad
// early attempt could swing a raw ratio to 0% — not evidence of anything yet,
// just noise from a small sample.
export const MIN_SAMPLES = 3;
// Demote to human review once failures/rejections meaningfully outnumber
// successes within the trailing window — not on the first failure (that is
// what the circuit breaker and refusal handling already cover per-run) but
// once a PATTERN is evident across runs.
const DEMOTE_FAILURE_RATIO = 0.4;
// Bounded window, not the whole history — an old streak of failures a
// generator has since been fixed for should not haunt it forever, and an
// unbounded query cost grows with the site's whole lifetime otherwise.
const WINDOW_SIZE = 30;

// A demoted generator is excluded from auto-remediation's own eligible set
// (autonomy-decision.js), which means nothing ever attempts it again to
// produce the fresh evidence that could clear the demotion — a real,
// observed deadlock on site 8864 (2026-09-21): schema/qa-content were
// demoted entirely on failures from BEFORE a real token-limit bug fix
// (33501c7/139a55c) landed, and sat demoted for three full days afterward
// with zero attempts, because demoted is exactly what stopped them from
// being attempted. A human had to manually re-run one item on each to prove
// the fix and clear it.
//
// PROBATION_COOLDOWN_MS is how long a demoted generator may sit with no new
// attempt before auto-remediation.js grants it exactly one probation probe
// per run (see PROBATION_PROBE_LIMIT there) instead of skipping it outright
// — enough to let a real fix prove itself without a human noticing and
// intervening, while still bounded to one item so a genuinely still-broken
// generator costs at most one wasted attempt per cooldown period, not a
// renewed flood.
export const PROBATION_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// One row per generator this site has real history for, in one query — the
// shape autonomy-decision.js's classifyRecommendation and summarizeAutonomy
// take as an optional parameter, so a caller acting on many recommendations
// at once (the common case) never issues one query per item.
export async function getLearnedConfidenceMap(siteId) {
  // Two windows per generator, not one. Technical outcomes (shipped, merged, failed...) arrive within days; impact
  // outcomes arrive 31+ days after a merge. In one shared 30-row window a generator with a normal technical history
  // pushed every impact row out, so its measured impact always read as "insufficient data" however many fixes had
  // really been measured (the limitation the comment below used to describe as the correct fail-safe). Each family now
  // keeps its own most recent WINDOW_SIZE rows; the technical window is unchanged for a generator with no impact rows.
  const [{ rows }, magnitudeRows, analystAccuracyRows] = await Promise.all([
    query(
      `SELECT generator_id, outcome, created_at FROM (
         SELECT generator_id, outcome, created_at,
                row_number() OVER (PARTITION BY generator_id, (outcome LIKE 'impact-%') ORDER BY created_at DESC) AS rn
         FROM generator_outcomes WHERE site_id = $1
           AND NOT (outcome = 'failed' AND COALESCE(detail, '') ILIKE $3 AND created_at < $4::timestamptz) -- COALESCE: a NULL detail made the NOT evaluate to NULL, silently dropping the failure
           AND (outcome LIKE 'impact-%' OR created_at > now() - ($5 || ' days')::interval)
           -- a validated repair (restoreGeneratorIfValidated) retires the failures that came before it; what the generator does afterwards counts as usual
           AND NOT (outcome IN ('failed', 'rejected') AND created_at < COALESCE((SELECT max(v.created_at) FROM generator_outcomes v WHERE v.site_id = generator_outcomes.site_id AND v.generator_id = generator_outcomes.generator_id AND v.outcome = 'repair-validated'), '-infinity'::timestamptz))
       ) windowed WHERE rn <= $2`,
      [siteId, WINDOW_SIZE, MISLABELED_OUTAGE_DETAIL, MISLABELED_OUTAGE_CUTOFF, String(TECHNICAL_EVIDENCE_DAYS)]
    ),
    // 2026-09 lifecycle-gap audit finding #3: fix-impact.js's impactByGenerator
    // computed real before/after-merge GSC deltas per generator but had zero
    // callers anywhere. Merged in here (real magnitude, not a synthetic
    // number) purely as an INFORMATIONAL field on the same map every real
    // caller (autonomy-decision.js, auto-remediation.js) already reads —
    // never contributes to `confidence`/`impactConfidence`/`demote` above,
    // and never gates or demotes anything on its own. Deliberately NOT
    // folded into a single weighted score the way impactConfidence already
    // isn't for clicks/impressions/position/ctr (see fix-impact.js's
    // classifyImpact comment) — inventing a normalization constant to blend
    // an unbounded magnitude into a 0-1 ratio would be exactly that kind of
    // invented business rule. growth-scoring.js's confidenceScore surfaces
    // it as a visible factor for human review, not as a score adjustment.
    impactByGenerator(siteId).catch(() => []),
    // Same treatment, same reasoning, for a second previously-unused signal
    // (2026-09 Data Analyst audit finding #3): analyst-outcome.js already
    // records whether a fused conclusion's PREDICTION (further decline, or a
    // real growth opportunity) was confirmed once fix-impact.js measures it,
    // but that verdict never reached this shared learning map either.
    // Informational only, same as impactMagnitude — never gates, demotes, or
    // overrides any safety/risk/deterministic decision on its own.
    analystPredictionAccuracyByGenerator(siteId).catch(() => []),
  ]);
  const magnitudeByGenerator = new Map(magnitudeRows.map((r) => [r.generator_id, {
    measured: r.measured,
    impressionsDelta: r.impressions_delta,
    clicksDelta: r.clicks_delta,
    avgPositionDelta: r.avg_position_delta == null ? null : Number(r.avg_position_delta),
  }]));
  const analystAccuracyByGenerator = new Map(analystAccuracyRows.map((r) => [r.generator_id, {
    measured: r.measured,
    confirmed: r.confirmed,
  }]));

  const byGenerator = new Map();
  for (const row of rows) {
    if (!byGenerator.has(row.generator_id)) {
      byGenerator.set(row.generator_id, {
        successes: 0, failures: 0, refused: 0, infra: 0, total: 0,
        impactPositive: 0, impactNegative: 0, impactNeutral: 0,
        lastAttemptAt: null,
      });
    }
    const bucket = byGenerator.get(row.generator_id);
    bucket.total++;
    // Tracked regardless of outcome type — a probation probe (auto-
    // remediation.js) needs to know when this generator was LAST tried at
    // all, not just when it last scored, so an all-refusal or all-infra
    // stretch still counts as "still being exercised" and never falsely
    // looks idle.
    if (!bucket.lastAttemptAt || row.created_at > bucket.lastAttemptAt) bucket.lastAttemptAt = row.created_at;
    if (POSITIVE.has(row.outcome)) bucket.successes++;
    else if (NEGATIVE.has(row.outcome)) bucket.failures++;
    else if (IMPACT_POSITIVE.has(row.outcome)) bucket.impactPositive++;
    else if (IMPACT_NEGATIVE.has(row.outcome)) bucket.impactNegative++;
    else if (row.outcome === 'impact-neutral') bucket.impactNeutral++;
    // 'infra' counted in its OWN bucket rather than swept into `refused` by
    // the catch-all: both are non-scoring, but they mean different things to
    // a human reading why a generator is or isn't trusted, and collapsing
    // them would hide the platform problems this attribution exists to
    // surface. NON_SCORING names the pair so the distinction is explicit
    // instead of implied by fall-through order.
    else if (row.outcome === 'infra') bucket.infra++;
    else if (row.outcome === 'repair-validated') { /* a marker, not an attempt: it is neither success nor failure and not a 'refusal' */ }
    else bucket.refused++;
  }

  const result = new Map();
  for (const [generatorId, b] of byGenerator) {
    const scored = b.successes + b.failures; // refusals excluded from the denominator too, for the same reason they're excluded from scoring
    const hasEnoughSamples = scored >= MIN_SAMPLES;
    const failureRatio = scored ? b.failures / scored : 0;

    // Same statistical treatment as the technical ratio above (MIN_SAMPLES,
    // bounded window, recomputed live every call — never stored/stale), but
    // a SEPARATE number: never blended with `confidence`, and — per the
    // product decision this exists under — this is informational only, it
    // never demotes/blocks a generator on its own (see auto-remediation.js,
    // the one place it is actually consumed, where it only tempers a
    // ranking score, the same non-blocking role `confidence` already
    // plays there). The window above is kept separately per outcome family
    // (technical vs impact), so a generator with a long technical history no
    // longer pushes its slower-arriving, 28-day-delayed impact outcomes out
    // of view. Insufficient-data here now means fewer than MIN_SAMPLES
    // evidence-qualified impact outcomes actually exist, not that they were
    // crowded out.
    const impactScored = b.impactPositive + b.impactNegative;
    const hasEnoughImpactSamples = impactScored >= MIN_SAMPLES;

    result.set(generatorId, {
      ...b,
      confidence: hasEnoughSamples ? Number((b.successes / scored).toFixed(2)) : null,
      impactConfidence: hasEnoughImpactSamples ? Number((b.impactPositive / impactScored).toFixed(2)) : null,
      // Only a real, evidenced pattern demotes — not a single sample.
      demote: hasEnoughSamples && failureRatio >= DEMOTE_FAILURE_RATIO,
      reason: hasEnoughSamples && failureRatio >= DEMOTE_FAILURE_RATIO
        ? `${b.failures} of ${scored} recent attempts failed or were rejected — held for review until this improves`
        : null,
      // null when this generator has no measured fix_impact rows at all —
      // informational only, see the fetch above.
      impactMagnitude: magnitudeByGenerator.get(generatorId) ?? null,
      // null when this generator has no measured analyst-outcome rows at
      // all (most generators never come from analyst-fusion.js) —
      // informational only, see the fetch above.
      analystPredictionAccuracy: analystAccuracyByGenerator.get(generatorId) ?? null,
    });
  }
  return result;
}

/**
 * RESTORING A REPAIRED GENERATOR. A demoted generator comes back only on evidence, never on a timer or a retry:
 *   1. it is demoted now,
 *   2. a code repair for it exists (agent_fix_memory, category 'code', written by code-self-repair.js with its pull request as source_ref, not flagged or deprecated),
 *   3. since that repair, at least MIN_SAMPLES attempts succeeded (shipped or merged) and NONE failed or was rejected.
 * Then a 'repair-validated' row is written, which retires the failures before it (see getLearnedConfidenceMap). Nothing is weakened: the quality, rendering and protected-page gates still run on every item.
 * @returns {Promise<{restored:boolean, reason:string, evidence?:object}>}
 */
export async function restoreGeneratorIfValidated(siteId, generatorId, { queryFn = query, learnedMap = null } = {}) {
  const map = learnedMap || await getLearnedConfidenceMap(siteId);
  if (!map.get(generatorId)?.demote) return { restored: false, reason: 'not demoted' };
  const { rows: fixes } = await queryFn(
    `SELECT id, source_ref, updated_at FROM agent_fix_memory
     WHERE category = 'code' AND scope = 'repo' AND generator_id = $1 AND status IN ('candidate', 'trusted') AND source_ref IS NOT NULL
     ORDER BY updated_at DESC LIMIT 1`, [generatorId]);
  if (!fixes.length) return { restored: false, reason: 'no repair on record for this generator' };
  const fix = fixes[0];
  const { rows } = await queryFn(
    `SELECT COUNT(*) FILTER (WHERE outcome IN ('shipped', 'merged'))::int AS ok, COUNT(*) FILTER (WHERE outcome IN ('failed', 'rejected'))::int AS bad
     FROM generator_outcomes WHERE site_id = $1 AND generator_id = $2 AND created_at > $3`, [siteId, generatorId, fix.updated_at]);
  const { ok, bad } = rows[0];
  if (bad > 0) return { restored: false, reason: `${bad} attempt(s) failed after the repair`, evidence: { ok, bad, repairRef: fix.source_ref } };
  if (ok < MIN_SAMPLES) return { restored: false, reason: `${ok} of ${MIN_SAMPLES} successful attempts since the repair`, evidence: { ok, bad, repairRef: fix.source_ref } };
  await queryFn(`INSERT INTO generator_outcomes (site_id, generator_id, outcome, detail) VALUES ($1, $2, 'repair-validated', $3)`,
    [siteId, generatorId, `validated after repair ${fix.source_ref}: ${ok} successful attempts, 0 failed`]);
  return { restored: true, reason: 'validated', evidence: { ok, bad, repairRef: fix.source_ref } };
}
