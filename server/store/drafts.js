import { query } from '../db.js';
import { isVerifiableDraft, createPendingVerification, getWatchlistItemByFindingId } from './fix-verifications.js';
import { sanitizeForCustomer } from '../lib/errors.js';
import { classifyAbandonReason, RETRY_POLICY, DESIGN_DEFERRAL_FRAGMENTS } from '../lib/attempt-classification.js';
import { takeSlot, giveBackSlot, isAutonomousSource } from './autonomous-slots.js';
import { AUTONOMOUS_DRAFT_SOURCES } from '../lib/autonomous-quota.js';
import { isPromptAdditionDraft, PROMPT_ADDITION_SQL } from '../lib/blog-day.js';

// CRUD for the drafts table, plus its approval lifecycle:
// draft/edited -> submitted_for_approval -> approved -> implemented. There's
// still no CMS integration to push content to — "implemented" means a
// person put the approved content live on the real site and told the
// dashboard so, the same real-evidence pattern hasDraftSince() already
// leans on for the Watchlist, one step further along.

export async function createDraft(siteId, { actionType, source, findingOrigin, input, content, findingId, gateResolvedPatterns, renderedBody, targetFilePath, memoryRefId }) {
  // original_content (migration 091) is the generator's first output,
  // frozen here and never touched again — updateDraft below only ever
  // writes `content`, so a later diff of the two is how
  // auto-remediation.js's approval-time lesson extraction knows whether a
  // human corrected this draft before approving it. gate_resolved_patterns
  // (migration 093) is which validation-rule hits this generation needed a
  // self-correction for, if any — see generateDraft's learning-system
  // comment (routes/action-center.js) for how approveAndPublishDraft later
  // confirms it. renderedBody/targetFilePath (migration 095) are the
  // generation-time-precomputed, rendering-gate-validated final output for
  // net-new-content action types — see frontend.js's resolveTargetAndBody
  // fast path for how they're consumed at apply/preview time. Both null for
  // an action type this doesn't apply to (marker-merge types, which must
  // still compute their splice fresh against the live file at apply time).
  // AUTONOMOUS work takes a slot from the site's atomic daily ceiling BEFORE the row exists (store/autonomous-slots.js).
  // A human clicking Generate (source 'manual' / action-center) is not autonomous and never takes one. If the slot cannot
  // be taken this throws AutonomousCeilingError, which callers treat as "the day is full", never as a failed item.
  const takesSlot = isAutonomousSource(source) && !isPromptAdditionDraft(actionType, findingId);
  if (takesSlot) await takeSlot(siteId);
  try {
    const { rows } = await query(
      `INSERT INTO drafts (site_id, action_type, source, finding_origin, input, content, original_content, finding_id, gate_resolved_patterns, rendered_body, target_file_path, memory_ref_id)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [siteId, actionType, source ?? null, findingOrigin ?? null, JSON.stringify(input ?? {}), JSON.stringify(content), findingId || null, gateResolvedPatterns || null, renderedBody ?? null, targetFilePath ?? null, memoryRefId ?? null]
    );
    return rows[0];
  } catch (err) {
    // No row was created, so the slot was not spent.
    if (takesSlot) await giveBackSlot(siteId);
    // drafts_site_finding_id_unique (migration 118) — the DB-level backstop
    // for generateDraft()'s app-level getDraftByFindingId-then-insert check.
    // That check-then-insert has a real window (up to two LLM generation
    // attempts, the Quality Gate, and Design Agent resolution can all run
    // between the read and this insert), which the two Analyst->Node paths
    // (drafts.py's direct MCP push and auto-remediation.js's recommendation
    // pull) can both fall into for the same finding_id. A losing concurrent
    // insert here is not a real failure — the winner's row already
    // represents this finding — so return it exactly as the app-level check
    // would have, instead of throwing a duplicate-key error up to the caller.
    if (err.code === '23505' && err.constraint === 'drafts_site_finding_id_unique' && findingId) {
      const existing = await getDraftByFindingId(siteId, findingId);
      if (existing) return existing;
    }
    throw err;
  }
}

// Correlated subquery, not a separate lookup — avoids an N+1 query on the
// drafts list view. Naturally evaluates to 0 when branch_name IS NULL,
// since NULL = NULL is never true in SQL.
const SIBLING_COUNT_SELECT = `d.*, (
  SELECT COUNT(*)::int FROM drafts d2
  WHERE d2.site_id = d.site_id AND d2.branch_name = d.branch_name AND d2.id != d.id
) AS sibling_count`;

export async function listDrafts(siteId, { actionType, status, limit } = {}) {
  const conditions = ['d.site_id = $1'];
  const values = [siteId];
  if (actionType) { values.push(actionType); conditions.push(`d.action_type = $${values.length}`); }
  if (status) { values.push(status); conditions.push(`d.status = $${values.length}`); }
  let sql = `SELECT ${SIBLING_COUNT_SELECT} FROM drafts d WHERE ${conditions.join(' AND ')} ORDER BY d.created_at DESC`;
  if (limit) { values.push(limit); sql += ` LIMIT $${values.length}`; }
  const { rows } = await query(sql, values);
  return rows;
}

// The newest geo-audit report's overall score, and nothing else. The agent
// status list used to call listDrafts(siteId, { actionType: 'geo-audit' }) —
// EVERY geo-audit draft, all columns (content, original_content,
// rollback_snapshot, ...) plus the sibling-count subquery per row — only to
// read `[0].content.score.overall`. Same ordering listDrafts uses
// (created_at DESC), so it picks the same row; returns null when there is no
// draft or no numeric score, exactly as the old `?.` chain did.
export async function getLatestGeoAuditScore(siteId) {
  const { rows } = await query(
    `SELECT content #> '{score,overall}' AS overall
       FROM drafts
      WHERE site_id = $1 AND action_type = 'geo-audit'
      ORDER BY created_at DESC
      LIMIT 1`,
    [siteId]
  );
  return rows[0]?.overall ?? null;
}

// The Action Center's unfiltered "whole board" load — what listDrafts
// itself used to be called with directly, and what grew without bound as
// autonomous shipping accumulated history (site 1: 1,631 draft rows, ~7MB
// raw before JSON serialization, EACH one also paying SIBLING_COUNT_SELECT's
// own correlated subquery — see routes/action-center.js's real incident:
// this made GET /action-center/drafts slow/fail outright, and the client's
// own error handling (`.catch(() => setDrafts([]))`) silently turned that
// into "Drafts (0)" / "Done (0)" with no visible error at all).
//
// ACTIVE work (not yet terminal) is always returned in FULL — it's what a
// human needs to see everything that still needs a decision on, and is
// naturally small: in-flight autonomous work only, reclaimed by
// action-center-reconciler.js once genuinely stale. Terminal rows are
// where the unbounded growth actually happened:
//   - 'abandoned' is never rendered by the Action Center UI at all
//     (ActionCenter.jsx's own nonImplementedDrafts/implementedDrafts
//     filters both discard it) — excluded here rather than fetched and
//     thrown away client-side on every single page load.
//   - 'implemented' IS rendered (the Done tab), but only the most recent
//     `implementedLimit` are useful to browse at once; real full history
//     is still reachable via listDrafts(siteId, { status: 'implemented' })
//     directly when something actually needs it (an export, an audit).
// Tab badge counts must NOT be derived from this capped result — see
// countDraftsByLifecycle below, which is exact regardless of any cap here.
export async function listDraftsForBoard(siteId, { implementedLimit = 150 } = {}) {
  const select = await boardSiblingCountSelect();
  const [active, implemented] = await Promise.all([
    query(
      `SELECT ${select} FROM drafts d WHERE d.site_id = $1 AND d.status NOT IN ('implemented', 'abandoned') ORDER BY d.created_at DESC`,
      [siteId]
    ),
    query(
      `SELECT ${select} FROM drafts d WHERE d.site_id = $1 AND d.status = 'implemented' ORDER BY d.created_at DESC LIMIT $2`,
      [siteId, implementedLimit]
    ),
  ]);
  return [...active.rows, ...implemented.rows];
}

// Columns the Action Center BOARD never reads. web/src has zero references to
// any of them (grep-verified 2026-10-01), yet SELECT d.* shipped all five on
// every board load — original_content alone is a second full copy of
// `content`, which is why the board was ~7MB per call at ~1,600 drafts. The
// full row is still served per-draft by getDraft (GET /action-center/drafts/:id)
// and listDrafts; only this one list endpoint is slimmed. DraftModal opens from
// the list row, so the columns IT reads (rollback_snapshot, render_mode_confirm,
// validation_status, gsc_notification) deliberately stay.
const BOARD_OMITTED_COLUMNS = new Set([
  'original_content', 'revision_history', 'rendered_body', 'agent_review_detail', 'target_provenance',
]);

// Postgres has no SELECT * EXCEPT, and a hardcoded column list would silently
// hide every column a later migration adds. So read the live column list once
// per process and subtract the omitted set. On any failure fall back to d.*
// (the old behavior: bigger, never wrong) and do NOT cache the failure.
let boardColumnsPromise = null;
async function loadBoardColumns() {
  try {
    const { rows } = await query(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = 'drafts' ORDER BY ordinal_position`
    );
    const cols = rows.map((r) => r.column_name).filter((c) => !BOARD_OMITTED_COLUMNS.has(c));
    return cols.length ? cols.map((c) => `d."${c.replace(/"/g, '""')}"`).join(', ') : null;
  } catch {
    return null;
  }
}
async function boardSiblingCountSelect() {
  boardColumnsPromise ??= loadBoardColumns();
  const cols = await boardColumnsPromise;
  if (!cols) { boardColumnsPromise = null; return SIBLING_COUNT_SELECT; }
  return SIBLING_COUNT_SELECT.replace('d.*', cols);
}

