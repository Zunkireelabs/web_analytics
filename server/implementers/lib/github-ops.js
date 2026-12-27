import { createHash } from 'node:crypto';
import { validatePageDesignIntegrity } from './page-design-integrity-gate.js';
import {
  getBranchSha, createBranch, commitFilesAtomic, createCommitObject, updateRef, getCommitMessage,
  openPullRequest, retargetPullRequest, listOpenPullRequestsForBranch, pullRequestHasHumanActivity, listCommitSubjectsAheadOfBase, defaultBranchName, prTargetBranchName, mergeBranchFromBase, getFileContent,
  beginFileOverlay, endFileOverlay, recordFileOverlayWrites, compareCommits,
} from '../../github/client.js';
import { safeMessage } from '../../lib/errors.js';
import { routeBatch } from '../../lib/pr-routing.js';
import { ownerRulesFor } from '../../lib/site-policy.js';
import { listBatchActionTypes, setBatchPrBase, listBatchDraftsForGate } from '../../store/drafts.js';
import { visualGateMode, runVisualGateSerial, describeVerdict } from './visual-gate.js';
import { todayInTz } from '../../util/dates.js';
import { applyListAdds } from './list-file-adds.js';
import * as batchStaging from '../../store/batch-staging.js';
import { validateRenderingBatch } from './rendering-gate.js';
import { validateWriteScope } from './write-scope-gate.js';
import { validateReferencedAssets } from './referenced-asset-gate.js';
import { validateSectionPreservation } from './section-preservation-gate.js';
import { actionScopeFor } from './action-scope.js';
import { findMarkerCorruption, findDuplicateFrontMatterKeys } from './marker-merge.js';
import { validateNoOpenPrCollision } from './open-pr-collision-gate.js';

// Every draft branch forks from — and every "current content" read (diff
// preview, live-view, existence check) diffs against — the site's own
// default branch (site.repo_default_branch, 'main' if unset). This is
// deliberately the SAME branch openPrForBranch below opens the PR into, so
// a batch PR's diff only ever contains this batch's actual changes — no
// separate staging branch to drift out of sync with production and leak
// unrelated changes into every PR. Exported so backend.js/frontend.js read
// the SAME branch when fetching "current" content for a diff (preview) as
// pushDraftBranch actually forks from.
export function baseBranch(site) {
  return defaultBranchName(site);
}

// Every failure below is PERSISTED — pushDraftBranch's message lands in
// drafts.apply_error, the two PR openers' in drafts.merge_error — and is then
// read by a human days later trying to work out why a draft is stuck. The
// sanitized text alone cannot answer that: safeMessage deliberately replaces the
// real error (which may carry tokens, hostnames or status codes) with fixed
// customer-safe wording, and the only copy of the real cause is a server log
// line keyed by the id it returns. Dropping that id, as these three call sites
// did, made a stuck draft undiagnosable from the database.
//
// Real case: site 1 had four drafts sitting 'approved' with branch_name NULL for
// three days, all reading "This change could not be pushed to a branch right
// now", with nothing to correlate against the logs.
//
// The id is an opaque correlation key, not sensitive — worker.js's job logs
// already surface it the same way ("Job failed: … (ref: …)"). This keeps the two
// consistent.
// `rateLimited` is carried through deliberately, and is the ONE piece of the
// original error that survives sanitization here. It has to: safeMessage
// replaces the provider's text with a generic customer-safe string plus a
// ref id, which is correct for display but erases the only evidence that a
// failure was transient. Without this flag the caller cannot tell
// "GitHub's budget refills in 40 minutes" from "this token can't write to
// this repo" — and on 2026-09-01 that missing distinction abandoned 54
// drafts in one call. A boolean leaks nothing: it says a rate limit
// occurred, never who, where, or with what credential.
function persistedFailure(context, err, fallback) {
  const { message, id } = safeMessage(context, err, fallback);
  return { ok: false, reason: 'github-error', error: `${message} (ref: ${id})`, rateLimited: err?.rateLimited === true };
}

// One batch branch per site per DAY — and "day" here must be the same day the
// daily budget counts in, which is the site's own timezone (store/drafts.js's
// countDraftsBySourceToday, isShipCatchupOwed). This used to slice a UTC
// ISO string, so for any site east of UTC the two disagreed for part of every
// day: an Asia/Kolkata site shipping at 07:00 local (01:30 UTC) opened
// `batch-<id>-<utc-today>`, and its own catch-up guard a few hours later —
// still the same local day, still the same budget day — computed a DIFFERENT
// UTC date and opened a SECOND branch and a second PR for work that belongs
// in the day's single reviewable batch.
//
// Still idempotent: same site + same local day always produces the same name,
// which is what lets beginBatchPush reuse an existing branch rather than
// forking a new one.
//
// A site's previous day's batch PR being unmerged never blocks this: each
// calendar day gets its own name here, so it forks/reuses its own branch
// independently of yesterday's review status. The real risk that once
// motivated a day-level block — two days' batches independently touching
// the same file and colliding once the delayed PR merges (confirmed live:
// site 1, 2026-09-08, PR #86/#87) — is instead handled at file granularity
// by auto-remediation.js's pendingDraftFilePaths check (store/drafts.js's
// getPendingDraftFilePaths) before a draft is ever generated, plus this
// function's own sync-corruption check below as a second line of defense.
export function batchBranchName(site, date = new Date()) {
  const day = todayInTz(site.timezone || 'UTC', date);
  return `action-center/batch-${site.id}-${day}`;
}

