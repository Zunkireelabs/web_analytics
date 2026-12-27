import { findOpenRecommendation, insertRecommendation, mergeIntoRecommendation, refreshRecommendationBlockState, listOpenRecommendations, listOpenBlockedRecommendations, closeStaleRecommendations, markRecommendationsUnfixable, getRecommendationById, closeRecommendation } from '../../store/recommendations.js';
import { decideRecheck } from './nightly-recheck.js';
import { isUnshippablePaginationFix } from './paginated-pages.js';
import { getLiveDraftsByFindingId } from '../../store/drafts.js';
import { attemptSummaryByFinding } from '../../store/recommendation-attempts.js';
import { categoryByAgentId } from './command-center.js';
import { riskTierForGenerator, requiresHumanReview } from './risk-tiers.js';
import { isProtectedChange } from './protected-pages.js';
import { getProtectedPageSet } from '../../store/protected-pages.js';
import { createRecommendationGates } from './recommendation-gates.js';
import { classify } from './recommendation-taxonomy.js';
import { recheckLink } from './technical-seo-analysis.js';
import { getSiteById } from '../../store/read.js';
import { daysAgoInTz } from '../../util/dates.js';
import { runAgent } from '../runner.js';
import { safeMessage } from '../../lib/errors.js';
import { RECOMMENDATION_AGENT_IDS } from './insights.js';
import { recordAuditEvent } from '../../store/admin/audit-log.js';
import { claimForItem } from './work-claims.js';

// A pseudo-req for audit writes made from background/cron code with no real
// HTTP request behind them — same pattern design-drift.js/webhooks.js/
// connect-repo.js each already use their own copy of, rather than a shared
// export, since audit-log.js's recordActor only reads req.userId/req.siteId/
// req.ip/req.get and none of these callers has a real req to begin with.
function systemActorReq(siteId) {
  return { userId: null, siteId, ip: null, get: () => null };
}

// The Recommendation Coordinator (Phase 4 M1). This is the ONLY component
// allowed to create or update rows in the `recommendations` table, which is
// in turn the only source the Action Center's recommendation list reads
// from (routes/action-center.js). It does NOT compute findings itself —
// Search Analytics agents keep producing Finding[] exactly as before
// (agents/*.js -> facts.findings), and buildRecommendations() (this same
// directory's recommendations.js) is untouched and keeps grounding those
// findings into generator-ready params for its own existing callers
// (Command Center, Copilot, the daily notification job). The coordinator
// takes THAT already-grounded output as input and is what collapses
// multiple agents' findings about the same page + recommendation_type into
// one persisted row instead of one-per-agent.

// Site-level generators: exactly one real instance exists for the whole
// site, never one per page, unlike meta-title/schema/expand-content/etc.
// trust-compliance.js's cookie/privacy/terms checks in particular give
// their `missing` variant no real page at all (params.page stays null) but
// their `broken` variant a real one (the dead link's own target) — the SAME
// underlying issue naming a different `page` value depending on which
// status this run happened to observe. Left keyed on the real page value,
// that produces two permanently-separate recommendation rows for one
// document (confirmed as a real report: "Draft Terms of Service" and
// "Draft Terms of Service — /terms/" both showing at once) since a status
// flip between two runs never revisits the earlier row. Normalizing the key
// to '' collapses both into one row regardless of which status produced it.
const SITE_LEVEL_GENERATOR_IDS = new Set([
  'cookie-policy', 'privacy-policy', 'terms-of-service',
  'llms-txt', 'security-headers', 'html-lang', 'sitemap', 'robots-fix',
  // Exactly one real nginx config per site, same as security-headers above.
  'soft-404-nginx',
  // Same nginx config, own hash-marker region — still one row per site.
  'compression-nginx',
  // Exactly one robots.txt per site, same as robots-fix above — a site
  // either has one or doesn't, so this can never collide across pages.
  'robots-bootstrap',
  // One IndexNow key per site, and one key file for it.
  'indexnow',
]);

// Every `reportOnly.kind` any agent raises (agents/types.js's ReportOnly) —
// a confirmed, real defect with no safe automatic fix, by the detecting
// agent's own deliberate choice not to set recommendedAction. None of these
// has (or should ever get) a matching file under generators/, so a row of
// this type can never be drafted; its blocked_reason is not a gate verdict,
// it's the whole reason the row exists. refreshBlockedRecommendations below
// is the one place that distinction wasn't honored — see its comment.
// Kept as a static list rather than checking generators/registry.js's
// getGenerator() (which would return the correct null just as well): that
// function `import()`s every file under generators/ on first call, several
// of which transitively pull in the OpenAI SDK, and refreshBlockedRecommendations
// runs inside a request/cron path this file's own tests deliberately keep
// free of that chain.
const REPORT_ONLY_KINDS = new Set([
  'query-cannibalization', 'authority-backlinks-lost', 'duplicate-content',
  'device-ctr-deficit', 'competitor-outranking', 'competitor-backlink-gap',
  'font-size-inconsistency', 'keyword-cluster-gap', 'templated-duplicate-family',
  'url-variant-duplicate', 'sitemap-index-conflict', 'redirect-chain', 'query-param-duplicate',
  'soft-404', 'seo-drift', 'sxo-mismatch', 'legal-page-design-drift',
]);

// Marks a blocked_reason as coming from action-center-reconciler.js's
// surfaceCapabilityGaps (2026-09 lifecycle-gap audit finding #1), not from
// any condition gates.evaluate() can see or re-derive — it's a diagnosis
// string about a shared generator defect, not a page/file/config state.
// Exported so surfaceCapabilityGaps builds its block text with the exact
// same prefix rather than two copies of one string drifting apart.
export const CAPABILITY_GAP_BLOCK_PREFIX = 'Part of a shared capability gap on "';

