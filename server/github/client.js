// The only place GitHub API access is constructed — mirrors server/auth/google.js's
// role for Google. Plain `fetch` against the REST API, no octokit/git dependency
// and no local clone: every operation here is one HTTP call, which is the
// simplest and safest shape for a single-repo, PAT-scoped pilot (see
// server/implementers/ for what calls these).

import { noteFileRead } from '../lib/content-index/overwrite-guard.js';
import { resolveGithubToken, githubTokenEnvVar, isFineGrainedToken, usesGithubApp } from './credentials.js';
import { conditionalGetsMode } from '../lib/delivery-modes.js';
import { ownerRulesFor } from '../lib/site-policy.js';

const API_BASE = 'https://api.github.com';

// GitHub's Code Search REST API (/search/code, used by searchCodeForString
// below) silently returns zero results for a fine-grained PAT (github_pat_...)
// instead of an auth error — only a classic PAT (ghp_...) with `repo` scope
// actually works against it. Every other call in this file (Contents API,
// PRs, branches) works fine with either token type, so this is a
// search-only concern: a site can optionally set `<envVar>_SEARCH` (or the
// global GITHUB_SEARCH_PAT fallback) to a classic PAT used ONLY for search,
// while its main token stays fine-grained/least-privilege for everything
// else. Confirmed empirically: the same fine-grained token that resolves
// this repo's own Contents API calls fine returned 0 results searching
// facebook/react for the literal string "useState" — a definitely-indexed,
// definitely-present string — via GitHub's own public repo, ruling out a
// per-repo indexing or visibility explanation.
// (The credential rules themselves now live in ./credentials.js — see that
// file for why they were consolidated out of here.)

