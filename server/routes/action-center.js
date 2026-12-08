import { Router } from 'express';
import { previewsFor, draftPreviewFor, stylesheetsPending } from '../lib/content-preview.js';
import { shipStep, mergeStagePr } from '../lib/ship-flow.js';
import { promoteMergedStageBatches } from '../lib/stage-promotion.js';
import { classify } from '../agents/lib/recommendation-taxonomy.js';
import { describeSession, sessionState, workerSessionTimezone } from '../lib/worker-session.js';
import { previewDraftInSiteArticle, previewOptionInSiteTemplate, previewOptionLive, previewDraftLive, editDraftBlock, INTERACTIVE_WAIT_MS } from '../lib/draft-article-preview.js';
import { editableFields, editDraftContent, rewriteDraftField } from '../lib/draft-content-edit.js';
import { cleanPickNotes } from '../lib/pick-notes.js';
import { workerOnline } from '../store/llm-requests.js';
import { requireAuth } from './login.js';
import { runOrchestration } from '../agents/orchestrator.js';
import { RECOMMENDATION_AGENT_IDS } from '../agents/lib/insights.js';
import { buildRecommendations } from '../agents/lib/recommendations.js';
import { repairSiteTemplates } from '../agents/lib/template-repair.js';
import { syncFromGrounded, getRecommendations, recheckRecommendation } from '../agents/lib/recommendation-coordinator.js';
import { acceptDriftChange } from '../agents/lib/seo-drift-accept.js';
import { autoRemediateSafeRecommendations } from '../agents/lib/auto-remediation.js';
// Its own module, not auto-remediation.js's export, because this file and
// auto-remediation.js already import each other — see ship-pacing.js.
import { applyPacing, applyConvergenceCap } from '../agents/lib/ship-pacing.js';
import { draftShipState, SHIP_STATE } from '../lib/draft-ship-state.js';
import { inDraftScope } from '../lib/draft-scope.js';
import { recordOutcome } from '../agents/lib/generator-learning.js';
import { getProtectedPageSet } from '../store/protected-pages.js';
import { isProtectedChange } from '../agents/lib/protected-pages.js';
import { listOpenSafeRecommendations, getRecommendationById, setRecommendationExecutionState, reopenRecommendation, blockRecommendation, closeRecommendation, getRecommendationByFindingId } from '../store/recommendations.js';
import { recordAttempt } from '../store/recommendation-attempts.js';
import { classifyAbandonReason, RETRY_POLICY, DESIGN_DEFERRAL_MESSAGES } from '../lib/attempt-classification.js';
import { query as pgQuery } from '../db.js';
import { createExecutionJob, addJobRecommendation, updateJobRecommendationStatus, appendJobLog, finishExecutionJob, getExecutionJob, getLatestBulkExecutionJob, getTodayExecutionStats } from '../store/execution-jobs.js';
import { scheduleImpactMeasurement } from '../store/fix-impact.js';
import { agenticOrchestrationEnabled, runAgenticLoop } from '../agents/lib/agentic-orchestrator.js';
import { getLatestAgentRunSummaries } from '../agents/lib/fresh-runs.js';
import { saveAgentRun } from '../store/agent-runs.js';
import { listAgentMeta } from '../agents/registry.js';
import { listGeneratorMeta, getGenerator } from '../generators/registry.js';
import { runQualityGate } from '../generators/lib/quality-gate.js';
import { repairDraftForGate } from '../generators/lib/gate-repair.js';
import { neverSayPhrasesFor, bannedWordsFor } from '../generators/lib/visible-claim-guard.js';
import { isLockedPage, targetPageOf } from '../generators/lib/locked-pages.js';
import { ensureClassification, isArticleClassification, resolveContentType, needsTypeReview, typeDependentRestrictionsApply } from '../generators/lib/content-type.js';
import { extractEditLesson } from '../agents/lib/draft-lesson-extraction.js';
import { recordFixOutcome, findRelevantMemory, getActiveAutoMemories } from '../agent-memory.js';
import { VERIFIABLE_GENERATOR_IDS, scheduleVerificationForDraft, attachDeploymentToDraftVerifications, verificationMethodFor } from '../store/fix-verifications.js';
import { checkContentAgainstExpectation } from '../agents/lib/fix-verification.js';
import { recordDeploymentObserved } from '../store/deployments.js';
import { categoryForPattern, rootCauseForPattern, fixDirectiveForPattern, topLevelCategoryForGenerator } from '../generators/lib/pattern-categories.js';
import { evaluateApprovalGate } from './lib/approval-gate.js';
import { validateRendering, validateRenderingBatch, checkClientBuildStatus } from '../implementers/lib/rendering-gate.js';
import { reviewPrChecks, generatedFilePaths, AGENT_REVIEW_STATE } from '../implementers/lib/pr-self-review.js';
import {
  createDraft, saveDraftPageClassification, getDraftByFindingId, listDrafts, listDraftsForBoard, countDraftsByLifecycle, getDraft, updateDraft, updateDraftContentInPlace, deleteDraft, submitDraftForApproval, approveDraft,
  markDraftImplemented, recordPrMerge, markDraftAbandoned, markDraftRolledBack, requestDraftRevision, markDraftBranchPushed, markDraftPrOpened, markDraftAwaitingPublish, markCmsDraftPublished, recordAgentReviewState, recordPrState, recordApplyFailure, recordMergeFailure,
  recordGscNotification, recordValidationStatus, countSiblingDraftsOnBranch, MERGE_MANDATORY_TYPES, getPendingDraftFilePaths, getDraftedFindingIds, countDesignDeferralsForFinding,
} from '../store/drafts.js';
import { countCurrentlyVisibleFaqPages } from '../implementers/lib/faq-render-mode.js';
import { resolveOrCreateComponentTemplate, componentTemplateVerification, componentTemplateActionTypeFor, sitePageUrl as siteBasePageUrl } from '../implementers/lib/design-drift.js';
import { validatePageDesign } from '../design-agent/lib/live-design-validation.js';
import { runDesignValidationStage } from '../design-agent/lib/design-validation-stage.js';
import { runWithDesignContexts } from '../design-agent/lib/design-context-scope.js';
import { resolveOrCreateCanonicalPageTemplate, PAGE_TEMPLATE_TYPES_FOR_GENERATOR } from '../design-agent/lib/page-templates.js';
import { buildCorrectionFeedback, canonicalTemplateForFeedback } from '../generators/lib/design-repair-feedback.js';
import { pageFamilyOf, formatDesignKnowledge } from '../design-agent/lib/design-knowledge.js';
import { findDesignKnowledge, recordDesignIssues, recordKnowledgeReuse } from '../store/design-knowledge.js';
import { investigateAndRepairDesign, MAX_REPAIR_ATTEMPTS } from '../generators/lib/design-repair.js';
import { buildHandoffs, tenantLessonRecorder } from '../generators/lib/design-repair-wiring.js';
import { hasProfileLevelMismatch, repairProfileLevelMismatch } from '../generators/lib/design-mismatch-repair.js';
import { repairDesignProfileRolesForSites } from '../scripts/repair-design-profile-roles.js';
import { FRONTEND_ACTION_TYPES, resolveTargetAndBody } from '../implementers/frontend.js';
import { resolveImplementerForApply, resolveImplementerForMerge } from '../implementers/resolve.js';
import { resolveFile, resolveNewContentUrl, resolveNewContentUrlForFile } from '../implementers/lib/url-file-map.js';
import { triggerCmsRebuild } from '../sanity/rebuild.js';
import { autoHealFileMapping } from '../implementers/lib/discover-file-mapping.js';
import { resolvePageSource } from '../implementers/lib/page-resolution.js';
import { getFileContent, getPullRequest, getLastKnownRateLimit, getDefaultBranchSha, RATE_LIMIT_RESERVE } from '../github/client.js';
import { CONTENT_OPTIONS, validatePick, validatePickBatch } from '../lib/content-options.js';
import { listContentPicks, saveContentPick, clearContentPick, getPickDay } from '../store/content-picks.js';
import { todayInTz } from '../util/dates.js';
import { validateDesignPick } from '../lib/fix-design-options.js';
import { listDesignChoices, getDesignChoice, chooseDesignOption, clearDesignChoice, createDesignChoice } from '../store/design-choices.js';
import { designChoiceInputFor, layoutNeedsPersonReason } from '../lib/design-choice-input.js';
import { baseBranch, openRollbackPr, batchBranchName, beginBatchPush, endBatchPush, openPrForBranch } from '../implementers/lib/github-ops.js';
import { inspectRenderMode, INSPECTABLE_ACTION_TYPES } from '../implementers/lib/render-inspector.js';
import { getSiteById } from '../store/read.js';
import { getUserById } from '../store/users.js';
import { runSiteDiscoveryIfDue } from '../job.js';
import { notifyOfPageChange } from '../ingest/gsc-technical.js';
import { markQueryDrafted } from '../store/growth-queries.js';
import { safeMessage, sanitizeForCustomer } from '../lib/errors.js';
import { siteOriginFor } from '../agents/lib/site-domain.js';

// Best-effort post-merge Search Console notification (multi-tenant
// refactor Part 3) — never blocks or fails the caller's response, since
// the merge itself already succeeded by the time this runs; a
// notification failure is real but secondary information, recorded for
// visibility (recordGscNotification) rather than surfaced as an error.
async function notifyGscBestEffort(site, draft) {
  const page = draft.content?.page || draft.input?.page;
  if (!page) return;
  try {
    const result = await notifyOfPageChange(site, page);
    await recordGscNotification(site.id, draft.id, result);
  } catch (err) {
    console.error(`[action-center] GSC notification failed for draft ${draft.id}:`, err.message);
  }
}

// Shared convention for the 4 automation-tier route handlers below (approve,
// push-branch, open-pr, check-pr-status) and their MCP tool counterparts
// (mcp-server/tools/automation.js): throw an Error carrying `.status` plus
// whichever extra fields (reason/confidence/suggestedMode/draftStatus) the
// original inline res.status(...).json({...}) calls used to send, so both
// callers can reconstruct the exact same response shape from one thrown value.
// Always marked userFacing: every message passed here is either a static
// string authored right at the call site, or an implementer's own
// `{ok:false, error}` text — never a raw caught exception's `.message` (see
// server/lib/errors.js's UserFacingError; implementers are responsible for
// keeping their own `error` field free of raw provider/exception text).
function httpError(status, message, extra) {
  const err = new Error(message);
  err.status = status;
  err.userFacing = true;
  if (extra) Object.assign(err, extra);
  return err;
}

// Local shortcut used by 5 route handlers below that respond directly
// instead of deferring to the global error handler (server/index.js) — so
// it needs its own copy of that handler's default-safe rule. e.message only
// passes through as-is when the error is a deliberately-thrown, developer-
// authored UserFacingError/httpError (see that function's own comment);
// anything else is a net catching a raw exception that reached here some
// other way, and gets replaced with a generic fallback rather than shown.
// Shared by the several route handlers below that check `e.status` directly
// rather than going through the global error handler — same default-safe
// rule as sendHttpError, for the simpler case with no extra fields.
function respondWithStatusError(res, e, fallback) {
  const message = e.userFacing ? e.message : (sanitizeForCustomer(e.message) ?? fallback);
  res.status(e.status).json({ error: message });
}

function sendHttpError(res, e) {
  const message = e.userFacing ? e.message : sanitizeForCustomer(e.message, 'This action could not be completed right now — try again shortly.');
  const body = { error: message };
  if (e.reason !== undefined) body.reason = e.reason;
  if (e.confidence !== undefined) body.confidence = e.confidence;
  if (e.suggestedMode !== undefined) body.suggestedMode = e.suggestedMode;
  if (e.draftStatus !== undefined) body.status = e.draftStatus;
  if (e.attempted !== undefined) body.attempted = e.attempted;
  if (e.missingClasses !== undefined) body.missingClasses = e.missingClasses;
  if (e.componentKey !== undefined) body.componentKey = e.componentKey;
  res.status(e.status).json(body);
}

// Best-effort, informational only — shown right after generation so staff
// see the likely render mode before even submitting for approval. Never
// blocks draft creation: a missing repo/file-mapping/fetch failure just
// means no hint is attached. Approval re-inspects fresh regardless (the
// page may change between generation and approval), so this is never the
// authoritative decision, only an early preview of it.
async function buildRenderModeHint(siteId, actionType, page) {
  if (!page || !INSPECTABLE_ACTION_TYPES.includes(actionType)) return null;
  try {
    const site = await getSiteById(siteId);
    if (!site?.repo_owner || !site?.repo_name) return null;
    const filePath = resolveFile(site, page);
    if (!filePath) return null;
    const file = await getFileContent(site, filePath, baseBranch(site));
    if (!file) return null;
    const visibleFaqCount = await countCurrentlyVisibleFaqPages(site);
    return await inspectRenderMode(file.content, actionType, { visibleFaqCount, visibleFaqCap: site.visible_faq_cap });
  } catch {
    return null;
  }
}

// Which componentTemplates key (design-drift.js's COMPONENT_TEMPLATE_KEY)
// a generator's own output actually needs styled — 1:1 with generatorId for
// faq/expand-content/internal-links/qa-content, but the 3 compliance
// generators (cookie-policy/privacy-policy/terms-of-service) all share the
// single generic 'content-wrapper' key (see frontend.js's
// COMPLIANCE_ACTION_TYPES and newpage-render.js's renderCompliancePageBody)
// rather than each having their own.
// (moved to implementers/lib/design-drift.js, next to COMPONENT_TEMPLATE_KEY,
// so this gate and the recommendation-visibility gate in
// agents/lib/recommendations.js share one definition and cannot drift apart —
// re-exported from there, imported at the top of this file.)

const router = Router();
router.use(requireAuth);

// Overrides req.siteId to a `?siteId=` query param, but only for a
// platform_admin session (same pattern as assistant.js's resolveContext) —
// a platform_admin genuinely manages many client sites (e.g. arriving here
// via the Analyst's "Send to Action Center" link for whichever client is
// selected there), while a tenant user's req.siteId always stays exactly
// their own session's site, with no code path to change it. Invalid/missing
// ids, and any non-platform-admin session, fall through to the session's own
// site untouched.
router.use(async (req, res, next) => {
  if (!req.query.siteId) return next();
  try {
    const user = await getUserById(req.userId);
    if (user?.role !== 'platform_admin') return next();
    const requested = Number(req.query.siteId);
    if (!Number.isInteger(requested)) return next();
    const site = await getSiteById(requested);
    if (site) req.siteId = requested;
    next();
  } catch (e) { next(e); }
});

// Most recent persisted recommendations — instant, may be stale. `Refresh`
// below re-runs the agents fresh.
router.get('/action-center/recommendations', async (req, res, next) => {
  try {
    res.json(await getRecommendations(req.siteId));
  } catch (e) { next(e); }
});

// Re-runs the 6 recommendation-bearing agents fresh (each several seconds —
// real page fetches + LLM calls) for the given range via the shared
// orchestrator (persisting each sub-agent run like any other agent run),
// then rebuilds the recommendation list from the fresh data.
// One line per recommendation-bearing agent: its real description and how
// long ago it last ran (or "never run") — the only signal the agentic
// selection loop has to decide what's worth refreshing, mirroring
// copilot.js's staleAgentIds 24h-staleness convention.
// Exported so server/routes/command-center.js's own refresh route can reuse
// the exact same real staleness signal instead of re-deriving it.
export async function buildStalenessContext(siteId) {
  const [meta, runs] = await Promise.all([
    listAgentMeta(),
    getLatestAgentRunSummaries(siteId, RECOMMENDATION_AGENT_IDS),
  ]);
  const nameById = new Map(meta.map((m) => [m.id, m]));
  const byId = new Map(runs.map((r) => [r.agent_id, r]));
  return RECOMMENDATION_AGENT_IDS.map((id) => {
    const run = byId.get(id);
    const age = run ? `last ran ${Math.round((Date.now() - new Date(run.created_at).getTime()) / 3600000)}h ago` : 'never run';
    return `- ${id}: ${nameById.get(id)?.description || ''} (${age})`;
  }).join('\n');
}

// Exported so the MCP `refresh_recommendations` tool (mcp-server/tools/
// ai-actions.js) reuses this exact logic instead of duplicating it.
export async function refreshRecommendations(siteId, { start, end }) {
  if (agenticOrchestrationEnabled()) {
    try {
      const staleness = await buildStalenessContext(siteId);
      const { ranAgentIds } = await runAgenticLoop({ siteId, start, end, staleness, persistSubAgentRuns: true });
      console.log('[action-center] agentic loop selected:', ranAgentIds.length ? ranAgentIds.join(', ') : '(nothing needed refreshing)');
    } catch (e) {
      console.warn('[action-center] agentic selection failed, falling back to full refresh:', e.message);
      await runOrchestration({ siteId, start, end, agentIds: RECOMMENDATION_AGENT_IDS, persistSubAgentRuns: true });
    }
  } else {
    await runOrchestration({ siteId, start, end, agentIds: RECOMMENDATION_AGENT_IDS, persistSubAgentRuns: true });
  }
  // Same up-front template repair as the morning run (job.js): stamp any
  // existing-but-unstamped component template that the live CSS still backs,
  // so a manual refresh shows what is genuinely blocked rather than what was
  // merely never stamped. Never fatal.
  await repairSiteTemplates(siteId)
    .catch((err) => console.warn(`[action-center] site ${siteId} component-template repair failed:`, err.message));
  const grounded = await buildRecommendations(siteId);
  await syncFromGrounded(siteId, grounded);
  await autoRemediateSafeRecommendations(siteId).catch((err) => console.error(`[action-center] site ${siteId} auto-remediation failed:`, err.message));
  return getRecommendations(siteId);
}

router.post('/action-center/recommendations/refresh', async (req, res, next) => {
  try {
    const { start, end } = req.body || {};
    if (!start || !end) return res.status(400).json({ error: 'start and end are required' });
    res.json(await refreshRecommendations(req.siteId, { start, end }));
  } catch (e) { next(e); }
});

router.get('/action-center/generators', async (req, res, next) => {
  try {
    res.json(await listGeneratorMeta());
  } catch (e) { next(e); }
});

// Runs one generator and persists the result as a new draft. Never writes
// anywhere else — no publish path exists.
//
// Exported so the MCP `generate_draft` tool (mcp-server/tools/ai-actions.js)
// reuses this exact logic instead of duplicating it. Throws with a `.status`
// (400/404) for the route below to map to a response — same convention
// runAgent() (server/agents/runner.js) already uses.
// `memoryRefId` (optional) is supplied only by the cross-client learned-repair
// path (agents/lib/learned-repair.js), which has ALREADY chosen the specific
// agent_fix_memory row it is acting on — the whole decision to draft at all
// came from that row. Letting the lookup below run instead would bind the
// draft to whatever this site's own closest match happens to be, and the
// later verification outcome would then be credited to the wrong memory.
// Every other caller omits it and gets today's behavior unchanged.
// waitForDesignAgent: false (default) keeps today's fail-fast behavior — most
// interactive callers (this file's single-item routes, analyst-seo-mapping.js,
// MCP) want that, since a user's click should never hang for minutes waiting
// on a repo analysis. `true` waits up to design-drift.js's full
// DESIGN_AGENT_WAIT_MS (5 min) — the unattended cron path
// (auto-remediation.js, learned-repair.js) uses that, so a site's first-ever
// draft of a design-sensitive type can ship in the same 07:00 pass that
// queued the derivation instead of only unblocking the next day's run.
// shipRecommendation (below) does too, for the same reason: "Execute Today's
// Safe Fixes" already runs as a background execution_job the client polls
// rather than a request a user waits on synchronously (see
// executeSafeFixes' own comment on REQUEST_TIMEOUT_MS) — a single item
// waiting out a same-run derivation costs that job wall-clock it already
// tolerates, not a hung click, so there is no reason it should refuse
// first-of-type items the cron path would have shipped. A number is a custom
// wait budget in ms — dataAnalyst.js's "Generate Content Draft" button uses a
// short one so a mid-derivation click gets a real result instead of an
// immediate "come back later", without hanging the request for minutes.
// Runs a generator call for an existing draft's page inside the validated-design scope. Used
// by the approval-time repair loops, which call generators directly (not via generateDraft).
// A page whose design cannot be confirmed throws DesignValidationPending, which those loops
// already treat as "no repair available" — they never regenerate from a stale design.
async function withValidatedDesign(siteId, draft, thunk) {
  const page = draft?.input?.page || draft?.content?.page || null;
  let contexts = [];
  if (page) {
    const site = await getSiteById(siteId);
    let abs = null;
    try { abs = site ? new URL(page, siteBasePageUrl(site)).href : null; } catch { abs = null; }
    if (site && abs) {
      const stage = await runDesignValidationStage({ site, generatorId: draft.action_type, pageUrl: abs });
      if (stage.context) contexts = [stage.context];
    }
  }
  return runWithDesignContexts(contexts, thunk);
}

