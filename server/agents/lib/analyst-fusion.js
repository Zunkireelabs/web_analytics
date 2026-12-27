import { knownDomain, hostnameOf } from './site-domain.js';
import { loadDeclines } from './decline-detection.js';
import { buildGrowthOpportunities } from './growth-opportunities.js';
import { getRecentPageInsights } from '../../store/data-analyst.js';
import { checkAnalystFreshness, gate as freshnessGate } from './analyst-freshness.js';
import { loadVerifiedCapabilities, mapPageToProduct, describeMapping, topQueryForPage } from './analyst-product-mapping.js';
import { getSearchDemandProvider } from '../../providers/search-demand/registry.js';
import { scoreConclusion, dedupeConclusions } from './analyst-scoring.js';
import { upsertAnalystEvidence } from '../../store/analyst-evidence.js';
import { findOpenRecommendation, insertRecommendation, corroborateRecommendation } from '../../store/recommendations.js';
import { recommendationPageKey } from './recommendation-coordinator.js';
import { isWorsening, anomalyIsWorsening } from '../../lib/metric-direction.js';
import { riskTierForGenerator } from './risk-tiers.js';
import { impactFromPriority } from './findings.js';
import { createRecommendationGates } from './recommendation-gates.js';
import { opportunityDraftEligibility } from './analyst-seo-mapping.js';
import { getSiteById } from '../../store/read.js';
import { listActiveGoals } from '../../store/site-goals.js';
import { pickBestGoalAlignment } from './goal-alignment.js';
import { claimForItem } from './work-claims.js';
import { isLeadingIndicatorsEnabled } from './leading-indicators.js';
import { loadForecastSkill, annotateForecastSkill, forecastCountsAsEvidence } from './analyst-forecast-skill.js';
import { loadTrackRecord, applyTrackRecord } from './analyst-track-record.js';

// THE EVIDENCE-FUSION ENGINE.
//
// Every prior Analyst path (analyst-seo-mapping.js's syncAnalystInsightsToActionCenter,
// syncGrowthOpportunitiesToActionCenter) turns ONE signal into ONE
// recommendation: one insight row, or one growth-opportunities.js item,
// mapped straight to a generator. That is precisely the failure mode the
// request behind this file calls out — "do not create recommendations
// simply because an anomaly exists". A page can be flagged by an anomaly,
// erode in position, lose impressions, AND be predicted to keep declining —
// four independent signals about the same page — and the old paths would
// have created up to four separate, uncorroborated recommendations (or,
// since findOpenRecommendation merges by exact generatorId, silently
// dropped three of them) instead of one conclusion that says "this is
// strongly corroborated."
//
// This module does not replace those two sync functions or their generator
// choices — it reuses decline-detection.js, growth-opportunities.js,
// opportunityDraftEligibility, riskTierForGenerator, createRecommendationGates
// and insertRecommendation exactly as they already work. What is new is the
// layer ABOVE them: group every real signal by subject, count how many
// independent families agree, gate on freshness, attach a product mapping
// and an (always-marked) external-demand check, write the whole fused
// conclusion to analyst_evidence (migration 141) for audit, and only THEN —
// for conclusions that clear the evidence bar — create or reuse a
// recommendation through the existing, unchanged Action Center pipeline.
//
// A conclusion that does NOT clear the bar is stored with verdict='monitor'
// (real signal, insufficient corroboration) or 'insufficient' and creates NO
// recommendation at all. That is the intended, correct output on a quiet
// night — see the module doc on auto-remediation.js's ANALYST_MAX for why an
// empty analyst lane is the system working, not underperforming.

// Below this many independent corroborating signal families, a decline
// conclusion is real but not yet actionable — recorded as 'monitor'. Two
// families is the minimum the request's own example describes ("position
// deteriorated + impressions weakening + anomaly + forecast" = four; a
// single anomaly alone must never reach 'act').
export const MIN_CORROBORATION_TO_ACT = 2;

function pushIf(list, cond, item) { if (cond) list.push(item); return cond; }