async function authHeaders(site, { forSearch = false } = {}) {
  const token = await resolveGithubToken(site, { forSearch });
  if (!token) {
    // Code search NEVER consults the App path (credentials.js's searchToken
    // — a fine-grained/App token silently returns 0 results from GitHub's
    // search API), so usesGithubApp(site) is irrelevant here even when the
    // App itself is perfectly configured for every other operation. Blaming
    // "GitHub App is not configured" in that case would send whoever reads
    // this error looking at the wrong credential entirely.
    let message;
    if (forSearch) {
      message = `No classic PAT with "repo" scope set for code search — set ${githubTokenEnvVar(site)}_SEARCH (or the global GITHUB_SEARCH_PAT) to enable the code-search fallback.`;
    } else if (usesGithubApp(site)) {
      // A null token on the App path means the relevant App id/private-key
      // env var are unset (see credentials.js's usesGithubApp/appConfigured).
      // Which ones depends on whether this site has its own registered App
      // (migration 154: site.github_app_id + site.github_app_private_key_env_var)
      // or uses the shared default — naming the WRONG pair here sent whoever
      // read this error (or a draft's abandoned_reason) looking at
      // GITHUB_APP_ID/GITHUB_APP_PRIVATE_KEY_B64 for a site whose real
      // missing secret was its own dedicated env var the whole time
      // (confirmed live: 21 qa-content/schema drafts abandoned for
      // chayceproperties.com with this exact generic message, while its own
      // GITHUB_APP_PRIVATE_KEY_B64_CHAYCE was the actual gap).
      message = site.github_app_id != null
        ? `GitHub App ${site.github_app_id} is not configured for this site — set ${site.github_app_private_key_env_var || '(no github_app_private_key_env_var set on this site)'}`
        : 'GitHub App is not configured — set GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_B64';
    } else {
      message = `No GitHub PAT set in env var "${githubTokenEnvVar(site)}"`;
    }
    // Tagged so a caller wrapping this in its own safeMessage() fallback
    // (which always substitutes its own fixed string — see errors.js —
    // never the real message) can still tell "genuinely unconfigured
    // credential" apart from "real transient failure" and choose an
    // accurate fallback instead of a generic one for both.
    throw Object.assign(new Error(message), { reason: 'missing-credential' });
  }
  return {
    Authorization: `token ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
}

function repoPath(site) {
  if (!site.repo_owner || !site.repo_name) throw new Error('Site has no repo_owner/repo_name configured');
  return `${site.repo_owner}/${site.repo_name}`;
}

// ─────────────────────────────────────────────────────────────────────────
// RATE LIMITING
//
// Nothing here read GitHub's rate-limit headers before this, which is how a
// single busy morning took the whole autonomous chain down: on 2026-09-01 the
// 08:00 run created ~130 drafts in one hour, exhausted the shared PAT's
// 5,000 req/hour budget, and every subsequent write came back
// `403 API rate limit exceeded for user ID 286862633`. 113 drafts were
// permanently abandoned for what was, in substance, a one-hour wait.
//
// Two distinct GitHub limits are handled here, because they signal
// differently and a check for one silently misses the other:
//
//  - the PRIMARY hourly limit: `x-ratelimit-remaining: 0`, with
//    `x-ratelimit-reset` giving the epoch second the budget refills.
//  - the SECONDARY ("abuse"/content-creation) limit: a 403 that can arrive
//    with `x-ratelimit-remaining` still well above zero, carrying
//    `retry-after` instead. Creating commits and PRs — exactly what the ship
//    path does — is what trips this one.
//
// Waiting is bounded on purpose. This runs inside a cron pass that has other
// sites to get to, so a limit that resets 50 minutes out must NOT be slept
// through; after RATE_LIMIT_MAX_RETRIES the request throws a TYPED error and
// the caller (auto-remediation.js) stops the run and leaves its drafts
// re-attemptable for the next pass, rather than burning the rest of the
// budget on writes that cannot succeed.
const RATE_LIMIT_MAX_RETRIES = 2;
const RATE_LIMIT_MAX_WAIT_MS = 60_000;

// The floor at which callers should stop starting NEW work. Not enforced
// here — a request already in flight is always allowed through, since
// abandoning a half-finished batch mid-write is worse than spending the last
// of the budget finishing it. See getLastKnownRateLimit below.
export const RATE_LIMIT_RESERVE = 100;

// Last rate-limit state GitHub reported, from whichever call saw it most
// recently — one entry per CREDENTIAL, not one shared value and not one per
// site. It is a property of the token's budget, and every call authenticating
// with that same token shares it — which used to mean "every call in this
// file", back when every site shared one PAT. That stopped being true the
// moment a second real tenant (client #2, 2026-09-07) got its own credential:
// a single shared value would let one site's exhausted budget falsely halt
// an unrelated site's run (or mask the first site's real exhaustion behind a
// second site's healthy one), reported through auto-remediation.js's
// pre-ship getLastKnownRateLimit() check. Keyed by rateLimitKey(site) below —
// the resolved credential identity — rather than site.id, so two sites that
// deliberately still share one PAT (the common case before a tenant gets its
// own GitHub App installation) correctly see one shared, accurate budget,
// exactly as GitHub itself enforces it.
// `remaining: null` means no authenticated call has been made yet this
// process on that credential — never treated as "plenty left".
const lastRateLimitByCredential = new Map();

// Exported (not just used internally for the in-memory map above) so a
// caller outside this file can key a lock on the same identity — see
// job.js's per-credential ship lock. Two sites resolving to the same string
// here share one real GitHub budget; anything that reasons about that
// budget, in-memory tracking or a cross-process lock alike, must derive the
// identity from this one function or the two will disagree.
export function rateLimitKey(site) {
  return usesGithubApp(site) ? `app:${site.github_app_installation_id}` : `pat:${githubTokenEnvVar(site)}`;
}

function getRateLimitState(site) {
  return lastRateLimitByCredential.get(rateLimitKey(site)) || { remaining: null, reset: null, at: null };
}

// `res.headers.get()` returns null for a header that isn't there, and
// `Number(null)` is 0 — NOT NaN. A `Number.isFinite` guard therefore does
// NOT catch a missing header; it records "0 requests left" and latches the
// budget to permanently-exhausted for the life of the process, stopping
// every site's run without a single real rate limit. Same trap in
// rateLimitWaitMs, where it would make `isPrimary` true for any 403 lacking
// the header — misreporting a permanent "not accessible by this token" 403
// as retryable forever. Read through this helper, never Number() directly.
function headerNumber(res, name) {
  const raw = res.headers.get(name);
  if (raw === null || raw.trim() === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/**
 * @returns {{remaining: number|null, reset: Date|null, at: Date|null, low: boolean}}
 * `low` is the caller-facing question — "should I stop starting new work?" —
 * answered conservatively: unknown remaining reads as NOT low (nothing has
 * failed yet, so don't pre-emptively halt a healthy run), but any observed
 * value under the reserve does.
 */
export function getLastKnownRateLimit(site) {
  // `low` MUST expire. The budget refills at `reset`, but nothing re-reads it
  // on its own: auto-remediation's pre-check breaks the loop BEFORE making any
  // GitHub call, so a run that starts low makes zero requests, learns nothing,
  // and leaves this state stale for the next run to trip over identically.
  // Once latched, the autonomous loop could never recover from within itself.
  // A reset that has already passed means the observation is simply out of
  // date — report not-low and let the next real response say what's true.
  const state = getRateLimitState(site);
  const expired = state.reset != null && state.reset.getTime() <= Date.now();
  return {
    ...state,
    low: !expired && state.remaining != null && state.remaining < RATE_LIMIT_RESERVE,
  };
}

// `forSearch` responses are deliberately NOT recorded. GitHub's rate limits
// are per-RESOURCE, and /search/code has its own budget of about 30 per
// minute against core's 5,000 per hour. Recording a search response's
// `x-ratelimit-remaining: 29` as though it described the core budget puts it
// instantly under RATE_LIMIT_RESERVE (100) — and since searchCodeForString
// sits directly on the ship path (backend.js's marker discovery,
// discover-file-mapping.js's auto-heal), the very first item of a run would
// leave every subsequent item's pre-check reading "low" and halt the run
// after one ship. Tracking core only keeps this state meaning one thing.
function recordRateLimitHeaders(site, res, { forSearch = false } = {}) {
  if (forSearch) return;
  const remaining = headerNumber(res, 'x-ratelimit-remaining');
  if (remaining === null) return;
  const reset = headerNumber(res, 'x-ratelimit-reset');
  lastRateLimitByCredential.set(rateLimitKey(site), {
    remaining,
    reset: reset === null ? null : new Date(reset * 1000),
    at: new Date(),
  });
}

// How long to wait before retrying, or null if this response is not a rate
// limit at all. The body is read from a CLONE so the caller's own
// `await res.text()` still works — every caller in this file reads the body
// of a failed response to build its error message, and consuming it here
// would turn a rate limit into an empty-message mystery.
async function rateLimitWaitMs(res) {
  if (res.status !== 403 && res.status !== 429) return null;

  const retryAfter = headerNumber(res, 'retry-after');
  const remaining = headerNumber(res, 'x-ratelimit-remaining');
  const reset = headerNumber(res, 'x-ratelimit-reset');

  // Header evidence first — it is unambiguous and costs nothing. A 403 with
  // neither signal is checked against the body, because a secondary limit
  // can arrive with no rate-limit header at all; a 403 that is genuinely
  // "this token cannot write to this repo" must NOT be retried, and the body
  // is the only thing that separates the two.
  const isPrimary = remaining === 0;
  const hasRetryAfter = retryAfter !== null && retryAfter > 0;
  if (!isPrimary && !hasRetryAfter) {
    const body = await res.clone().text().catch(() => '');
    if (!/rate limit|secondary rate|abuse detection/i.test(body)) return null;
  }

  const trueWaitMs = hasRetryAfter
    ? retryAfter * 1000
    : (reset === null ? RATE_LIMIT_MAX_WAIT_MS : reset * 1000 - Date.now());
  // `waitMs` is what's actually safe to sleep for — clamped at both ends:
  // never a busy-loop on a stale/absent reset, never longer than one cron
  // pass can afford to sit still. `trueWaitMs` (unclamped) is kept alongside
  // it so a caller who already knows the real reset is, say, 40 minutes out
  // can tell "the header already proves 2 retries can't reach this" from
  // "the wait is short enough that retrying might actually work" — clamping
  // it away here would erase exactly the evidence that distinction needs.
  return { waitMs: Math.min(Math.max(trueWaitMs, 1_000), RATE_LIMIT_MAX_WAIT_MS), trueWaitMs };
}

// Typed so callers can tell a wait-and-it-works failure from a permanent one
// WITHOUT regex-matching a provider message that changes without notice —
// see lib/failure-classification.js, which maps `rateLimited` onto its
// EXTERNAL_SERVICE class (the one class it treats as auto-retryable).
function rateLimitError(site, path, waitMs) {
  const reset = getRateLimitState(site).reset;
  const err = new Error(
    `GitHub rate limit reached for ${path}${reset ? ` (resets ${reset.toISOString()})` : ''} — `
    + `retried ${RATE_LIMIT_MAX_RETRIES}x, still limited.`,
  );
  err.rateLimited = true;
  err.retryAfterMs = waitMs;
  err.rateLimitReset = reset;
  return err;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every other outbound fetch in this codebase (page-content.js's fetchHtml,
// fetchResponseHeaders, fetchFinalUrl) wraps its call in an AbortController
// with a real deadline. This one never did — so a single GitHub connection
// that opens but never responds (no error, no rate-limit header, nothing to
// retry against) blocks this call, and everything awaiting it, forever.
// Confirmed root cause of the 2026-09-03 stuck daily run: blog-image.js's
// detection agent (new that day) calls getFileContent in a plain sequential
// loop with no per-call try/catch, so one hung request here silently froze
// the entire morning pipeline — no error logged, 0% CPU, no completion,
// because nothing ever threw. 30s (vs. page-content's 5s) because a
// recursive git/trees fetch on a large repo, or a big file's content, can
// legitimately take longer than an ordinary page load.
const GITHUB_REQUEST_TIMEOUT_MS = 30_000;

// CONDITIONAL GETS. A GET that GitHub answered with an ETag is repeated with If-None-Match; a 304 means "unchanged", costs NO rate limit,
// and is answered here from the stored body. The content is therefore always as fresh as an unconditional read (GitHub decides, not us),
// while the repeat reads that burned Zunkiree's 5000/hour three days running (tree + file reads repeated for every item of a pass) become
// free. Never used for writes, for code search, or for a body over ETAG_MAX_BODY (a huge tree is not worth the memory); the cache is a
// bounded LRU keyed by project + path, so one project's credential can never answer for another's.
const ETAG_MAX_ENTRIES = 400;
const ETAG_MAX_BODY = 2_000_000;
const etagCache = new Map();
const etagStats = { hits: 0, stored: 0, misses: 0 };
export const githubConditionalStats = () => ({ ...etagStats, entries: etagCache.size });
export const clearGithubConditionalCache = () => { etagCache.clear(); etagStats.hits = 0; etagStats.stored = 0; etagStats.misses = 0; };
const etagKeyFor = (site, method, path, forSearch) => (method === 'GET' && !forSearch && conditionalGetsMode() === 'on' ? `${site?.id ?? `${site?.repo_owner}/${site?.repo_name}`}|${path}` : null);
function rememberEtag(key, res, text) {
  const etag = res.headers.get('etag');
  if (!key || !etag || text.length > ETAG_MAX_BODY) return;
  etagCache.delete(key); // re-insert last = most recently used
  etagCache.set(key, { etag, text, contentType: res.headers.get('content-type') || 'application/json' });
  etagStats.stored++;
  if (etagCache.size > ETAG_MAX_ENTRIES) etagCache.delete(etagCache.keys().next().value);
}

async function githubRequest(site, method, path, body, { forSearch = false } = {}) {
  const etagKey = etagKeyFor(site, method, path, forSearch);
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GITHUB_REQUEST_TIMEOUT_MS);
    const cached = etagKey ? etagCache.get(etagKey) : null;
    let res;
    try {
      res = await fetch(`${API_BASE}${path}`, {
        method,
        headers: { ...(await authHeaders(site, { forSearch })), ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cached ? { 'If-None-Match': cached.etag } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error(`GitHub request timed out after ${GITHUB_REQUEST_TIMEOUT_MS}ms: ${method} ${path}`);
      }
      throw err;
    } finally {
      clearTimeout(timeout);
    }
    recordRateLimitHeaders(site, res, { forSearch });

    const rateLimit = await rateLimitWaitMs(res);
    if (rateLimit == null) {
      if (res.status === 304 && cached) { etagStats.hits++; return new Response(cached.text, { status: 200, headers: { 'content-type': cached.contentType, 'x-superrank-cache': 'etag-304' } }); }
      if (etagKey && res.ok) { etagStats.misses++; rememberEtag(etagKey, res, await res.clone().text().catch(() => '')); }
      else if (etagKey && cached) etagCache.delete(etagKey); // an error or a 404 now: never answer later from what was there before
      return res;
    }
    const { waitMs, trueWaitMs } = rateLimit;
    const attemptsLeft = RATE_LIMIT_MAX_RETRIES - attempt;
    // Fail fast when the header already proves retrying is futile — e.g. an
    // hourly reset 40 minutes out, which 2 retries at a 60s clamp each could
    // never reach regardless of how long this loop sleeps. Sleeping up to
    // RATE_LIMIT_MAX_RETRIES * RATE_LIMIT_MAX_WAIT_MS through a wait the data
    // already ruled out wastes wall-clock a cron pass can't spare, for no
    // chance of succeeding — the eventual throw was never in doubt.
    if (attempt >= RATE_LIMIT_MAX_RETRIES || trueWaitMs > attemptsLeft * RATE_LIMIT_MAX_WAIT_MS) {
      throw rateLimitError(site, path, waitMs);
    }

    console.warn(`[github] rate limited on ${method} ${path}; waiting ${Math.round(waitMs / 1000)}s (attempt ${attempt + 1}/${RATE_LIMIT_MAX_RETRIES})`);
    await sleep(waitMs);
  }
}

// Deletes one branch. Already gone (404/422) counts as deleted.
export async function deleteBranch(site, branch) {
  const res = await githubRequest(site, 'DELETE', `/repos/${repoPath(site)}/git/refs/heads/${branch}`);
  if (!res.ok && res.status !== 404 && res.status !== 422) throw new Error(`deleteBranch failed (${res.status}): ${await res.text()}`);
}

// SHA of the tip of an arbitrary real branch.
export async function getBranchSha(site, branch) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/git/ref/heads/${branch}`);
  if (!res.ok) throw new Error(`getBranchSha failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.object.sha;
}

// This site's default (production) branch name — the single source of
// truth every other function here and in implementers/lib/github-ops.js
// uses instead of each inlining its own `site.repo_default_branch || 'main'`
// fallback.
// A site can name its own WORKING branch (url_file_map.workBranch) when the branch it really builds on is not the repository's default: MOBILISE's `main` is
// behind and all of its work lives on `staging`, so batches are cut from, read from and opened into `staging`. Absent, nothing changes for any site.
export function defaultBranchName(site) {
  const work = site?.url_file_map?.workBranch;
  if (typeof work === 'string' && /^[A-Za-z0-9._\/-]{1,100}$/.test(work.trim())) return work.trim();
  return site.repo_default_branch || 'main';
}

// The branch a batch pull request is OPENED INTO. Usually the same as the
// default branch; a site that promotes content through a stage branch sets
// pr_target_branch (migration 197). Work is always CUT from defaultBranchName —
// only where its PR lands changes — so a batch's diff still contains only that
// batch, however far stage has drifted from main.
export function prTargetBranchName(site) {
  return site.pr_target_branch || defaultBranchName(site);
}

// SHA of the tip of the site's default (production) branch.
export async function getDefaultBranchSha(site) {
  return getBranchSha(site, defaultBranchName(site));
}

// When this site's PAT expires, as a Date — or null if it never does (classic
// PATs, and fine-grained ones created with no expiry) or GitHub didn't say.
//
// GitHub returns the token's own expiry on every authenticated response, in the
// `github-authentication-token-expiration` header. Nothing here read it, which
// meant a token one day from expiry looked exactly as healthy as a fresh one —
// and expiry is not a hypothetical failure mode: site 1's PAT expired between
// 2026-08-11 and 2026-08-12, the autonomous chain stopped opening PRs, and
// nothing noticed for two days because every surface only ever asked "does it
// work right now".
//
// A dead token throws (401 -> the caller's own error handling); this is
// deliberately for the "still working, but for how long" question only.
export async function getTokenExpiry(site) {
  const res = await githubRequest(site, 'GET', '/user');
  if (!res.ok) throw new Error(`Token check failed (${res.status})`);
  const raw = res.headers.get('github-authentication-token-expiration');
  if (!raw) return null;
  // Observed format is "2026-11-13 14:30:00 UTC"; ISO-8601 also parses. Both
  // are normalized here rather than at call sites, and an unparseable value
  // reports null (unknown) rather than a wrong date.
  const parsed = new Date(raw.trim().replace(' UTC', 'Z').replace(' ', 'T'));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

// Creates `refs/heads/<branchName>` pointing at fromSha. A 422 "Reference
// already exists" is treated as success (not an error) — apply() is safe to
// retry against a branch a prior attempt already created, matching this
// codebase's existing idempotent-write convention (§18).
export async function createBranch(site, branchName, fromSha) {
  const res = await githubRequest(site, 'POST', `/repos/${repoPath(site)}/git/refs`, {
    ref: `refs/heads/${branchName}`,
    sha: fromSha,
  });
  if (res.ok) return true;
  const body = await res.text();
  if (res.status === 422 && /already exists/i.test(body)) return true;
  throw new Error(`createBranch failed (${res.status}): ${body}`);
}

// Batch write-overlay (Action Center same-day batching, see github-ops.js's
// beginBatchPush/endBatchPush). While a batch is active for (site, branch),
// every commit created for it is chained locally WITHOUT moving the real
// branch ref until the whole batch finishes — one push instead of one per
// recommendation. But dozens of implementers read "what's currently on this
// branch" via getFileContent/getFileSha (marker-merge splices, the
// family-write-marker check) to decide how to merge the NEXT change in. Left
// alone, every read after the batch's first commit would see stale,
// pre-batch content — since the real ref hasn't moved — silently producing
// wrong merges, not just a missing feature. This overlay is what keeps those
// reads accurate: a write recorded here is what a same-branch read sees,
// even though GitHub itself hasn't been told about it yet.
const fileOverlays = new Map(); // key: `${site.id}:${branch}` -> Map<path, {content, sha}|null>

function overlayKey(site, branch) {
  return `${site.id}:${branch}`;
}

export function beginFileOverlay(site, branch) {
  fileOverlays.set(overlayKey(site, branch), new Map());
}

export function endFileOverlay(site, branch) {
  fileOverlays.delete(overlayKey(site, branch));
}

function getFileOverlay(site, branch) {
  return fileOverlays.get(overlayKey(site, branch)) || null;
}

// Records what a just-created (not-yet-pushed) batch commit actually wrote,
// so a later read on the same branch sees it. `sha: null` is deliberate —
// files here are always written via the tree API's inline `content` (see
// createCommitObject below), which never needs a blob sha to build the NEXT
// tree on top of it; only putFile's create-vs-update check reads
// getFileSha's return, and putFile is never used against an actively-
// batching branch (confirmed: no call site in server/implementers/).
export function recordFileOverlayWrites(site, branch, files) {
  const overlay = getFileOverlay(site, branch);
  if (!overlay) return;
  for (const f of files) overlay.set(f.path, { content: f.content, sha: null });
}

// Current blob SHA of a file on a given ref, or null if it doesn't exist yet
// (a brand-new file, e.g. a new landing page) — putFile needs this to decide
// create vs. update.
export async function getFileSha(site, path, ref) {
  const overlay = getFileOverlay(site, ref);
  if (overlay?.has(path)) return overlay.get(path)?.sha ?? null;
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/contents/${path}?ref=${encodeURIComponent(ref)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`getFileSha failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.sha;
}

// Real current content + blob SHA of a file on a given ref — the read half
// of a real merge (see implementers/lib/marker-merge.js): a marker-based
// splice needs the file's actual live text, not just its SHA, to find the
// real marker comments and confirm they're really there before writing
// anything. Returns null if the file doesn't exist on this ref.
export async function getFileContent(site, path, ref) {
  const overlay = getFileOverlay(site, ref);
  if (overlay?.has(path)) return overlay.get(path);
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/contents/${path}?ref=${encodeURIComponent(ref)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`getFileContent failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  // What this read saw, for overwrite protection (lib/content-index/overwrite-guard.js): the push later compares the file's current sha with it.
  noteFileRead(site?.id, ref, path, data.sha);
  return { content: Buffer.from(data.content, 'base64').toString('utf8'), sha: data.sha };
}

// Creates or updates one file on `branch`. `sha` must be the file's current
// blob SHA when updating an existing file (omit/null for a brand-new file) —
// GitHub's contents API rejects an update without it.
export async function putFile(site, { path, content, message, branch, sha }) {
  const res = await githubRequest(site, 'PUT', `/repos/${repoPath(site)}/contents/${path}`, {
    message,
    content: Buffer.from(content, 'utf8').toString('base64'),
    branch,
    ...(sha ? { sha } : {}),
  });
  if (!res.ok) throw new Error(`putFile failed (${res.status}): ${await res.text()}`);
  return res.json();
}

// Merges `base`'s current tip INTO `branch` (GitHub's server-side merge
// endpoint, not a PR) — used by getOrInitBatchBranch (implementers/lib/
// github-ops.js) to keep a shared per-day batch branch continuously in sync
// with the site's default branch throughout the day, instead of forking it
// once in the morning and letting it silently drift while more drafts land
// on it. Three real outcomes: 201 (merge commit created, branch now current),
// 204 (branch already contains base's tip, nothing to do), 409 (real merge
// conflict — cannot auto-sync, caller must surface this rather than splice
// against stale content). This is the ONE place this app ever merges two
// branches together outside of a human's own "Merge pull request" click on
// GitHub — it only ever merges FROM the trusted default branch INTO a
// disposable, not-yet-reviewed batch branch, never the other direction.
export async function mergeBranchFromBase(site, branch, base) {
  const res = await githubRequest(site, 'POST', `/repos/${repoPath(site)}/merges`, {
    base: branch,
    head: base,
    commit_message: `Sync ${branch} with ${base}`,
  });
  if (res.status === 204) return { ok: true, conflicted: false, synced: false };
  // `sha` (the new merge commit) lets the caller diff beforeSha...sha via
  // compareCommits below to see exactly what the merge changed — a *clean*
  // (non-409) git merge can still silently corrupt a marker-based field, see
  // implementers/lib/marker-merge.js's findMarkerCorruption for why.
  if (res.status === 201) return { ok: true, conflicted: false, synced: true, sha: (await res.json()).sha };
  if (res.status === 409) return { ok: false, conflicted: true };
  throw new Error(`mergeBranchFromBase failed (${res.status}): ${await res.text()}`);
}

// Files changed between two refs (commit SHAs, branch names, or tags) — used
// by getOrInitBatchBranch (implementers/lib/github-ops.js) right after a
// clean mergeBranchFromBase to see exactly which files that sync touched,
// so they can be checked for marker corruption without re-scanning the
// entire repo. GitHub's compare API caps `files` at 300 entries per
// response (silently, via `.diff_url`) — acceptable here since a same-day
// batch sync only ever touches the handful of files that day's drafts
// wrote to, nothing close to that limit in practice.
export async function compareCommits(site, base, head) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`);
  if (!res.ok) throw new Error(`compareCommits failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  // `removed` is what the compare says the head DELETES relative to the base (status 'removed'); callers that only need names keep using `files`.
  return { files: (data.files || []).map((f) => f.filename), removed: (data.files || []).filter((f) => f.status === 'removed').map((f) => f.filename) };
}

// How far `head` is from `base`, read-only: commits head is ahead of / behind base, and the files each side changed since they diverged.
// `headFiles` is what the branch itself changed (the work it carries); `baseFiles` is what base changed since the branch was cut (what the
// branch has not seen). A file in both is the one a stale branch can silently revert. GitHub caps each file list at 300 (`truncated`).
export async function compareBranchStatus(site, base, head) {
  const get = async (a, b) => {
    const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/compare/${encodeURIComponent(a)}...${encodeURIComponent(b)}`);
    if (!res.ok) throw new Error(`compareBranchStatus failed (${res.status}): ${await res.text()}`);
    return res.json();
  };
  const forward = await get(base, head);
  const behindBy = forward.behind_by ?? 0;
  const out = {
    aheadBy: forward.ahead_by ?? 0, behindBy,
    headFiles: (forward.files || []).map((f) => f.filename), baseFiles: [], truncated: (forward.files || []).length >= 300,
  };
  if (behindBy > 0) {
    const reverse = await get(head, base);
    out.baseFiles = (reverse.files || []).map((f) => f.filename);
    out.truncated = out.truncated || (reverse.files || []).length >= 300;
  }
  return out;
}