export async function generateDraft(siteId, { generatorId, params, source, findingOrigin, findingId, memoryRefId: presetMemoryRefId = null, waitForDesignAgent = false, enforceDesignIntegrity = true, validateDesignFn = validatePageDesign } = {}) {
  if (!generatorId) { const err = new Error('generatorId is required'); err.status = 400; throw err; }
  const generator = await getGenerator(generatorId);
  if (!generator) { const err = new Error(`Unknown generator "${generatorId}"`); err.status = 404; throw err; }

  // Owner-locked pages (url_file_map.siteRoot.lockedPages, e.g. a homepage whose title must never change): no draft, from any generator.
  {
    const lockSite = await getSiteById(siteId);
    const lockedPage = targetPageOf(params);
    if (lockSite && lockedPage && isLockedPage(lockSite, lockedPage)) {
      const err = new Error(`${lockedPage} is locked by the site owner; no generator may change it.`); err.status = 409; err.code = 'PAGE_LOCKED'; throw err;
    }
  }

  // Idempotent per finding: a retry, double-click, or a second tab must
  // never create a second draft row for the same finding — return the
  // one that already exists instead of generating (and billing an LLM
  // call for) a duplicate.
  if (findingId) {
    const existing = await getDraftByFindingId(siteId, findingId);
    if (existing) {
      const hintPage = existing.input?.page || existing.content?.page;
      const renderModeHint = await buildRenderModeHint(siteId, existing.action_type, hintPage);
      return { ...existing, renderModeHint };
    }
  }

  // Design verification runs BEFORE the generator does, not after.
  // It used to sit below the Quality Gate loop, which meant a
  // design-blocked site burned a full LLM generation on every manual
  // Generate Draft click and then threw 422 on content it had already
  // paid for and could never persist. Nothing about the gate itself
  // needs the generated content — it is a structural/provenance check on
  // the site config — so the cheap check goes first.
  //
  // `effectiveSite` is still produced here and consumed by the Rendering
  // Validation Gate further down, which is why this block resolves the
  // template rather than only verifying it.
  // Design Agent, stage — find-or-create the real, site-specific
  // componentTemplate this generator's output needs to render styled,
  // BEFORE this recommendation ever becomes a reviewable draft. Replaces
  // the old manual "Seed missing templates" staff step entirely: the first
  // recommendation of a new content type on a given site pays the one-time
  // cost of a real Design Agent (Docker/OpenHands) session against that
  // site's actual repo, right here; every recommendation after that for the
  // same site+type reuses the saved template instantly (resolveOrCreate...'s
  // own fast path).
  //
  // This stage USED to be best-effort: a site with design_agent_enabled off,
  // no repo configured, or a failed Design Agent run still got a draft, just
  // rendered with marker-merge.js/newpage-render.js's zero-config DEFAULT_*
  // fallback template. That fail-open behaviour is precisely what let
  // never-verified templates reach apply time and fail there, and it is now
  // a HARD GATE (the verification block directly below): for an action type
  // that HAS a component-template concept, an unverified template means NO
  // draft. The DEFAULT_* fallbacks still exist and still render — they are
  // simply no longer considered good enough to publish styled content into
  // a real customer's live site unreviewed.
  // resolveOrCreateComponentTemplate itself already no-ops safely (reason:
  // 'no-concept') for any generatorId with no componentTemplates key at
  // all — no need to pre-filter which ones apply here. The resolved
  // template is merged into a local `effectiveSite` snapshot (rather than
  // re-fetching from the DB) so the render step right below sees it
  // immediately, even on the very same call that just derived+saved it.
  let effectiveSite = await getSiteById(siteId);
  // WHAT KIND OF CONTENT IS THIS (blog post, landing page, service page, ...). Resolved ONCE, here, by the one shared classifier
  // (generators/lib/content-type.js) from the task, the generator, the site's own declarations and the page — and stored on the draft's
  // input with its evidence, so the generator, the Quality Gate, repair, approval and publishing all read the same answer and nothing
  // downstream derives it again. A failure here never blocks a draft: it falls back to "unknown", which keeps the STRICT rules.
  let pageClassification = null;
  try {
    const resolved = await ensureClassification({ site: effectiveSite, generatorId, params });
    params = resolved.params;
    pageClassification = resolved.classification;
  } catch (err) {
    console.error(`[action-center] page-type classification failed for ${generatorId}, using the strict fallback:`, err.message);
    pageClassification = { status: 'unknown', pageType: null, group: null, confidence: null, evidence: [{ source: 'error', detail: String(err.message).slice(0, 160) }], tentativeType: null, resolvedAt: new Date().toISOString() };
    params = { ...(params || {}), pageClassification };
  }
  // LIVE DESIGN VALIDATION (design-agent/lib/design-validation-stage.js) — for edits that
  // change what a visitor sees on an EXISTING page, confirm the design the agent will
  // follow is that page's CURRENT design. The stage decides scope (net-new pages and
  // non-visual edits are skipped), reuses remembered answers, records evidence, and
  // throws DesignValidationPending when the page cannot be confirmed — a "skip this item
  // for now" signal, deliberately NOT a refusal and NOT a failure (see that module).
  // Nothing here changes the saved group map; proposals wait for a person.
  const validationPageUrl = (() => {
    const raw = [params?.pageUrl, params?.url, params?.page, params?.permalink].find((v) => typeof v === 'string' && v);
    const base = effectiveSite ? siteBasePageUrl(effectiveSite) : null;
    if (!raw || !base) return null;
    try { return new URL(raw, base).href; } catch { return null; }
  })();
  let validatedContexts = [];
  if (effectiveSite && validationPageUrl) {
    const stage = await runDesignValidationStage({
      site: effectiveSite, generatorId, pageUrl: validationPageUrl, validate: validateDesignFn,
    });
    effectiveSite = stage.site || effectiveSite;
    if (stage.context) validatedContexts = [stage.context];
  }
  if (effectiveSite) {
    const templateResult = await resolveOrCreateComponentTemplate(effectiveSite, componentTemplateActionTypeFor(generatorId), {
      waitForCompletion: Boolean(waitForDesignAgent),
      ...(typeof waitForDesignAgent === 'number' ? { waitBudgetMs: waitForDesignAgent } : {}),
    }).catch((err) => { console.error(`[action-center] componentTemplate resolution failed for ${generatorId}:`, err.message); return null; });
    if (templateResult?.ok && templateResult.template) {
      effectiveSite = {
        ...effectiveSite,
        url_file_map: {
          ...effectiveSite.url_file_map,
          siteRoot: {
            ...effectiveSite.url_file_map?.siteRoot,
            componentTemplates: {
              ...effectiveSite.url_file_map?.siteRoot?.componentTemplates,
              [templateResult.componentKey]: templateResult.template,
            },
          },
        },
      };
    }

    // Informational only, deliberately NOT a gate, for every reason EXCEPT
    // one. Design Context (verified template / v2 profile) shapes what gets
    // generated below when it's available; when it isn't (new site, context
    // still queued, a stale background rescan) the generator's own
    // zero-config fallback renders instead — see marker-merge.js/
    // newpage-render.js. A missing or not-yet-derived Design Context must
    // never stop an unrelated draft from shipping: that hard-422 used to
    // block every faq/expand-content/internal-links/qa-content/net-new-page
    // draft on a site any time the analysis job failed, which is exactly the
    // stuck-Action-Center failure mode this replaces. 'no-concept' action
    // types (meta-title, schema, canonical, sitemap, robots-fix, ...) were
    // never affected either way.
    //
    // 'body-slot-is-label' is the one templateResult reason that IS a gate
    // (see design-drift.js's own comment on that branch): every other reason
    // here means "we could not yet confirm a template," which is recoverable
    // by shipping the safe zero-config fallback. That one means the design
    // profile WAS checked against the live site and found wrong — the body
    // slot carries label/eyebrow styling, so generated prose would render as
    // a caption. Falling through there doesn't degrade gracefully, it ships
    // visibly broken styled content, which is precisely what "no
    // design-unverified generation" exists to prevent. The Design Agent is
    // already queued to re-derive the profile (design-drift.js does that
    // before returning), so this is retried automatically, not a dead end.
    if (templateResult && templateResult.ok === false && templateResult.reason === 'body-slot-is-label') {
      throw httpError(
        422,
        `${generatorId} is blocked: the site's design profile describes its body text with a class the live CSS `
        + `defines as a label, so generated content would render as a caption instead of prose.`,
        { reason: 'design-unverified', detail: templateResult.detail },
      );
    }

    const verification = componentTemplateVerification(effectiveSite, componentTemplateActionTypeFor(generatorId));
    if (!verification.ok) {
      console.warn(`[action-center] ${generatorId} has no verified Design Context yet (${verification.reason}) — generating with the default fallback template.`);
    }

    // CANONICAL PAGE TEMPLATE, stage — the page-TYPE-level sibling of the
    // componentTemplate resolution just above. For a net-new-WHOLE-PAGE
    // generator (design-agent/lib/page-templates.js's
    // PAGE_TEMPLATE_TYPES_FOR_GENERATOR), find-or-compose this site's
    // canonical structural template BEFORE the generator ever runs, exactly
    // the same "first use pays the derivation cost, every later use of the
    // same type reuses it" contract componentTemplates already gives faq/
    // expand-content/qa-content/internal-links/content-wrapper. Persisted by
    // resolveOrCreateCanonicalPageTemplate itself (not here), so the very
    // next generateDraft call for this site+type — even from a different
    // process — sees it too. Never a gate: a site with no usable design
    // profile yet, or genuinely no real pattern for this page type, simply
    // generates with no structural guidance, same as before this existed.
    const pageTemplateTypes = PAGE_TEMPLATE_TYPES_FOR_GENERATOR[generatorId];
    if (pageTemplateTypes) {
      const pageTemplateResult = await resolveOrCreateCanonicalPageTemplate(effectiveSite, pageTemplateTypes, { pageUrl: validationPageUrl })
        .catch((err) => { console.error(`[action-center] canonical page-template resolution failed for ${generatorId}:`, err.message); return null; });
      // A NEW page type with no page of its own and no approved pattern: the suggested pattern goes to a
      // person (design review) and this draft waits — it is never generated on a silently borrowed layout.
      if (pageTemplateResult?.reason === 'needs-approved-pattern') {
        const { createReviewStore } = await import('../design-agent/lib/design-review-store.js');
        const { DesignValidationPending } = await import('../design-agent/lib/design-validation-stage.js');
        const pageType = pageTemplateResult.pageType;
        await createReviewStore().addProposal(siteId, {
          kind: 'new-page-pattern', pagePath: `pattern:${pageType}`,
          payload: { pageType, pattern: pageTemplateResult.suggestion.pattern, source: `suggested from this site's own "${pageTemplateResult.suggestion.inferredFrom}" pages`, generatorId },
        }).catch((err) => console.error(`[action-center] could not record the page-pattern proposal for site ${siteId}:`, err.message));
        throw new DesignValidationPending(
          `${generatorId} is waiting for a design decision: this site has no "${pageType}" page yet, so the layout for the first one needs approval (suggested: the site's own "${pageTemplateResult.suggestion.inferredFrom}" pattern).`,
          { reason: 'needs-approved-pattern', transient: false, exhausted: true },
        );
      }
      if (pageTemplateResult?.ok && pageTemplateResult.template) {
        effectiveSite = {
          ...effectiveSite,
          url_file_map: {
            ...effectiveSite.url_file_map,
            siteRoot: {
              ...effectiveSite.url_file_map?.siteRoot,
              pageTemplates: {
                ...effectiveSite.url_file_map?.siteRoot?.pageTemplates,
                [pageTemplateResult.pageType]: pageTemplateResult.template,
              },
            },
          },
        };
      }
    }
  }

  // The Quality Gate — stage 1 of Generate -> Validate -> Auto-fix ->
  // Validate again. Never persist a draft (and never let schema/PR steps
  // downstream see one) that's still outline instructions, placeholder
  // brackets, duplicate paragraphs, or invalid JSON-LD instead of finished
  // content — one bounded regeneration attempt first, matching generators'
  // own "one bounded retry, never a hard failure" convention, then reject
  // outright rather than shipping it. This is the ONE place every
  // generator's output is validated, whether called from the manual UI,
  // the MCP tool, or the unattended execution-engine/auto-remediation
  // chains — a future generator gets this for free just by existing.
  // Three attempts, not two, because a retry is no longer a coin flip: the
  // second and third carry a real, specific correction derived from what
  // the gate just found (design-repair-feedback.js), so an extra attempt is
  // a genuinely different try rather than the same dice re-rolled.
  const MAX_GENERATION_ATTEMPTS = 3;
  const canonicalTemplate = canonicalTemplateForFeedback(effectiveSite, generatorId, PAGE_TEMPLATE_TYPES_FOR_GENERATOR);
  let content, summary, gateResult;
  let firstAttemptIssues = null;
  // RETRIEVE BEFORE GENERATING. What earlier validated work taught us about
  // THIS tenant's design — what worked on this kind of page, and what was
  // tried and did not hold — goes to the generator on the very first attempt,
  // not only after a failure. Strictly this site's own lessons; empty for a
  // tenant with no history, which behaves exactly as before.
  const designPageUrl = [params?.pageUrl, params?.url, params?.page, params?.permalink].find((v) => typeof v === 'string' && v) || null;
  const designPageType = canonicalTemplate?.pageType || canonicalTemplate?.type || null;
  const priorKnowledge = await findDesignKnowledge(siteId, {
    family: designPageUrl ? pageFamilyOf(designPageUrl) : null, pageType: designPageType,
  });
  const knowledgeBlock = formatDesignKnowledge(priorKnowledge);
  // Client wording rules go to the generator on attempt 1, not only after the gate rejects a draft (neverSayPhrases: skipped for blog posts and exempt URLs).
  const neverSay = neverSayPhrasesFor(effectiveSite, { isArticlePage: isArticleClassification(pageClassification), pageUrl: designPageUrl });
  const neverSayBlock = neverSay.length
    ? `CLIENT WORDING RULE (this page is not a blog post or a Nepal page): never write ${neverSay.map((p) => `"${p}"`).join(', ')}. Each word may be used on its own; only that exact combination is not allowed. Rephrase instead.`
    : '';
  const bannedWords = bannedWordsFor(effectiveSite);
  const bannedWordBlock = bannedWords.length
    ? `CLIENT WORDING RULE (every page, blog posts included): never use the word${bannedWords.length > 1 ? 's' : ''} ${bannedWords.map((w) => `"${w}"`).join(', ')} anywhere in the title, headings, body, FAQ, meta description or schema. Rephrase with another word that fits the sense.`
    : '';
  // A caller's own correction (a person's pick, the worker's repair of a refused draft) is kept: the spread below would otherwise replace it.
  let designCorrections = [params?.designCorrections, neverSayBlock, bannedWordBlock, knowledgeBlock].filter(Boolean).join('\n\n');
  let attemptsUsed = 0;
  let profileRepairAttempted = false;
  for (let attempt = 1; attempt <= MAX_GENERATION_ATTEMPTS; attempt++) {
    attemptsUsed = attempt;
    // The repair channel. A generator that doesn't read designCorrections
    // simply ignores it and the attempt behaves exactly as it always did —
    // this is additive, not a contract every generator must now satisfy.
    // Inside the design-context scope: generators re-fetch the site row themselves, so the
    // validated context reaches their composer / page-template builder through the scope.
    ({ content, summary } = await runWithDesignContexts(validatedContexts, () => generator.generate({
      siteId,
      params: { ...(params || {}), ...(designCorrections ? { designCorrections } : {}) },
    })));
    gateResult = await runQualityGate(content, generatorId, siteId, { site: effectiveSite, enforceDesignIntegrity, page: params?.page || content?.page || null, pageType: params?.pageType || null, pageClassification });
    if (attempt === 1 && !gateResult.clean) firstAttemptIssues = gateResult.issues;
    if (gateResult.clean) break;

    // DIAGNOSE -> ROUTE TO WHATEVER CAN ACTUALLY FIX IT.
    //
    // Not every design mismatch lives in the generated content. A
    // `design-role-mismatch` is a defect in the SITE'S STORED DESIGN
    // PROFILE (design-drift.js's verifyProfileRoles never reads the draft),
    // so regenerating cannot change the verdict — left to the content loop
    // it would burn every attempt and then block, which is exactly the
    // outcome this loop exists to prevent. Route it to the deterministic
    // profile role correction instead, then revalidate against the
    // corrected profile.
    //
    // Tried at most once: the repair is deterministic, so if it didn't fix
    // the profile the first time it will not fix it on a second run.
    if (attempt < MAX_GENERATION_ATTEMPTS && !profileRepairAttempted && hasProfileLevelMismatch(gateResult.issues)) {
      profileRepairAttempted = true;
      const { repaired, site: refreshedSite } = await repairProfileLevelMismatch(siteId, {
        repairSites: repairDesignProfileRolesForSites,
        fetchSite: getSiteById,
        loadSiteRow: async (id) => (await pgQuery('select * from sites where id = $1', [id])).rows[0] || null,
      });
      if (repaired && refreshedSite) {
        console.warn(`[action-center] ${generatorId}: design profile role mismatch repaired for site ${siteId}, revalidating`);
        // Carry forward whatever the just-resolved profile now says, while
        // keeping the canonical page template this call may have composed.
        effectiveSite = {
          ...refreshedSite,
          validatedDesignContext: effectiveSite?.validatedDesignContext,
          url_file_map: {
            ...refreshedSite.url_file_map,
            siteRoot: {
              ...refreshedSite.url_file_map?.siteRoot,
              pageTemplates: effectiveSite?.url_file_map?.siteRoot?.pageTemplates
                || refreshedSite.url_file_map?.siteRoot?.pageTemplates,
            },
          },
        };
      }
    }

    // CONTENT-LEVEL repair. Where this used to discard the gate's findings
    // and re-roll blindly, it now turns them into an instruction naming
    // exactly what was wrong and restating the site's own design language,
    // and hands that to the generator for the next attempt. Only a mismatch
    // that survives every attempt is refused below.
    if (attempt < MAX_GENERATION_ATTEMPTS) {
      designCorrections = buildCorrectionFeedback(gateResult.issues, {
        site: effectiveSite,
        canonicalTemplate,
        knowledge: knowledgeBlock,
      }) || designCorrections;
      console.warn(
        `[action-center] ${generatorId} draft failed the Quality Gate (attempt ${attempt}), regenerating`
        + `${designCorrections ? ' with a design/structure correction' : ''}:`,
        gateResult.issues,
      );
    }
  }
  // REPAIR BEFORE REFUSING. Every attempt failed the gate, but the last draft is usually one edit away (an unsupported statistic, a competitor list, a meta description a few
  // characters long). The Claude worker is asked to fix ONLY those issues in that draft, and the SAME gate runs again: it is used only if it passes, so no standard is lowered
  // (generators/lib/gate-repair.js, GATE_REPAIR=off disables). Autonomous runs only: a person waiting on Generate sees the draft and its issues, as before.
  if (!gateResult.clean && enforceDesignIntegrity !== false) {
    const fixed = await repairDraftForGate({ content, issues: gateResult.issues, generatorId, siteId }).catch(() => null);
    if (fixed) {
      const again = await runQualityGate(fixed.content, generatorId, siteId, { site: effectiveSite, enforceDesignIntegrity, page: params?.page || fixed.content?.page || null, pageType: params?.pageType || null, pageClassification });
      if (again.clean) {
        console.log(`[action-center] ${generatorId}: the draft failed every attempt but was repaired (${fixed.repaired.join(', ')}) and then passed the Quality Gate.`);
        content = fixed.content; gateResult = again; attemptsUsed += 1;
      } else {
        console.warn(`[action-center] ${generatorId}: the repair of ${fixed.repaired.join(', ')} still failed the Quality Gate, refusing.`);
      }
    }
  }
  if (!gateResult.clean) {
    // LEARN FROM THE FAILURE TOO. What was asked of the generator and still did
    // not pass is kept as an anti-pattern for this tenant, so the same change
    // is not tried again on the next page of this kind.
    await recordDesignIssues(siteId, 'anti-pattern', gateResult.issues, {
      generatorId, pageType: designPageType, pageUrl: designPageUrl,
      correction: designCorrections && designCorrections !== knowledgeBlock ? designCorrections : null,
      validation: { passed: false, gate: 'quality-gate', attempts: attemptsUsed },
    });
    await recordKnowledgeReuse(priorKnowledge, 'failure', { siteId, generatorId });
    // A blog that failed every attempt KEEPS what was written: stored with its exact issues (lib/blog-cycle/quarantine.js) instead of being lost, so a person or
    // a later repair starts from it and the day's record can name the blocked article. Best effort; the refusal below is unchanged.
    if (generatorId === 'blog-outline') {
      try { await (await import('../lib/blog-cycle/quarantine.js')).quarantineArticle(siteId, { topic: params?.topic || content?.topic || '', content, issues: gateResult.issues, attempts: attemptsUsed }); } catch { /* never blocks the refusal */ }
    }
    const err = new Error(`This recommendation could not be generated cleanly (incomplete/invalid content after ${MAX_GENERATION_ATTEMPTS} attempts) — try again shortly.`);
    err.status = 502;
    err.userFacing = true;
    // A REFUSAL, not a fault — see auto-remediation.js's circuit breaker.
    //
    // Two attempts that both produced unclean content is a statement about
    // THIS item's content, not about system health: the next recommendation
    // may well generate perfectly. The breaker exists for faults where every
    // subsequent attempt is also doomed (revoked token, moved default branch),
    // and this is not one.
    //
    // Flagged explicitly rather than by status code because 502 is the honest
    // HTTP answer here — the generator is upstream of us and it did not
    // produce usable output — and the breaker's 4xx heuristic would otherwise
    // read that as a systemic failure. Three unlucky items in a row would then
    // halt a 30-item day with 27 shippable candidates untouched.
    err.refusal = true;
    err.reason = 'quality-gate-exhausted';
    throw err;
  }

  // Learning system, stage 1 — the first attempt failed but a later one
  // didn't: real, deterministic evidence that this generator's output for
  // this class of issue was auto-fixed successfully. Recorded as
  // agent_fix_memory rows keyed by the exact validation rule (patternId)
  // that fired, so server/llm.js's existing withAgentMemory() picks it up on
  // this generator's very next call — the "before every generation, check
  // for previously-observed patterns and avoid repeating them" half of the
  // learning loop needs no new code beyond writing here; the read/inject
  // path already exists. gateResolvedPatterns rides along on the draft row
  // so approveAndPublishDraft can later confirm (or not) that this fix
  // actually held.
  let gateResolvedPatterns = null;
  if (firstAttemptIssues?.length) {
    gateResolvedPatterns = [...new Set(firstAttemptIssues.map((i) => i.patternId))];
    await Promise.all(gateResolvedPatterns.map((patternId) => recordFixOutcome({
      category: topLevelCategoryForGenerator(generatorId), scope: 'client', siteId, generatorId,
      validationRuleId: patternId, outcome: 'success', sourceType: 'runtime-auto',
      problemSignature: patternId,
      symptoms: `Past ${generatorId} drafts have hit "${patternId}" and needed a second attempt to fix it.`,
      rootCause: rootCauseForPattern(patternId),
      affectedPattern: `${generatorId} generation output matching Quality Gate pattern "${patternId}" (${categoryForPattern(patternId)}).`,
      fixStrategy: `Avoid "${patternId}" on the first attempt` +
        `${rootCauseForPattern(patternId) ? ` — ${rootCauseForPattern(patternId)}` : ''}.`,
      // The actionable half. fix_strategy describes what went wrong for a
      // human reading the row; fix_pattern is the directive withAgentMemory
      // inlines into a future generator's prompt once this lesson is trusted
      // enough to be promoted to 'auto'. Client-agnostic by construction —
      // see fixDirectiveForPattern — which is what makes it safe on a
      // cross-tenant row.
      fixPattern: fixDirectiveForPattern(patternId),
    }).catch((err) => console.error(`[action-center] failed to record auto-fix memory for ${generatorId}/${patternId}:`, err.message))));
  }


  // Rendering Validation Gate, stage — for the net-new-content action types
  // (frontend.js's FRONTEND_ACTION_TYPES: compliance pages, landing pages,
  // blog outlines, translations, direct answers), the FULL final output —
  // design/template already resolved above, real body rendered, target file
  // resolved — is computed and validated right here, at generation time,
  // not deferred to the approval click. A generation-time failure here (a
  // genuinely unfixable site-onboarding gap, e.g. no renderCapabilities
  // recorded — see rendering-gate.js) means this recommendation doesn't
  // become an approvable draft this pass, same as a Quality Gate failure
  // above: an honest error, not a silently-broken draft sitting in the
  // queue. A successful check's output is cached on the draft row
  // (rendered_body/target_file_path, migration 095) so approveAndPublishDraft
  // never has to recompute or re-derive anything — see frontend.js's
  // resolveTargetAndBody fast path. Marker-merge action types (FAQ,
  // expand-content, internal-links, ...) are deliberately NOT included
  // here — their real output depends on the live page's CURRENT content at
  // apply time (backend.js's computeMarkerMerge), which this generation
  // step has no way to know yet and must not guess.
  let renderedBody = null;
  let targetFilePath = null;
  if (FRONTEND_ACTION_TYPES.has(generatorId) && effectiveSite?.repo_owner && effectiveSite?.repo_name) {
    const draftLike = { action_type: generatorId, content, input: params || {} };
    const resolved = await resolveTargetAndBody(effectiveSite, draftLike);
    if (!resolved.ok) {
      const err = new Error(`This recommendation could not be prepared yet — ${resolved.error}`);
      err.status = 422;
      err.userFacing = true;
      throw err;
    }
    const renderingCheck = await validateRendering(effectiveSite, {
      path: resolved.filePath, content: resolved.body, contentFormat: resolved.contentFormat, actionType: generatorId,
    });
    if (!renderingCheck.ok) {
      const err = new Error(`This recommendation could not be prepared yet — ${renderingCheck.error}`);
      err.status = 422;
      err.userFacing = true;
      throw err;
    }
    renderedBody = resolved.body;
    targetFilePath = resolved.filePath;
  }

  // Learning system — REUSE/ADAPT step: which (if any) shared agent_fix_memory
  // row was the closest known match for this generator/site at generation
  // time. Recorded on the draft (memory_ref_id, migration 098) so
  // fix-verification.js's real outcome check can later feed success/failure
  // back to THIS specific memory (recordFixOutcome), not just "some fix
  // happened for this generator" — the part of the loop that makes reuse
  // outcomes (not just first-time learning) measurable. A generator's own
  // LLM prompt already got the fuller, cached multi-match version of this
  // same lookup via withAgentMemory (server/llm.js) — this is a second,
  // uncached call because it needs the specific top match's id, not just
  // rendered prompt text.
  const memoryMatch = presetMemoryRefId ? [] : await findRelevantMemory({
    category: topLevelCategoryForGenerator(generatorId), scope: 'client', siteId, generatorId, clientFacing: true, limit: 1,
  }).catch((err) => { console.error(`[action-center] agent_fix_memory lookup failed for ${generatorId}:`, err.message); return []; });
  const memoryRefId = presetMemoryRefId ?? (memoryMatch[0]?.id ?? null);

  const draft = await createDraft(siteId, {
    actionType: generatorId, source: source || 'manual',
    // The real detecting agent (e.g. 'opportunity'/'content-gap'/
    // 'analyst-insights'), kept separate from `source` above — callers that
    // ship on behalf of an existing recommendation (auto-remediation.js,
    // the execution-engine path below) pass the recommendation's own
    // detecting_agents[0] here while overwriting `source` with their own
    // shipping-mechanism label; a caller with no separate origin (a manual
    // click, where `source` already IS the real detecting agent) simply
    // omits this and fix-verifications.js's isVerifiableDraft falls back to
    // `source`. See migration 119.
    findingOrigin: findingOrigin || null,
    input: params || {}, content, findingId, gateResolvedPatterns,
    renderedBody, targetFilePath, memoryRefId,
  });

  // LEARN FROM THE SUCCESS. A design/structure problem the first attempt had
  // and a later one cleared is validated knowledge about this tenant: the
  // reason, the correction that worked, and the page's pre-fix search numbers
  // as a baseline for the impact measured later. Needs the draft id, so it
  // runs here rather than where the gate cleared.
  if (firstAttemptIssues?.length) {
    await recordDesignIssues(siteId, 'fix', firstAttemptIssues, {
      generatorId, pageType: designPageType, pageUrl: designPageUrl, draftId: draft.id,
      files: [targetFilePath], validation: { passed: true, gate: 'quality-gate', attempts: attemptsUsed },
    });
  }
  await recordKnowledgeReuse(priorKnowledge, 'success', { siteId, generatorId });

  // geo-audit is a generator, not an orchestrator-run agent, so its score
  // never reached agent_runs on its own — command-center.js had nothing to
  // read, unlike authority/ai-visibility. Persist a matching snapshot here,
  // the one shared path
  // cron (job.js's runGeoAuditIfDue), MCP, and this manual route all go
  // through, so all three ways of running it stay in sync automatically.
  //
  // Saved unconditionally (not gated on content?.score being truthy) — the
  // dashboard's "GEO — Not run yet" reads command-center.js's geoAuditMeta,
  // which is entirely sourced from whether an agent_runs row exists at all
  // (hasRun/lastRunAt), not from the score. A real run that happened to
  // score zero pages (an empty scoredPages set — analyzePageUrl failures,
  // insufficient content, etc.) used to look identical to "never run" on
  // the dashboard, permanently, since site.geo_audit_last_done still
  // advances either way and blocks a re-run for another week (real
  // incident, 2026-08-10: site #1 showed "Not run yet" despite
  // geo_audit_last_done proving a real run on 2026-07-26).
  if (generatorId === 'geo-audit') {
    await saveAgentRun({
      siteId, agentId: 'geo-audit', agentVersion: 1, input: params || {},
      status: 'ok', facts: { siteScore: content?.score ?? null, findings: content?.findings ?? [] },
      narrative: null, error: null, tookMs: null,
    }).catch((err) => console.error('[action-center] failed to save geo-audit agent_runs snapshot:', err.message));
  }

  // Stamps growth_query_status.drafted_at so server/agents/growth-queries.js's
  // Phase 5 verification rotation picks this query up — best-effort only,
  // never blocks or fails draft creation over this bookkeeping write.
  if (generatorId === 'direct-answer' && params?.queryId) {
    await markQueryDrafted(siteId, params.queryId).catch((err) => console.error('[action-center] failed to mark growth query drafted:', err.message));
  }

  const renderModeHint = await buildRenderModeHint(siteId, generatorId, params?.page || content?.page);
  return { ...draft, summary, renderModeHint };
}