// Cheap, always-accurate counts for the Action Center's tab badges — a
// single GROUP BY, never fetches a draft row's own content/params. Exists
// specifically so a badge count is never wrong just because the LIST
// underneath it (listDraftsForBoard) was capped — the two are deliberately
// independent data sources for the same page.
export async function countDraftsByLifecycle(siteId) {
  const { rows } = await query(
    `SELECT status, COUNT(*)::int AS n,
            COUNT(*) FILTER (WHERE status = 'implemented' AND implemented_at >= now() - interval '7 days')::int AS n_this_week
       FROM drafts WHERE site_id = $1 GROUP BY status`,
    [siteId]
  );
  const byStatus = Object.fromEntries(rows.map((r) => [r.status, r.n]));
  const implemented = byStatus.implemented || 0;
  const abandoned = byStatus.abandoned || 0;
  const submittedForApproval = byStatus.submitted_for_approval || 0;
  const total = rows.reduce((s, r) => s + r.n, 0);
  const implementedThisWeek = rows.reduce((s, r) => s + (r.n_this_week || 0), 0);
  return {
    total,
    nonImplemented: total - implemented - abandoned,
    implemented,
    abandoned,
    submittedForApproval,
    implementedThisWeek,
  };
}

export async function getDraft(siteId, id) {
  const { rows } = await query(
    `SELECT ${SIBLING_COUNT_SELECT} FROM drafts d WHERE d.site_id = $1 AND d.id = $2`,
    [siteId, id]
  );
  return rows[0] || null;
}

// Counts other draft rows on this site sharing this exact branch_name —
// gates Rollback, since whole-file snapshot/restore is only safe when a
// draft is genuinely alone on its branch; a shared batch branch may hold
// sibling drafts' edits to the same or a different file that a whole-file
// restore would silently clobber. Returns 0 for a draft with no branch_name
// yet (nothing to share).
export async function countSiblingDraftsOnBranch(siteId, branchName, excludeId) {
  if (!branchName) return 0;
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts WHERE site_id = $1 AND branch_name = $2 AND id != $3`,
    [siteId, branchName, excludeId]
  );
  return rows[0].n;
}

// Content-only edit — only valid pre-approval, OR while a reviewer has sent
// it back for changes ('revision_requested' — Phase 3 approval workflow,
// see requestDraftRevision below). Without the status guard, this would
// silently force ANY draft (including an already-approved or already-
// implemented one) back to 'edited', stranding stale approved_at/approved_by/
// implemented_at values on a row that now claims to be back at square one.
//
// rendered_body/target_file_path (migration 095) are always cleared here —
// a human editing `content` invalidates whatever was precomputed from the
// OLD content at generation time; frontend.js's resolveTargetAndBody falls
// through to a fresh, correct recompute the moment either is NULL, so an
// edited draft is never applied using stale pre-edit output.
export async function updateDraft(siteId, id, { content }) {
  const { rows } = await query(
    `UPDATE drafts SET content = $1, status = 'edited', updated_at = now(), rendered_body = NULL, target_file_path = NULL
     WHERE site_id = $2 AND id = $3 AND status IN ('draft', 'edited', 'revision_requested')
     RETURNING *`,
    [JSON.stringify(content), siteId, id]
  );
  return rows[0] || null;
}

// A person's edit of one part of a draft waiting for approval (the click-to-edit box): the new content is saved and the draft stays where it is in the approval flow. updateDraft above
// only takes drafts nobody has submitted yet and turns them into 'edited'; a client reviewing a draft is looking at a 'submitted_for_approval' one, so an edit there saved nothing.
// The prepared file (rendered_body, target_file_path) is cleared so it is rebuilt from the new content, and approving still re-validates everything.
// `expectedUpdatedAt` (the draft's updated_at as the editor read it) is a version check: if the draft was saved by someone else, or moved on, since then, nothing is written and the
// caller reports "this draft changed", instead of the second save silently replacing the first one's edit. Millisecond precision is compared (a JS Date cannot carry more).
// `includeApproved` is for the push step only, adding verified sources to a post already approved (lib/ensure-sources.js).
export async function updateDraftContentInPlace(siteId, id, { content, expectedUpdatedAt = null, includeApproved = false }) {
  const { rows } = await query(
    `UPDATE drafts SET content = $1, updated_at = now(), rendered_body = NULL, target_file_path = NULL
     WHERE site_id = $2 AND id = $3 AND (status IN ('draft', 'edited', 'revision_requested', 'submitted_for_approval') OR ($5 AND status = 'approved'))
       AND ($4::timestamptz IS NULL OR date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $4::timestamptz))
     RETURNING *`,
    [JSON.stringify(content), siteId, id, expectedUpdatedAt ? new Date(expectedUpdatedAt).toISOString() : null, includeApproved]
  );
  return rows[0] || null;
}

// Guarded like every other draft-mutating function above — an 'implemented'
// draft is the only record that a real, live production change came from
// this app at all (the file change itself lives on in the merged GitHub PR
// regardless, but THIS row is the only link back to which draft/finding
// produced it). Deleting it destroys that audit trail for no operational
// benefit: an implemented draft is terminal and isn't blocking anything a
// discard would unblock. DraftModal.jsx already hides the Discard button
// once a draft is implemented, but that's UI-only — this is the real
// boundary, enforced for every caller (API route, MCP tool, script alike).
export async function deleteDraft(siteId, id) {
  const { rowCount } = await query(
    `DELETE FROM drafts WHERE site_id = $1 AND id = $2 AND status != 'implemented'`,
    [siteId, id]
  );
  return rowCount > 0;
}

// draft/edited -> submitted_for_approval. Only valid from an unsubmitted state.
export async function submitDraftForApproval(siteId, id) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'submitted_for_approval', updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status IN ('draft', 'edited')
     RETURNING *`,
    [siteId, id]
  );
  return rows[0] || null;
}

// submitted_for_approval -> approved. `approvedBy` is the approving user's
// id (req.userId) — who signed off, for the same reason git blame matters.
export async function approveDraft(siteId, id, approvedBy) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'approved', approved_at = now(), approved_by = $3, updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status = 'submitted_for_approval'
     RETURNING *`,
    [siteId, id, approvedBy]
  );
  return rows[0] || null;
}

// approved -> branch_pushed. Only ever called after an implementer's
// apply() has already succeeded against the real GitHub repo (a real
// branch, forked from stage, with the real change now exists — not merged
// yet) — this persists real evidence, it doesn't create it. Staff reviews
// the real diff (Draft Preview panel — same computation, now confirmed
// pushed) before the separate mergeToStage step below.
// `appliedFiles` ([{filePath, matchedVia, matchedFrom}]) is optional — only
// broken-link-fix's pushBrokenLinkFixBranch (server/implementers/backend.js)
// supplies it today, so previewLiveBrokenLinkFix can re-check exactly the
// files that were actually touched (including a code-search match that
// isn't re-derivable from url_file_map alone) rather than re-resolving live
// on every preview click. null/undefined for every other action type, same
// as before this param existed.
// targetProvenance is page-resolution.js's resolvePageSource() output for
// this draft's target — what actually renders the page, whether that's
// shared, and what editing it would affect. null for anything the caller
// couldn't or didn't resolve (e.g. site-level generators with no single
// page), same as appliedFiles above.
// cmsDocumentId/cmsReviewUrl are the CMS path's counterpart to branchName: for
// a Sanity-routed draft there is no branch, and the "where the staged change
// lives" identifier is a draft document id. Recorded here rather than only at
// awaiting_publish so mergeToStage has it — the same reason branch_name is
// written at this step and not at pr_opened. NULL for every GitHub-path draft.
// Saves the page-type classification (generators/lib/content-type.js) onto a draft that has none — a draft made before classification
// existed — so later steps read it instead of re-deriving it. Only fills a gap: it never overwrites a stored classification, and it
// changes nothing else about the draft (no status or timestamp), because this is bookkeeping, not an edit.
export async function saveDraftPageClassification(siteId, id, classification) {
  if (!classification || typeof classification !== 'object') return null;
  const pageType = classification.status === 'resolved' && classification.pageType ? classification.pageType : null;
  const { rows } = await query(
    `UPDATE drafts
        SET input = COALESCE(input, '{}'::jsonb)
                    || jsonb_build_object('pageClassification', $3::jsonb)
                    || CASE WHEN $4::text IS NOT NULL THEN jsonb_build_object('pageType', $4::text) ELSE '{}'::jsonb END
      WHERE site_id = $1 AND id = $2 AND NOT (COALESCE(input, '{}'::jsonb) ? 'pageClassification')
      RETURNING id`,
    [siteId, id, JSON.stringify(classification), pageType],
  );
  return rows[0] || null;
}

export async function markDraftBranchPushed(siteId, id, { branchName, implementerId, renderMode = null, appliedFiles = null, targetProvenance = null, cmsDocumentId = null, cmsReviewUrl = null }) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'branch_pushed', branch_name = $3, implementer_id = $4, render_mode = $5,
       apply_error = NULL, render_mode_confirm = NULL, updated_at = now(),
       content = CASE WHEN $6::jsonb IS NOT NULL THEN content || jsonb_build_object('appliedFiles', $6::jsonb) ELSE content END,
       target_provenance = COALESCE($7::jsonb, target_provenance),
       cms_document_id = COALESCE($8, cms_document_id),
       cms_review_url = COALESCE($9, cms_review_url)
     WHERE site_id = $1 AND id = $2 AND status = 'approved'
     RETURNING *`,
    [siteId, id, branchName, implementerId, renderMode, appliedFiles ? JSON.stringify(appliedFiles) : null, targetProvenance ? JSON.stringify(targetProvenance) : null, cmsDocumentId, cmsReviewUrl]
  );
  return rows[0] || null;
}