// Groups a declining page's decline-detection reasons (already
// threshold-cleared: position erosion >=1.5 places, impressions >=25% below
// trend, CTR decay >=30%) into named signal families, then adds whatever the
// nightly insight pipeline separately found for the SAME page in the SAME
// direction. Three decline-detection reasons plus three insight types is a
// ceiling of six independent families — matches the request's own example
// almost exactly (position + impressions + anomaly + forecast = 4).
// Exported for testing (analyst-fusion.test.js) — the pure signal-grouping
// logic scenarios 1 and 4 of the acceptance test exercise directly, with no
// database involved.
export function familiesForDecliningPage(decline, pageInsights) {
  const signals = [];
  const families = new Set();

  for (const reason of decline.reasons) {
    if (reason.startsWith('position')) { families.add('position-erosion'); signals.push({ family: 'position-erosion', source: 'gsc_query_page', detail: reason }); }
    else if (reason.startsWith('impressions')) { families.add('impressions-decline'); signals.push({ family: 'impressions-decline', source: 'gsc_query_page', detail: reason }); }
    else if (reason.startsWith('CTR')) { families.add('ctr-decay'); signals.push({ family: 'ctr-decay', source: 'gsc_query_page', detail: reason }); }
  }

  let forecastConfidence = null;
  // Forecasts whose accuracy is not proven (analyst-forecast-skill.js) are kept OUT of the families and the signal list: a
  // prediction that has not beaten "repeat last fortnight" must not be one of the two signals that tip a page to 'act'.
  // Returned separately so the run can say what it held back; not in `signals`, whose length is quoted in the narrative.
  const withheldForecasts = [];
  // The single strongest root-cause contributor across every decline signal
  // on this page (2026-09 Data Analyst audit finding — the Python Root Cause
  // Analysis Engine's own output was computed but never read on the Node
  // side). Picked by sharePct across whichever of this page's insights carry
  // one; root_cause.py only ever attaches this to anomaly/trend_shift
  // insights (its own TRIGGER_INSIGHT_TYPES), so it stays null whenever none
  // of them do — never guessed at.
  let topRootCause = null;
  for (const insight of pageInsights) {
    const e = insight.evidence || {};
    // the metric's own direction decides (lib/metric-direction.js): a RISING position is a decline
    const isDeclineSignal =
      (insight.insight_type === 'anomaly' && anomalyIsWorsening(insight.metric_key, e.direction)) ||
      insight.insight_type === 'forecast_risk' ||
      insight.insight_type === 'content_decay' || // three weeks down in a row and down on the month: an observed decline, its own family
      (insight.insight_type === 'trend_shift' && isWorsening(insight.metric_key, e.pct_change));
    if (!isDeclineSignal) continue;
    if (!forecastCountsAsEvidence(insight)) {
      withheldForecasts.push({ page: insight.page, metricKey: insight.metric_key, skill: insight.forecastSkill || 'unproven', reason: insight.forecastSkillReason || 'forecast skill not assessed' });
      continue;
    }
    families.add(insight.insight_type);
    signals.push({
      family: insight.insight_type, source: 'insights', metricKey: insight.metric_key,
      detail: insight.insight_type === 'forecast_risk'
        ? (e.projection_basis === 'decline_threshold_of_the_model_label'
          // a threshold, not a point forecast: "projected change -20%" would overstate what the model said
          ? `forecast warns of a decline (confidence ${e.confidence?.toFixed?.(2) ?? 'n/a'}, at least ${Math.round(Math.abs(e.decline_threshold_pct ?? e.pct_projected_change ?? 0))}% below the recent average)`
          : `forecast projects continued decline (confidence ${e.confidence?.toFixed?.(2) ?? 'n/a'}, ${Math.round(e.pct_projected_change || 0)}% projected change)`)
        : insight.insight_type === 'anomaly'
          ? `anomaly detected (${e.method}, score ${e.score?.toFixed?.(2) ?? e.score})`
          : insight.insight_type === 'content_decay'
            ? `declined ${e.consecutive_weeks ?? 3} weeks in a row${typeof e.mom_pct_change === 'number' ? ` and ${Math.round(e.mom_pct_change)}% month on month` : ''}`
            : `${Math.round(e.pct_change)}% trend shift`,
      periodStart: insight.period_start,
    });
    if (insight.insight_type === 'forecast_risk' && typeof e.confidence === 'number') {
      forecastConfidence = forecastConfidence == null ? e.confidence : Math.max(forecastConfidence, e.confidence);
    }
    if (insight.topRootCause?.sharePct != null && (topRootCause == null || insight.topRootCause.sharePct > topRootCause.sharePct)) {
      topRootCause = insight.topRootCause;
    }
  }

  return { families, signals, forecastConfidence, topRootCause, withheldForecasts };
}