// The real key for a recommendation row — (siteId, page, generatorId) isn't
// always enough on its own: analytics-install's GA4 and Facebook Pixel
// findings share the same generatorId AND the same page (the homepage), so
// without a discriminator here they'd collide into one row and one of the
// two providers would silently disappear from Recommendations forever
// (mergeIntoRecommendation only merges finding_ids in, it never surfaces
// both as separate cards). Encoding `provider` into the key is enough to
// keep them distinct; it's never rendered (getRecommendations doesn't
// return the `page` column to callers), so it's safe to repurpose here.
//
// expand-content has the identical shape: geo-signals.js raises up to 4
// independent findings for the same page (author-byline, freshness-date,
// comparison-content, external-citations — see GEO_SIGNAL_RULES), each with
// its own non-interchangeable `params.focus`. Without a discriminator they
// collided into one row: `issue` froze on whichever focus was inserted
// first, `params` kept getting overwritten by whichever focus synced last
// (mergeIntoRecommendation's `params = COALESCE($5, params)`), so the card
// could show the author-byline label while actually holding
// external-citations params — generating it then ran the wrong focus and
// surfaced a citation-search error under an author-byline heading. Same
// fix as analytics-install: encode the discriminator into the key.
//
// broken-link-fix (also used for the "invalid citation" variant — see
// technical-seo.js) has it too: `params.page` is only the FIRST page a dead
// href happened to be crawled from (c.sourcePages[0]), so two unrelated dead
// links that both first turned up on the same page (e.g. a shared
// footer/nav template, or a repeated citation across many blog posts)
// collided into one row. Confirmed as a real report: a site with 4 distinct
// verified broken links showed only 1 in the Action Center, and its `href`
// kept flipping to whichever finding synced last — the other 3 findings
// were tracked in finding_ids (so they never re-opened) but had no row of
// their own to generate a fix from. `href` is the actual identity of a
// broken-link-fix recommendation, not the page it was first seen on.
// blog-outline has the same shape of bug as the three cases above it: it has
// no `params.page` at all (it drafts net-new content, not tied to an
// existing page — see generators/blog-outline.js), only `params.topic`. Both
// content-gap.js and ai-recommendation.js already raise blog-outline
// findings today, and without a discriminator here every one of them
// collapses to the same page='' key, so a second distinct topic never gets
// its own row — it silently disappears into finding_ids on whichever topic
// synced first. `topic` is the real identity of a blog-outline
// recommendation, the same way `href` is for broken-link-fix.
// A page reachable at both its `www.` and bare-domain variant (or with vs.
// without a trailing slash) is the same resource, but the crawler's `page`
// param is whichever exact URL variant that particular crawl happened to
// request — so two crawls of the identical page can otherwise mint two
// different dedup keys and split into two Action Center cards for the same
// underlying issue. Confirmed as a real report: the same crm.zunkiree.com
// dead link showed as one recommendation keyed to
// https://www.zunkireelabs.com/products/ai-crm/ and a second keyed to
// https://zunkireelabs.com/products/ai-crm/ (no `www.`).
//
// Deliberately scoped to ONLY broken-link-fix/missing-page-create, not
// applied generally (e.g. to the plain `return item.params?.page || ''`
// fallback below, or expand-content/content-integrity-repair's page
// component). Those other keys are compared verbatim against the ALREADY
// STORED `rec.page` column inside recheckRecommendation's generic re-detect
// match (`recommendationPageKey(...) === rec.page`, below) — normalizing
// their formula would silently stop matching every existing row whose
// stored `page` isn't already in the new normalized form (any trailing
// slash, any `www.`), misreading "still detected" as "resolved" and closing
// it. broken-link-fix/missing-page-create never reach that comparison (this
// function returns earlier, via recheckLink against `params.href` alone),
// so they're the only two safe to normalize without a backfill.
function normalizePageForKey(page) {
  if (!page) return page;
  try {
    const u = new URL(page);
    u.hostname = u.hostname.replace(/^www\./i, '');
    u.hash = '';
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) u.pathname = u.pathname.slice(0, -1);
    return u.toString();
  } catch {
    return page;
  }
}

// The single real page a recommendation is about, or null. A key that is already a plain page URL is that page; a composite key
// (`<page>::<something>`) uses the recommendation's own params.page; keys like `topic::x` or `redirect::x` have no page.
export function realPageOf(rec) {
  const isUrl = (v) => typeof v === 'string' && /^https?:\/\/[^\s:]+(?::\d+)?[^\s]*$/.test(v) && !v.includes('::');
  if (isUrl(rec?.page)) return rec.page;
  return isUrl(rec?.params?.page) ? rec.params.page : null;
}

export function recommendationPageKey(item) {
  if (item.generatorId === 'analytics-install') return `analytics:${item.params?.provider || 'unknown'}`;
  if (item.generatorId === 'expand-content') return `${item.params?.page || ''}::${item.params?.focus || ''}`;
  if (item.generatorId === 'broken-link-fix' || item.generatorId === 'missing-page-create') return `${normalizePageForKey(item.params?.page) || ''}::${item.params?.href || ''}`;
  // redirect-add (agents/gsc-url-audit) carries {from, to} and no `page`: without its own case every dead URL
  // of a site shared the key '' and collapsed into ONE card, so all but one redirect proposal was lost.
  if (item.generatorId === 'redirect-add') return `redirect::${normalizePageForKey(item.params?.from) || item.params?.from || ''}`;
  if (item.generatorId === 'blog-outline') return `topic::${item.params?.topic || ''}`;
  // Same failure mode as blog-outline above: landing-page has no `page`
  // param either (country-intelligence.js calls it with {market}/{city},
  // analyst-seo-mapping.js's keyword-gap routing calls it with {topic}) — a
  // second distinct market/topic would otherwise collapse onto the same
  // page='' key and silently disappear into an unrelated recommendation.
  if (item.generatorId === 'landing-page') {
    return `landing::${item.params?.topic || item.params?.city || item.params?.market || ''}`;
  }
  // Not a real generator — a pseudo type analyst-seo-mapping.js's
  // gapDraftEligibility uses to record a comparison-page opportunity that
  // has no real generator to draft it yet (requiresFutureInfrastructure).
  // Same failure mode as blog-outline/landing-page above if left uncased.
  if (item.generatorId === 'comparison-page') return `comparison::${item.params?.topic || ''}`;
  // Same failure-mode class as the four above: content-integrity-repair
  // takes {page, fixType}, and a page can legitimately have more than one
  // independent defect (visual-quality.js can flag e.g. a malformed-table
  // AND a duplicate-faq on the same page in one run) — without fixType in
  // the key they'd collide onto one recommendation row and one defect would
  // silently disappear into finding_ids. Also fixes a latent version of the
  // same bug for font-consistency.js's font-size-override fixType, which
  // only ever proposed page alone before this.
  //
  // 'table-style-drift'/'typography-drift' (routed from
  // agents/lib/design-consistency.js) sharpen this further: a single page
  // can have SEVERAL independently-drifted sections of the identical
  // fixType — e.g. two different tables, or a heading AND a body both
  // failing typography-drift in different sections — which page::fixType
  // alone would still collapse onto one row. sectionOrder+textRole (present
  // only on these two fixTypes' params; undefined for the other five, so
  // their key is unchanged) is the same per-section discriminator
  // consistency-check.js's own Finding shape already carries.
  if (item.generatorId === 'content-integrity-repair') {
    const { page, fixType, sectionOrder, textRole } = item.params || {};
    return `${page || ''}::${fixType || ''}::${sectionOrder ?? ''}::${textRole ?? ''}`;
  }
  // blog-image (agents/blog-image.js) has no live URL to key on — the
  // detector found this post by its real repo path, which is already
  // unambiguous ground truth, so keying on it directly avoids re-deriving a
  // URL from a title/slug guess that could drift from the real one.
  if (item.generatorId === 'blog-image') return `blog-image::${item.params?.filePath || ''}`;
  // blog-pagination (agents/blog-pagination.js) is about a LISTING, which it names in params.listing (it has no `page`). One card per listing,
  // keyed on the listing URL itself, which is a real page, so a re-check can still fetch it.
  if (item.generatorId === 'blog-pagination') return normalizePageForKey(item.params?.listing) || '';
  if (SITE_LEVEL_GENERATOR_IDS.has(item.generatorId)) return '';
  return item.params?.page || '';
}