router.post('/action-center/generate', async (req, res, next) => {
  try {
    const { generatorId, params, source, findingId } = req.body || {};
    // A MANUAL generate is never withheld over a design mismatch. Someone is
    // sitting there waiting to look at the output; handing them nothing is
    // strictly worse than handing them a draft with the mismatch reported on
    // it, which they can then read, edit, or discard. The design gate stays
    // enforcing on the unattended path (generateDraft's default), where
    // refusing to ship really is the only protection a live site has.
    res.json(await generateDraft(req.siteId, { generatorId, params, source, findingId, enforceDesignIntegrity: false }));
  } catch (e) {
    if (e.status === 400 || e.status === 404) {
      const message = e.userFacing ? e.message : sanitizeForCustomer(e.message, 'This recommendation could not be generated right now — try again shortly.');
      return res.status(e.status).json({ error: message });
    }
    next(e);
  }
});

// geo-audit produces a READ-ONLY markdown report, not an applicable change,
// so it has nothing for this pipeline to open a PR for. Over its entire
// lifetime 70 of 71 geo-audit drafts ended 'abandoned' with reason
// 'sent_back_to_recommendations' and not one was ever implemented — it was
// pure clutter in a list whose whole purpose is "changes waiting to ship".
//
// Hidden here, at the Action Center listing only, rather than by stopping
// its generation: the weekly audit still runs (job.js's runGeoAuditIfDue),
// still saves its agent_runs snapshot for the Command Center, and its draft
// row is still what agents/lib/agent-status.js reads the site's GEO score
// from. Removing the draft would blank that score; hiding the row from this
// one list costs nothing and loses nothing.
//
// An explicit ?actionType=geo-audit request is still honoured, so anything
// asking for it by name (or a human debugging) can still reach it.
const ACTION_CENTER_HIDDEN_ACTION_TYPES = new Set(['geo-audit']);

router.get('/action-center/drafts', async (req, res, next) => {
  try {
    const { actionType, status } = req.query;
    // The unfiltered "whole board" load (neither param given — the
    // dashboard's own default fetch) is the one that grew without bound as
    // autonomous shipping accumulated history; see listDraftsForBoard's own
    // comment for the real incident. Any actual filter (actionType/status)
    // is already naturally bounded by that filter, so it keeps the exact
    // unbounded behavior it always had — explicit history/export use is
    // unaffected.
    const drafts = (actionType || status)
      ? await listDrafts(req.siteId, { actionType, status })
      : await listDraftsForBoard(req.siteId);
    const visible = actionType ? drafts : drafts.filter((d) => !ACTION_CENTER_HIDDEN_ACTION_TYPES.has(d.action_type));
    // Which signal family (SEO / AEO / GEO) the fix belongs to, by the same rule the recommendations use, so the
    // signal boxes can list what was fixed next to what is open.
    res.json(visible.map((d) => ({ ...d, bucket: classify({ source: d.source, generatorId: d.action_type }).bucket })));
  } catch (e) { next(e); }
});

// Exact tab-badge counts, independent of listDraftsForBoard's own cap —
// see countDraftsByLifecycle's own comment for why these must never be
// derived from a possibly-capped list.
// Where the day's fix-writing stands: the laptop worker (connected or not, 10:30 to 17:00 window) for the dashboard banner.
router.get('/action-center/worker-status', async (req, res, next) => {
  try {
    const site = await getSiteById(req.siteId).catch(() => null);
    const online = await workerOnline().catch(() => false);
    res.json(describeSession({ timezone: workerSessionTimezone(), workerOnline: online, last: sessionState() }));
  } catch (err) { next(err); }
});

router.get('/action-center/drafts/counts', async (req, res, next) => {
  try {
    res.json(await countDraftsByLifecycle(req.siteId));
  } catch (e) { next(e); }
});

router.get('/action-center/drafts/:id', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    res.json(draft);
  } catch (e) { next(e); }
});

// Edit + Save Draft — content only, valid at any point before approval.
router.put('/action-center/drafts/:id', async (req, res, next) => {
  try {
    const { content } = req.body || {};
    if (content == null) return res.status(400).json({ error: 'content is required' });
    const draft = await updateDraft(req.siteId, req.params.id, { content });
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    res.json(draft);
  } catch (e) { next(e); }
});

