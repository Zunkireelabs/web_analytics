import { getLatestFindings } from './fresh-runs.js';
import { getQueriesForPage, getDataRange, getSiteById } from '../../store/read.js';
import { getDraftedFindingIds } from '../../store/drafts.js';
import { RECOMMENDATION_AGENT_IDS } from './insights.js';
import { categoryByAgentId } from './command-center.js';
import { classify } from './recommendation-taxonomy.js';
import { recommendationPageKey } from './recommendation-coordinator.js';
import { createRecommendationGates } from './recommendation-gates.js';
import { paginatedListDisposition } from './paginated-pages.js';
import { listActiveGoals } from '../../store/site-goals.js';
import { pickBestGoalAlignment } from './goal-alignment.js';
import { isAssertable } from './verdict.js';
import { isDefaultBucketClassification, buildDefaultBucketSituation, applyDefaultBucketDecisions } from './default-bucket-decision.js';

// Real top query for a page, looked up on demand and cached per call — only
// needed when a finding's recommendedAction wants a query param but the
// source agent's facts don't already carry one (e.g. ai-visibility), so a
// meta-title/faq draft is never generated ungrounded.
//
// Item 7 of the "one intelligence" plan's investigation/curiosity
// requirement, applied at its most concrete real call site: before this
// existed, an empty result from the agent's own run window meant an
// immediate give-up (see the `continue` right after this is called below) —
// a page with real query traffic outside that particular window (agents
// rotate/limit their own batches, e.g. growth-queries.js's BATCH_SIZE) was
// indistinguishable from a page with no traffic at all, and both produced
// the exact same "Not enough real data yet" dead end shown to the user. This
// widens to the page's FULL available GSC history — still real ingested
// data, never invented — before accepting that there is genuinely nothing to
// ground on. getDataRange is fetched at most once per buildRecommendations()
// call (site-wide bounds), not once per page, so a site with no ungrounded
// lookups pays nothing extra.
export function makeQueryLookup(siteId, { getQueriesForPageFn = getQueriesForPage, getDataRangeFn = getDataRange } = {}) {
  const cache = new Map();
  let widestRangePromise;
  return async (start, end, page) => {
    const key = `${start}|${end}|${page}`;
    if (cache.has(key)) return cache.get(key);
    const rows = await getQueriesForPageFn(siteId, start, end, page, 1);
    let q = rows[0]?.query || '';
    if (!q) {
      widestRangePromise ??= getDataRangeFn(siteId);
      const widest = await widestRangePromise;
      if (widest.earliest && widest.freshest && (widest.earliest !== start || widest.freshest !== end)) {
        const widerRows = await getQueriesForPageFn(siteId, widest.earliest, widest.freshest, page, 1);
        q = widerRows[0]?.query || '';
      }
    }
    cache.set(key, q);
    return q;
  };
}

// GEO Audit (server/generators/geo-audit.js) is deliberately report/score
// only — its own dashboard surface (agent_runs snapshot read by
// command-center.js's geoAuditMeta, plus the report body on its own
// 'geo-audit' draft, both written unconditionally in action-center.js's
// generateDraft) is complete on its own and never depends on the
// `recommendations` table. Its findings (content.findings, built by
// agents/lib/geo-audit-report.js) are NOT fed into buildRecommendations
// below — confirmed with the user 2026-08-10: GEO Audit's findings must
// never become actionable Action Center recommendations a human could draft
// into a PR, only the score/report a human reads. If a future need arises
// to make GEO Audit findings actionable again, reshape content.findings
// into a run-shaped object (as this function used to) and merge it into
// `runs` below — deliberately not done here.