// Every generator whose recommendation identity is something OTHER than the
// page alone, and the param that carries that identity.
//
// This is a coverage ledger, not a second implementation — recommendationPageKey
// above remains the one that computes the key. What this adds is the thing
// that function structurally cannot have: a list of which generators have
// been THOUGHT ABOUT. Every entry above was added reactively, after a real
// duplicate-card incident (GA4 colliding with Facebook Pixel on the homepage;
// four distinct broken links showing as one card; a second blog topic
// vanishing into the first one's finding_ids). The pattern in all of them is
// identical: a generator whose params carry more identity than `page` does,
// discovered only once a user reported seeing one card where there were
// several.
//
// The accompanying test asserts every registered generator appears here, so
// adding a generator forces the question "is `page` really this thing's
// identity?" at the time it is written, rather than after someone notices
// cards going missing. A generator whose identity genuinely IS its page (or
// which is site-wide) says so explicitly by being listed as such.
export const DEDUP_IDENTITY = {
  // Keyed on a discriminating param — page alone would collide.
  'analytics-install': 'provider',
  'expand-content': 'focus',
  'broken-link-fix': 'href',
  // One card per dead URL being redirected.
  'redirect-add': 'from',
  // Same identity as broken-link-fix — both are "this one dead href", and a
  // link can flip between the two resolutions as the section around it gains
  // or loses sibling pages, so they must key identically.
  'missing-page-create': 'href',
  'blog-outline': 'topic',
  'landing-page': 'topic|city|market',
  'comparison-page': 'topic',
  'content-integrity-repair': 'fixType|sectionOrder|textRole',
  'blog-image': 'filePath',
  // One card per blog listing, not per page: it has no `page` param.
  'blog-pagination': 'listing',
};

// Generators with no page dimension at all — one row per site, whatever the
// detector's `page` param happened to say this run (see the comment on
// SITE_LEVEL_GENERATOR_IDS).
export const SITE_LEVEL_IDENTITY = SITE_LEVEL_GENERATOR_IDS;

// True when this generator has an explicit, considered dedup identity. The
// test below is the only caller; it exists so the assertion reads as one
// question rather than three set lookups.
export function hasDeclaredDedupIdentity(generatorId, pageKeyedIds) {
  return Object.hasOwn(DEDUP_IDENTITY, generatorId)
    || SITE_LEVEL_IDENTITY.has(generatorId)
    || pageKeyedIds.has(generatorId);
}

// grounded = buildRecommendations()'s { items, lastAnalyzedAt, detectedKeys }
// output. Upserts one recommendations row per (siteId, page, generatorId): a
// new key inserts, an existing open key merges in the new finding/agent.
// Then closes (status = 'superseded') every currently-open row whose key is
// missing from grounded.detectedKeys — the agent that originally flagged it
// re-ran and no longer finds the issue, so it's resolved. detectedKeys is
// built BEFORE buildRecommendations' draftedFindingIds filter specifically
// so a finding with an unshipped draft still counts as "detected" here and
// its recommendation row is never closed out from under a pending draft.
// A blocked recommendation is forced to 'manual' regardless of what
// risk-tiers.js says about its generator.
//
// This used to claim that demoting the tier was *sufficient* to keep blocked
// items out of the unattended chain, so no second filter was needed anywhere.
// That was wrong, and the live table proved it: site 1 accumulated 45 rows
// that were risk_tier='safe' AND blocked. Demotion is only sufficient if this
// function is the last word on risk_tier, and it was not — migration 078's
// re-running backfill overwrote the tier behind it (now guarded, and forbidden
// outright by migration 108's CHECK constraint).
//
// So the invariant is now asserted in four places on purpose, and each one
// should stay: here (the writer), migration 108 (the database), and both
// unattended selectors — auto-remediation.js's eligibility filter and
// listOpenSafeRecommendations. A safety property that only one layer enforces
// is a safety property one bug away from being gone.
//
// Blocker-agnostic on purpose. It started as design-verification only, and now
// also carries "no url_file_map entry for this page" (see
// buildRecommendations). Any future blocker gets the same treatment for free by
// setting item.blockedReason, rather than each one inventing its own way to
// stay out of the autonomous path — which is exactly how one of them would
// eventually forget to.
function blockedRiskTier(blockedReason, generatorId, item, protectedPages = null) {
  return blockedReason || requiresHumanReview(item) || isProtectedChange(item, protectedPages) ? 'manual' : riskTierForGenerator(generatorId);
}