// Atomically writes N files to `branch` as ONE commit via the Git Data API
// (tree -> commit -> ref update) instead of N sequential Contents-API PUTs.
// Used in place of a putFile-per-file loop specifically for multi-file
// draft types (llms-txt+robots.txt, broken-link-fix's multi-page strip) — a
// real incident showed the sequential-loop approach can leave an earlier
// file's commit permanently stranded on a shared batch branch, owned by no
// draft, if a LATER file in the same loop fails (stale SHA, transient
// GitHub 5xx). This way it's genuinely all-or-nothing: either every file
// lands in one commit, or the ref never moves and nothing changed. Tree
// entries take `content` directly (GitHub creates the blob for you) — no
// per-file SHA lookup needed first, unlike putFile, since a tree diff
// against `base_tree` handles create vs. update either way.
// Creates a commit object on top of `parentSha`'s tree — WITHOUT moving any
// branch ref. Split out of commitFilesAtomic (below) specifically for
// Action Center batching: github-ops.js's deferred mode chains several of
// these locally (each one's parent is the previous one's sha, not yet
// pointed to by any ref) and only moves the ref once, at the end, via
// updateRef — so GitHub (and therefore Vercel's per-push preview build)
// only sees the branch move once per batch, not once per commit.
//
// `treeBaseSha` (defaults to `parentSha`, unchanged for every existing
// caller): the commit whose TREE this new commit's content builds on top
// of, when it differs from the commit this new commit's PARENT link points
// to. The one real caller of that split is github-ops.js's same-day squash
// (endBatchPush) — the new commit's tree must include everything already
// accumulated on today's batch branch (treeBaseSha = the branch's current
// tip), but its parent must skip past today's earlier batch commit(s)
// straight to the site's real pre-today base (parentSha), so the branch
// ends up with exactly one commit for the day instead of a chain.
export async function createCommitObject(site, parentSha, files, message, { treeBaseSha = parentSha } = {}) {
  const commitRes = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/git/commits/${treeBaseSha}`);
  if (!commitRes.ok) throw new Error(`createCommitObject (read commit) failed (${commitRes.status}): ${await commitRes.text()}`);
  const baseTree = (await commitRes.json()).tree.sha;

  const treeRes = await githubRequest(site, 'POST', `/repos/${repoPath(site)}/git/trees`, {
    base_tree: baseTree,
    // `delete: true` removes the path (a null sha in the tree); everything else writes the content as before.
    tree: files.map((f) => (f.delete ? { path: f.path, mode: '100644', type: 'blob', sha: null } : { path: f.path, mode: '100644', type: 'blob', content: f.content })),
  });
  if (!treeRes.ok) throw new Error(`createCommitObject (create tree) failed (${treeRes.status}): ${await treeRes.text()}`);
  const newTree = (await treeRes.json()).sha;

  const newCommitRes = await githubRequest(site, 'POST', `/repos/${repoPath(site)}/git/commits`, {
    message, tree: newTree, parents: [parentSha],
  });
  if (!newCommitRes.ok) throw new Error(`createCommitObject (create commit) failed (${newCommitRes.status}): ${await newCommitRes.text()}`);
  return (await newCommitRes.json()).sha;
}

// The first line of `sha`'s own commit message — used only by github-ops.js's
// same-day squash to recover an earlier batch commit's real human-readable
// entry list before folding it into a combined message, so squashing never
// silently drops the record of what an earlier-today invocation shipped.
export async function getCommitMessage(site, sha) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/git/commits/${sha}`);
  if (!res.ok) throw new Error(`getCommitMessage failed (${res.status}): ${await res.text()}`);
  const { message } = await res.json();
  return (message || '').split('\n')[0];
}

