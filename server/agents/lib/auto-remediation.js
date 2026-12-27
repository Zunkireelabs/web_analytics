import { applyBlogDay, blogDayMode, promptDayMode, isPromptBlog, isPromptAddition, promptAddMax } from '../../lib/blog-day.js';
import { blogCycleCeiling } from '../../lib/blog-cycle/ceiling.js';
import { requiresHumanReview } from './risk-tiers.js';
import { topicsOnlyFor } from './client-topics.js';
import { deliveryHeld } from '../../lib/worker-session.js';
import { makePageSourceResolver } from '../../implementers/lib/page-source-resolver.js';
import { listOpenRecommendations, closeRecommendation, blockRecommendation, refreshRecommendationBlockState } from '../../store/recommendations.js';
import { attemptSummaryByFinding } from '../../store/recommendation-attempts.js';
import { getDraft, getDraftedFindingIds, getPendingDraftFilePaths, submitDraftForApproval, updateDraft, markDraftAbandoned, keepDraftForReview, recordMergeFailure, requeueUnpushedBatchDraft } from '../../store/drafts.js';
import { getSiteById } from '../../store/read.js';
import { recordItemOutcome } from '../../lib/delivery-cycle.js';
import { workerSessionTimezone } from '../../lib/worker-session.js';
import { resolveFile, resolveMarkers } from '../../implementers/lib/url-file-map.js';
import { generateDraft, approveAndPublishDraftUnattended, autoSelectMetaTitle, finalizeBatchPr, pushDraftBranch, openDraftPr } from '../../routes/action-center.js';
import { baseBranch, batchBranchName, beginBatchPush, checkpointBatch, resumeStagedBatch, pushDraftBranch as pushFileEditsOntoBatch } from '../../implementers/lib/github-ops.js';
import { validateNoOpenPrCollision } from '../../implementers/lib/open-pr-collision-gate.js';
import { classifyRecommendation, AUTONOMY_DECISION } from './autonomy-decision.js';
import { getLearnedConfidenceMap, recordOutcome, PROBATION_COOLDOWN_MS } from './generator-learning.js';
import { maybeEscalateToCodeRepair } from './code-self-repair.js';
import { isOnboardingAnalysisPending } from '../../implementers/lib/onboarding-readiness.js';
import { workerMode } from '../../lib/claude-worker-provider.js';
import { workerOnline } from '../../store/llm-requests.js';
import { restoreGeneratorIfValidated } from './generator-learning.js';
import { resolveBlockedRows, pickControlledRetries, reviewOnlyDecision, diagnoseDemotedGenerator } from './worker-led.js';
import { query } from '../../db.js';
import { withWorkerContext } from '../../lib/worker-context.js';
import { briefHoldReason } from './task-brief.js';
import { itemContext } from './design-shots.js';
import { settleCasesForRecommendation } from '../../store/recovery-cases.js';
import { applyPacing, applyConvergenceCap, applyRefusalCap } from './ship-pacing.js';
import { getLastKnownRateLimit, RATE_LIMIT_RESERVE, getFileContent } from '../../github/client.js';
import { buildDailyQueue } from './daily-queue.js';
import { loadDeclines } from './decline-detection.js';
import { listActionableAnalystEvidence } from '../../store/analyst-evidence.js';
import { buildPageMetrics } from './growth-scoring.js';
import { buildSiteCtrCurve } from './site-ctr-curve.js';
import { loadIndustryMap } from '../../lib/industry-intelligence.js';
import { loadGrowthStage } from '../../lib/growth-stage.js';
import { isInfrastructureFailure, classifyShipFailure, failureFamilyKey, FAILURE_KIND, SYSTEMIC_FAILURE_LIMIT, FAMILY_FAILURE_LIMIT, QUARANTINE_PROBE_EVERY, REFUSAL_FAMILY_LIMIT, REFUSAL_KIND, classifyRefusal, countsAgainstGenerator, refusalReasonOf, refusalFamilyKey } from './failure-policy.js';
import { getQueryPageMetrics } from '../../store/read.js';
import { draftShipState, SHIP_STATE } from '../../lib/draft-ship-state.js';
import { classifyAbandonReason, RETRY_POLICY, structuredApplyFailure } from '../../lib/attempt-classification.js';
import { NO_FILE_MAPPING_FRAGMENT, NO_MARKERS_CONFIGURED_FRAGMENT, UNVERIFIED_PLACEHOLDER_FRAGMENT } from '../../lib/draft-failure-phrases.js';
import { recordAutoRemediationRun } from '../../store/auto-remediation-runs.js';
import { laneBudgets, ANALYST_MAX, AUTONOMOUS_DRAFT_SOURCES } from '../../lib/autonomous-quota.js';
import { surgeStatus, effectiveSiteLimit } from '../../lib/surge-mode.js';
import { takeSlot, giveBackSlot, isCeilingError } from '../../store/autonomous-slots.js';
import { countDraftsBySourcesToday, countDraftsOfTypeToday, countPromptAdditionsToday } from '../../store/drafts.js';
import { listByState as listQueueItemsByState, markShipped as markQueueItemShipped, releaseItem as releaseQueueItem, countShippedFileEditsToday, QUEUE_STATES } from '../../store/shipping-queue.js';
import { recordFixOutcome } from '../../agent-memory.js';
import { isReviewFirst } from '../../lib/ship-mode.js';
import { getProtectedPageSet } from '../../store/protected-pages.js';
import { getSuppressionSet, isSuppressed, isSuppressionEnforcing } from '../../store/fix-suppressions.js';
import { makeAllowance, countTrialsThisWeek, isRestore, recordTrial } from './protected-title-trials.js';
import { checkPreconditions, isPreconditionsEnforcing } from './preconditions.js';
import { isProtectedChange, splitProtectedQueueItems, splitProtectedFileEdits, protectedFilePaths, normalizePageKey } from './protected-pages.js';
import { sanitizeForCustomer } from '../../lib/errors.js';
import { verifyRecommendation, VERIFICATION_DECISION } from '../../generators/lib/verification-layer.js';
import { needsTypeReview } from '../../generators/lib/content-type.js';
import { alternateBlogsAndFixes, draftAheadCount, makeDraftAhead } from './draft-ahead.js';

const SOURCE = 'auto-remediation';

// The all-purpose "5 consecutive failures of ANY kind stop the whole run"
// breaker this used to be lived here. Replaced by two narrower, correct
// mechanisms in failure-policy.js:
//   - SYSTEMIC_FAILURE_LIMIT (consecutive SYSTEMIC failures only — a revoked
//     token, a dead database, a gone repo) still stops the run, because every
//     later item genuinely shares that fault.
//   - FAMILY_FAILURE_LIMIT quarantines one repeating INDIVIDUAL failure shape
//     (e.g. "no services.X entry in locations.js") for the rest of the run,
//     without touching anything else — the old breaker's real failure mode:
//     a cluster of unrelated per-item config gaps sorting together by
//     priority could halt a 60-item day at item five with ~55 shippable
//     items untouched. See failure-policy.js for the reasoning in full.

// Refusals are NOT counted toward a run-ending streak any more (it starved whole sites; see the loop). A refusal quarantines the
// one generator it came from, by reason (failure-policy.js REFUSAL_FAMILY_LIMIT), and never touches the systemic breaker.

// The credential-resolution failures worth one automatic in-run retry before
// they become a real outcome — see shipDraftForRecommendation's own comment
// for the incident this answers. Matches client.js's authHeaders messages for
// all three credential paths (App, per-site PAT, code-search PAT), since any
// of them failing once and then resolving is the same "unexplained blip"
// shape, and one retry distinguishes that from a genuinely absent credential.
const CREDENTIAL_FAILURE_PATTERN = /GitHub App is not configured|No GitHub PAT set in env var|No classic PAT with .*scope set for code search/i;
// Env-overridable purely so tests don't pay the real wait; same pattern as
// the budget constants below.
const CREDENTIAL_RETRY_DELAY_MS = Number(process.env.CREDENTIAL_RETRY_DELAY_MS ?? 2000);

// Stage 3-4 of Generate -> Validate -> Auto-fix -> Validate again -> Action
// Center: closes the loop risk-tiers.js opened. A 'safe'-tier recommendation
// doesn't need a human to click anything — generateDraft() already runs the
// Quality Gate (generators/lib/quality-gate.js) with a bounded regeneration
// attempt, and approveAndPublishDraft() re-validates before the PR opens, so
// this function is deliberately thin: draft it, submit it, publish it, and
// let those two gates be the only thing standing between a detected issue
// and a real PR. On a Quality Gate rejection (or any other failure) the
// recommendation is simply left open — getRecommendations() only hides a
// recommendation once a draft actually exists for it, so an issue this
// couldn't safely auto-fix surfaces in the Action Center exactly like any
// other issue that "genuinely requires human judgment."
//
// Called after syncFromGrounded() from both server/job.js's daily cron and
// routes/action-center.js's refreshRecommendations() — the same two places
// that already create/refresh recommendation rows — so every path that can
// detect a safe-tier issue also gets a chance to auto-remediate it, not just
// one of them.
//
// Opt-in per site (sites.auto_remediation_enabled, migration 089) — see that
// migration's comment for why this isn't on by default.
//
// Bounded on three axes, because "unattended" and "unbounded" are not the
// same thing and this loop runs against real customer repositories:
//   1. Daily budget — sites.auto_remediation_daily_limit (migration 101,
//      default 30), counted in the SITE'S timezone. Before this existed the
//      loop had no cap at all and would have fired every open safe-tier
//      recommendation in a single pass the first morning it was enabled.
//   2. Failure handling — SYSTEMIC_FAILURE_LIMIT / FAMILY_FAILURE_LIMIT, see
//      failure-policy.js.
//   3. Risk tier — only 'safe' generators, which now also excludes anything
//      the design-verification gate blocked (those are demoted to 'manual').
//
// It ends at an OPEN PULL REQUEST and never merges — see finalizeBatchPr's
// call below for why that boundary is deliberate rather than incidental.
// globalRemaining: an optional platform-wide ceiling on top of this site's
// own budget (server/job.js's AUTO_REMEDIATION_GLOBAL_DAILY_CEILING) — see
// that file for how it's tracked across sequential per-site calls in one
// cron pass. Defaults to Infinity (no change in behavior) for every other
// caller (routes/action-center.js's executeSafeFixes, a human-triggered
// batch, is never subject to it — same reasoning as pacing above, a human
// asking for a batch isn't the runaway this ceiling exists to catch).

// TWO LANES, ONE HARD CEILING.
//
// The day is not one budget. It is an ANALYTICS lane for routine remediation
// findings and an ANALYST lane for forward-looking growth and prevention, and
// they are counted separately so each stays observable on its own.
//
// The actual sizing arithmetic lives in lib/autonomous-quota.js — a single,
// pure, unit-tested module shared by every autonomous producer (see that
// file's own header for the full numbers and why 100 is an absolute ceiling
// across both lanes AND every autonomous source, not per-lane). This module
// used to own its own copy of these constants (ANALYTICS_MAX=100,
// COMBINED_MAX=120), which made "100 + 20 = 120" a documented, intentional
// possibility — directly contradicting "100 is the absolute hard ceiling
// across ALL autonomous sources." laneBudgets() below is what makes that
// combination structurally unreachable instead of merely undocumented.

// SELECTION: which open recommendations are eligible to be fixed today, and in what order, within today's budget.
// Moved out of autoRemediateSafeRecommendations VERBATIM so the daily pipeline's preparation stage can choose candidates by exactly the
// same rules (opt-in, onboarding gate, drafted/pending-file/suppression exclusions, classification and learning, pacing, convergence
// and refusal caps, lane budgets, growth scoring) without shipping anything. Nothing here pushes or drafts.
//
// `finish` records the run in auto_remediation_runs; the pipeline passes a no-op because selecting is not a shipping run.
// Returns { done } when the run ends before any item is attempted, otherwise { ctx } with everything the shipping loop needs.
const REJECTED_OK = (r) => !['unfixable', 'dismissed', 'superseded'].includes(r.status);

/** Pure. The 'act' evidence rows written within maxAgeMs of `now`; a row with no readable date does not count. */
export function recentActEvidence(rows, { now = Date.now(), maxAgeMs = 3 * 24 * 60 * 60 * 1000 } = {}) {
  return (rows || []).filter((e) => { const t = new Date(e?.updated_at || e?.created_at || 0).getTime(); return Number.isFinite(t) && t > 0 && now - t <= maxAgeMs; });
}