// branch_pushed -> merged_to_stage. Only ever called after an implementer's
// mergeToStage() has already succeeded against the real GitHub repo (a real
// merge commit on `stage`, which auto-deploys per the company's real CI/CD
// convention — no PR involved) — this persists real evidence, it doesn't
// create it.
// `rollbackSnapshot` ({filePath, content}) is optional — only writers that
// implement rollback() (see server/implementers/adapters/) supply one, by
// fetching the file's content BEFORE their mergeToStage() actually merges.
// null for every other draft type, same as before this column existed.
export async function markDraftMergedToStage(siteId, id, { mergeSha, mergeUrl, rollbackSnapshot = null }) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'merged_to_stage', stage_merge_sha = $3, stage_merge_url = $4,
       stage_merged_at = now(), apply_error = NULL, render_mode_confirm = NULL, updated_at = now(),
       rollback_snapshot = CASE WHEN $5::jsonb IS NULL THEN rollback_snapshot ELSE COALESCE(rollback_snapshot, '{}'::jsonb) || $5::jsonb END
     WHERE site_id = $1 AND id = $2 AND status = 'branch_pushed'
     RETURNING *`,
    [siteId, id, mergeSha, mergeUrl, rollbackSnapshot ? JSON.stringify(rollbackSnapshot) : null]
  );
  return rows[0] || null;
}

// branch_pushed -> pr_opened. Only ever called after an implementer's
// mergeToStage() has already succeeded in opening a real PR against the
// real GitHub repo (branch_name unchanged, now paired with a real PR number/
// URL) — this persists real evidence, it doesn't create it. `pr_number`/
// `pr_url`/`pr_state` are pre-existing columns from migration 029 (an
// earlier, abandoned PR-based design) reused here rather than adding new
// ones. `rollbackSnapshot` follows the same optional, writer-supplied
// pattern as markDraftMergedToStage below.
// The action types of every draft already on a batch branch, so the router (lib/pr-routing.js) decides from the WHOLE day.
/** The drafts on one batch branch, as much as the visual gate needs to know what the batch meant to change. */
export async function listBatchDraftsForGate(siteId, branchName) {
  if (!branchName) return [];
  const { rows } = await query(`SELECT id, action_type, input FROM drafts WHERE site_id = $1 AND branch_name = $2 AND status <> 'abandoned'`, [siteId, branchName]);
  return rows;
}

export async function listBatchActionTypes(siteId, branchName) {
  if (!branchName) return [];
  const { rows } = await query(`SELECT DISTINCT action_type FROM drafts WHERE site_id = $1 AND branch_name = $2 AND action_type IS NOT NULL`, [siteId, branchName]);
  return rows.map((r) => r.action_type);
}

// Records which branch a batch's pull request really targets (main or stage) on every draft sharing that branch.
export async function setBatchPrBase(siteId, branchName, baseBranch) {
  if (!branchName || !baseBranch) return 0;
  const { rowCount } = await query(`UPDATE drafts SET pr_base_branch = $3, updated_at = now() WHERE site_id = $1 AND branch_name = $2`, [siteId, branchName, baseBranch]);
  return rowCount;
}

export async function markDraftPrOpened(siteId, id, { prNumber, prUrl, rollbackSnapshot = null }) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'pr_opened', pr_number = $3, pr_url = $4, pr_state = 'open',
       apply_error = NULL, render_mode_confirm = NULL, updated_at = now(),
       rollback_snapshot = CASE WHEN $5::jsonb IS NULL THEN rollback_snapshot ELSE COALESCE(rollback_snapshot, '{}'::jsonb) || $5::jsonb END,
       -- The base the router already recorded for this batch wins; only a draft that never went through it falls back to the site's config.
       pr_base_branch = COALESCE(NULLIF(pr_base_branch, ''), (SELECT COALESCE(NULLIF(pr_target_branch, ''), NULLIF(repo_default_branch, ''), 'main') FROM sites WHERE id = $1))
     WHERE site_id = $1 AND id = $2 AND status = 'branch_pushed'
     RETURNING *`,
    [siteId, id, prNumber, prUrl, rollbackSnapshot ? JSON.stringify(rollbackSnapshot) : null]
  );
  return rows[0] || null;
}

// The files a push wrote, each with its content before and after (github-ops.js pushDraftBranch). A re-push that builds on this
// draft's own earlier push keeps the original `before`; anything else is a fresh attempt and replaces the entry.
export function mergeSnapshotFiles(existing = [], incoming = []) {
  const byPath = new Map(existing.map((f) => [f.path, f]));
  for (const f of incoming) {
    const prev = byPath.get(f.path);
    byPath.set(f.path, prev && f.before === prev.after ? { ...f, before: prev.before } : f);
  }
  return [...byPath.values()];
}

export async function recordDraftFileSnapshot(siteId, id, files) {
  const { rows } = await query('SELECT rollback_snapshot FROM drafts WHERE site_id = $1 AND id = $2', [siteId, id]);
  if (!rows[0]) return;
  const merged = mergeSnapshotFiles(rows[0].rollback_snapshot?.files, files);
  await query(
    `UPDATE drafts SET rollback_snapshot = COALESCE(rollback_snapshot, '{}'::jsonb) || $3::jsonb WHERE site_id = $1 AND id = $2`,
    [siteId, id, JSON.stringify({ files: merged })]
  );
}

// Records the agent's own review of the PR it opened (migration 146).
//
// Does NOT touch drafts.status — deliberately. status is the change's journey
// to being live and stays 'pr_opened' throughout; this column is the separate
// question of whether the agent has finished checking its own work. Keeping
// them apart is what lets listDraftsAwaitingPrCheck and markDraftImplemented
// keep working unchanged, and is also why the agent structurally cannot
// produce a merged state: 'merged' is not a value this column accepts, and
// 'implemented' still requires GitHub-confirmed pr_state='merged'.
//
// bumpFixAttempt increments the corrective-push counter that bounds the fix
// loop. Incremented when a fix is actually pushed, never merely attempted, so
// the bound counts real changes to the PR rather than passes over it.
export async function recordAgentReviewState(siteId, id, state, detail = {}, { bumpFixAttempt = false } = {}) {
  const { rows } = await query(
    `UPDATE drafts
        SET agent_review_state = $3,
            agent_review_detail = $4::jsonb,
            agent_fix_attempts = agent_fix_attempts + $5,
            updated_at = now()
      WHERE site_id = $1 AND id = $2
      RETURNING *`,
    [siteId, id, state, JSON.stringify({ ...detail, recordedAt: new Date().toISOString() }), bumpFixAttempt ? 1 : 0]
  );
  return rows[0] || null;
}

// branch_pushed -> awaiting_publish. The CMS counterpart of markDraftPrOpened:
// an adapter has written a real, reviewable draft document to the CMS
// (server/implementers/adapters/sanity-document.js writes `drafts.<id>` in
// Sanity) and a human must publish it. Like pr_opened, this persists real
// evidence rather than creating it — apply() already wrote the document AND
// read it back to confirm the fields took effect before this is called.
//
// Nothing in this app publishes. This status is where the autonomous system's
// responsibility ends, exactly as pr_opened is on the GitHub side.
export async function markDraftAwaitingPublish(siteId, id, { cmsDocumentId, cmsReviewUrl = null }) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'awaiting_publish', cms_document_id = $3, cms_review_url = $4,
       apply_error = NULL, render_mode_confirm = NULL, updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status = 'branch_pushed'
     RETURNING *`,
    [siteId, id, cmsDocumentId, cmsReviewUrl]
  );
  return rows[0] || null;
}

// awaiting_publish -> implemented, on real evidence a human published.
// Separate from markDraftImplemented's own guards because the evidence differs
// in kind: there is no PR to ask GitHub about, so the caller
// (adapters/sanity-document.js's publishSanityDraft, reached only from an
// explicit human action) must have already re-read the PUBLISHED document and
// confirmed it carries the change. Passing that read-back is the precondition
// for calling this — same "persists evidence, doesn't create it" rule as every
// other transition in this file.
export async function markCmsDraftPublished(siteId, id) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'implemented', implemented_at = now(), cms_published_at = now(), updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status = 'awaiting_publish'
     RETURNING *`,
    [siteId, id]
  );
  return rows[0] || null;
}

// Every draft still awaiting a merge confirmation for a given PR — a batch
// branch can carry several drafts sharing one PR number (see
// implementers/lib/github-ops.js's openPrForBranch), so a single "this PR
// merged" event (the GitHub webhook, server/routes/webhooks.js) must fan out
// to all of them, not just one. Scoped to status = 'pr_opened' so a draft
// that's already implemented (or never got this far) is never touched twice.
export async function listDraftsAwaitingPrCheck(siteId, prNumber) {
  const { rows } = await query(
    `SELECT * FROM drafts WHERE site_id = $1 AND pr_number = $2 AND status = 'pr_opened'`,
    [siteId, prNumber]
  );
  return rows;
}