export function generatorForDecliningPage(decline, page) {
  // Same ordering logic as analyst-seo-mapping.js's generatorForDecliningPage
  // (position -> answer-the-query, CTR -> presentation, else -> coverage),
  // applied here to the fused, multi-signal decline rather than one raw
  // insight — kept in sync deliberately rather than imported, since the two
  // read different inputs (one insight vs. one decline-detection result).
  if (decline.reasons.some((r) => r.startsWith('position'))) return { generatorId: 'qa-content', params: { page } };
  if (decline.reasons.some((r) => r.startsWith('CTR'))) return { generatorId: 'meta-title', params: { page } };
  return { generatorId: 'expand-content', params: { page } };
}

// Generators that cannot run without the search query they write for (each throws 'query is required'). An action for one of
// them gets the page's own top Search Console query; with none on record the action is dropped (the conclusion stays a
// finding) instead of queueing work that can only fail.
export const QUERY_REQUIRED_GENERATORS = new Set(['meta-title', 'direct-answer']);
export async function withRequiredQuery(siteId, action, knownQueries = [], lookup = topQueryForPage) {
  if (!action || !QUERY_REQUIRED_GENERATORS.has(action.generatorId) || action.params?.query) return action;
  const query = await lookup(siteId, action.params?.page, knownQueries);
  return query ? { ...action, params: { ...action.params, query } } : null;
}

// Exported for testing (analyst-fusion.test.js) — same reasoning as
// familiesForDecliningPage/generatorForDecliningPage above: pure, no
// database, directly exercisable.
export function buildNarrative({ page, decline, families, signals, forecastConfidence, topRootCause, mapping, mappingText, verdict, direction, action }) {
  const changeDetail = decline.reasons.join('; ');
  const forecastSignal = signals.find((s) => s.family === 'forecast_risk');
  // Independently-ranked, not a sole-cause claim — root_cause.py's own module
  // doc is explicit shares "are not expected to sum to 100%". Appended to
  // `why`, never folded into `cause` (which stays the product-mapping text)
  // or presented as more certain than the evidence actually supports.
  const rootCauseClause = topRootCause
    ? ` The largest independently-ranked contributor is ${topRootCause.dimensionType} "${topRootCause.dimensionValue}" (~${Math.round(topRootCause.sharePct)}% of the site-level baseline change) — evaluated independently of other dimensions, not necessarily the sole cause.`
    : '';
  return {
    observed: `${page} shows: ${changeDetail}.`,
    changed: `${signals.length} independent signal(s) across ${families.size} families moved together on this page in the same direction.`,
    predicted: forecastSignal
      ? `The forecast engine projects the decline to continue (${forecastSignal.detail}).`
      : 'No forecast signal is available for this page; the prediction rests on the measured trend alone.',
    why: `${families.size} independent evidence families corroborate the same conclusion` +
      (forecastConfidence != null ? `, including a forecast at ${(forecastConfidence * 100).toFixed(0)}% confidence` : '') + '.' + rootCauseClause,
    cause: mappingText,
    opportunity: `Impressions already lost: ${decline.impressionsLost}. Impressions at risk if the trend continues: ${decline.impressionsAtRisk}.`,
    action: action ? `${action.generatorId} on ${page}` : 'Monitor — evidence is real but not yet corroborated enough to act autonomously.',
    surface: page,
    measurement: `Re-measure this page's impressions, clicks, average position and CTR for the affected queries ~31 days after the fix ships (fix-impact.js's existing measurement window).`,
  };
}