// recommendation-gates.js's evaluate() deliberately never rules on
// broken-link-fix (its own comment: "excluded from every page gate below" —
// computeBrokenLinkFixMerge has its own code-search fallback instead), so
// item.blockedReason is always null for this generator no matter what
// happened at ship time. The ONLY place that ever learns "this citation's
// href can't be located anywhere in the repo" is action-center.js's
// executeRecommendation, via attempt-classification.js's NEEDS_HUMAN verdict
// — a completely different pass that runs hours earlier, after a real ship
// attempt, and calls blockRecommendation() directly on the row.
//
// Every other generator's blockedReason IS the gate system's own live
// re-check, so refreshing it unconditionally on each sync (the comment two
// lines below this function) is correct: a cleared gate must un-block, a
// regressed one must re-block, with no manual step either way. But applying
// that same "the detecting agent is the last word" rule to broken-link-fix
// means the detecting agent (technical-seo.js) has literally no opinion on
// blocking at all — so every nightly re-detection of the still-dead citation
// passed blockedReason: null and silently wiped out that same night's (or
// yesterday's) ship-time block. Confirmed live on site 1: recommendations
// #42 and #5994 both carried a real `needs_human` verdict after a failed
// attempt, then showed up unblocked and "safe" again by the next sync,
// re-shipped, failed identically, and never converged — a permanent
// RETRY/blocked flap instead of a stable blocked card.
//
// Preserving the existing block here (rather than trusting item.blockedReason)
// is scoped to exactly this one generator/condition, not a general "existing
// wins" rule, so every other generator's real un-block/re-block behavior is
// unaffected.
function resolveBlockedReason(existing, item) {
  if (item.generatorId === 'broken-link-fix' && !item.blockedReason) {
    return existing?.blocked_reason ?? null;
  }
  return item.blockedReason ?? null;
}

export async function syncFromGrounded(siteId, grounded) {
  const protectedPages = await getProtectedPageSet(siteId);
  for (const item of grounded.items) {
    if (!item.generatorId) continue; // buildRecommendations already filters these, but stay defensive
    const page = recommendationPageKey(item);
    const existing = await findOpenRecommendation(siteId, page, item.generatorId);
    // A content fix on page N of a paginated list has no file or prose of its own, so nothing can ship it (paginated-pages.js). No NEW one
    // is created. An existing open one is deliberately left exactly as it is: closing or merging it is a decision for a person, and only the
    // listing URL is affected, never a post (a post is /blog/<slug>/, which never matches).
    if (isUnshippablePaginationFix(item.generatorId, page)) continue;
    if (existing) {
      // ALWAYS merge, even when the *finding* itself is unchanged (same
      // deterministic id as yesterday). This used to early-return here on
      // the reasoning that a re-detected finding has nothing new to say —
      // true of the finding, false of its PARAMS. A detecting agent
      // recomputes params fresh every run from live/current state (e.g.
      // trust-compliance.js reads sites.ga4_measurement_id fresh each sync),
      // but analytics-install's finding id
      // (`trust-compliance:${provider}:missing`) never changes while the
      // tracker stays uninstalled — so under the old early return, a
      // recommendation created before an ID was configured in the database
      // NEVER picked up that ID through normal daily sync, only through the
      // failure-triggered recovery cycle in action-center-reconciler.js
      // (bounded, only reached after MAX_FAILED_ATTEMPTS worth of real
      // failures). Confirmed live: recommendation #47/#48 on site 1 carried
      // no trackingId from 2026-08-21 through 15 failed drafts, and only
      // gained one on 2026-09-07 when the recovery path finally forced a
      // refresh — 17 days and 15 wasted attempts a plain sync should have
      // avoided. mergeIntoRecommendation's `params = COALESCE($5, params)`
      // already replaces params wholesale with the fresh value (same
      // semantics expected_impact/confidence use), so calling it
      // unconditionally is exactly "recompute this recommendation's facts
      // from what was just re-detected" — never a data loss, since a
      // detecting agent that found nothing new about params still passes its
      // current, correct params, not a blank.
      const mergedBlockedReason = resolveBlockedReason(existing, item);
      await mergeIntoRecommendation(existing.id, {
        findingId: item.id, agentId: item.source, reason: item.reason,
        params: item.params, priority: item.priority, expectedImpact: item.expectedImpact,
        // Refreshed on every sync, both directions: a template that has since
        // been verified clears the block automatically (back to its real risk
        // tier), and one that regresses re-blocks — no manual unblock step,
        // and no stale "blocked" banner outliving the thing that caused it.
        // (broken-link-fix is the one documented exception — see
        // resolveBlockedReason above.)
        blockedReason: mergedBlockedReason,
        riskTier: blockedRiskTier(mergedBlockedReason, item.generatorId, item, protectedPages),
        // Unconditional, not COALESCE'd, same reasoning as blockedReason/
        // riskTier above: buildRecommendations recomputed this fresh from the
        // site's CURRENT active goals, so a paused/deleted goal must clear a
        // stale alignment on the very next sync, not carry it forever.
        goalId: item.goalId ?? null,
        goalAlignment: item.goalAlignment ?? null,
        // COALESCE'd in the store layer, not overwritten unconditionally —
        // see mergeIntoRecommendation's own comment. item.decisionId is
        // only ever set for a DEFAULT-bucket finding this run's capped
        // decide() batch actually reached (default-bucket-decision.js);
        // null here must mean "no fresh decision this run", not "clear
        // whatever decision was already recorded".
        decisionId: item.decisionId ?? null,
      });
    } else {
      // No existing row yet, so there is nothing ship-time could have
      // blocked — item.blockedReason (the gate system's own verdict, null
      // for broken-link-fix) is the whole story on first insert either way.
      // Claim the page/topic before creating anything (migration 180). Only
      // on the INSERT branch: merging into a row this producer already owns
      // is not new work, and re-claiming every sync would churn the ledger
      // for no benefit.
      //
      // Losing a claim is not an error — it means another of the nine
      // producers is already working this page or topic, which is exactly
      // the duplicate this table exists to prevent, so skipping is the
      // correct outcome. A ledger that is unreachable returns ok, so this
      // can only ever suppress a real duplicate, never real work.
      const claim = await claimForItem(siteId, item, 'daily-roster');
      if (!claim.ok) {
        console.log(`[recommendations] skipping ${item.generatorId} on ${page || '(site)'} — ${claim.reason}, held by ${claim.heldBy?.producer ?? 'another producer'}`);
        continue;
      }
      const insertBlockedReason = item.blockedReason ?? null;
      const riskTier = blockedRiskTier(insertBlockedReason, item.generatorId, item, protectedPages);
      const created = await insertRecommendation(siteId, {
        page, recommendationType: item.generatorId, issue: item.tag, reason: item.reason,
        params: item.params, findingId: item.id, detectingAgent: item.source,
        priority: item.priority, expectedImpact: item.expectedImpact, riskTier,
        blockedReason: insertBlockedReason,
        goalId: item.goalId ?? null,
        goalAlignment: item.goalAlignment ?? null,
        decisionId: item.decisionId ?? null,
      });
      // DECIDE, audit trail only — this does not gate or change anything;
      // the actual decision (page key, risk tier, blockedReason) is already
      // final by the time this runs, computed by the same distributed checks
      // as always (recommendationPageKey, blockedRiskTier/riskTierForGenerator,
      // each detecting agent's own evidence). This just answers "why was this
      // recommendation decided the way it was" after the fact, in one place,
      // without moving or consolidating any of that logic — see this
      // session's note on why the checks stay intentionally duplicated.
      await recordAuditEvent(systemActorReq(siteId), {
        action: 'recommendation.decided',
        targetType: 'recommendation',
        targetId: created?.id != null ? String(created.id) : null,
        tenantSiteId: siteId,
        metadata: {
          generatorId: item.generatorId, page, findingId: item.id, detectingAgent: item.source,
          riskTier, blockedReason: item.blockedReason ?? null, reason: item.reason ?? null,
        },
        success: true,
      }).catch(() => {}); // recordAuditEvent already never throws; belt-and-suspenders against a future change to that contract
    }
  }
  if (grounded.detectedKeys) {
    await closeStaleRecommendations(siteId, grounded.detectedKeys, {
      agentCheckedKeys: grounded.agentCheckedKeys,
      linkCrawlCheckedKeys: grounded.linkCrawlCheckedKeys,
      batchRotatedAgentIds: grounded.batchRotatedAgentIds,
      degradedAgentIds: grounded.degradedAgentIds,
      // This pass only ever re-detects findings from Node's own grounded
      // agent roster — a row sourced entirely from analyst-insights,
      // analyst-keyword-gaps, or growth-opportunities (none of which run as
      // part of buildRecommendations) must never be closed here on the
      // strength of THIS roster's silence about it. See closeStaleRecommendations'
      // own comment for the incident this fixed.
      authoritativeAgentIds: new Set(RECOMMENDATION_AGENT_IDS),
    });
  }
  // Direct evidence, not absence-of-evidence: unlike closeStaleRecommendations
  // above (which infers "fixed" from a page's continued silence, gated on
  // rotation batching so silence isn't mistaken for resolution),
  // droppedRecommendations are pages buildRecommendations actually looked at
  // THIS run and proved unfixable. Marked immediately rather than left to a
  // rotation sweep that would never re-select a page that no longer exists.
  if (grounded.droppedRecommendations?.length) {
    await markRecommendationsUnfixable(siteId, grounded.droppedRecommendations);
  }
}