// Detects whether today's batch branch already has commits (i.e. this is
// NOT the first draft pushed today) vs. needs to be created fresh from the
// site's default branch. GitHub's 404 body for a missing ref is the standard
// `{"message":"Not Found",...}` shape — same body-sniffing convention
// createBranch below already uses for its 422 case.
//
// A branch that already exists is also re-synced with the site's default
// branch here, every call — without this, only the FIRST draft pushed on a
// given day forks from main's live tip; every later draft that same day
// would splice against whatever the batch branch already had that morning,
// silently drifting further from main as the day goes on and any other work
// (this app's own other merged PRs, or a human pushing directly) lands on
// main in between. GitHub's own merge-conflict check was the only thing that
// ever caught that drift before, and only at PR-review time — days later, in
// one real incident. `conflicted: true` means the sync itself hit a real
// merge conflict (base and the batch branch both touched the same lines) —
// callers must fail fast on this rather than splice against stale content.
// The batch-branch lookup as a RESULT instead of an exception. A GitHub outage here used to throw straight
// out of implementer.apply(): the caller (approveAndPublishDraft) had already marked the draft approved and
// only records failures that come back as {ok:false}, so the draft was left approved with no apply_error —
// invisible to every retry. Returned as an ordinary (transient) apply failure, it is recorded and retried.
export async function resolveBatchBranch(site) {
  try { return { batchInfo: await getOrInitBatchBranch(site) }; } catch (err) {
    return { failure: { ...persistedFailure('github-ops.getOrInitBatchBranch', err, 'GitHub could not be reached to prepare the branch right now; this will be retried.'), transient: true } };
  }
}

export async function getOrInitBatchBranch(site, date = new Date()) {
  const branchName = batchBranchName(site, date);
  let beforeSha;
  try {
    beforeSha = await getBranchSha(site, branchName);
  } catch (err) {
    if (/404|Not Found/i.test(err.message)) return { branchName, exists: false, conflicted: false };
    throw err;
  }
  return syncBranchWithBase(site, branchName, beforeSha);
}

// Brings the default branch into a batch branch (never the other direction) and checks the result. Used for today's branch on every push,
// and by the stale-batch guard (lib/stale-batch-guard.js) for an older open batch branch that fell behind. Returns the same shape
// getOrInitBatchBranch always did; `synced` and `sha` tell a caller whether a merge commit was made.
export async function syncBranchWithBase(site, branchName, beforeSha = null) {
  const before = beforeSha || await getBranchSha(site, branchName);
  const synced = await mergeBranchFromBase(site, branchName, baseBranch(site));
  if (!synced.ok) return { branchName, exists: true, conflicted: true };
  if (!synced.synced) return { branchName, exists: true, conflicted: false };

  // A 201 here only means git's own line-based merge found no OVERLAPPING
  // hunk — it does NOT mean the result is semantically valid. See
  // findMarkerCorruption's module comment (marker-merge.js) for the real
  // incident (zunkireelabs-web PR #87) this guards against: two drafts
  // independently replacing the same marker's line, one on each side of the
  // merge, can "cleanly" merge into a duplicated line that's invalid content
  // git never notices. Checked here, right after the sync, so a corrupted
  // batch branch is caught before more drafts stack on top of it — not
  // three checks and a human reviewer later, as it was on PR #87.
  const corruptedFiles = await findSyncCorruption(site, branchName, before, synced.sha);
  if (corruptedFiles.length) return { branchName, exists: true, conflicted: true, corrupted: true, corruptedFiles };

  return { branchName, exists: true, conflicted: false, synced: true, sha: synced.sha };
}

// Scans only the files the sync itself touched (via compareCommits) rather
// than the whole repo — a same-day batch branch only ever has a handful of
// files in play. Best-effort: a failure IN the check (compareCommits/
// getFileContent erroring) must never block a sync that git itself already
// reported as clean, so it degrades to "no corruption found" rather than
// throwing — same conservatism as every other honest-vs-silent tradeoff in
// this file, just inverted, since blocking a healthy sync on this check's
// own plumbing would be a worse outcome than occasionally missing a real
// corruption.
async function findSyncCorruption(site, branchName, beforeSha, afterSha) {
  if (!afterSha || beforeSha === afterSha) return [];
  let changed;
  try {
    changed = await compareCommits(site, beforeSha, afterSha);
  } catch {
    return [];
  }

  const corruptedFiles = [];
  for (const path of changed.files) {
    const file = await getFileContent(site, path, branchName).catch(() => null);
    if (!file) continue;
    const markers = findMarkerCorruption(file.content, path);
    if (markers.length) corruptedFiles.push({ path, markers });
  }
  return corruptedFiles;
}

// Shared, consistent failure shape for every apply()/preview() call site
// that checks `batchInfo.conflicted` right after getOrInitBatchBranch —
// same {ok, reason, error} contract as every other honest-failure return in
// this app (e.g. render-mode-uncertain), so it flows through recordApply-
// Failure/sendHttpError exactly like any other apply() failure.
export function batchBranchConflictError(site, batchInfo) {
  if (batchInfo.corrupted) {
    const files = batchInfo.corruptedFiles.map(({ path, markers }) => `${path} (${markers.join(', ')})`).join('; ');
    return {
      ok: false, reason: 'batch-branch-conflicted',
      error: `Today's batch branch (${batchInfo.branchName}) synced with ${baseBranch(site)} without a reported git conflict, but left a duplicated marker in: ${files} — likely two drafts independently editing the same field, one on each side of the sync. Resolve it manually on GitHub before more drafts can be pushed today.`,
    };
  }
  return {
    ok: false, reason: 'batch-branch-conflicted',
    error: `Today's batch branch (${batchInfo.branchName}) has diverged from ${baseBranch(site)} and couldn't be auto-synced — resolve the conflict manually on GitHub before more drafts can be pushed today.`,
  };
}