// Every recommendation-bearing agent sets `recommendedAction.generatorId`
// directly (agents/lib/page-content.js's TAG_TO_GENERATOR/GAP_TYPE_TO_
// GENERATOR, or an agent's own generatorId like country-intelligence) — this
// just reads it. No downstream keyword-guessing (the old mapToGenerator)
// that could silently drop a recommendation if its wording didn't match.
// Shared by Action Center (routes/action-center.js) and the AI Command
// Center (agents/lib/command-center.js) — one read+ground implementation,
// not two.
export async function buildRecommendations(siteId) {
  const [runs, draftedFindingIds, catByAgent, loadedSite, activeGoals] = await Promise.all([
    getLatestFindings(siteId, RECOMMENDATION_AGENT_IDS),
    getDraftedFindingIds(siteId),
    categoryByAgentId(),
    getSiteById(siteId),
    // Fetched once per run, not per finding — a site with no active goals
    // (the common case today) pays one empty-result query and every item
    // below gets goalId/goalAlignment: null, unchanged from before this
    // feature existed. See goal-alignment.js's pickBestGoalAlignment.
    listActiveGoals(siteId),
  ]);
  // Every gate that decides whether a candidate is real, and whether it may
  // enter the unattended chain, now lives in recommendation-gates.js — shared
  // with the analyst writers in analyst-seo-mapping.js, which previously had no
  // gates at all and could mint a safe, unblocked recommendation for a page
  // with no file mapping or no page at all.
  //
  // It owns the per-pass caches too (one repo tree, one read per unique file,
  // one soft-404 fingerprint), and `gates.site` is the reassignable site row:
  // healing persists newly-discovered url_file_map entries, and later findings
  // in the same pass must see them, or two findings on one page would each try
  // to heal it and the second would still read the stale map.
  const gates = createRecommendationGates(siteId, loadedSite);
  const lookupQuery = makeQueryLookup(siteId);

  const items = [];
  const lastAnalyzedAt = {};
  // Every generatorId+page this run's agents still flag, independent of the
  // draftedFindingIds filter below — an unshipped draft must NOT make its
  // still-live finding look "resolved" to syncFromGrounded's auto-close
  // (recommendation-coordinator.js), or a pending draft's recommendation row
  // would get closed out from under it before it's ever shipped.
  const detectedKeys = new Set();
  // Everything syncFromGrounded's auto-close (recommendation-coordinator.js)
  // needs to tell "this page's finding is genuinely gone" apart from "this
  // page just wasn't in today's rotation batch." Most agents (technical-seo,
  // security-headers, ai-visibility, mobile-usability, geo-signals,
  // content-gap, accessibility, internal-linking) only examine a bounded
  // rotation batch per run (see agents/lib/candidate-pages.js) — a
  // generatorId+page missing from this run's findings for one of them means
  // "not re-checked today" far more often than "fixed." Agents that check
  // everything relevant every run (no rotation) never set facts.checkedPages,
  // so they're absent from batchRotatedAgentIds and keep the original
  // close-on-absence behavior — their non-detection is already trustworthy.
  const agentCheckedKeys = new Set(); // `${agentId}::${page}`
  const linkCrawlCheckedKeys = new Set(); // broken-link-fix only: narrower than technical-seo's own batch, since crawlInternalLinks caps total hrefs checked independently of which pages are in the batch
  const batchRotatedAgentIds = new Set();
  // Direct evidence gathered THIS run that a candidate cannot ever be fixed
  // (soft-404, a mapped file confirmed gone, adapter data confirmed never
  // ready) — distinct from simply being absent from detectedKeys, which only
  // means "not re-checked," not "checked and proven gone." Passed to
  // syncFromGrounded so it can mark these 'unfixable' immediately rather than
  // leaving them to closeStaleRecommendations' rotation-gated sweep, which
  // would never re-select a page that no longer exists and so would never
  // close it — the mechanism that kept 6 /docs/* rows open on site 1
  // indefinitely.
  const droppedRecommendations = [];
  const listingFixSeen = new Set(); // listing fixes already produced this pass (one per listing, see paginatedListDisposition)
  // Candidates for the scoped Decision Engine integration (default-bucket-
  // decision.js) — only ever populated for the actionable (generatorId)
  // push path below, classified DEFAULT_CLASSIFICATION. Applied once, after
  // this loop, not inline per-finding — see applyDefaultBucketDecisions'
  // own doc comment for the batching/cap reasoning.
  const defaultBucketCandidates = [];
  // Findings that carried neither a generatorId nor a reportOnly declaration.
  // Returned (and summarized in one log line below) so "this agent detects
  // things that reach nobody" is visible in the run itself rather than only
  // discoverable by reading every agent's source.
  const evidenceOnlyFindings = [];
  const unassertedFindings = [];
  const DROP_REASONS = {
    'soft-404': 'This page returns the site\'s soft-404 fallback — it does not exist.',
    'file-missing': 'The file this page was mapped to no longer exists in the repository.',
    'adapter-data-not-ready': 'The configured data source has no entry for this page and none is expected to appear.',
    'faq-schema-already-present': 'This page\'s file already carries an FAQPage schema (often from another query-string variant of the same shared template) — a new FAQ/Q&A draft would have nothing left to publish.',
    'paginated-list-not-applicable': 'A numbered page of a list (page 2, 3 and so on) is the listing template showing the next posts: there is no prose to add an FAQ, Q&A, expansion or link to, so this finding does not apply. Real defects of the listing itself are fixed once, on the listing.',
    'declared-not-applicable': 'This site\'s url_file_map declares this action not applicable to this page, because the page\'s own template already provides it.',
    'page-has-own-faq': 'This page writes its FAQ by hand (its data only feeds the FAQPage schema), so a generated FAQ would be a second, different one.',
    'app-screen': 'This is a sign-in or account screen: there is nothing to edit and no search visitor to serve.',
    'category-list-qa': 'A category list shows posts and its own FAQ from a shared template: there is no body of its own to add Q&A to.',
    'page-moved': 'This page permanently redirects to a different page, so a fix here would never be seen; findings for the new page are made there.',
    'page-already-shows-faq': 'This page already shows an FAQ from its own data, and its FAQ component already emits the FAQPage schema, so Q&A content would only repeat it.',
    'template-has-no-links-slot': 'This page\'s template has no place for hand-picked links (it draws its own related cards or none); adding one would change the site\'s design.',
    'auto-computed-by-layout': 'This page\'s canonical/Open Graph tags are already computed automatically by its shared layout template from the page\'s own title, description, and URL — there is no per-page value to write and no fix needed.',
  };

  // Agents whose latest run finished while the AI provider was failing: their findings may be incomplete, so nothing they did not
  // report this time may be closed as fixed (closeStaleRecommendations skips every row one of them detected).
  const degradedAgentIds = new Set(runs.filter((r) => r.degraded).map((r) => r.agentId));
  for (const run of runs) {
    lastAnalyzedAt[run.agentId] = run.createdAt;
    if (run.checkedPages) {
      batchRotatedAgentIds.add(run.agentId);
      for (const page of run.checkedPages) agentCheckedKeys.add(`${run.agentId}::${page}`);
    }
    if (run.linkCrawlCheckedPages) {
      for (const page of run.linkCrawlCheckedPages) linkCrawlCheckedKeys.add(page);
    }
    for (const f of run.findings) {
      // The one place every detector's claim is held to the same bar: a
      // finding that declares itself refuted or unverifiable (verdict.js)
      // never becomes a recommendation, whatever generator it names. Not added
      // to detectedKeys, so an already-open row for it closes on the next sync
      // like any other no-longer-detected finding.
      if (!isAssertable(f)) {
        unassertedFindings.push({ agentId: run.agentId, findingId: f.id, verdict: f.verification.verdict, reason: f.verification.reason });
        continue;
      }
      let action = f.recommendedAction;
      if (!action?.generatorId) {
        // A finding with no generator is usually evidence, not a defect
        // (query-intelligence's "your top query moved", device-intelligence's
        // split) — those stay out of the Action Center, same as always. A
        // finding that explicitly declares `reportOnly` is making the
        // stronger claim: this IS a defect, it is confirmed, and there is no
        // safe automatic fix. Those become read-only rows. See
        // agents/types.js's ReportOnly for why this is opt-in rather than
        // "anything without a generatorId".
        //
        // No gates.evaluate call: every gate answers "can we safely DRAFT
        // this?", and the row exists precisely because nothing will be
        // drafted. Running them would mean asking a url_file_map/design
        // question about a fix that does not exist, and a 'drop' verdict from
        // one of them would delete a real finding for the wrong reason.
        const ro = f.reportOnly;
        if (!ro?.kind) {
          // Never silent. A finding that reaches here is evidence by design
          // (a number a human reads in a report), but "by design" and "an
          // agent forgot to declare an action" are indistinguishable from
          // the outside, and that ambiguity is exactly how sitemap's and
          // duplicate-content's real defects sat invisible while both agents
          // were listed in RECOMMENDATION_AGENT_IDS. Recording it makes the
          // distinction auditable without turning every legitimate
          // evidence-only number into an Action Center row.
          evidenceOnlyFindings.push({ agentId: run.agentId, findingId: f.id, whyItMatters: f.whyItMatters });
          continue;
        }
        const page = ro.page || '';
        detectedKeys.add(`${ro.kind}::${recommendationPageKey({ generatorId: ro.kind, params: { page } })}`);
        // Not skipped on draftedFindingIds the way an actionable finding is:
        // there is no draft path for this row, so a finding id here can never
        // be "already drafted" — and checking would be a silent no-op that
        // reads as intentional.
        const { bucket, category } = classify({ source: run.agentId, generatorId: ro.kind });
        const goalAlignment = pickBestGoalAlignment(activeGoals, { page, reason: f.whyItMatters, tag: ro.label, category });
        items.push({
          id: f.id, source: run.agentId,
          agentName: catByAgent.get(run.agentId)?.name || run.agentId,
          tag: ro.label, generatorId: ro.kind,
          reason: f.whyItMatters, params: { page }, priority: f.priority,
          expectedImpact: f.expectedImpact, bucket, category,
          // Carrying a blockedReason is what demotes this to the manual risk
          // tier (blockedRiskTier in recommendation-coordinator.js) and hides
          // every Generate/Fix affordance in ActionCenter.jsx — the two
          // properties this row needs. It also satisfies the
          // recommendations_blocked_is_manual CHECK, which requires exactly
          // that pairing.
          blockedReason: ro.whyBlocked,
          goalId: goalAlignment?.goalId ?? null,
          goalAlignment: goalAlignment ? { level: goalAlignment.level, rationale: goalAlignment.rationale } : null,
        });
        continue;
      }
      // A finding on a numbered list page (/blog/articles/page/3/) is about the listing template that produces every page number. Schema is
      // fixed once at the listing; FAQ-style fixes do not belong on a list of post cards (paginated-pages.js). Decided before any gate, so
      // 14 findings do not become 14 refused cards.
      const onList = paginatedListDisposition(action.generatorId, action.params?.page);
      if (onList?.kind === 'not-applicable') {
        droppedRecommendations.push({ generatorId: action.generatorId, page: recommendationPageKey({ generatorId: action.generatorId, params: action.params }), reason: DROP_REASONS['paginated-list-not-applicable'] });
        continue;
      }
      if (onList?.kind === 'fix-at-listing') {
        action = { ...action, params: { ...action.params, page: onList.listingUrl, fromNumberedPages: true } };
        const listingKey = `${action.generatorId}::${recommendationPageKey({ generatorId: action.generatorId, params: action.params })}`;
        detectedKeys.add(listingKey); // the listing is still flagged: its open row must not be closed as "fixed"
        if (listingFixSeen.has(listingKey)) continue; // one item per listing, however many page numbers flagged it
        listingFixSeen.add(listingKey);
      }
      // Every gate — net-new target, url_file_map (with healing), soft-404,
      // file-exists, adapter-data, design verification — in one call, shared
      // with the other writers to this table. See recommendation-gates.js for
      // why each one drops or blocks.
      //
      // drop = not real or never actionable: discard it, and deliberately do
      // NOT add it to detectedKeys, so any already-open row closes on the next
      // sync. blockedReason = real issue on a real page we are not configured
      // to fix automatically yet: keep it visible carrying the reason, and let
      // blockedRiskTier demote it to the manual tier. Dropping those would
      // render a tenant's Action Center near-empty and read as "my site is
      // healthy" when it means "we never configured your repo".
      const gate = await gates.evaluate(action.generatorId, action.params);
      if (gate.drop) {
        // 'unknown' (no soft-404 signal, no route match, no candidate file —
        // recommendation-gates.js has no such drop reason today, but stays
        // defensive) is not direct evidence, so it must not be reported here;
        // only genuinely proven-gone reasons.
        if (DROP_REASONS[gate.drop] && action.params?.page) {
          droppedRecommendations.push({ generatorId: action.generatorId, page: recommendationPageKey({ generatorId: action.generatorId, params: action.params }), reason: DROP_REASONS[gate.drop] });
        }
        continue;
      }
      const blockedReason = gate.blockedReason;
      detectedKeys.add(`${action.generatorId}::${recommendationPageKey({ generatorId: action.generatorId, params: action.params })}`);
      if (draftedFindingIds.has(f.id)) continue; // a draft already exists — show it only in the Drafts tab, don't resurface here until it's deleted or the agent's own next re-check organically drops it
      const params = { ...action.params };
      if ((action.generatorId === 'meta-title' || action.generatorId === 'faq') && !params.query) {
        if (!params.page || !run.start || !run.end) continue; // no grounding possible
        params.query = await lookupQuery(run.start, run.end, params.page);
        if (!params.query) continue; // never generate title/FAQ drafts without a real grounding query
      }
      const classification = classify({ source: run.agentId, generatorId: action.generatorId });
      const { bucket, category } = classification;
      const goalAlignment = pickBestGoalAlignment(activeGoals, { page: params.page, reason: f.whyItMatters, tag: action.label, category });
      const item = {
        id: f.id, source: run.agentId,
        agentName: run.agentId === 'geo-audit' ? 'GEO Audit' : (catByAgent.get(run.agentId)?.name || run.agentId),
        tag: action.label, generatorId: action.generatorId,
        reason: f.whyItMatters, params, priority: f.priority, expectedImpact: f.expectedImpact,
        bucket, category,
        blockedReason,
        goalId: goalAlignment?.goalId ?? null,
        goalAlignment: goalAlignment ? { level: goalAlignment.level, rationale: goalAlignment.rationale } : null,
      };
      items.push(item);
      if (isDefaultBucketClassification(classification)) {
        const { situation, evidence } = buildDefaultBucketSituation({
          agentId: run.agentId, generatorId: action.generatorId, whyItMatters: f.whyItMatters, label: action.label,
        });
        defaultBucketCandidates.push({ item, situation, evidence });
      }
    }
  }
  if (unassertedFindings.length) {
    console.info(`[recommendations] site ${siteId}: ${unassertedFindings.length} findings withheld — detector could not prove the defect (refuted/unverifiable)`);
  }
  if (evidenceOnlyFindings.length) {
    const byAgent = evidenceOnlyFindings.reduce((acc, e) => { acc[e.agentId] = (acc[e.agentId] || 0) + 1; return acc; }, {});
    console.info(`[recommendations] site ${siteId}: ${evidenceOnlyFindings.length} evidence-only findings not surfaced as recommendations —`,
      Object.entries(byAgent).map(([a, n]) => `${a}:${n}`).join(' '));
  }
  // Feature-flagged (site.decision_engine_default_bucket_enabled, default
  // OFF) and a no-op whenever there are no DEFAULT-bucket candidates — see
  // default-bucket-decision.js. With the flag off this returns `items`
  // unchanged, same array reference, zero decide() calls.
  const finalItems = await applyDefaultBucketDecisions(siteId, items, defaultBucketCandidates, { site: loadedSite });
  return { items: finalItems, lastAnalyzedAt, detectedKeys, agentCheckedKeys, linkCrawlCheckedKeys, batchRotatedAgentIds, degradedAgentIds, droppedRecommendations, evidenceOnlyFindings, unassertedFindings };
}