// Pure annotation write, no status guard — same pattern as
// recordGscNotification below. Used by the Check PR Status action to record
// GitHub's real current PR state ('open'/'closed') when it hasn't merged
// yet; the 'merged' case instead goes through markDraftImplemented (below),
// since that's a real lifecycle transition, not just an annotation.
export async function recordPrState(siteId, id, prState, mergeableState = null) {
  const { rows } = await query(
    'UPDATE drafts SET pr_state = $3, pr_mergeable_state = $4, updated_at = now() WHERE site_id = $1 AND id = $2 RETURNING *',
    [siteId, id, prState, mergeableState]
  );
  return rows[0] || null;
}

// WHO merged it and when, exactly as GitHub reports it (migration 271). `human_merged` is a fact about a PERSON: mergedByType is GitHub's own account type
// ('User' / 'Bot'); nothing here guesses. First write wins (COALESCE): a later poll never rewrites who merged. Pure annotation, no status guard.
export async function recordPrMerge(siteId, id, { mergedBy = null, mergedByType = null, mergedAt = null } = {}) {
  const { rows } = await query(
    `UPDATE drafts SET merged_by = COALESCE(merged_by, $3), merged_by_type = COALESCE(merged_by_type, $4), merged_at = COALESCE(merged_at, $5::timestamptz, now()), updated_at = now()
      WHERE site_id = $1 AND id = $2 RETURNING *`,
    [siteId, id, mergedBy, mergedByType, mergedAt]
  );
  return rows[0] || null;
}

// Pure annotation write, shallow-merged (Postgres `||`) rather than
// overwritten — the Approval Gate (routes/lib/approval-gate.js) has more
// than one writer for this one column over a draft's lifecycle:
// approveAndPublishDraft writes `qualityGate`/`renderingConfig`
// synchronously at approval time, checkDraftPrStatus writes `clientBuild`
// later, asynchronously, once a real PR/check exists. A full-row overwrite
// here would let whichever call lands second silently erase the other's
// result — the shallow merge means each caller only ever touches the
// top-level key(s) it actually knows about. Same no-status-guard,
// annotation-only shape as recordPrState/recordGscNotification above: this
// never represents a lifecycle transition on its own.
export async function recordValidationStatus(siteId, id, partial) {
  const { rows } = await query(
    `UPDATE drafts SET validation_status = COALESCE(validation_status, '{}'::jsonb) || $3::jsonb, updated_at = now()
     WHERE site_id = $1 AND id = $2
     RETURNING *`,
    [siteId, id, JSON.stringify({ ...partial, checkedAt: new Date().toISOString() })]
  );
  return rows[0] || null;
}

// Best-effort record of the post-merge Search Console notification result
// (multi-tenant refactor Part 3) — does not gate or change draft status;
// this is pure audit visibility for Action Center, called after
// markDraftMergedToStage has already succeeded. No WHERE-status guard like
// the other transition functions since this never represents a lifecycle
// transition, just an annotation on whichever row already exists.
export async function recordGscNotification(siteId, id, result) {
  await query(
    'UPDATE drafts SET gsc_notification = $3 WHERE site_id = $1 AND id = $2',
    [siteId, id, JSON.stringify({ ...result, attemptedAt: new Date().toISOString() })]
  );
}

// Records a push-branch (apply()) failure without changing status, so
// "Push Branch" is simply retryable once the underlying issue (missing
// mapping, GitHub error) is fixed — never leaves a draft stuck in a broken
// state.
// Defense-in-depth net (server/lib/errors.js) right at the boundary this
// column is rendered from verbatim (web/src/components/DraftModal.jsx's
// "Deployment Attempt Failed" banner) — every known caller already builds a
// sanitized message before reaching here, but this is the one place that
// stops a future caller's mistake from ever reaching the customer, not just
// today's known call sites.
export async function recordApplyFailure(siteId, id, errorMessage, renderModeInfo = null) {
  const safeError = sanitizeForCustomer(errorMessage, 'This change could not be applied — our team has been notified.');
  const { rows } = await query(
    `UPDATE drafts SET apply_error = $3, render_mode_confirm = $4, updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status = 'approved'
     RETURNING *`,
    [siteId, id, safeError, renderModeInfo ? JSON.stringify(renderModeInfo) : null]
  );
  return rows[0] || null;
}

// Both action types render their own visible accordion-style Q&A block
// (see render-inspector.js's INSPECTABLE_ACTION_TYPES comment) and so both
// count against the same sitewide visible-FAQ cap/dedup — a page that
// already has one from either mechanism must not get a second one from the
// other. Shared by every query below that used to check 'faq' alone.
const VISIBLE_FAQ_ACTION_TYPES = ['faq', 'qa-content'];

// Has this tool EVER shipped real FAQ/Q&A content for this site — visible
// OR schema-only, unlike the visible-FAQ-cap queries below which only count
// the visible mechanism. Used by faq-onboarding-check.js to decide whether
// a genuinely new client has zero FAQ coverage anywhere and needs one
// proactively generated, rather than waiting for a reactive finding.
// 'pr_opened' or later (not just 'branch_pushed') — a real PR is the bar
// for "this tool produced something", same reasoning as
// hasImplementedVisibleFaqForPage's own status filter one function below.
export async function hasAnyFaqDraftEver(siteId) {
  const { rows } = await query(
    `SELECT 1 FROM drafts
      WHERE site_id = $1 AND action_type = ANY($2::text[])
        AND status IN ('pr_opened', 'implemented')
      LIMIT 1`,
    [siteId, VISIBLE_FAQ_ACTION_TYPES]
  );
  return rows.length > 0;
}

// Every page on this site with a live, actually-applied visible FAQ block —
// render_mode is only ever set from markDraftBranchPushed onward, so this
// naturally only counts drafts with a real GitHub branch already pushed.
// Feeds the sitewide visible-FAQ cap in render-inspector.js's
// inspectRenderMode, so visible FAQ blocks stay selective across a site.
export async function countVisibleFaqDrafts(siteId) {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts WHERE site_id = $1 AND action_type = ANY($2::text[]) AND render_mode = 'visible'`,
    [siteId, VISIBLE_FAQ_ACTION_TYPES]
  );
  return rows[0].n;
}

// The true sitewide count the visible-FAQ cap must be checked against:
// pages this tool itself gave a visible FAQ (countVisibleFaqDrafts) PLUS
// pages that already had one organically before this tool ever ran
// (site.visible_faq_baseline, migration 074, set via the staff-triggered
// "Recalculate FAQ baseline" action). Using countVisibleFaqDrafts alone
// would let a site's total visible-FAQ pages exceed visible_faq_cap once
// any pre-existing organic FAQs are counted in.
//
// Purely historical — a page counted here forever counts, even if its
// visible FAQ was later removed (a manual edit, a revert, a redesign
// outside this tool). implementers/lib/faq-render-mode.js's
// countCurrentlyVisibleFaqPages is the live-state-verified version of this
// same total, and is what actually gates new visible-FAQ decisions —
// this function stays as the cheap/instant hint path and for any caller
// that only needs the historical figure, not a real-time cap check.
export async function countVisibleFaqPages(site) {
  return (await countVisibleFaqDrafts(site.id)) + (site.visible_faq_baseline || 0);
}

// One row per page this tool ever pushed a visible FAQ to (see
// countVisibleFaqDrafts above for why render_mode = 'visible' alone is
// enough to mean "a real branch was pushed") — the candidate set
// faq-render-mode.js's countCurrentlyVisibleFaqPages re-checks against each
// page's CURRENT live content, since a historical push is not proof the FAQ
// is still there today.
export async function distinctVisibleFaqDraftPages(siteId) {
  const { rows } = await query(
    `SELECT DISTINCT COALESCE(content->>'page', input->>'page') AS page
     FROM drafts
     WHERE site_id = $1 AND action_type = ANY($2::text[]) AND render_mode = 'visible'
       AND COALESCE(content->>'page', input->>'page') IS NOT NULL`,
    [siteId, VISIBLE_FAQ_ACTION_TYPES]
  );
  return rows.map((r) => r.page);
}

// Cross-mechanism duplicate guard for lib/faq-render-mode.js: marker-merge
// (an HTML splice into a template file) and the data-array-content adapter
// (writing into a data file the site's own component renders) are two
// independent ways a page can end up with a visible FAQ, and neither can see
// the other's published output by scanning file content alone — a data
// file's raw JSON has no HTML signal, and a template that renders from a
// data file at build time may have no FAQ-shaped markup in its own source at
// all. The drafts table is the one place both mechanisms' history is
// visible, so this is checked before either one decides to publish a new
// visible FAQ for the same page.
//
// Deliberately NOT `status = 'implemented'` — two sibling drafts from the
// SAME daily batch (e.g. a 'qa-content' and a 'faq' draft both targeting the
// same page) each get their render-mode decision at apply/branch-push time,
// well before either reaches 'implemented' (that only happens once the whole
// batch PR merges to stage, often hours later). A prior version of this
// query only matched 'implemented' rows, so at decision time neither sibling
// could see the other yet, and both independently concluded "no visible FAQ
// exists" — this is exactly how zunkireelabs.com's index page ended up with
// two visible Q&A blocks in the same PR (drafts #113 qa-content + #114 faq,
// both approved ~90s apart, both 'implemented' only ~2.5h later at merge).
// `render_mode` is only ever set once a real branch has been pushed for the
// draft (see countVisibleFaqDrafts above), so `render_mode = 'visible'`
// alone is already proof this draft has committed to publishing visible
// content for this page — status can be anything from 'branch_pushed'
// onward. Only exclude drafts whose visible publish was later undone:
// abandoned outright, or rolled back after going live.
export async function hasImplementedVisibleFaqForPage(siteId, page) {
  if (!page) return false;
  const { rows } = await query(
    `SELECT 1 FROM drafts
     WHERE site_id = $1 AND action_type = ANY($3::text[]) AND render_mode = 'visible'
       AND status <> 'abandoned' AND rolled_back_at IS NULL
       AND (content->>'page' = $2 OR input->>'page' = $2)
     LIMIT 1`,
    [siteId, page, VISIBLE_FAQ_ACTION_TYPES]
  );
  return rows.length > 0;
}

// Same retryable-in-place pattern as recordApplyFailure, for a
// mergeToStage() failure (e.g. a real merge conflict) — the branch itself
// is already real/pushed at this point, only the merge call failed, so this
// stays at branch_pushed rather than reverting anything.
export async function recordMergeFailure(siteId, id, errorMessage) {
  const safeError = sanitizeForCustomer(errorMessage, 'This pull request could not be opened — our team has been notified.');
  const { rows } = await query(
    `UPDATE drafts SET apply_error = $3, updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status = 'branch_pushed'
     RETURNING *`,
    [siteId, id, safeError]
  );
  return rows[0] || null;
}

// branch_pushed + apply_error -> approved. The only writer of apply_error on a 'branch_pushed' draft is recordMergeFailure, i.e. a
// BATCH-level failure (GitHub rate limit, the one shared push, the one shared PR). endBatchPush drops the staged commit without moving
// the ref, so the commit is gone, but the draft's content is intact and already Quality-Gated. Putting it back to 'approved' lets
// the existing RESUME_APPLY path re-stage it (no model call). Abandoning it instead regenerated every draft and re-hit the same rate
// limit, which is how a 10-minute GitHub limit turned into days of "no fixes shipped".
export async function requeueUnpushedBatchDraft(siteId, id) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'approved', apply_error = NULL, updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status = 'branch_pushed' AND pr_number IS NULL AND apply_error IS NOT NULL
     RETURNING *`,
    [siteId, id]
  );
  return rows[0] || null;
}