async function fuseDecliningPages(site, { declines, pageInsights, capabilities, freshness, provider }) {
  const conclusions = [];
  for (const [page, decline] of declines) {
    const primaryDomain = knownDomain(site);
    if (primaryDomain && hostnameOf(page) !== primaryDomain) continue;

    const pageInsightsHere = pageInsights.filter((i) => i.page === page);
    const { families, signals, forecastConfidence, topRootCause } = familiesForDecliningPage(decline, pageInsightsHere);
    const corroboration = families.size;

    const mapping = await mapPageToProduct(site.id, page, capabilities);
    const mappingText = describeMapping(mapping, page);
    const demand = await provider.fetchDemand(page).catch(() => ({ available: false, note: 'provider call failed' }));

    const baseConfidence = Math.min(1, corroboration / 4) * (forecastConfidence != null ? 0.6 + 0.4 * forecastConfidence : 1);
    const confidence = Math.round(baseConfidence * freshness.confidenceMultiplier * 1000) / 1000;

    const clearsEvidenceBar = corroboration >= MIN_CORROBORATION_TO_ACT;
    const gate = freshnessGate(freshness);
    const verdict = !clearsEvidenceBar ? 'monitor' : (gate.allowAutonomous ? 'act' : 'monitor');

    const action = verdict === 'act' ? await withRequiredQuery(site.id, generatorForDecliningPage(decline, page), mapping.topQueries) : null;
    const impact = decline.impressionsLost + Math.round(decline.impressionsAtRisk * 0.5);
    const urgent = decline.reasons.some((r) => r.startsWith('position'));

    const findingId = `analyst-fusion:decline-risk:${page}`;
    const narrative = buildNarrative({ page, decline, families, signals, forecastConfidence, topRootCause, mapping, mappingText, verdict, direction: 'decline-risk', action });

    const conclusion = {
      subjectType: 'page', subjectKey: page, direction: 'decline-risk', page,
      corroboration, confidence, impact, urgent,
      productRelevance: mapping.relevance, feasible: true,
      generatorId: action?.generatorId || null, params: action?.params || { page },
      findingId, verdict, freshnessPresentation: gate.presentation,
      signals, productMapping: { capability: mapping.capability ? { id: mapping.capability.id, name: mapping.capability.name, category: mapping.capability.category } : null, relevance: mapping.relevance, topQueries: mapping.topQueries, surface: { kind: 'expand-existing-page', page } },
      externalDemand: demand, narrative, topRootCause,
    };
    const { score, factors } = scoreConclusion(conclusion);
    conclusions.push({ ...conclusion, score, scoreFactors: factors });
  }
  return conclusions;
}

// Early-warning lane. Same conclusion shape and the same corroboration bar
// as measured declines: a page's leading families plus any live insight
// families must reach MIN_CORROBORATION_TO_ACT, so one leading indicator
// alone can only ever be 'monitor'. Output goes through shipConclusion like
// everything else, so safe results auto-ship via existing rails.
async function fuseLeadingIndicators(site, { leading, pageInsights, capabilities, freshness }) {
  const conclusions = [];
  const primaryDomain = knownDomain(site);
  for (const [page, warning] of leading) {
    if (primaryDomain && hostnameOf(page) !== primaryDomain) continue;

    // Independent corroboration from the Python pipeline counts too.
    const { families: insightFamilies, signals: insightSignals } = familiesForDecliningPage({ reasons: [] }, pageInsights.filter((i) => i.page === page));
    const families = new Set([...warning.families, ...insightFamilies]);
    const signals = [...warning.signals, ...insightSignals];
    const corroboration = families.size;

    const mapping = await mapPageToProduct(site.id, page, capabilities);
    const mappingText = describeMapping(mapping, page);
    const confidence = Math.round(Math.min(1, corroboration / 4) * freshness.confidenceMultiplier * 1000) / 1000;
    const gate = freshnessGate(freshness);
    const verdict = corroboration >= MIN_CORROBORATION_TO_ACT && gate.allowAutonomous ? 'act' : 'monitor';

    // CTR-shaped warnings are a presentation problem; anything else is
    // coverage. Position drift is deliberately not routed to qa-content here —
    // that needs a measured query gap this lane does not have.
    const ctrShaped = warning.families.includes('ctr-decay-leading');
    const action = verdict === 'act'
      ? await withRequiredQuery(site.id, { generatorId: ctrShaped ? 'meta-title' : 'expand-content', params: { page } }, mapping.topQueries)
      : null;

    const findingId = `analyst-fusion:early-warning:${page}`;
    const conclusion = {
      subjectType: 'page', subjectKey: page, direction: 'early-warning', page,
      corroboration, confidence, impact: Math.round(warning.impressionsAtRisk * 0.25), urgent: false,
      productRelevance: mapping.relevance, feasible: true,
      generatorId: action?.generatorId || null, params: action?.params || { page },
      findingId, verdict, freshnessPresentation: gate.presentation,
      signals,
      productMapping: { capability: mapping.capability ? { id: mapping.capability.id, name: mapping.capability.name, category: mapping.capability.category } : null, relevance: mapping.relevance, topQueries: mapping.topQueries, surface: { kind: 'expand-existing-page', page } },
      externalDemand: { available: false, note: 'not queried for early warnings' },
      narrative: {
        observed: `${page} is not declining yet, but shows ${signals.length} early-warning pattern(s): ${warning.reasons.join('; ')}.`,
        changed: `${families.size} independent family(ies) of leading signal.`,
        predicted: 'A pattern that usually precedes a measured decline — a suspicion, not a forecast.',
        why: verdict === 'act' ? 'Independent signals agree, which clears the corroboration bar.' : 'One family alone does not clear the corroboration bar, so this is monitored only.',
        cause: mappingText,
        opportunity: `Impressions currently at stake: ${warning.impressionsAtRisk}.`,
        action: action ? `${action.generatorId} on ${page}` : 'Monitor.',
        surface: page,
        measurement: "Re-measure this page's impressions, clicks, position and CTR ~31 days after any fix ships.",
      },
      topRootCause: null,
    };
    const { score, factors } = scoreConclusion(conclusion);
    conclusions.push({ ...conclusion, score, scoreFactors: factors });
  }
  return conclusions;
}