// Approval lifecycle: draft/edited -> submitted_for_approval -> approved ->
// implemented. Each step 404s if the draft isn't in the state it requires
// (guards against e.g. approving something never submitted) rather than
// silently no-op'ing.
router.post('/action-center/drafts/:id/submit', async (req, res, next) => {
  try {
    const draft = await submitDraftForApproval(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found, or not in a submittable state' });
    res.json(draft);
  } catch (e) { next(e); }
});

// Phase 3 approval workflow — Reject (reuses the existing 'abandoned'
// terminal status, now with a reviewer/reason attached — see
// markDraftAbandoned's own comment) and Request Revision (a non-terminal
// bounce back to the author — see requestDraftRevision's own comment).
// Both valid from any non-terminal state, same guard style as approve.
router.post('/action-center/drafts/:id/reject', async (req, res, next) => {
  try {
    const { reason } = req.body || {};
    const draft = await markDraftAbandoned(req.siteId, req.params.id, reason || 'rejected_by_reviewer', req.userId);
    if (!draft) return res.status(404).json({ error: 'Draft not found, or already in a terminal state' });
    // Phase 5: a genuine HUMAN rejection, distinct from the automatic
    // supersede/dedup calls to markDraftAbandoned elsewhere in this file
    // (those pass no abandonedBy, since no reviewer made a judgment) — only
    // this route, the Phase 3 Reject action, represents real evidence that a
    // human looked at the generator's output and declined it.
    recordOutcome(req.siteId, draft.action_type, 'rejected', { draftId: draft.id, detail: (reason || '').slice(0, 500) }).catch(() => {});
    res.json(draft);
  } catch (e) { next(e); }
});

router.post('/action-center/drafts/:id/request-revision', async (req, res, next) => {
  try {
    const { reason } = req.body || {};
    const draft = await requestDraftRevision(req.siteId, req.params.id, { reviewerId: req.userId, reason });
    if (!draft) return res.status(404).json({ error: 'Draft not found, or not in a reviewable state' });
    res.json(draft);
  } catch (e) { next(e); }
});

// Approval auto-publishes as far as it safely can: the moment a draft is
// approved, it's pushed to a real branch and a real PR is opened against
// `main` in the same request — but it stops there. Merging that PR is now a
// manual human action on GitHub (see server/implementers/lib/github-ops.js's
// openPrForBranch), so this route can't auto-complete to 'implemented'
// anymore; that only happens once the Check PR Status action
// (POST .../check-pr-status below) confirms GitHub reports the PR merged.
//
// Gated on a real deployability check BEFORE the status flip: resolves the
// implementer and, if it exposes preview(), runs the exact same zero-write
// dry run GET .../preview already uses — a page with no file mapping, no
// markers configured, or an uncertain render mode gets rejected here,
// status staying at 'submitted_for_approval', instead of flipping to
// 'approved' and only then discovering it can't actually deploy (which
// used to leave "Approved" not really meaning "confirmed deployable," for
// any page, any client — the exact root cause behind the homepage-FAQ and
// /compare/-FAQ drafts that got stuck this way). preview() and apply()'s
// internal computeChange() do end up computing the same thing twice (a
// second live GitHub read) — an accepted, minor cost for closing this gap,
// not worth a bigger refactor to avoid.
//
// Once past that, any failure below (GitHub API hiccup, a genuinely
// transient error) is a legitimate post-approval concern — same retryable
// apply_error path as before, via /push-branch and /open-pr.
// Exported so the MCP `approve_draft` tool (mcp-server/tools/automation.js)
// reuses this exact logic instead of duplicating it. Note this can return a
// draft reflecting a *recorded* apply/merge failure (recordApplyFailure/
// recordMergeFailure) rather than throwing — those are legitimate,
// retryable post-approval states (see /push-branch, /open-pr), not errors
// this call itself failed with. Only a pre-approval rejection (bad
// implementer resolution, a failed preview, or an uncertain render mode)
// throws.
// One budget for every "check, repair, re-check" gate in the approval flow: the design repair below and the
// SEO/tech re-check further down share it, as they always did.
const MAX_DESIGN_VALIDATE_ATTEMPTS = MAX_REPAIR_ATTEMPTS;

// DESIGN-VALIDATE + AUTONOMOUS REPAIR, stage. The approval preview renders the exact content about to publish in a real
// browser against the real page (layout gate for edits to existing pages; completeness + render comparison for new pages)
// and generators/lib/design-repair.js does the rest: diagnose the root cause from the real DOM and CSS, find who owns it,
// repair what a rewrite can repair, hand the rest to its owner, re-render, re-validate. Bounded by MAX_REPAIR_ATTEMPTS.
//
// Returns the final preview result and the content that produced it. THROWS (422) when the draft must not go on:
//   - deferred: the cause is in the captured design or shared platform code. It is handed to its owner, the item is
//     retried once that lands, and it is NOT counted against the item.
//   - exhausted: repair was tried and did not hold. A person gets the diagnosis and what was tried, never a bare "failed".
// A draft that failed validation is never returned as passing.
async function runDesignRepairStage({ site, siteId, draft, resolved, renderMode }) {
  const outcome = await investigateAndRepairDesign({
    content: draft.content,
    check: (content) => resolved.implementer.preview(site, { ...draft, content }, { renderModeOverride: renderMode, validateDesign: true }),
    draftHtmlOf: (_content, result) => result?.draftHtml ?? '',
    producedBy: 'renderer',
    regenerate: async (correction) => {
      const generator = await getGenerator(draft.action_type);
      if (!generator) return null; // nothing that can regenerate this action type — fall through to the honest failure
      const repaired = await withValidatedDesign(siteId, draft, () => generator.generate({
        siteId, params: { ...(draft.input || {}), designCorrections: correction },
      })).catch((err) => { console.error(`[action-center] design repair regeneration failed for draft ${draft.id}:`, err.message); return null; });
      if (!repaired?.content) return null;
      // A repair the model writes is new content, not a human edit: it must clear the same Quality Gate generation does.
      const repairGate = await runQualityGate(repaired.content, draft.action_type, siteId, { site, page: draft.content?.page || draft.input?.page || null, pageType: draft.input?.pageType || null, pageClassification: draft.input?.pageClassification || null });
      if (!repairGate.clean) { console.warn(`[action-center] draft ${draft.id}'s design repair failed the Quality Gate, abandoning repair`); return null; }
      return repaired.content;
    },
    handoff: buildHandoffs({ site, draft }),
    learn: tenantLessonRecorder({ siteId, draft }),
    // Earlier runs that already deferred this same finding to its owner: bounds the wait (generators/lib/design-repair.js).
    priorDeferrals: draft.finding_id ? await countDesignDeferralsForFinding(siteId, draft.finding_id).catch(() => 0) : 0,
  });

  if (outcome.ok || outcome.status === 'not-repairable') {
    return { previewResult: outcome.result, activeContent: outcome.content };
  }

  const failed = outcome.result || {};
  const { diagnosis } = outcome;
  const evidence = diagnosis ? [diagnosis.summary, ...(diagnosis.evidence || []).slice(0, 4)].filter(Boolean).join(' ') : '';

  if (outcome.status === 'deferred') {
    const waiting = outcome.pendingReason === 'design-capture-refresh-pending' ? DESIGN_DEFERRAL_MESSAGES.capture : DESIGN_DEFERRAL_MESSAGES.shared;
    console.warn(`[action-center] draft ${draft.id} handed to ${diagnosis?.owner}: ${diagnosis?.cause}`);
    throw httpError(422, `${waiting} ${evidence}`.trim(), { reason: outcome.pendingReason });
  }

  // exhausted — repair was attempted and did not hold.
  const designAttempts = outcome.attempts.map((a, i) => ({
    what: i === 0 ? 'Built the block in your site\'s usual style and checked it in a browser' : `Rewrote the block with the measured problem as feedback (repair ${i})`,
    result: a.cause,
  }));
  console.warn(`[action-center] draft ${draft.id} could not be repaired after ${outcome.attempts.length} attempt(s): ${diagnosis?.cause}`);
  // Told ONCE per episode, with the diagnosis (the per-attempt gates were quiet on purpose).
  if (failed.reason === 'render-deviation' || failed.reason === 'design-incomplete') {
    import('../notifications/design-blocked.js').then((m) => m.notifyDesignBlocked(site, { reason: failed.reason, actionType: draft.action_type })).catch(() => {});
  }
  // If the site has more than one of its OWN layouts that can show this block, a person picks which one; the next run
  // builds it. Nothing is published meanwhile, and the draft is withdrawn as before.
  const choice = designChoiceInputFor({ draft, componentTemplates: site.url_file_map?.siteRoot?.componentTemplates, attempts: designAttempts });
  if (choice) {
    await createDesignChoice(siteId, choice).catch((err) => console.error(`[action-center] could not record the design choice for draft ${draft.id}:`, err.message));
    throw httpError(422, 'This block could not be fitted into your page without changing how it looks. It was sent to you to choose which of your own layouts it should use.', { reason: 'needs-design-choice' });
  }
  // No second layout to offer. The automatic recovery rounds re-check a page that has not changed, so they cannot fix a
  // layout: hand it to a person now (the card stays visible, with this reason and the diagnosis) instead of cycling.
  const rec = draft.finding_id ? await getRecommendationByFindingId(siteId, draft.finding_id).catch(() => null) : null;
  if (rec) await blockRecommendation(rec.id, layoutNeedsPersonReason({ draft, attempts: designAttempts, diagnosis })).catch((err) => console.error(`[action-center] could not hand rec ${rec.id} to a person:`, err.message));
  const noOneToFix = outcome.handedToPerson ? ' No automatic repair could take this on, so it needs a person.' : '';
  throw httpError(422, `${failed.error || 'The draft does not match the site\'s design.'} ${evidence}${noOneToFix}`.trim(), {
    reason: failed.reason, regressions: failed.regressions, deviations: failed.deviations,
    diagnosis: diagnosis ? { owner: diagnosis.owner, cause: diagnosis.cause } : null,
  });
}

// Every check approveAndPublishDraft runs BEFORE approval, and nothing else: it never approves, pushes or opens a pull request.
// Order (unchanged): Quality Gate -> resolve implementer -> preview with the bounded responsive repair loop -> persist repaired
// content -> rendering gate -> technical check with its bounded repair loop -> persist. Throws exactly the errors the approval
// path threw at each point. Returns { draft, site, resolved }: the draft with any repaired content already saved, and the
// resolved implementer (null for a site without a repository).
//
// `afterQualityGate({ draft, siteId })` runs right after the Quality Gate passes, where approveAndPublishDraft has always recorded
// its learning side effects; a caller that is only preparing work (the daily pipeline) passes nothing.
export async function validateDraft(siteId, draftId, { renderMode, afterQualityGate = null } = {}) {
  const draft = await getDraft(siteId, draftId);
  if (!draft || draft.status !== 'submitted_for_approval') {
    throw httpError(404, 'Draft not found, or not submitted for approval');
  }

  // Fetched here (moved up from further below, where a second, redundant
  // getSiteById used to run) specifically so the Quality Gate call right
  // after this has a real `site` to pass — without it, checkStructureConformance
  // and rendered-markup-guard.js's bare-markup checks silently skip
  // themselves (both are gated on `site` being present, not just siteId),
  // so a hand-edited draft that reintroduced flat/unstyled markup between
  // generation and approval could pass this gate uncaught. Same site object
  // is reused below for the actual apply/PR step — no second fetch.
  const site = await getSiteById(siteId);
  if (!site) throw httpError(404, 'Site not found');

  // Owner-locked pages can never be approved or applied, even for a draft made before the lock existed.
  const lockedTarget = targetPageOf(draft.input) || targetPageOf(draft.content);
  if (lockedTarget && isLockedPage(site, lockedTarget)) throw httpError(409, `${lockedTarget} is locked by the site owner; this draft will not be applied.`);

  // Quality Gate stage 2 — re-validated here, not just at generation time,
  // because a draft can be hand-edited (DraftModal.jsx) between generateDraft
  // and this approval step; a human editing scaffolding/a duplicate
  // paragraph/a broken JSON-LD field back INTO an otherwise-clean draft must
  // never reach a real PR. No regeneration possible here (a human already
  // wrote this content) — just refuse approval with the specific issues so
  // they know what to fix.
  // A draft made before page-type classification existed carries none. Resolve it here (the same shared function generateDraft uses) and
  // save it back, so no later step has to work it out again. Only when the site has a rule that depends on the page type.
  let storedClassification = draft.input?.pageClassification || null;
  let storedPageType = draft.input?.pageType || null;
  if (!storedClassification && typeDependentRestrictionsApply(site)) {
    storedClassification = await resolveContentType({
      site, generatorId: draft.action_type, params: { ...(draft.input || {}), page: draft.content?.page || draft.input?.page || undefined },
    }).catch((err) => { console.error(`[action-center] page-type classification failed for draft ${draft.id}:`, err.message); return null; });
    if (storedClassification) {
      storedPageType = storedClassification.status === 'resolved' ? storedClassification.pageType : null;
      await saveDraftPageClassification(siteId, draft.id, storedClassification).catch((err) => console.error(`[action-center] could not save page-type classification for draft ${draft.id}:`, err.message));
    }
  }
  const gateResult = await runQualityGate(draft.content, draft.action_type, siteId, { site, page: draft.content?.page || draft.input?.page || null, pageType: storedPageType, pageClassification: storedClassification });
  // Approval Gate (routes/lib/approval-gate.js): recorded whether it passes
  // or fails, so Action Center can show "quality gate: ok" as real evidence,
  // not just silence-means-fine — see that module's comment for the
  // first-class-not-informational framing.
  await recordValidationStatus(siteId, draft.id, { qualityGate: { ok: gateResult.clean, issues: gateResult.issues } });
  if (!gateResult.clean) {
    throw httpError(422, `This draft can't be approved yet — it still has ${gateResult.issues.length} unresolved quality issue(s) ` +
      `(${[...new Set(gateResult.issues.map((i) => i.patternId))].join(', ')}). Fix the content and resubmit.`, { issues: gateResult.issues });
  }

  if (afterQualityGate) await afterQualityGate({ draft, siteId });
  let resolved = null;
  if (site.repo_owner && site.repo_name) {
    resolved = await resolveImplementerForApply(site, draft, renderMode);
    if (resolved.reason === 'render-mode-uncertain') {
      throw httpError(422, resolved.error, { reason: resolved.reason, confidence: resolved.confidence, suggestedMode: resolved.suggestedMode });
    }
    if (resolved.error) throw httpError(400, resolved.error);
    if (typeof resolved.implementer.preview === 'function') {
      // DESIGN-VALIDATE + FIX/RETRY, stage — backend.js's computeMarkerMerge
      // already renders the EXACT content this draft is about to publish
      // into a live copy of the real target page (responsive-preview-gate.js's
      // checkResponsivePreview) and diffs it against that same page's own
      // unmodified baseline, so a pre-existing site defect this draft didn't
      // cause is never blamed on it. That check alone isn't the fix/retry
      // rule, though: a real regression must not simply dead-end the draft
      // here and wait on a human, same as the Quality Gate loop in
      // generateDraft above already refuses to do for content issues. So a
      // 'responsive-regression' verdict gets a bounded number of automatic
      // repair attempts — regenerate with the concrete measured regression
      // as correction feedback, re-validate through the Quality Gate (a
      // repair the LLM writes is new content, not a human edit, so it must
      // clear the same bar generation always does), then re-check the real
      // browser render again — before this ever becomes the human's problem.
      // Any other preview failure (render-mode-uncertain, missing classes,
      // ...) isn't something a content regeneration can fix, so it still
      // fails immediately, unchanged from before.
      const designStage = await runDesignRepairStage({ site, siteId, draft, resolved, renderMode });
      let previewResult = designStage.previewResult;
      let activeContent = designStage.activeContent;
      if (!previewResult.ok) {
        throw httpError(422, previewResult.error, {
          reason: previewResult.reason, confidence: previewResult.confidence, suggestedMode: previewResult.suggestedMode,
          missingClasses: previewResult.missingClasses, componentKey: previewResult.componentKey,
        });
      }
      // A repair attempt above changed the content that will actually ship —
      // persist it onto the real draft row so approveDraft()/apply() below
      // (and anything a human looks at afterwards) see the content that was
      // actually validated, not the original that failed.
      if (activeContent !== draft.content) {
        const updated = await updateDraft(siteId, draft.id, { content: activeContent });
        if (updated) draft.content = updated.content;
      }

      // Approval Gate, Phase 1 (implementers/lib/rendering-gate.js) — the
      // exact same check implementer.apply()'s pushDraftBranch will run
      // deep inside itself, run again here as its OWN named, surfaced
      // check, before approveDraft() flips real status. Redundant with the
      // one inside apply() by design (same accepted "minor cost" tradeoff
      // as preview()/apply() both computing a live GitHub read — see this
      // function's own module comment above) — the point is that a
      // Markdown-unsafe target is rejected as a clearly labeled validation
      // failure here, not just an opaque "apply failed" after status has
      // already moved past submitted_for_approval.
      const renderingCheck = await validateRendering(site, {
        path: previewResult.filePath, content: previewResult.newContent,
        contentFormat: previewResult.contentFormat, actionType: draft.action_type,
      });
      await recordValidationStatus(siteId, draft.id, { renderingConfig: renderingCheck });
      const renderingGate = evaluateApprovalGate({ renderingConfig: renderingCheck });
      if (!renderingGate.ok) {
        throw httpError(422, `This draft can't be approved yet — ${renderingGate.blockingError}`, { reason: renderingCheck.reason });
      }

      // SEO/TECH VALIDATE, stage — fix-verification.js's real re-check
      // methods (does the shipped page actually have the html-lang attribute
      // it claims, is the broken link actually gone, is the excerpt actually
      // present) used to only ever run AFTER merge/deploy, on a delay —
      // meaning a generator whose splice logic silently failed to do what it
      // claimed shipped anyway and only got caught days later. The four
      // methods that are pure content checks (verificationMethodFor's
      // PAGE_PATTERN/PAGE_ABSENCE/PAGE_CONTENT/REPO_FILE — see
      // checkContentAgainstExpectation's own comment for why the other
      // methods need a live deploy and stay post-ship-only) need nothing but
      // the exact content this draft is about to publish, which is already
      // sitting right here as previewResult.newContent. Same bounded
      // repair-and-recheck posture as DESIGN-VALIDATE above, reusing the
      // same MAX_DESIGN_VALIDATE_ATTEMPTS budget rather than opening a
      // second, uncoordinated retry budget for what is really one
      // "does this draft's real output do what it claims" gate.
      const verificationSpec = verificationMethodFor({ ...draft, content: activeContent }, { siteOrigin: siteOriginFor(site) });
      let techCheck = checkContentAgainstExpectation(verificationSpec.method, verificationSpec.expected, previewResult.newContent, verificationSpec.target);
      for (let attempt = 1; techCheck.checkable && techCheck.present === false && attempt < MAX_DESIGN_VALIDATE_ATTEMPTS; attempt++) {
        console.warn(`[action-center] draft ${draft.id}'s own final content does not satisfy what it claims to fix (${JSON.stringify(techCheck.evidence)}), attempting repair`);
        // eslint-disable-next-line no-await-in-loop
        const generator = await getGenerator(draft.action_type);
        if (!generator) break;
        const repaired = await withValidatedDesign(siteId, draft, () => generator.generate({
          siteId,
          params: {
            ...(draft.input || {}),
            designCorrections: `CORRECTION REQUIRED — the previous version of this content was checked against its own final `
              + `output and does not actually do what it claims to fix: ${JSON.stringify(techCheck.evidence)}. Fix exactly this `
              + 'problem and keep everything else you already wrote.',
          },
        })).catch((err) => { console.error(`[action-center] seo/tech-validate repair regeneration failed for draft ${draft.id}:`, err.message); return null; });
        if (!repaired?.content) break;
        // eslint-disable-next-line no-await-in-loop
        const repairGate = await runQualityGate(repaired.content, draft.action_type, siteId, { site, page: draft.content?.page || draft.input?.page || null, pageType: draft.input?.pageType || null, pageClassification: draft.input?.pageClassification || null });
        if (!repairGate.clean) { console.warn(`[action-center] draft ${draft.id}'s seo/tech-validate repair failed the Quality Gate, abandoning repair`); break; }
        activeContent = repaired.content;
        // eslint-disable-next-line no-await-in-loop
        const repairedPreview = await resolved.implementer.preview(site, { ...draft, content: activeContent }, { renderModeOverride: renderMode });
        if (!repairedPreview.ok) break; // let the DESIGN-VALIDATE-shaped failure above have already been the honest error in that case
        previewResult = repairedPreview;
        techCheck = checkContentAgainstExpectation(verificationSpec.method, verificationSpec.expected, previewResult.newContent, verificationSpec.target);
      }
      if (techCheck.checkable && techCheck.present === false) {
        throw httpError(422, `This draft can't be approved yet — its own final content does not do what it claims to fix `
          + `(${verificationSpec.method}: ${JSON.stringify(techCheck.evidence)}).`, { reason: 'seo-tech-validation-failed', evidence: techCheck.evidence });
      }
      if (activeContent !== draft.content) {
        const updated = await updateDraft(siteId, draft.id, { content: activeContent });
        if (updated) draft.content = updated.content;
      }
    }
  }

  return { draft, site, resolved };
}

// The learning side effects of a real approval, recorded right after its Quality Gate passed (moved verbatim from
// approveAndPublishDraft; same position in the sequence).
async function recordApprovalLearning({ draft, siteId }) {
  // Phase 4 — continuous learning: a human editing this draft before
  // approving it (DraftModal.jsx -> updateDraft) is a real, verified
  // correction, worth more than a recommendation nobody acts on twice. Best
  // effort only — a lesson-writing failure must never block a real
  // approval, same defensive convention as every other non-critical
  // side-effect in this function (recordAuditEvent, etc.).
  const humanEdited = draft.original_content && JSON.stringify(draft.original_content) !== JSON.stringify(draft.content);
  if (humanEdited) {
    const lesson = extractEditLesson(draft.action_type, draft.original_content, draft.content);
    if (lesson) {
      await recordFixOutcome({
        category: topLevelCategoryForGenerator(draft.action_type), scope: 'client', siteId, generatorId: draft.action_type,
        validationRuleId: lesson.validationRuleId, outcome: 'success', sourceType: 'human-edit',
        problemSignature: lesson.validationRuleId || lesson.title,
        symptoms: lesson.lesson, affectedPattern: `${draft.action_type} output requiring the same correction pattern.`,
        fixStrategy: lesson.lesson,
      }).catch((err) => console.error(`[action-center] failed to record edit lesson for draft ${draft.id}:`, err.message));
    }
  }

  // Learning system, stage 2 — the outcome of a lesson recorded at
  // generation time (see generateDraft's own comment). Reaching this exact
  // point means the Quality Gate above already passed on the CURRENT
  // content, so any pattern this draft's generation self-corrected really
  // did hold through to real approval: re-recording the identical lesson
  // hits recordFixOutcome's own dedup-by-validationRuleId path, which
  // increments occurrence_count/confidence and promotes 'candidate' ->
  // 'trusted' (and 'requires_approval' -> 'auto') after enough
  // confirmations, instead of a fresh duplicate row.
  if (draft.gate_resolved_patterns?.length) {
    await Promise.all(draft.gate_resolved_patterns.map((patternId) => recordFixOutcome({
      category: topLevelCategoryForGenerator(draft.action_type), scope: 'client', siteId, generatorId: draft.action_type,
      validationRuleId: patternId, outcome: 'success', sourceType: 'runtime-auto',
      problemSignature: patternId,
      symptoms: `Past ${draft.action_type} drafts have hit "${patternId}" and needed a second attempt to fix it.`,
      rootCause: rootCauseForPattern(patternId),
      affectedPattern: `${draft.action_type} generation output matching Quality Gate pattern "${patternId}" (${categoryForPattern(patternId)}).`,
      fixStrategy: `Avoid "${patternId}" on the first attempt` +
        `${rootCauseForPattern(patternId) ? ` — ${rootCauseForPattern(patternId)}` : ''}.`,
    }).catch((err) => console.error(`[action-center] failed to confirm auto-fix memory for draft ${draft.id}/${patternId}:`, err.message))));
  }

  // A human editing a draft from a generator that already has a trusted,
  // auto-appliable memory behind it (execution_permission='auto') is a real
  // signal that memory may no longer hold — this app can't semantically
  // prove the edit undid THAT specific memory's effect, so this is
  // deliberately a coarser, honestly-described signal ("humans keep editing
  // this generator's output despite an active auto rule"), recorded as a
  // failed reuse (recordFixOutcome's memoryRefId + outcome:'failure' path).
  // Two such overrides in a row flips the memory to 'flagged_for_review'
  // (see agent-memory.js's recordReuseOutcome) instead of it silently
  // continuing to auto-apply unchanged.
  if (humanEdited) {
    const activeMemories = await getActiveAutoMemories(draft.action_type, siteId).catch(() => []);
    await Promise.all(activeMemories.map((m) => recordFixOutcome({
      memoryRefId: m.id, outcome: 'failure', generatorId: draft.action_type, siteId, agentId: 'human-edit-override',
    }).catch((err) => console.error(`[action-center] failed to record override for memory ${m.id}:`, err.message))));
  }

}

// The client's "Approve": records the approval and NOTHING else. It runs the same Quality Gate and the same human-approval step as
// approveAndPublishDraft, but it does not push a branch and does not open a pull request: the day's approved drafts are put on
// one branch, as one commit, and sent as one PR only when the client then says "yes, open the PR" (shipApprovedDrafts). A draft
// still at draft/edited is submitted first, so one press is enough. Dependencies are injectable so this is tested without a database.
export async function approveDraftOnly(siteId, draftId, { userId, renderMode } = {}, {
  getDraftFn = getDraft, submitFn = submitDraftForApproval, validateFn = validateDraft, approveFn = approveDraft,
} = {}) {
  const current = await getDraftFn(siteId, draftId);
  if (!current) throw httpError(404, 'Draft not found');
  if (current.status === 'draft' || current.status === 'edited') {
    if (!(await submitFn(siteId, draftId))) throw httpError(404, 'This draft is not in a state that can be approved');
  }
  const { draft } = await validateFn(siteId, draftId, { renderMode, afterQualityGate: recordApprovalLearning });
  const approved = await approveFn(siteId, draft.id, userId);
  if (!approved) throw httpError(404, 'Draft not found, or not submitted for approval');
  return approved;
}

export async function approveAndPublishDraft(siteId, draftId, { userId, renderMode, deferPr = false } = {}) {
  const { draft, site, resolved } = await validateDraft(siteId, draftId, { renderMode, afterQualityGate: recordApprovalLearning });
  const approvedDraft = await approveDraft(siteId, draft.id, userId);
  if (!approvedDraft) throw httpError(404, 'Draft not found, or not submitted for approval');
  if (!resolved) return approvedDraft;

  // Terminal-state gate (universal insertion engine, see
  // insertion-engine.js's buildUnresolvedInsertionFailure): markDraftBranchPushed
  // and mergeToStage below are only ever reached when applyResult.ok is
  // true, i.e. when every marker the draft needed was genuinely resolved
  // and spliced — a draft that came back unresolved (applyResult.reason ===
  // 'no-confident-insertion-point', or any other apply failure) always
  // returns here instead, never proceeds to a PR. This branch, and the
  // GitHub push/PR calls implementer.apply()/mergeToStage() make internally,
  // have no automated test coverage — this repo has no convention for
  // mocking GitHub network calls (no supertest/nock/sinon, no
  // server/routes/*.test.js), so that gap predates this feature and applies
  // equally to every implementer. The PURE per-field failure-shape logic
  // this gate depends on (buildUnresolvedInsertionFailure) is unit-tested in
  // server/implementers/lib/insertion-engine.test.js.
  const { implementer, implementerId } = resolved;
  const applyResult = await implementer.apply(site, approvedDraft, { renderModeOverride: renderMode });
  if (!applyResult.ok) {
    const renderModeInfo = applyResult.reason === 'render-mode-uncertain'
      ? { reason: applyResult.error, confidence: applyResult.confidence, suggestedMode: applyResult.suggestedMode }
      : null;
    await recordApplyFailure(siteId, approvedDraft.id, applyResult.error, renderModeInfo);
    if (applyResult.reason === 'render-mode-uncertain') {
      // approveDraft() above already flipped this draft's real status to
      // 'approved' before implementer.apply() hit this — unlike the
      // earlier preview() check (which fires while still
      // submitted_for_approval), a retry against this exact draft can no
      // longer re-run approveDraft(). Including the real current status
      // lets the caller refresh instead of retrying against a state that's
      // no longer true.
      throw httpError(422, applyResult.error, {
        reason: applyResult.reason, confidence: applyResult.confidence, suggestedMode: applyResult.suggestedMode,
        draftStatus: approvedDraft.status,
      });
    }
    // The row only keeps the message text; the implementer's structured reason
    // is what a caller can act on without re-reading English, so it rides along
    // on the returned draft (not persisted — there is no column for it).
    const failedRow = await getDraft(siteId, approvedDraft.id);
    return failedRow ? { ...failedRow, apply_reason: applyResult.reason ?? null } : failedRow;
  }
  const branchPushedDraft = await markDraftBranchPushed(siteId, approvedDraft.id, {
    branchName: applyResult.branchName, implementerId, renderMode: applyResult.renderMode, appliedFiles: applyResult.appliedFiles,
    // CMS-path adapters return a document id instead of a branch name.
    cmsDocumentId: applyResult.cmsDocumentId ?? null, cmsReviewUrl: applyResult.cmsReviewUrl ?? null,
  });

  // deferPr: this draft is part of a batch run (github-ops.js's
  // beginBatchPush is already active for its branch) — its commit was
  // created but the branch ref deliberately hasn't moved yet, so GitHub
  // would 422 a PR-open attempt right now ("No commits between X and Y").
  // The caller (executeSafeFixes/auto-remediation's loop) opens exactly ONE
  // PR for the whole batch, once, via finalizeBatchPr below, after the
  // batch's one real push lands. Leaves the draft at 'branch_pushed' — the
  // same intermediate state the "Open PR" button already recovers from
  // manually (openDraftPr), so this is not a new draft state, just a new,
  // deliberate way to reach it.
  if (deferPr || typeof implementer.mergeToStage !== 'function') return branchPushedDraft;

  const prResult = await implementer.mergeToStage(site, branchPushedDraft);
  if (!prResult.ok) {
    await recordMergeFailure(siteId, branchPushedDraft.id, prResult.error);
    return getDraft(siteId, branchPushedDraft.id);
  }
  // CMS path: there is no PR to open, and no merge for a human to click.
  // The change is a real draft document in the CMS, already written and
  // read-back-verified by apply(); what's left is a person publishing it.
  // 'awaiting_publish' is that wait — deliberately NOT 'pr_opened', which
  // would send the hourly PR poller (checkDraftPrStatus) hunting for a GitHub
  // pull request that does not exist, and NOT left at 'branch_pushed', which
  // the reconciler would reclaim as stalled after IDLE_RECLAIM_HOURS.
  if (prResult.awaitingHumanPublish) {
    return markDraftAwaitingPublish(siteId, branchPushedDraft.id, {
      cmsDocumentId: prResult.cmsDocumentId,
      cmsReviewUrl: prResult.cmsReviewUrl,
    });
  }
  return markDraftPrOpened(siteId, branchPushedDraft.id, {
    prNumber: prResult.prNumber, prUrl: prResult.prUrl,
    rollbackSnapshot: prResult.previousContent != null ? { filePath: prResult.filePath, content: prResult.previousContent } : null,
  });
}

// Wraps approveAndPublishDraft for the two UNATTENDED auto-ship paths —
// auto-remediation.js's shipDraftForRecommendation and this file's own
// shipRecommendation (execution-engine). Never used for a human clicking
// Approve in DraftModal.jsx, which must see the failure and be able to
// edit/retry, not have its draft vanish out from under it.
//
// approveAndPublishDraft can throw AFTER submitDraftForApproval already left
// a real, durable draft row at 'submitted_for_approval' — a render-mode-
// uncertain resolution, a failed implementer preview, or a rejected
// rendering-gate check, none of which revert the row. getDraftedFindingIds()
// then treats that row as "already handled" forever (status != 'abandoned'
// AND apply_error IS NULL both hold for it), which permanently hides the
// underlying recommendation from every future unattended pass — the exact
// same strand-and-hide shape the duplicate-paragraph Quality Gate bug had
// (see generators/lib/duplicate-content-guard.js), just triggered by a
// different failure point inside this same function (confirmed live,
// 2026-08-25: 31 real drafts stuck this way on site #1, across
// broken-link-fix/alt-text/schema-repair/analytics-install). Abandoning the
// draft here on failure is what makes getDraftedFindingIds() correctly stop
// counting it, so the next scheduled run can actually retry the
// recommendation instead of silently never seeing it again.
export async function approveAndPublishDraftUnattended(siteId, draftId, opts, {
  approveFn = approveAndPublishDraft,
  abandonFn = markDraftAbandoned,
} = {}) {
  try {
    return await approveFn(siteId, draftId, opts);
  } catch (err) {
    await abandonFn(siteId, draftId, `Auto-ship failed: ${String(err.message || err).slice(0, 500)}`, null).catch((abandonErr) => {
      console.error(`[action-center] could not abandon draft ${draftId} after unattended ship failure:`, abandonErr.message);
    });
    // "This page already links to every suggested target" is an ANSWER, not a failure: the work is done. Thrown as a plain error it was counted as a
    // failure, left the recommendation open, and the same page was drafted again on the next pass (zunkireelabs-web, 2026-12-01: 7 attempts in 30
    // hours). Marked as an already-resolved refusal, the caller closes the recommendation and it never counts against the generator.
    if (err?.reason === 'already-linked' || /already links to every suggested target/i.test(String(err?.message || ''))) {
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { refusal: true, alreadyResolved: true, userFacing: true, status: 422, reason: 'already-linked' });
    }
    throw err;
  }
}

// Phase 4 M3 — the Execution Engine. Drives the exact same
// generateDraft -> submitDraftForApproval -> approveAndPublishDraft chain
// the manual per-draft UI already uses (defined just above), just without a
// human click between each step. Never reimplements draft generation,
// GitHub, or PR logic — same-day approvals already land in one shared batch
// branch/PR via approveAndPublishDraft/github-ops.js, so running N of these
// back to back already produces ONE branch/PR, not N.
//
// Only ever called for risk_tier='safe' recommendations (see
// agents/lib/risk-tiers.js) — manual-tier recommendations (landing pages,
// pricing, nav, etc.) never go through this function; they stay on the
// existing stepped Generate/Submit/Approve UI so a human deliberately
// reviews each step.
// meta-title's own generator always returns 3 candidate titles (never one),
// by design, for a human to pick from in the manual UI — but neither
// shipRecommendation's (below) nor auto-remediation.js's unattended chains
// have a human here to click "Use this" (DraftModal.jsx). Without a
// selection, buildMergeValues (marker-merge.js) refuses to publish at all
// ("No title selected yet"), which meant meta-title could never actually
// auto-ship despite being listed in SAFE_GENERATOR_IDS. Deterministically
// taking the first candidate is safe here specifically because all 3 are
// already equally real, grounded LLM output (same query, same page text) —
// this is an arbitrary pick among validated options, not a fabricated fact,
// so it doesn't cross the same line as guessing a price or rating. Returns
// the updated content, or null if no auto-selection was needed/possible.
export function autoSelectMetaTitle(generatorId, content) {
  if (generatorId !== 'meta-title' || content?.selectedTitle || !content?.titles?.[0]) return null;
  return { ...content, selectedTitle: content.titles[0] };
}