// Must match FAMILY_WRITE_MARKER in the site repo's own
// check-family-siblings.mjs (installed verbatim by install-rendering-
// workflow.js) exactly. That gate greps `git log` on the PR's commit range
// for this literal string; it has no way to ask this app *why* a commit
// touched a shared `_data/*` file, only whether the marker is present
// somewhere in the range.
const FAMILY_WRITE_MARKER = '[family-write]';

// True when this draft's commit would be the SECOND (or later) write today
// to a `_data/*` array file already changed earlier on today's batch branch.
// Each Action Center draft splices exactly one record into its data file
// (see adapters/lib/js-data-splice.js), so a single draft's own files never
// trip the site's per-family "1 changed sibling" cap by themselves — the
// leak only happens when several same-day drafts against DIFFERENT records
// of the SAME shared data file get batched onto one branch/PR (see
// getOrInitBatchBranch's "additional drafts... added as new commits to this
// same branch" comment). That's a legitimate, human-reviewable outcome, not
// a bug — so it's declared via FAMILY_WRITE_MARKER rather than blocked.
//
// Detected generically, with no hardcoded family/route knowledge (this app
// doesn't parse the site's Eleventy front matter): a `_data/*` file this
// draft is about to write already differing between today's batch branch's
// current tip and the site's base branch means an earlier commit THIS PR
// already touched it — the exact case the sibling-leakage gate flags.
//
// A `GLOBAL_BY_DESIGN` draft (action-scope.js — analytics-install,
// security-headers, html-lang, ...) is a second, unconditional case: its one
// real target IS the site's shared layout template, so a SINGLE such write
// already changes every family's rendered output by itself — there's no
// "second write collides with an earlier one" to detect, unlike a `_data/*`
// splice. Confirmed live on site 1's 2026-09-08 batch: two analytics-install
// drafts wrote src/_includes/layouts/base.njk (no `_data/*` file touched at
// all), and check-family-siblings.mjs — which diffs each family's RENDERED
// dist output, not this app's source diff — correctly flagged all 21
// glossary + 4 compare + 4 locations pages as changed, with no commit
// carrying the marker to say so was intentional.
async function needsFamilyWriteMarker(site, draft, files, target) {
  if (actionScopeFor(draft.action_type) === 'global-by-design') return true;
  if (!target.exists) return false; // first commit on today's branch — nothing prior to collide with
  const dataFiles = files.filter((f) => /(^|\/)_data\//.test(f.path));
  if (!dataFiles.length) return false;

  const base = baseBranch(site);
  for (const f of dataFiles) {
    const [baseFile, headFile] = await Promise.all([
      getFileContent(site, f.path, base),
      getFileContent(site, f.path, target.branchName),
    ]);
    if ((baseFile?.content ?? null) !== (headFile?.content ?? null)) return true;
  }
  return false;
}

// Deferred-push registry (Action Center same-day batching) — see
// beginBatchPush/endBatchPush below. Keyed by branch name (already
// per-site-per-day unique, see batchBranchName). While a branch has an
// entry here, pushDraftBranch accumulates its files/message into this state
// instead of creating a commit or moving the branch ref at all; endBatchPush
// builds ONE commit from everything queued since beginBatchPush and moves
// the ref once. `files` is keyed by path so a later draft's write to a path
// an earlier draft in the same run already touched simply replaces it —
// safe because that later draft computed its content by reading through the
// overlay below, which already reflects the earlier draft's write.
const activeBatches = new Map(); // branchName -> { baseSha: string|null, files: Map<path, {path, content}>, entries: string[] }

// Call once before looping through a batch run (routes/action-center.js's
// executeSafeFixes, auto-remediation.js's per-run loop) so every
// pushDraftBranch call for this branch during the run only stages its
// files/message in memory — no commit, no branch move — until endBatchPush
// builds and pushes the single commit for the whole run. GitHub (and
// therefore Vercel's per-push preview build) only sees the branch move once,
// at endBatchPush, instead of once per successfully shipped recommendation,
// and the batch's whole day of work lands as ONE commit instead of one per
// item. Also opens the matching file-read overlay (github/client.js) so a
// later item in the same run sees an earlier item's write immediately,
// instead of the stale pre-batch content the real (not-yet-moved) branch ref
// would otherwise return.
//
// Idempotent: a re-entrant call for a branch already batching is a no-op,
// so a nested/accidental double-call can't clobber an in-progress batch.
export function beginBatchPush(site, branchName) {
  if (!activeBatches.has(branchName)) {
    activeBatches.set(branchName, { baseSha: null, files: new Map(), entries: [] });
    beginFileOverlay(site, branchName);
  }
}

// THE DAY'S BATCH WAITS FOR 16:00 (owner, 2026-12-01). Before the delivery time endBatchPush does not push: it saves the staged files (store/batch-staging.js) and the next
// pass calls this right after beginBatchPush to load them back, so the pass sees them in its overlay and its own files are added on top. `seeded` is how many entries were
// already saved, so a pass that staged nothing new does not rewrite the row. A failure to load is NOT swallowed: starting a pass without yesterday's staged files would let
// it overwrite them, so the caller must stop.
export async function resumeStagedBatch(site, branchName, { staging = batchStaging } = {}) {
  const state = activeBatches.get(branchName);
  if (!state || state.seeded != null) return { resumed: 0 };
  const saved = await staging.loadStaged(site.id, branchName);
  state.seeded = saved ? saved.entries.length : 0;
  state.savedBefore = saved;
  if (!saved) return { resumed: 0 };
  for (const f of saved.files) state.files.set(f.path, f);
  state.entries.push(...saved.entries);
  recordFileOverlayWrites(site, branchName, saved.files);
  return { resumed: saved.files.length };
}

// Saves the open batch after each finished item. It used to be saved only when the pass ENDED, so a restart mid-pass (a deploy) lost every item finished
// so far: 12 finished blogs on 2026-12-23. Best effort: the end of the pass saves or pushes everything anyway.
export async function checkpointBatch(site, branchName, { staging = batchStaging } = {}) {
  const state = activeBatches.get(branchName);
  if (!state || state.baseSha == null || state.seeded == null || state.entries.length === state.seeded) return false;
  try {
    await staging.saveStaged(site.id, branchName, { files: Array.from(state.files.values()), entries: state.entries });
    state.checkpointed = true;
    return true;
  } catch (err) { console.error(`[github-ops] could not save ${branchName} mid-pass: ${err.message}`); return false; }
}

// A staged file is a WHOLE file, and it can wait hours for the delivery. `base` is the live version it was made from: if the live file has changed since (a person's fix),
// writing the staged copy would undo that change (Chayce's downsizing page, 2026-12-20).
export const fileVersion = (content) => createHash('sha1').update(content ?? '').digest('hex');
const versionOn = async (site, path, ref) => fileVersion((await getFileContent(site, path, ref))?.content);
// `tip` is the same for the batch branch: another delivery, or a person's fix on the open PR, can change the file there while this copy waits.
async function changedSinceStaged(site, branchName, f) {
  if (f.base && await versionOn(site, f.path, baseBranch(site)) !== f.base) return true;
  if (!f.tip) return false;
  const now = await versionOn(site, f.path, branchName);
  return now !== f.tip && now !== fileVersion(f.content);
}

// batch-pr-recovery.js's commitSubjectMatchesDraft attributes a landed draft
// by grepping "draft #<id>" against the commit's SUBJECT line alone
// (listCommitSubjectsAheadOfBase splits on the first '\n') — so every
// draft's reference has to survive as a substring of ONE single-line
// subject, not a multi-line body. Deliberately no newline in the message
// this returns.
function buildBatchCommitMessage(entries) {
  return `Action Center: batch — ${entries.join('; ')}`;
}

// Standing rule this app ships every client-repo change under: a day's work
// lands as ONE commit, never a trail of incremental fix-up commits.
// beginBatchPush/endBatchPush already guarantee that WITHIN one run — this
// closes the gap ACROSS separate same-day runs (the main autonomous pass,
// its own catch-up guard recovering a different site, a human's own
// "Execute Safe Fixes" or "bulk approve" click later the same day) — each an
// independent beginBatchPush/endBatchPush cycle that would otherwise stack
// its own commit on top of whatever the branch already had, per the ordinary
// (non-squashed) path below.
//
// Only squashes while NO PR is open yet for this branch. Once a PR exists, a
// human may already be reviewing it — force-rewriting the commit(s) they're
// looking at would silently invalidate GitHub's own review state (review
// comments are tied to a specific commit sha), which is a worse outcome than
// a few extra, perfectly normal "new commits pushed" notifications on an
// already-open PR. Before any PR exists, nobody has seen this branch at all,
// so squashing is always safe.
//
// Only ever touches a commit whose message this app itself wrote
// (buildBatchCommitMessage's own "Action Center: batch — " prefix) — refuses
// to guess at squashing anything else, so a manually-pushed commit a human
// added directly to the branch (rare, but possible) is never silently
// absorbed or discarded.
async function planBatchCommit(site, branchName, currentTipSha, newEntries) {
  const defaultPlan = { parentSha: currentTipSha, message: buildBatchCommitMessage(newEntries), forced: false };

  const trueBase = await getBranchSha(site, baseBranch(site)).catch(() => null);
  if (!trueBase || currentTipSha === trueBase) return defaultPlan; // first commit of the day — nothing to squash

  const openPrs = await listOpenPullRequestsForBranch(site, branchName).catch(() => null);
  if (openPrs === null) return defaultPlan; // we couldn't tell whether a PR is open — never rewrite on doubt
  // A PR being open is NOT a reason to leave a trail of commits (owner's rule: one commit per client per day, however many runs). It is a reason to be careful only when a person has
  // already reviewed or commented, because rewriting would orphan their comments. An untouched PR just updates to the one rewritten commit. Not knowing counts as touched.
  if (openPrs.length > 0) {
    const touched = await Promise.all(openPrs.map((pr) => pullRequestHasHumanActivity(site, pr.number).then(Boolean).catch(() => true)));
    if (touched.some(Boolean)) return defaultPlan;
  }

  const prefix = 'Action Center: batch — ';
  const priorMessage = await getCommitMessage(site, currentTipSha).catch(() => null);
  if (priorMessage == null || !priorMessage.startsWith(prefix)) return defaultPlan; // not our own commit — refuse to guess

  // Every commit already stacked on the branch is folded in with all its entries (a branch that already holds several runs' commits keeps every draft's reference).
  const subjects = await listCommitSubjectsAheadOfBase(site, branchName, { base: baseBranch(site) }).catch(() => null);
  if (Array.isArray(subjects) && subjects.length > 1 && !subjects.every((s) => s.startsWith(prefix))) return defaultPlan; // a commit that is not ours is in the stack: refuse to absorb it
  const sources = Array.isArray(subjects) && subjects.length > 1 ? subjects : [priorMessage];
  const priorEntries = sources.flatMap((m) => m.slice(prefix.length).split('; ')).filter(Boolean);
  return { parentSha: trueBase, message: buildBatchCommitMessage([...new Set(priorEntries), ...newEntries]), forced: true };
}

// Builds and pushes the ONE commit accumulated since beginBatchPush as ONE
// ref update — the one real "push" for the whole run — and always clears
// the batch state (staged files/entries AND file overlay) afterward, even
// on failure, so a failed run doesn't leave pushDraftBranch silently
// deferring forever. Returns { ok: true, pushed: 0 } when there was nothing
// to push (e.g. every item in the run failed before it could stage a file).
export async function endBatchPush(site, branchName, { hold = false, staging = batchStaging } = {}) {
  const state = activeBatches.get(branchName);
  activeBatches.delete(branchName);
  endFileOverlay(site, branchName);
  if (!state || state.baseSha == null || state.files.size === 0) return { ok: true, pushed: 0 };
  try {
    if (hold) {
      // Before the delivery time: nothing is pushed. A pass that added nothing to what was already saved leaves the row alone.
      if (state.entries.length === (state.seeded || 0)) return { ok: true, pushed: 0 };
      await staging.saveStaged(site.id, branchName, { files: Array.from(state.files.values()), entries: state.entries });
      return { ok: true, pushed: state.entries.length, held: true };
    }
    const files = [];
    const stale = new Set(); // entries left out of the commit message, so their drafts are not counted as delivered
    for (const f of state.files.values()) {
      if (!await changedSinceStaged(site, branchName, f)) { files.push(f); continue; }
      // A list (blog list, sitemap, hub) is never dropped or replaced: this batch's items are added to the list as it is now.
      const current = f.adds?.length ? await getFileContent(site, f.path, branchName) : null;
      const relisted = current ? applyListAdds(current.content, f.adds, f.path) : null;
      if (relisted != null) files.push({ ...f, content: relisted });
      else console.warn(`[github-ops] ${branchName}: ${f.path} changed after it was staged; the newer file is kept and the staged copy dropped`);
      const listed = new Set(relisted != null ? f.adds.map((a) => a.by) : []);
      for (const e of f.entries || []) if (!listed.has(e)) stale.add(e);
    }
    const entries = state.entries.filter((e) => !stale.has(e));
    if (!files.length) {
      if (state.seeded != null) await staging.clearStaged(site.id, branchName);
      return { ok: true, pushed: 0 };
    }
    const plan = await planBatchCommit(site, branchName, state.baseSha, entries);
    // treeBaseSha is always the branch's real current tip (state.baseSha),
    // regardless of squashing — the tree must include everything already on
    // the branch plus this run's new files either way. Only the commit's
    // PARENT link (plan.parentSha) and message change when squashing.
    const newSha = await createCommitObject(site, plan.parentSha, files, plan.message, { treeBaseSha: state.baseSha });
    await updateRef(site, branchName, newSha, { force: plan.forced });
    // What was saved for the delivery is now on the branch. A failure to clear leaves the row, and the next delivery pushes the same files again (the commit is squashed).
    if (state.seeded != null) await staging.clearStaged(site.id, branchName).catch((err) => console.error(`[github-ops] staged batch for ${branchName} pushed but not cleared: ${err.message}`));
    return { ok: true, pushed: entries.length };
  } catch (err) {
    // The caller now re-queues or drops this pass's drafts, so the saved batch goes back to what it held before the pass.
    if (state.checkpointed) {
      await (state.savedBefore ? staging.saveStaged(site.id, branchName, state.savedBefore) : staging.clearStaged(site.id, branchName))
        .catch((e) => console.error(`[github-ops] could not restore the saved batch for ${branchName}: ${e.message}`));
    }
    return persistedFailure('github-ops.endBatchPush', err, 'This batch of changes could not be pushed to GitHub right now — our team has been notified.');
  }
}

// THE 16:00 DELIVERY, push half: pushes the staged files of one batch branch as the day's ONE commit, then clears them. Called by lib/batch-pr-recovery.js once the
// delivery time has passed, before it opens the PRs. Nothing staged is a no-op. A failure leaves the row, so the next tick tries again; it never drops staged work.
export async function flushStagedBatch(site, branchName, { staging = batchStaging } = {}) {
  const saved = await staging.loadStaged(site.id, branchName);
  if (!saved || saved.files.length === 0) { if (saved) await staging.clearStaged(site.id, branchName); return { ok: true, pushed: 0 }; }
  try {
    let baseSha;
    try { baseSha = await getBranchSha(site, branchName); } catch { baseSha = null; }
    if (!baseSha) {
      const fresh = await getBranchSha(site, baseBranch(site));
      await createBranch(site, branchName, fresh);
      baseSha = fresh;
    } else {
      // The day's commit is rebuilt on top of the live branch's tip, so what went live since the last sync must be on this branch first.
      const synced = await syncBranchWithBase(site, branchName, baseSha);
      if (synced.conflicted) return batchBranchConflictError(site, synced);
      baseSha = synced.sha || baseSha;
    }
    activeBatches.set(branchName, { baseSha, files: new Map(saved.files.map((f) => [f.path, f])), entries: [...saved.entries], seeded: saved.entries.length });
    return await endBatchPush(site, branchName, { hold: false, staging });
  } catch (err) {
    activeBatches.delete(branchName);
    return persistedFailure('github-ops.flushStagedBatch', err, 'The day\'s batch could not be pushed to GitHub right now — it is kept and will be tried again.');
  }
}

// Two real, independently-triggered steps — deliberately NOT bundled. Staff
// needs a real manual checkpoint between "a branch with the real change
// exists" and "a PR is open for someone to review and merge," so they
// can review the real pushed diff (dashboard's Draft Preview panel) first.
//
// `target` ({ branchName, exists }) is required and always passed explicitly
// by the caller — either today's shared batch branch (via
// getOrInitBatchBranch, the normal case for every implementer's apply()) or
// an isolated one-off branch (the rollback path, see
// adapters/lib/data-file-writer.js's rollbackFromSnapshot). Branch identity
// is no longer derived from draft.action_type/draft.id here, since it's no
// longer 1:1 with a single draft — every caller must decide.
export async function pushDraftBranch(site, draft, files, target) {
  // Generic pre-PR Rendering Validation Gate (see lib/rendering-gate.js) —
  // checked before anything is written, so a batch never partially lands on
  // the shared branch. Every implementer funnels through this one function,
  // so this is the single place a future generator/implementer inherits the
  // gate automatically, with no per-generator code.
  // Repo write scope first: a file this site does not own (shared repo) must never even be rendered, let alone written.
  const scopeGate = validateWriteScope(site, files);
  if (!scopeGate.ok) return scopeGate;

  // Overwrite protection (lib/content-index/overwrite-guard.js): an edit never replaces a file that changed after the item read it, and a new page never replaces
  // an existing file or a path another in-flight item holds. OVERWRITE_GUARD: 'log' (default) records what it would refuse and never refuses, 'enforce' refuses
  // before anything is written (a changed file is retryable: the edit is rebuilt from the current file), 'off' skips. Lazy import: a fault here must not
  // cost the push its other gates.
  try {
    const { validateNoBlindOverwrite, overwriteGuardMode } = await import('../../lib/content-index/overwrite-guard.js');
    if (overwriteGuardMode() !== 'off') {
      const { getFileSha } = await import('../../github/client.js');
      let entries = [];
      try { entries = (await (await import('../../lib/content-index/store.js')).loadContentIndex(site.id)) || []; } catch { entries = []; }
      const overwriteGate = await validateNoBlindOverwrite(site, draft, files, { ref: baseBranch(site), batchRef: target?.branchName || null, getSha: getFileSha, entries });
      if (!overwriteGate.ok) return overwriteGate;
    }
  } catch (err) { console.error(`[github-ops] overwrite guard unavailable for draft ${draft?.id}: ${err.message}`); }

  // A body-block draft waits while another open PR already changes its page (two blocks in one marker region break the page when both merge).
  const collisionGate = await validateNoOpenPrCollision(site, draft, files, { base: baseBranch(site), ownBranch: target?.branchName || null });
  if (!collisionGate.ok) return collisionGate;

  const renderGate = await validateRenderingBatch(site, files);
  if (!renderGate.ok) return renderGate;

  // A page must not be pushed pointing at a local image that is nowhere (zunkireelabs-web, 2026-12-07: two posts with no cover file). Checked against the branch the files land on,
  // plus this run's staged-but-uncommitted batch files, so a cover committed earlier the same day still counts.
  const assetGate = await validateReferencedAssets(site, files, {
    ref: target?.exists ? target.branchName : baseBranch(site),
    pending: Array.from(activeBatches.get(target?.branchName)?.files?.keys?.() || []),
  });
  if (!assetGate.ok) return assetGate;

  // A file whose front matter repeats a key does not build (superrank-web PR #15, "duplicated mapping key"). Refused here, before anything is written,
  // for the same reason as the gates around it: this is the one function every implementer funnels through.
  const dupKeys = files.flatMap((f) => findDuplicateFrontMatterKeys(f.content, f.path).map((k) => `${f.path} (${k})`));
  if (dupKeys.length) {
    return { ok: false, reason: 'front-matter-duplicate-key', error: `This change would leave a front-matter key twice, which stops the site's build: ${dupKeys.join(', ')}. Nothing was pushed.` };
  }

  // Section Preservation Gate (CLAUDE.md §2) — same placement and same
  // reasoning as the rendering gate directly above: checked before anything
  // is written, in the one function every implementer funnels through, so no
  // generator can opt out and no future one has to opt in. Compares what is
  // about to be committed against what the base branch actually has today,
  // and refuses an edit that would take away structure the client already
  // has. See section-preservation-gate.js for why only DISAPPEARANCE fails.
  const sectionGate = await validateSectionPreservation(site, draft, files, { ref: baseBranch(site), batchRef: target?.exists ? target.branchName : null });
  if (!sectionGate.ok) return sectionGate;

  // Page Design-Integrity Gate — what the edit ADDS must come from the design the page and
  // site already have (page-design-integrity-gate.js). Same placement and reasoning as the
  // two gates above: the one function every implementer funnels through.
  const integrityGate = await validatePageDesignIntegrity(site, draft, files, {
    ref: baseBranch(site),
    record: async (siteId, rec) => { try { await (await import('../../design-agent/lib/design-review-store.js')).createReviewStore().appendEvidence(siteId, rec); } catch { /* evidence is best-effort */ } },
  });
  if (!integrityGate.ok) return integrityGate;

  const { branchName, exists } = target;
  // What a later revert restores (revert-snapshot.js), read before anything is written. On a batch branch the read goes through the
  // file overlay, so `before` already includes earlier drafts of the same run. Every implementer funnels through here.
  const snapshotFiles = await readSnapshotFiles(site, draft, files, exists ? branchName : baseBranch(site));
  try {
    let freshBranchSha = null;
    if (!exists) {
      freshBranchSha = await getBranchSha(site, baseBranch(site));
      await createBranch(site, branchName, freshBranchSha);
    }

    // One atomic commit for all of this draft's files (Git Data API:
    // tree -> commit -> ref update) — either every file lands together or
    // the branch never moves, so a mid-write failure can never leave an
    // earlier file's change stranded on the shared batch branch owned by no
    // draft (see commitFilesAtomic's comment). Replaces a previous
    // sequential getFileSha+putFile-per-file loop, which had exactly that
    // gap for multi-file draft types (llms-txt+robots.txt, broken-link-fix).
    const marker = (await needsFamilyWriteMarker(site, draft, files, target)) ? ` ${FAMILY_WRITE_MARKER}` : '';
    const message = `Action Center: apply ${draft.action_type} draft #${draft.id}${marker}`;

    const batch = activeBatches.get(branchName);
    if (batch) {
      // Deferred mode: stage this draft's files and commit-message line into
      // the run's in-memory batch instead of creating a commit — no commit
      // object, no ref move. endBatchPush builds the single commit for the
      // whole run from everything staged here.
      if (batch.baseSha == null) batch.baseSha = freshBranchSha ?? await getBranchSha(site, branchName);
      const entry = `apply ${draft.action_type} draft #${draft.id}${marker}`;
      for (const f of files) {
        const earlier = batch.files.get(f.path);
        const base = earlier?.base ?? f.base ?? await versionOn(site, f.path, baseBranch(site)).catch(() => undefined);
        const tip = earlier ? earlier.tip : await versionOn(site, f.path, branchName).catch(() => undefined);
        const adds = [...(earlier?.adds || []), ...(f.adds || []).map((a) => ({ ...a, by: entry }))];
        batch.files.set(f.path, { ...f, base, tip, ...(adds.length ? { adds } : {}), entries: [...(earlier?.entries || []), entry] });
      }
      batch.entries.push(entry);
      recordFileOverlayWrites(site, branchName, files);
    } else {
      await commitFilesAtomic(site, branchName, files, message);
    }

    await saveSnapshot(site, draft, snapshotFiles);
    return { ok: true, branchName };
  } catch (err) {
    return persistedFailure('github-ops.pushDraftBranch', err, 'This change could not be pushed to a branch right now — our team has been notified.');
  }
}

// Best-effort on both halves: a draft that cannot be snapshotted still ships (it just has no Rollback), and it is logged.
async function readSnapshotFiles(site, draft, files, ref) {
  if (!/^\d+$/.test(String(draft?.id))) return null; // rollback/one-off pushes have no draft row to record on
  try {
    return await Promise.all(files.map(async (f) => ({
      path: f.path,
      before: (await getFileContent(site, f.path, ref))?.content ?? null,
      after: f.delete ? null : f.content,
    })));
  } catch (err) {
    console.error(`[github-ops] no rollback snapshot for draft ${draft.id}: ${err.message}`);
    return null;
  }
}

async function saveSnapshot(site, draft, snapshotFiles) {
  if (!snapshotFiles?.length) return;
  try {
    const { recordDraftFileSnapshot } = await import('../../store/drafts.js');
    await recordDraftFileSnapshot(site.id, draft.id, snapshotFiles);
  } catch (err) {
    console.error(`[github-ops] rollback snapshot not saved for draft ${draft.id}: ${err.message}`);
  }
}

// Opens a real PR restoring a draft's pre-merge snapshot — same "no direct/
// auto-merge onto production" rule as every other change: `main` auto-
// deploys on push (company CI/CD convention), so even an automated revert
// needs a human to review and merge it on GitHub, not this app merging
// straight to production unattended. Reuses the same existing-PR-reuse
// check as openPrForBranch since a retried rollback shouldn't 422.
export async function openRollbackPr(site, draft, branchName, targetBase = null) {
  try {
    const existing = await listOpenPullRequestsForBranch(site, branchName);
    if (existing.length > 0) {
      const pr = existing[0];
      return { ok: true, prNumber: pr.number, prUrl: pr.html_url, reused: true };
    }

    const base = targetBase || prTargetBranchName(site);
    const { number, url } = await openPullRequest(site, {
      branch: branchName,
      base,
      title: `Action Center: rollback ${draft.action_type} draft #${draft.id}`,
      body: `Undoes what \`${draft.action_type}\` draft #${draft.id} changed, and nothing else: each file goes back to what it was before that draft.\n\nReview the diff and merge into \`${base}\` to complete the rollback.`,
    });
    return { ok: true, prNumber: number, prUrl: url, reused: false };
  } catch (err) {
    return persistedFailure('github-ops.openRollbackPr', err, 'This rollback pull request could not be opened right now — our team has been notified.');
  }
}

// Opens a real PR from the batch branch into the site's PR target branch (its
// default branch unless pr_target_branch says otherwise, e.g. stage) —
// never merges it; a human reviews and merges on GitHub. Since many drafts
// can now share one branch, this checks for an already-open PR on that
// branch first and reuses it instead of erroring on GitHub's "a PR already
// exists for this head" 422 — every draft approved the same day after the
// first one hits this reuse path.
// A daily fix batch adds and edits files; it never deletes one. When a batch PR is about to open into a STAGE branch and the diff against that branch
// would DELETE files, the two long-lived branches have diverged: the batch is cut from the default branch, so whatever the default branch lacks
// (work that lives only on stage) shows up as a deletion, and merging the PR would remove it from stage. Found on MOBILISE, 2026-11-23: PR 12 removed
// 93 files (25 blog posts, /locations/, /compare/) from staging because main had been reset to the original site by PR 11. Refused here, before the PR
// exists. Best-effort on its own plumbing: a failed compare must not block a batch (same posture as findSyncCorruption), it is logged.
export async function findStageDeletions(site, base, branchName) {
  try {
    const { removed = [] } = await compareCommits(site, base, branchName);
    return removed;
  } catch (err) {
    console.warn(`[github-ops] could not compare ${branchName} with ${base} for deletions: ${err.message}`);
    return [];
  }
}

function stageDeletionError(site, base, branchName, removed) {
  const sample = removed.slice(0, 4).join(', ');
  return {
    ok: false, reason: 'batch-would-delete-from-stage',
    error: `Opening this pull request into "${base}" would delete ${removed.length} file${removed.length === 1 ? '' : 's'} that exist on "${base}" (${sample}${removed.length > 4 ? ', …' : ''}). Daily fixes only add and edit files, so "${base}" and "${defaultBranchName(site)}" have diverged: "${base}" holds work "${defaultBranchName(site)}" does not. Nothing was opened. Bring the two branches in line first, then this batch can open.`,
  };
}

// One run at a time per (site, branch). openPrForBranchUnlocked is "list the open PRs for this branch, and open one if there is none": two steps,
// so three callers arriving together (the 16:00 consolidation, the day-close and its retries) all saw "none" and each opened a PR. That happened on
// zunkireelabs-web on 2026-12-01 (#164, #165, #166: same branch, same 25 files, opened in the same second). Queued callers run after the first one
// has opened its PR, so they take the reuse path below. In-process, which is where every caller runs (the app's cron); the key is the branch, so
// different clients and different days never wait for each other.
const branchPrQueues = new Map();
export function openPrForBranch(site, draft, branchName) {
  const key = `${site?.id ?? ''}:${branchName}`;
  const run = (branchPrQueues.get(key) || Promise.resolve()).then(() => openPrForBranchUnlocked(site, draft, branchName));
  const tail = run.catch(() => {});
  branchPrQueues.set(key, tail);
  tail.then(() => { if (branchPrQueues.get(key) === tail) branchPrQueues.delete(key); });
  return run;
}

async function openPrForBranchUnlocked(site, draft, branchName) {
  try {
    // WHERE this batch's PR goes is decided from everything on the branch, not only this draft (lib/pr-routing.js): a client with a
    // stage branch gets tag-only edits straight into main, and anything else (visible content, landing page, blog post, template fix, or a
    // mix) as one PR into stage. A client with no stage branch is unchanged: always main.
    const types = new Set(await listBatchActionTypes(site.id, branchName).catch(() => []));
    if (draft?.action_type) types.add(draft.action_type);
    const route = routeBatch({ defaultBranch: defaultBranchName(site), stageBranch: site.pr_target_branch, actionTypes: [...types], stagingOnly: ownerRulesFor(site).stagingOnly });
    if (route.blocked) return { ok: false, reason: 'staging-only-no-stage-branch', error: 'This site only merges to its stage branch (owner rule) and has none set, so no pull request was opened.' };

    const existing = await listOpenPullRequestsForBranch(site, branchName);
    if (existing.length > 0) {
      const pr = existing[0];
      // The day began as light edits (PR into main) and a heavier draft joined: move the same PR to stage.
      if (route.goesToStage && pr.base?.ref && pr.base.ref !== route.base) {
        const removedOnRetarget = await findStageDeletions(site, route.base, branchName);
        if (removedOnRetarget.length) return stageDeletionError(site, route.base, branchName, removedOnRetarget);
        await retargetPullRequest(site, pr.number, route.base);
      }
      await setBatchPrBase(site.id, branchName, route.goesToStage ? route.base : (pr.base?.ref || route.base)).catch(() => {});
      return { ok: true, prNumber: pr.number, prUrl: pr.html_url, reused: true, base: route.goesToStage ? route.base : (pr.base?.ref || route.base), retargeted: Boolean(route.goesToStage && pr.base?.ref && pr.base.ref !== route.base) };
    }

    const base = route.base;
    const toStage = route.goesToStage;

    // VISUAL GATE: render the batch and compare it with the base before the PR can open (lib/visual-gate.js). 'log' records the verdict and blocks nothing; 'enforce' refuses a PR
    // whose rendered pages show a real problem, leaving the pushed branch for the next attempt. 'unvalidated' (it could not be checked) never blocks and is never called a pass.
    if (visualGateMode() !== 'off') {
      const drafts = await listBatchDraftsForGate(site.id, branchName).catch(() => []);
      const record = async (gate) => {
        console.log(`[visual-gate] site ${site.id} ${branchName} -> ${base}: ${gate.verdict} (mode ${gate.mode}): ${describeVerdict(gate)}`);
        if (gate.verdict === 'violation') { // only a real finding raises an alert; 'could not check' is in the log, not a daily alarm per site
          try {
            const { recordStepFailure } = await import('../../store/cron-step-errors.js');
            await recordStepFailure(`visual gate: ${gate.verdict} for site ${site.id}`, new Error(describeVerdict(gate)));
          } catch { /* recording never breaks the PR step */ }
        }
      };
      const check = runVisualGateSerial(site, { branch: branchName, base, drafts });
      if (visualGateMode() === 'enforce') {
        const gate = await check;
        await record(gate);
        if (gate.verdict === 'violation') return { ok: false, reason: 'visual-gate-failed', error: `The rendered pages show a problem, so the pull request was not opened: ${describeVerdict(gate)}` };
      } else {
        // Log mode never delays the PR: the check runs in the background, one at a time, and only records what it finds.
        check.then(record).catch((err) => console.warn(`[visual-gate] site ${site.id}: check failed to run (${err.message})`));
      }
    }

    if (base !== defaultBranchName(site)) {
      const removed = await findStageDeletions(site, base, branchName);
      if (removed.length) return stageDeletionError(site, base, branchName, removed);
    }
    const { number, url } = await openPullRequest(site, {
      branch: branchName,
      base,
      title: `Action Center: batch for ${branchName}`,
      body: `Automated content batch for \`${branchName}\`, generated by the Action Center.\n\n`
          + (toStage
            ? `This batch includes changes that should be reviewed on \`${base}\` first (${route.reason.replace('needs-review-first: ', '')}). `
              + `Review the diff and merge into \`${base}\`. Once you merge it, we open the pull request that promotes \`${base}\` into \`${defaultBranchName(site)}\` for you to review and merge.`
            : `Review the diff and merge into \`${base}\` to publish.`)
          + `\n\nAdditional drafts approved later today will be added as new commits to this same branch/PR — check back before merging if you know `
          + `more drafts are still pending today.`,
    });
    await setBatchPrBase(site.id, branchName, base).catch(() => {});
    return { ok: true, prNumber: number, prUrl: url, reused: false, base };
  } catch (err) {
    return persistedFailure('github-ops.openPrForBranch', err, 'This pull request could not be opened right now — our team has been notified.');
  }
}