async function fuseGrowthOpportunities(site, { opportunities, pageInsights, capabilities, freshness, provider }) {
  const conclusions = [];
  for (const opp of opportunities) {
    // content-gap has its own, richer approval path (LLM relevance
    // classification + real existing-page check) that already runs at
    // approval time via createActionCenterRecommendationForGap /
    // qualifyAndShipContentGaps — fusing it here would duplicate that
    // judgment with a cheaper one. ai-visibility is never produced
    // (growth-opportunities.js's own doc comment — no per-page attribution
    // exists yet).
    if (opp.type === 'content-gap' || opp.type === 'ai-visibility') continue;

    const eligibility = opportunityDraftEligibility(site, opp);
    if (!eligibility) continue; // wrong domain, or no page — same scoping every other path uses

    const pageInsightsHere = opp.page ? pageInsights.filter((i) => i.page === opp.page) : [];
    const positiveCorroboration = pageInsightsHere.some((i) => {
      const e = i.evidence || {};
      return (i.insight_type === 'anomaly' && e.direction === 'high')
        || (i.insight_type === 'trend_shift' && typeof e.pct_change === 'number' && e.pct_change > 0);
    });
    // The opportunity itself is real, threshold-cleared evidence
    // (growth-opportunities.js's MIN_IMPRESSIONS/CTR-ratio/click-drop
    // thresholds) — that is corroboration family #1 on its own. A second,
    // independent nightly-insight signal in the same direction raises it to
    // 2, which is the bar this fusion pass applies uniformly across both
    // directions.
    const corroboration = 1 + (positiveCorroboration ? 1 : 0);

    const mapping = opp.page ? await mapPageToProduct(site.id, opp.page, capabilities) : { capability: null, relevance: 'unmapped', topQueries: [] };
    const mappingText = opp.page ? describeMapping(mapping, opp.page) : 'No existing page to map — this is a net-new coverage opportunity.';
    const demand = await provider.fetchDemand(opp.query || opp.page || '').catch(() => ({ available: false, note: 'provider call failed' }));

    const severityBase = { high: 0.75, medium: 0.55, low: 0.35 }[opp.severity] ?? 0.45;
    const confidence = Math.round(Math.min(1, severityBase + 0.1 * (corroboration - 1)) * freshness.confidenceMultiplier * 1000) / 1000;

    const gate = freshnessGate(freshness);
    // Growth opportunities are lower-risk to surface than a decline-risk
    // autonomous edit — they EXPAND a page rather than diagnosing a fault —
    // so the evidence bar is the opportunity's own real threshold (already
    // corroboration>=1) rather than requiring a second family, but they are
    // still subject to the same freshness gate: a stale pipeline must not
    // autonomously ship an "opportunity" computed over dead data either.
    const verdict = gate.allowAutonomous ? 'act' : 'monitor';

    const findingId = eligibility.findingId.startsWith('growth-opportunity:') ? eligibility.findingId : `growth-opportunity:${opp.type}:${opp.page}:${opp.query || ''}`;
    const narrative = {
      observed: opp.reason,
      changed: opp.trend ? `Clicks moved from ${opp.trend.priorClicks} to ${opp.trend.recentClicks} (${opp.trend.dropPct}%).` : `${opp.impressions} impressions at position #${opp.avgPosition?.toFixed?.(1) ?? opp.avgPosition}.`,
      predicted: 'Continued or accelerated capture of this demand if the recommended surface change ships.',
      why: `${corroboration} corroborating signal(s): the opportunity's own real GSC thresholds` + (positiveCorroboration ? ' plus a matching positive nightly insight on the same page.' : '.'),
      cause: mappingText,
      opportunity: `Estimated opportunity size: ${opp.opportunityScore}.`,
      action: opp.recommendedAction,
      surface: opp.page || opp.query,
      measurement: 'Re-measure impressions, clicks, CTR and average position for the affected query/page ~31 days after the fix ships.',
    };

    const conclusion = {
      subjectType: opp.page ? 'page' : 'query-cluster', subjectKey: opp.page || opp.query, direction: 'growth-opportunity',
      page: opp.page, corroboration, confidence, impact: opp.opportunityScore || 0, urgent: opp.severity === 'high',
      productRelevance: mapping.relevance, feasible: true,
      generatorId: eligibility.generatorId, params: eligibility.params,
      findingId, verdict, freshnessPresentation: gate.presentation,
      signals: [{ family: 'growth-opportunity', source: 'gsc_query_page', detail: opp.reason }, ...(positiveCorroboration ? [{ family: 'positive-insight', source: 'insights', detail: 'matching positive anomaly/trend on the same page' }] : [])],
      productMapping: { capability: mapping.capability ? { id: mapping.capability.id, name: mapping.capability.name, category: mapping.capability.category } : null, relevance: mapping.relevance, topQueries: mapping.topQueries, surface: { kind: opp.page ? 'expand-existing-page' : 'new-landing-page', page: opp.page || null } },
      externalDemand: demand, narrative,
    };
    const { score, factors } = scoreConclusion(conclusion);
    conclusions.push({ ...conclusion, score, scoreFactors: factors });
  }
  return conclusions;
}