async function moveToPageContent(siteId, gates, rec) {
  const params = rec.params || {};
  const gate = await gates.evaluate('expand-content', params).catch(() => null);
  if (!gate || gate.drop) return false; // no page content route either: the row stays as it is, visible
  const page = recommendationPageKey({ generatorId: 'expand-content', params });
  if (!(await findOpenRecommendation(siteId, page, 'expand-content'))) {
    await insertRecommendation(siteId, {
      page, recommendationType: 'expand-content', issue: rec.issue, reason: rec.reason, params,
      findingId: rec.finding_ids?.[0] ?? null, detectingAgent: rec.detecting_agents?.[0] ?? 'analyst-fusion', priority: rec.priority, expectedImpact: rec.expected_impact,
      riskTier: gate.blockedReason ? 'manual' : riskTierForGenerator('expand-content'), blockedReason: gate.blockedReason, confidence: rec.confidence,
    });
  }
  await closeRecommendation(rec.id);
  return true;
}

// Re-validates every open, currently-BLOCKED recommendation against live
// gate state — the same checks recommendation-gates.js runs when a finding
// is first detected — and writes back whatever changed. This is the periodic
// counterpart to syncFromGrounded's own inline refresh (lines above): that
// one only re-syncs a row's block state when its detecting agent re-emits
// the same finding on today's run, which most recommendation types do every
// day but content-gap-derived ones (blog-outline, landing-page,
// comparison-page, gap-based faq — anything created by
// createActionCenterRecommendationForGap in analyst-seo-mapping.js) never
// do: that agent isn't part of the daily grounded detection pass at all, so
// nothing ever revisited their block state after creation, even after the
// underlying config (a url_file_map entry, a verified template) got fixed.
//
// Read-modify-write on rows that already exist. Two gate answers end a row instead: page-moved closes it, page-already-shows-faq moves it to page content. It
// never touches anything with status != 'open' (excluded by
// listOpenBlockedRecommendations at the query level). A row this pass
// couldn't verify this run (a transient API error — gates.evaluate throws,
// caught below) is left exactly as it was rather than guessed at; it gets
// another chance on the next run.
//
// `onlyDetectingAgent`/`excludeDetectingAgent` split this into the two
// callers job.js wires up: the daily pass excludes 'analyst-keyword-gaps'
// rows (content gaps get their own slower weekly cadence — see
// refreshContentGapRecommendationsForAllSites), the weekly pass includes only
// them.
export async function refreshBlockedRecommendations(siteId, { onlyDetectingAgent, excludeDetectingAgent } = {}) {
  const site = await getSiteById(siteId);
  if (!site?.repo_owner || !site?.repo_name) return { checked: 0, updated: 0 };

  const rows = await listOpenBlockedRecommendations(siteId, { onlyDetectingAgent, excludeDetectingAgent });
  if (!rows.length) return { checked: 0, updated: 0 };

  // One gates instance for the whole pass — same reasoning as
  // syncAnalystInsightsToActionCenter's own comment: one repo-tree read and
  // one soft-404 fingerprint for every row checked, not one per row.
  const gates = createRecommendationGates(siteId, site);
  let updated = 0;
  for (const rec of rows) {
    // A reportOnly-kind row (REPORT_ONLY_KINDS above) has no real generator
    // behind it — recommendations.js deliberately skips gates.evaluate for
    // these at detection time, with the exact same reasoning: "every gate
    // answers 'can we safely DRAFT this?', and the row exists precisely
    // because nothing will be drafted. Running them would mean asking a
    // url_file_map/design question about a fix that does not exist." This
    // refresh pass was the one place that reasoning wasn't applied — it
    // re-evaluates every open BLOCKED row through the generic gates
    // regardless of type, and for an unregistered generatorId every gate
    // case falls through to "not blocked", silently wiping the deliberate,
    // permanent blocked_reason back to null on the very next daily pass
    // (confirmed live: a query-cannibalization row's blocked_reason went
    // from its real text to null within the same run that inserted it,
    // exposing a dead "Generate Solution Draft" button that 404s with
    // `Unknown generator "query-cannibalization"` on click). Skipping here,
    // before gates ever sees it, is the fix — leaving the row exactly as
    // syncFromGrounded's own inline refresh already set it.
    if (REPORT_ONLY_KINDS.has(rec.recommendation_type)) continue;
    // Same shape of bug as the query-cannibalization one above, on a second
    // generator: recommendation-gates.js's evaluate() explicitly excludes
    // broken-link-fix from every page gate it runs (its own comment —
    // computeBrokenLinkFixMerge has its own code-search fallback instead),
    // so gate.blockedReason is unconditionally null for it. This pass would
    // read that as "verified clear" and wipe out a real needs_human block
    // action-center.js set after an actual failed ship attempt — confirmed
    // live: recommendations #42 and #5994 on site 1 both flapped
    // blocked -> unblocked -> retried -> failed identically -> blocked again,
    // forever, because this refresh (and syncFromGrounded's own inline one —
    // see resolveBlockedReason) kept re-clearing a block gates.evaluate has
    // no way to earn or confirm for this generator. Skipped here for the
    // same reason REPORT_ONLY_KINDS is: nothing about the row changes
    // because a pass with no real opinion asked it to.
    if (rec.recommendation_type === 'broken-link-fix') continue;
    // Same shape of bug as the two above, on a third source: a capability-gap
    // block (action-center-reconciler.js's surfaceCapabilityGaps) is a
    // diagnosis about the GENERATOR, not a condition gates.evaluate() checks
    // — running the generic page/file gate against it always comes back
    // "clean" (there was never anything wrong with THIS page), silently
    // clearing the block with no actual repair having happened, then the row
    // retries, fails identically against the same undiagnosed generator
    // defect, and re-clusters into a fresh capability gap next reconcile pass
    // (2026-09 lifecycle-gap audit finding #1). Skipped here for the same
    // reason as the other two: nothing about the row changes because this
    // pass has no real opinion on a generator-level defect.
    if (rec.blocked_reason?.startsWith(CAPABILITY_GAP_BLOCK_PREFIX)) continue;
    const gate = await gates.evaluate(rec.recommendation_type, rec.params || {}).catch(() => null);
    if (!gate) continue; // could not verify this run — leave the row untouched
    // The page now redirects elsewhere: a fix here could never be seen, and the new address gets its own findings. Left open it stayed blocked for ever.
    if (['page-moved', 'app-screen', 'category-list-qa'].includes(gate.drop)) { await closeRecommendation(rec.id); updated++; continue; }
    // The page already shows an FAQ, so a second one is never written. The need is real (the page is slipping), so it is done as new page content instead.
    if (gate.drop === 'page-already-shows-faq' || gate.drop === 'qa-is-page-content') { if (await moveToPageContent(siteId, gates, rec)) updated++; continue; }
    // Any other gate.drop (page proven gone) is deliberately not acted on here: closing
    // a recommendation is a lifecycle decision this refresh isn't scoped to
    // make — markRecommendationsUnfixable/closeStaleRecommendations already
    // own that for the recommendation types capable of producing a drop.
    const result = await refreshRecommendationBlockState(rec.id, {
      blockedReason: gate.blockedReason,
      riskTier: gate.blockedReason ? 'manual' : riskTierForGenerator(rec.recommendation_type),
    });
    if (result) updated++;
  }
  return { checked: rows.length, updated };
}