async function shipRecommendation(siteId, rec, { userId, jobId, deferPr = false, batchBranch = null }) {
  const jobRec = await addJobRecommendation(jobId, rec.id);
  // Hoisted out of the try purely so the catch can attribute a failed attempt
  // to the draft it actually failed on (recordAttempt below). Stays null when
  // generateDraft itself is what threw, which is a real and distinct case —
  // the attempt is still recorded, just with no draft to point at.
  let draft = null;
  try {
    draft = await generateDraft(siteId, {
      generatorId: rec.recommendation_type, params: rec.params, source: 'execution-engine', findingId: rec.finding_ids[0],
      findingOrigin: rec.detecting_agents?.[0] || null,
      // See generateDraft's own comment on this flag: this bulk path already
      // runs as a background execution_job, not a click a user waits on
      // synchronously, so it can afford to wait out a same-run Design Agent
      // derivation the way the cron path does instead of refusing a
      // first-of-type item outright.
      waitForDesignAgent: true,
    });
    await updateJobRecommendationStatus(jobRec.id, 'drafted', { draftId: draft.id });
    await setRecommendationExecutionState(rec.id, { executionJobId: jobId, executionStatus: 'drafted' });

    // generateDraft is idempotent on findingId: a prior run (or the manual
    // UI) may have already carried this exact finding's draft past 'draft'/
    // 'edited' — including all the way to 'implemented'. That's not a
    // failure to retry, it's this recommendation already being fully
    // shipped; walking submitDraftForApproval/approveAndPublishDraft again
    // would either no-op (correctly refused, "not in a submittable state")
    // or worse, re-approve/re-publish already-live content. Short-circuit
    // as success instead, and let the stale `recommendations` row close out
    // via its normal getDraftedFindingIds-based reopening rather than
    // retrying it every run.
    // ...but "not submittable" is not one condition, it is three, and
    // collapsing them into "already shipped" reported work as landed that
    // never reached GitHub. A draft stranded at 'approved' by a failed
    // apply() has no branch and no PR; calling that shipped is the one
    // outcome worse than calling it failed. See lib/draft-ship-state.js for
    // the measured case (8 expand-content drafts stuck since 2026-08-28).
    // A 'branch_pushed' draft's commit is live either on the given batch
    // branch, OR — when this call is a single, non-batched ship
    // (approveAndShipRecommendation's deferPr:false path, never wrapped in a
    // beginBatchPush) — on the draft's OWN branch, since a non-batched
    // apply() moves the real ref directly with no overlay involved. Without
    // this, a single-click "approve and ship" resuming a genuinely-pushed
    // draft saw currentBatchBranch: null, was misclassified STRANDED, and was
    // abandoned — discarding real, already-shipped work.
    const liveBranch = deferPr ? batchBranch : draft.branch_name;
    const shipState = draftShipState(draft, { currentBatchBranch: liveBranch });
    if (shipState === SHIP_STATE.HUMAN_OWNED) {
      // A person submitted this and is reviewing it. Never ship it out from
      // under them, and never reset it — just report it honestly and leave it.
      await updateJobRecommendationStatus(jobRec.id, 'failed', { error: `Draft #${draft.id} is awaiting human review ("${draft.status}") — left untouched.` });
      return { ok: false };
    }
    if (shipState === SHIP_STATE.SHIPPED) {
      await updateJobRecommendationStatus(jobRec.id, 'approved', { draftId: draft.id });
      await setRecommendationExecutionState(rec.id, { executionJobId: jobId, executionStatus: 'shipped' });
      return { ok: true, draft, alreadyShipped: true };
    }
    if (shipState === SHIP_STATE.AWAITING_PR) {
      if (!deferPr) {
        // Non-batched single ship: no finalizeBatchPr call is ever coming for
        // this one, so open its PR directly rather than marking it
        // 'submitted' and leaving it waiting on a batch step that will never
        // run — the exact "commit permanently PR-less" outcome this branch
        // exists to avoid, just via a different route for the unbatched path.
        const opened = await openDraftPr(siteId, draft.id);
        await updateJobRecommendationStatus(jobRec.id, 'approved', { draftId: opened.id });
        await setRecommendationExecutionState(rec.id, { executionJobId: jobId, executionStatus: 'shipped' });
        return { ok: true, draft: opened, alreadyShipped: true };
      }
      // Batched: a real commit exists but its PR was never opened. Hand it to
      // the batch's pending list so finalizeBatchPr covers it, instead of
      // declaring it done and leaving the commit permanently PR-less.
      await updateJobRecommendationStatus(jobRec.id, 'submitted', { draftId: draft.id });
      return { ok: true, draft, jobRecId: jobRec.id, pendingPr: deferPr };
    }
    if (shipState === SHIP_STATE.RESUME_APPLY) {
      // Re-run only the step that failed. The content is already generated
      // and Quality-Gated; regenerating would spend another model call to
      // arrive at the same draft.
      const pushed = await pushDraftBranch(siteId, draft.id);
      await updateJobRecommendationStatus(jobRec.id, 'submitted', { draftId: pushed.id });
      return { ok: true, draft: pushed, jobRecId: jobRec.id, pendingPr: deferPr };
    }
    if (shipState === SHIP_STATE.STRANDED) {
      // Never leave a partially-failed draft in a non-terminal status (this
      // repo's own recorded lesson for these paths). Reset it so the next run
      // generates a clean one, and report an honest failure — not a ship.
      await markDraftAbandoned(siteId, draft.id, `Stuck at "${draft.status}" and not resumable — abandoned so a fresh draft can be generated.`, null)
        .catch((err) => console.error(`[action-center] could not abandon unresumable draft ${draft.id}:`, err.message));
      await updateJobRecommendationStatus(jobRec.id, 'failed', { error: `Draft was stuck at "${draft.status}" and has been reset for a fresh attempt.` });
      return { ok: false };
    }

    const autoSelected = autoSelectMetaTitle(rec.recommendation_type, draft.content);
    if (autoSelected) {
      const updated = await updateDraft(siteId, draft.id, { content: autoSelected });
      if (updated) draft.content = updated.content;
    }

    // Page type could not be identified on a site with a rule that depends on it: the strict rules already apply, but a person should look
    // before this goes out. Left exactly as drafted ('draft' status, listed as waiting for approval), reported honestly like a draft a
    // person is already reviewing — never submitted, approved or pushed on a guess.
    if (needsTypeReview(draft.input?.pageClassification, await getSiteById(siteId))) {
      await updateJobRecommendationStatus(jobRec.id, 'failed', { error: `Draft #${draft.id} is left for review: its page type could not be identified, and this site has rules that depend on it.` });
      return { ok: false, heldForReview: true };
    }

    const submitted = await submitDraftForApproval(siteId, draft.id);
    if (!submitted) throw new Error('Draft was not in a submittable state');
    await updateJobRecommendationStatus(jobRec.id, 'submitted', { draftId: draft.id });

    const approved = await approveAndPublishDraftUnattended(siteId, draft.id, { userId, deferPr });
    if (!approved.branch_name) throw new Error(approved.apply_error || 'Approved but no branch was pushed');

    if (deferPr) {
      // PR isn't open yet — this draft is left at 'branch_pushed', part of
      // a shared batch the caller finalizes ONCE after the whole run (see
      // finalizeBatchPr below) instead of every item opening its own PR
      // here. Job-rec status stays at 'submitted' (the closest existing
      // value — no 'branch_pushed' status exists for this column) and
      // recommendation execution_status is left unset until finalize
      // confirms a real PR, rather than marking either 'shipped' early.
      return { ok: true, draft: approved, pendingPr: true, jobRecId: jobRec.id };
    }

    await updateJobRecommendationStatus(jobRec.id, 'approved', { draftId: draft.id });
    await setRecommendationExecutionState(rec.id, { executionJobId: jobId, executionStatus: 'shipped' });
    return { ok: true, draft: approved };
  } catch (e) {
    // The generic "Execution failed" fallback used to discard safeMessage's
    // own correlation id, so a real failure here was only ever recoverable
    // by grepping live container logs for the right timestamp — no id, no
    // way to find it after the fact. Appending "(ref: <id>)" to the
    // PERSISTED text (never shown as the primary message, just a suffix)
    // makes `grep "internal-error:<id>"` on the server logs the actual next
    // step, instead of a manual scan through everything logged that day.
    let message;
    if (e.userFacing) {
      message = e.message;
    } else {
      const sanitized = sanitizeForCustomer(e.message);
      if (sanitized != null) {
        message = sanitized;
      } else {
        // Destructured to non-"dot message"-named locals deliberately:
        // unlike e dot message above, this value is never raw exception
        // text — safeMessage() always returns the caller-supplied fallback
        // string ('Execution failed'), never the caught error's own text
        // (the real detail only ever reaches logInternal's console log).
        // check-error-leaks.js's regex net can't see that distinction; it
        // matches any interpolated "dot message" property access by name,
        // so this is renamed to avoid colliding with a pattern that exists
        // to catch genuinely raw error-text leaks.
        const { message: safeFallback, id: safeId } = safeMessage('action-center.executeRecommendation', e, 'Execution failed');
        message = `${safeFallback} (ref: ${safeId})`;
      }
    }
    await updateJobRecommendationStatus(jobRec.id, 'failed', { error: message });
    await setRecommendationExecutionState(rec.id, { executionJobId: jobId, executionStatus: 'failed' });
    await appendJobLog(jobId, `Recommendation #${rec.id} (${rec.recommendation_type} @ "${rec.page || '(site-wide)'}") failed: ${message}`);
    // Record the attempt where it happened, with the reason that actually
    // caused it. Everything downstream — the card's "tried 3 times, last
    // failure was X", the reconciler's decision to block or close, the
    // eventual convergence cap — reads this instead of re-deriving a verdict
    // from prose written for a human. Best-effort: an attempt row failing to
    // write must never turn a recoverable ship failure into an unhandled one.
    await recordAttempt(siteId, {
      recommendationId: rec.id,
      findingId: rec.finding_ids?.[0] ?? null,
      draftId: draft?.id ?? null,
      outcome: 'failed',
      reason: message,
    }).catch((err) => console.error(`[action-center] could not record attempt for rec ${rec.id}:`, err.message));
    // A generator that proves the recommendation's premise is already false
    // (schema.js/canonical.js: the page already has what was being added)
    // marks its refusal `stale`. auto-remediation.js closes the row on that
    // signal; this path didn't, so the same recommendation stayed open and
    // failed again on every Ship.
    if (e?.stale === true) {
      await closeRecommendation(rec.id).catch((err) => console.error(`[action-center] could not close stale rec ${rec.id}:`, err.message));
    }
    // Same block-on-NEEDS_HUMAN decision action-center-reconciler.js's
    // classifyUnrecordedFailures makes for a failure it discovers — but that
    // pass only ever looks at drafts with NO recommendation_attempts row yet,
    // and the attempt was just recorded, right above, unconditionally. That
    // is deliberate there (its own comment: avoid a duplicate-decision on the
    // same data) but means a NEEDS_HUMAN classification recorded THIS way —
    // the common case, not the reconciler's gap-filling case — never gets
    // blocked at all otherwise, and stays open to be re-attempted on the
    // normal schedule. Confirmed live, 2026-09-09: a missing-GitHub-PAT
    // recommendation reached 19 failed attempts over 6 days before a rare
    // gap let the reconciler's pass finally catch and block it. Blocking here
    // — the moment the classification is known, not after N more retries —
    // is what NEEDS_HUMAN's own contract already promises everywhere else.
    if (!rec.blocked_reason) {
      const { retryPolicy, summary } = classifyAbandonReason(message);
      if (retryPolicy === RETRY_POLICY.NEEDS_HUMAN) {
        await blockRecommendation(rec.id, summary).catch((err) => console.error(`[action-center] could not block rec ${rec.id}:`, err.message));
      }
    }
    return { ok: false, error: message };
  }
}

// Finalizes a batch run's worth of drafts left at 'branch_pushed' by
// shipRecommendation's deferPr mode: pushes every commit accumulated since
// the caller's own beginBatchPush as ONE ref update (github-ops.js's
// endBatchPush — the one real GitHub push, and therefore the one Vercel
// preview build, for the whole run), then opens exactly ONE PR for the
// batch (reusing openDraftPr, the same "finish a branch_pushed draft"
// path the manual retry button already uses) and marks every OTHER draft
// in the batch 'pr_opened' with that same PR — instead of each draft
// pushing and opening its own PR immediately.
//
// `draftIds` must all share the SAME batch branch (guaranteed by the
// caller's own beginBatchPush(branchName) call). On failure, nothing here
// updates any draft/recommendation row — the caller (which knows its own
// job-rec/execution-state bookkeeping shape) is responsible for reverting
// every id in `draftIds` to a real failure state, exactly the same
// strand-and-hide concern approveAndPublishDraftUnattended's own doc
// comment describes: a 'branch_pushed' draft nobody ever finalizes would
// otherwise permanently hide its recommendation from future runs.
// dpOpenDraftPr/dpMarkDraftPrOpened/dpOpenPrForBranch: injectable, same DI
// convention as approveAndPublishDraftUnattended just above — lets this
// function's own decision (which of the two PR-opening paths to take, and
// what happens on each failure) be tested directly against real, small fakes
// instead of module-mocking action-center.js's own huge import graph (which
// breaks under --experimental-test-module-mocks the same way documented
// elsewhere in this repo — see action-center-batch-pr-finalize.test.js).
export async function finalizeBatchPr(site, branchName, draftIds, {
  dpOpenDraftPr = openDraftPr,
  dpMarkDraftPrOpened = markDraftPrOpened,
  dpOpenPrForBranch = openPrForBranch,
  dpEndBatchPush = endBatchPush,
  // The autonomous passes hold the PR until the day's delivery time (worker-session.js deliveryHeld): the work is pushed to the day's batch branch (one commit, squashed
  // across passes) and the pull request is opened by the 16:00 delivery step, so a client never sees a PR, or a trail of commits, building up during the day.
  // 2026-12-01: the PUSH is held too, not only the PR. Before the delivery time the staged files are saved to batch_staging instead of pushed (github-ops.js endBatchPush {hold}),
  // and the delivery (lib/batch-pr-recovery.js) pushes the one commit, then opens the PR.
  holdPr = false,
} = {}) {
  const pushResult = await dpEndBatchPush(site, branchName, { hold: holdPr });
  if (!pushResult.ok) return { ok: false, error: pushResult.error, rateLimited: pushResult.rateLimited === true };
  if (pushResult.pushed === 0) {
    return { ok: true, pushed: 0, prNumber: null, prUrl: null };
  }
  if (holdPr) return { ok: true, pushed: pushResult.pushed, prNumber: null, prUrl: null, held: true };
  try {
    let prNumber; let prUrl;
    if (draftIds.length > 0) {
      const first = await dpOpenDraftPr(site.id, draftIds[0]);
      prNumber = first.pr_number;
      prUrl = first.pr_url;
      for (const id of draftIds.slice(1)) {
        await dpMarkDraftPrOpened(site.id, id, { prNumber, prUrl, rollbackSnapshot: null });
      }
    } else {
      // Real commits landed on this batch branch with no `drafts` row behind
      // ANY of them — the shape a content-repair-only day produces (its
      // file-edits are queued and pushed straight from
      // server/lib/shipping-queue-drain.js, never through the drafts table
      // at all; see store/shipping-queue.js). Before this branch existed,
      // `draftIds.length === 0` short-circuited above and returned
      // prUrl: null even though pushResult.pushed was > 0 — a real pushed
      // branch with no PR, exactly the stranded shape
      // lib/batch-pr-recovery.js exists to recover FROM, created here
      // instead of by an outage. Opened generically, the same way
      // repair-site-content-live.js used to open its own separate PR before
      // it was routed through the shared queue.
      const pr = await dpOpenPrForBranch(site, null, branchName);
      if (!pr.ok) throw Object.assign(new Error(pr.error || 'Batch PR could not be opened'), { rateLimited: pr.rateLimited === true });
      prNumber = pr.prNumber;
      prUrl = pr.prUrl;
    }
    return { ok: true, pushed: pushResult.pushed, prNumber, prUrl };
  } catch (err) {
    // Both failure paths out of this function report `rateLimited`, so the
    // batch's caller can decide between "leave these re-attemptable" and
    // "abandon them" on evidence rather than on the error string.
    return { ok: false, error: err.message, rateLimited: err.rateLimited === true };
  }
}

// How many safe-tier recommendations one manual "Execute Today's Safe Fixes"
// click ships. THE one definition — the Action Center UI reads it back off
// /action-center/execution-stats/today rather than keeping its own copy, and
// sends no limit of its own, so the number on the button and the number the
// server actually ships cannot disagree. (Before this, 15 was written once
// here and three more times in ActionCenter.jsx.)
//
// Raised from 15 to 30, then to 60 on request (to match
// DRAFT_BULK_APPROVE_LIMIT below, so the two bulk-ship caps in this file
// don't drift apart with no reason). What actually bounds risk here is
// per-item and unchanged by the count: only 'safe'-tier generators are
// eligible (agents/lib/risk-tiers.js), the Quality Gate runs inside
// generateDraft with a bounded regeneration attempt, approveAndPublishDraft
// re-validates before the PR opens, every item lands on ONE shared branch/PR
// a human still has to merge, and a failure on one item never stops the rest.
// So the batch size changes throughput, not what can reach a repo.
//
// What it DOES change is wall-clock: 60 items each doing an LLM draft plus a
// GitHub push can outrun the browser's own 5-minute fetch ceiling
// (web/src/api.js's REQUEST_TIMEOUT_MS) on a slow run. The server finishes
// the job either way, so the client recovers via
// /action-center/execution-jobs/latest below rather than reporting a failure
// that didn't happen — without that, raising this number would have made
// failed items LESS visible, not more.
export const SAFE_FIX_BATCH_LIMIT = 60;

// Ceiling on ONE item inside runSafeFixesJob's loop below, mirroring
// orchestrator.js's runAgentWithTimeout (added for the daily agent battery,
// commit 57150ae) for the same reason: without it, one stuck item — a
// design-agent wait that never returns, a GitHub retry loop that never gives
// up — blocks every item behind it in the batch indefinitely, not just the
// 15-minute DESIGN_AGENT_WAIT_MS a *well-behaved* first-of-type item costs.
// Set comfortably above that 15-minute figure (plus LLM + git overhead) so
// it only ever fires on a genuine hang, never on the wait it's specifically
// there to let happen. A timed-out item is recorded as a normal shipping
// failure (same shape as any other `result.ok === false`) so it doesn't
// abort the rest of the batch — just like a real per-item error today.
const SAFE_FIX_ITEM_TIMEOUT_MS = 20 * 60 * 1000;

function shipRecommendationWithTimeout(siteId, rec, opts, { timeoutMs = SAFE_FIX_ITEM_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      console.error(`[action-center] shipRecommendation for #${rec.id} exceeded ${timeoutMs}ms — marking failed for this run, not waiting further.`);
      resolve({ ok: false, error: 'This item took too long to ship and was skipped for this run — it remains open for the next run.' });
    }, timeoutMs);
    shipRecommendation(siteId, rec, opts).then(
      (out) => { if (settled) return; settled = true; clearTimeout(timer); resolve(out); },
      (err) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ ok: false, error: err.message || 'Shipping failed' }); }
    );
  });
}

// Fast half of "Execute Today's Safe Fixes": selects candidates, applies the
// drafted/pacing/convergence filters, and opens the execution_jobs row —
// every step here is DB reads plus one insert, never an LLM call or a git
// push, so it comfortably finishes inside an HTTP request. Split out from
// the (slow) shipping loop in runSafeFixesJob below so the route can respond
// with a real job id the instant selection is done, instead of the browser
// blocking on the whole batch — see the route handler's own comment.
export async function prepareSafeFixesJob(siteId, { userId, limit = SAFE_FIX_BATCH_LIMIT, scope } = {}) {
  // Over-fetch, THEN trim, then take `limit`. Selecting exactly `limit` rows
  // first and pacing them afterwards means every held item silently consumes
  // a slot: a site whose top 60 contain 28 blog-outline candidates would ship
  // 33 fixes instead of 60, and the operator would see only that fewer things
  // shipped. auto-remediation.js applies both rules BEFORE its daily budget
  // for exactly this reason. 4x covers a batch that is overwhelmingly one
  // paced generator while keeping the query bounded.
  const [rawSelectedAll, site, pendingDraftFilePaths, draftedFindingIds, protectedPages] = await Promise.all([
    listOpenSafeRecommendations(siteId, limit * 4),
    getSiteById(siteId),
    getPendingDraftFilePaths(siteId),
    getDraftedFindingIds(siteId),
    getProtectedPageSet(siteId),
  ]);
  // This bulk path is a selector the unattended rules must also bind: a
  // title/canonical/redirect/content change on a page that earns clicks is
  // held for a person, same as in auto-remediation.js (protected-pages.js).
  // `scope` is the page the button was clicked on ('fixes' = Action Center,
  // 'content' = Content page; absent = both, as before). Without it the
  // Action Center's "Fix 37 automatically" selected 47 — the extra 10 were
  // content items (blog outlines, expansions) shown only on the Content page.
  const rawSelected = rawSelectedAll.filter((r) => inDraftScope(r.recommendation_type, scope) && !isProtectedChange(r, protectedPages));
  const job = await createExecutionJob(siteId, { trigger: 'bulk', requestedBy: userId });

  // Same exclusion auto-remediation.js's unattended path already applies
  // (its own `rows.filter` a few lines below its listOpenRecommendations
  // call) and getRecommendations already applies for the Recs list display
  // (recommendation-coordinator.js) — this bulk path was the one place that
  // never did. Real incident, 2026-09-03: listOpenSafeRecommendations has no
  // idea a recommendation's finding was already drafted (on ANY day, not
  // just today — a merged fix from a week ago counts too), so every one of
  // these kept re-entering the eligible pool and consuming a slot in the
  // 60-item budget purely to be recognized as `alreadyShipped` at ship time
  // and no-op — one real run drafted 4 genuinely new fixes and spent the
  // other 44 of its 60 slots re-confirming already-merged work instead of
  // reaching more of the real backlog. shipRecommendation's alreadyShipped
  // short-circuit stays as the correctness backstop (a finding drafted
  // between this filter and that check, e.g. by a concurrent run, must
  // still resolve safely) — this filter is what makes the 60-slot budget
  // actually go to 60 pieces of NEW work on the common day, not a backstop
  // replacement.
  const selected = rawSelected.filter((r) => r.finding_ids.every((fid) => !draftedFindingIds.has(fid)));
  const alreadyDraftedCount = rawSelected.length - selected.length;
  if (alreadyDraftedCount > 0) {
    await appendJobLog(job.id, `${alreadyDraftedCount} candidate(s) already have a drafted/shipped finding — excluded before pacing.`);
  }

  // The same two candidate rules the unattended path applies (ship-pacing.js).
  // Both were missing here, and this is the path that actually carries the
  // volume: three bulk runs on 2026-09-01 drafted 61 blog-outlines and opened
  // one PR with 42 net-new blog posts, while the cron path beside it was
  // correctly taking one per run. Clicking "Execute Safe Fixes" is a request
  // to ship a batch of FIXES — it was never a decision to publish that much
  // net-new content at once, nor to re-attempt findings that have already
  // failed the same way three times.
  //
  // Held items are logged to the job, not silently dropped, so the operator
  // can see exactly what was deferred and why — the same discipline the
  // daily budget's own truncation already follows.
  const { paced, notes: pacingNotes } = await applyPacing(site, selected);
  const { converged, notes: convergenceNotes } = await applyConvergenceCap(site, paced);
  for (const note of [...pacingNotes, ...convergenceNotes]) await appendJobLog(job.id, note);
  // `limit` is applied last, so it bounds what actually SHIPS rather than what
  // was merely considered.
  const recs = converged.slice(0, limit);

  if (recs.length === 0) {
    return { job: await finishExecutionJob(job.id, { status: 'completed' }), recs: [], pendingDraftFilePaths, site };
  }
  const heldCount = Math.min(selected.length, limit) - recs.length;
  await appendJobLog(job.id, `Selected ${recs.length} safe recommendation(s) for execution${heldCount > 0 ? ` (${heldCount} held by pacing/convergence rules)` : ''}.`);

  // Batch the git push: every item below runs with deferPr, so its commit
  // is created but the branch ref doesn't move and no PR opens per item —
  // see github-ops.js's beginBatchPush for why (up to SAFE_FIX_BATCH_LIMIT
  // items used to mean up to that many separate pushes, each its own
  // Vercel preview build, on the same PR). finalizeBatchPr below does the
  // one real push + one PR open, once, after the loop.
  const branchName = batchBranchName(site);
  beginBatchPush(site, branchName);

  return { job, recs, pendingDraftFilePaths, site, branchName };
}