// Turns an 'act' conclusion into a real Action Center recommendation via the
// EXACT SAME insert path every other Analyst sync uses — findOpenRecommendation
// for idempotency, createRecommendationGates for the same repo/component/
// soft-404 checks, riskTierForGenerator for the same tier assignment,
// insertRecommendation for the same row shape. Nothing about how a
// recommendation ships is reinvented here.
// `activeGoals`: the site's own site_goals rows (Stage 1 of the Business
// Goals plan) — passed in rather than fetched here so runAnalystFusion pays
// for the lookup once per run, same "fetched once, not per-item" discipline
// recommendations.js's own buildRecommendations already uses. Analyst
// recommendations wrote to the SAME `recommendations` table every other
// agent's findings do but never carried goal_id/goal_alignment at all (2026-09
// Data Analyst audit finding) — this makes them visible to the exact same
// goal-driven prioritization every other recommendation already gets, using
// the identical evaluator, never a second/different one.
export async function shipConclusion(siteId, gates, conclusion, activeGoals = []) {
  const page = recommendationPageKey({ generatorId: conclusion.generatorId, params: conclusion.params });
  const existing = await findOpenRecommendation(siteId, page, conclusion.generatorId);
  if (existing) {
    // Same issue already open: record this conclusion as corroboration on it rather than dropping the evidence.
    await corroborateRecommendation(existing.id, { findingId: conclusion.findingId, agentId: 'analyst-fusion' })
      .catch((err) => console.error(`[analyst-fusion] could not corroborate recommendation ${existing.id}:`, err.message));
    return { recommendationId: existing.id, created: false, corroborated: true };
  }

  const gateResult = await gates.evaluate(conclusion.generatorId, conclusion.params).catch(() => ({ drop: null, blockedReason: null }));
  // The page already shows an FAQ: the same need is met with new page content, not dropped.
  if (gateResult.drop === 'page-already-shows-faq' || gateResult.drop === 'qa-is-page-content') return shipConclusion(siteId, gates, { ...conclusion, generatorId: 'expand-content' }, activeGoals);
  if (gateResult.drop) return { recommendationId: null, created: false, dropped: true };

  // Claim the page/topic before creating anything (migration 180). Fusion
  // reaches here having already corroborated its signal, so losing the claim
  // means another producer is working the same page — not that the
  // conclusion was wrong. The caller persists every conclusion to
  // analyst_evidence regardless of what happens here, so declining to create
  // a second recommendation loses nothing from the audit trail.
  const claim = await claimForItem(siteId, conclusion, 'analyst-fusion');
  if (!claim.ok) {
    return { recommendationId: null, created: false, dropped: true, claimedBy: claim.heldBy?.producer ?? null };
  }

  const goalAlignment = pickBestGoalAlignment(activeGoals, {
    page: conclusion.page, reason: conclusion.narrative?.why || conclusion.narrative?.observed, tag: conclusion.direction, category: null,
  });

  const predicted = conclusion.direction === 'decline-risk';
  const rec = await insertRecommendation(siteId, {
    page, recommendationType: conclusion.generatorId,
    issue: `${conclusion.direction === 'decline-risk' ? 'Predicted/observed decline' : 'Growth opportunity'} on ${page} — ${conclusion.corroboration} corroborating signal(s)`,
    reason: [conclusion.narrative.observed, conclusion.narrative.why, conclusion.narrative.cause, `Do now: ${conclusion.narrative.action}.`, `Measure: ${conclusion.narrative.measurement}`].filter(Boolean).join(' '),
    params: conclusion.params,
    findingId: conclusion.findingId,
    detectingAgent: 'analyst-fusion',
    priority: conclusion.direction === 'decline-risk' ? (conclusion.urgent ? 'high' : 'medium') : (conclusion.urgent ? 'high' : 'medium'),
    riskTier: gateResult.blockedReason ? 'manual' : riskTierForGenerator(conclusion.generatorId),
    blockedReason: gateResult.blockedReason,
    confidence: conclusion.confidence,
    expectedImpact: { label: impactFromPriority(predicted ? 'medium' : 'high'), basis: 'estimate', value: null },
    goalId: goalAlignment?.goalId ?? null,
    goalAlignment: goalAlignment ? { level: goalAlignment.level, rationale: goalAlignment.rationale } : null,
  });
  return { recommendationId: rec.id, created: true, blocked: !!gateResult.blockedReason };
}