// Moves `branch`'s ref to point at `sha` — the actual "push" GitHub (and
// Vercel's GitHub integration) sees as a new event. Split out so a caller
// batching several createCommitObject calls can do this exactly once, for
// the whole batch, instead of once per commit.
//
// `force` (default false, unchanged for every existing caller): GitHub
// rejects a non-fast-forward ref update unless this is set. The one caller
// that ever needs it is github-ops.js's same-day squash, whose replacement
// commit is NOT a descendant of the commit it replaces (same tree content,
// different parent) — an ordinary fast-forward update would be refused.
export async function updateRef(site, branch, sha, { force = false } = {}) {
  const body = force ? { sha, force: true } : { sha };
  const res = await githubRequest(site, 'PATCH', `/repos/${repoPath(site)}/git/refs/heads/${branch}`, body);
  if (!res.ok) throw new Error(`updateRef failed (${res.status}): ${await res.text()}`);
}

// Atomically writes N files to `branch` as one commit AND pushes it
// immediately (tree -> commit -> ref update) — the original, single-call
// shape every non-batching caller (rollback, platform self-repair scripts,
// a human's single-click "ship this one" draft) still uses unchanged.
export async function commitFilesAtomic(site, branch, files, message) {
  const refSha = await getBranchSha(site, branch);
  const newCommitSha = await createCommitObject(site, refSha, files, message);
  await updateRef(site, branch, newCommitSha);
  return { sha: newCommitSha };
}