// Manual "re-check now" action on a single open recommendation — the
// instant counterpart to closeStaleRecommendations' bulk, rotation-gated
// sweep above. A user who just fixed something on their site shouldn't have
// to wait for that page's turn in a batch-rotated agent's rotation; this
// re-examines exactly the one page/link right away and closes the
// recommendation immediately if it's genuinely clean now.
//
// broken-link-fix gets its own path (recheckLink checks one href directly,
// cheaper and more precise than re-running the whole page's link crawl).
// Every other page-scoped recommendation type re-runs its detecting agent
// via the same params.pages single-page bypass selectCandidatePages-based
// agents already support for exactly this purpose (see e.g. ai-visibility.js
// facts.checkedPages) — persist:false so this on-demand check never
// overwrites the agent's real latest scheduled run. Site-level
// recommendations (page === '') aren't re-checked here — they cover many
// pages worth of evidence collapsed into one row, so they close naturally on
// the next full sync instead.
//
// `refreshEvidence` (default false, preserving the manual "Re-check now"
// button's exact original behavior for every existing caller): when true and
// the finding is STILL detected — not resolved, so there's a real fix left to
// generate — this also merges the fresh finding's params onto the
// recommendation via mergeIntoRecommendation, the same store function
// syncFromGrounded uses, so this stays the coordinator's own write path
// rather than a second one. This is what lib/action-center-reconciler.js's
// autonomous-recovery pass (2026-09-06) uses: an ITEM_DEFECT failure (a
// stale anchor, a moved target) means the draft that failed was built from
// PARAMS captured at original detection time — shipRecommendation always
// calls generateDraft with `params: rec.params` (routes/action-center.js) —
// and those never update on their own between here and there. Re-detecting
// and refreshing them is what makes the NEXT generated draft target reality
// instead of reproducing the identical stale anchor forever.
export async function recheckRecommendation(siteId, recommendationId, { refreshEvidence = false } = {}) {
  const rec = await getRecommendationById(siteId, recommendationId);
  if (!rec) { const err = new Error('Recommendation not found'); err.status = 404; throw err; }
  if (rec.status !== 'open') return { status: rec.status, changed: false };

  if (rec.recommendation_type === 'broken-link-fix') {
    const href = rec.params?.href;
    if (!href) return { status: 'open', changed: false, reason: 'no link on record to re-check' };
    const result = await recheckLink(href);
    if (!result.broken) {
      await closeRecommendation(rec.id);
      return { status: 'superseded', changed: true, detail: result };
    }
    // broken-link-fix has no separate "fresh params" to pull beyond the href
    // itself, which recheckLink just confirmed is still broken — nothing to
    // refresh, the existing params are already accurate. `recheckedLive: true`
    // still records that a genuine live re-check happened (as opposed to a
    // no-op) — driveAutonomousRecovery (action-center-reconciler.js) needs
    // that signal to ever count a recovery cycle for this recommendation
    // type. Without it, a permanently-dead external citation/link (DNS
    // failure, expired cert) can never accumulate the recovery cycles that
    // lead to blockRecommendation, and loops through "still open, nothing to
    // refresh" forever instead of ever escalating to a human.
    return { status: 'open', changed: false, recheckedLive: true, detail: result };
  }

  if (!rec.page) return { status: 'open', changed: false, reason: 'site-level recommendation — re-checked automatically on the next full sync' };

  // `rec.page` is the recommendation's KEY, not always a URL: recommendationPageKey stores `<page>::<link>` for missing-page-create,
  // `<page>::<focus>` for expand-content, `topic::<topic>` for a blog outline, and so on. Handing that key to the page checker made
  // technical SEO inspect (and record in technical_seo_checks) pages that do not exist, like `/blog/x/::https://clutch.co/...`: 45 of
  // them across zunkireelabs, admizz and chayce, each spending Google URL-inspection quota and counted as "unknown to Google".
  // Only a real page URL is re-checked, taken from the recommendation's own `params.page` when the key is composite.
  const checkPage = realPageOf(rec);
  if (!checkPage) return { status: 'open', changed: false, reason: 'not tied to a single page — re-evaluated by the next full run' };

  const agentId = rec.detecting_agents?.[0];
  if (!agentId) return { status: 'open', changed: false, reason: 'no detecting agent on record' };

  const site = await getSiteById(siteId);
  const end = daysAgoInTz(site?.timezone || 'UTC', 0);
  const start = daysAgoInTz(site?.timezone || 'UTC', 28);

  let output;
  try {
    output = await runAgent(agentId, { siteId, start, end, params: { pages: [checkPage] } }, { persist: false });
  } catch (err) {
    // `detecting_agents[0]` is a LABEL for who raised the finding, not always a
    // registered, runnable agent: 'design-consistency' is the weekly whole-site
    // scan (agents/lib/design-consistency.js, run from cron.js/job.js), which has
    // no per-page agent to re-run. runAgent rejects an unregistered id with a 404
    // "Unknown agent" before doing any work. That is an expected "can't re-check
    // this one", not a failure — treating it as one logged an internal error on
    // every reconciler pass (77 rows in three days, 2026-09-28..30) and told the
    // user "could not be re-checked right now" about something that can never be
    // re-checked this way. The scan re-evaluates it on its own next run.
    if (err?.status === 404 && /^Unknown agent /.test(err.message || '')) {
      return { status: 'open', changed: false, reason: 'Raised by a whole-site scan rather than a per-page check — it is re-evaluated by that scan\'s next run.' };
    }
    const { message } = safeMessage('recommendation-coordinator.recheckRecommendation', err, 'This recommendation could not be re-checked right now — it stays open until the next run.');
    return { status: 'open', changed: false, reason: message };
  }
  // A report-only finding (REPORT_ONLY_KINDS) has no recommendedAction, only reportOnly.kind and .page, and is keyed exactly as
  // buildRecommendations keys it. Without this branch it never matched, so "Re-check now" closed EVERY report-only row as "no
  // longer detected" even while the problem was still there, and it only came back with the next nightly run.
  const match = (output.facts?.findings || []).find((f) => (
    (f.recommendedAction?.generatorId === rec.recommendation_type
      && recommendationPageKey({ generatorId: f.recommendedAction.generatorId, params: f.recommendedAction.params }) === rec.page)
    || (!f.recommendedAction?.generatorId && f.reportOnly?.kind === rec.recommendation_type
      && recommendationPageKey({ generatorId: f.reportOnly.kind, params: { page: f.reportOnly.page || '' } }) === rec.page)
  ));
  if (!match) {
    // Same rule as the nightly re-check: an agent that did not complete, or did not read this page, proves nothing.
    if (decideRecheck({ ...rec, page: checkPage }, output, () => null) === 'unverified') {
      return { status: 'open', changed: false, reason: 'This page could not be checked right now — it stays open until the next run.' };
    }
    await closeRecommendation(rec.id);
    return { status: 'superseded', changed: true };
  }
  if (refreshEvidence && rec.finding_ids?.length) {
    const freshParams = match.recommendedAction?.params;
    if (freshParams) {
      await mergeIntoRecommendation(rec.id, {
        // The SAME finding_id already on the row — a union with itself, not
        // a new one, so this can never grow finding_ids or duplicate
        // anything. Identity is preserved; only params move.
        findingId: rec.finding_ids[0],
        agentId,
        params: freshParams,
        blockedReason: null,
        riskTier: riskTierForGenerator(rec.recommendation_type),
      });
      return { status: 'open', changed: true, refreshed: true, freshParams };
    }
  }
  return { status: 'open', changed: false };
}