export async function selectRemediationCandidates(site, siteId, { globalRemaining = Infinity, onboardingAnalysisPending = isOnboardingAnalysisPending, finish = (r) => r, clientLabel, act = false } = {}) {
  if (!site.auto_remediation_enabled) return { done: finish({ attempted: 0, shipped: 0, failed: 0, skipped: 0, stoppedReason: 'disabled' }) };

  // Two-stage onboarding: a genuinely new tenant's repo connection queues
  // ONLY the whole-site analysis job (job.js's queueDesignAgentDerivationForSite)
  // — this loop must not open a single PR until that analysis has reached a
  // terminal state, however many cron passes that takes. See
  // isOnboardingAnalysisPending's own comment for exactly what "pending"
  // means and why a site that predates this gate is never newly blocked.
  if (await onboardingAnalysisPending(site)) {
    return { done: finish({ attempted: 0, shipped: 0, failed: 0, skipped: 0, stoppedReason: 'onboarding-analysis-pending' }) };
  }

  // No day-level gate here on purpose: a still-open, unmerged PR from a
  // previous day's batch must never stop today's batch from running (each
  // calendar day gets its own batchBranchName/PR regardless of yesterday's
  // review status). What that old gate actually protected against — two
  // days' batches independently touching the same file and silently
  // colliding once the delayed PR merges (confirmed live: site 1,
  // 2026-09-08, PR #86/#87) — is handled below at file granularity instead:
  // pendingDraftFilePaths excludes any recommendation whose target file
  // already has an earlier, still-open PR sitting on it, so today's batch
  // only ever touches files no unresolved prior batch has claimed.
  // getOrInitBatchBranch's own sync-corruption check (github-ops.js) is the
  // second line of defense at the git level for anything that still slips
  // through.
  // Read once per run, same shape and cost as getLearnedConfidenceMap below.
  // Enforcement is flag-gated: suppressions are always WRITTEN by the impact
  // sweep so real evidence accumulates, and only consulted here once
  // FIX_SUPPRESSION_ENABLED is on.
  const suppressionsEnforced = isSuppressionEnforcing();
  // Read once per run rather than per item: the answer cannot change
  // mid-run, and the per-item check below is already the expensive part.
  const preconditionsEnforced = isPreconditionsEnforcing();
  const [rows, draftedFindingIds, pendingDraftFilePaths, draftsSpentToday, fileEditsSpentToday, learnedMap, protectedPages, suppressions] = await Promise.all([
    listOpenRecommendations(siteId),
    getDraftedFindingIds(siteId),
    getPendingDraftFilePaths(siteId),
    // Counted across EVERY autonomous shipping lane that ends in a real
    // `drafts` row (auto-remediation, analyst-keyword-gap, learned-repair,
    // design-agent — see AUTONOMOUS_DRAFT_SOURCES). Two lanes each measuring
    // only their own spend against the shared ceiling is exactly how "100
    // total" used to become "100 + 20" in practice.
    countDraftsBySourcesToday(siteId, AUTONOMOUS_DRAFT_SOURCES, site.timezone || 'UTC'),
    // content-repair and template-capability-repair ship file edits straight
    // through shipping_queue (kind: 'file-edits') and never create a `drafts`
    // row at all — countDraftsBySourcesToday above is structurally blind to
    // them. countShippedFileEditsToday is the queue's own count of exactly
    // that slice, and only that slice: `kind: 'draft'` queue items
    // (learned-repair) are deliberately excluded here because they already
    // land in draftsSpentToday once shipped, and summing both counts would
    // count the same fix twice.
    countShippedFileEditsToday(siteId, site.timezone || 'UTC'),
    // Phase 5: real outcome history for this site, read once per run. A
    // generator whose recent real attempts have repeatedly failed or been
    // rejected is excluded here — not just reported differently elsewhere —
    // which is what makes learning actually change behavior rather than
    // only change what gets displayed.
    getLearnedConfidenceMap(siteId).catch(() => new Map()),
    // Pages that earn clicks / rank near the top: a title, canonical, redirect
    // or content change there is never unattended (protected-pages.js).
    getProtectedPageSet(siteId),
    suppressionsEnforced ? getSuppressionSet(siteId).catch(() => new Set()) : Promise.resolve(new Set()),
  ]);
  // The shared ceiling's real spend for today: every autonomous fix shipped
  // by ANY source, whether it produced a `drafts` row or a file-edits queue
  // row, counted exactly once each (see the two comments above).
  const spentToday = draftsSpentToday + fileEditsSpentToday;
  // blocked_reason is checked HERE rather than trusted to be reflected in
  // risk_tier. The previous comment argued the check was redundant because
  // recommendation-coordinator.js demotes every blocked recommendation to
  // 'manual' — but the live table disagrees: site 1 currently has 45 open
  // rows with risk_tier='safe' AND a non-null blocked_reason, re-detected as
  // recently as this morning's run. Whatever writes them, the effect is that
  // this loop would draft an item generateDraft is guaranteed to 422, three
  // in a row would trip the circuit breaker, and the site's whole run would
  // stop early having shipped nothing.
  //
  // A blocked recommendation is exactly what "unattended must not touch this"
  // means, so the unattended path now asks the question directly instead of
  // inferring the answer from a second column that can disagree.
  //
  // classifyRecommendation is the SAME function Phase 4's decision layer and
  // the Assistant use — this loop's own eligibility and "what would the
  // Assistant tell you is safe" can never quietly disagree with each other.
  //
  // The pendingDraftFilePaths check is the file-level sibling to the
  // finding_id check above: it stops THIS run from drafting a DIFFERENT
  // finding against a file that already has an earlier finding's draft
  // sitting on a still-open, unmerged Action Center PR (see
  // getPendingDraftFilePaths' own comment — batchBranchName forks a fresh
  // branch every day regardless of whether yesterday's PR merged, so without
  // this a second day's run silently regenerates the same file from stale
  // content and clobbers/reverts the first day's still-pending draft).
  // Probation: a demoted generator is excluded from SAFE_TO_AUTO_EXECUTE
  // above, which means nothing here ever attempts it again — the exact
  // deadlock that left site 8864's schema/qa-content generators demoted for
  // three days on evidence from BEFORE their real bug fix landed, because
  // being demoted is what stopped them from ever re-proving themselves. See
  // generator-learning.js's PROBATION_COOLDOWN_MS doc comment for the full
  // incident. One recommendation per idle-long-enough demoted generator is
  // let through per run — enough for a real fix to clear itself the moment
  // it's tried again, capped at one so a still-genuinely-broken generator
  // costs at most one wasted attempt per cooldown, not a renewed flood.
  const now = Date.now();
  const probedGeneratorIds = new Set();
  const isProbationProbe = (r) => {
    const learned = learnedMap.get(r.recommendation_type);
    if (!learned?.demote) return false;
    if (probedGeneratorIds.has(r.recommendation_type)) return false;
    const idleMs = learned.lastAttemptAt ? now - new Date(learned.lastAttemptAt).getTime() : Infinity;
    if (idleMs < PROBATION_COOLDOWN_MS) return false;
    probedGeneratorIds.add(r.recommendation_type);
    return true;
  };

  // Protected-page title changes: a few a week ship on their own and are put back if they cost clicks
  // (protected-title-trials.js). Read once per run; a failed count means no allowance this run, never an unlimited one.
  const titleAllowance = makeAllowance(await countTrialsThisWeek(siteId).catch(() => Infinity));
  const workerLed = workerMode();
  // WORKER-LED (worker-led.js): first clear what blocks the top of the list. The gates run again with their self-heal on (including the worker-assisted file lookup); a row whose
  // blocker clears is drafted like any other, one that stays blocked keeps its exact reason and is reported.
  const workerState = { demoted: new Map(), diagnosed: new Set() };
  if (workerLed) {
    try {
      const { createRecommendationGates } = await import('./recommendation-gates.js');
      const gates = createRecommendationGates(siteId, site);
      const prepareForRec = async (rec) => {
        const markers = resolveMarkers(site, rec.page, rec.recommendation_type);
        if (!markers) return { status: 'blocked', reason: 'no marker configuration for this generator on this page' };
        const { prepareTemplate } = await import('../../implementers/lib/template-preparer.js');
        const { fetchMainPage, normalizeUrl } = await import('../../free-audit/fetchPage.js');
        return prepareTemplate(site, rec.page, markers, { fetchFile: getFileContent, fetchLivePage: (u) => fetchMainPage(normalizeUrl(u)), branch: baseBranch(site) });
      };
      const res = await resolveBlockedRows(rows, gates, { refresh: refreshRecommendationBlockState, siteId, prepare: prepareForRec, log: (m) => console.log(`[auto-remediation] ${clientLabel}: ${m}`) });
      if (res.tried) console.log(`[auto-remediation] ${clientLabel}: worker-led — ${res.tried} blocked item(s) re-checked with repair on: ${res.cleared} cleared, ${res.dropped} no longer real, ${res.stillBlocked.length} still blocked.`);
      for (const b of res.stillBlocked.slice(0, 10)) console.log(`[auto-remediation] ${clientLabel}:   still blocked ${b.type} #${b.id}: ${b.reason}`);
    } catch (err) { console.error(`[auto-remediation] ${clientLabel}: worker-led blocker resolution failed (${err.message}); blocked items stay held this run.`); }
  }
  // A rewrite of a page that already earns clicks is done as an addition instead: the title and the words that rank stay as they are (owner, 2026-12-27).
  // A news correction is not: it replaces facts that are now wrong, and a person approves it.
  for (const r of rows) {
    if (r.recommendation_type !== 'refresh-content' || r.blocked_reason || r.detecting_agents?.includes('news-posts') || !isProtectedChange(r, protectedPages)) continue;
    r.recommendation_type = 'expand-content';
    r.risk_tier = 'safe';
  }
  const eligible = rows.filter((r) => {
    if (r.recommendation_type === 'comparison-page') return false; // old rows: no writer exists for this type
    if (r.finding_ids.some((fid) => draftedFindingIds.has(fid))) return false;
    if (pendingDraftFilePaths.has(resolveFile(site, r.page))) return false;
    // Putting back a title we changed is always allowed: not protected-gated, not suppressed (the bad measurement that
    // queued it is exactly what wrote the suppression), never counted against the allowance.
    if (isRestore(r) && r.recommendation_type === 'meta-title' && !r.blocked_reason && REJECTED_OK(r)) return true;
    // A fix measured to have made THIS page worse (fix_impact -> migration
    // 182). learnedMap below is site-wide per generator and structurally
    // cannot express this, which is why a harmful-but-successful fix used to
    // come straight back on its next detection. Checked before
    // classifyRecommendation so a suppressed page is excluded even when it
    // would otherwise be a probation probe — re-proving a generator must
    // happen somewhere it has not already been measured doing harm.
    if (suppressionsEnforced && isSuppressed(suppressions, {
      scope: 'page', scopeKey: r.params?.page || r.page, generatorId: r.recommendation_type,
    })) return false;
    // A landing page saved before it was released from approval (risk-tiers.js, 2026-12-23) still carries the old label. A blocked one stays blocked.
    if (r.recommendation_type === 'landing-page' && !r.blocked_reason && !requiresHumanReview(r)) r.risk_tier = 'safe';
    const classified = classifyRecommendation(r, learnedMap, protectedPages);
    if (classified.decision === AUTONOMY_DECISION.SAFE_TO_AUTO_EXECUTE) return true;
    if (titleAllowance.allow(r, classified)) return true;
    // WORKER-LED (owner's rule, 2026-12-02): what the overnight agents found goes to the Claude worker, which fixes it or clears what blocked it. A blocked item, a
    // non-safe generator and a demoted generator are not held back here: a review-first site drafts for approval, every other site's fix goes into its PR.
    // A ranking page's title and links are what is working: an automatic site leaves them alone and improves the rest of the page.
    if (workerLed && !isReviewFirst(site) && isProtectedChange(r, protectedPages)) return false;
    if (workerLed) {
      const d = reviewOnlyDecision(r, classified, { protectedHeld: isProtectedChange(r, protectedPages), isDemoted: !!learnedMap.get(r.recommendation_type)?.demote, state: workerState });
      // Once per demoted generator per run: find WHY it fails and send that to the platform's code self-repair (a PR for a person to merge). Never blocks the item.
      if (learnedMap.get(r.recommendation_type)?.demote && !workerState.diagnosed.has(r.recommendation_type)) {
        workerState.diagnosed.add(r.recommendation_type);
        diagnoseDemotedGenerator(siteId, r.recommendation_type, { queryFn: query, escalate: maybeEscalateToCodeRepair, restore: (sid, gid) => restoreGeneratorIfValidated(sid, gid, { learnedMap }) })
          .then((dx) => console.log(`[auto-remediation] ${clientLabel}: demoted generator ${dx.generatorId}: ${dx.status}${dx.rootCause ? ` — cause "${dx.rootCause.slice(0, 120)}" (${dx.count}/${dx.total})` : ''}${dx.intervention ? `. Needs: ${dx.intervention}` : ''}`))
          .catch((err) => console.error(`[auto-remediation] ${clientLabel}: diagnosing demoted generator ${r.recommendation_type} failed: ${err.message}`));
      }
      // Owner, 2026-12-08: not being in the safe tier no longer means review-only. It ships in the day's PR like any other fix; a person still merges that PR.
      if (d.take) return true;
      return false; // held: a protected page, a blocker that did not clear, or a demoted generator's attempts for today are used (the one-off probation probe is replaced by this)
    }
    return isProbationProbe(r);
  });
  for (const generatorId of probedGeneratorIds) {
    console.log(`[auto-remediation] ${clientLabel}: ${generatorId} is demoted with no attempt in ${(PROBATION_COOLDOWN_MS / 3600000).toFixed(0)}h — granting one probation probe this run.`);
  }

  // Publishing cadence, applied BEFORE the daily budget so a paced generator
  // can't consume budget slots it isn't due for.
  //
  // This used to be the unattended path's alone, on the reasoning that a
  // human clicking "Execute Safe Fixes" is deliberately asking for a batch
  // and doesn't need the agent's sense of rhythm imposed on them. Real usage
  // disproved that: three bulk runs on 2026-09-01 produced 61 blog-outline
  // drafts and opened one PR carrying 42 net-new blog posts. The click asks
  // for a batch of FIXES; it was never a decision to publish a quarter's
  // worth of blog content at once. Both paths now share this via
  // ship-pacing.js.
  // EVIDENCE GATE for blogs (lib/blog-cycle/select.js): what replaces a person's approval of a topic. Before pacing, so the blog day's ceiling is filled from
  // topics that already passed (client-specific business relevance, no duplicate, no cannibalisation, real evidence) and a rejected topic never takes one of
  // the slots. BLOG_EVIDENCE_GATE: 'log' (default) records every decision and changes nothing; 'enforce' filters; 'off' skips. Blogs on a normal day are
  // dropped by the blog-day rule anyway, so they are not judged then. Any failure here is contained inside the gate (log: ignored, enforce: blogs held).
  // What no rewrite can fix, the worker fixes in the site's own files; the edits join the day's one pull request (site-file-repair.js).
  // `act`: only a real fixing run may prepare a repair or search for topics; the pipeline's selection step must change nothing outside.
  if (act && workerLed && !isReviewFirst(site) && !protectedPages.unknown) { // not knowing which pages rank: next run
    const { repairSiteFiles } = await import('./site-file-repair.js');
    const llm = async (system, user) => (await import('../../llm.js')).callLLMForJson(system, user, { task: 'content', maxTokens: 8000, siteId });
    const n = await repairSiteFiles(site, rows, { resolveFile, llm, ranking: [...protectedPages.pages] });
    if (n) console.log(`[auto-remediation] ${clientLabel}: ${n} site file repair(s) added to the day's batch.`);
  }

  // Prompts first: already answered, added to an existing page, or a new post (prompt-route.js).
  // Landing topics of a site with no page template improve an existing page instead (same file).
  const placed = act ? await (await import('./prompt-route.js')).routeLandingTopics(site, eligible) : eligible;
  const routed = act && promptDayMode() === 'prompt' ? await (await import('./prompt-route.js')).routePrompts(site, placed) : placed;
  let gatedEligible = routed;
  if ((blogDayMode() !== 'normal' || promptDayMode() === 'prompt') && eligible.some((r) => r.recommendation_type === 'blog-outline')) {
    try {
      const { applyBlogEvidenceGate } = await import('../../lib/blog-cycle/select.js');
      const gated = await applyBlogEvidenceGate(site, routed);
      gatedEligible = gated.kept;
      for (const note of gated.notes) console.log(`[auto-remediation] ${clientLabel}: ${note}`);
      if (act && workerLed && blogDayMode() === 'blog' && !topicsOnlyFor(site)) {
        try {
          const [{ topUpBlogTopics }, { runTopicResearchForSite }] = await Promise.all([import('../../lib/blog-cycle/top-up.js'), import('../../lib/topic-research/research.js')]);
          gatedEligible = gatedEligible.concat(await topUpBlogTopics(site, {
            have: gatedEligible.filter((r) => r.recommendation_type === 'blog-outline' && !isPromptBlog(r)).length,
            written: await countDraftsOfTypeToday(siteId, 'blog-outline', site.timezone || 'UTC'), ceiling: blogCycleCeiling(),
            knownIds: new Set(rows.map((r) => r.id)), research: runTopicResearchForSite, listOpen: listOpenRecommendations,
            usable: (r) => !r.finding_ids.some((fid) => draftedFindingIds.has(fid)) && classifyRecommendation(r, learnedMap, protectedPages).decision === AUTONOMY_DECISION.SAFE_TO_AUTO_EXECUTE,
            gate: applyBlogEvidenceGate, log: (m) => console.log(m),
          }));
        } catch (err) { console.error(`[auto-remediation] ${clientLabel}: blog topic top-up unavailable (${err.message})`); }
      }
    } catch (err) { console.error(`[auto-remediation] ${clientLabel}: blog evidence gate unavailable (${err.message}); candidates unchanged`); }
  }
  const { paced, notes: pacingNotes } = await applyPacing(site, gatedEligible);
  for (const note of pacingNotes) console.log(`[auto-remediation] ${clientLabel}: ${note}`);

  // Convergence cap: a finding that has already failed this many times for an
  // item-specific reason stops being auto-drafted. It stays open and fully
  // visible — what stops is spending a model call per run to reach the same
  // error. See ship-pacing.js for the measured churn this ends.
  // Worker-led: the caps on items that failed/refused before do not hold them back; the worker is the one who retries them (still once per day, and a generator that
  // fails twice in one run is still quarantined for the rest of that run by the loop below, so nothing spins).
  const { converged, notes: convergenceNotes } = await applyConvergenceCap(site, paced);
  for (const note of convergenceNotes) console.log(`[auto-remediation] ${clientLabel}: ${note}`);

  // Refusal cap: the convergence cap above counts abandoned DRAFTS, and a
  // refusal never creates one, so a permanently-refusing item slipped past
  // both it and the learned score. See applyRefusalCap for the live case (one
  // item refused 22 times, re-attempted hourly).
  const { kept: cappedKept, notes: refusalNotes } = await applyRefusalCap(site, converged);
  for (const note of refusalNotes) console.log(`[auto-remediation] ${clientLabel}: ${note}`);
  // Worker-led: an item the caps held gets ONE controlled retry a day (never within 20h of its last attempt, a few per site), prepared for approval, not shipped.
  let candidates = cappedKept;
  if (workerLed && cappedKept.length < paced.length) {
    const retries = pickControlledRetries(paced, cappedKept, await attemptSummaryByFinding(siteId).catch(() => new Map()));
    if (retries.length) {
      candidates = [...cappedKept, ...retries];
      console.log(`[auto-remediation] ${clientLabel}: worker-led — ${retries.length} item(s) held by the failure/refusal caps get one controlled retry today: ${retries.map((r) => `#${r.id}`).join(', ')}.`);
    }
  }

  // Each item's last attempt: the worker is told why it was refused, and what was tried today goes behind what was not.
  const attempts = workerLed ? await attemptSummaryByFinding(siteId).catch(() => new Map()) : new Map();
  // A generator's own refusal (quality-gate-exhausted, not enough page text) leaves no draft and so no attempt row: it is read from generator_outcomes.
  const outcomesToday = workerLed ? (await query(
    `SELECT recommendation_id, outcome, detail, created_at FROM generator_outcomes WHERE site_id = $1 AND recommendation_id IS NOT NULL AND outcome <> 'shipped' AND created_at > now() - interval '12 hours'`, [siteId],
  ).catch(() => ({ rows: [] }))).rows : [];
  const refusedToday = new Set(outcomesToday.map((r) => Number(r.recommendation_id)));
  // Refused today for a fault of its own: the next pass would only hear the same answer (2026-12-24: 20 items refused up to 5 times each, hours of worker time).
  const answeredToday = refusedAlreadyToday(outcomesToday);
  if (answeredToday.size) {
    const before = candidates.length;
    candidates = candidates.filter((r) => !answeredToday.has(Number(r.id)));
    if (candidates.length < before) console.log(`[auto-remediation] ${clientLabel}: ${before - candidates.length} item(s) already refused today — tried again tomorrow, not every pass.`);
  }
  const triedToday = (r) => Number(refusedToday.has(Number(r.id)) || Date.now() - new Date(attempts.get(r.finding_ids?.[0])?.lastAt || 0).getTime() < 12 * 3_600_000);

  // Daily budget. `remaining` can go negative if the limit was lowered
  // mid-day after work was already done — Math.max keeps that a clean "no
  // budget left" rather than a negative slice that would silently take
  // everything. Also capped by the platform-wide ceiling (globalRemaining),
  // when the caller supplied one — whichever is tighter wins.
  // ADAPTIVE BUDGET. The site's configured limit is the BASELINE, not the
  // ceiling: when the eligible backlog is deep enough that a baseline day
  // would leave most of it untouched, the day surges to SURGE_DAILY_LIMIT.
  //
  // The point is to drain a backlog at the rate it actually accumulates
  // without paying for that capacity on quiet days — a flat 80 would spend
  // GitHub API budget and model calls chasing work that isn't there, and a
  // flat 60 can never catch up on a site carrying 500+ open items.
  //
  // Measured against `candidates` (post-pacing, post-convergence, post-refusal
  // — i.e. genuinely shippable work), never against raw open rows, so a
  // backlog made entirely of held or demoted items can't trigger a surge that
  // would then find nothing to do with the extra slots.
  // What the analyst found losing ground, and which of today's candidates sit
  // on those pages. Never fatal: a site with no GSC history, or an outage,
  // simply runs a normal 60 day — the same posture the metrics fetch below
  // already takes.
  const { declines, siteWide } = await loadDeclines(siteId, { timezone: site.timezone || 'UTC' }).catch((err) => {
    console.warn(`[auto-remediation] ${clientLabel}: decline detection unavailable (${err.message}) — running a baseline day with no analyst lane.`);
    return { declines: new Map(), siteWide: null };
  });

  // EVIDENCE-BACKED LANE MEMBERSHIP. analyst-fusion.js's nightly pass
  // (job.js's runAnalystFusionForAllSites) already corroborated signals
  // across decline-detection, the insight pipeline and growth-opportunities,
  // gated on real input freshness, and recorded every conclusion that
  // cleared the bar in analyst_evidence with verdict='act'. That table —
  // not "any recommendation whose page happens to be in declines" — is the
  // authority for which of today's candidates are genuinely evidence-backed,
  // which is what "never manufacture weak Analyst recommendations to fill
  // the quota" requires in practice: a page can be in `declines` on ONE
  // signal alone (decline-detection's own threshold), which fusion would
  // correctly leave at 'monitor', not 'act', if nothing else corroborates it.
  //
  // Falls back to the raw declines Map when fusion has not run for this site
  // yet (a brand-new site, or before the first nightly pass) — never a hard
  // dependency, same posture as every other Analyst integration point.
  // Only RECENT evidence defines the lane. listActionableAnalystEvidence has no age limit, so once the nightly fusion step went silent (nothing written for any site after
  // 2026-11-26) the lane stayed pinned to week-old findings and ignored every new decline (Admizz fell from 46 to 8 clicks a week with nobody flagged). Evidence older than
  // ANALYST_EVIDENCE_MAX_AGE_DAYS no longer counts; with none recent the lane falls back to the pages decline-detection sees falling now, exactly as for a site fusion has
  // never run for.
  const evidenceMaxAgeMs = (Number(process.env.ANALYST_EVIDENCE_MAX_AGE_DAYS) || 3) * 24 * 60 * 60 * 1000;
  const allActEvidence = await listActionableAnalystEvidence(siteId).catch(() => []);
  const actEvidence = recentActEvidence(allActEvidence, { maxAgeMs: evidenceMaxAgeMs });
  if (allActEvidence.length && !actEvidence.length) console.warn(`[auto-remediation] ${clientLabel}: the analyst's evidence is older than ${Math.round(evidenceMaxAgeMs / 86_400_000)} days (${allActEvidence.length} finding(s), none recent) — the analyst lane uses the pages declining now instead.`);
  let analystFindingIds = actEvidence.length ? new Set(actEvidence.map((e) => e.finding_id)) : null;
  // Predicted growth keywords are the analyst's work too, so they share its 20 slots. They have no evidence row of their own.
  const predictedIds = candidates.flatMap((r) => r.finding_ids || []).filter((id) => String(id).startsWith('analyst-outlook:'));
  if (predictedIds.length) {
    const base = analystFindingIds || candidates.filter((r) => declines.has(r.params?.page || r.page)).flatMap((r) => r.finding_ids || []);
    analystFindingIds = new Set([...base, ...predictedIds]);
  }
  const decliningCandidates = analystFindingIds
    ? candidates.filter((r) => (r.finding_ids || []).some((fid) => analystFindingIds.has(fid)))
    : candidates.filter((r) => declines.has(r.params?.page || r.page));
  if (siteWide?.siteIsDown) {
    // Reported, never acted on by mass-shipping. detectDeclines already
    // measures every page RELATIVE to this site-wide move, so a uniform fall
    // marks no individual page — which is correct: no page edit fixes an
    // algorithm update, and opening 80 PRs at one would add risk, not traffic.
    console.warn(`[auto-remediation] ${clientLabel}: SITE-WIDE impressions down ${Math.abs(Math.round(siteWide.impressionsChangePct * 100))}% (${siteWide.priorImpressions} -> ${siteWide.currentImpressions}) — per-page declines are measured net of this, so only pages falling faster than the site are escalated.`);
  }

  // Lane sizing — delegated entirely to lib/autonomous-quota.js's
  // laneBudgets(), the single place both numbers (60/20 normal, 100 hard
  // ceiling across every autonomous source) are decided. `site.
  // auto_remediation_daily_limit` still works as an explicit per-site
  // override (laneBudgets' siteLimitOverride) — it can only ever TIGHTEN the
  // day, never raise it past the platform's hard ceiling, which is what
  // makes an operator's override actually mean "never more than this."
  // Fetched here, BEFORE budget sizing, so their demand is real input to
  // laneBudgets — not an afterthought squeezed into whatever headroom
  // happened to survive ordinary analytics selection. Without this, a day
  // with zero open recommendations but real queued learned-repair/
  // file-edits work computed remaining=0 from analyticsCandidates=0 alone
  // and returned before the drain code below ever ran, silently leaving
  // genuinely prepared, already-validated work unshipped.
  // A review-first site's client approves every change before anything is committed. The learned-repair and file-edits queue lanes
  // ship work with no draft for the client to look at, so on such a site they are not drained here (they stay queued).
  const reviewFirst = isReviewFirst(site);
  const learnedRepairAll = reviewFirst ? [] : (await listQueueItemsByState(siteId, QUEUE_STATES.QUEUED)).filter((r) => r.source === 'learned-repair');
  // The shared queue's lanes never pass through classifyRecommendation, so the
  // protected-page rule is applied where they are drained (protected-pages.js).
  const { kept: learnedRepairQueueItems, held: learnedRepairHeld } = splitProtectedQueueItems(learnedRepairAll, protectedPages);
  if (learnedRepairHeld.length) {
    console.log(`[auto-remediation] ${clientLabel}: ${learnedRepairHeld.length} learned-repair item(s) target a page that earns clicks / ranks near the top — held for a person, not shipped.`);
  }
  // Every producer that queues its own PRE-COMPUTED, already-validated file
  // edits rather than a draft — content-repair (repair-site-content-live.js)
  // and template-capability-repair (repair-template-capability.js). Both
  // share the identical shape (params.edits, params.commitMessage) and the
  // identical drain treatment below, so they are not distinguished by
  // source here — only by `kind`.
  const fileEditsAll = reviewFirst ? [] : (await listQueueItemsByState(siteId, QUEUE_STATES.PREPARED)).filter((r) => r.kind === 'file-edits');
  const { items: fileEditsQueueItems, held: fileEditsHeld } = splitProtectedFileEdits(
    fileEditsAll, protectedFilePaths(site, protectedPages, resolveFile), { unknown: protectedPages.unknown },
  );
  for (const h of fileEditsHeld) {
    console.log(`[auto-remediation] ${clientLabel}: file-edits item ${h.itemId} — held ${h.paths.length} edit(s) on ranking page file(s) for a person: ${h.paths.slice(0, 5).join(', ')}.`);
  }
  const sharedQueueDemand = learnedRepairQueueItems.length + fileEditsQueueItems.length;

  // FIRST-30-DAY SURGE MODE. Only the site's daily limit changes (60 -> 100 while sites.surge_mode_until is in the future);
  // laneBudgets below still applies the hard 100 ceiling, the reserved analyst lane and "eligible work only".
  const surge = surgeStatus(site.surge_mode_until);
  // Prompt additions are sized apart from the 60 (lib/blog-day.js): their own limit, none on a paused site.
  const allAdditions = candidates.filter(isPromptAddition);
  const additionsRoom = allAdditions.length && effectiveSiteLimit(site.auto_remediation_daily_limit, surge) !== 0
    ? Math.max(0, promptAddMax() - await countPromptAdditionsToday(siteId, site.timezone || 'UTC')) : 0;
  const additions = allAdditions.slice(0, additionsRoom);
  const counted = candidates.filter((r) => !isPromptAddition(r));
  const declining = decliningCandidates.filter((r) => !isPromptAddition(r));
  const analyticsCandidates = counted.length - declining.length + sharedQueueDemand;
  const { analyticsBudget, analystBudget, dailyLimit, remaining, ceiling, target } = laneBudgets({
    analyticsCandidates,
    analystCandidates: declining.length,
    siteLimitOverride: effectiveSiteLimit(site.auto_remediation_daily_limit, surge),
    spentToday,
    globalRemaining,
  });

  console.log(
    `[auto-remediation] ${clientLabel}: capacity — analytics ${analyticsBudget} `
    + `(${analyticsCandidates} eligible), analyst ${analystBudget}/${ANALYST_MAX} `
    + `(${decliningCandidates.length} evidenced), total ${dailyLimit}/${ceiling} (spent today across every `
    + `autonomous lane: ${spentToday}).`
    + (surge.active ? ` Surge Mode ACTIVE day ${surge.day}/30 (expires ${surge.expiresAt}).` : '')
  );
  if (dailyLimit < target) {
    console.log(`[auto-remediation] ${clientLabel}: only ${dailyLimit} genuinely eligible item(s) available against the ${target} normal target — shipping all of them rather than padding to reach it.`);
  }
  // What is done today whatever the budget (owner, 2026-12-08): internal links, FAQs, the analyst's findings and high priority.
  const analystIds = new Set(decliningCandidates.map((r) => r.id));
  const rankOf = (r) => urgencyRank(r, analystIds);
  const urgentCandidates = counted.filter((r) => rankOf(r) < URGENCY_OTHER);
  // urgentIds = what the run loop does outside the budget, so the additions are in it.
  const urgentIds = new Set([...urgentCandidates, ...additions].map((r) => r.id));
  if (remaining === 0 && urgentCandidates.length === 0 && additions.length === 0) {
    // A dailyLimit of 0 from zero genuinely eligible candidates is not the
    // same fact as a real budget cap being reached — nothing was ever
    // going to be attempted today, so there is nothing to report as
    // "exhausted" or "ceiling-reached". Both of those imply real, present
    // work that the budget stopped; stoppedReason stays null (the same
    // "skipped, never attempted-and-failed" contract every other
    // ineligibility path in this function already honors) so a caller can't
    // mistake an empty queue for a stopped run.
    const reason = candidates.length === 0 ? null : (spentToday >= ceiling ? 'budget-exhausted' : 'global-ceiling-reached');
    console.log(`[auto-remediation] ${clientLabel} has no budget left this run (${spentToday}/${dailyLimit} site budget used${globalRemaining < Infinity ? `, ${globalRemaining} left in the platform-wide ceiling` : ''}) — nothing attempted.`);
    return { done: finish({ attempted: 0, shipped: 0, failed: 0, skipped: candidates.length, spentToday, dailyLimit, stoppedReason: reason }) };
  }

  // GROWTH-VALUE SELECTION. The day's queue is built, scored and ranked
  // before a single item executes — see daily-queue.js for the passes and
  // growth-scoring.js for what each factor is worth.
  //
  // Replaces a sort on `priority` then `expected_impact.value`. Both inputs
  // were unsound: `priority` is assigned by priorityByRank as thirds within
  // ONE agent's own run (so two agents' 'high' are not the same claim), and
  // `expected_impact.value` carries a different unit per agent — impressions
  // here, an affected-item count there, a percentage elsewhere — so
  // multiplying it across generators compared unlike quantities. The
  // 5-per-category cap it fed is gone too: it thinned by Action Center
  // display category, which is a UI grouping, and three real sources
  // (growth-opportunities, analyst-insights, analyst-keyword-gaps) match no
  // taxonomy key at all and so shared one cap between them.
  //
  // Real GSC metrics are fetched per run and keyed by page. Failure is not
  // fatal: an empty map simply means every item scores on severity, breadth
  // and confidence alone, which is already the case for the ~80% of pages
  // that have no measured demand (see growth-scoring.js's thin-data note).
  const metricsEnd = new Date();
  const metricsStart = new Date(metricsEnd.getTime() - 28 * 24 * 60 * 60 * 1000);
  const iso = (d) => d.toISOString().slice(0, 10);
  const metricRows = await getQueryPageMetrics(siteId, iso(metricsStart), iso(metricsEnd), { minImpressions: 1 })
    .catch((err) => {
      console.warn(`[auto-remediation] ${clientLabel}: GSC metrics unavailable for scoring (${err.message}) — ranking on severity/breadth/confidence only.`);
      return [];
    });
  const pageMetrics = buildPageMetrics(metricRows);
  // The ctr-gap bonus compares a page to this site's own CTR at its rank (site-ctr-curve.js), from the same rows; with no rows
  // it is exactly the fixed industry curve, so a metrics failure changes nothing.
  const ctrCurve = buildSiteCtrCurve(metricRows, { siteName: site?.name });

  // Industry knowledge (Phase 4): empty unless INDUSTRY_INTELLIGENCE_RANKING=on, and only validated, project-agnostic patterns
  // are ever scored (see growth-scoring.js industryScore). A load failure leaves ranking unchanged.
  const industryMap = await loadIndustryMap(siteId);
  // Where this project is in its 30 / 30 / ongoing growth programme; null (unchanged ranking) if the clock cannot be read.
  const growth = await loadGrowthStage(siteId);
  const { queue: scoredQueue, deferred: selectionDeferred, report: selection } = buildDailyQueue({ candidates: applyBlogDay(counted, blogDayMode(), promptDayMode()), remaining, pageMetrics, ctrCurve, learnedMap, industryMap, growth, declines, analystBudget, analystFindingIds, baselineBudget: Math.max(0, analyticsBudget - spentToday) });
  // PRIORITY FIRST (owner, 2026-12-08): every high-priority item is done today, even past the budget, ahead of the rest;
  // the budget is then filled with medium and low by growth score, and what does not fit goes first tomorrow.
  const queuedIds = new Set(scoredQueue.map((item) => item.rec.id));
  const extraHigh = applyBlogDay(urgentCandidates, blogDayMode(), promptDayMode()).filter((r) => !queuedIds.has(r.id)).map((rec) => ({ rec, factors: ['done today'] }));
  // What already failed today goes behind everything not yet tried, whatever its priority: on 2026-12-22 a few items were rewritten every pass while 43 were never reached.
  // Then internal links, FAQs, the analyst's findings and high priority, and the rest by growth score (sort is stable).
  const queue = [...[...scoredQueue, ...extraHigh].sort((a, b) => triedToday(a.rec) - triedToday(b.rec) || rankOf(a.rec) - rankOf(b.rec)),
    ...additions.map((rec) => ({ rec, factors: ['prompt addition'] }))]; // after the day's fixes
  const budgeted = queue.map((item) => item.rec);
  if (extraHigh.length) console.log(`[auto-remediation] ${clientLabel}: ${extraHigh.length} item(s) added past today's budget — internal links, FAQs, analyst findings and high priority are always done the same day.`);
  const scoreById = new Map(queue.map((item) => [item.rec.id, item]));
  for (const note of selection.groupNotes) console.log(`[auto-remediation] ${clientLabel}: ${note}`);
  console.log(
    `[auto-remediation] ${clientLabel}: queue built — ${selection.eligible} eligible, ${selection.selected} selected of ${remaining} budget. `
    + `By lane: ${JSON.stringify(selection.byLane)}. By tier: ${JSON.stringify(selection.byTier)}. By generator: ${JSON.stringify(selection.byGenerator)}.`
  );
  for (const top of selection.topSelected.slice(0, 5)) {
    console.log(`[auto-remediation] ${clientLabel}:   #${top.id} ${top.type} score=${top.score} [${top.tier}] ${top.factors.join(', ')}`);
  }
  // Never silently truncate: a run that ships 30 of 41 open issues must say
  // so, or the Action Center looks like it simply found fewer problems.
  if (budgeted.length < candidates.length) {
    console.log(`[auto-remediation] ${clientLabel}: ${candidates.length} eligible, taking ${budgeted.length} within today's budget (${spentToday}/${dailyLimit} already used); ${candidates.length - budgeted.length} deferred to tomorrow.`);
  }

  return { ctx: { metricRows, attempts, urgentIds, titleAllowance, budgeted, candidates, ceiling, dailyLimit, eligible, fileEditsQueueItems, learnedRepairQueueItems, now, preconditionsEnforced, queue, remaining, rows, selection, selectionDeferred, spentToday, surge, protectedPages } };
}

export async function autoRemediateSafeRecommendations(siteId, {
  globalRemaining = Infinity,
  onboardingAnalysisPending = isOnboardingAnalysisPending,
  // Soft time limit for THIS site's run (ms since epoch). Checked between items, where
  // stopping is safe; never mid-push.
  deadlineAt = null,
  // Ship only what the shared queues (learned-repair, content/template repair) already hold; choose and draft nothing new. The daily
  // pipeline's 11:00 run uses this: new fixes come only from its PREPARE stage, so unprepared work cannot ship.
  drainOnly = false,
} = {}) {
  const site = await getSiteById(siteId);
  // No site row to attribute a run log to (auto_remediation_runs.site_id is a
  // real FK) — nothing to record, same 'disabled' outcome as the flag being off.
  if (!site) return { attempted: 0, shipped: 0, failed: 0, skipped: 0, stoppedReason: 'disabled' };

  // Human-facing label for this run's log lines. client_number is the small
  // sequential onboarding number (1, 2, 3...) shown to people; the real
  // sites.id primary key (e.g. 8862) is never sequential and isn't what
  // anyone reading these logs is trying to track a site by.
  const clientLabel = site.client_number ? `client #${site.client_number}` : `site ${siteId}`;

  const startedAt = new Date();
  // Every exit below goes through this so `auto_remediation_runs` always has
  // a row for what a console-only log used to be the only record of — see
  // migration 136's own comment for the 2026-09-02 incident this answers.
  const finish = (result) => {
    // recordAutoRemediationRun already swallows its own errors — never blocks
    // on the write finishing.
    recordAutoRemediationRun(siteId, { startedAt, finishedAt: new Date(), ...result });
    return result;
  };

  const selection_ = await selectRemediationCandidates(site, siteId, { globalRemaining, onboardingAnalysisPending, finish, clientLabel, act: !drainOnly });
  if (selection_.done) return selection_.done;
  const { urgentIds, metricRows, attempts, titleAllowance, budgeted, candidates, ceiling, dailyLimit, eligible, fileEditsQueueItems, learnedRepairQueueItems, now, preconditionsEnforced, queue: selectedQueue, remaining, rows, selection, selectionDeferred: selectedDeferred, spentToday, surge, protectedPages } = selection_.ctx;
  const queue = drainOnly ? [] : selectedQueue;
  const selectionDeferred = drainOnly ? [] : selectedDeferred;

  // Review-first site: drafts are made and left for the client (see shipDraftForRecommendation); none are shipped.
  const reviewFirst = isReviewFirst(site);
  // Verifies, from the real repo tree, where each page's content lives before anything is drafted (null when the site has no repo).
  const pageSourceResolver = makePageSourceResolver(site);
  let draftedForReview = 0;
  let shipped = 0;
  let failed = 0;
  // Refusals are a SUBSET of `failed` — reported separately so a run that
  // declined three items honestly is not read as three things going wrong.
  let refused = 0;
  let quarantined = 0;
  // Closed pre-flight, before ever calling generateDraft — the shared
  // verification layer's own live/repo re-check confirmed the
  // recommendation's premise is already gone (see verifyRecommendation).
  // Disjoint from `shipped`/`failed`: nothing was drafted at all.
  let resolved = 0;
  // Blocked pre-flight — verifyRecommendation found a genuine conflict it
  // has no safe basis to resolve automatically. Also disjoint from
  // `shipped`/`failed`: nothing was drafted, and unlike `resolved` this
  // recommendation stays open (blocked, not closed) for a human.
  let conflicted = 0;
  let designPending = 0; // items skipped because their page's current design could not be confirmed (neither refused nor failed)
  let consecutiveSystemicFailures = 0;
  let stoppedReason = null;
  let attempted = 0;
  let lost = 0; // attempts that produced nothing: the day's budget is for fixes that get through, so these give their slot back
  let additionsAttempted = 0;
  let slotsFull = false;
  let highAttempted = 0; // high-priority attempts, outside the budget

  // FAILURE HANDLING. Two independent mechanisms, not one all-purpose
  // breaker — see failure-policy.js for why the old single counter conflated
  // them:
  //
  //   1. SYSTEMIC breaker: consecutive SYSTEMIC failures (GitHub auth dead,
  //      DB unreachable, repo gone) stop the whole run — every later item
  //      shares the same fault, so stopping is correct and cheap.
  //   2. FAMILY quarantine: an individual failure shape that repeats
  //      (locations.js missing an entry, a malformed draft) never stops
  //      anything. Once a (generator, normalized-error) family has failed
  //      FAMILY_FAILURE_LIMIT times, that GENERATOR is quarantined for the
  //      rest of THIS run and the freed budget slot is backfilled from the
  //      next-best deferred candidate instead. Quarantining by generator
  //      rather than the exact family text is a deliberate, coarser choice:
  //      a not-yet-attempted item's failure shape can't be known in advance,
  //      so the only way to actually stop retrying a known-bad pattern
  //      without prescience is to treat two matching failures from the same
  //      generator as evidence about that generator's remaining candidates
  //      this run — reversed every run (a fresh Map/Set below), so a
  //      generator quarantined today is tried again tomorrow once whatever
  //      broke it is fixed.
  const familyFailureCounts = new Map(); // familyKey -> count, this run only
  const quarantinedGenerators = new Map(); // generatorId -> reason, this run only
  // A quarantine saves budget; it must never hide work that would succeed. A quarantined generator is still PROBED: every QUARANTINE_PROBE_EVERY-th item of it is attempted
  // anyway, and one success lifts the quarantine (its failure tallies reset), so a bug that only hits some pages stops costing the generator's other pages.
  const quarantineSkipCounts = new Map(); // generatorId -> items skipped since the quarantine (or the last probe)
  const liftQuarantine = (generatorId) => {
    if (!quarantinedGenerators.delete(generatorId)) return;
    for (const m of [familyFailureCounts, refusalFamilyCounts]) for (const k of [...m.keys()]) if (String(k).startsWith(`${generatorId}`)) m.delete(k);
    quarantineSkipCounts.delete(generatorId);
    console.log(`[auto-remediation] ${generatorId}: a probe succeeded, so it is no longer quarantined this run.`);
  };
  const quarantineNotes = [];
  const refusalFamilyCounts = new Map(); // generator+reason -> refusals this run
  const refusalReasons = []; // every refusal this run with its classified kind, for the run summary
  let needsInput = 0; // items parked because a person must supply something (not refusals of the generator)

  // Batch the git push the same way routes/action-center.js's
  // executeSafeFixes does: every item below ships with deferPr, so its
  // commit is created but the branch ref doesn't move and no PR opens per
  // item — see github-ops.js's beginBatchPush. With a 60-item daily budget,
  // this collapses what used to be up to 60 separate pushes (each its own
  // Vercel preview build) into one, at the end of this run. Only begun when
  // there's actually something to attempt, and ALWAYS finalized below when
  // begun (even if every attempt fails and `pending` ends up empty) —
  // beginBatchPush's state is only ever cleared by a matching finalize
  // call, so skipping that call on an empty-but-begun run would leave it
  // dangling for the rest of this process's life, silently deferring any
  // later single-click push to this same branch that never gets flushed.
  const branchName = batchBranchName(site);
  // BACKFILL. `queue` already holds up to `remaining` items, but a
  // quarantined generator's slots would otherwise go unused even though
  // `deferred` may hold plenty of eligible, different-generator work — which
  // is exactly the "60 slots, only 45 attempted" shortfall this redesign
  // exists to close. `backfillPool` is every scored-but-not-selected
  // candidate, best first; consumed only when quarantine frees a slot.
  const backfillPool = [...selectionDeferred].sort((a, b) => b.score - a.score);
  let backfillCursor = 0;
  const attemptedOrQueuedIds = new Set(queue.map((item) => item.rec.id));
  const nextBackfillCandidate = () => {
    while (backfillCursor < backfillPool.length) {
      const candidate = backfillPool[backfillCursor++];
      if (attemptedOrQueuedIds.has(candidate.rec.id)) continue;
      if (quarantinedGenerators.has(candidate.rec.recommendation_type)) continue;
      attemptedOrQueuedIds.add(candidate.rec.id);
      return candidate;
    }
    return null;
  };

  // SHARED QUEUE DRAIN — the other autonomous producers that no longer open
  // their own PR (learned-repair.js, repair-site-content-live.js). Their
  // work was already decided/prepared earlier in the day (see
  // store/shipping-queue.js) and fetched above (feeding laneBudgets, so a
  // day with real queued work but zero ordinary recommendations still gets a
  // nonzero budget); this run's job is only to fold whatever fits in today's
  // remaining headroom into THIS SAME batch, so the platform still produces
  // exactly one PR. How many actually get DRAINED is capped by real
  // remaining headroom computed AFTER the main loop below (`remaining -
  // attempted`), since backfill can consume budget unpredictably up to
  // `remaining` and headroom must never be over-estimated before that's known.
  const batching = queue.length > 0 || backfillPool.length > 0 || learnedRepairQueueItems.length > 0 || fileEditsQueueItems.length > 0;
  if (batching) {
    beginBatchPush(site, branchName);
    // Files this client's earlier passes staged for the 16:00 delivery are loaded back first, so this pass builds on them and never overwrites them.
    // Always, not only in worker mode: the hold (deliveryHeld) does not depend on the API fallback, so a gated resume let a held pass overwrite earlier saved work.
    await resumeStagedBatch(site, branchName);
  }
  const pending = []; // { rec, draft }
  // Non-draft-backed batch members — content-repair's file-edits. Tracked
  // separately from `pending` because finalizeBatchPr's draftIds must be
  // real `drafts` table rows (it feeds pending[0].draft.id to openDraftPr);
  // these never create one.
  const shippedFileEditsQueueIds = [];
  let prUrl = null;
  // A mutable work queue: quarantine backfilling appends to it in place, so
  // the loop below stays a single straightforward pass over `workQueue`
  // rather than needing its own nested retry logic.
  // ON A BLOG DAY THE BLOGS RUN FIRST. The day's queue holds the blogs plus any high-priority fixes; ordered by score alone, a run of failing fixes (28 Nov: Zunkiree's
  // internal-links and FAQ drafts) used up the run's failure budget and its time, and the blogs behind them were "not reached". Stable: blogs keep their order, so do the fixes.
  // A PROMPT DAY alternates instead (owner, 2026-12-27: prompts and fixes both go out): it may hold up to 100 blogs, and with all of them first no fix was ever reached.
  let workQueue = [...queue];
  if (promptDayMode() === 'prompt') workQueue = [...alternateBlogsAndFixes(queue.filter((q) => !isPromptAddition(q.rec))), ...queue.filter((q) => isPromptAddition(q.rec))];
  else if (blogDayMode() === 'blog') workQueue.sort((a, b) => Number(b.rec?.recommendation_type === 'blog-outline') - Number(a.rec?.recommendation_type === 'blog-outline'));
  // ACCOUNTABILITY: every item the selection chose must end the loop either attempted or with a recorded reason a person can act on.
  // `settled` holds the ids that did (attempted, or skipped/closed/blocked with the reason stored); the sweep after the loop records the rest.
  const settled = new Set();

  // The client's own business profile and wording rules, once per run. Without it the drafts are still made, as before.
  const business = workerMode()
    ? await import('../../lib/tenant-context.js').then(async (t) => t.businessContextPrompt(await t.loadBusinessContext(siteId, { agent: 'content' })))
      .catch((err) => { console.warn(`[auto-remediation] ${clientLabel}: business profile unavailable, drafting without it: ${err.message}`); return ''; })
    : '';
  const inWorkerContext = (rec, fn) => (workerMode() ? withWorkerContext(itemContext(site, rec, attempts.get(rec.finding_ids[0]), metricRows, { business, ranking: protectedPages.pages.has(normalizePageKey(rec.params?.page || rec.page)) }), fn) : fn());
  const shipOptions = (rec) => ({ generatorId: rec.recommendation_type, params: rec.params, findingId: rec.finding_ids[0], source: SOURCE, findingOrigin: rec.detecting_agents?.[0] || null, waitForDesignAgent: true, batchBranch: branchName, site });
  // The next items' drafts are written while the current one is published (draft-ahead.js). Only with the worker, whose lanes would otherwise sit idle.
  const draftAhead = makeDraftAhead({
    ahead: workerMode() ? draftAheadCount() : 0,
    targetOf: (rec) => { const page = rec.params?.page || rec.page; return page ? (resolveFile(site, page) || normalizePageKey(page)) : null; },
    // The same two checks the item gets at its own turn, so nothing is written for an item the loop is going to skip.
    write: async (rec) => {
      if (briefHoldReason(rec)) return null;
      if ((await verifyRecommendation(rec, { site, resolveSource: pageSourceResolver || undefined })).decision !== VERIFICATION_DECISION.STILL_VALID) return null;
      if (preconditionsEnforced && !(await checkPreconditions({ site, siteId, actionType: rec.recommendation_type, generatorId: rec.recommendation_type, params: rec.params || {}, pageUrl: rec.params?.page || rec.page || null }).catch(() => ({ ok: true }))).ok) return null;
      // A full day or a busy moment is not the item's answer: it is simply written at its turn.
      return inWorkerContext(rec, () => writeDraft(siteId, shipOptions(rec))).catch((err) => { if (isCeilingError(err) || isInfrastructureFailure(err)) return null; throw err; });
    },
  });
  const AHEAD_MIN_LEFT_MS = 10 * 60_000; // no draft is started that may not get its turn before the time limit

  for (let cursor = 0; cursor < workQueue.length; cursor++) {
    const rec = workQueue[cursor].rec;

    // Known-bad generator, established earlier THIS run — skip without
    // spending an attempt, and immediately backfill the freed slot from the
    // next-best deferred candidate so "up to 60" still means 60 whenever
    // enough eligible work exists. Not counted as failed (it never ran) and
    // does not touch either streak counter.
    const skipsSoFar = quarantineSkipCounts.get(rec.recommendation_type) || 0;
    const isProbe = quarantinedGenerators.has(rec.recommendation_type) && skipsSoFar >= QUARANTINE_PROBE_EVERY - 1;
    if (isProbe) quarantineSkipCounts.set(rec.recommendation_type, 0);
    if (quarantinedGenerators.has(rec.recommendation_type) && !isProbe) {
      quarantineSkipCounts.set(rec.recommendation_type, skipsSoFar + 1);
      quarantined++;
      settled.add(rec.id);
      await recordItemOutcome(siteId, { recommendationId: rec.id, findingId: null, generatorId: rec.recommendation_type, page: rec.page, skipReason: 'generator-quarantined', reason: `${rec.recommendation_type} was quarantined for the rest of this run after repeated failures: ${quarantinedGenerators.get(rec.recommendation_type) || 'see the run summary'}` }, { timezone: workerSessionTimezone() }).catch(() => {});
      if (attempted - lost < remaining) {
        const backfill = nextBackfillCandidate();
        if (backfill) workQueue.push(backfill);
      }
      continue;
    }

    // A task that cannot be drafted as written is held where a person can see why (task-brief.js), never silently dropped.
    const incomplete = briefHoldReason(rec);
    if (incomplete) {
      await blockRecommendation(rec.id, incomplete).catch(() => {});
      await recordItemOutcome(siteId, { recommendationId: rec.id, findingId: null, generatorId: rec.recommendation_type, page: rec.page, skipReason: 'task-incomplete', reason: incomplete }, { timezone: workerSessionTimezone() }).catch(() => {});
      needsInput++;
      settled.add(rec.id);
      if (attempted - lost < remaining) {
        const backfill = nextBackfillCandidate();
        if (backfill) workQueue.push(backfill);
      }
      continue;
    }

    // "Is the requested outcome already true?" — a safe, side-effect-free
    // re-check of live/repo reality, run BEFORE spending a generation
    // attempt (an LLM call, a GitHub read) on a recommendation whose premise
    // may already be gone by the time its turn in today's queue comes up.
    // Only generators with a real verifyCurrentState (see
    // server/generators/lib/verification-layer.js) can answer this —
    // everything else falls through unaffected, exactly as before this
    // existed. Same "skip without spending an attempt, backfill the freed
    // slot" shape as the quarantine check just above, since nothing was
    // actually attempted here either.
    const preflight = await verifyRecommendation(rec, { site, resolveSource: pageSourceResolver || undefined });
    if (preflight.decision === VERIFICATION_DECISION.ALREADY_RESOLVED) {
      await closeRecommendation(rec.id).catch(() => {});
      settled.add(rec.id);
      resolved++;
      console.log(`[auto-remediation] ${clientLabel}: rec ${rec.id} (${rec.recommendation_type}) closed before drafting — already resolved (${preflight.reason})`);
      if (attempted - lost < remaining) {
        const backfill = nextBackfillCandidate();
        if (backfill) workQueue.push(backfill);
      }
      continue;
    }
    // A genuine conflict — the generator's own re-check found the stored
    // params contradicted by current live evidence in a way it has no safe
    // basis to resolve itself (e.g. canonical.js: two detecting agents
    // silently overwrote each other's canonicalTarget in recommendations.
    // params, and the surviving one no longer matches the live content).
    // Drafting from contradicted params would be worse than not drafting at
    // all, so this blocks for a human rather than proceeding — the one
    // "genuinely cannot safely determine the action" case #10 of the
    // framework's design calls for, not a generic catch-all.
    if (preflight.decision === VERIFICATION_DECISION.CONFLICT) {
      await blockRecommendation(
        rec.id,
        `Pre-flight verification found a conflict (${preflight.reason}) that can't be safely resolved automatically — needs a human to pick the right outcome.`,
      ).catch(() => {});
      conflicted++;
      settled.add(rec.id);
      console.log(`[auto-remediation] ${clientLabel}: rec ${rec.id} (${rec.recommendation_type}) blocked before drafting — conflict (${preflight.reason})`);
      if (attempted - lost < remaining) {
        const backfill = nextBackfillCandidate();
        if (backfill) workQueue.push(backfill);
      }
      continue;
    }

    // The generator's own re-check says this cannot be fixed at page level (e.g. a duplicate schema block that comes from a shared
    // layout). Park it ONCE with the generator's own explanation, so it is not re-drafted, re-refused and re-counted every day.
    // The wording matters: classifyBlockedKind reads "shared template/layout" as a site fact, not a setup gap.
    if (preflight.decision === VERIFICATION_DECISION.NEEDS_HUMAN || preflight.decision === VERIFICATION_DECISION.OBSOLETE) {
      const why = preflight.evidence?.message || `Needs a person: ${preflight.reason}.`;
      await blockRecommendation(rec.id, String(why).slice(0, 400)).catch(() => {});
      needsInput++;
      settled.add(rec.id);
      console.log(`[auto-remediation] ${clientLabel}: rec ${rec.id} (${rec.recommendation_type}) parked before drafting — needs a person (${preflight.reason})`);
      if (attempted - lost < remaining) {
        const backfill = nextBackfillCandidate();
        if (backfill) workQueue.push(backfill);
      }
      continue;
    }

    // "Can this work succeed at all?" — a different question from
    // verifyRecommendation's "is the outcome already true?", and the one
    // that accounts for the real waste: the 116 abandoned Admizz drafts each
    // paid for a generation and then failed at APPLY time against a
    // condition knowable before a single token was produced. See
    // agents/lib/preconditions.js for the tri-state contract, in particular
    // why "could not check" never refuses.
    //
    // Flagged, and placed here rather than earlier so it runs only for items
    // that have actually reached their turn in the queue — the checks are
    // repo reads, and running them for the whole backlog would cost more than
    // it saves. Same skip-and-backfill shape as the two checks above, since
    // nothing was attempted here either.
    if (preconditionsEnforced) {
      const pre = await checkPreconditions({
        site, siteId, actionType: rec.recommendation_type, generatorId: rec.recommendation_type,
        params: rec.params || {}, pageUrl: rec.params?.page || rec.page || null,
      }).catch(() => ({ ok: true, failures: [] }));

      if (pre.advisories?.length) {
        console.log(`[auto-remediation] ${clientLabel}: rec ${rec.id} (${rec.recommendation_type}) proceeding with advisories — ${pre.advisories.map((a) => a.reason).join(', ')}`);
      }
      if (!pre.ok) {
        await blockRecommendation(
          rec.id,
          `Precondition check refused this before drafting (${pre.reason}): ${pre.detail}`,
        ).catch(() => {});
        conflicted++;
        settled.add(rec.id);
        console.log(`[auto-remediation] ${clientLabel}: rec ${rec.id} (${rec.recommendation_type}) blocked before drafting — precondition ${pre.failures.map((f) => f.reason).join(', ')}`);
        if (attempted - lost < remaining) {
          const backfill = nextBackfillCandidate();
          if (backfill) workQueue.push(backfill);
        }
        continue;
      }
    }

    if (consecutiveSystemicFailures >= SYSTEMIC_FAILURE_LIMIT) {
      stoppedReason = 'circuit-breaker-systemic';
      console.error(`[auto-remediation] ${clientLabel}: ${SYSTEMIC_FAILURE_LIMIT} consecutive SYSTEMIC failures (infrastructure, not individual items) — stopping this site's run. ${workQueue.length - cursor} candidate(s) left untouched and still open.`);
      break;
    }
    // There is deliberately NO "N refusals in a row, stop the site" rule here any more. It stopped Admizz four days running with
    // 131 safe fixes untouched, because eight refusals from one or two generators (a shared-layout schema repair, a missing
    // input) ended the run before any other generator was tried. A refusal now quarantines the GENERATOR it came from (same
    // reason twice, see below) and the loop carries on with everything else. The run still ends when nothing eligible is left,
    // when the budget is spent, or on a real systemic fault.
    // Stop STARTING new items once GitHub's remaining budget is under the
    // reserve. Deliberately a pre-check rather than only reacting to the
    // first 403: an item that begins near the floor burns a generation call
    // and several writes before failing at the push, so the cheapest place
    // to notice is before the attempt. The items left here stay open and
    // untouched for the next pass — nothing is consumed, so this costs one
    // deferred day at worst, against the whole-run collapse it prevents.
    if (getLastKnownRateLimit(site).low) {
      stoppedReason = 'github-rate-limited';
      console.warn(`[auto-remediation] ${clientLabel}: GitHub API budget under the ${RATE_LIMIT_RESERVE}-request reserve — stopping before starting more work. ${workQueue.length - cursor} candidate(s) left untouched and still open; they will be re-attempted next run.`);
      break;
    }
    if (deadlineAt && Date.now() > deadlineAt) {
      stoppedReason = 'site-time-limit';
      console.warn(`[auto-remediation] ${clientLabel}: this site's time limit for the run is up — stopping before the next item so other sites get their turn. ${workQueue.length - cursor} candidate(s) left untouched and still open.`);
      break;
    }
    // High priority never counts against the budget: it is all done today, and medium/low still get the full budget after it.
    if (slotsFull && !isPromptAddition(rec)) continue; // the 60 are used; prompt additions need no slot
    if (!urgentIds.has(rec.id) && attempted - highAttempted - lost >= remaining) continue; // backfill can grow workQueue past the budget's raw length
    attempted++;
    if (urgentIds.has(rec.id)) highAttempted++;
    if (isPromptAddition(rec)) additionsAttempted++;
    settled.add(rec.id);
    try {
      // The one path from "we decided to fix this" to "a real branch/PR
      // exists" — shipDraftForRecommendation already runs the full
      // generate -> auto-select -> submit -> approve chain (see its own
      // doc comment above). This used to be followed by an inline
      // re-implementation of that exact same chain on the same
      // recommendation — a merge leftover from when the shared helper was
      // extracted that never had its original call site removed. Effect in
      // production: every safe-tier fix generated, submitted, and approved
      // TWICE (double GitHub writes, double API/model cost), and the
      // second pass's real outcome overwrote the first's — caught by this
      // session's own test suite expecting exactly one generateDraft call
      // per shipped recommendation and observing two.
      const prepared = draftAhead.take(rec);
      draftAhead.start(workQueue, cursor, (next, waiting) => !settled.has(next.id) && !quarantinedGenerators.has(next.recommendation_type)
        && (!deadlineAt || deadlineAt - Date.now() > AHEAD_MIN_LEFT_MS) && !getLastKnownRateLimit(site).low
        && (urgentIds.has(next.id) || attempted - highAttempted - lost + waiting < remaining));
      // shipOptions' waitForDesignAgent: an unattended cron pass, not a user's click, so worth waiting out a same-site design-profile derivation
      // so today's run can ship a real PR instead of only unblocking tomorrow's (design-drift.js's DESIGN_AGENT_WAIT_MS). Its batchBranch lets
      // draftShipState tell a live commit on THIS run's branch from a ghost on a prior day's (see lib/draft-ship-state.js).
      const approved = await inWorkerContext(rec, () => shipDraftForRecommendation(siteId, {
        ...shipOptions(rec), prepared,
        deferPr: true,
        // Owner, 2026-12-23: only a review-first site (MOBILISE) waits for approval. Every other site's fix goes straight into its PR,
        // ranking pages included; a person still merges that PR.
        reviewFirst,
        holdUnknownPageType: false, keepRefused: true,
      }));

      // A review-first site's draft is waiting for its client: it used one slot of today's budget (so the daily limit still means
      // the number of fixes prepared), but it is not shipped, must not join the batch, and has no outcome to learn from yet.
      if (approved.awaitingReview) {
        draftedForReview++;
        consecutiveSystemicFailures = 0;
        continue;
      }

      // deferPr means approved.pr_number is never set here (see
      // approveAndPublishDraft's own comment on deferPr) — this item's PR
      // opens once, for the whole batch, in the finalize step after this
      // loop, not per item. Queue it rather than calling openDraftPr now
      // (which would 422: the branch hasn't actually been pushed yet).
      //
      // The circuit breaker/refusal counters below still reset on THIS
      // commit succeeding, same as before deferPr existed — a real commit
      // landing locally is genuine evidence the pipeline is healthy for
      // this item, independent of whether the batch's one shared push
      // later succeeds or fails (that's a systemic outcome affecting every
      // pending item equally, not a signal about any one of them).
      // An already-finished draft (its PR is open, or already merged) must
      // never join `pending`: finalizeBatchPr feeds pending[0] to
      // openDraftPr, which hard-requires 'branch_pushed' and throws 404 for
      // anything else — one finished sibling would fail the whole batch and
      // abandon every genuinely new draft in it. Count it and move on.
      if (approved.alreadyShipped) {
        shipped++;
        liftQuarantine(rec.recommendation_type);
        recordOutcome(siteId, rec.recommendation_type, 'shipped', { recommendationId: rec.id, draftId: approved.id }).catch(() => {});
        settleCasesForRecommendation(siteId, rec.id, { ok: true, detail: 'already shipped' });
        consecutiveSystemicFailures = 0;
        continue;
      }
      pending.push({ rec, draft: approved });
      await checkpointBatch(site, branchName); // a restart mid-pass must not lose this item
      liftQuarantine(rec.recommendation_type); // a real commit landed: the probe worked, so this generator is no longer held back
      //
      // shipped++ and recordOutcome('shipped', ...) now happen after this
      // loop, once the batch's PR is actually confirmed open (see the
      // finalize step below) — counting an item as shipped before its PR
      // exists would overstate what landed, same reasoning the old
      // per-item openDraftPr comment here used to describe.
      //
      // Both streaks reset: a success is evidence against a systemic fault AND
      // against "this site has nothing it can honestly ship", so neither
      // counter should carry across it.
      consecutiveSystemicFailures = 0;
    } catch (err) {
      // DESIGN VALIDATION PENDING (design-agent/lib/design-validation-stage.js): this page's
      // current design could not be confirmed against the live site right now — the site or
      // a browser was unavailable, or the page is parked for a design review. That is NOT a
      // refusal (no-fabrication policy), NOT a failure (systemic breaker), and not an
      // outage of the whole site: so it counts nothing, releases its slot of the budget,
      // moves on to the next item, and leaves this one open. The stage remembers the page
      // and backs off, so the next run does not repeat the work.
      if (err?.designPending === true) {
        attempted--;
        designPending++;
        // Kept on the project's day record: this skip used to leave nothing but a console line, and the console was lost on every restart.
        await recordItemOutcome(siteId, { recommendationId: rec.id, findingId: null, generatorId: rec.recommendation_type, page: rec.page, skipReason: err.exhausted ? 'needs-design-decision' : 'design-pending', reason: err.message || err.pendingReason || 'design not confirmed' }, { timezone: workerSessionTimezone() }).catch(() => {});
        console.warn(`[auto-remediation] ${clientLabel}: rec ${rec.id} (${rec.recommendation_type}) skipped for now — ${err.pendingReason || 'design not confirmed'}${err.exhausted ? ' (waiting for a design review)' : ''}; nothing counted against it.`);
        if (attempted - lost < remaining) {
          const backfill = nextBackfillCandidate();
          if (backfill) workQueue.push(backfill);
        }
        continue;
      }
      // A RATE LIMIT is neither a fault nor a refusal — it is a statement
      // about timing, and the identical attempt succeeds once the budget
      // refills. Checked before everything else below, and it stops the run
      // rather than continuing: every remaining item shares the one
      // exhausted token, so carrying on can only produce more of the same
      // failure while spending a generation call on each.
      //
      // Critically, this item is NOT counted as failed and NOT abandoned —
      // on 2026-09-01, counting rate limits as ordinary failures is what
      // turned an hour of exhausted quota into 113 permanently abandoned
      // drafts.
      // THE DAY IS FULL (store/autonomous-slots.js): another run or lane took the last slot between this run's sizing and
      // this item. Neither a fault nor a refusal: stop quietly, count nothing against the item, leave it open for tomorrow.
      if (isCeilingError(err)) {
        attempted--;
        settled.delete(rec.id); // never started: the sweep records it
        stoppedReason = 'ceiling-reached';
        slotsFull = true;
        console.log(`[auto-remediation] ${clientLabel}: the daily ceiling was filled by another run or lane (${err.used}/${err.cap}) — stopping; only prompt additions continue, the rest stay open for tomorrow. Not a fault.`);
        continue;
      }
      const shipFailure = classifyShipFailure(err, { isRefusal: false });
      if (shipFailure.kind === FAILURE_KIND.RATE_LIMIT) {
        stoppedReason = 'github-rate-limited';
        settled.delete(rec.id); // stays open untouched: the sweep records it
        console.warn(`[auto-remediation] ${clientLabel}: GitHub rate limit hit on recommendation ${rec.id} (${rec.recommendation_type}) — stopping this run. ${workQueue.length - cursor - 1} candidate(s) left untouched; this item and they stay open and will be re-attempted next run. Not a fault.`);
        break;
      }
      // The client's live site could not be reached (render check). Not a
      // failure and not counted against the item: stop THIS site, leave its
      // items open, and let the all-sites run come back to it after everyone else.
      if (err?.reason === 'unreachable') {
        stoppedReason = 'site-unreachable';
        settled.delete(rec.id); // stays open untouched: the sweep records it
        console.warn(`[auto-remediation] ${clientLabel}: live site unreachable on recommendation ${rec.id} (${rec.recommendation_type}) — stopping this site for now; it will be retried at the end of the run.`);
        break;
      }
      // THE WORKER IS GONE (laptop asleep, Claude signed out): every later item would fail the same way. On 2026-12-26 160 items were used up like this in
      // 12 runs. Nothing is counted against the item; the session starts a new pass when the worker is back. A worker that is still connected only
      // missed this one item, which is handled below as before.
      if (workerMode() && isInfrastructureFailure(err) && !(await workerOnline().catch(() => false))) {
        attempted--;
        if (urgentIds.has(rec.id)) highAttempted--;
        settled.delete(rec.id); // stays open untouched: the sweep records it
        stoppedReason = 'worker-offline';
        console.warn(`[auto-remediation] ${clientLabel}: the Claude worker went away on recommendation ${rec.id} (${rec.recommendation_type}) — stopping this run. ${workQueue.length - cursor} candidate(s) stay open and untouched for the next pass. Not a fault.`);
        break;
      }
      failed++;
      settleCasesForRecommendation(siteId, rec.id, { ok: false, detail: err?.message || 'failed' });
      // A REFUSAL is not a fault, and must not feed the systemic breaker.
      //
      // Generators deliberately throw { status: 4xx, userFacing: true } when a
      // specific item cannot be drafted honestly — "Review schema had no real
      // data on the page", "external citations require real search grounding".
      // That is the no-fabrication policy working, and it says nothing about
      // whether the system is healthy.
      //
      // Two ways to be a refusal, in priority order. The explicit `refusal`
      // flag is the one a thrower should set, because it says what it means;
      // the 4xx heuristic stays as the compatibility path for the many
      // generators that only set { status, userFacing }. The flag is checked
      // first so a refusal can carry a 5xx status where that is the honest
      // HTTP answer — the Quality Gate's exhaustion is a 502 because the
      // generator is upstream of us, but it is still a statement about one
      // item's content, not about system health.
      const isRefusal = err?.refusal === true
        || (err?.userFacing === true && err?.status >= 400 && err?.status < 500);
      if (isRefusal) {
        refused++;
        consecutiveSystemicFailures = 0;
        // WHY it refused decides what happens next (failure-policy.js classifyRefusal). A refusal that is really "waiting for the
        // client", "already resolved", "design not confirmed yet" or "a service was down" says nothing about the generator, so
        // it never counts toward quarantining it and is never recorded as the generator's refusal to learn from.
        const refusalKind = classifyRefusal(err);
        const refusalReason = refusalReasonOf(err);
        refusalReasons.push({ recommendationId: rec.id, generatorId: rec.recommendation_type, kind: refusalKind, reason: refusalReason });
        // 'refused' is logged too, but scored as neither success nor failure (generator-learning.js). detail carries the
        // reason, or an explicit 'unspecified-refusal' label so a reasonless refusal is never silently blank.
        recordOutcome(siteId, rec.recommendation_type, 'refused', { recommendationId: rec.id, detail: refusalReason }).catch(() => {});
        if (refusalKind === REFUSAL_KIND.NEEDS_INPUT) {
          // Waiting on a person. Park it with the exact thing needed, so it neither retries daily nor looks like a defect.
          await blockRecommendation(rec.id, String(err.message || '').slice(0, 400)).catch(() => {});
          needsInput++;
        }
        if (countsAgainstGenerator(refusalKind)) {
          maybeEscalateToCodeRepair({ generatorId: rec.recommendation_type, reason: err?.reason || null, errorMessage: err.message, siteId }).catch((escErr) => {
            console.error(`[auto-remediation] code self-repair escalation check failed for ${rec.recommendation_type}:`, escErr.message);
          });
          // Same generator refusing for the same reason twice: stop spending generation calls on it for the rest of THIS run,
          // free its slots for other generators, and retry next run. Other generators and other projects are unaffected.
          const rKey = refusalFamilyKey(rec.recommendation_type, err);
          const rCount = (refusalFamilyCounts.get(rKey) || 0) + 1;
          refusalFamilyCounts.set(rKey, rCount);
          if (rCount >= REFUSAL_FAMILY_LIMIT && !quarantinedGenerators.has(rec.recommendation_type)) {
            quarantinedGenerators.set(rec.recommendation_type, rKey);
            const note = `${rec.recommendation_type}: quarantined for the rest of this run after ${rCount} refusals for the same reason ("${refusalReason}") — other generators keep using the remaining budget; retried next run.`;
            quarantineNotes.push(note);
            console.warn(`[auto-remediation] ${clientLabel}: ${note}`);
          }
        }
        // err.stale / alreadyResolved: the premise is gone, so close it the way closeStaleRecommendations would.
        if (err?.stale === true || err?.alreadyResolved === true) {
          closeRecommendation(rec.id).catch(() => {});
        }
      } else {
        // detail is err.message, which every generator on this path is
        // already required to keep customer-safe (UserFacingError/
        // safeMessage) — no raw provider text reaches this log.
        recordOutcome(siteId, rec.recommendation_type, 'failed', { recommendationId: rec.id, detail: String(err.message || '').slice(0, 500) }).catch(() => {});
        maybeEscalateToCodeRepair({ generatorId: rec.recommendation_type, reason: String(err.message || '').slice(0, 500), errorMessage: err.message, siteId }).catch((escErr) => {
          console.error(`[auto-remediation] code self-repair escalation check failed for ${rec.recommendation_type}:`, escErr.message);
        });

        if (shipFailure.kind === FAILURE_KIND.SYSTEMIC) {
          consecutiveSystemicFailures++;
          console.error(`[auto-remediation] ${clientLabel}: SYSTEMIC failure on recommendation ${rec.id} (${rec.recommendation_type}) — ${shipFailure.reason} (${consecutiveSystemicFailures}/${SYSTEMIC_FAILURE_LIMIT} consecutive).`);
        } else {
          // An INDIVIDUAL item failure never touches the systemic streak —
          // a bad locations.js entry says nothing about GitHub or the
          // database, and must not count toward the breaker that exists for
          // those. Instead it feeds this generator's OWN family tally: two
          // failures sharing a normalized shape quarantine the generator for
          // the rest of this run (not the finding — that's the separate,
          // cross-run convergence cap in ship-pacing.js) and free its slot
          // for backfill, so ~15 locations.js items sorting together cost
          // this run at most 2 attempts, not the whole remaining budget.
          consecutiveSystemicFailures = 0;
          const familyKey = failureFamilyKey(rec.recommendation_type, err);
          const infra = isInfrastructureFailure(err); // a worker that was briefly offline says nothing about this generator: not counted
          const count = (familyFailureCounts.get(familyKey) || 0) + (infra ? 0 : 1);
          familyFailureCounts.set(familyKey, count);
          if (count >= FAMILY_FAILURE_LIMIT && !quarantinedGenerators.has(rec.recommendation_type) && !isInfrastructureFailure(err)) {
            quarantinedGenerators.set(rec.recommendation_type, familyKey);
            const note = `${rec.recommendation_type}: quarantined for the rest of this run after ${count} failures matching "${familyKey}" — other generators keep using the remaining budget; retried next run.`;
            quarantineNotes.push(note);
            console.warn(`[auto-remediation] ${clientLabel}: ${note}`);
          }
        }
      }
      // The next-best item takes the failed one's slot, so a full backlog still ships the full day.
      if (!urgentIds.has(rec.id)) lost++;
      const replacement = nextBackfillCandidate();
      if (replacement) workQueue.push(replacement);
      console.warn(`[auto-remediation] ${clientLabel} ${isRefusal ? 'declined to draft' : 'could not auto-fix'} recommendation ${rec.id} (${rec.recommendation_type}), leaving it open:`, err.message, ...(!isRefusal && err instanceof TypeError ? [`\n${String(err.stack || '').split('\n').slice(1, 5).join('\n')}`] : []));
    }
  }

  // Written ahead but never reached: a waiting draft would claim its finding, so it is set aside and written again at its turn.
  for (const d of await draftAhead.leftovers()) await markDraftAbandoned(siteId, d.id, 'draft-reset', null).catch(() => {});

  // THE SWEEP: items the selection chose that the loop never settled (it stopped first: time limit, rate limit, ceiling, circuit breaker, or the budget ran out
  // before their turn). Each gets a recorded reason, so no selected item is ever silently dropped.
  const whyStopped = stoppedReason ? `this run stopped early (${stoppedReason})` : 'this run ended before its turn (the daily budget was used up)';
  for (const { rec } of workQueue) {
    if (settled.has(rec.id)) continue;
    await recordItemOutcome(siteId, { recommendationId: rec.id, findingId: null, generatorId: rec.recommendation_type, page: rec.page, skipReason: 'not-reached', reason: `Selected for today but not started: ${whyStopped}. It stays open and is first in line next pass.` }, { timezone: workerSessionTimezone() }).catch(() => {});
  }

  // SHARED QUEUE DRAIN, continued: fold whatever real headroom is left after
  // the ordinary analytics/analyst loop above into THIS SAME batch. Headroom
  // is computed here, not before the loop, because backfill can consume
  // budget unpredictably up to `remaining` — only after the loop finishes is
  // "how much is actually left today" a real number.
  let queueHeadroom = slotsFull ? 0 : Math.max(0, remaining - (attempted - lost - additionsAttempted));

  // learned-repair: a queued INTENT, not yet generated. This run doubles as
  // both preparation and shipping for this lane (see learned-repair.js's own
  // module comment) — generation happens right here, through the exact same
  // shipDraftForRecommendation pipeline every ordinary item in this run
  // already used, so a borrowed repair gets the same Quality Gate,
  // design-verification and failure handling as anything else.
  for (const item of learnedRepairQueueItems) {
    if (queueHeadroom <= 0 || stoppedReason === 'worker-offline') break; // these need the worker too
    queueHeadroom--;
    attempted++;
    try {
      const approved = await shipDraftForRecommendation(siteId, {
        generatorId: item.generator_id, params: item.params, findingId: item.finding_id,
        source: SOURCE, findingOrigin: 'learned-repair', memoryRefId: item.memory_ref_id,
        waitForDesignAgent: true, deferPr: true, batchBranch: branchName,
        holdUnknownPageType: false, keepRefused: true, site,
      });
      // Page type could not be identified: the draft is left for a person. The queue item is released as not-retryable (it would
      // only find the same draft and hold it again every run), and it is NOT recorded as a failure of the borrowed repair, which
      // says nothing about whether that repair works.
      if (approved.awaitingReview) {
        draftedForReview++;
        await releaseQueueItem(item.id, { retryable: false, error: 'Left for review: the page type could not be identified.' }).catch(() => {});
        continue;
      }
      if (approved.alreadyShipped) {
        // A prior run's commit for this same finding already reached
        // 'branch_pushed'/beyond — nothing new to ship, but the queue row
        // must still leave 'queued' or it would sit there forever.
        await markQueueItemShipped(item.id).catch(() => {});
        continue;
      }
      pending.push({
        rec: { id: null, recommendation_type: item.generator_id, finding_ids: [item.finding_id] },
        draft: approved,
        learnedRepairQueueId: item.id,
        memoryRefId: item.memory_ref_id,
      });
    } catch (err) {
      if (isCeilingError(err)) {
        attempted--;
        stoppedReason = stoppedReason || 'ceiling-reached';
        await releaseQueueItem(item.id, { retryable: true, error: null }).catch(() => {});
        break;
      }
      failed++;
      console.warn(`[auto-remediation] ${clientLabel}: learned-repair queue item ${item.id} (${item.generator_id}) could not be prepared, leaving it for the Action Center:`, err.message);
      // ITEM-STATE refusals say nothing about whether the borrowed repair
      // itself is portable — see learned-repair.js's identical prior
      // reasoning, preserved here since this is now where that ship attempt
      // actually happens.
      const isItemStateRefusal = err.reason === 'awaiting-human-review' || err.reason === 'draft-reset' || isInfrastructureFailure(err); // nor does a worker that was away
      await releaseQueueItem(item.id, { retryable: isItemStateRefusal, error: String(err.message || '').slice(0, 500) }).catch(() => {});
      if (!isItemStateRefusal) {
        await recordFixOutcome({
          memoryRefId: item.memory_ref_id, outcome: 'failure', agentId: 'learned-repair',
          generatorId: item.generator_id, siteId,
          notes: `cross-client repair failed: ${sanitizeForCustomer(err.message, '(internal error — see server logs)')}`,
        }).catch(() => {});
      }
    }
  }

  // FILE-EDITS lanes (content-repair, template-capability-repair): edits
  // already computed and validated by their own producer — nothing left to
  // generate, only to push onto the same batch commit chain. Not gated by
  // queueHeadroom in the same per-slot sense as generator-produced work (both
  // are small, fixed-volume correctness/unblocking repairs — see their own
  // high fixed `score` at enqueue time) but still count toward
  // `attempted`/the shared ceiling like every other autonomous item, so a
  // pathological day can't use them to bypass the 100-item hard stop.
  // Whether the batch branch already has a real ref on GitHub. pushDraftBranch
  // creates it for real (not deferred — only the FINAL ref move at
  // endBatchPush is deferred) the first time `exists` is false; every push
  // after that first one, in this run, MUST pass exists:true or it tries to
  // re-create an already-existing branch. `pending.length > 0` here already
  // reflects every earlier real push this run (the ordinary analytics/
  // analyst loop and the learned-repair drain above), so it is the correct
  // starting value.
  let branchExistsOnGithub = pending.length > 0;
  for (const item of fileEditsQueueItems) {
    if (queueHeadroom <= 0) break;
    queueHeadroom--;
    attempted++;
    let tookSlot = false;
    try {
      // file-edits never create a drafts row, so this lane takes its slot here, before the push (and gives it back below
      // if the push fails and the item returns to the queue).
      await takeSlot(siteId);
      tookSlot = true;
      const files = (item.params?.edits || []).map(({ path, content, base }) => ({ path, content, base }));
      const pushed = await pushFileEditsOntoBatch(
        site,
        { id: `${item.source}-${item.id}`, action_type: item.source },
        files,
        { branchName, exists: branchExistsOnGithub },
      );
      if (!pushed.ok) throw new Error(pushed.error || `${item.source} push failed`);
      branchExistsOnGithub = true;
      shippedFileEditsQueueIds.push(item.id);
    } catch (err) {
      if (isCeilingError(err)) {
        attempted--;
        stoppedReason = stoppedReason || 'ceiling-reached';
        break;
      }
      if (tookSlot) await giveBackSlot(siteId);
      failed++;
      console.warn(`[auto-remediation] ${clientLabel}: ${item.source} queue item ${item.id} could not be pushed onto the batch, leaving it for the next run:`, err.message);
      await releaseQueueItem(item.id, { retryable: true, error: String(err.message || '').slice(0, 500) }).catch(() => {});
    }
  }

  // One real push + one PR open for the whole run (see beginBatchPush
  // above), instead of one of each per item. Every `pending` item's commit
  // already landed locally; this either confirms all of them together as
  // genuinely shipped, or — on failure — reverts every one of them so
  // nothing is silently counted as shipped work that never reached GitHub.
  // Called unconditionally whenever batching was begun (see `batching`
  // above), not just when `pending.length > 0` — finalizeBatchPr's own
  // endBatchPush call is what clears beginBatchPush's state, and skipping
  // it on a fully-failed/fully-refused run would leave that state stuck.
  if (batching) {
    const finalization = await finalizeBatchPr(site, branchName, pending.map((p) => p.draft.id), { holdPr: deliveryHeld() });
    if (!finalization.ok) {
      // A TRANSIENT batch failure must not be terminal. This one call fails
      // the whole batch at once by design — one shared push, one shared PR —
      // so whatever it decides is applied to every pending item together.
      // Abandoning unconditionally is what made 2026-09-01's one-hour PAT
      // exhaustion cost 54 drafts in a single call: each had a real,
      // Quality-Gate-passed commit already built, and every one was thrown
      // away for a failure that would have succeeded on the next pass.
      //
      // recordMergeFailure is the existing retryable-in-place idiom for
      // exactly this shape (store/drafts.js) — it records the error WITHOUT
      // changing status, and an unresolved apply_error already excludes a
      // draft from getDraftedFindingIds, so the underlying finding reopens
      // for Recommendations and the next run re-attempts it. Nothing is
      // counted as shipped that wasn't: these drafts' commits never reached
      // GitHub (the batch overlay holds them locally until the push that
      // just failed), and they stay visibly unshipped either way.
      // What counts as transient is decided by the SAME classifier the
      // reconciler and the attempt record already use (lib/attempt-
      // classification.js), not by the single `rateLimited` boolean this used
      // to read. `rateLimited` is still honoured first because it is direct
      // evidence from the response headers rather than an inference from
      // prose, but it was far too narrow on its own:
      //
      //   - "Batch push/PR failed: This pull request could not be opened right
      //     now" — 80 abandoned drafts on this instance. finalizeBatchPr
      //     sanitizes the underlying error, so a rate limit that surfaced at
      //     the PR-open step arrived with `rateLimited` unset and the text
      //     stripped of any evidence it was transient.
      //   - "...batch branch has diverged from main" — a further 45. Self-
      //     healing by construction: tomorrow's branch forks fresh.
      //
      // Every one of those had a real, Quality-Gate-passed commit built and
      // threw it away for a failure that says nothing about the item. The
      // classifier already encodes exactly this ("fails every pending item at
      // once regardless of content") — it simply was not being asked.
      //
      // Classified on the UNDERLYING error, never on the "Batch push/PR
      // failed:" prefix. Classifying the prefixed string instead looks
      // tempting (that rule exists, and returns RETRY) but it swallows the
      // cause whole: every batch failure would come back retryable, including
      // `No GitHub PAT set in env var "GITHUB_PAT"` — 40 real drafts here,
      // a config gap that cannot resolve itself and would be re-attempted
      // every run forever. So a cause that classifies as definitively
      // non-retryable (needs_human / already_resolved / a human's own
      // decision) is honoured as such and still ends in abandonment.
      //
      // An UNRECOGNISED batch failure is treated as transient, which is the
      // 2026-09-01 lesson: this call fails every pending item at once by
      // construction, so an unattributable failure says nothing about any
      // individual item's content, and abandoning discards a real
      // Quality-Gate-passed commit that would ship on the next pass.
      const underlying = classifyAbandonReason(finalization.error);
      const permanent = underlying.retryPolicy === RETRY_POLICY.NEEDS_HUMAN
        || underlying.retryPolicy === RETRY_POLICY.ALREADY_RESOLVED
        || underlying.retryPolicy === RETRY_POLICY.NEVER;
      const transient = finalization.rateLimited === true || !permanent;
      if (pending.length > 0) {
        const disposition = transient
          ? `${pending.length} item(s) left re-attemptable for the next run`
          : `${pending.length} item(s) reverted to failed`;
        console.error(`[auto-remediation] ${clientLabel}: batch push/PR failed for ${branchName}: ${finalization.error} — ${disposition}.`);
      }
      // Only claim a rate limit when the response headers actually said so.
      // Now that other transient classes reach this branch too, reusing the
      // rate-limit label for all of them would put a cause in the run summary
      // (and in every operator-facing log line that reads it) that the
      // evidence does not support.
      if (transient) stoppedReason = finalization.rateLimited === true ? 'github-rate-limited' : 'batch-push-failed-transient';
      await Promise.all(pending.map(async ({ rec, draft, learnedRepairQueueId, memoryRefId }) => {
        // A transient failure is not scored against the generator either:
        // generator-learning.js reads these outcomes to decide what to trust,
        // and a rate limit says nothing about whether this generator's output
        // was any good.
        if (!transient) {
          failed++;
          recordOutcome(siteId, rec.recommendation_type, 'failed', { recommendationId: rec.id, detail: finalization.error }).catch(() => {});
        }
        const record = transient
          ? recordMergeFailure(siteId, draft.id, finalization.error)
          : markDraftAbandoned(siteId, draft.id, `Batch push/PR failed: ${finalization.error}`, null);
        await record.catch((recordErr) => {
          console.error(`[auto-remediation] could not ${transient ? 'mark retryable' : 'abandon'} draft ${draft.id} after batch push/PR failure:`, recordErr.message);
        });
        if (learnedRepairQueueId) {
          await releaseQueueItem(learnedRepairQueueId, { retryable: transient, error: finalization.error }).catch(() => {});
          if (!transient) {
            recordFixOutcome({
              memoryRefId, outcome: 'failure', agentId: 'learned-repair', generatorId: rec.recommendation_type, siteId,
              notes: `batch push/PR failed: ${sanitizeForCustomer(finalization.error, '(internal error — see server logs)')}`,
            }).catch(() => {});
          }
        }
      }));
      if (shippedFileEditsQueueIds.length) {
        await Promise.all(shippedFileEditsQueueIds.map((id) => releaseQueueItem(id, { retryable: transient, error: finalization.error }).catch(() => {})));
      }
    } else if (pending.length > 0 || shippedFileEditsQueueIds.length > 0) {
      prUrl = finalization.prUrl;
      for (const { rec, draft, learnedRepairQueueId, memoryRefId } of pending) {
        shipped++;
        // Phase 5: best-effort, never awaited into the failure path — a
        // logging problem must not turn a real shipped fix into a reported
        // failure. recordOutcome already swallows its own errors internally.
        recordOutcome(siteId, rec.recommendation_type, 'shipped', { recommendationId: rec.id, draftId: draft.id }).catch(() => {});
        settleCasesForRecommendation(siteId, rec.id, { ok: true, detail: `draft ${draft.id} in the day's batch` });
        if (titleAllowance.granted.has(rec.id)) {
          const full = draft.content ? draft : await getDraft(siteId, draft.id).catch(() => draft);
          await recordTrial(siteId, rec, full);
        }
        if (learnedRepairQueueId) {
          markQueueItemShipped(learnedRepairQueueId).catch(() => {});
          recordFixOutcome({ memoryRefId, outcome: 'success', agentId: 'learned-repair', generatorId: rec.recommendation_type, siteId }).catch(() => {});
        }
      }
      for (const id of shippedFileEditsQueueIds) {
        shipped++;
        markQueueItemShipped(id).catch(() => {});
      }
      console.log(`[auto-remediation] ${clientLabel}: batch pushed and ${finalization.held ? 'its PR is held until the 16:00 delivery' : `PR opened: ${finalization.prUrl}`} (${finalization.pushed} commit(s), ${pending.length} recommendation(s), ${shippedFileEditsQueueIds.length} file-edits item(s)).`);
    }
  }

  if (quarantineNotes.length) {
    console.log(`[auto-remediation] ${clientLabel}: ${quarantineNotes.length} generator(s) quarantined this run: ${[...quarantinedGenerators.keys()].join(', ')}.`);
  }
  console.log(
    `[auto-remediation] ${clientLabel}: run complete — attempted ${attempted}, shipped ${shipped}, failed ${failed}, `
    + `refused ${refused}, quarantined ${quarantined}, resolved ${resolved}, conflicted ${conflicted}${designPending ? `, design-pending ${designPending}` : ''}${(reviewFirst || draftedForReview > 0) ? `, drafted and left for review ${draftedForReview}` : ''}${stoppedReason ? `, stopped: ${stoppedReason}` : ''}.`
  );

  return finish({
    attempted, shipped, failed, refused, quarantined, resolved, conflicted,
    skipped: candidates.length - attempted,
    spentToday, dailyLimit, stoppedReason, prUrl,
    // Full selection reasoning — eligible/selected/skipped counts, per-tier
    // and per-generator distribution, the top-ranked items with their score
    // factors, and why each deferred item lost. Persisted on the run row
    // (auto_remediation_runs.selection, migration 137) so "why was X
    // selected instead of Y" is answerable after the fact, not only from a
    // console log that scrolled away.
    selection: {
      ...selection,
      // Visible per run: is this project in First-30-Day Surge Mode, what the day could take, what shipped, what is left.
      surge: {
        ...surge, dailyCapacity: dailyLimit, ceiling, spentBefore: spentToday, shippedThisRun: shipped,
        remainingEligible: Math.max(0, candidates.length - attempted),
      },
      quarantinedGenerators: Object.fromEntries(quarantinedGenerators),
      quarantineNotes,
      refusalReasons: refusalReasons.slice(0, 50),
      needsInput,
      // Review-first site: how many drafts were prepared and left for the client (none of them are in `shipped`).
      ...((reviewFirst || draftedForReview > 0) ? { draftedForReview } : {}),
    },
  });
}

// The one path from "we decided to fix this" to "a real branch exists",
// extracted verbatim from the loop above rather than reimplemented.
//
// It is shared with agents/lib/learned-repair.js's cross-client interception
// deliberately: that path acts on evidence borrowed from another client, so
// it is the LAST thing that should get its own subtly-different copy of the
// draft -> submit -> approve -> push chain. One path means one set of gates
// (Quality Gate and its bounded regeneration inside generateDraft, then the
// rendering gate, second Quality Gate, implementer preview and exact-match
// refusal inside approveAndPublishDraft), and no way for a future change to
// harden one caller and miss the other.
//
// `memoryRefId` binds the specific agent_fix_memory row being reused onto the
// draft, so fix-verification.js's later live re-check feeds success or
// failure back to THAT row rather than to "some fix for this generator".
// Null for the ordinary same-site path, which lets generateDraft do its own
// lookup exactly as before.
//
// Throws on any failure — callers decide what a failure means (auto-
// remediation leaves the recommendation open; the learned-repair path also
// records a failed reuse against the memory it borrowed).
/** True for an internal-links draft the generator itself marked as having nothing to add: the page already links to every candidate, or no candidate is related. */
export function isAlreadyLinkedEmptyDraft(generatorId, draft) {
  if (generatorId !== 'internal-links') return false;
  const c = draft?.content;
  return Array.isArray(c?.suggestions) && c.suggestions.length === 0 && /already links to every candidate|related closely enough/i.test(String(c.note || ''));
}

export async function shipDraftForRecommendation(siteId, options) {
  // The worker REPAIRS refused content instead of sending it back, where tomorrow's regeneration met the same refusal: whichever step refused it
  // (writing, approval or publishing), it is rewritten in this same pass with that check's own complaint, and every rewrite clears every check again.
  let opts = options;
  for (let rewrites = 0; ; rewrites++) {
    const made = {};
    try {
      return await draftAndShip(siteId, opts, made);
    } catch (err) {
      // No draft: the refusal came before anything was written, or after the generator's own three corrected attempts and repair (quality-gate-exhausted). There is
      // no text to correct, and repeating it cost 16 worker calls an item.
      if (rewrites >= REWRITE_ROUNDS || !made.draft || !isRewritableRefusal(opts.generatorId, err)) {
        // A refusal because the block brought design the page does not have means the site's captured design has no component of its own for it (a standard one was built).
        // Asking for a fresh capture is what lets the NEXT attempt use the site's own component, instead of the same refusal every day. Best effort, never changes the outcome;
        // the request itself is queued once and rate-limited (design-block-repair.js).
        if (made.draft && (err.reason === 'page-design-integrity-failed' || err.reason === 'design-integrity-failed')) await requestRecaptureAfterIntegrityRefusal(siteId, made.draft);
        // Rewritten as often as allowed and still refused: the last version waits for a person with the reason, never thrown away. Nothing is published, and the
        // refusal is still thrown, so the run's own counting (a kind refused twice the same way is not tried on every page) is unchanged.
        if (opts.keepRefused && made.draft && (isRewritableRefusal(opts.generatorId, err) || isLookRefusal(opts.generatorId, err))) {
          const kept = await keepDraftForReview(siteId, made.draft.id, sanitizeForCustomer(err.message, err.reason || 'refused')).catch(() => null);
          if (kept) {
            console.log(`[auto-remediation] site ${siteId} ${opts.generatorId}: draft #${kept.id} still refused after ${rewrites} rewrite(s) (${err.reason || 'refused'}) — kept as a draft for review`);
            err.keptDraftId = kept.id;
          }
        }
        throw err;
      }
      // The refused draft has to go first: generateDraft would hand the same one straight back.
      if (made.draft) await markDraftAbandoned(siteId, made.draft.id, `Refused, rewritten with its correction: ${sanitizeForCustomer(err.message, err.reason || 'refused')}`.slice(0, 500), null).catch(() => {});
      console.log(`[auto-remediation] site ${siteId} ${opts.generatorId}: ${err.reason || 'refused'} — rewriting with the correction (${rewrites + 1}/${REWRITE_ROUNDS})`);
      opts = { ...opts, prepared: null, params: { ...(opts.params || {}), designRepairOf: made.draft?.id, designRepairs: rewrites + 1, designCorrections: repairCorrection(err.message) } };
    }
  }
}

async function writeDraft(siteId, { generatorId, params, findingId, source, findingOrigin = null, memoryRefId = null, waitForDesignAgent = false, batchBranch = null, site = null }) {
  // A page another open pull request already changes is refused at push time (open-pr-collision-gate.js), so it is asked BEFORE the text is written, not after.
  const pageFile = site && params?.page ? resolveFile(site, params.page) : null;
  if (pageFile) {
    const free = await validateNoOpenPrCollision(site, { action_type: generatorId }, [{ path: pageFile }], { base: baseBranch(site), ownBranch: batchBranch });
    if (!free.ok) throw Object.assign(new Error(free.error), { refusal: true, temporary: true, userFacing: true, status: 409, reason: free.reason });
  }

  return generateDraft(siteId, { generatorId, params, source, findingOrigin, findingId, memoryRefId, waitForDesignAgent });
}

async function draftAndShip(siteId, { generatorId, prepared = null, params, findingId, source, findingOrigin = null, memoryRefId = null, waitForDesignAgent = false, deferPr = false, batchBranch = null, reviewFirst = false, holdUnknownPageType = false, site = null }, made) {
  // Written ahead of its turn (draft-ahead.js), or written now.
  const draft = (await prepared) || await writeDraft(siteId, { generatorId, params, findingId, source, findingOrigin, memoryRefId, waitForDesignAgent, batchBranch, site });
  made.draft = draft;

  // An internal-links draft with nothing to add because the page already links to every candidate is an ANSWER, not a draft to ship. It used to go on to
  // apply, be abandoned ("already links to every suggested target"), and the same page was redrafted on the next pass (17 abandoned drafts in 30 hours, one
  // page three times). It is dropped here and the caller closes the recommendation as already resolved (refusal + alreadyResolved).
  if (isAlreadyLinkedEmptyDraft(generatorId, draft)) {
    await markDraftAbandoned(siteId, draft.id, draft.content.note, null).catch(() => {});
    throw Object.assign(new Error(draft.content.note), { refusal: true, alreadyResolved: true, userFacing: true, status: 422, reason: 'already-linked' });
  }

  const autoSelected = autoSelectMetaTitle(generatorId, draft.content);
  if (autoSelected) {
    const updated = await updateDraft(siteId, draft.id, { content: autoSelected });
    if (updated) draft.content = updated.content;
  }

  // REVIEW-FIRST (sites.ship_mode, migration 259): the draft is made and left exactly as it is, in 'draft', which is a state the
  // dashboard already lists as "waiting for your approval". Nothing is submitted, approved, committed or pushed; the client does
  // that in the dashboard (lib/ship-flow.js). `awaitingReview` tells the caller this is drafted, not shipped.
  if (reviewFirst) return { ...draft, awaitingReview: true };

  // CONTROLLED FALLBACK for a draft whose page type the shared classifier could not settle (no confident evidence, or evidence that
  // disagrees) on a site with a restriction that depends on the page type. The strict rules already apply to it, so nothing unsafe can
  // ship; but strict rules on a blog post it could not recognise would keep failing, so it is left for a person exactly like a
  // review-first draft ('draft' status, listed as waiting for approval) instead of being retried blindly or shipped on a guess.
  if (holdUnknownPageType && needsTypeReview(draft.input?.pageClassification, site)) {
    const c = draft.input?.pageClassification;
    console.log(`[auto-remediation] draft #${draft.id} (${generatorId}) held for review: page type ${c?.status || 'unknown'} — ${(c?.evidence || []).map((e) => `${e.source}:${e.pageType ?? '?'}/${e.strength ?? '-'}`).join(', ') || 'no evidence'}`);
    return { ...draft, awaitingReview: true, heldFor: 'page-type' };
  }

  const submitted = await submitDraftForApproval(siteId, draft.id);
  if (!submitted) {
    // generateDraft is idempotent per finding (see its own comment): it
    // returns the EXISTING draft rather than billing a second LLM call. That
    // draft can legitimately be past 'draft'/'edited', and
    // submitDraftForApproval only moves those two — so it returns null and
    // this used to throw a generic failure.
    //
    // That failure was structural, not incidental. recordApplyFailure
    // deliberately leaves a draft at 'approved' with an apply_error so the
    // "Push Branch" button stays retryable, and getDraftedFindingIds
    // deliberately treats an unresolved apply_error as "not handled" so the
    // finding reopens. Together those two correct behaviors mean the
    // unattended loop re-picks the finding every run, gets the same stuck
    // draft back, fails to submit it, and reports a FAILURE that feeds this
    // generator's family-quarantine tally (failure-policy.js) — a repeat of
    // the same stuck-draft shape quarantines expand-content for the rest of
    // the run. Live on site 1: 8 expand-content drafts stuck at 'approved' since
    // 2026-08-28, 19 recorded failures, and a retry path that could never
    // converge because nothing ever re-ran apply().
    //
    // So resume from where the draft actually IS instead of insisting it
    // start over. This is the same recovery the UI already offers by hand,
    // reusing that exact function rather than a second implementation.
    const current = await getDraft(siteId, draft.id);
    // A 'branch_pushed' draft's commit is live either on the given batch
    // branch, OR — when this call isn't batched at all (deferPr false, e.g.
    // learned-repair.js's single-item ship, never wrapped in a beginBatchPush)
    // — on the draft's OWN branch, since a non-batched apply() moves the real
    // ref directly with no overlay involved. Without this, every non-batched
    // caller passed no batchBranch, currentBatchBranch was always null, and a
    // draft that had genuinely pushed (only the PR-open step remaining) was
    // misclassified STRANDED and abandoned — discarding real, already-shipped
    // work and forcing a full, costly regeneration.
    const liveBranch = deferPr ? batchBranch : current?.branch_name;
    const state = draftShipState(current, { currentBatchBranch: liveBranch });
    if (state === SHIP_STATE.RESUME_APPLY) {
      // Re-run apply() — the step that actually failed. The content is
      // already generated, Quality-Gated and approved; regenerating it would
      // spend another model call to arrive at the same draft.
      return await pushDraftBranch(siteId, draft.id);
    }
    if (state === SHIP_STATE.AWAITING_PR) {
      if (!deferPr) {
        // Non-batched (learned-repair.js's single-item ship): no batch
        // finalize step is ever coming for this call, so open the PR
        // directly rather than returning a branch_pushed draft with no PR
        // and no caller left to open one — the same permanently-PR-less
        // outcome fixed in routes/action-center.js's shipRecommendation,
        // for this codepath's own non-batched caller.
        return await openDraftPr(siteId, draft.id);
      }
      // Batched: a real commit on THIS run's branch, still needing the
      // shared PR the caller opens once for the whole batch. Safe to queue.
      return current;
    }
    if (state === SHIP_STATE.SHIPPED) {
      // Already merged or already has its PR. It must NOT join the batch's
      // pending list: finalizeBatchPr feeds pending[0] to openDraftPr, which
      // hard-requires 'branch_pushed' and throws 404 otherwise — one finished
      // sibling would fail the whole batch and abandon every genuinely new
      // draft in it. Flagged so the caller counts it and moves on.
      return { ...current, alreadyShipped: true };
    }
    if (state === SHIP_STATE.HUMAN_OWNED) {
      // Someone is reviewing this right now. Leave it exactly as it is — no
      // ship, and emphatically no abandon.
      const err = new Error(`Draft #${draft.id} is awaiting human review ("${current.status}") — left untouched.`);
      err.refusal = true;
      err.reason = 'awaiting-human-review';
      throw err;
    }
    // A 'branch_pushed' draft carrying an apply_error was left there by recordMergeFailure: a batch-level push/PR failure (usually a
    // GitHub rate limit), not a defect in this draft. Its content is intact, so re-apply it instead of abandoning it for a full
    // regeneration that would hit the same wall (see store/drafts.js requeueUnpushedBatchDraft).
    if (current?.status === 'branch_pushed' && current.apply_error && !current.pr_number) {
      const requeued = await requeueUnpushedBatchDraft(siteId, draft.id).catch(() => null);
      if (requeued) return await pushDraftBranch(siteId, draft.id);
    }
    // STRANDED: a genuinely stuck row, and the repo's own recorded lesson for
    // this code applies — never leave a partially-failed draft sitting in a
    // non-terminal status. Abandon it so the next run generates a clean one,
    // and report a REFUSAL rather than a failure: this is one item's state
    // problem, not evidence the pipeline is broken, and must not trip the
    // circuit breaker.
    await markDraftAbandoned(siteId, draft.id, `Stuck at "${current?.status || 'unknown'}" and not resumable — abandoned so a fresh draft can be generated.`, null)
      .catch((err) => console.error(`[auto-remediation] could not abandon unresumable draft ${draft.id}:`, err.message));
    const err = new Error(`Draft was stuck at "${current?.status || 'unknown'}" and has been reset for a fresh attempt.`);
    err.refusal = true;
    err.reason = 'draft-reset';
    throw err;
  }

  let approved = await approveAndPublishDraftUnattended(siteId, draft.id, { userId: null, deferPr });

  // A credential failure gets exactly ONE immediate in-run retry before it is
  // allowed to become a real outcome.
  //
  // Why, given credentials don't normally fluctuate: on 2026-09-07 a single
  // ship attempt failed with "GitHub App is not configured" while two sibling
  // items in the SAME process, seconds apart, authenticated fine — and the
  // credential resolved cleanly on every subsequent check. No code path
  // explains that (index.js loads dotenv before any other import, nothing
  // outside tests ever mutates these vars, and appConfigured() is a pure
  // synchronous env read), so there is no root cause to fix here. What CAN be
  // fixed is the consequence: without this, one unexplained blip abandons a
  // draft and parks the recommendation at NEEDS_HUMAN — deliberately not
  // auto-retryable, since a genuinely absent credential must not be retried
  // forever — meaning a human has to notice and requeue it by hand.
  //
  // One retry costs one API call and settles it either way: it succeeds (the
  // blip was real and transient, and the item ships normally), or it fails
  // identically (the credential is genuinely missing, and the existing
  // NEEDS_HUMAN classification is correct and now better evidenced).
  if (!approved.branch_name && CREDENTIAL_FAILURE_PATTERN.test(approved.apply_error || '')) {
    // No `site` row fetched in this function (unlike autoRemediateSafeRecommendations's
    // own clientLabel, which needs site.client_number) — `siteId` alone is
    // enough for a log line here.
    console.warn(`[auto-remediation] site ${siteId} draft ${draft.id}: credential resolution failed ("${approved.apply_error}") — retrying once before treating it as a real outcome.`);
    await new Promise((r) => setTimeout(r, CREDENTIAL_RETRY_DELAY_MS));
    approved = await approveAndPublishDraftUnattended(siteId, draft.id, { userId: null, deferPr });
    if (approved.branch_name) {
      console.warn(`[auto-remediation] site ${siteId} draft ${draft.id}: credential retry SUCCEEDED — the first failure was transient, not a real configuration gap.`);
    }
  }

  if (!approved.branch_name) {
    const message = approved.apply_error || 'Approved but no branch was pushed';
    const err = new Error(message);
    // implementer.apply()'s {ok:false, reason, error} (types.js) never
    // survives past this point — approveAndPublishDraftUnattended's !ok
    // path (action-center.js) only persists the message to drafts.apply_error,
    // then re-fetches the draft from the DB before returning, so `reason` is
    // gone by the time it gets here. Recognized by message shape instead
    // (same compatibility-path reasoning as the 4xx heuristic below) rather
    // than plumbing a new column through for it.
    //
    // Both patterns below are known-recurring, non-systemic, per-ITEM
    // conditions — not evidence of the "revoked token / moved branch" class
    // of systemic fault the SYSTEMIC breaker (failure-policy.js) exists to
    // catch — so marked as refusals here rather than left to become ordinary
    // failures. Confirmed live on site 1: 2 schema-repair items and 3
    // analytics-install/qa-content items failed identically on every run
    // since Aug 25-26, each time contributing to (and some days tripping)
    // the old all-purpose circuit breaker and halting the rest of that day's
    // budgeted work.
    const structured = structuredApplyFailure(approved);
    if (structured) {
      // The implementer told us exactly what happened: use that, not a guess
      // from its English. Per-item design verdicts are refusals, never
      // systemic faults.
      err.reason = structured.reason;
      if (structured.refusal) err.refusal = true;
    } else if (/anchor\(s\) no longer found verbatim|anchor\(s\) appear more than once/.test(message)) {
      // exact-match-patch.js's describePatchFailure: the page's live source
      // no longer contains the exact text detection captured. That is the
      // same "found live evidence the recommendation's premise is no longer
      // true" signal the err.stale handling below already closes for —
      // reached via implementer.apply() instead of the generator, but the
      // conclusion is identical: re-detection, not eternal retry, is what
      // resolves this.
      err.refusal = true;
      err.stale = true;
      err.reason = 'source-anchor-not-found';
    } else if (message.startsWith(NO_FILE_MAPPING_FRAGMENT) || message.startsWith(NO_MARKERS_CONFIGURED_FRAGMENT)) {
      // url-file-map.js's 'no-file-mapping'/'no-insertion-marker': a page or
      // marker this site's operator hasn't onboarded yet (see
      // action-center-onboarding skill). Real and worth surfacing — left
      // open, NOT closed as stale — but it is a known per-item config gap,
      // not a systemic fault, so it must not trip the breaker either.
      err.refusal = true;
      err.reason = 'no-file-mapping';
    } else if (message.includes(UNVERIFIED_PLACEHOLDER_FRAGMENT)) {
      // marker-merge.js / data-array-content.js: the generator could not
      // confirm a real value for a field (analytics-install's trackingId is
      // the recurring case — trust-compliance.js deliberately files that
      // finding even with no stored ID, so a human can generate the draft
      // and edit the placeholder by hand). This recurs identically on every
      // unattended attempt until a human does that, exactly the same
      // per-item, non-systemic shape as the two patterns above — it must
      // not trip the breaker either.
      err.refusal = true;
      err.reason = 'unverified-placeholder-field';
    } else if (/edit would extend this page's design instead of preserving it/.test(message)) {
      // live-design-validation.js's checkEditDesignIntegrity (via backend.js):
      // THIS edit introduced a class/style the page never had. A per-item
      // refusal, not a systemic fault — it must not trip the breaker.
      err.refusal = true;
      err.reason = 'page-design-integrity-failed';
    } else if (/would not look like the rest of the page/.test(message)) {
      // style-fidelity-gate.js (via backend.js): rendered into the real page, THIS block carries none of the page's typography. A per-item refusal,
      // never a systemic fault, so it must not trip the breaker or quarantine the generator.
      err.refusal = true;
      err.reason = 'style-fidelity-failed';
    } else if (/uses classes this site only ever uses for its/.test(message)) {
      // design-drift.js's checkDesignIntegrityGate: THIS recommendation's
      // styled markup failed automated role verification (a confirmed
      // role-mismatch — the zunkireelabs.com incident class). Exactly the
      // per-item, non-systemic case the two patterns above already close
      // for, and critically must be handled the same way here: since the
      // check runs against the site's one shared profile, a real defect in
      // that profile would otherwise fail several consecutive
      // recommendations identically and, left as an ordinary failure, would
      // both quarantine this generator needlessly and risk tripping the
      // systemic breaker — recreating the exact whole-site blocking behavior
      // removing the human sign-off gate was meant to end.
      err.refusal = true;
      err.reason = 'design-integrity-failed';
    }
    throw err;
  }
  return approved;
}


/** High priority is done the same day it is found. */
export const isHighPriority = (r) => r?.priority === 'high';
// The day's order (owner, 2026-12-08). Everything below URGENCY_OTHER is done today, outside the budget.
export const URGENCY_OTHER = 3;
export function urgencyRank(r, analystIds = new Set()) {
  // A growth link (link-growth.js) fills the room real problems leave, so it is not ahead of them; one for a declining page is high priority and is done today below.
  if (r?.recommendation_type === 'internal-links' && !r.detecting_agents?.includes('link-growth')) return 0;
  if (r?.recommendation_type === 'faq') return 1;
  // A blog still here passed today's pacing (prompt day: up to PROMPT_DAY_MAX AI-visibility prompt blogs; blog day: the blog batch), so it is due today; it used to
  // lose its slot to fixes on growth score, which is how a prompt day could ship no prompt blog at all.
  if (isHighPriority(r) || analystIds.has(r?.id) || r?.recommendation_type === 'blog-outline') return 2;
  return URGENCY_OTHER;
}

const REWRITE_ROUNDS = 3;
const PROCESS_STARTED_AT = Date.now() - process.uptime() * 1000;
/** Pure. Items refused since `since` for a reason of their own. An outage or a missing setting is not one (a check that crashes on a page crashes again), and a deploy (new process) gives everything a fresh try. */
export function refusedAlreadyToday(outcomes, since = PROCESS_STARTED_AT) {
  return new Set(outcomes.filter((o) => o.outcome === 'refused' && new Date(o.created_at).getTime() > since
    && (!o.detail || o.detail === 'check-crashed' || classifyAbandonReason(o.detail).retryPolicy === RETRY_POLICY.ITEM_DEFECT)).map((o) => Number(o.recommendation_id)));
}
// Generators whose prompt carries params.designCorrections (generators/lib/design-corrections.js). The others (schema) write no wording, so a
// rewrite would change nothing: for them the design re-capture is the fix.
// shortcut: hand-kept list; add a generator here when it starts reading designCorrections.
const CORRECTION_READING_GENERATORS = new Set(['faq', 'cta', 'table', 'direct-answer', 'expand-content', 'refresh-content', 'qa-content', 'missing-page-create', 'landing-page', 'blog-outline', 'translation', 'meta-title', 'internal-links', 'alt-text']);

// These two write questions and answers only; the look comes from our template, so a refusal of the look repeats however often the words are rewritten (3 wasted rounds a page, 2026-12-25).
const TEXT_ONLY_GENERATORS = new Set(['faq', 'qa-content']);
const LOOK_REFUSALS = new Set(['style-fidelity-failed', 'page-design-integrity-failed']);
const isLookRefusal = (generatorId, err) => TEXT_ONLY_GENERATORS.has(generatorId) && LOOK_REFUSALS.has(err?.reason);

/** True when rewriting the content could change the answer: a refusal of what was WRITTEN, not a missing input, a stale page or a service outage. */
export function isRewritableRefusal(generatorId, err) {
  const refused = err?.refusal === true || (err?.userFacing === true && err?.status >= 400 && err?.status < 500);
  // err.diagnosis: the approval path's own layout repair already rewrote this one and gave up.
  if (isLookRefusal(generatorId, err)) return false;
  return refused && !err.diagnosis && CORRECTION_READING_GENERATORS.has(generatorId) && classifyRefusal(err) === REFUSAL_KIND.GENERATOR_DEFECT;
}

/** The correction a refused draft is rewritten with: the check's own words, then the rule they break. */
export function repairCorrection(refusal) {
  return `CORRECTION REQUIRED — the previous version was refused by the site's checks: ${String(refusal || '').slice(0, 600)}\n`
    + 'Fix exactly that. Use only the classes, elements and structure this page already uses: no new classes, no inline style attributes, no new wrapper elements. State nothing the page or the supplied facts do not support. Keep the same intent.';
}

/** Best effort and never throws: asks the Design Agent to re-capture the site after a design-integrity refusal. Queued once, rate-limited downstream. */
export async function requestRecaptureAfterIntegrityRefusal(siteId, draft, { getSite = getSiteById, request = null } = {}) {
  try {
    const site = await getSite(siteId);
    if (!site) return { requested: false, reason: 'no-site' };
    const fn = request || (await import('../../design-agent/lib/design-block-repair.js')).requestProfileRefresh;
    const r = await fn(site);
    console.log(`[auto-remediation] site ${siteId} draft ${draft?.id}: design-integrity refusal -> design re-capture: ${r?.reason || (r?.queued ? 'queued' : 'not-requested')}`);
    return { requested: Boolean(r?.queued || r?.reason === 'already-queued' || r?.reason === 'cooldown'), reason: r?.reason || null };
  } catch (err) {
    console.warn(`[auto-remediation] site ${siteId}: could not request a design re-capture (${err.message})`);
    return { requested: false, reason: 'error' };
  }
}