// Opens a PR from `branch` into the site's default branch. Never merges —
// merging is always a human, on GitHub itself.
export async function openPullRequest(site, { branch, title, body, base = null }) {
  const res = await githubRequest(site, 'POST', `/repos/${repoPath(site)}/pulls`, {
    head: branch,
    // An explicit base wins (the batch router, lib/pr-routing.js, and the stage -> main promotion PR); otherwise the site's own target.
    base: base || prTargetBranchName(site),
    title,
    body,
  });
  if (!res.ok) throw new Error(`openPullRequest failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return { number: data.number, url: data.html_url };
}

// Points an OPEN pull request at a different base branch (GitHub allows this while the PR is open). Used when a day that began as
// light content edits (PR into main) gains a landing page, blog post or template fix, which must go through stage instead.
export async function retargetPullRequest(site, prNumber, base) {
  const res = await githubRequest(site, 'PATCH', `/repos/${repoPath(site)}/pulls/${prNumber}`, { base });
  if (!res.ok) throw new Error(`retargetPullRequest failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return { number: data.number, url: data.html_url, base: data.base?.ref ?? base };
}

// Changes an open pull request's title and/or body (PATCH /pulls/:n). Used by the setup PR when it is rebuilt in place.
export async function updatePullRequest(site, prNumber, { title, body }) {
  const res = await githubRequest(site, 'PATCH', `/repos/${repoPath(site)}/pulls/${prNumber}`, { ...(title != null ? { title } : {}), ...(body != null ? { body } : {}) });
  if (!res.ok) throw new Error(`updatePullRequest failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return { number: data.number, url: data.html_url };
}

// Real-evidence read for the "Check PR Status" action — reports GitHub's own
// merged/state, never inferred locally. Also surfaces GitHub's own
// mergeable/mergeable_state (previously discarded here) — the only signal
// this app has for "this PR can no longer auto-merge" (a batch branch that's
// gone stale/conflicted relative to the default branch) without a human
// having to open the PR on GitHub and see the red banner themselves.
// `mergeable` is null immediately after a push while GitHub computes it in
// the background — real-not-yet-known, not "not conflicted."
export async function getPullRequest(site, prNumber) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/pulls/${prNumber}`);
  if (!res.ok) throw new Error(`getPullRequest failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return { state: data.state, merged: data.merged, mergeable: data.mergeable, mergeableState: data.mergeable_state, base: data.base?.ref ?? null, headSha: data.head?.sha ?? null, headRef: data.head?.ref ?? null, mergeSha: data.merge_commit_sha ?? null, mergedAt: data.merged_at ?? null, mergedBy: data.merged_by?.login ?? null, mergedByType: data.merged_by?.type ?? null, title: data.title ?? null, url: data.html_url ?? null };
}

// Open pull requests INTO one base branch, with their head branch names. Read-only. The platform staging agent
// (agents/lib/platform-staging-merge.js) uses it to find the self-repair PRs waiting on stage.
export async function listOpenPullRequestsForBase(site, base) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=100`);
  if (!res.ok) throw new Error(`listOpenPullRequestsForBase failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return (Array.isArray(data) ? data : []).map((pr) => ({ number: pr.number, headRef: pr.head?.ref ?? null, base: pr.base?.ref ?? null, headSha: pr.head?.sha ?? null, url: pr.html_url }));
}

// ---- Release workflow (agents/lib/platform-release.js, lib/promotion-branch.js) -------------------------------------------------
// Pull requests merged INTO one base branch, newest first, with the merge commit, labels and head branch. Read-only.
export async function listMergedPullRequestsForBase(site, base, { pages = 2 } = {}) {
  const out = [];
  for (let page = 1; page <= pages; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/pulls?state=closed&base=${encodeURIComponent(base)}&sort=updated&direction=desc&per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`listMergedPullRequestsForBase failed (${res.status}): ${await res.text()}`);
    // eslint-disable-next-line no-await-in-loop
    const data = await res.json();
    for (const pr of Array.isArray(data) ? data : []) {
      if (!pr.merged_at) continue;
      out.push({ number: pr.number, title: pr.title, url: pr.html_url, headRef: pr.head?.ref ?? null, headSha: pr.head?.sha ?? null, base: pr.base?.ref ?? null, mergeSha: pr.merge_commit_sha ?? null, mergedAt: pr.merged_at, labels: (pr.labels || []).map((l) => l.name) });
    }
    if (!Array.isArray(data) || data.length < 100) break;
  }
  return out;
}

// The most recently MERGED pull request whose head is `branch` (null when none). Read-only. Used by batch-pr-recovery.js
// so a batch branch whose commits are no longer "ahead of main" BECAUSE they were merged is not mistaken for a branch whose
// push never landed (2026-11-23: nine merged, live drafts were marked abandoned after PR #14 on superrank-web merged).
export async function findMergedPullRequestForHead(site, branch) {
  const owner = site?.repo_owner;
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/pulls?state=closed&head=${encodeURIComponent(`${owner}:${branch}`)}&sort=updated&direction=desc&per_page=20`);
  if (!res.ok) throw new Error(`findMergedPullRequestForHead failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  const pr = (Array.isArray(data) ? data : []).find((p) => p.merged_at && p.head?.ref === branch);
  return pr ? { number: pr.number, url: pr.html_url, mergedAt: pr.merged_at } : null;
}

// Subject lines of every commit in a pull request (GitHub caps this list at 250).
export async function listPullRequestCommitSubjects(site, prNumber) {
  const out = [];
  for (let page = 1; page <= 3; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/pulls/${prNumber}/commits?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`listPullRequestCommitSubjects failed (${res.status}): ${await res.text()}`);
    // eslint-disable-next-line no-await-in-loop
    const data = await res.json();
    for (const c of Array.isArray(data) ? data : []) out.push(String(c?.commit?.message || '').split('\n')[0]);
    if (!Array.isArray(data) || data.length < 100) break;
  }
  return out;
}

// The files a pull request changed (added / modified / removed / renamed), every page.
export async function listPullRequestFiles(site, prNumber) {
  const out = [];
  for (let page = 1; page <= 10; page += 1) {
    // eslint-disable-next-line no-await-in-loop
    const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/pulls/${prNumber}/files?per_page=100&page=${page}`);
    if (!res.ok) throw new Error(`listPullRequestFiles failed (${res.status}): ${await res.text()}`);
    // eslint-disable-next-line no-await-in-loop
    const data = await res.json();
    for (const f of Array.isArray(data) ? data : []) out.push({ path: f.filename, status: f.status, previousPath: f.previous_filename ?? null, patch: f.patch ?? '' });
    if (!Array.isArray(data) || data.length < 100) break;
  }
  return out;
}