// Slow half of "Execute Today's Safe Fixes": ships every candidate
// prepareSafeFixesJob selected, under the job it already opened. Takes
// `prepared` (that function's return value) rather than re-deriving
// anything, so the route can call prepare → respond → run in the background
// without the shipping loop re-running selection a second time.
export async function runSafeFixesJob({ job, recs, pendingDraftFilePaths, site, branchName }) {
  if (recs.length === 0) return { job, shipped: 0, failed: 0 };

  const siteId = site.id;
  let lastSuccess = null;
  let shipped = 0;
  let failed = 0;
  const pending = []; // { draftId, jobRecId, recId }
  for (const rec of recs) {
    // Same rate-limit pre-check as auto-remediation.js's identical loop —
    // this PR explicitly unified the sibling pacing/convergence rules between
    // both ship paths on the grounds that THIS bulk path is where the real
    // volume is, so it needs this stop just as much. Without it, "Execute
    // Today's Safe Fixes" keeps spending a generateDraft LLM call per item
    // and retrying through githubRequest's own backoff on each one, all the
    // way down a 60-item batch, instead of stopping after the first item that
    // proves the budget is gone.
    if (getLastKnownRateLimit(site).low) {
      await appendJobLog(job.id, `GitHub API budget under the ${RATE_LIMIT_RESERVE}-request reserve — stopping before starting more work. ${recs.length - shipped - failed} item(s) left untouched; they will be re-attempted next run.`);
      break;
    }
    // Same file-level guard as auto-remediation.js's autonomous path (see
    // getPendingDraftFilePaths' comment, store/drafts.js): skip a
    // recommendation targeting a file that already has an earlier draft
    // sitting on a still-open, unmerged Action Center PR, rather than
    // silently regenerating and clobbering/reverting it.
    if (pendingDraftFilePaths.has(resolveFile(site, rec.page))) {
      const jobRec = await addJobRecommendation(job.id, rec.id);
      await updateJobRecommendationStatus(jobRec.id, 'failed', { error: 'This page already has a pending draft on an unmerged PR — resolve that PR before shipping another change to it.' });
      await appendJobLog(job.id, `Recommendation #${rec.id} (${rec.recommendation_type} @ "${rec.page || '(site-wide)'}") skipped: already has a pending draft on an unmerged PR.`);
      failed++;
      continue;
    }
    const result = await shipRecommendationWithTimeout(siteId, rec, { userId: job.requested_by, jobId: job.id, deferPr: true, batchBranch: branchName });
    if (result.ok) {
      shipped++;
      lastSuccess = result.draft;
      if (result.pendingPr) pending.push({ draftId: result.draft.id, jobRecId: result.jobRecId, recId: rec.id });
    } else {
      failed++;
    }
  }

  const finalization = await finalizeBatchPr(site, branchName, pending.map((p) => p.draftId));
  if (!finalization.ok) {
    // Nothing in `pending` actually reached a real PR — revert every one of
    // them from the optimistic 'submitted' job-rec status to a real
    // failure, so this isn't silently reported as shipped work that never
    // landed (the same strand-and-hide risk finalizeBatchPr's own comment
    // describes).
    // Transient failures must not be terminal here either. This is the path
    // that actually lost work on 2026-09-01: one exhausted GitHub budget
    // abandoned 54 Quality-Gate-passed drafts in this single call. Same
    // disposition as auto-remediation.js's batch finalize — recordMergeFailure
    // records the error WITHOUT changing status, and an unresolved apply_error
    // already reopens the finding, so the work is re-attemptable instead of
    // destroyed. Nothing is misreported as shipped either way: the job-rec
    // status still reverts to 'failed' and the counts still move.
    const transient = finalization.rateLimited === true;
    await appendJobLog(job.id, `Batch push/PR failed for ${branchName}: ${finalization.error} — ${pending.length} item(s) ${transient ? 'left re-attemptable (transient)' : 'reverted to failed'}.`);
    await Promise.all(pending.map(async (p) => {
      await updateJobRecommendationStatus(p.jobRecId, 'failed', { error: finalization.error });
      await setRecommendationExecutionState(p.recId, { executionJobId: job.id, executionStatus: 'failed' });
      const record = transient
        ? recordMergeFailure(siteId, p.draftId, finalization.error)
        : markDraftAbandoned(siteId, p.draftId, `Batch push/PR failed: ${finalization.error}`, null);
      await record.catch((err) => {
        console.error(`[action-center] could not ${transient ? 'mark retryable' : 'abandon'} draft ${p.draftId} after batch push/PR failure:`, err.message);
      });
    }));
    shipped -= pending.length;
    failed += pending.length;
  } else if (pending.length > 0) {
    await Promise.all(pending.map(async (p) => {
      await updateJobRecommendationStatus(p.jobRecId, 'approved', { draftId: p.draftId });
      await setRecommendationExecutionState(p.recId, { executionJobId: job.id, executionStatus: 'shipped' });
    }));
    await appendJobLog(job.id, `Batch pushed and PR opened: ${finalization.prUrl} (${finalization.pushed} commit(s)).`);
  } else if (finalization.prUrl) {
    // Nothing from THIS run reached the branch, but finalize still pushed
    // commits already waiting on it (e.g. content-repair queue items) and
    // opened a PR for them. That PR is real and must not be stranded — but it
    // is not this run's work, so it is logged and NOT recorded on the job.
    // Recording it made the UI report "one PR opened" for a run that shipped
    // nothing (2026-11-23: run stopped on the GitHub budget before item 1,
    // banner linked an unrelated 2-file PR).
    await appendJobLog(job.id, `No item from this run was shipped. ${finalization.pushed} commit(s) already waiting on ${branchName} from earlier work were pushed as ${finalization.prUrl} — not part of this run.`);
  }

  const ownPr = pending.length > 0 && finalization.ok;
  const finishedJob = await finishExecutionJob(job.id, {
    status: shipped > 0 ? 'completed' : 'failed',
    branchName: ownPr ? branchName : lastSuccess?.branch_name,
    prNumber: ownPr ? finalization.prNumber : lastSuccess?.pr_number,
    prUrl: ownPr ? finalization.prUrl : lastSuccess?.pr_url,
  });
  return { job: finishedJob, shipped, failed };
}

// "Execute Today's Safe Fixes" — picks up to `limit` open, safe-tier
// recommendations not already claimed by another job, ships each one via
// the chain above under ONE execution_jobs row. A failure on one item
// doesn't stop the rest; the job's final branch/PR reflect whatever the
// last successful item produced (they all share the same batch branch/PR).
// Runs prepare then run back-to-back and awaits both, so any caller other
// than the HTTP route (tests, a future MCP tool) still gets today's
// synchronous behavior — only the route itself needs the split, to respond
// with a job id before the shipping loop finishes (see its own comment).
export async function executeSafeFixes(siteId, opts) {
  return runSafeFixesJob(await prepareSafeFixesJob(siteId, opts));
}

// How many pending drafts one manual "Approve All Pending" click ships in a
// single batch push/PR. Mirrors SAFE_FIX_BATCH_LIMIT above, but for the
// draft-based path used by content generators (e.g. blog-outline) that
// aren't 'safe'-tier recommendations and so never go through
// executeSafeFixes — before this, approving several of them one at a time
// meant one real push (and one Vercel preview build) per draft, with each
// new push racing the previous build and usually cancelling it.
export const DRAFT_BULK_APPROVE_LIMIT = 60;

// "Approve All Pending" — ships every draft currently awaiting approval for
// this site (up to `limit`) under ONE batch branch/push/PR, the same
// beginBatchPush/deferPr/finalizeBatchPr pattern executeSafeFixes uses above.
// Drafts have no recommendation_id to hang execution_job_recommendations rows
// off of (that column is NOT NULL, see migration 078_execution_jobs.sql), so
// this keeps only the execution_jobs row itself for the audit trail and logs
// per-draft outcomes via appendJobLog instead of per-item job-rec rows.
export async function bulkApproveDrafts(siteId, { userId, limit = DRAFT_BULK_APPROVE_LIMIT, scope } = {}) {
  const [allPending, site] = await Promise.all([
    listDrafts(siteId, { status: 'submitted_for_approval' }),
    getSiteById(siteId),
  ]);
  const drafts = allPending.filter((d) => inDraftScope(d.action_type, scope));
  const targeted = drafts.slice(0, limit);
  const job = await createExecutionJob(siteId, { trigger: 'bulk-drafts', requestedBy: userId });
  if (targeted.length === 0) {
    return { job: await finishExecutionJob(job.id, { status: 'completed' }), shipped: 0, failed: 0 };
  }
  await appendJobLog(job.id, `Selected ${targeted.length} pending draft(s) for bulk approval.`);

  // Batch the git push — see executeSafeFixes' own comment on beginBatchPush
  // above for why: every item below runs with deferPr, so its commit is
  // created but the branch ref doesn't move and no PR opens per item.
  const branchName = batchBranchName(site);
  beginBatchPush(site, branchName);

  let shipped = 0;
  let failed = 0;
  const pendingIds = [];
  for (const draft of targeted) {
    try {
      const result = await approveAndPublishDraft(siteId, draft.id, { userId, deferPr: true });
      if (result?.status === 'branch_pushed') {
        pendingIds.push(draft.id);
        shipped++;
      } else {
        // Approved but didn't reach branch_pushed (e.g. no repo configured,
        // or an apply failure that returned rather than threw) — nothing to
        // include in this batch's push.
        failed++;
        await appendJobLog(job.id, `Draft #${draft.id} (${draft.action_type}) did not reach branch_pushed (status: ${result?.status}) — skipped from batch push.`);
      }
    } catch (err) {
      failed++;
      // Same sanitize-before-log convention as shipRecommendation's own
      // catch above (this file, ~line 965) — approveAndPublishDraft's errors
      // are user-facing httpErrors already carrying a safe .message, but a
      // non-httpError (e.g. a network failure inside implementer.apply())
      // would otherwise leak its raw text into this job log, which the
      // Action Center UI surfaces directly.
      const message = err.userFacing ? err.message : (sanitizeForCustomer(err.message) ?? safeMessage('action-center.bulkApproveDrafts', err, 'Approval failed').message);
      await appendJobLog(job.id, `Draft #${draft.id} (${draft.action_type}) failed: ${message}`);
    }
  }

  const finalization = await finalizeBatchPr(site, branchName, pendingIds);
  if (!finalization.ok) {
    // Same strand-and-hide concern finalizeBatchPr's own comment describes —
    // nothing in pendingIds actually reached a real PR, so revert every one
    // of them rather than silently reporting them as shipped.
    //
    // TRANSIENT disposition, matching executeSafeFixes and auto-remediation's
    // own batch-finalize handling — this is the third copy of that same
    // one-shared-push-fails-everyone shape, and until now it was the one
    // copy this PR's rate-limit fix never reached. Unconditionally abandoning
    // here reproduces, in "Approve All Pending" specifically, the exact
    // 2026-09-01 data loss (113/54 drafts destroyed by one exhausted GitHub
    // budget) this PR exists to fix — recordMergeFailure leaves a transient
    // failure retryable instead.
    const transient = finalization.rateLimited === true;
    const disposition = transient
      ? `${pendingIds.length} item(s) left re-attemptable for the next run`
      : `${pendingIds.length} item(s) reverted to failed`;
    await appendJobLog(job.id, `Batch push/PR failed for ${branchName}: ${finalization.error} — ${disposition}.`);
    await Promise.all(pendingIds.map((id) => {
      const record = transient
        ? recordMergeFailure(siteId, id, finalization.error)
        : markDraftAbandoned(siteId, id, `Batch push/PR failed: ${finalization.error}`, null);
      return record.catch((err) => {
        console.error(`[action-center] could not ${transient ? 'mark retryable' : 'abandon'} draft ${id} after batch push/PR failure:`, err.message);
      });
    }));
    shipped -= pendingIds.length;
    failed += pendingIds.length;
  } else if (pendingIds.length > 0) {
    await appendJobLog(job.id, `Batch pushed and PR opened: ${finalization.prUrl} (${finalization.pushed} commit(s)).`);
  } else if (finalization.prUrl) {
    // Same as runSafeFixesJob: a PR for commits that were already waiting on
    // the branch is not this run's PR — log it, don't record it on the job.
    await appendJobLog(job.id, `No draft from this run was shipped. ${finalization.pushed} commit(s) already waiting on ${branchName} from earlier work were pushed as ${finalization.prUrl} — not part of this run.`);
  }

  const ownPr = pendingIds.length > 0 && finalization.ok;
  const finishedJob = await finishExecutionJob(job.id, {
    status: shipped > 0 ? 'completed' : 'failed',
    branchName: ownPr ? branchName : undefined,
    prNumber: ownPr ? finalization.prNumber : undefined,
    prUrl: ownPr ? finalization.prUrl : undefined,
  });
  return { job: finishedJob, shipped, failed };
}

// Single-recommendation version of the same chain, for the "preview it,
// then one click" path in the UI — still creates its own (single-item)
// execution job for the same audit trail bulk runs get.
export async function approveAndShipRecommendation(siteId, recommendationId, { userId } = {}) {
  const rec = await getRecommendationById(siteId, recommendationId);
  if (!rec) { const err = new Error('Recommendation not found'); err.status = 404; throw err; }
  if (rec.risk_tier !== 'safe') {
    const err = new Error('Only safe-tier recommendations can be auto-approved; use Generate Draft, then the manual approval steps, for this one.');
    err.status = 400;
    throw err;
  }
  // Blogs and keyword-driven page additions never ship on the spot: they wait for the project's next blog day, so one
  // schedule decides everything (titles, schema and other fixes below keep their instant ship).
  const queued = await queueForNextBlogDay(siteId, rec);
  if (queued) return queued;
  const job = await createExecutionJob(siteId, { trigger: 'single', requestedBy: userId });
  const result = await shipRecommendation(siteId, rec, { userId, jobId: job.id });
  await finishExecutionJob(job.id, {
    status: result.ok ? 'completed' : 'failed',
    branchName: result.draft?.branch_name, prNumber: result.draft?.pr_number, prUrl: result.draft?.pr_url,
  });
  if (!result.ok) { const err = new Error(result.error); err.status = 422; throw err; }
  return result.draft;
}

export function isKeywordOrBlogRec(rec) {
  return rec?.recommendation_type === 'blog-outline' || Boolean(rec?.params?.fromGapId);
}

// Books the recommendation's blog day and answers "ships on <date>" instead of shipping now. Returns null for anything
// that is not a keyword or blog item, so the caller carries on with the instant path.
export async function queueForNextBlogDay(siteId, rec) {
  if (!isKeywordOrBlogRec(rec)) return null;
  const { assignBlogSlots } = await import('../agents/lib/keyword-schedule.js');
  const { getSiteById } = await import('../store/read.js');
  const site = await getSiteById(siteId);
  if (rec.recommendation_type === 'blog-outline') await assignBlogSlots(siteId, site);
  const fresh = await getRecommendationById(siteId, rec.id);
  return { queued: true, recommendationId: rec.id, scheduledFor: fresh?.params?.scheduledFor || null, status: fresh?.status || rec.status };
}

// Responds as soon as selection is done (prepareSafeFixesJob — DB reads plus
// one insert, never an LLM call or git push) rather than waiting out the
// shipping loop, which is the part that can legitimately run for many
// minutes across a 60-item batch. The client gets a real job id immediately
// and polls GET .../execution-jobs/:id for progress/completion instead of
// one long-lived fetch racing web/src/api.js's REQUEST_TIMEOUT_MS — the
// design this route's own comments already described but never actually
// implemented (it used to await executeSafeFixes() in full, so the browser
// gave up mid-batch while the server kept going with no way for the client
// to watch it work).
// runSafeFixesJob is deliberately NOT awaited: its promise is left to run
// after the response is sent, with its own rejection handled here (it
// shouldn't reject — every per-item and finalize failure inside it is
// already caught and recorded on the job — but an uncaught rejection here
// would otherwise become an unhandled promise rejection).
router.post('/action-center/execute-safe-fixes', async (req, res, next) => {
  try {
    const scope = ['content', 'fixes'].includes(req.body?.scope) ? req.body.scope : undefined;
    const prepared = await prepareSafeFixesJob(req.siteId, { userId: req.userId, limit: req.body?.limit, scope });
    if (prepared.recs.length === 0) {
      return res.json({ job: prepared.job, shipped: 0, failed: 0 });
    }
    res.json({ job: prepared.job, shipped: 0, failed: 0, total: prepared.recs.length });
    runSafeFixesJob(prepared).catch((err) => {
      console.error(`[action-center] background safe-fixes job ${prepared.job.id} failed:`, err.message);
    });
  } catch (e) {
    if (e.status) return respondWithStatusError(res, e, 'Could not execute safe fixes right now — try again shortly.');
    next(e);
  }
});

router.post('/action-center/drafts/bulk-approve', async (req, res, next) => {
  try {
    const scope = ['content', 'fixes'].includes(req.body?.scope) ? req.body.scope : undefined;
    res.json(await bulkApproveDrafts(req.siteId, { userId: req.userId, limit: req.body?.limit, scope }));
  } catch (e) {
    if (e.status) return respondWithStatusError(res, e, 'Could not approve pending drafts right now — try again shortly.');
    next(e);
  }
});

// MUST stay above the '/:id' route below — Express matches in declaration
// order, and 'latest' would otherwise be parsed as an :id.
//
// Recovery path for a bulk run whose HTTP response the browser gave up on
// (see getLatestBulkExecutionJob): the server finished the job, so the
// per-item failure detail the Action Center wants to render already exists;
// this is how a client that lost its response gets back to it. Returns the
// same { shipped, failed, job } summary shape executeSafeFixes itself
// resolves with, recomputed from the persisted per-item rows, so the UI can
// render one banner without caring which path produced it.
router.get('/action-center/execution-jobs/latest', async (req, res, next) => {
  try {
    const job = await getLatestBulkExecutionJob(req.siteId);
    if (!job) return res.json({ job: null, shipped: 0, failed: 0 });
    res.json({
      job,
      shipped: job.items.filter((i) => i.status === 'approved').length,
      failed: job.items.filter((i) => i.status === 'failed').length,
    });
  } catch (e) { next(e); }
});

// Per-item detail for a bulk/single execution job — what executeSafeFixes'
// and approveAndShipRecommendation's summary counts don't show: which
// recommendations failed and why (execution_job_recommendations.error).
router.get('/action-center/execution-jobs/:id', async (req, res, next) => {
  try {
    const job = await getExecutionJob(req.siteId, req.params.id);
    if (!job) return res.status(404).json({ error: 'Execution job not found' });
    res.json(job);
  } catch (e) { next(e); }
});

// batchLimit rides along on the stats the Action Center already loads on
// mount, so the UI can label its Execute Safe Fixes button with the real
// server-side cap instead of hardcoding a copy that silently drifts.
router.get('/action-center/execution-stats/today', async (req, res, next) => {
  try {
    res.json({ ...(await getTodayExecutionStats(req.siteId)), batchLimit: SAFE_FIX_BATCH_LIMIT });
  } catch (e) { next(e); }
});

// Manual "re-check now" — immediately re-verifies one recommendation's page
// or link instead of waiting for its agent's next rotation-batched run.
router.post('/action-center/recommendations/:id/recheck', async (req, res, next) => {
  try {
    res.json(await recheckRecommendation(req.siteId, req.params.id));
  } catch (e) {
    if (e.status) return respondWithStatusError(res, e, 'This recommendation could not be re-checked right now.');
    next(e);
  }
});

// "This change to the page is intended": the page's latest capture becomes its baseline and the recommendation is dismissed (see
// agents/lib/seo-drift-accept.js). Only valid on a seo-drift recommendation of the caller's own project.
router.post('/action-center/recommendations/:id/accept-change', async (req, res, next) => {
  try {
    res.json(await acceptDriftChange(req.siteId, req.params.id));
  } catch (e) {
    if (e.status) return respondWithStatusError(res, e, 'This change could not be accepted right now.');
    next(e);
  }
});

router.post('/action-center/recommendations/:id/approve-and-ship', async (req, res, next) => {
  try {
    res.json(await approveAndShipRecommendation(req.siteId, req.params.id, { userId: req.userId }));
  } catch (e) {
    if (e.status) return respondWithStatusError(res, e, 'Could not approve and ship this recommendation right now.');
    next(e);
  }
});

// ---------- The shipping flow: approved drafts -> one PR to stage -> merge to stage -> PR to main (opened, never merged) ----------

// Step 1, "Yes, commit and push": every draft the client has approved (and that is not on a branch yet) goes onto the day's ONE batch
// branch, as one commit and one push. No pull request is opened here: that is the next question. It reuses exactly what the safe-fix batch
// uses (beginBatchPush, pushDraftBranch, endBatchPush), so there is no second way of pushing. A draft that cannot be applied is counted and
// left alone; it never blocks the others. If the push fails, the drafts that were applied are left re-attemptable, not lost.
export async function pushApprovedDrafts(siteId, { scope } = {}, deps = {}) {
  const { siteFn = getSiteById, listFn = listDrafts, pushFn = pushDraftBranch, beginFn = beginBatchPush, endFn = endBatchPush, branchFn = batchBranchName, failFn = recordMergeFailure } = deps;
  const site = await siteFn(siteId);
  if (!site?.repo_owner || !site?.repo_name) throw httpError(400, 'This site has no repository configured yet, so there is nothing to push to.');
  const approved = (await listFn(siteId, { status: 'approved' })).filter((d) => inDraftScope(d.action_type, scope));
  if (!approved.length) return { ok: true, pushed: 0, failed: 0, errors: [] };

  const branchName = branchFn(site);
  beginFn(site, branchName);
  const done = []; const errors = [];
  for (const d of approved) {
    try {
      const r = await pushFn(siteId, d.id);
      if (r?.status === 'branch_pushed') done.push(d.id); else errors.push(`Draft ${d.id} did not reach the branch.`);
    } catch (e) { errors.push(e.message); }
  }
  const end = await endFn(site, branchName);
  if (!end.ok) {
    await Promise.all(done.map((id) => failFn(siteId, id, end.error).catch(() => {})));
    return { ok: false, error: end.error, rateLimited: end.rateLimited === true, pushed: 0, failed: approved.length, errors };
  }
  return { ok: true, pushed: done.length, failed: errors.length, branchName, errors };
}

// Step 2, "Yes, open the PR": the commit is already on the branch, so this opens the ONE pull request for it (to the stage branch when the
// site has one) and marks every draft on that branch as having that PR. Same helpers the batch finish uses (openDraftPr, markDraftPrOpened).
export async function openPrForPushedDrafts(siteId, { scope } = {}, deps = {}) {
  const { listFn = listDrafts, openFn = openDraftPr, markFn = markDraftPrOpened } = deps;
  const pushed = (await listFn(siteId, { status: 'branch_pushed' })).filter((d) => inDraftScope(d.action_type, scope) && d.branch_name);
  if (!pushed.length) return { ok: true, opened: 0, prNumber: null, prUrl: null };
  try {
    const first = await openFn(siteId, pushed[0].id);
    for (const d of pushed.slice(1)) await markFn(siteId, d.id, { prNumber: first.pr_number, prUrl: first.pr_url, rollbackSnapshot: null });
    return { ok: true, opened: pushed.length, prNumber: first.pr_number, prUrl: first.pr_url };
  } catch (e) { return { ok: false, error: e.message, opened: 0 }; }
}

// Where the shipping flow is for one page ('fixes' or 'content'), read from the drafts and PRs themselves.
export async function shipState(siteId, scope, deps = {}) {
  const { siteFn = getSiteById, listFn = listDraftsForBoard, promoFn = (id) => pgQuery(`SELECT status, promotion_pr_number, promotion_pr_url FROM stage_promotions WHERE site_id = $1`, [id]).then((r) => r.rows) } = deps;
  const [site, all, promotions] = await Promise.all([siteFn(siteId), listFn(siteId), promoFn(siteId).catch(() => [])]);
  return shipStep({ drafts: (all || []).filter((d) => inDraftScope(d.action_type, scope)), site, promotions });
}

router.get('/action-center/ship/state', async (req, res, next) => {
  try { res.json(await shipState(req.siteId, ['fixes', 'content'].includes(req.query.scope) ? req.query.scope : undefined)); } catch (e) { next(e); }
});

router.post('/action-center/ship/push-branch', async (req, res, next) => {
  try {
    const scope = ['fixes', 'content'].includes(req.body?.scope) ? req.body.scope : undefined;
    const r = await pushApprovedDrafts(req.siteId, { scope });
    res.status(r.ok ? 200 : 502).json(r);
  } catch (e) { if (e.status) return sendHttpError(res, e); next(e); }
});

router.post('/action-center/ship/open-pr', async (req, res, next) => {
  try {
    const scope = ['fixes', 'content'].includes(req.body?.scope) ? req.body.scope : undefined;
    const r = await openPrForPushedDrafts(req.siteId, { scope });
    res.status(r.ok ? 200 : 502).json(r);
  } catch (e) { next(e); }
});