// Every generator type now has a real, working merge-to-stage strategy (see
// server/implementers/backend.js's MARKER_MERGE_TYPES + llms-txt +
// security-headers/html-lang, and server/implementers/frontend.js for
// landing-page/blog-outline/translation) — a real merge into stage is the
// ONLY path to 'implemented' for all 10. The legacy manual bypass below is
// kept only as an escape hatch for a draft whose type somehow isn't in this
// list (defensive, not expected to ever apply today).
export const MERGE_MANDATORY_TYPES = ['meta-title', 'faq', 'llms-txt', 'schema', 'internal-links', 'landing-page', 'blog-outline', 'translation', 'security-headers', 'html-lang', 'viewport', 'canonical', 'robots-fix', 'open-graph', 'broken-link-fix', 'redirect-fix', 'expand-content', 'qa-content', 'analytics-install', 'sitemap', 'cookie-policy', 'privacy-policy', 'terms-of-service', 'breadcrumbs', 'schema-repair', 'alt-text'];

// approved -> implemented. Three distinct evidence paths, all real:
//   - legacy manual path: ONLY for a draft whose generator type has no real
//     merge strategy at all (see MERGE_MANDATORY_TYPES above) —
//     "implemented" still means a person put the content live and said so.
//   - merge-to-stage path: status='merged_to_stage' — real, GitHub-confirmed
//     evidence a HISTORICAL draft (from before the PR-based flow below
//     replaced this) is live on staging. No new draft reaches this status
//     going forward; kept only so old rows still finalize correctly.
//   - PR-merged path (current, mandatory for MERGE_MANDATORY_TYPES):
//     status='pr_opened' AND pr_state='merged' — real, GitHub-confirmed
//     evidence a human reviewed and merged the draft's PR into `main`.
//     Called by the Check PR Status action (server/routes/action-center.js's
//     /check-pr-status) once getPullRequest() reports merged:true — there's
//     no way to know earlier, since merging is now a manual human action on
//     GitHub, not something this app triggers.
// This is the real evidence hasDraftSince() below (and the Watchlist's
// completion check) requires — a draft merely existing, or even being
// approved, isn't the same as the change actually being live on the site.
//
// For drafts with a real finding_id + page + a re-checkable generator (see
// isVerifiableDraft), this also schedules a real Verify stage re-check
// (server/agents/lib/fix-verification.js) — re-fetching the exact flagged
// page in ~48h and re-running the exact check that flagged it, instead of
// trusting that "implemented" alone means the issue is actually gone.
export async function markDraftImplemented(siteId, id) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'implemented', implemented_at = now(), updated_at = now()
     WHERE site_id = $1 AND id = $2 AND (
       (status = 'approved' AND branch_name IS NULL AND NOT (action_type = ANY($3)))
       OR status = 'merged_to_stage'
       OR (status = 'pr_opened' AND pr_state = 'merged')
     )
     RETURNING *`,
    [siteId, id, MERGE_MANDATORY_TYPES]
  );
  const draft = rows[0] || null;
  if (draft && isVerifiableDraft(draft)) {
    const watchlistItem = await getWatchlistItemByFindingId(siteId, draft.finding_id);
    await createPendingVerification(siteId, {
      watchlistItemId: watchlistItem?.id ?? null,
      findingId: draft.finding_id,
      draftId: draft.id,
      pageUrl: draft.input.page,
      generatorId: draft.action_type,
      // For analytics-install there is no ranking query — queryText instead
      // carries the exact tracking ID this draft shipped, which is what
      // verifyAnalyticsInstall re-checks for on the live page (see
      // isVerifiableDraft's TRACKING_ID_VERIFIABLE_GENERATOR_IDS branch).
      queryText: draft.input.query ?? draft.input.trackingId ?? null,
      // finding_origin (migration 119) carries the real detecting agent
      // through any shipping mechanism (auto-remediation/execution-engine
      // both overwrite draft.source with their own mechanism label) — fall
      // back to source for rows created before that column existed, or for
      // callers that never had a separate origin to record.
      source: draft.finding_origin || draft.source,
      memoryRefId: draft.memory_ref_id ?? null,
    });
  }
  if (draft) await supersedeLegacyLlmsTxtDrafts(siteId, draft);
  return draft;
}

// A single site-wide llms.txt draft (finding_id 'ai-visibility:site:llms-txt',
// see ai-visibility.js's llmsTxtFinding()) fully covers every page — once it
// ships, any older per-page llms-txt draft still sitting open (a leftover
// from before the dedup fix that introduced the site-wide finding) is
// permanently redundant and would otherwise sit in Action Center forever
// looking unresolved even though the real fix is already live. Narrowly
// scoped to llms-txt on purpose — not a general cross-action-type dedup
// engine.
async function supersedeLegacyLlmsTxtDrafts(siteId, draft) {
  if (draft.action_type !== 'llms-txt' || draft.finding_id !== 'ai-visibility:site:llms-txt') return;
  await query(
    `UPDATE drafts SET status = 'abandoned', abandoned_at = now(),
       abandoned_reason = 'superseded_by_site_wide_llms_txt', updated_at = now()
     WHERE site_id = $1 AND action_type = 'llms-txt'
       AND finding_id LIKE 'ai-visibility:%:Publish an llms.txt file%'
       AND status NOT IN ('implemented', 'abandoned')`,
    [siteId]
  );
}

// Terminal state for a draft whose fix never shipped — a PR closed without
// merging, or (see supersedeLegacyLlmsTxtDrafts above) another draft already
// fixed the same underlying issue. Excluded from getDraftedFindingIds below,
// so the underlying finding_id naturally reopens for buildRecommendations
// instead of staying silently locked out by a draft that never went live.
// Guarded like markDraftImplemented: never overwrites a real implemented
// draft, and idempotent against an already-abandoned one.
// abandonedBy is optional (undefined for the automatic pr_closed_without_
// merge/superseded call sites, which have no reviewing user) — the Phase 3
// "Reject" action (POST /action-center/drafts/:id/reject) is the one
// caller that passes it, for the same git-blame reason approvedBy exists.
/**
 * A draft the checks still refuse after its rewrites is KEPT for a person, with the reason (input.heldForReview), instead of being thrown away and written again
 * from nothing the next day (owner, 2026-12-24). It holds its finding like any other draft; the stall sweep leaves it alone for 14 days.
 */
export async function keepDraftForReview(siteId, id, reason) {
  const { rows } = await query(
    `WITH was AS (SELECT status AS prev, input->>'heldForReview' AS held FROM drafts WHERE site_id = $1 AND id = $2 FOR UPDATE)
     UPDATE drafts SET status = 'draft', abandoned_at = NULL, abandoned_reason = NULL, abandoned_by = NULL, apply_error = NULL, updated_at = now(),
       input = COALESCE(input, '{}'::jsonb) || jsonb_build_object('heldForReview', $3::text)
     FROM was -- joined, so it is read before the update
     WHERE drafts.site_id = $1 AND drafts.id = $2 AND pr_number IS NULL AND status IN ('abandoned', 'draft', 'edited', 'submitted_for_approval', 'approved')
     RETURNING drafts.*, was.prev AS prev_status, was.held AS prev_held`,
    [siteId, id, String(reason || '').slice(0, 500)]
  );
  const kept = rows[0];
  // An abandoned or already-held draft gave its slot back before.
  if (kept && kept.prev_status !== 'abandoned' && !kept.prev_held && isAutonomousSource(kept.source) && !isPromptAdditionDraft(kept.action_type, kept.finding_id)) await giveBackSlot(siteId, { takenAt: kept.created_at }).catch(() => {});
  return kept || null;
}

export async function markDraftAbandoned(siteId, id, reason, abandonedBy) {
  const { rows } = await query(
    `UPDATE drafts SET status = 'abandoned', abandoned_at = now(), abandoned_reason = $3,
       abandoned_by = $4, updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status NOT IN ('implemented', 'abandoned')
     RETURNING *`,
    [siteId, id, reason, abandonedBy || null]
  );
  if (rows[0] && isAutonomousSource(rows[0].source) && !rows[0].input?.heldForReview && !isPromptAdditionDraft(rows[0].action_type, rows[0].finding_id)) await giveBackSlot(siteId, { takenAt: rows[0].created_at }).catch(() => {});
  return rows[0] || null;
}

// submitted_for_approval -> revision_requested (Phase 3 approval workflow).
// Distinct from markDraftAbandoned above: the draft isn't dead, it needs
// author changes before another review pass — updateDraft (above) accepts
// edits from this state and flips it back to 'edited'. Appends to
// revision_history (a JSONB array) rather than overwriting a single
// column, so a draft that goes through multiple review rounds keeps every
// past reviewer/reason/timestamp, not just the latest.
export async function requestDraftRevision(siteId, id, { reviewerId, reason }) {
  const { rows } = await query(
    `UPDATE drafts
     SET status = 'revision_requested', updated_at = now(),
         revision_requested_at = now(), revision_requested_by = $3, revision_reason = $4,
         revision_history = revision_history || jsonb_build_array(
           jsonb_build_object('reviewer_id', $3::int, 'reason', $4::text, 'requested_at', now())
         )
     WHERE site_id = $1 AND id = $2 AND status = 'submitted_for_approval'
     RETURNING *`,
    [siteId, id, reviewerId || null, reason || null]
  );
  return rows[0] || null;
}

// Real evidence a recommendation was actually acted on, not just that it
// disappeared — used by the Opportunity Watchlist (agents/lib/watchlist.js)
// to distinguish "completed" (the recommendation was actually implemented)
// from "no longer applicable" (it just stopped being relevant). Requires
// `implemented` specifically — a draft merely existing (or even approved
// but not yet live) isn't real evidence the action was taken.
export async function hasDraftSince(siteId, source, actionType, since) {
  const { rows } = await query(
    "SELECT 1 FROM drafts WHERE site_id = $1 AND source = $2 AND action_type = $3 AND created_at >= $4 AND status = 'implemented' LIMIT 1",
    [siteId, source, actionType, since]
  );
  return rows.length > 0;
}

// How many drafts a given source has created for this site since the start of
// today IN THE SITE'S OWN TIMEZONE — the daily budget the unattended
// auto-remediation loop spends against (agents/lib/auto-remediation.js).
//
// The timezone matters and is not decoration: sites.timezone defaults to
// Asia/Kolkata while the server may run anywhere, so counting against UTC
// midnight would roll the budget over mid-afternoon for an Indian client and
// let a single day ship close to two full budgets. `AT TIME ZONE $3` does the
// conversion in Postgres against the same clock the row was written with,
// rather than reconstructing a local midnight in JS and hoping the two agree
// across a DST boundary.
//
// Counts every draft the source created today regardless of what became of it
// (shipped, failed at apply, abandoned): the budget is a cap on how much
// unattended WORK the system does per day, not on how much of it succeeded —
// otherwise a site failing every attempt would retry without limit, which is
// exactly the runaway the cap exists to prevent.
export async function countDraftsBySourceToday(siteId, source, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts
      WHERE site_id = $1 AND source = $2
        AND (created_at AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date`,
    [siteId, source, timezone]
  );
  return rows[0]?.n ?? 0;
}