// The first parent of a commit — for a squash/merge commit on stage, the stage tip just BEFORE that change.
export async function getCommitParentSha(site, sha) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/commits/${encodeURIComponent(sha)}`);
  if (!res.ok) throw new Error(`getCommitParentSha failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return data.parents?.[0]?.sha ?? null;
}

// GitHub Actions runs of one workflow file for one commit. How the release agent knows whether the repo's OWN deploy
// workflow (deploy-staging.yml / deploy.yml) ran for a merge, and how it ended.
export async function getWorkflowRunsForSha(site, workflowFile, sha) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${encodeURIComponent(sha)}&per_page=10`);
  if (!res.ok) throw new Error(`getWorkflowRunsForSha failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return (data.workflow_runs || []).map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion, url: r.html_url, headSha: r.head_sha, createdAt: r.created_at }));
}

// The most recent runs of one workflow on one branch. Needed because GitHub drops an older PENDING run when a newer push to
// the same concurrency group arrives: a deploy for an earlier merge can be "cancelled" while the later run (which deploys
// the branch head, so includes it) succeeds.
export async function getWorkflowRunsForBranch(site, workflowFile, branch) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?branch=${encodeURIComponent(branch)}&per_page=20`);
  if (!res.ok) throw new Error(`getWorkflowRunsForBranch failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return (data.workflow_runs || []).map((r) => ({ id: r.id, status: r.status, conclusion: r.conclusion, url: r.html_url, headSha: r.head_sha, createdAt: r.created_at }));
}