// Drop-in replacement for buildRecommendations() at the two call sites that
// render the Action Center's actual recommendation list (see
// routes/action-center.js) — same { items, lastAnalyzedAt } shape, sourced
// from the persisted, deduplicated table instead of a live recompute.
// Draft states that mean the work is FINISHED. A recommendation whose draft
// reached one of these is resolved, and drops off the active board — the
// "Fixed / already applied" end of the lifecycle. Verification
// (store/fix-verifications.js) is what re-opens it if the fix didn't hold.
const RESOLVED_DRAFT_STATUSES = new Set(['implemented', 'merged_to_stage']);

// Draft states that are waiting on a PERSON, not on the system. These stay
// visible as 'blocked' rather than reading as in-flight progress that will
// complete on its own — the distinction lib/draft-ship-state.js draws as
// HUMAN_OWNED, surfaced to the user instead of only to the shipping loop.
const HUMAN_OWNED_DRAFT_STATUSES = new Set(['submitted_for_approval', 'revision_requested']);

// One recommendation, one identity, for its whole life.
//
// Derived on read rather than stored in a column, on purpose. The truth about
// where a recommendation stands lives in three places that each already have
// an owner — the row's own status/blocked_reason, its draft's status and PR
// state, and its attempt history — and a stored lifecycle column would be a
// fourth copy that has to be written correctly by every one of those owners
// or go quietly stale. The bug this whole change exists to fix was caused by
// exactly that kind of drift: a draft that stopped moving while the thing
// deciding what the user sees never heard about it.
export function deriveLifecycle(rec, draft, attempts) {
  if (draft && RESOLVED_DRAFT_STATUSES.has(draft.status)) return 'fixed';
  if (draft && HUMAN_OWNED_DRAFT_STATUSES.has(draft.status)) return 'blocked';
  // A draft carrying an apply_error or a rollback is not in flight — it is a
  // failed attempt that hasn't been reclaimed yet (the reconciler will
  // abandon it on its next pass). Reporting it as 'in progress' is the
  // specific lie that made stalled work look healthy, so it reads as a
  // retry now and the card stays actionable in the meantime.
  if (draft && !draft.apply_error && !draft.rolled_back_at) return 'in_progress';
  if (rec.blocked_reason) return 'blocked';
  if (attempts?.attempts > 0) return 'retry';
  return 'new';
}