/**
 * The nightly fused-conclusion pass for one site — combines decline-risk and
 * growth-opportunity signals, scores/dedupes them, gates on freshness,
 * persists every conclusion to analyst_evidence (audit trail even for
 * 'monitor'/'insufficient' verdicts), and ships 'act' verdicts as real
 * Action Center recommendations through the existing pipeline.
 *
 * Never throws to the caller for a single site's normal operation — a
 * missing GSC history or a Python-service hiccup produces a smaller (or
 * empty) result, never a crashed run, matching every other Analyst sync
 * function's posture.
 */
export async function runAnalystFusion(siteId, { site: siteArg, appDataOnly = false } = {}) {
  const site = siteArg || await getSiteById(siteId);
  if (!site) return { conclusions: [], created: 0, monitored: 0, freshness: null };

  const freshness = await checkAnalystFreshness(siteId);

  const [{ declines, leading, siteWide }, rawPageInsights, capabilities, growth, activeGoals, forecastSkill] = await Promise.all([
    loadDeclines(siteId, { timezone: site.timezone || 'UTC' }).catch(() => ({ declines: new Map(), leading: new Map(), siteWide: null })),
    getRecentPageInsights(siteId).catch(() => []),
    loadVerifiedCapabilities(siteId).catch(() => []),
    buildGrowthOpportunities(siteId).catch(() => ({ opportunities: [] })),
    // Fetched once per run, not per conclusion — a site with no active goals
    // (the common case today) pays one empty-result query and every
    // conclusion below gets goalId/goalAlignment: null, unchanged from
    // before this feature existed. Same discipline recommendations.js's own
    // buildRecommendations already uses.
    listActiveGoals(siteId).catch(() => []),
    // Each metric's forecast skill (does it beat the same-weekday baseline?), read once per run. Never throws.
    loadForecastSkill(siteId),
  ]);
  // The Data Analyst's own signals (insights, forecasts, anomalies) are left out when its inputs are stale: an old signal must not corroborate today's conclusion. What remains
  // is built from the app's own Search Console data, which is current (see analyst-freshness.js).
  // appDataOnly: the caller says the Data Analyst's findings are unconfirmed today (the findings gate), so none of its signals may be used.
  const pageInsights = (appDataOnly || freshness.analystInputsStale) ? [] : annotateForecastSkill(rawPageInsights, forecastSkill);

  const provider = getSearchDemandProvider();

  const [declineConclusions, growthConclusions, leadingConclusions] = await Promise.all([
    fuseDecliningPages(site, { declines, pageInsights, capabilities, freshness, provider }),
    fuseGrowthOpportunities(site, { opportunities: growth.opportunities, pageInsights, capabilities, freshness, provider }),
    // The third lane: pages not yet declining that show an early-warning
    // pattern. Flagged, because it is the one lane that acts on something
    // that has not happened yet.
    isLeadingIndicatorsEnabled()
      ? fuseLeadingIndicators(site, { leading: leading || new Map(), pageInsights, capabilities, freshness })
      : Promise.resolve([]),
  ]);

  // A page is in `declines` or in `leading`, never both (decline-detection
  // routes it to exactly one), so no page produces both a measured decline
  // and an early warning.
  // This client's own record of which kinds of fix have really improved its clicks re-ranks what already cleared the evidence bar
  // (analyst-track-record.js). It never decides whether to act, and it is read for this site only.
  const trackRecord = await loadTrackRecord(siteId);
  const deduped = dedupeConclusions(applyTrackRecord([...declineConclusions, ...growthConclusions, ...leadingConclusions], trackRecord));

  const gates = createRecommendationGates(siteId, site);
  let created = 0;
  let monitored = 0;
  const results = [];

  for (const conclusion of deduped) {
    let recommendationId = null;
    if (conclusion.verdict === 'act') {
      const shipResult = await shipConclusion(siteId, gates, conclusion, activeGoals);
      recommendationId = shipResult.recommendationId;
      if (shipResult.created) created++;
    } else {
      monitored++;
    }

    await upsertAnalystEvidence(siteId, {
      subjectType: conclusion.subjectType, subjectKey: conclusion.subjectKey, direction: conclusion.direction,
      verdict: conclusion.verdict, corroboration: conclusion.corroboration, confidence: conclusion.confidence,
      score: conclusion.score, scoreFactors: conclusion.scoreFactors, signals: conclusion.signals,
      freshness: { verdict: freshness.verdict, presentation: conclusion.freshnessPresentation, sources: freshness.sources },
      narrative: conclusion.narrative, productMapping: conclusion.productMapping, externalDemand: conclusion.externalDemand,
      recommendationId, findingId: conclusion.findingId,
    }).catch((err) => console.warn(`[analyst-fusion] site ${siteId}: failed to persist evidence for ${conclusion.findingId}: ${err.message}`));

    results.push({ ...conclusion, recommendationId });
  }

  const heldForecasts = pageInsights.filter((i) => !forecastCountsAsEvidence(i)).length;
  if (heldForecasts) {
    console.log(`[analyst-fusion] site ${siteId}: ${heldForecasts} forecast insight(s) not counted as evidence — accuracy not proven against the same-weekday baseline${forecastSkill.available ? '' : ' (scorecard unreachable)'}.`);
  }
  if (freshness.verdict === 'stale') {
    console.warn(`[analyst-fusion] site ${siteId}: inputs are STALE — no autonomous recommendation created this run; every conclusion recorded as 'monitor'. ${freshnessGate(freshness).reason}`);
  }
  console.log(`[analyst-fusion] site ${siteId}: ${deduped.length} conclusion(s) fused (${declineConclusions.length} decline-risk, ${growthConclusions.length} growth-opportunity) — ${created} created, ${monitored} monitored. Freshness: ${freshness.verdict}.`);

  return { conclusions: results, created, monitored, freshness, siteWide, forecastSkill, heldForecasts };
}