// Labels are the release agent's state: stateless, visible on the PR, and auditable by a person. GitHub creates a label the
// first time it is used.
export async function addPullRequestLabels(site, prNumber, labels) {
  const res = await githubRequest(site, 'POST', `/repos/${repoPath(site)}/issues/${prNumber}/labels`, { labels });
  if (!res.ok) throw new Error(`addPullRequestLabels failed (${res.status}): ${await res.text()}`);
  return true;
}

export async function commentOnPullRequest(site, prNumber, body) {
  const res = await githubRequest(site, 'POST', `/repos/${repoPath(site)}/issues/${prNumber}/comments`, { body });
  if (!res.ok) throw new Error(`commentOnPullRequest failed (${res.status}): ${await res.text()}`);
  return true;
}

// Merges a pull request. This is the ONE place this app merges a PR, and it is never called directly: only lib/ship-flow.js's
// mergeStagePr calls it, after it has checked that a signed-in person asked for it, that the PR targets the site's STAGE branch
// (never main), and that its checks passed. Merging into main is always a person, on GitHub.
export async function mergePullRequest(site, prNumber, { method = 'squash', sha = null } = {}, deps = {}) {
  // Owner rule (sitePolicy.ownerRules.stagingOnly): this site's pull requests are only ever merged into its stage branch, whoever asks.
  if (ownerRulesFor(site).stagingOnly) {
    const pr = await (deps.getPr || getPullRequest)(site, prNumber);
    if (!pr?.base || pr.base !== site.pr_target_branch || pr.base === defaultBranchName(site)) throw new Error(`mergePullRequest refused: this site only merges into its stage branch (owner rule), and PR ${prNumber} goes to "${pr?.base}".`);
  }
  const res = await githubRequest(site, 'PUT', `/repos/${repoPath(site)}/pulls/${prNumber}/merge`, { merge_method: method, ...(sha ? { sha } : {}) });
  if (!res.ok) throw new Error(`mergePullRequest failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return { merged: Boolean(data.merged), sha: data.sha || null };
}

// Full recursive file listing of a branch's tree — the one real inventory of
// "every file that actually exists in this repo," used by
// implementers/lib/discover-file-mapping.js to find a url_file_map candidate
// by real filename instead of guessing from framework convention. GitHub
// truncates the response (silently, via `truncated: true`) past ~100,000
// entries/7MB — surfaced to the caller rather than swallowed, since a
// truncated listing can produce false "no candidate found" results.
export async function getRepoTree(site, branch) {
  const sha = await getBranchSha(site, branch);
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/git/trees/${sha}?recursive=1`);
  if (!res.ok) throw new Error(`getRepoTree failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  const files = (data.tree || []).filter((entry) => entry.type === 'blob').map((entry) => entry.path);
  return { files, truncated: !!data.truncated };
}

// Real full-repo snapshot as gzipped tar bytes, at `ref` (defaults to the
// site's own default branch) — GitHub's tarball endpoint, still one
// authenticated REST call like everything else in this file (fetch follows
// the redirect to codeload.github.com itself; no git binary, no PAT ever
// touches a URL or a cloned .git directory). Used by
// server/design-agent/repo-checkout.js to give the Design Agent's isolated
// Docker workspace a real, complete copy of the tenant's actual repo instead
// of one page's rendered HTML — the only consumer that needs more than a
// handful of individual files, so it's the one caller of this rather than
// looping getFileContent over getRepoTree's file list.
export async function getRepoTarball(site, ref) {
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/tarball/${encodeURIComponent(ref || defaultBranchName(site))}`);
  if (!res.ok) throw new Error(`getRepoTarball failed (${res.status}): ${await res.text()}`);
  return Buffer.from(await res.arrayBuffer());
}

