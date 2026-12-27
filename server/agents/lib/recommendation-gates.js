import { sharedTemplateTargetBlock, realRouteFor, liveDataPageReason, templateDrivenBodyBlock, templateEmitsSchemaBlock, faqSchemaOnlyBlock } from '../../implementers/lib/action-scope.js';
import { ensureMeasurementId, needsInputMessage, isMeasurementId } from '../../lib/ga4-measurement-id.js';
import { generatedPageBlockReason, classifyPageType } from './page-type.js';
import { listAreas, siteForUrl, siteForActionType, areaNameOf } from '../../implementers/lib/site-areas.js';
import { resolveLineKeys } from '../../implementers/lib/url-file-map.js';
import { planMarkdownTitleField, loadSiblingMarkdown, isMarkdownFile, hasFrontMatter } from '../../implementers/lib/markdown-native.js';
import { layoutTitleKeysFor } from '../../implementers/lib/layout-slot.js';
import { isPageMapped, resolveAdapter, resolveFile, resolveNewContentTarget, resolveNewContentTargetConfig, resolveTranslationTarget, resolveNotApplicable, resolveNewContentNotApplicable } from '../../implementers/lib/url-file-map.js';
import { hasExistingFaqSchema, INSPECTABLE_ACTION_TYPES } from '../../implementers/lib/render-inspector.js';
import { templateRendersItemsField } from '../../implementers/lib/faq-render-mode.js';
import { componentTemplateVerification, componentTemplateActionTypeFor, getDesignProfile } from '../../implementers/lib/design-drift.js';
import { projectComponentTemplate } from '../../design-agent/lib/design-profile.js';
import { getDesignAgentStatus } from '../../implementers/lib/design-agent-status.js';
import { isDataReady } from '../../implementers/adapters/data-array-content.js';
import { isDataReady as isTsNamedExportReady } from '../../implementers/adapters/ts-named-export-content.js';
import { isDataReady as isTsKeyedRecordReady } from '../../implementers/adapters/ts-keyed-record-fields.js';
import { fetchSoftNotFoundFingerprint, isSoftNotFound } from './technical-seo-analysis.js';
import { FRONTEND_ACTION_TYPES } from '../../implementers/frontend.js';
import { getFileContent, getRepoTree } from '../../github/client.js';
import { baseBranch } from '../../implementers/lib/github-ops.js';
import { autoHealFileMapping, buildPermalinkIndex } from '../../implementers/lib/discover-file-mapping.js';
import { repairStaleFileMapping, staleMappingBlockedReason, mapStaticRoute } from '../../implementers/lib/stale-mapping-repair.js';
import { resolveCapability } from '../../implementers/lib/rendering-gate.js';
import { autoHealNewContentTarget } from '../../implementers/lib/discover-content-target.js';
import { autoHealTemplateDataStore } from '../../implementers/lib/discover-template-store.js';
import { identifyTarget as identifyPostBodyTarget } from '../../implementers/adapters/portable-text-post-body.js';
import { discoverPaginationRoutes, matchPaginationRoute, paginationBlockedReason, paginationHeadTagAutoHandled } from '../../implementers/lib/pagination-routes.js';
import { healPaginationAdapter } from '../../implementers/lib/pagination-adapter-discovery.js';
import { isUnshippablePaginationFix, PAGINATED_BLOCKED_REASON } from './paginated-pages.js';
import { nestedIdsFromPageUrl } from '../../implementers/adapters/data-array-content.js';
import { identifyTarget as identifyJsonPostTarget } from '../../implementers/adapters/json-post-edit.js';
import { dataObjectLinksVerdict, hasManagedLinksSection, canHandleExpandContent, dataObjectFaqCount } from '../../implementers/adapters/page-data-object.js';
import { evaluateLocationServiceGap, GAP_CLASS } from './location-service-gap.js';
import { getCachedGapEvaluation, saveGapEvaluation } from '../../store/location-service-gaps.js';
import { findOpenRecommendation, insertRecommendation } from '../../store/recommendations.js';
import { hasExistingFaqStructure } from '../../lib/existing-faq.js';
import { topicsAsLandingFor } from './client-topics.js';
import { stripManagedMarkers } from '../../lib/managed-markers.js';

// The gates that decide whether a candidate recommendation is real, and
// whether it may enter the unattended chain.
//
// This lived inline inside buildRecommendations, which made it the gate for
// exactly one of the three writers to the recommendations table. The other
// two — createActionCenterRecommendationForGap and
// syncAnalystInsightsToActionCenter (analyst-seo-mapping.js) — inserted rows
// with `riskTier: riskTierForGenerator(...)` and no blockedReason at all, so
// the nightly analyst pipeline could mint a 'safe', unblocked recommendation
// for a page with no file mapping, an unverified component template, or no
// page at all. Those rows then went straight into the shipping loop to fail.
//
// Extracted here so every writer asks the same question. New writers should
// call this rather than inventing a fourth answer.
//
// Two kinds of outcome, and the difference matters:
//
//   drop         — the finding is not real, or cannot ever be acted on: the
//                  page is a soft-404, its mapped file no longer exists, its
//                  adapter has no data for it. The caller should discard it
//                  entirely and leave it out of detectedKeys, so any already
//                  open row closes on the next sync.
//
//   blockedReason — the finding IS real and the page IS real; we just are
//                  not configured to fix it automatically yet. The caller
//                  should keep it visible, carry the reason, and let
//                  blockedRiskTier demote it to the 'manual' tier. Dropping
//                  these would report a tenant's site as healthy when the
//                  truth is that we never finished configuring their repo.
//
// The caches are per-instance and deliberately so: one repo tree read, one
// read per unique file, and one soft-404 fingerprint per pass, no matter how
// many findings share them.

// Can this generator render in THIS site's own design language right now?
//
// Asks the question the apply path actually answers, rather than the stricter
// "is a template stored and stamped" one. Two ways to say yes, matching
// marker-merge.js's real precedence (configured -> projected -> DEFAULT_*):
//
//   1. a verified stored component template exists, or
//   2. the site's design profile can project one for this action type — the
//      projection IS the site's own typography/spacing/components, so a fix
//      built on it is design-consistent even though nothing was stored.
//
// projectComponentTemplate is a pure function that already returns null for
// an unusable profile or a non-projectable action type, so calling it is both
// the check and the proof — no separate isProfileUsable/isProjectable pair to
// drift out of step with it. Only when neither holds does the render path
// reach the generic DEFAULT_* markup, and only then is this genuinely blocked.
export function designContextAvailability(site, generatorId) {
  const actionType = componentTemplateActionTypeFor(generatorId);
  const verdict = componentTemplateVerification(site, actionType);
  if (verdict.ok) return verdict;

  if (projectComponentTemplate(getDesignProfile(site), actionType)) {
    return { ...verdict, ok: true, reason: 'projectable-from-profile' };
  }
  return verdict;
}