// Merge the open PR into STAGE, only because a signed-in person pressed the button (req.userId), and only if every guard in
// lib/ship-flow.js's mergeStagePr passes. Main is never merged here. On success each draft on that PR is re-read from GitHub so it shows as merged.
router.post('/action-center/ship/merge-stage', async (req, res, next) => {
  try {
    const prNumber = Number(req.body?.prNumber);
    if (!Number.isInteger(prNumber)) return res.status(400).json({ error: 'Say which pull request to merge.' });
    const site = await getSiteById(req.siteId);
    const r = await mergeStagePr(site, prNumber, { userId: req.userId });
    if (!r.ok) return res.status(409).json(r);
    const onPr = await pgQuery(`SELECT id FROM drafts WHERE site_id = $1 AND pr_number = $2 AND status = 'pr_opened'`, [req.siteId, prNumber]).then((x) => x.rows);
    for (const { id } of onPr) await checkDraftPrStatus(req.siteId, id).catch(() => {});
    res.json({ ok: true, merged: onPr.length, sha: r.sha });
  } catch (e) { next(e); }
});

// "Open the PR to main": the existing stage promotion for this one site. It opens the PR (once stage's checks are green) and never merges it.
router.post('/action-center/ship/open-main', async (req, res, next) => {
  try {
    const r = await promoteMergedStageBatches(req.siteId, { syncDrafts: async (siteId, ids) => { for (const id of ids) await checkDraftPrStatus(siteId, id).catch(() => {}); } });
    res.json(r);
  } catch (e) { next(e); }
});

// Approve only: records the client's approval, opens no PR (see approveDraftOnly).
router.post('/action-center/drafts/:id/approve-only', async (req, res, next) => {
  try {
    res.json(await approveDraftOnly(req.siteId, req.params.id, { userId: req.userId, renderMode: req.body?.renderMode }));
  } catch (e) {
    if (e.status) return sendHttpError(res, e);
    next(e);
  }
});

router.post('/action-center/drafts/:id/approve', async (req, res, next) => {
  try {
    res.json(await approveAndPublishDraft(req.siteId, req.params.id, { userId: req.userId, renderMode: req.body?.renderMode }));
  } catch (e) {
    if (e.status) return sendHttpError(res, e);
    next(e);
  }
});

// Shared by /implemented and /merge-to-stage below: marks a draft
// implemented, then best-effort triggers a real sitemap/page-inventory
// refresh (never fails the caller's response — the draft is already
// correctly marked implemented at this point; runSiteDiscoveryIfDue is
// already cheap/idempotent when a real discovery isn't due yet).
// Records that a human's merge happened, and what commit it produced, so the
// question "did this actually reach the live site?" has something to hang off.
// Deliberately NOT a claim that anything deployed: the row starts 'pending'
// and only fix-verification.js's real live re-check can promote it (see
// store/deployments.js). Best-effort — a merge that we fail to record must
// still finalize the draft.
async function recordMergeDeployment(site, draft) {
  try {
    const commitSha = await getDefaultBranchSha(site);
    return await recordDeploymentObserved(site.id, {
      commitSha,
      prNumber: draft.pr_number ?? null,
      prUrl: draft.pr_url ?? null,
    });
  } catch (err) {
    console.error(`[action-center] could not record deployment for draft ${draft.id}:`, err.message);
    return null;
  }
}

async function finalizeImplemented(siteId, draftId, site, { deployment = null } = {}) {
  const draft = await markDraftImplemented(siteId, draftId);
  if (draft) {
    // Verify stage, for EVERY generator type — not just the 9 that
    // markDraftImplemented's own narrow isVerifiableDraft path covers. Each
    // draft gets whichever re-check its change type actually supports (see
    // verificationMethodFor in store/fix-verifications.js); a change with no
    // externally checkable evidence is recorded as 'unverifiable' WITH its
    // reason, never counted as verified. Idempotent: skips a draft that
    // markDraftImplemented already scheduled.
    try {
      await scheduleVerificationForDraft(siteId, draft, {
        siteOrigin: siteOriginFor(site),
        deploymentId: deployment?.id ?? null,
        // Where a new blog post must be live, from the site's own URL pattern, so the check can fetch the real page.
        // The file the post was really written to decides its URL; the title is only the fallback when no file was recorded.
        newPageUrl: draft.action_type === 'blog-outline'
          ? (resolveNewContentUrlForFile(site, 'blog-outline', draft.target_file_path || draft.content?.appliedFiles?.[0]?.filePath) || resolveNewContentUrl(site, 'blog-outline', draft.content?.title || draft.content?.topic))
          : null,
      });
      if (deployment?.id) await attachDeploymentToDraftVerifications(siteId, draft.id, deployment.id);
    } catch (err) {
      console.error(`[action-center] could not schedule verification for draft ${draft.id}:`, err.message);
    }
    // Phase 5: a real merge is the strongest positive signal a generator can
    // earn — a human actually shipped this to production. Recorded
    // regardless of how the draft originated (auto-remediation or a human
    // manually generating and approving it), since either way it is real
    // evidence the generator's output was trustworthy.
    recordOutcome(siteId, draft.action_type, 'merged', { draftId: draft.id }).catch(() => {});
    try {
      await runSiteDiscoveryIfDue(site);
    } catch (err) {
      console.error(`[action-center] post-implement site discovery failed for site ${siteId}:`, err.message);
    }
    // The merge is the only moment we know a fix is genuinely live, and the
    // only moment the "before" window is still cleanly defined — so the
    // measurement is scheduled here rather than reconstructed later from
    // draft timestamps. agents/lib/fix-impact.js fills it in ~31 days on
    // (28 days of post-merge data + GSC's own 3-day finalization lag).
    //
    // Best-effort by design: this is a reporting/learning signal, and failing
    // to schedule it must never make a genuinely merged fix look unmerged.
    try {
      // Best-effort, deliberately separate from the try below: a lookup
      // failure here must fall back to goalId: null, not skip scheduling the
      // measurement itself, which is the real signal.
      let goalId = null;
      if (draft.finding_id) {
        const rec = await getRecommendationByFindingId(siteId, draft.finding_id);
        goalId = rec?.goal_id ?? null;
      }
      await scheduleImpactMeasurement(siteId, {
        draftId: draft.id,
        // A fix can name the page it is FOR when that is not the page it edits: a link added to page A to help invisible
        // page B (agents/lib/zero-impression-pages.js) is judged on B.
        pageUrl: draft.input?.measurePage || draft.content?.page || draft.input?.page || null,
        generatorId: draft.action_type,
        mergedAt: new Date(),
        goalId,
        // Threads the same deployment record fix-verification.js's live
        // re-check promotes to 'deployed' — measureOne consults it before
        // trusting that this merge actually reached production (2026-09
        // lifecycle-gap audit finding #2). null when recordMergeDeployment
        // above couldn't resolve a commit sha or itself failed — the
        // measurement still schedules, just without that extra check,
        // unchanged from before this existed.
        deploymentId: deployment?.id ?? null,
      });
    } catch (err) {
      console.error(`[action-center] could not schedule impact measurement for draft ${draftId}:`, err.message);
    }
  }
  return draft;
}

// Defensive/manual escape hatch only — every real generator type now
// auto-completes to 'implemented' the moment merge-to-stage succeeds (see
// above), so this route is only ever reached for a draft type with no real
// merge strategy at all (MERGE_MANDATORY_TYPES, store/drafts.js) — none
// exist today, kept for a future generator that might not have one yet.
//
// Exported so the MCP `mark_draft_implemented` tool reuses this logic. Sits
// in the `ai_actions` tier, not `automation` — it makes no external
// (GitHub/etc) call, only an internal status flip plus a best-effort local
// site-discovery refresh, so it doesn't cross the "touches an external
// system" line that defines the automation tier (see mcp-server/tools/
// automation.js's own comment).
export async function markDraftImplementedIfEligible(siteId, draftId) {
  const existing = await getDraft(siteId, draftId);
  if (!existing) throw httpError(404, 'Draft not found');
  if (existing.status === 'approved' && !existing.branch_name && MERGE_MANDATORY_TYPES.includes(existing.action_type)) {
    throw httpError(400, 'This change type requires a real merge into stage before it can be marked implemented — click "Push Branch" first.');
  }

  const site = await getSiteById(siteId);
  const draft = await finalizeImplemented(siteId, draftId, site);
  if (!draft) throw httpError(404, 'Draft not found, or not yet approved');
  return draft;
}

router.post('/action-center/drafts/:id/implemented', async (req, res, next) => {
  try {
    res.json(await markDraftImplementedIfEligible(req.siteId, req.params.id));
  } catch (e) {
    if (e.status) return sendHttpError(res, e);
    next(e);
  }
});

// Two different things depending on status: for a draft that isn't
// implemented yet, a zero-write dry run of the real file diff a reviewer
// sees BEFORE approving — uses the exact same merge function /apply below
// does, so what's previewed here and what actually gets written can never
// diverge. For an already-implemented draft, there's no pending change to
// preview — this instead shows the real, current content sitting in the
// live marker(s), read fresh from GitHub every call (see backend.js's
// previewLiveMarkerContent), using whichever implementer/adapter actually
// did the merge (resolveImplementerForMerge, same persisted-at-push-time
// choice merge-to-stage itself uses) rather than re-resolving fresh.
// A copy draft (blog post, landing page, translation, FAQ) drawn in the SITE'S OWN design, for the side panel. Reads only: it writes
// nothing and needs no repository. 422 when the kind is not a page of copy (the panel then shows the change another way).
router.get('/action-center/drafts/:id/design-preview', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    const site = await getSiteById(req.siteId);
    const html = await draftPreviewFor(site, draft);
    if (!html) return res.status(422).json({ error: 'This kind of change has no page preview.', reason: 'no-page-preview' });
    res.json({ html });
  } catch (e) { next(e); }
});

// A blog draft placed into a real article page of the client's site and photographed (desktop and phone). Reads only. 422 when the draft is not an article
// or the site has no captured article yet; 502 when the browser could not draw it.
// The LIVE preview: the draft as a real page of the site (an iframe document, not a picture), with every part of it clickable (see lib/draft-live-preview.js).
// 422 when the draft is not a blog post or the site has no captured article yet; 502 when the article could not be captured.
router.get('/action-center/drafts/:id/live-preview', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    const site = await getSiteById(req.siteId);
    const r = await previewDraftLive(site, draft);
    if (r.ok) return res.json(r);
    res.status(['not-an-article', 'no-reference-article'].includes(r.reason) ? 422 : 502).json({ error: r.error, reason: r.reason });
  } catch (e) { next(e); }
});

// The wording of ANY draft in plain fields, so a client can edit it (a meta title, an Open Graph card, a FAQ, a blog post...). GET lists what can be edited; POST { edits: { path: newText } } saves
// it. Only the text a reader would see can change, never the structure; the change must pass the same checks as a new draft, and only a draft nobody has approved yet can be edited.
router.get('/action-center/drafts/:id/edit-fields', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    res.json({ editable: ['draft', 'edited', 'submitted_for_approval', 'revision_requested'].includes(draft.status), fields: editableFields(draft.content, draft.action_type) });
  } catch (e) { next(e); }
});
router.post('/action-center/drafts/:id/edit-content', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    const site = await getSiteById(req.siteId);
    const r = await editDraftContent(site, draft, (req.body || {}).edits, {
      runGate: (content) => runQualityGate(content, draft.action_type, req.siteId, { site, page: draft.content?.page || draft.input?.page || null, pageType: draft.input?.pageType || null, pageClassification: draft.input?.pageClassification || null }),
      save: (content) => updateDraftContentInPlace(req.siteId, draft.id, { content, expectedUpdatedAt: draft.updated_at }),
    });
    if (r.ok) return res.json(r);
    res.status(r.status || 400).json({ error: r.error, reason: r.reason, issues: r.issues });
  } catch (e) { next(e); }
});

// "Tell the writer what to change" on ANY draft: { path, instruction } (a path from edit-fields). The Claude worker rewrites that one field; the result goes through the same checks and in-place save as typed text.
router.post('/action-center/drafts/:id/rewrite-field', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    const site = await getSiteById(req.siteId);
    const r = await rewriteDraftField(site, draft, req.body || {}, {
      runGate: (content) => runQualityGate(content, draft.action_type, req.siteId, { site, page: draft.content?.page || draft.input?.page || null, pageType: draft.input?.pageType || null, pageClassification: draft.input?.pageClassification || null }),
      save: (content) => updateDraftContentInPlace(req.siteId, draft.id, { content, expectedUpdatedAt: draft.updated_at }),
      callJson: async (system, user, opts) => (await import('../llm.js')).callLLMForJson(system, user, { ...opts, task: 'content', generatorId: 'draft-edit', workerWaitMs: INTERACTIVE_WAIT_MS, retry: false, siteId: req.siteId }),
    });
    if (r.ok) return res.json(r);
    res.status(r.status || 400).json({ error: r.error, reason: r.reason, issues: r.issues });
  } catch (e) { next(e); }
});

// Change ONE block of a draft: { blockId, instruction } (the Claude worker rewrites it) or { blockId, value } (the person typed it). The change must pass the same Quality Gate
// the draft passed when it was written, or nothing is saved and the reasons come back. Only a draft nobody has approved yet can be edited.
router.post('/action-center/drafts/:id/edit-block', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    const site = await getSiteById(req.siteId);
    const r = await editDraftBlock(site, draft, req.body || {}, {
      runGate: (content) => runQualityGate(content, draft.action_type, req.siteId, { site, page: draft.content?.page || draft.input?.page || null, pageType: draft.input?.pageType || null, pageClassification: draft.input?.pageClassification || null }),
      save: (content) => updateDraftContentInPlace(req.siteId, draft.id, { content, expectedUpdatedAt: draft.updated_at }),
    });
    if (r.ok) return res.json(r);
    res.status(r.status || 400).json({ error: r.error, reason: r.reason, issues: r.issues });
  } catch (e) { next(e); }
});

router.get('/action-center/drafts/:id/article-preview', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    const site = await getSiteById(req.siteId);
    const r = await previewDraftInSiteArticle(site, draft);
    if (r.ok) return res.json(r);
    res.status(['not-an-article', 'no-reference-article'].includes(r.reason) ? 422 : 502).json({ error: r.error, reason: r.reason });
  } catch (e) { next(e); }
});

router.get('/action-center/drafts/:id/preview', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });

    const site = await getSiteById(req.siteId);
    if (!site.repo_owner || !site.repo_name) return res.status(400).json({ error: 'This site has no repository configured yet — connect one first.' });

    const resolved = draft.status === 'implemented'
      ? await resolveImplementerForMerge(draft)
      : await resolveImplementerForApply(site, draft);
    if (resolved.reason === 'render-mode-uncertain') {
      return res.status(422).json({ error: resolved.error, reason: resolved.reason, confidence: resolved.confidence, suggestedMode: resolved.suggestedMode });
    }
    if (resolved.error) return res.status(400).json({ error: resolved.error });
    const { implementer } = resolved;
    if (typeof implementer.preview !== 'function') {
      return res.status(422).json({ error: `No preview available for "${draft.action_type}" yet.`, reason: 'merge-strategy-not-implemented' });
    }

    const result = await implementer.preview(site, draft);
    if (!result.ok) return res.status(422).json({ error: result.error, reason: result.reason, attempted: result.attempted });
    res.json(result);
  } catch (e) { next(e); }
});

// approved -> branch_pushed. Routes to whichever implementer (frontend/
// backend) handles this draft's generator type, pushes a real branch
// (forked from the site's default branch) with the real change, and
// persists either that real evidence or an honest failure — not merged yet.
// Staff reviews the real diff (Draft Preview panel — same computation
// apply() used) before the separate open-PR step below.
// Exported so the MCP `push_draft_branch` tool reuses this exact logic.
export async function pushDraftBranch(siteId, draftId, { renderMode } = {}) {
  const draft = await getDraft(siteId, draftId);
  if (!draft || draft.status !== 'approved') throw httpError(404, 'Draft not found, or not yet approved');

  let site = await getSiteById(siteId);
  if (!site.repo_owner || !site.repo_name) throw httpError(400, 'This site has no repository configured yet — run `npm run connect-repo` first.');

  // Self-heal a missing url_file_map entry inline, right before it would
  // otherwise fail with "no-file-mapping" — the same deterministic,
  // single-real-file-match discovery discover-url-file-map.js's manual CLI
  // already does, just triggered automatically instead of waiting for
  // someone to remember to run it and re-apply the output. Every implementer
  // routes through this one push path, so fixing it here covers all of them
  // at once instead of retrofitting each resolveFile() call site.
  const page = draft.content?.page;
  if (page && !resolveFile(site, page)) {
    const healed = await autoHealFileMapping(site, page, draft.action_type).catch((err) => {
      console.warn(`[action-center] auto-heal url_file_map failed for site #${siteId}, page ${page}: ${err.message}`);
      return null;
    });
    if (healed) site = healed;
  }

  const resolved = await resolveImplementerForApply(site, draft, renderMode);
  if (resolved.reason === 'render-mode-uncertain') {
    throw httpError(422, resolved.error, { reason: resolved.reason, confidence: resolved.confidence, suggestedMode: resolved.suggestedMode });
  }
  if (resolved.error) throw httpError(400, resolved.error);
  const { implementer, implementerId } = resolved;

  // Same terminal-state gate as approveAndPublishDraft above: markDraftBranchPushed
  // is only reached on a genuine result.ok. See that function's comment for
  // why this branch (and the surrounding GitHub network calls) has no
  // automated route-level test — a pre-existing, repo-wide gap, not specific
  // to this change.
  const result = await implementer.apply(site, draft, { renderModeOverride: renderMode });
  if (!result.ok) {
    const renderModeInfo = result.reason === 'render-mode-uncertain'
      ? { reason: result.error, confidence: result.confidence, suggestedMode: result.suggestedMode }
      : null;
    await recordApplyFailure(siteId, draft.id, result.error, renderModeInfo);
    throw httpError(422, result.error, {
      reason: result.reason, confidence: result.confidence, suggestedMode: result.suggestedMode, attempted: result.attempted,
      missingClasses: result.missingClasses, componentKey: result.componentKey, unresolved: result.unresolved,
      // result.stale (currently only set by backend.js's confirmed-absent
      // broken-link case) means the implementer found live evidence this
      // recommendation's own premise no longer holds — auto-remediation.js's
      // stale-refusal handling closes it instead of leaving it to re-refuse
      // forever, same as a generator throwing stale:true at generate time.
      stale: result.stale,
    });
  }
  // Provenance for the reviewer: what actually renders this page, whether
  // it's shared, and what a change would affect (page-resolution.js). Never
  // fatal — a failed resolution here must not block a draft whose actual
  // apply just succeeded; the draft simply carries no provenance, same as
  // before this existed. page-level generators only (no `page` means a
  // site-level target like analytics-install, which is out of scope for
  // this — its shared target is the design, not something to warn about).
  const targetProvenance = page
    ? await resolvePageSource(site, page, draft.action_type).catch(() => null)
    : null;
  return markDraftBranchPushed(siteId, draft.id, {
    branchName: result.branchName, implementerId, renderMode: result.renderMode, appliedFiles: result.appliedFiles, targetProvenance,
  });
}

router.post('/action-center/drafts/:id/push-branch', async (req, res, next) => {
  try {
    res.json(await pushDraftBranch(req.siteId, req.params.id, { renderMode: req.body?.renderMode }));
  } catch (e) {
    if (e.status) return sendHttpError(res, e);
    next(e);
  }
});

// branch_pushed -> pr_opened. Opens a real PR from the branch already
// pushed above into `main` (see server/implementers/lib/github-ops.js's
// openPrForBranch) — this is the manual retry path for when /approve's
// auto-cascade pushed a branch but failed to open the PR. Does NOT merge
// anything and does NOT mark the draft implemented — merging is now a
// manual human action on GitHub; see /check-pr-status below for how the app
// learns the PR merged.
// Exported so the MCP `open_draft_pr` tool reuses this exact logic.
export async function openDraftPr(siteId, draftId) {
  const draft = await getDraft(siteId, draftId);
  if (!draft || draft.status !== 'branch_pushed') throw httpError(404, 'Draft not found, or has no pushed branch yet');

  const site = await getSiteById(siteId);
  const resolved = await resolveImplementerForMerge(draft);
  if (resolved.error) throw httpError(400, resolved.error);
  const { implementer } = resolved;
  if (typeof implementer.mergeToStage !== 'function') throw httpError(400, `No PR step wired for "${draft.action_type}" yet`);

  const result = await implementer.mergeToStage(site, draft);
  if (!result.ok) {
    await recordMergeFailure(siteId, draft.id, result.error);
    // rateLimited rides along so finalizeBatchPr's catch can tell a
    // wait-and-retry failure from a permanent one (see persistedFailure in
    // implementers/lib/github-ops.js).
    throw httpError(422, result.error, { reason: result.reason, rateLimited: result.rateLimited === true });
  }
  return markDraftPrOpened(siteId, draft.id, {
    prNumber: result.prNumber, prUrl: result.prUrl,
    rollbackSnapshot: result.previousContent != null ? { filePath: result.filePath, content: result.previousContent } : null,
  });
}

router.post('/action-center/drafts/:id/open-pr', async (req, res, next) => {
  try {
    res.json(await openDraftPr(req.siteId, req.params.id));
  } catch (e) {
    if (e.status) return sendHttpError(res, e);
    next(e);
  }
});

// awaiting_publish -> implemented, for the CMS path. THE HUMAN GATE.
//
// This is the only route in the app that publishes CMS content, and nothing
// scheduled can reach it: auto-remediation, the Monday keyword ship cycle and
// the reconciler have no path here, and publishSanityDraft is deliberately not
// part of the adapter contract adapters/registry.js validates, so it isn't
// reachable through getAdapter() either. It corresponds to a person clicking
// "Merge pull request" on GitHub — the equivalent act, on the equivalent
// surface, performed by the same equivalent human.
//
// Accepts a LIST of draft ids rather than one, because of the rebuild. The
// site is a static export: a published Sanity document is invisible until the
// site rebuilds, and a rebuild is a full site build. Publishing five drafts
// one at a time would queue five builds of the same site to publish changes
// that could have gone out in one. So every draft is published first, and
// exactly one rebuild is triggered afterwards — and only if at least one
// publish actually succeeded.
//
// A failed publish does not stop the others, and never reports success: each
// draft's real outcome is returned individually, and a draft whose publish
// failed stays at awaiting_publish so it can be retried.
router.post('/action-center/drafts/publish-cms', async (req, res, next) => {
  try {
    const ids = Array.isArray(req.body?.draftIds) ? req.body.draftIds : [];
    if (!ids.length) return res.status(400).json({ error: 'draftIds must be a non-empty array' });

    const site = await getSiteById(req.siteId);
    const { publishSanityDraft } = await import('../implementers/adapters/sanity-document.js');

    const results = [];
    for (const draftId of ids) {
      // getDraft is site-scoped, so an id belonging to another tenant simply
      // isn't found here — a draft id from Client B can never be published
      // under Client A's session.
      const draft = await getDraft(req.siteId, draftId);
      if (!draft) { results.push({ draftId, ok: false, error: 'Draft not found' }); continue; }
      if (draft.status !== 'awaiting_publish') {
        results.push({ draftId, ok: false, error: `Draft is ${draft.status}, not awaiting_publish` });
        continue;
      }
      try {
        const outcome = await publishSanityDraft(site, draft);
        if (!outcome.ok) { results.push({ draftId, ok: false, error: outcome.error, reason: outcome.reason }); continue; }
        const updated = await markCmsDraftPublished(req.siteId, draft.id);
        results.push({ draftId, ok: true, publishedId: outcome.cmsPublishedId, status: updated?.status ?? null });
      } catch (err) {
        // One document's failure must not abandon the rest of the batch.
        results.push({ draftId, ok: false, error: err.message });
      }
    }

    const publishedCount = results.filter((r) => r.ok).length;
    const rebuild = publishedCount > 0 ? await triggerCmsRebuild(site) : { triggered: false, reason: 'nothing-published' };

    res.json({ results, published: publishedCount, failed: results.length - publishedCount, rebuild });
  } catch (e) {
    if (e.status) return sendHttpError(res, e);
    next(e);
  }
});