// Multi-source sibling of countDraftsBySourceToday, for one site. Backs the
// shared daily ceiling (server/lib/autonomous-quota.js): "spent today" has
// to mean every autonomous lane together — auto-remediation, the content-gap
// lane, learned-repair, content-repair — not just whichever one is asking,
// or two lanes shipping 60 each would each independently believe they were
// "within budget". Accepts an array so a caller never has to sum several
// single-source calls itself and risk a source someone forgot to add.
export async function countDraftsBySourcesToday(siteId, sources, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts
      WHERE site_id = $1 AND source = ANY($2) AND status <> 'abandoned' AND input->>'heldForReview' IS NULL AND NOT ${PROMPT_ADDITION_SQL}
        AND (created_at AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date`,
    [siteId, Array.isArray(sources) ? sources : [sources], timezone]
  );
  return rows[0]?.n ?? 0;
}

// THE number of fixes a project got through today (its own timezone): a draft whose change reached GitHub or waits for a person in the CMS,
// plus direct file edits, which have no draft. A refused, thrown-away or unpushed draft is not a fix.
export async function countDeliveredToday(siteId, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT (SELECT COUNT(*) FROM drafts
              WHERE site_id = $1 AND source = ANY($2) AND status IN ('branch_pushed', 'merged_to_stage', 'pr_opened', 'implemented', 'awaiting_publish') AND NOT ${PROMPT_ADDITION_SQL}
                AND (created_at AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date)
          + (SELECT COUNT(*) FROM shipping_queue
              WHERE site_id = $1 AND kind = 'file-edits' AND state = 'shipped' AND (shipped_at AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date) AS n`,
    [siteId, AUTONOMOUS_DRAFT_SOURCES, timezone]
  );
  return Number(rows[0]?.n ?? 0);
}

/** Prompt additions written today: their own daily limit, outside the 60 (lib/blog-day.js). A thrown-away one does not count. */
export async function countPromptAdditionsToday(siteId, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts
      WHERE site_id = $1 AND source = ANY($2) AND status <> 'abandoned' AND ${PROMPT_ADDITION_SQL}
        AND (created_at AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date`,
    [siteId, AUTONOMOUS_DRAFT_SOURCES, timezone]
  );
  return rows[0]?.n ?? 0;
}

// Weekly counterpart of countDraftsBySourceToday, additionally scoped to one
// action_type — backs analyst-seo-mapping.js's on-page (faq) weekly shipping
// cap. On-page keyword updates from keyword gaps have no cadence gate of
// their own today (unlike blog-outline's blog_min_gap_days, see
// ship-pacing.js): they ship immediately whenever a gap qualifies, bounded
// only by the pipeline's overall daily budget. This counts just this week's
// (Monday-start, matching isoWeekStart in analyst-seo-mapping.js) faq drafts
// from the keyword-gap source specifically, so a batch of qualifying gaps in
// one run can't all become on-page edits at once.
export async function countDraftsBySourceAndTypeThisWeek(siteId, source, actionType, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts
      WHERE site_id = $1 AND source = $2 AND action_type = $3
        AND (created_at AT TIME ZONE $4)::date >= date_trunc('week', (now() AT TIME ZONE $4))::date`,
    [siteId, source, actionType, timezone]
  );
  return rows[0]?.n ?? 0;
}