function createGatesForSite(siteId, initialSite, deps = {}) {
  const {
    fetchTree = getRepoTree,
    fetchFile = getFileContent,
    healFn = autoHealFileMapping,
    healContentTargetFn = autoHealNewContentTarget,
    healTemplateStoreFn = autoHealTemplateDataStore,
    healAdapterFn = healPaginationAdapter,
    discoverRoutes = discoverPaginationRoutes,
    fetchFingerprint = fetchSoftNotFoundFingerprint,
    checkSoftNotFound = isSoftNotFound,
    // Does the live page itself still answer (2xx after redirects, through the free audit's guarded fetcher)? Used only to tell a
    // STALE MAPPING (file gone, page live) apart from a page that is really gone.
    checkPageLive = pageAnswersLive,
    // Does the page answer at a DIFFERENT address (a permanent move)? Its findings then belong to the new URL: dropped, never "stale" or "unmapped".
    checkPageMoved = pageMovedElsewhere,
    // Finds the file that now serves a live page whose mapped file was deleted (permalink evidence only; never guesses).
    repairStaleMapping = repairStaleFileMapping,
    mapStaticRouteFn = mapStaticRoute,
    designAgentStatus = getDesignAgentStatus,
    log = console,
    // Injectable purely for tests — real defaults exercise the actual
    // evidence check (DataForSEO + repo content) and the actual
    // recommendations store.
    resolveGap = evaluateLocationServiceGap,
    getCachedGap = getCachedGapEvaluation,
    saveGap = saveGapEvaluation,
    findOpenRec = findOpenRecommendation,
    insertRec = insertRecommendation,
    // GA4 measurement-ID discovery (lib/ga4-measurement-id.js). Injectable for tests.
    ensureGa4Id = ensureMeasurementId,
  } = deps;

  // Reassignable: healing persists newly-discovered url_file_map entries and
  // returns the updated row, and later findings in the same pass must see
  // them — otherwise two findings on one page would each try to heal it, and
  // the second would still read the stale map.
  let site = initialSite;

  // One real read per unique data file for this whole pass, no matter how
  // many candidate pages share it (e.g. every /locations/:city/ page routes
  // through the same locations.js).
  const dataFileCache = new Map(); // `${path}@${ref}` -> file | null
  // "We could not check" is NOT the same as "it is not there", and conflating
  // them is how a revoked token or a rate limit silently empties a tenant's
  // Action Center. getFileContent already draws the line correctly — it
  // returns null only for a real 404 and throws on anything else — but a
  // `.catch(() => null)` here would throw that distinction away, so a 401
  // would read as evidence that a live page was a soft-404. Tracked
  // separately so cachedFetchFile keeps its file|null contract for
  // isDataReady, which genuinely does want "no data" for both cases.
  const unverifiableFiles = new Set(); // `${path}@${ref}`
  const cachedFetchFile = async (s, path, ref) => {
    const key = `${path}@${ref}`;
    if (dataFileCache.has(key)) return dataFileCache.get(key);
    let file = null;
    try {
      file = await fetchFile(s, path, ref);
    } catch (err) {
      unverifiableFiles.add(key);
      log.warn(`[recommendation-gates] site ${siteId}: could not verify ${path} exists (${err.message}) — not treating that as absent.`);
    }
    dataFileCache.set(key, file);
    return file;
  };

  // One design-agent-status query for this WHOLE pass, no matter how many
  // recommendations are blocked on it, and no matter which generator each
  // one is (every action type's own template is ultimately projected from
  // the SAME site-wide design-profile job — see design-drift.js's
  // persistDesignProfile — so there is exactly one real job history to ask
  // about per site, not one per actionType). Built lazily: a pass whose
  // every design check already passes never queries execution_jobs at all.
  let designAgentStatusPromise = null;
  const cachedDesignAgentStatus = (succeeded) => {
    if (!designAgentStatusPromise) designAgentStatusPromise = designAgentStatus(site, { succeeded });
    return designAgentStatusPromise;
  };

  // One repo-tree read for this whole pass no matter how many unmapped pages
  // need discovering — the tree is identical for every page on the same
  // branch, and getRepoTree costs two API calls each time.
  const treeCache = new Map(); // `${siteId}@${branch}` -> { files, truncated }
  const cachedFetchTree = async (s, branch) => {
    const key = `${s.id}@${branch}`;
    if (!treeCache.has(key)) treeCache.set(key, await fetchTree(s, branch));
    return treeCache.get(key);
  };

  // Built at most once per pass, no matter how many unmapped pages need
  // discovering — buildPermalinkIndex reads every template file's real
  // content, so without this a page after the first would pay for the same
  // repo-wide scan again. Lazy (only built the first time a page actually
  // needs it): a site whose pages all resolve some other way never pays this
  // cost at all. Reuses cachedFetchFile so a file read here and later
  // re-read by sharedTargetVeto (if it becomes the resolved candidate) is
  // fetched from GitHub only once either way.
  let permalinkIndexPromise = null;
  const cachedPermalinkIndex = async () => {
    if (!permalinkIndexPromise) {
      const branch = baseBranch(site);
      permalinkIndexPromise = cachedFetchTree(site, branch)
        .then((tree) => buildPermalinkIndex(site, tree, { fetchFile: cachedFetchFile, branch }));
    }
    return permalinkIndexPromise;
  };

  // Attempts are deduped per (page, actionType) rather than per page: whether
  // a page needs file-mapping healing at all depends on the action type,
  // because an adapter configured for one type and not another makes
  // autoHealFileMapping bail early for the former only. Keyed on page alone, a
  // page whose faq route is adapter-handled would suppress the genuine attempt
  // for its schema route.
  const healAttempted = new Set();
  const healUnmappedPage = async (pageUrl, actionType) => {
    if (!site?.repo_owner || !site?.repo_name) return;
    const key = `${pageUrl}::${actionType}`;
    if (healAttempted.has(key)) return;
    healAttempted.add(key);
    // Never fatal: this is an opportunistic upgrade of a recommendation from
    // "blocked" to "actionable". A rate-limited or unreachable repo must leave
    // the finding visible-and-blocked, not take down the whole pass.
    //
    // `routes` (this pass's already-discovered pagination families, see
    // paginationRouteFor below) is passed straight through to
    // autoHealFileMapping's own shared-target veto — it is the strongest and
    // cheapest of that veto's checks, and this is the one call site that
    // already has the routes cached.
    const healed = await healFn(site, pageUrl, actionType, {
      fetchTree: cachedFetchTree, fetchFile: cachedFetchFile, routes: paginationRoutes, permalinkIndex: cachedPermalinkIndex,
    })
      .catch((err) => {
        log.warn(`[recommendation-gates] site ${siteId}: could not auto-discover a file mapping for ${pageUrl}: ${err.message}`);
        return null;
      });
    if (healed) site = healed;
  };

  // Once per (site, actionType) for this whole pass, not once per
  // recommendation — newContentTargets is a SHARED capability: repairing it
  // once for "blog-outline" unblocks every blog-outline recommendation this
  // pass evaluates, not just the one that happened to trigger the attempt.
  const contentTargetHealAttempted = new Set();
  const healNewContentTarget = async (actionType) => {
    if (!site?.repo_owner || !site?.repo_name) return;
    if (contentTargetHealAttempted.has(actionType)) return;
    contentTargetHealAttempted.add(actionType);
    const healed = await healContentTargetFn(site, actionType, { fetchTree: cachedFetchTree, fetchFile: cachedFetchFile })
      .catch((err) => {
        log.warn(`[recommendation-gates] site ${siteId}: could not auto-discover a content target for "${actionType}": ${err.message}`);
        return null;
      });
    if (healed) site = healed;
  };

  // Once per (route family, actionType) for this whole pass — repairing the
  // data-array-content adapter for a route family (e.g. /locations/*)
  // unblocks every sibling page this pass evaluates, not just the one that
  // happened to trigger the attempt. See pagination-adapter-discovery.js for
  // why this is safe to attempt automatically (real evidence, dry-run
  // validated before anything is persisted) despite url-file-map.js's own
  // "adapter routing is never auto-detected" rule for the general case.
  const adapterHealAttempted = new Set();
  const healPaginationRouteAdapter = async (route, actionType, pageUrl) => {
    if (!site?.repo_owner || !site?.repo_name) return;
    const key = `${route.routePrefix}::${actionType}`;
    if (adapterHealAttempted.has(key)) return;
    adapterHealAttempted.add(key);
    const healed = await healAdapterFn(site, route, actionType, pageUrl, { fetchFile: cachedFetchFile, log })
      .catch((err) => {
        log.warn(`[recommendation-gates] site ${siteId}: could not auto-configure a data-array-content adapter for ${route.routePrefix}/* (${actionType}): ${err.message}`);
        return null;
      });
    if (healed) site = healed;
  };

  // Soft-404 detection for pages we are about to report as unmapped.
  //
  // zunkireelabs.com returns its HOMEPAGE, with HTTP 200, for ANY unknown
  // path — verified against a URL invented for the test. That is an ordinary
  // static/SPA fallback, and it means a URL an agent picked up from GSC or a
  // crawl can look perfectly alive while pointing at nothing. Six such
  // /docs/* URLs were sitting in site 1's Action Center asking to be mapped
  // to a file that does not, and never will, exist.
  //
  // Reporting those as "add a url_file_map entry" is worse than dropping
  // them: it asks for work that cannot be done.
  let softNotFoundFingerprint;      // undefined = not fetched yet, null = unavailable
  let softNotFoundDiscriminates;    // guard, see below
  const softNotFoundCache = new Map();
  const pageLiveCache = new Map();
  // One repair attempt per (page, stale file) per pass; later findings on the same page reuse the outcome.
  const staleRepairCache = new Map();
  const staleRepairOnce = async (pageUrl, staleFile) => {
    const key = `${pageUrl}::${staleFile}`;
    if (!staleRepairCache.has(key)) {
      staleRepairCache.set(key, (async () => {
        const r = await repairStaleMapping(site, pageUrl, staleFile, { fetchTree: cachedFetchTree, fetchFile: cachedFetchFile, routes: paginationRoutes, log })
          .catch((err) => ({ outcome: 'unverifiable', oldFile: staleFile, reason: err.message }));
        if (r.outcome === 'repaired' && r.site) site = r.site;
        return r;
      })());
    }
    return staleRepairCache.get(key);
  };
  const pageMovedCache = new Map();
  const cachedPageMoved = async (pageUrl) => {
    if (!pageMovedCache.has(pageUrl)) pageMovedCache.set(pageUrl, await checkPageMoved(pageUrl).catch(() => false));
    return pageMovedCache.get(pageUrl);
  };
  const cachedPageLive = async (pageUrl) => {
    if (!pageLiveCache.has(pageUrl)) pageLiveCache.set(pageUrl, await checkPageLive(pageUrl).catch(() => false));
    return pageLiveCache.get(pageUrl);
  };
  const isPageSoftNotFound = async (pageUrl) => {
    if (softNotFoundCache.has(pageUrl)) return softNotFoundCache.get(pageUrl);
    if (softNotFoundFingerprint === undefined) {
      let origin = null;
      try { origin = new URL(pageUrl).origin; } catch { origin = null; }
      softNotFoundFingerprint = origin ? await fetchFingerprint(origin).catch(() => null) : null;

      // A genuinely client-rendered SPA serves the same shell for EVERY
      // route, real or not, so the fingerprint would match real pages too and
      // this check would delete the entire Action Center. Prove it
      // discriminates first, using a page this site has a real file mapping
      // for — if even that looks like the 404 fallback, the signal is
      // meaningless here and is abandoned rather than trusted.
      const known = Object.keys(site?.url_file_map?.pages || {})[0];
      if (softNotFoundFingerprint && known) {
        let knownUrl = null;
        try { knownUrl = new URL(known, new URL(pageUrl).origin).href; } catch { knownUrl = null; }
        softNotFoundDiscriminates = knownUrl
          ? !(await checkSoftNotFound(knownUrl, softNotFoundFingerprint).catch(() => true))
          : false;
        if (!softNotFoundDiscriminates) {
          log.warn(`[recommendation-gates] site ${siteId}: a known-real page matches the 404 fallback fingerprint — treating the soft-404 signal as unusable for this site.`);
        }
      } else {
        softNotFoundDiscriminates = false;
      }
    }
    if (!softNotFoundFingerprint || !softNotFoundDiscriminates) return false;
    const result = await checkSoftNotFound(pageUrl, softNotFoundFingerprint).catch(() => false);
    if (result) log.log(`[recommendation-gates] site ${siteId}: ${pageUrl} renders the site's 404 fallback — dropping its recommendation instead of asking for a file mapping.`);
    softNotFoundCache.set(pageUrl, result);
    return result;
  };

  // Generated-page detection, so an unmappable URL gets an accurate reason
  // instead of "add a url_file_map entry" — see implementers/lib/pagination-routes.js.
  // Discovered once per pass (a repo-tree read plus one fetch per paginating
  // template) and only when something is actually about to be reported unmapped.
  let paginationRoutes;
  const paginationRouteFor = async (pageUrl) => {
    if (paginationRoutes === undefined) {
      paginationRoutes = await discoverRoutes(site, { fetchTree: cachedFetchTree })
        .catch((err) => {
          log.warn(`[recommendation-gates] site ${siteId}: could not scan for generated routes: ${err.message}`);
          return [];
        });
      if (paginationRoutes.length) {
        log.log(`[recommendation-gates] site ${siteId}: found ${paginationRoutes.length} generated route family(ies): ${paginationRoutes.map((r) => r.routePrefix + '/*').join(', ')}`);
      }
    }
    return matchPaginationRoute(pageUrl, paginationRoutes);
  };

  // Runs every gate for one candidate, in the order that produces the most
  // useful answer: cheap config checks first, network evidence only when
  // something is actually about to be reported.
  // Deduped per (dataFile, locationId, serviceId) for this whole pass — many
  // findings across a sync can reference the very same missing container
  // (e.g. a schema AND a meta-title recommendation for the identical page).
  const gapAttempted = new Set();

  // A missing location×service entry used to be a permanent, unattended
  // dead end: `drop: 'adapter-data-not-ready'` closed the finding as if the
  // site were healthy, with no path back except a human manually editing the
  // tenant's data file. This is the one place that changes: real, verified
  // evidence (agents/lib/location-service-gap.js) can now justify creating
  // the EMPTY container automatically, after which the very same generator
  // that hit this gate drafts the real content on its own next run — no
  // content is invented here or by this function.
  //
  // Ensuring the recovery recommendation exists is a narrow, deliberate
  // exception to recommendation-coordinator.js's "only the coordinator
  // writes recommendations" convention (see that file's own header comment):
  // this still only ever runs from inside a gate the coordinator itself
  // invoked, uses the SAME store functions and the SAME (site_id, page,
  // recommendation_type) dedup constraint every other writer relies on, and
  // exists specifically because the gate is the one place that already has
  // the resolved adapter config this recovery needs — re-deriving it a
  // second time inside the coordinator's own findings loop would duplicate
  // resolveAdapter's page-pattern matching for no benefit.
  async function ensureLocationServiceRecovery(page, adapterConfig) {
    const { id: locationId, nestedId: serviceId } = nestedIdsFromPageUrl(page);
    if (!locationId || !serviceId) return false;

    const dedupeKey = `${adapterConfig.dataFile}::${locationId}::${serviceId}`;
    if (gapAttempted.has(dedupeKey)) {
      const cached = await getCachedGap(siteId, adapterConfig.dataFile, locationId, serviceId).catch(() => null);
      return cached?.verdict === GAP_CLASS.SAFE_RECOVERY;
    }
    gapAttempted.add(dedupeKey);

    let cached = await getCachedGap(siteId, adapterConfig.dataFile, locationId, serviceId).catch(() => null);
    if (!cached) {
      const verdict = await resolveGap(site, page, adapterConfig, { fetchFile: cachedFetchFile }).catch((err) => {
        log.warn(`[recommendation-gates] site ${siteId}: location-service gap evaluation failed for ${page}: ${err.message}`);
        return { verdict: GAP_CLASS.INSUFFICIENT_DATA, reason: 'evaluation-failed' };
      });
      cached = await saveGap(siteId, adapterConfig.dataFile, locationId, serviceId, verdict).catch(() => verdict);
    }
    if (cached.verdict !== GAP_CLASS.SAFE_RECOVERY) return false;

    const existing = await findOpenRec(siteId, page, 'location-service-bootstrap').catch(() => null);
    if (!existing) {
      await insertRec(siteId, {
        page, recommendationType: 'location-service-bootstrap',
        issue: `Missing content container for "${serviceId}" in "${locationId}"`,
        reason: 'Real search demand and a tenant-declared expansion location justify creating the missing content container automatically.',
        params: { page, baseConfig: adapterConfig },
        findingId: `location-service-gap:${dedupeKey}`,
        detectingAgent: 'location-service-gap-resolver',
        priority: 'medium',
        riskTier: 'safe',
      }).catch((err) => {
        log.warn(`[recommendation-gates] site ${siteId}: could not create location-service-bootstrap recommendation for ${page}: ${err.message}`);
      });
    }
    return true;
  }

  async function evaluate(generatorId, params) {
    if (!site) return { drop: null, blockedReason: null };
    const page = params?.page;

    // A site whose client topics are landing pages writes no blogs, whichever producer found the topic (content gap, narrative, AI recommendation). SRANK-49.
    if (generatorId === 'blog-outline' && topicsAsLandingFor(site)) return { drop: 'landing-site-writes-no-blogs', blockedReason: null };

    // The site's own map says this action does not apply to this page (its template already provides it). Nothing to draft, nothing to block.
    if (page && resolveNotApplicable(site, page, generatorId)) return { drop: 'declared-not-applicable', blockedReason: null };

    // A translation is written as Markdown beside its source page. Beside a template page (MOBILISE's homepage .njk) it could never be published, and it was
    // drafted and refused on every pass.
    if (page && generatorId === 'translation' && !resolveNewContentTargetConfig(site, 'translation')?.filename) {
      const target = resolveTranslationTarget(resolveFile(site, page), params.targetLanguage);
      if (target && resolveCapability(site, { path: target, actionType: 'translation' }).capability?.markdown === false) return { drop: 'translation-source-not-markdown', blockedReason: null };
    }

    // GA4 install needs the MEASUREMENT id (G-…), which is not the property id a connected analytics account stores. Resolve it
    // here, before anything is drafted: stored, else discovered from the connected property's web data stream. When it cannot be
    // found the recommendation is BLOCKED with the exact thing needed (a "needs input" card, not an endless retry), and it clears
    // itself on the next sync once the id exists. A temporary lookup failure never blocks.
    if (generatorId === 'analytics-install' && params?.provider === 'ga4' && !isMeasurementId(site.ga4_measurement_id)) {
      let found = null;
      try { found = await ensureGa4Id(site); } catch { found = { status: 'unavailable' }; }
      if (found?.measurementId) site = { ...site, ga4_measurement_id: found.measurementId };
      else {
        const blockedReason = needsInputMessage(found?.status);
        if (blockedReason) return { drop: null, blockedReason };
      }
    }

    // The net-new counterpart of the page-mapping gate. Net-new content
    // (blog-outline, direct-answer, landing-page, the legal pages) has no
    // params.page to map — it resolves its destination through
    // url_file_map.newContentTargets instead, and frontend.js hard-fails with
    // 'no-file-mapping' at apply time when that entry is absent.
    //
    // This is what makes promoting blog-outline to the safe tier honest for
    // EVERY tenant rather than just the one that happens to be configured.
    //
    // Deliberately checks only the target's existence. The second
    // prerequisite for markdown content — a renderCapabilities entry proving
    // the extension gets a markdown pass — is enforced by rendering-gate.js's
    // validateRenderingBatch inside pushDraftBranch, which fails closed and is
    // the single choke point every implementer funnels through. Duplicating
    // that rule here would give it two definitions that could disagree.
    //
    // Missing target -> attempt the shared capability repair (once per
    // actionType this pass, see healNewContentTarget) -> re-check. Same
    // "classify, heal, re-check" shape as the page-mapping gate below.
    let mappingBlockedReason = null;
    // The site says it builds this kind of page by hand and does not create it through SuperRank: nothing to heal, nothing to block.
    if (FRONTEND_ACTION_TYPES.has(generatorId) && resolveNewContentNotApplicable(site, generatorId)) return { drop: 'declared-not-applicable', blockedReason: null };
    if (FRONTEND_ACTION_TYPES.has(generatorId) && !resolveNewContentTarget(site, generatorId, 'probe')) {
      await healNewContentTarget(generatorId);
    }
    if (FRONTEND_ACTION_TYPES.has(generatorId) && !resolveNewContentTarget(site, generatorId, 'probe')) {
      mappingBlockedReason = `No url_file_map.newContentTargets["${generatorId}"] is configured for this site, so there is nowhere in the repo to create the new file. Add one (e.g. {"dir":"src/blog","extension":".md"}) via 'npm run connect-repo' before this can be applied.`;
    }

    // broken-link-fix is excluded from every page gate below:
    // computeBrokenLinkFixMerge (backend.js) has its own GitHub code-search
    // fallback for exactly the pages these checks would flag, so "not in
    // url_file_map" isn't fatal for it the way it is for every other
    // generatorId.
    const pageGated = generatorId !== 'broken-link-fix' && !!page;


    // A sign-in or account screen has nothing to edit and no search visitor: the finding is closed, not left "blocked" for a person for ever.
    if (pageGated && classifyPageType(site, page) === 'app') return { drop: 'app-screen', blockedReason: null };

    // Pages the application generates from data (marketplace categories, listings, seller and search pages) are never content-edited.
    const generatedReason = pageGated ? generatedPageBlockReason(site, page, generatorId) : null;
    if (generatedReason) return { drop: null, blockedReason: generatedReason };

    if (pageGated && !isPageMapped(site, page, generatorId)) {
      // Classify BEFORE attempting to heal, not after. Healing is a write
      // (autoHealFileMapping persists a url_file_map entry); asking "is this
      // page a known generated-route family" first means a page that is
      // genuinely a shared-template instance gets diagnosed as one — and its
      // recommendation gets the true reason immediately — without ever
      // depending on healing's own veto to reject a candidate match by luck.
      // The two are not fully redundant: healUnmappedPage's own veto (via
      // sharedTargetVeto) still applies for candidates this pass's route scan
      // did not discover (e.g. the repo scan failed this run), so it stays as
      // the second line of defense, not a decision this branch second-guesses.
      const generated = await paginationRouteFor(page);
      if (generated) {
        // canonical/open-graph are the one case where "there is no per-page
        // file to map" doesn't mean "blocked" — the value is derivable from
        // the page's own url/title/description, which the layout already
        // has for every generated page by construction, so real evidence
        // (not a guess) can prove no fix is even needed. See
        // paginationHeadTagAutoHandled's own comment for why this is safe
        // to drop rather than merely reclassify.
        if (await paginationHeadTagAutoHandled(site, generated, generatorId, { fetchFile: cachedFetchFile, fetchTree: cachedFetchTree })) {
          return { drop: 'auto-computed-by-layout', blockedReason: null };
        }
        // Try to self-heal the missing route BEFORE reporting it blocked —
        // same "classify, heal, re-check" shape as healUnmappedPage below,
        // one layer deeper (a data-array adapter route, not a plain file).
        if (!isPageMapped(site, page, generatorId)) {
          await healPaginationRouteAdapter(generated, generatorId, page);
        }
        if (!isPageMapped(site, page, generatorId)) {
          mappingBlockedReason = paginationBlockedReason(generated, generatorId);
        }
      } else if (isUnshippablePaginationFix(generatorId, page)) {
        // A numbered page of a list (/blog/page/3) has no file of its own by design, so "no mapping" is the wrong thing to report: nothing is
        // missing, and there is nothing to heal or map. Say what is true.
        mappingBlockedReason = PAGINATED_BLOCKED_REASON;
      } else {
        await healUnmappedPage(page, generatorId);
        if (!isPageMapped(site, page, generatorId)) {
          // Before asking anyone to map it, make sure the page is real.
          if (await isPageSoftNotFound(page)) return { drop: 'soft-404', blockedReason: null };
          if (await cachedPageMoved(page)) return { drop: 'page-moved', blockedReason: null };
          mappingBlockedReason = `No url_file_map entry resolves ${page} to a file in this site's repo, and it could not be discovered automatically. Add a mapping via 'npm run connect-repo' (or 'npm run audit-url-file-map -- --site-id <id>' to see every gap) before this can be applied.`;
        }
      }
    }

    // isPageMapped only proves url_file_map SYNTACTICALLY resolves a path (an
    // exact `pages[]` entry, or a `patterns[]` regex match) — it never
    // confirms that resolved file genuinely exists in the repo. A generic
    // catch-all pattern (e.g. `^/([a-z0-9-]+)/?$` -> "src/pages/$1.njk")
    // matches any URL that merely LOOKS like a real page, and many static-site
    // nginx configs make that trivially true for URLs that were never real.
    // Real incident: zunkireelabs.com/ai-agents/ (a soft-404 — no template
    // anywhere sets that permalink) matched the generic pattern to a
    // nonexistent src/pages/ai-agents.njk, and the resulting recommendation
    // showed "SAFE — AUTO-ELIGIBLE" right up until someone approved it.
    //
    // Drop ONLY on a definitive 404. If the read failed for any other reason
    // we have no evidence either way, and dropping would repeat the very bug
    // this gate exists to prevent — inventing a conclusion from an unverified
    // guess, just in the opposite direction.
    // A JSON blog post is written in its post file, so an old page entry naming a deleted page.tsx says nothing about it; its own check is below.
    if (pageGated && resolveAdapter(site, page, generatorId)?.id !== 'json-post-edit') {
      const filePath = resolveFile(site, page);
      if (filePath) {
        const ref = baseBranch(site);
        const file = await cachedFetchFile(site, filePath, ref);
        if (!file && !unverifiableFiles.has(`${filePath}@${ref}`)) {
          if (await cachedPageMoved(page)) return { drop: 'page-moved', blockedReason: null };
          // The mapped file is gone. That alone does not mean the FINDING is unreal: the site may have moved the page to another
          // file (zunkireelabs-web replaced its homepage template on 2 Oct 2026 and every homepage finding was silently dropped
          // as 'file-missing' from then on). If the page still answers, the mapping is stale: keep the finding visible, blocked,
          // with that reason. Drop only when the page itself is gone (or a soft-404).
          if (!(await isPageSoftNotFound(page)) && (await cachedPageLive(page))) {
            const repair = await staleRepairOnce(page, filePath);
            if (repair.outcome === 'repaired') {
              // Mapping fixed with evidence: the finding continues through the normal gates and validation below.
              return evaluate(generatorId, params);
            }
            return { drop: null, blockedReason: staleMappingBlockedReason(page, repair) };
          }
          return { drop: 'file-missing', blockedReason: null };
        }

        // A meta-title fix on a Markdown page whose `title:` is also the visible headline, on a site with no separate SEO-title field, is refused when it is applied
        // (markdown-native.js planMarkdownTitleField: changing a headline is not a meta fix). Asked here, with the same function, before any draft is written, so the worker
        // does not write nine titles (Zunkiree, 2026-11-26) that cannot ship. The page stays visible with the exact reason, and nothing is retried daily.
        if (file && generatorId === 'meta-title' && (isMarkdownFile(filePath) || hasFrontMatter(file.content)) && !resolveAdapter(site, page, generatorId)) {
          const siblings = await loadSiblingMarkdown(site, filePath, { getRepoTree: cachedFetchTree, getFileContent: cachedFetchFile, ref }).catch(() => []);
          const layoutKeys = await layoutTitleKeysFor(site, file.content, filePath, { fetchFile: cachedFetchFile, ref }).catch(() => null);
          const plan = planMarkdownTitleField(file.content, siblings, resolveLineKeys(site, page, generatorId), { layoutKeys });
          if (!plan.ok) return { drop: null, blockedReason: plan.error };
        }

        // A file that already carries an FAQPage schema block can never take
        // a faq/qa-content draft: render-mode inspection (render-inspector.js)
        // treats an existing schema as 'strong' evidence and forces
        // schema-only mode, and marker-merge.js's suppressSchema then finds
        // nothing left to publish — a guaranteed, permanent failure, not a
        // transient one. This is the /resources/?type=report vs ?type=ebook
        // vs ?type=webinar shape (see faq-render-mode.js's own comment): three
        // distinct GSC URLs that all resolve to the SAME file (resolveFile
        // matches on pathname only, ignoring the query string), so the first
        // one to ship its schema poisons the other two forever. Dropped here,
        // before an LLM draft is even generated, instead of discovering the
        // same dead end at apply time — see store/drafts.js's redraft-churn
        // comment (24 attempts across 6 findings historically for exactly
        // this failure).
        // Internal links on a data-object page: the same answer the apply route uses (page-data-object.js), before any draft is written. Its template drawing its own
        // related cards is an answer, not a failure; a template that takes relatedSlugs is a route that CAN carry them, so the template-driven block does not apply.
        const linksVerdict = file && generatorId === 'internal-links' ? await dataObjectLinksVerdict(site, filePath, file.content, cachedFetchFile, ref) : null;
        if (linksVerdict === 'own-cards' && !hasManagedLinksSection(file.content)) return { drop: 'template-shows-own-related-links', blockedReason: null };
        if (linksVerdict === 'no-slot') return { drop: 'template-has-no-links-slot', blockedReason: null };
        // Expanded content on a data-object page with a `sections` array has a writer (page-data-object.js); the apply route already sends it there.
        const expandRoute = file && generatorId === 'expand-content' && await canHandleExpandContent(site, page, cachedFetchFile, ref);
        const templateDriven = file && linksVerdict !== 'accepts' && linksVerdict !== 'related-links' && !expandRoute ? (templateDrivenBodyBlock(file.content, generatorId, filePath) || templateEmitsSchemaBlock(file.content, generatorId, filePath)) : null;
        // Q&A on a data-object page that already shows its FAQ from `faqItems` (its FAQ component also emits the FAQPage schema): qa-content adds nothing to a page that
        // already shows an FAQ (generators/qa-content.js), so this is an answer, not a block.
        if (templateDriven && generatorId === 'qa-content' && dataObjectFaqCount(file.content) > 0) return { drop: 'page-already-shows-faq', blockedReason: null };
        // Q&A has no writer for a page whose body is a data object, but added content does (its `sections`): the need is done that way, not held for a person.
        if (file && generatorId === 'qa-content' && !resolveAdapter(site, page, generatorId) && await canHandleExpandContent(site, page, cachedFetchFile, ref)) return { drop: 'qa-is-page-content', blockedReason: null };
        if (templateDriven && !resolveAdapter(site, page, generatorId)) return { drop: null, blockedReason: templateDriven };
        const schemaOnlyFaq = file ? faqSchemaOnlyBlock(file.content, generatorId, filePath) : null;
        if (schemaOnlyFaq && !resolveAdapter(site, page, generatorId)) return { drop: 'page-has-own-faq', blockedReason: null };
        // A data-object page whose template already draws two or more FAQ items has its visible FAQ: a faq draft could only fail as schema-only.
        if (file && generatorId === 'faq' && !resolveAdapter(site, page, generatorId)?.dataFile && dataObjectFaqCount(file.content) >= 2) return { drop: 'page-already-shows-faq', blockedReason: null };
        if (file && INSPECTABLE_ACTION_TYPES.includes(generatorId) && hasExistingFaqSchema(file.content)) {
          return { drop: 'faq-schema-already-present', blockedReason: null };
        }
        // The page already has its OWN FAQ in markup (e.g. a <section class="faq-x"> accordion) that cannot be read back
        // verbatim: a faq/qa-content draft could only add a second, different FAQ, which generators then refuse anyway.
        // A Markdown page's own FAQ CAN be read verbatim (faq-data-source.js), so it stays eligible for schema built from it.
        if (file && INSPECTABLE_ACTION_TYPES.includes(generatorId) && !/\.mdx?$/i.test(filePath || '')
          && hasExistingFaqStructure(stripManagedMarkers(file.content))) {
          return { drop: 'page-has-own-faq', blockedReason: null };
        }
      }
    }

    // isPageMapped only confirms a ROUTE exists (a file, or an adapter
    // configured for this actionType) — for data-array-content specifically,
    // that route can be configured while the adapter's own data still has
    // nothing for this exact page (e.g. a location with no
    // `services.web-development` entry yet). Checked here, not just inside the
    // adapter's own apply(), so a recommendation that can never actually apply
    // stops resurfacing every refresh.
    if (pageGated) {
      let adapterConfig = resolveAdapter(site, page, generatorId);
      // Shared-template targets are stopped here, before any draft exists (see sharedTemplateTargetBlock). A shared template is design: this
      // page's FAQ and title live in keyed data files the template reads. When exactly one such store takes this action, its adapter is saved
      // for this page and the page goes ahead instead of being blocked (implementers/lib/discover-template-store.js).
      if (!FRONTEND_ACTION_TYPES.has(generatorId)) {
        let sharedReason = sharedTemplateTargetBlock(site, page, generatorId, { file: resolveFile(site, page), adapterConfig });
        if (sharedReason) {
          const healedStore = await healTemplateStoreFn(site, page, generatorId, { fetchTree: cachedFetchTree, fetchFile: cachedFetchFile, branch: baseBranch(site) })
            .catch((err) => { log.warn(`[recommendation-gates] site ${siteId}: could not look for a data store behind ${page}: ${err.message}`); return null; });
          if (healedStore) {
            site = healedStore;
            adapterConfig = resolveAdapter(site, page, generatorId);
            sharedReason = sharedTemplateTargetBlock(site, page, generatorId, { file: resolveFile(site, page), adapterConfig });
          }
        }
        // An address that now redirects elsewhere is not a page to fix (zennly.io/nepal/ -> /businesses/nepal).
        if (sharedReason && await cachedPageMoved(page)) return { drop: 'page-moved', blockedReason: null };
        // Built by the site's own code from its live data (Zennly's studio and area pages: names, services, prices): no file holds this page's own title or text, so the
        // work is on the route file itself (site-file-repair.js), not a draft. A stored post reached through the same catch-all (/blogs/*) has its own editor.
        if (sharedReason && !resolveAdapter(site, page, 'expand-content')) {
          const tree = await cachedFetchTree(site, baseBranch(site)).catch(() => null);
          const route = realRouteFor(tree?.files, page, resolveFile(site, page));
          if (route?.includes('[')) return { drop: null, blockedReason: liveDataPageReason(route) };
        }
        // A category list shows its posts and its own FAQ from the shared template: there is no body of its own for Q&A.
        if (sharedReason && generatorId === 'qa-content' && /\/categor(y|ies)\/\[/.test(resolveFile(site, page) || '')) return { drop: 'category-list-qa', blockedReason: null };
        if (sharedReason) return { drop: null, blockedReason: sharedReason };
      }
      // ts-named-export-content (a named TS data export, e.g. post-faqs.ts): same "route exists but is the DATA identified" question,
      // answered by the adapter's own identifyTarget — one definition. Not identified -> dropped, never routed to a shared template.
      if (adapterConfig?.id === 'ts-named-export-content'
        && !(await isTsNamedExportReady(site, page, adapterConfig, cachedFetchFile, baseBranch(site)))) {
        return { drop: 'adapter-data-not-ready', blockedReason: null };
      }
      // ts-keyed-record-fields (SEO fields in a keyed TS record, e.g. post-seo-overrides.ts): identified by the adapter's own check.
      if (adapterConfig?.id === 'ts-keyed-record-fields'
        && !(await isTsKeyedRecordReady(site, page, adapterConfig, cachedFetchFile, baseBranch(site), generatorId))) {
        return { drop: 'adapter-data-not-ready', blockedReason: null };
      }
      // portable-text-post-body (a post's body in its own JSON file): the post must exist and be an editable block post. A post that is one raw-HTML page
      // (about a quarter of Admizz's) is blocked ONCE with the reason, instead of spending an AI draft that the adapter would then refuse.
      if (adapterConfig?.id === 'portable-text-post-body') {
        const target = await identifyPostBodyTarget(site, page, adapterConfig, cachedFetchFile, baseBranch(site));
        if (!target.ok && target.reason === 'target-not-identified') {
          // Not a stored post: it may be a page with its own file, which Next.js serves before the [slug] route the map points at.
          const mapped = await mapStaticRouteFn(site, page, resolveFile(site, page), { fetchFile: cachedFetchFile })
            .catch((err) => { log.warn(`[recommendation-gates] site ${siteId}: could not map ${page} to its own file: ${err.message}`); return null; });
          if (mapped) { site = mapped; return evaluate(generatorId, params); }
        }
        if (!target.ok) return { drop: null, blockedReason: target.error };
      }
      // json-post-edit (a blog post that is one JSON file, found from the site's blog settings): the post file must exist and be editable as it is.
      if (adapterConfig?.id === 'json-post-edit') {
        const target = await identifyJsonPostTarget(site, page, adapterConfig, cachedFetchFile, baseBranch(site));
        if (!target.ok) return { drop: null, blockedReason: target.error };
      }
      if (adapterConfig?.id === 'data-array-content'
        && !(await isDataReady(site, page, adapterConfig, cachedFetchFile, baseBranch(site)))) {
        // Nested (location×service) gaps get one more, real chance before
        // being dropped as unfixable — see ensureLocationServiceRecovery
        // above. A flat (non-nested) adapter gap has no equivalent recovery
        // path (there's no "container" to bootstrap, the id itself would
        // have to be invented) and keeps the original, unchanged behavior.
        if (adapterConfig.nestedField && await ensureLocationServiceRecovery(page, adapterConfig)) {
          return {
            drop: null,
            blockedReason: 'The required location/service content container hasn\'t been derived yet — generating it automatically before this can be applied.',
          };
        }
        return { drop: 'adapter-data-not-ready', blockedReason: null };
      }

      // A pagination/data-array 'faq' route (e.g. /compare/*) has no
      // per-page template file — its adapter's dataFile just holds the
      // content, not the render mechanism. Before this can ever safely
      // resolve visible-vs-schema-only (faq-render-mode.js's
      // resolveFaqRenderMode), the SHARED layout that actually renders every
      // entry has to genuinely loop over the adapter's own itemsField —
      // otherwise a shipped draft would be written but permanently invisible
      // on the live page. Checked here, not only at draft/apply time, so
      // this stays a normal, auto-re-evaluated blocked_reason (the exact
      // same daily refresh pass every other gate here uses) rather than a
      // human-facing "render-mode-uncertain" stop: this isn't ambiguous or
      // unsafe, it's a real, named dependency (a specific template change)
      // that either exists or doesn't, and clears itself the moment that
      // template change ships — no human judgment involved either way.
      if (generatorId === 'faq' && adapterConfig?.id === 'data-array-content'
        && adapterConfig?.itemsField && !resolveFile(site, page)) {
        if (!adapterConfig.templateFile) {
          return {
            drop: null,
            blockedReason: `No "templateFile" is configured on this route's faq adapter, so there's no way to confirm the shared layout renders "${adapterConfig.itemsField}" before drafting. Add one via 'npm run connect-repo' before this can ship.`,
          };
        }
        const template = await cachedFetchFile(site, adapterConfig.templateFile, baseBranch(site));
        if (!template) {
          return {
            drop: null,
            blockedReason: `${adapterConfig.templateFile} does not exist on this site's default branch — cannot confirm it renders "${adapterConfig.itemsField}".`,
          };
        }
        if (!templateRendersItemsField(template.content, adapterConfig.itemsField)) {
          return {
            drop: null,
            blockedReason: `Waiting on a template capability: ${adapterConfig.templateFile} does not yet render "${adapterConfig.itemsField}" — a drafted FAQ would be written but invisible on the live page until that template change ships. This will clear automatically once it does, no human decision needed.`,
          };
        }
      }
    }

    // Design-verification gate. Like the url_file_map gate above (and unlike
    // the gates that drop), this one does NOT drop — a blocked item is a real,
    // correctly-detected issue we simply aren't allowed to auto-fix yet, so
    // dropping it would lose a genuine finding and let the recommendation
    // close out as "resolved" when nothing was resolved.
    //
    // This gate used to mirror a hard 422 in generateDraft. That 422 is GONE
    // (routes/action-center.js now only warns and generates with whatever the
    // render path can produce), so mirroring it here demoted real, shippable
    // faq/expand-content/internal-links/qa-content work to 'manual' on behalf
    // of a block that no longer exists — the single largest suppressor of
    // autonomous volume this system had.
    //
    // What replaces it is the question the apply path actually asks, and the
    // same rule contentWrapperAvailability (design-drift.js) already applies
    // to net-new pages: marker-merge.js's precedence is
    //   configured template -> projection from the design profile -> DEFAULT_*
    // so a site with a usable design profile renders in ITS OWN typography,
    // spacing and components even with no stored template. Only a site where
    // BOTH are missing would fall through to the generic DEFAULT_* markup —
    // a visual language that is nobody's — and only that case is still
    // blocked. Pure in-memory check against the already-loaded `site` row.
    const designCheck = designContextAvailability(site, generatorId);

    // Enrich a blocked design-check with the REAL, persisted Design Agent
    // job status (implementers/lib/design-agent-status.js) instead of
    // componentTemplateVerification's static "queued, no action needed"
    // text — that text is deliberately generic (it's also read on
    // generateDraft's HOT path in routes/action-center.js, where a DB query
    // per call would be a real cost, see that function's own "safe on the
    // hot path" comment), but THIS pass already does several other DB/
    // network reads per site and is exactly where an honest, job-aware
    // message belongs. Every actionType's own template is ultimately
    // projected from the SAME site-wide design-profile job (see
    // design-drift.js's persistDesignProfile), so one status lookup per
    // site per pass covers every blocked recommendation regardless of
    // generatorId — see cachedDesignAgentStatus above.
    //
    // Only attempted when the Design Agent could actually run for this site
    // (same gate resolveOrCreateComponentTemplate itself checks) — a site
    // that hasn't had its one-time auto-remediation review, or has no repo
    // connected, will never have a job to ask about, and querying would
    // only produce a misleading "never_attempted... will unblock
    // automatically"-flavored message for a site where nothing is ever
    // going to run automatically at all.
    let designBlockedReason = designCheck.ok ? null : designCheck.detail;
    if (!designCheck.ok && site.auto_remediation_enabled && site.repo_owner && site.repo_name) {
      const status = await cachedDesignAgentStatus(false).catch((err) => {
        log.warn(`[recommendation-gates] site ${siteId}: could not read Design Agent status: ${err.message}`);
        return null;
      });
      if (status) designBlockedReason = status.detail;
    }

    // Both blockers land in one field. The reason text says which one it was,
    // and nothing downstream needs to branch on the kind — blockedRiskTier
    // only checks truthiness. The mapping block is reported first when both
    // apply, because it's the more fundamental one: there is no point telling
    // someone to verify a component template for a page we can't locate a file
    // for.
    return { drop: null, blockedReason: mappingBlockedReason || designBlockedReason };
  }

  return {
    evaluate,
    // The caches are shared with buildRecommendations, which needs the same
    // repo reads for its own purposes — exposing them keeps the pass to one
    // read per file/tree rather than two parallel sets of caches.
    get site() { return site; },
    cachedFetchFile,
    cachedFetchTree,
    isPageSoftNotFound,
    paginationRouteFor,
  };
}

// 2xx after following redirects, through the free audit's SSRF-guarded fetcher. Anything else (an error, a 404, a non-HTML answer)
// is "not live", so a page that is really gone still drops as before.
async function pageAnswersLive(pageUrl) {
  const { fetchMainPage, normalizeUrl } = await import('../../free-audit/fetchPage.js');
  try {
    const r = await fetchMainPage(normalizeUrl(pageUrl));
    return r.statusCode >= 200 && r.statusCode < 300;
  } catch {
    return false;
  }
}

// True only on proof: the page answers 2xx, but at a DIFFERENT page than its own address. It was moved (Zunkiree's merged posts, Admizz's
// "consultancy" -> "partner" pages), so its findings belong to the new URL, and a deleted file behind it is not a stale mapping. A trailing-slash
// or www hop is the same page. A failed fetch is not proof of anything: false.
export const samePageAddress = (a, b) => {
  try {
    const [x, y] = [new URL(a), new URL(b)];
    const host = (u) => u.hostname.replace(/^www\./, '').toLowerCase();
    const path = (u) => u.pathname.replace(/\/+$/, '') || '/';
    return host(x) === host(y) && path(x) === path(y);
  } catch { return false; }
};
async function pageMovedElsewhere(pageUrl) {
  const { fetchMainPage, normalizeUrl } = await import('../../free-audit/fetchPage.js');
  try {
    const r = await fetchMainPage(normalizeUrl(pageUrl));
    return r.statusCode >= 200 && r.statusCode < 300 && Boolean(r.finalUrl) && !samePageAddress(pageUrl, String(r.finalUrl));
  } catch {
    return false;
  }
}

// A site with areas (url_file_map.areas) is judged area by area: each page or new-content type is checked against ITS area's map, so a
// marketplace page is never reported unmapped for lacking a business-site file, and the reverse. Self-healing is off inside an area, because a
// heal would save the area's view over the site's real map (db.js refuses that), and a heal on the whole map could land a target at the shared
// level that an area then shadows; a map for such a site comes from an approved proposal instead.
// A site without areas gets exactly the gates it always had.
export function createRecommendationGates(siteId, initialSite, deps = {}) {
  if (!listAreas(initialSite).length) return createGatesForSite(siteId, initialSite, deps);
  const noHeal = {
    ...deps,
    mapStaticRouteFn: async () => null, healFn: async () => null, healContentTargetFn: async () => null, healAdapterFn: async () => null,
    repairStaleMapping: async (_s, _p, staleFile) => ({ outcome: 'unverifiable', oldFile: staleFile, reason: 'this site has areas: its map is changed by an approved proposal, not self-healed' }),
  };
  const core = createGatesForSite(siteId, initialSite, noHeal);
  const perArea = new Map();
  const gatesFor = (view) => {
    const key = areaNameOf(view);
    if (!perArea.has(key)) perArea.set(key, createGatesForSite(siteId, view, noHeal));
    return perArea.get(key);
  };
  return {
    async evaluate(generatorId, params) {
      const view = params?.page ? siteForUrl(initialSite, params.page) : siteForActionType(initialSite, generatorId);
      return (areaNameOf(view) ? gatesFor(view) : core).evaluate(generatorId, params);
    },
    get site() { return core.site; },
    cachedFetchFile: core.cachedFetchFile,
    cachedFetchTree: core.cachedFetchTree,
    isPageSoftNotFound: core.isPageSoftNotFound,
    paginationRouteFor: core.paginationRouteFor,
  };
}