// Last-resort candidate finder for broken-link-fix's Layer 2 (see
// implementers/backend.js's computeBrokenLinkFixMerge) — locates files by
// literal content match via GitHub's Code Search API, when url_file_map has
// no entry (or no anchor match) for any of a finding's known source pages.
// This is fundamentally different from url-file-map.js's resolveFile: it
// finds a file by REAL, literal content, not by guessing a path from
// framework convention — but it's still only a candidate list. Callers MUST
// re-verify each result with a real regex match (href-rewrite-inject.js's
// stripLink) before touching anything; search relevance is never trusted
// alone.
//
// Caveat: GitHub's code search only indexes the repo's DEFAULT branch and
// files under ~384KB, and has its own, stricter rate limit than the
// Contents API used elsewhere in this file — call this only as a genuine
// last resort, never speculatively. If the working ref isn't actually this
// repo's default branch, results may miss files that exist there but
// haven't been indexed yet.
export async function searchCodeForString(site, literal, { maxResults = 5 } = {}) {
  const envVar = githubTokenEnvVar(site);
  const token = await resolveGithubToken(site, { forSearch: true });
  if (isFineGrainedToken(token)) {
    throw new Error(
      `Code search would silently return 0 results with a fine-grained PAT — set ` +
      `${envVar}_SEARCH (or the global GITHUB_SEARCH_PAT) to a classic PAT with ` +
      `"repo" scope to enable it.`
    );
  }
  const q = `"${literal}" repo:${repoPath(site)}`;
  const res = await githubRequest(site, 'GET', `/search/code?q=${encodeURIComponent(q)}&per_page=${maxResults}`, undefined, { forSearch: true });
  if (!res.ok) throw new Error(`searchCodeForString failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  const paths = (data.items || []).map((item) => item.path);
  return [...new Set(paths)].slice(0, maxResults);
}

// GitHub Check Runs for a real commit/ref — the read half of the Rendering
// Validation Gate's Phase 2 (implementers/lib/rendering-gate.js's
// checkClientBuildStatus): a client repo's own "rendering-validation"
// GitHub Actions job (installed via scripts/install-rendering-workflow.js)
// reports its result here, and this app reads it back rather than trusting
// a locally-run build it never actually performed.
// A GitHub App without "Checks"/"Actions" read is refused (403) on a PRIVATE repository, so build results could not be read (superrank-web). The site's own token
// is tried for these READS only; when it is refused too, the App's answer is the one reported.
async function readBuild(site, path) {
  const res = await githubRequest(site, 'GET', path);
  const token = process.env[githubTokenEnvVar(site)];
  if (res.status !== 403 || !token || !usesGithubApp(site)) return res;
  const retry = await fetch(`${API_BASE}${path}`, { headers: { Authorization: `token ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' }, signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS) });
  return retry.ok ? retry : res;
}

export async function getCheckRunsForRef(site, ref) {
  const res = await readBuild(site, `/repos/${repoPath(site)}/commits/${encodeURIComponent(ref)}/check-runs`);
  if (!res.ok) throw new Error(`getCheckRunsForRef failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return (data.check_runs || []).map((r) => ({ name: r.name, status: r.status, conclusion: r.conclusion }));
}

// The same check runs, with the ids and links the build-repair loop (lib/pr-build-repair.js) needs to read WHY one failed. For a GitHub Actions job the
// check run id is the job id, which is what getJobLogText takes.
export async function getCheckRunsDetailedForRef(site, ref) {
  const res = await readBuild(site, `/repos/${repoPath(site)}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`);
  if (!res.ok) throw new Error(`getCheckRunsDetailedForRef failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return (data.check_runs || []).map((r) => ({ id: r.id, name: r.name, status: r.status, conclusion: r.conclusion, url: r.html_url ?? null, completedAt: r.completed_at ?? null }));
}

// The plain-text log of one GitHub Actions job (GitHub answers with a redirect to the log file; fetch follows it). Truncated to the LAST `maxChars`:
// the error is at the end of a build log, and a long install step above it is noise.
export async function getJobLogText(site, jobId, { maxChars = 120000 } = {}) {
  const res = await readBuild(site, `/repos/${repoPath(site)}/actions/jobs/${jobId}/logs`);
  if (!res.ok) throw new Error(`getJobLogText failed (${res.status}): ${await res.text()}`);
  const text = await res.text();
  return text.length > maxChars ? text.slice(-maxChars) : text;
}

// Lists open PRs whose head is exactly `branch` — used to detect "does
// today's batch branch already have a PR open" before trying to open a new
// one, since GitHub 422s on a second PR for the same head->base pair.
export async function listOpenPullRequestsForBranch(site, branch) {
  const owner = repoPath(site).split('/')[0];
  const head = `${owner}:${branch}`;
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/pulls?state=open&head=${encodeURIComponent(head)}`);
  if (!res.ok) throw new Error(`listOpenPullRequestsForBranch failed (${res.status}): ${await res.text()}`);
  return res.json();
}

// Whether a PERSON has already reviewed or commented on this PR: a review, an inline review comment, or a conversation comment by a non-bot account.
// Rewriting the PR's commit would orphan review comments (they are tied to a commit sha), so the batch squash (github-ops.js planBatchCommit) only rewrites a PR nobody has
// touched. Any failure to ask throws; the caller treats that as "yes, touched" (never rewrite on doubt).
export async function pullRequestHasHumanActivity(site, prNumber) {
  const base = `/repos/${repoPath(site)}`;
  const get = async (path) => {
    const res = await githubRequest(site, 'GET', `${base}${path}?per_page=100`);
    if (!res.ok) throw new Error(`pullRequestHasHumanActivity failed (${res.status}) on ${path}`);
    return res.json();
  };
  const [reviews, inline, convo] = await Promise.all([get(`/pulls/${prNumber}/reviews`), get(`/pulls/${prNumber}/comments`), get(`/issues/${prNumber}/comments`)]);
  const human = (x) => x?.user && x.user.type !== 'Bot' && !/\[bot\]$/i.test(x.user.login || '');
  return reviews.some(human) || inline.some(human) || convo.some(human);
}

// Commit SUBJECTS on `branch` that are not on the repo's base branch — i.e.
// exactly what this branch would contribute if a PR were opened for it.
//
// Exists so a recovery pass can answer "did this specific draft's commit
// actually reach GitHub?" with EVIDENCE rather than by reading an error
// string. That distinction is the whole bug this was written for: a batch
// whose endBatchPush succeeded but whose PR call then failed leaves drafts
// carrying a PR-stage error, and lib/draft-ship-state.js reads any
// apply_error on 'branch_pushed' as proof the commit was never pushed — true
// for a push-stage failure, false here, and the difference decides between
// re-opening one PR and regenerating every draft from scratch.
//
// pushDraftBranch writes the subject `Action Center: apply <type> draft #<id>`,
// so the draft id is recoverable from the subject alone; no commit sha needs
// to be persisted for this to work on rows that predate it.
//
// Uses /compare rather than /commits so the answer is inherently "ahead of
// base" — a branch sitting exactly at base returns an empty list instead of
// base's entire history, which is the honest reading of "this branch has
// nothing to open a PR for".
export async function listCommitSubjectsAheadOfBase(site, branch, { base = null } = {}) {
  const from = base || defaultBranchName(site);
  const res = await githubRequest(site, 'GET', `/repos/${repoPath(site)}/compare/${encodeURIComponent(from)}...${encodeURIComponent(branch)}`);
  if (res.status === 404) return null; // branch (or base) is gone — caller decides
  if (!res.ok) throw new Error(`listCommitSubjectsAheadOfBase failed (${res.status}): ${await res.text()}`);
  const data = await res.json();
  return (data.commits || []).map((c) => (c.commit?.message || '').split('\n')[0]);
}