export async function getRecommendations(siteId) {
  const [rows, liveDrafts, attemptsByFinding, catByAgent] = await Promise.all([
    listOpenRecommendations(siteId),
    getLiveDraftsByFindingId(siteId),
    attemptSummaryByFinding(siteId),
    categoryByAgentId(),
  ]);
  // A single draft's generator params already cover the whole merged
  // recommendation (mergeIntoRecommendation refreshes `params` to the
  // latest evidence across all finding_ids), so ANY finding_id's draft
  // speaks for the whole recommendation — shipRecommendation only ever
  // drafts finding_ids[0] (routes/action-center.js), so keying off all of
  // them would miss a recommendation merged from multiple findings.
  const draftFor = (r) => {
    for (const fid of r.finding_ids) {
      const d = liveDrafts.get(fid);
      if (d) return d;
    }
    return null;
  };
  const attemptsFor = (r) => {
    // Attempt history is additive across every finding merged into this
    // recommendation: they are the same underlying issue by definition, and
    // resetting the count when a second detector merges in would hand the
    // item a fresh set of retries it hasn't earned.
    let merged = null;
    for (const fid of r.finding_ids) {
      const a = attemptsByFinding.get(fid);
      if (!a) continue;
      if (!merged) { merged = { ...a }; continue; }
      merged.attempts += a.attempts;
      merged.itemDefectAttempts += a.itemDefectAttempts;
      if (a.lastAt > merged.lastAt) {
        merged.lastAt = a.lastAt; merged.lastOutcome = a.lastOutcome;
        merged.lastPolicy = a.lastPolicy; merged.lastReason = a.lastReason;
      }
    }
    return merged;
  };
  const items = rows
    .map((r) => ({ r, draft: draftFor(r), attempts: attemptsFor(r) }))
    .map((ctx) => ({ ...ctx, lifecycle: deriveLifecycle(ctx.r, ctx.draft, ctx.attempts) }))
    // Only a FINISHED recommendation leaves the board. Everything else stays
    // on it — including work in flight, which used to disappear the instant a
    // draft existed and reappear later as a brand-new card with no history.
    // That disappearance is what let 48 recommendations sit invisible behind
    // stalled drafts on site 1, and what made the same issue look new every
    // time it came back. See lib/action-center-reconciler.js.
    .filter((ctx) => ctx.lifecycle !== 'fixed')
    .map(({ r, draft, attempts, lifecycle }) => {
      const { bucket, category } = classify({ source: r.detecting_agents[0], generatorId: r.recommendation_type });
      return {
        id: String(r.id), findingIds: r.finding_ids,
        lastSeenAt: r.last_seen_at, // when a detector last re-found it; the card shows the age so a stale item reads as stale
        source: r.detecting_agents[0], agentName: catByAgent.get(r.detecting_agents[0])?.name || r.detecting_agents[0],
        detectingAgents: r.detecting_agents, supportingAgents: r.supporting_agents,
        tag: r.issue, generatorId: r.recommendation_type, bucket, category,
        // A leftover content fix on page N of a list stays on the board (syncFromGrounded leaves closing it to a person) but nothing can
        // ever ship it, so it must not count toward "N critical issues need attention" (2026-11-23: two /blog/articles/page/10/ cards did).
        reason: r.reason, params: r.params,
        priority: isUnshippablePaginationFix(r.recommendation_type, r.page) ? 'low' : r.priority,
        expectedImpact: r.expected_impact,
        riskTier: r.risk_tier,
        // Only forecast_risk-driven recommendations carry a real value here
        // (see analyst-seo-mapping.js's seoDraftEligibility) — everything
        // else is null, not a fabricated number.
        confidence: r.confidence != null ? Number(r.confidence) : null,
        // Non-null means Action Center should show this as "blocked pending
        // design verification" with this exact reason, and must not offer a
        // Generate Draft affordance — generateDraft would 422 anyway (that's
        // the real gate), but a button that always fails is worse than no
        // button. See engineering lesson button-state-visibility: state the
        // reason inline rather than only on hover.
        blockedReason: r.blocked_reason || null,
        // WHY it's blocked, for the UI to pick different copy/tone by —
        // 'our-config' (actionable: give the exact command), 'awaiting-
        // derivation' (nothing to do, will clear on its own), 'site-fact' (a
        // real architectural constraint, e.g. a shared programmatic
        // template). See store/recommendations.js's classifyBlockedKind.
        blockedKind: r.blocked_kind || null,
        // ---- Lifecycle: one identity, whole life -----------------------
        // 'new' | 'in_progress' | 'retry' | 'blocked'. ('fixed' is derived
        // too, but never reaches here — a fixed recommendation is filtered
        // off the active board above.)
        lifecycle,
        // Where the in-flight work actually is, so "in progress" is a
        // statement the user can check rather than one they have to trust.
        draft: draft
          ? {
            id: draft.id,
            status: draft.status,
            prNumber: draft.pr_number || null,
            prUrl: draft.pr_url || null,
            prState: draft.pr_state || null,
            // A draft waiting on a person needs to say so on the card. The
            // reviewer is the only one who can move it, and until now the
            // card wasn't visible at all for them to find.
            awaitingReview: HUMAN_OWNED_DRAFT_STATUSES.has(draft.status),
          }
          : null,
        // ---- Attempt history -------------------------------------------
        // Why this card is back, in the user's terms. attemptCount is every
        // attempt; itemDefectAttempts is the subset that says something is
        // wrong with the item itself, which is the number the convergence
        // cap acts on (agents/lib/ship-pacing.js).
        attemptCount: attempts?.attempts || 0,
        itemDefectAttempts: attempts?.itemDefectAttempts || 0,
        lastAttemptAt: attempts?.lastAt || null,
        lastFailureReason: attempts?.lastReason || null,
        // 'retry' | 'needs_human' | 'already_resolved' | 'item_defect' |
        // 'never' — see lib/attempt-classification.js. The UI branches on
        // this to tell "we'll try again" apart from "this needs you".
        lastFailurePolicy: attempts?.lastPolicy || null,
        // { level: 'strong'|'partial'|'weak'|'none'|'insufficient_evidence',
        // rationale } from goal-alignment.js at sync time, or null if the
        // site has no active goals. See ActionCenter.jsx's "why this matters
        // to your goal" card.
        goalAlignment: r.goal_alignment || null,
      };
    });
  const lastAnalyzedAt = {};
  for (const r of rows) lastAnalyzedAt[r.detecting_agents[0]] = r.last_seen_at;
  return { items, lastAnalyzedAt };
}