// Same shape as countDraftsBySourceToday, summed across every site — backs
// job.js's optional AUTO_REMEDIATION_GLOBAL_DAILY_CEILING. Per-site budgets
// each use their own timezone (a site's "today" is meaningful to that
// site's own publishing rhythm); a cross-site total has no single site's
// timezone to prefer, so this uses UTC as a fixed, if slightly coarse,
// "today" for the platform-wide ceiling — a blunt additional safety net on
// top of the precise per-site budgets, not a replacement for them.
// Accepts one source or several. Several matters because there is more than
// one autonomous shipping lane writing drafts — 'auto-remediation' and
// analyst-seo-mapping.js's 'analyst-keyword-gap' — and a platform-wide
// ceiling that counted only the first would let the second ship past it
// unseen, which is exactly what it did until this took an array.
export async function countDraftsBySourceTodayAllSites(source) {
  const sources = Array.isArray(source) ? source : [source];
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts
      WHERE source = ANY($1) AND status <> 'abandoned' AND input->>'heldForReview' IS NULL AND NOT ${PROMPT_ADDITION_SQL} AND (created_at AT TIME ZONE 'UTC')::date = (now() AT TIME ZONE 'UTC')::date`,
    [sources]
  );
  return rows[0]?.n ?? 0;
}

// Whether a draft of `actionType` was created for this site within the last
// `days` days — the evidence behind auto-remediation.js's publishing-cadence
// gap (sites.blog_min_gap_days, migration 107).
//
// Deliberately counts drafts from ANY source, not just 'auto-remediation'.
// The gap exists so the site publishes at a believable rhythm, and a reader
// or a crawler cannot tell whether a post was triggered by the unattended
// loop or by a human clicking Execute Today's Safe Fixes. A human who ships
// a blog manually today has already used this window; the agent respecting
// that is the point, and the human stays free to ship again immediately
// because this gap is only ever consulted by the unattended path.
//
// Abandoned drafts don't count — an abandoned post was never published, so
// it should not hold the window open against a real one.
// `filter` splits one action type into lanes by the draft's own content
// category (ship-pacing.js's trend lane): contentCategory counts ONLY drafts
// in that category, excludeContentCategory counts everything EXCEPT it.
// Omitted, the query is exactly what it always was.
export async function hasRecentDraftOfType(siteId, actionType, days, timezone = 'UTC', filter = {}) {
  if (!days || days <= 0) return false;
  const { contentCategory = null, excludeContentCategory = null } = filter || {};
  const { rows } = await query(
    `SELECT EXISTS (
       SELECT 1 FROM drafts
        WHERE site_id = $1 AND action_type = $2 AND status <> 'abandoned'
          AND (finding_id IS NULL OR finding_id NOT LIKE 'ai-visibility:prompt:%') -- a prompt batch never holds the keyword blogs' cadence
          AND (created_at AT TIME ZONE $4)::date > (now() AT TIME ZONE $4)::date - $3::int
          AND ($5::text IS NULL OR content->>'category' = $5)
          AND ($6::text IS NULL OR content->>'category' IS DISTINCT FROM $6)
     ) AS found`,
    [siteId, actionType, days, timezone, contentCategory, excludeContentCategory]
  );
  return Boolean(rows[0]?.found);
}

/** Pages whose whole-page text or title change went live in the last `days` days, as `<action type>::<page without a trailing slash>`. A focused block (citations, comparison) does not count. */
export async function pagesChangedRecently(siteId, days) {
  const { rows } = await query(
    `SELECT DISTINCT action_type || '::' || rtrim(input->>'page', '/') AS key FROM drafts
      WHERE site_id = $1 AND implemented_at > now() - ($2::int * interval '1 day')
        AND input->>'page' IS NOT NULL AND COALESCE(input->>'focus', '') = ''`,
    [siteId, days],
  );
  return new Set(rows.map((r) => r.key));
}

// Every finding_id with at least one implemented draft — finding ids are
// stable slugs (e.g. `content-gap:<page>:Missing FAQ`, see agents/types.js),
// so this reliably answers "already shipped" even though the underlying
// agent re-derives the same finding fresh on its next scheduled run.
// Used by buildRecommendations (agents/lib/recommendations.js) to stop
// resurfacing a finding in the Findings List once its fix is actually live,
// instead of waiting on the next agent run to naturally stop re-detecting it.
// Also feeds Website Health's implementedFindingIds (job.js -> health-score.js)
// and the Growth report/summary — so a finding excluded here is treated
// everywhere as genuinely resolved, not merely "PR merged".
//
// "implemented" itself is real evidence (a merged PR, see markDraftImplemented
// above) that the fix shipped — but shipping isn't the same as the fix
// actually working (wrong file patched, a silently failed deploy, an edge
// case the generator missed). For the subset of drafts fix-verification.js
// can re-check (isVerifiableDraft), a LATERAL join pulls each finding's most
// recent non-pending verification outcome; a finding whose latest real
// re-check still found the issue live is excluded here even though its
// draft says 'implemented', so it re-surfaces in Recommendations and the
// next scheduled health-score run correctly re-penalizes it instead of
// silently staying "fixed" forever. Findings with no verification history
// (unverifiable draft types) are unaffected — COALESCE lets them pass
// through exactly as before.
export async function getImplementedFindingIds(siteId) {
  const { rows } = await query(
    `SELECT DISTINCT d.finding_id
     FROM drafts d
     LEFT JOIN LATERAL (
       SELECT fv.outcome FROM fix_verifications fv
       WHERE fv.site_id = d.site_id AND fv.finding_id = d.finding_id AND fv.outcome != 'pending'
       ORDER BY fv.checked_at DESC NULLS LAST
       LIMIT 1
     ) latest_verification ON true
     WHERE d.site_id = $1 AND d.status = 'implemented' AND d.finding_id IS NOT NULL
       AND COALESCE(latest_verification.outcome, 'verified-fixed') != 'still-present'`,
    [siteId]
  );
  return new Set(rows.map((r) => r.finding_id));
}

// Every finding_id with a draft in any non-abandoned status — a superset of
// getImplementedFindingIds above, since implemented is itself just one
// status among draft/edited/submitted_for_approval/approved/branch_pushed/
// merged_to_stage/pr_opened/implemented. Used by buildRecommendations to
// stop showing a recommendation the moment a draft exists for it, so it
// only ever shows in the Drafts tab from then on — not still in
// Recommendations too. Deleting a draft, or it becoming 'abandoned' (the fix
// never shipped — see markDraftAbandoned), naturally un-hides its finding
// again so a fresh draft can be generated.
//
// Also excludes a draft with an unresolved apply_error (a push-branch/PR
// attempt that failed and hasn't succeeded since — recordApplyFailure sets
// this, every successful state transition clears it back to NULL). Without
// this, a draft stuck on a real deployment failure hides its finding from
// Recommendations forever with no way back to it short of already knowing
// to check the Drafts tab — confirmed as a real report: a site owner whose
// Cookie Policy draft failed to push yesterday had no "Generate" button to
// click today, since the finding had silently vanished from Recommendations.
// getDraftByFindingId (used by the idempotent /generate route) still finds
// this same stuck draft by finding_id regardless, so re-surfacing the
// finding here just gives the user a real way back into it — never creates
// a duplicate draft row.
export async function getDraftedFindingIds(siteId) {
  const { rows } = await query(
    "SELECT DISTINCT finding_id FROM drafts WHERE site_id = $1 AND finding_id IS NOT NULL AND status != 'abandoned' AND rolled_back_at IS NULL AND apply_error IS NULL",
    [siteId]
  );
  const ids = new Set(rows.map((r) => r.finding_id));
  // An item waiting for a person's design choice (or being built from it) is spoken for too: it is shown in the Action
  // Center's "Needs your design choice" section, and the unattended run must not draft it again meanwhile. Best-effort on
  // purpose: if design_choices does not exist yet (migration 215 not applied), this must never break the feed.
  try {
    const { rows: open } = await query("SELECT finding_id FROM design_choices WHERE site_id = $1 AND status IN ('needs_choice', 'chosen', 'building')", [siteId]);
    for (const r of open) ids.add(r.finding_id);
  } catch { /* table not there yet */ }
  return ids;
}

// A shipped draft speaks for its finding forever, so a fix that did not work was never tried again. Releases it when the live re-check says the
// problem is still there, or confirmed it and the same finding was raised again later. The draft keeps its history; only the claim moves to
// input.reopenedFindingId, which also limits this to ONE more attempt per finding.
export async function releaseUnfixedDrafts(run = query) {
  const { rowCount } = await run(
    `UPDATE drafts d SET input = COALESCE(d.input, '{}'::jsonb) || jsonb_build_object('reopenedFindingId', d.finding_id), finding_id = NULL
      WHERE d.status = 'implemented' AND d.finding_id IS NOT NULL
        AND EXISTS (SELECT 1
                      FROM (SELECT outcome, checked_at FROM fix_verifications v WHERE v.site_id = d.site_id AND v.draft_id = d.id ORDER BY v.id DESC LIMIT 1) last
                      JOIN recommendations r ON r.site_id = d.site_id AND r.status = 'open' AND d.finding_id = ANY(r.finding_ids)
                     WHERE last.outcome = 'still-present' OR (last.outcome = 'verified-fixed' AND r.created_at > last.checked_at))
        AND NOT EXISTS (SELECT 1 FROM drafts p WHERE p.site_id = d.site_id AND p.input->>'reopenedFindingId' = d.finding_id)`);
  return rowCount;
}

// The live draft behind each finding, for the Action Center's lifecycle
// derivation (agents/lib/recommendation-coordinator.js's getRecommendations).
//
// getDraftedFindingIds above answers a yes/no question — "is this finding
// spoken for" — and that was all the Action Center used to need, because a
// spoken-for recommendation was simply hidden. Hiding is what made a stalled
// draft equivalent to a finished one: both vanished, and only one of them was
// ever coming back. Telling them apart needs the draft's actual state, not a
// membership test, so the card can say "in progress, PR #123" for one and
// come back as retryable work for the other.
//
// DISTINCT ON keeps the newest non-abandoned draft per finding. There is at
// most one by construction — the partial unique index from migration 121
// (site_id, finding_id) WHERE status <> 'abandoned' — but ordering explicitly
// means this returns the right row rather than an arbitrary one if that
// invariant is ever weakened, instead of failing silently and intermittently.
export async function getLiveDraftsByFindingId(siteId) {
  const { rows } = await query(
    `SELECT DISTINCT ON (finding_id)
            finding_id, id, status, pr_number, pr_url, pr_state,
            rolled_back_at, apply_error, updated_at
       FROM drafts
      WHERE site_id = $1 AND finding_id IS NOT NULL AND status <> 'abandoned'
      ORDER BY finding_id, updated_at DESC`,
    [siteId]
  );
  return new Map(rows.map((r) => [r.finding_id, r]));
}

// How many times each finding has already been drafted and then abandoned
// for a reason that says the item itself cannot be shipped — the input to
// the convergence cap (agents/lib/ship-pacing.js).
//
// The churn this measures is a direct consequence of getDraftedFindingIds
// above: abandoning a draft deliberately un-hides its finding so it can be
// retried. That is right for a transient failure and wrong for a permanent
// one, and nothing distinguished them. Measured on site 1 over three days:
// 623 drafts for 496 distinct findings, with single findings redrafted up to
// TEN times — `trust-compliance:facebook-pixel:missing` (10x), a geo-signals
// question-headings item (9x), "already has an FAQPage schema" (24 attempts
// across 6 findings). Every cycle spends an LLM generation plus a handful of
// GitHub calls to reach the identical failure.
//
// Only ITEM-SPECIFIC failures count — exactly the set attempt-classification.js's
// classifyAbandonReason calls ITEM_DEFECT. Everything else (a human decision,
// an infrastructure hiccup, a config gap a human still has to close, an
// already-resolved item) is a property of something other than the item, and
// counting any of it would retire findings that have nothing wrong with them
// — the exact opposite of the goal.
//
// This used to be its own hand-maintained SQL exclusion list (NOT LIKE/NOT
// ILIKE clauses plus bind-parameterized fragments for the ones containing an
// apostrophe — confirmed live, 2026-09-03: an inlined apostrophe in one
// produced `syntax error at or near "s"` and silently failed every
// autonomous shipping run's failed-attempt count that day). That list and
// classifyAbandonReason's RULES were two independent copies of the same
// judgement and had already drifted: the SQL list never excluded "already
// has an FAQPage schema" (an ALREADY_RESOLVED verdict, not a defect — ~30
// live rows counted here that should not have been) and had no entry at all
// for "No GitHub PAT set" (a NEEDS_HUMAN verdict once classify-attempt.js's
// own rules were extended to cover it — see that file's history), so every
// PAT-outage abandon was counted as a per-item defect and retired 11 findings
// at the 2026-09-07 cap of 3 that had never actually failed on their own
// merits. Delegating to the one shared classifier is what keeps this from
// happening a third time.
//
// Windowed to 30 days so a finding that failed repeatedly months ago, under
// long-since-changed code, is not retired forever on that evidence.
export async function countFailedAttemptsByFinding(siteId) {
  const { rows } = await query(
    `SELECT finding_id, abandoned_reason
       FROM drafts
      WHERE site_id = $1 AND finding_id IS NOT NULL AND status = 'abandoned'
        AND abandoned_reason IS NOT NULL
        AND abandoned_at > now() - interval '30 days'`,
    [siteId]
  );
  const counts = new Map();
  for (const row of rows) {
    if (classifyAbandonReason(row.abandoned_reason).retryPolicy !== RETRY_POLICY.ITEM_DEFECT) continue;
    counts.set(row.finding_id, (counts.get(row.finding_id) || 0) + 1);
  }
  return counts;
}

// How many earlier runs already DEFERRED this finding because its design problem was handed to the Design Agent or to
// shared-code repair (generators/lib/design-repair.js). A deferral is "retry later, not your fault" — which is only
// honest while someone is working on it. This is what bounds the wait: past the cap the item goes to a person.
export async function countDesignDeferralsForFinding(siteId, findingId, { days = 14, queryFn = query } = {}) {
  if (!siteId || !findingId) return 0;
  const { rows } = await queryFn(
    `SELECT count(*)::int AS n FROM drafts
      WHERE site_id = $1 AND finding_id = $2 AND status = 'abandoned'
        AND abandoned_at > now() - ($3::int * interval '1 day')
        AND (abandoned_reason ILIKE $4 OR abandoned_reason ILIKE $5)`,
    [siteId, findingId, days, `%${DESIGN_DEFERRAL_FRAGMENTS.capture}%`, `%${DESIGN_DEFERRAL_FRAGMENTS.shared}%`],
  );
  return rows[0]?.n || 0;
}

// The file-level sibling to getDraftedFindingIds above: that function stops
// the SAME finding_id from being redrafted, but says nothing about a
// DIFFERENT finding targeting the same physical file while an earlier
// finding's draft for that file still has an open, unmerged PR sitting on a
// still-open Action Center batch branch (github-ops.js's batchBranchName is
// strictly day-keyed and never chains off a prior day's branch — a real,
// documented tradeoff, not a bug). Without this, a second day's batch
// independently regenerates the same file from stale content, producing
// wasted/conflicting drafts (confirmed live: a page's title flipped back and
// forth across two days' unmerged PRs, and a second FAQ schema block landed
// on top of a first still-pending one). Scoped to status = 'pr_opened' AND
// pr_state = 'open' specifically — a draft that's still 'draft'/'edited'
// (not yet pushed) has nothing on GitHub to collide with yet, and pr_state
// flips away from 'open' the moment its PR merges or closes (see
// markDraftPrOpened/recordPrState below), freeing the file up automatically
// with no separate cleanup needed.
export async function getPendingDraftFilePaths(siteId) {
  const { rows } = await query(
    // Second arm: a site that opens PRs into a stage branch (sites.pr_target_branch)
    // merges them there first. Until the change reaches the live site (its
    // verification has not seen it land) the file is still spoken for — new work
    // is cut from the default branch, which does not have it yet, so a fresh
    // edit to the same file would collide when it is merged into stage.
    `SELECT DISTINCT d.target_file_path FROM drafts d
      WHERE d.site_id = $1 AND d.target_file_path IS NOT NULL AND d.rolled_back_at IS NULL
        AND ( (d.status = 'pr_opened' AND d.pr_state = 'open')
           OR (d.status = 'implemented' AND d.pr_state = 'merged'
               AND d.updated_at > now() - interval '14 days'
               AND EXISTS (SELECT 1 FROM sites s WHERE s.id = d.site_id AND s.pr_target_branch IS NOT NULL
                             AND s.pr_target_branch IS DISTINCT FROM COALESCE(NULLIF(s.repo_default_branch, ''), 'main'))
               AND NOT EXISTS (SELECT 1 FROM fix_verifications v WHERE v.site_id = d.site_id AND v.draft_id = d.id AND v.outcome = 'verified-fixed')) )`,
    [siteId]
  );
  return new Set(rows.map((r) => r.target_file_path));
}

// Marks a draft as rolled back without touching its real status column —
// unlike markDraftAbandoned, this must work on 'implemented'/'merged_to_stage'
// drafts too (that's exactly when rollback is available), and 'implemented'
// staying 'implemented' is correct: it genuinely did go live. rolled_back_at
// is what getDraftedFindingIds above checks to reopen the finding again.
export async function markDraftRolledBack(siteId, id) {
  const { rows } = await query(
    'UPDATE drafts SET rolled_back_at = now(), updated_at = now() WHERE site_id = $1 AND id = $2 RETURNING *',
    [siteId, id]
  );
  return rows[0] || null;
}

// Most recent NON-ABANDONED draft for a finding — used to make
// /action-center/generate idempotent so a retry, double-click, or a second
// browser tab can never create a second draft row for the same finding.
// Excludes 'abandoned' for the same reason getDraftedFindingIds above does:
// an abandoned draft's finding_id has already reopened for Recommendations,
// so a fresh generate call for it must actually regenerate (new LLM call,
// current content) instead of silently handing back the dead draft that
// never shipped.
export async function getDraftByFindingId(siteId, findingId) {
  const { rows } = await query(
    "SELECT * FROM drafts WHERE site_id = $1 AND finding_id = $2 AND status != 'abandoned' ORDER BY created_at DESC LIMIT 1",
    [siteId, findingId]
  );
  return rows[0] || null;
}

// Clears a 'branch_pushed' draft's apply_error once its commit has been
// CONFIRMED present on the branch (lib/batch-pr-recovery.js verifies this
// against GitHub's compare API before calling).
//
// Not cosmetic. recordMergeFailure above writes apply_error for BOTH halves
// of finalizeBatchPr — the push that never landed and the PR that never
// opened — and lib/draft-ship-state.js reads apply_error on this status as
// proof the commit does not exist, which is only true of the first. That
// conflation is what sent a fully-pushed batch back to be regenerated from
// scratch every day. Once the commit is confirmed on the branch, the error is
// stale by definition: the only thing still outstanding is the PR, which is
// what AWAITING_PR means. So the pass that established the truth writes it
// down, rather than every later reader re-deriving it from an error string.
export async function clearApplyErrorForPushedDraft(siteId, id) {
  const { rows } = await query(
    `UPDATE drafts SET apply_error = NULL, updated_at = now()
     WHERE site_id = $1 AND id = $2 AND status = 'branch_pushed' AND pr_number IS NULL
     RETURNING *`,
    [siteId, id]
  );
  return rows[0] || null;
}

// How many drafts of one kind this project already has today (site time zone), abandoned ones not counted. A blog day ships up to N blogs in total, however many
// passes the worker's window runs, so each pass reads what is already done.
export async function countDraftsOfTypeToday(siteId, actionType, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts WHERE site_id = $1 AND action_type = $2 AND status != 'abandoned'
       AND (finding_id IS NULL OR finding_id NOT LIKE 'ai-visibility:prompt:%') -- prompt blogs have their own lane and day
       AND (created_at AT TIME ZONE $3)::date = (now() AT TIME ZONE $3)::date`,
    [siteId, actionType, timezone]
  );
  return rows[0]?.n || 0;
}

/** Prompt blogs drafted today: what a prompt day's batch has already used. */
export async function countPromptDraftsToday(siteId, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT COUNT(*)::int AS n FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status != 'abandoned'
       AND finding_id LIKE 'ai-visibility:prompt:%' AND (created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date`,
    [siteId, timezone]
  );
  return rows[0]?.n || 0;
}