// pr_opened -> implemented, once GitHub confirms the PR was actually merged;
// pr_opened -> abandoned if it closed without merging. Triggered three ways:
// the manual "Check PR Status" button, the GitHub webhook (routes/webhooks.js,
// fires on PR close/merge), and an hourly polling fallback (job.js's
// runPrStatusPollForAllSites) for sites where the webhook was never
// configured or a delivery was missed — all three call this exact function,
// so behavior can never diverge between them. Reads the PR's real current
// state straight from GitHub every call (getPullRequest), never inferred
// locally. Not merged yet also records GitHub's own mergeable_state, so a
// batch branch that's gone stale/conflicted (the root cause of a real
// incident) is visible in the UI instead of silently invisible until a human
// opens the PR on GitHub themselves. Merged fires the same post-publish
// steps /merge-to-stage used to (GSC notification, finalize to
// 'implemented'), now gated on real human-confirmed evidence instead of an
// automatic merge. Closed-without-merge instead abandons the draft, so its
// finding_id isn't locked out of Recommendations forever (see
// markDraftAbandoned/getDraftedFindingIds in store/drafts.js).
// Exported so the MCP `check_pr_status` tool reuses this exact logic.
export async function checkDraftPrStatus(siteId, draftId) {
  const draft = await getDraft(siteId, draftId);
  if (!draft || draft.status !== 'pr_opened' || !draft.pr_number) {
    throw httpError(404, 'Draft not found, or has no open PR to check');
  }

  const site = await getSiteById(siteId);
  let pr;
  try {
    pr = await getPullRequest(site, draft.pr_number);
  } catch (e) {
    const { message } = safeMessage('action-center.checkDraftPrStatus', e, 'Could not read this pull request\'s status right now — try again shortly.');
    throw httpError(502, message);
  }

  // Approval Gate, Phase 2 (implementers/lib/rendering-gate.js) — polled
  // alongside the PR's own merge state so Action Center always shows the
  // client repo's real build-check result, not just GitHub's merge status.
  // checkClientBuildStatus never throws (it reports its own failures
  // honestly as {ok:false}), so it never blocks this poll from completing —
  // GitHub's PR/merge state is still real evidence worth recording even for
  // a repo that hasn't had the rendering-validation workflow installed yet.
  const buildStatus = await checkClientBuildStatus(site, draft.branch_name);
  await recordValidationStatus(siteId, draft.id, {
    clientBuild: {
      ...buildStatus,
      checksUrl: draft.pr_url ? `${draft.pr_url}/checks` : null,
      // Merging is always a human, on GitHub itself (see github-ops.js) —
      // this app has no way to have prevented it. What it CAN do is make
      // sure a merge that happened while this check wasn't green is never
      // silently indistinguishable from a clean one in Action Center.
      mergedDespiteNotPassing: !!pr.merged && buildStatus.ok !== true,
    },
  });

  // Fallback automatic-learning trigger for generator ids with no
  // fix_verifications coverage (see VERIFIABLE_GENERATOR_IDS) — those get
  // the strong "real page re-check" signal via fix-verification.js instead;
  // for everything else, a merged/abandoned PR is the only outcome evidence
  // this app ever gets. Best-effort — must never block the real PR-status
  // transition below over a memory-write failure.
  if (!VERIFIABLE_GENERATOR_IDS.has(draft.action_type)) {
    const outcome = pr.merged ? 'success' : pr.state === 'closed' ? 'failure' : null;
    if (outcome) {
      const learn = draft.memory_ref_id
        ? recordFixOutcome({ memoryRefId: draft.memory_ref_id, outcome, agentId: 'pr-status', generatorId: draft.action_type, siteId })
        : outcome === 'success'
          ? recordFixOutcome({
              category: topLevelCategoryForGenerator(draft.action_type), scope: 'client', siteId, generatorId: draft.action_type,
              outcome: 'success', sourceType: 'runtime-auto',
              problemSignature: `${draft.action_type}:${draft.finding_id || draft.id}`,
              symptoms: `A ${draft.action_type} draft's PR was merged by a human reviewer, confirming the fix.`,
              affectedPattern: `${draft.action_type} draft addressing finding "${draft.finding_id || 'n/a'}".`,
              fixStrategy: `See the merged PR (${draft.pr_url}) for the fix content.`,
              sourceRef: draft.pr_url,
            })
          : Promise.resolve(null);
      await learn.catch((err) => console.error(`[action-center] agent_fix_memory PR-outcome write failed for draft ${draft.id}:`, err.message));
    }
  }

  if (pr.merged) {
    await recordPrState(siteId, draft.id, 'merged');
    // Who merged it, from GitHub itself (migration 271): `human_merged` is only ever a fact GitHub reported, and a merge by a Bot account is flagged by the alerts.
    await recordPrMerge(siteId, draft.id, { mergedBy: pr.mergedBy, mergedByType: pr.mergedByType, mergedAt: pr.mergedAt }).catch((err) => console.error('[action-center] could not record who merged draft', draft.id, err.message));
    notifyGscBestEffort(site, draft);
    // A merge is evidence the change was accepted, never evidence it is live.
    // Recording the resulting commit here is what lets the Verify stage tell
    // "merged but not deployed yet" apart from "deployed and still wrong" —
    // before this, both looked identical and a merge was silently treated as
    // a shipped change.
    const deployment = await recordMergeDeployment(site, draft);
    // The one outcome that ends a recommendation's life successfully. Recorded
    // so the card's history reads as a completed story rather than going
    // silent at the last step, and so a finding that regresses later shows
    // "shipped once, came back" instead of looking brand new.
    await recordAttemptForDraft(siteId, draft, { outcome: 'shipped', reason: `Merged in ${draft.pr_url || `PR #${draft.pr_number}`}.` });
    return finalizeImplemented(siteId, draft.id, site, { deployment });
  }
  if (pr.state === 'closed') {
    // Closed without merging — the fix was abandoned, not shipped. Record
    // the real state first (audit trail), then release this draft's
    // finding_id lock (getDraftedFindingIds) so the underlying issue can
    // resurface as a fresh Recommendation instead of staying stuck at
    // 'pr_opened' forever with no way back into the pipeline.
    await recordPrState(siteId, draft.id, pr.state, pr.mergeableState);
    const abandoned = await markDraftAbandoned(siteId, draft.id, 'pr_closed_without_merge');
    // Releasing the lock is necessary but not sufficient: it only lets the
    // issue resurface IF a detector happens to raise it again. When the
    // recommendation row is still there — the overwhelmingly common case,
    // since closing a PR doesn't fix anything — put that same row back on
    // the board directly, with this attempt attached. The user asked for
    // exactly this: a closed PR returns its work to the Action Center,
    // reusing the card it already had rather than waiting for a
    // re-detection that mints a second one.
    await returnFindingToBoard(siteId, draft, {
      outcome: 'failed',
      reason: 'pr_closed_without_merge',
    });
    return abandoned;
  }
  // PR still open. This is where the agent reviews its OWN work, rather than
  // treating "PR opened" as the end of its responsibility.
  //
  // Runs here and nowhere else: this function is already the single
  // GitHub-aware PR path (manual button, webhook, hourly poll all land here),
  // so the review inherits all three triggers and adds no new poller. The
  // reconciler is forbidden from calling GitHub and is deliberately untouched.
  const updated = await recordPrState(siteId, draft.id, pr.state, pr.mergeableState);
  await runAgentPrReview(site, updated || draft, { mergeableState: pr.mergeableState });
  return getDraft(siteId, draft.id);
}

// Reads every check on the PR, classifies any failures, corrects the ones
// that are genuinely this draft's own doing, and records an honest terminal
// state. Best-effort as a whole: a failure to REVIEW must never break the
// PR-status reconciliation above, which is what actually finalizes a merged
// draft. Any error here leaves the draft needing a human rather than looking
// clean.
async function runAgentPrReview(site, draft, { mergeableState = null } = {}) {
  const siteId = site.id;
  try {
    await recordAgentReviewState(siteId, draft.id, AGENT_REVIEW_STATE.REVIEWING, { startedAt: new Date().toISOString() });

    const review = await reviewPrChecks(site, draft.branch_name, draft, { mergeableState });

    if (review.state !== AGENT_REVIEW_STATE.FIXING) {
      return recordAgentReviewState(siteId, draft.id, review.state, {
        reason: review.reason, failures: review.failures, pending: review.pending, passed: review.passed,
        checksVisible: review.checksVisible, noChecksConfigured: review.noChecksConfigured ?? false,
      });
    }

    // Category A: the defect is in content this draft generated and the
    // correction is deterministic. Re-validate with the SAME validator that
    // gates every push (validateRenderingBatch), rather than a second
    // parallel notion of what "valid" means.
    await recordAgentReviewState(siteId, draft.id, AGENT_REVIEW_STATE.FIXING, { reason: review.reason, failures: review.failures });

    const repair = await attemptSafeSelfRepair(site, draft, review);
    return recordAgentReviewState(siteId, draft.id, repair.state, {
      reason: repair.reason, failures: review.failures, repair: repair.detail,
    }, { bumpFixAttempt: repair.pushed });
  } catch (err) {
    // An error reviewing is not evidence the PR is fine.
    const { message } = safeMessage('action-center.runAgentPrReview', err, 'The agent could not complete its own review of this PR');
    return recordAgentReviewState(siteId, draft.id, AGENT_REVIEW_STATE.NEEDS_HUMAN, {
      reason: `${message}. Handing over rather than reporting it ready.`,
    }).catch(() => null);
  }
}

// The category-A execution path.
//
// UNREACHABLE TODAY, and deliberately kept rather than deleted: pr-self-review.js's
// SAFE_TO_FIX_CHECKS is currently empty, because both candidate autofixes
// (formatter/linter autofix, and rewriting content behind a rendering-validation
// failure) require either running the client repository's own tooling — which
// this app never does — or papering over incorrect renderCapabilities metadata.
// See that module's comment for the full reasoning.
//
// This function is the seam where a genuinely executable repair would attach.
// It re-runs this app's OWN validator (the same one that gates every push, not
// a second parallel notion of valid) and reports precisely what it found. It
// never invents a repair, so if it is ever reached before a real repairer
// exists, the outcome is still an honest escalation rather than a guess.
async function attemptSafeSelfRepair(site, draft, review) {
  const files = generatedFilePaths(draft);
  if (!files.length) {
    return { state: AGENT_REVIEW_STATE.NEEDS_HUMAN, pushed: false, reason: 'No recorded generated files for this draft, so no in-scope correction could be identified.', detail: null };
  }

  const validation = await validateRenderingBatch(site, files.map((filePath) => ({ path: filePath, content: null })))
    .catch((err) => ({ ok: false, reason: 'validation-error', error: err.message }));

  if (validation.ok) {
    // Our own content validates, but the client's build check still failed —
    // so the cause is something this app cannot see from the draft alone
    // (their build config, an environment issue, a dependency). Not ours to
    // patch, and not safe to guess at.
    return {
      state: AGENT_REVIEW_STATE.NEEDS_HUMAN, pushed: false,
      reason: `${review.reason} This app's own rendering validation passes against the generated files (${files.join(', ')}), so the failure originates outside this draft's content and cannot be corrected from here.`,
      detail: { revalidated: files, result: 'passed-locally' },
    };
  }

  return {
    state: AGENT_REVIEW_STATE.NEEDS_HUMAN, pushed: false,
    reason: `${review.reason} Re-validation identified: ${validation.error || validation.reason}. Correcting it requires regenerating the content, which produces a new draft rather than a patch to this one, so it is being handed over instead of amended in place.`,
    detail: { revalidated: files, result: 'failed-locally', reason: validation.reason, error: validation.error },
  };
}

// Finds the recommendation a draft belongs to, by the finding they share.
// Prefers a live card over a closed one — the same rule the reconciler uses
// (lib/action-center-reconciler.js), kept identical on purpose so a PR
// closing and a stall reclaiming land on the same row.
async function recommendationForDraft(siteId, draft) {
  if (!draft?.finding_id) return null;
  const { rows } = await pgQuery(
    `SELECT id, status FROM recommendations
      WHERE site_id = $1 AND $2 = ANY(finding_ids)
      ORDER BY (status = 'open') DESC, updated_at DESC
      LIMIT 1`,
    [siteId, draft.finding_id],
  );
  return rows[0] || null;
}

// Records an attempt against whatever recommendation a draft belongs to.
// Best-effort throughout: PR-status reconciliation is driven by a webhook and
// an hourly poll, and neither should fail over a history write.
async function recordAttemptForDraft(siteId, draft, { outcome, reason, retryPolicy }) {
  try {
    const rec = await recommendationForDraft(siteId, draft);
    await recordAttempt(siteId, {
      recommendationId: rec?.id ?? null,
      findingId: draft.finding_id ?? null,
      draftId: draft.id,
      outcome,
      retryPolicy,
      reason,
    });
    return rec;
  } catch (err) {
    console.error(`[action-center] could not record attempt for draft ${draft.id}:`, err.message);
    return null;
  }
}

// Records the attempt AND puts the existing recommendation back on the board.
// Never creates one — reopenRecommendation only ever flips a row that is
// already there, and reports a conflict rather than inserting when another
// open row already covers the same issue.
async function returnFindingToBoard(siteId, draft, { outcome, reason, retryPolicy }) {
  const rec = await recordAttemptForDraft(siteId, draft, { outcome, reason, retryPolicy });
  if (!rec) return;
  try {
    const { reopened, conflictId } = await reopenRecommendation(rec.id);
    if (!reopened) {
      console.log(`[action-center] rec ${rec.id} left closed; open row ${conflictId} already covers it`);
    }
  } catch (err) {
    console.error(`[action-center] could not return rec ${rec.id} to the board:`, err.message);
  }
}

router.post('/action-center/drafts/:id/check-pr-status', async (req, res, next) => {
  try {
    res.json(await checkDraftPrStatus(req.siteId, req.params.id));
  } catch (e) {
    if (e.status) return sendHttpError(res, e);
    next(e);
  }
});

// Restores a merged draft's target file to exactly what it was right
// before this draft's merge — only available for draft types whose writer
// captured a rollback_snapshot at merge time (currently data-array-content.js,
// the generic data-file adapter). Never a silent/direct revert, and never a
// direct/auto-merge onto production either: pushes a real new branch with
// the restored content, then opens a real PR into the site's default branch
// (main) — a human reviews and merges it on GitHub, same as every other
// change. This route only gets the PR open; it doesn't wait for it to merge.
router.post('/action-center/drafts/:id/rollback', async (req, res, next) => {
  try {
    const draft = await getDraft(req.siteId, req.params.id);
    if (!draft) return res.status(404).json({ error: 'Draft not found' });
    if (!draft.rollback_snapshot) return res.status(400).json({ error: 'No rollback snapshot available for this draft.' });

    const siblingCount = await countSiblingDraftsOnBranch(req.siteId, draft.branch_name, draft.id);
    if (siblingCount > 0) {
      return res.status(400).json({ error: `This draft's branch (${draft.branch_name}) is shared with ${siblingCount} other draft(s) — rollback is disabled to avoid clobbering their changes.` });
    }

    const site = await getSiteById(req.siteId);
    const resolved = await resolveImplementerForMerge(draft);
    if (resolved.error) return res.status(400).json({ error: resolved.error });
    const { implementer } = resolved;
    if (typeof implementer.rollback !== 'function') return res.status(400).json({ error: `No rollback available for "${draft.action_type}" yet.` });

    const pushed = await implementer.rollback(site, draft);
    if (!pushed.ok) return res.status(422).json({ error: pushed.error, reason: pushed.reason });

    const opened = await openRollbackPr(site, draft, pushed.branchName);
    if (!opened.ok) return res.status(422).json({ error: opened.error, reason: opened.reason });

    // Rollback PR opened — reopen this draft's finding in Recommendations
    // right away rather than waiting for the PR to merge (see
    // markDraftRolledBack's own comment for why status itself is untouched).
    await markDraftRolledBack(req.siteId, draft.id);

    res.json({ ok: true, prNumber: opened.prNumber, prUrl: opened.prUrl, branchName: pushed.branchName });
  } catch (e) { next(e); }
});

// Has today's run already built what people approved? Then anything approved now is built in tomorrow's run. The screens
// say so, so nobody expects a commit today.
async function builtTodayFor(siteId) {
  try {
    const site = await getSiteById(siteId);
    return (await getPickDay(siteId)) === todayInTz(site?.timezone || 'UTC');
  } catch { return false; }
}

// Content picks: the one-click approval on a content idea the agent found. Saving a pick builds nothing; the next
// scheduled run reads the saved picks and builds them, so a pick can be changed or cleared until then.
// GET also returns the option catalog, so the Content page never carries its own copy of the choices.
// A blog, landing-page or translation option drawn in a real captured page of the site's own template (screenshots), for the approval panel. On demand: each drawing opens a real browser.
router.get('/action-center/content-picks/blog-preview', async (req, res, next) => {
  try {
    const site = await getSiteById(req.siteId);
    const r = await previewOptionLive(site, { generatorId: String(req.query.generatorId || 'blog-outline'), optionKey: String(req.query.option || ''), title: String(req.query.title || ''), pageUrl: req.query.url ? String(req.query.url) : null });
    if (r.ok) return res.json(r);
    res.status(['not-an-article', 'no-reference-article'].includes(r.reason) ? 422 : 502).json({ error: r.error, reason: r.reason });
  } catch (e) { next(e); }
});

// The kinds a caller asked previews for (comma-separated generator ids), limited to kinds that exist; none given = all of them.
const contentKindsFor = (raw) => {
  const want = String(raw || '').split(',').map((x) => x.trim()).filter(Boolean);
  const kinds = want.length ? want.filter((g) => CONTENT_OPTIONS[g]) : Object.keys(CONTENT_OPTIONS);
  return Object.fromEntries(kinds.map((g) => [g, CONTENT_OPTIONS[g]]));
};

// Pictures for some kinds only, so the screen can open on the picks and fill the pictures in. Never waits on the client's own site (lib/content-preview.js).
router.get('/action-center/content-previews', async (req, res, next) => {
  try {
    const site = await getSiteById(req.siteId).catch(() => null);
    const previews = site ? await previewsFor(site, contentKindsFor(req.query.generatorId), { wait: false }).catch(() => ({})) : {};
    res.json({ previews, settling: site ? stylesheetsPending(site) : false }); // settling: the site's fonts are still loading, ask once more in a moment
  } catch (e) { next(e); }
});

router.get('/action-center/content-picks', async (req, res, next) => {
  try {
    // `previews`: each option drawn in this site's own look (lib/content-preview.js); a failure just means sketches. `?previews=none` leaves them out
    // (the screen then asks for them per kind from /content-previews); no value keeps the old all-in-one answer.
    const withPreviews = String(req.query.previews || '') !== 'none';
    const [previews, picks, builtToday] = await Promise.all([
      withPreviews ? getSiteById(req.siteId).then((site) => previewsFor(site, CONTENT_OPTIONS, { wait: false })).catch(() => ({})) : {},
      listContentPicks(req.siteId),
      builtTodayFor(req.siteId),
    ]);
    res.json({ picks, catalog: CONTENT_OPTIONS, previews, builtToday });
  } catch (e) { next(e); }
});

// Approve everything selected on the Content page in one go (the Approve button under the list). All of it is checked
// first; nothing is saved unless every selection is valid. Saving still builds nothing: the next run does.
router.put('/action-center/content-picks', async (req, res, next) => {
  try {
    const list = (req.body || {}).picks;
    const check = validatePickBatch(list);
    if (!check.ok) return res.status(400).json({ error: check.error, index: check.index });
    const saved = [];
    const cleaned = list.map((p) => cleanPickNotes(p.notes));
    const badNotes = cleaned.findIndex((c) => !c.ok);
    if (badNotes >= 0) return res.status(400).json({ error: cleaned[badNotes].error, index: badNotes });
    for (const [i, p] of list.entries()) saved.push(await saveContentPick(req.siteId, { findingId: p.findingId, generatorId: p.generatorId, optionKey: p.optionKey, userId: req.userId || null, notes: cleaned[i].notes }));
    res.json({ saved });
  } catch (e) { next(e); }
});

router.put('/action-center/content-picks/:findingId', async (req, res, next) => {
  try {
    const { generatorId, optionKey } = req.body || {};
    const check = validatePick({ generatorId, optionKey });
    if (!check.ok) return res.status(400).json({ error: check.error });
    const notes = cleanPickNotes((req.body || {}).notes);
    if (!notes.ok) return res.status(400).json({ error: notes.error });
    res.json(await saveContentPick(req.siteId, { findingId: req.params.findingId, generatorId, optionKey, userId: req.userId || null, notes: notes.notes }));
  } catch (e) { next(e); }
});

router.delete('/action-center/content-picks/:findingId', async (req, res, next) => {
  try {
    const ok = await clearContentPick(req.siteId, req.params.findingId);
    if (!ok) return res.status(409).json({ error: 'This pick is already being built, so it can no longer be taken back here.' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Design choices: fixes the agent could not fit into the client's design on its own (it tried, checked each try at
// desktop, tablet and phone width, and published nothing). A pick builds nothing now; the next scheduled run builds it.
router.get('/action-center/design-choices', async (req, res, next) => {
  try { res.json({ items: await listDesignChoices(req.siteId), builtToday: await builtTodayFor(req.siteId) }); } catch (e) { next(e); }
});

// Approve every design choice selected in the Action Center in one go. Each is checked against the options it was
// offered before any is saved. Saving builds nothing; the next run builds each chosen layout.
router.put('/action-center/design-choices/approve', async (req, res, next) => {
  try {
    const list = (req.body || {}).choices;
    if (!Array.isArray(list) || list.length === 0) return res.status(400).json({ error: 'Select an option first.' });
    if (list.length > 100) return res.status(400).json({ error: 'That is too many at once.' });
    const rows = [];
    for (const c of list) {
      const row = await getDesignChoice(req.siteId, c?.id);
      const check = validateDesignPick(row, c?.optionKey);
      if (!check.ok) return res.status(check.status).json({ error: check.error, id: c?.id });
      rows.push([row, c.optionKey]);
    }
    const items = [];
    for (const [row, optionKey] of rows) items.push(await chooseDesignOption(req.siteId, row.id, optionKey, req.userId || null));
    res.json({ items });
  } catch (e) { next(e); }
});

router.put('/action-center/design-choices/:id/choice', async (req, res, next) => {
  try {
    const row = await getDesignChoice(req.siteId, req.params.id);
    const check = validateDesignPick(row, (req.body || {}).optionKey);
    if (!check.ok) return res.status(check.status).json({ error: check.error });
    res.json(await chooseDesignOption(req.siteId, row.id, req.body.optionKey, req.userId || null));
  } catch (e) { next(e); }
});

router.delete('/action-center/design-choices/:id/choice', async (req, res, next) => {
  try {
    const row = await clearDesignChoice(req.siteId, req.params.id);
    if (!row) return res.status(409).json({ error: 'This choice is already being built, so it can no longer be taken back here.' });
    res.json(row);
  } catch (e) { next(e); }
});

router.delete('/action-center/drafts/:id', async (req, res, next) => {
  try {
    const ok = await deleteDraft(req.siteId, req.params.id);
    if (!ok) return res.status(404).json({ error: 'Draft not found, or already implemented (an implemented draft is the audit record of a real shipped change and can\'t be discarded)' });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

export default router;
