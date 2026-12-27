import { getOrCreateSite, query, resumeDueAutoRemediationPauses } from './db.js';
import { safeMessage, operatorDetail } from './lib/errors.js';
import { callDataAnalystAgent } from './lib/data-analyst-client.js';
import { findingsGateEnabled, gateForSite, loadFindingsGate } from './agents/lib/analyst-findings-gate.js';
import { ensureAnalystRegistered } from './lib/tenant-provisioning.js';
import { fetchGscForDate } from './ingest/gsc.js';
import { ingestDates, summarizeIngest } from './ingest/isolate.js';
import { recordIngestRun } from './store/ingest-runs.js';
import { recordPipelineOutcome } from './store/pipeline-health.js';
import { fetchGa4ForDate } from './ingest/ga4.js';
import { backfillGa4Pages } from './lib/ga4-pages-backfill.js';
import { fetchCompetitorRankings } from './ingest/competitors.js';
import { competitorProviderConfigured } from './ingest/competitor-providers/index.js';
import { upsertGsc, upsertGa4, saveNarrative, saveCompetitorRankings, saveHealthScoreSnapshot, recordIntegrationCheck } from './store/upsert.js';
import { getDay, getNarrative, getSiteById, listSites, getCompetitorRankingDates, getHealthScoreOnOrBefore } from './store/read.js';
import { generateNarrative } from './report/narrative.js';
import { trackedSend } from './store/email-deliveries.js';
import { retryDueEmails } from './report/email-retry.js';
import { isNotificationSuppressed } from './lib/notification-suppression.js';
import { sendDailyEmail, sendNotificationEmail, sendStaffShipStallEmail, sendStaffDeliveryAlertEmail } from './report/email.js';
import { runWeeklyDocReport } from './report/weekly-doc.js';
import { runExecutiveDocReport } from './report/executive-doc.js';
import { runMonthlyDocReport } from './report/monthly-doc.js';
import { isGoogleAuthError } from './integrations/google-oauth.js';
import { daysAgoInTz, dateRange, previousWeek, previousMonth, monthBounds, todayInTz } from './util/dates.js';
import { runOrchestration } from './agents/orchestrator.js';
import { runAgent } from './agents/runner.js';
import { trendRadarDue } from './agents/lib/trend-cadence.js';
import { saveAgentRun, getLatestAgentRuns } from './store/agent-runs.js';
import { meta as execReportMeta, orchestrationStatus } from './agents/executive-report.js';
import { computeCurrentHealthScore } from './agents/lib/current-health-score.js';
import { RECOMMENDATION_AGENT_IDS } from './agents/lib/insights.js';
import { detectNotificationEvents } from './notifications/detect.js';
import { notifyDesignCaptureHeld } from './notifications/design-blocked.js';
import { designCaptureNeedsPerson } from './implementers/lib/onboarding-readiness.js';
import { deliverToAllChannels } from './notifications/channels/index.js';
import { hasRecentNotification, recentFailureCauses } from './store/notifications.js';
import { buildRecommendations } from './agents/lib/recommendations.js';
import { repairSiteTemplates } from './agents/lib/template-repair.js';
import { syncFromGrounded, refreshBlockedRecommendations } from './agents/lib/recommendation-coordinator.js';
import { autoRemediateSafeRecommendations } from './agents/lib/auto-remediation.js';
import { recordAutoRemediationRun } from './store/auto-remediation-runs.js';
import { sanitizeForCustomer } from './lib/errors.js';
import { buildApprovedForToday } from './agents/lib/pick-runner.js';
import { runWorkArbiter } from './agents/lib/work-arbiter.js';
import { withJobLock, jobKeyFor } from './lib/job-lock.js';
import { rotateForToday, orderByUrgency, orderByTurn, runSiteWithDeadline, windowClosed } from './lib/site-run.js';
import { getGoogleConnection } from './store/project-google.js';

import { interceptWithLearnedRepairs } from './agents/lib/learned-repair.js';

import { syncAnalystInsightsToActionCenter, syncGrowthOpportunitiesToActionCenter, judgeOpenKeywords, refreshPendingKeywordGapObservations, qualifyAndShipContentGaps } from './agents/lib/analyst-seo-mapping.js';
import { runKeywordDemandIfDue } from './agents/lib/keyword-demand.js';
import { splitByFreshness, maxInsightAgeDays } from './lib/analyst-insight-freshness.js';
import { runAnalystFusion } from './agents/lib/analyst-fusion.js';
import { loadForecastSkill, applyForecastSkillGate } from './agents/lib/analyst-forecast-skill.js';
import { sweepAnalystOutcomes } from './agents/lib/analyst-outcome.js';
import { queuePredictedKeywords } from './agents/lib/analyst-predicted-keywords.js';
import { checkFaqOnboardingCoverage } from './agents/lib/faq-onboarding-check.js';
import { countDeliveredToday, countDraftsBySourceTodayAllSites } from './store/drafts.js';
import { countShippedFileEditsTodayAllSites } from './store/shipping-queue.js';
import { AUTONOMOUS_DRAFT_SOURCES } from './lib/autonomous-quota.js';
import { isShippable, isActiveSite, isShipCatchupOwed, checkShipStall, shouldNotifyStaffOfStall, SHIP_HOUR_LOCAL, SHIP_LOCK_JOB_NAME, GITHUB_CREDENTIAL_LOCK_JOB_NAME } from './lib/ship-window.js';
import { rateLimitKey } from './github/client.js';
import { runSitesConcurrently } from './lib/site-pool.js';
import { runDueImpactMeasurements } from './agents/lib/fix-impact.js';

import { syncWatchlist } from './agents/lib/watchlist.js';
import { discoverFromSitemaps, crawlSite, MAX_CRAWL_PAGES } from './agents/lib/site-discovery.js';
import { getSearchPerformanceRange } from './store/read.js';
import { ownDomains, filterOwnDomainPages } from './agents/lib/site-domain.js';
import { filterByScope } from './agents/lib/site-scope.js';
import { isForeignPlatformSpamUrl } from './agents/lib/index-bloat.js';
import { upsertPageInventoryBatch, getLastDiscoveryAt, markOrphanedPages, pruneStaleInventory } from './store/page-inventory.js';
import { syncSitemapIntoInventory } from './discovery/sitemap-sync.js';
import { runDueVerifications } from './agents/lib/fix-verification.js';
import { siteHasUsableDesignProfile, sitePageUrl, getDesignProfile } from './implementers/lib/design-drift.js';
import { createDesignProfileJob, getQueuedComponentTemplateJob, getLatestDesignAgentJob, DESIGN_PROFILE_JOB_KEY, createConsistencyScanJob, CONSISTENCY_SCAN_JOB_KEY } from './store/execution-jobs.js';
import { ensureSitemapRegistered } from './ingest/sitemap-register.js';

// Daily-cadence agents only. competitor-intelligence, authority, and
// ai-recommendation are all throttled (see runAgentIfDue below — real
// competitor movement and backlink profiles move too slowly to justify
// daily/weekly cost, and daily would multiply real DataForSEO spend for no
// real signal gain). ai-recommendation defaults to the same monthly
// throttle but can opt into a weekly one instead via AI_RECOMMENDATION_CADENCE
// (see runAiRecommendationIfDue below) — it's still excluded from
// DAILY_AGENT_IDS either way, since even its fastest opt-in cadence is
// weekly, never daily. content-gap runs weekly (via executive-report's
// requires, see executive-report.js's WEEKLY_ONLY_AGENT_ID — real
// content-completeness gaps don't meaningfully shift day to day).
// growth-queries also runs weekly, on its own dedicated gate
// (runGrowthQueryDiscoveryIfDue below, same weekly-gate shape as
// runGeoAuditIfDue) — real GSC query movement and page coverage don't shift
// meaningfully day to day either, and its own LLM/page-fetch cost multiplies
// with frequency the same way competitor/authority checks do. A new agent
// added to RECOMMENDATION_AGENT_IDS (agents/lib/insights.js) lands here in
// DAILY_AGENT_IDS automatically unless it's added to THROTTLED_AGENT_IDS
// below or given its own WEEKLY_ONLY_AGENT_ID-style exclusion — pick the
// cadence deliberately, don't leave it to default.
//
// font-consistency and visual-quality were both throttled here until
// 2026-09-03 (monthly and weekly respectively), on a cost argument that
// turned out to be measuring the wrong thing. What the throttle actually
// bought was four runs of each, ever, on the only real site — and all eight
// of them errored, which nothing noticed for a month precisely BECAUSE a
// monthly agent failing looks identical to a monthly agent not being due.
// A design regression is also not a slow-moving signal the way a backlink
// profile is: it lands in one deploy and is visible to every visitor from
// that moment. Both are daily now, and the real per-run cost is bounded
// where it belongs — in each agent's own page batch size — rather than by
// starving the agent of runs.
const THROTTLED_AGENT_IDS = new Set(['competitor-intelligence', 'authority', 'ai-recommendation', 'trend-radar']);
const WEEKLY_ONLY_AGENT_IDS = new Set(['content-gap', 'growth-queries', 'seo-sxo']);
const DAILY_AGENT_IDS = RECOMMENDATION_AGENT_IDS.filter((id) => !THROTTLED_AGENT_IDS.has(id) && !WEEKLY_ONLY_AGENT_IDS.has(id));

// Records the shared Google OAuth connection's health from organic pipeline
// outcomes (not just the on-demand "Test connection" check), so Integration
// Health reflects real job results. A success clears any prior error; a
// failure only gets recorded when it's actually auth-shaped (isGoogleAuthError)
// — a transient network blip or rate limit shouldn't read as "connection broken."
// site_id is null (this connection is shared across all sites, not per-site).
async function noteGoogleAuthOutcome(ok, err, site) {
  // A project's own Google connection has its own health (project_google_connections.status).
  // Its failure must not flip the shared platform check to "revoked", and a project's success
  // must not clear a real platform failure.
  if (err?.projectGoogle) return;
  if (site?.id != null && await getGoogleConnection(site.id).catch(() => null)) return;
  if (ok) {
    await recordIntegrationCheck('google-oauth', null, {
      ok: true, authStatus: 'valid', errorMessage: null, recoveryAction: null,
    }).catch(() => {});
    return;
  }
  if (!isGoogleAuthError(err)) return;
  await recordIntegrationCheck('google-oauth', null, {
    ok: false, authStatus: 'revoked',
    errorMessage: err.response?.data?.error_description || err.response?.data?.error || err.message,
    recoveryAction: 'Run `npm run get-token` to re-authenticate the shared Google OAuth connection.',
  }).catch(() => {});
}

// Records the daily pipeline's own success/failure — same shared/global
// pattern as noteGoogleAuthOutcome (site_id null), so a broken automation
// run surfaces through the existing Integration Health card instead of only
// living in server logs. The platform's whole pitch is "we notice things
// and tell you" — this is that same promise applied to itself.
//
// One row PER SITE (site_id = the project) holds that project's own outcome, so a later site succeeding can no longer erase an earlier
// site's failure. The global row (site_id null) is only the aggregate System Health and the Ops Center read: it is 'error' while ANY
// project's own row is in error, and 'ok' only when none is.
const notePipelineOutcome = (ok, err, siteId = null) => recordPipelineOutcome(ok, err, siteId);

// GSC finalizes with a lag; GA4 is near real-time.
const GSC_LAG_DAYS = 3;   // freshest fully-final GSC date = today - 3
const GSC_BACKFILL = 3;   // also re-fetch the prior 3 days to catch late finalization
const GA4_FRESH_DAYS = 0; // ingest GA4 up to TODAY (partial, live) for freshness

// Ingest one explicit date for both sources (used by the manual CLI).
export async function ingestDate(site, date) {
  const gsc = await fetchGscForDate(site, date);
  await upsertGsc(site.id, gsc);
  const ga4 = await fetchGa4ForDate(site, date);
  await upsertGa4(site.id, ga4);
  return { date, gsc: gsc.totals, ga4: ga4.totals };
}

// Core per-site ingest logic — the standard window for one already-resolved
// site. Both sources are ingested across the same window (gscStart ..
// yesterday) so every recent day has aligned GSC + GA4 data. The "report
// date" is the freshest day that has FINAL GSC data (today - 3). Exported
// (not just used via runDailyJobForSite) so server/routes/clients.js can
// pull real GSC/GA4 data for a brand-new client's day-0 baseline without
// also triggering that function's narrative/email/doc side effects, which
// aren't appropriate before a client relationship is even fully set up.
export async function runDailyIngestForSite(site, { throwOnError = true } = {}) {
  const tz = site.timezone;

  const gscEnd = daysAgoInTz(tz, GSC_LAG_DAYS);                 // report date
  const gscStart = daysAgoInTz(tz, GSC_LAG_DAYS + GSC_BACKFILL);
  const ga4End = daysAgoInTz(tz, GA4_FRESH_DAYS);              // yesterday

  // Each date of each source is isolated (server/ingest/isolate.js): one failed day does not stop the other dates, and a GSC failure does
  // not stop GA4. GSC: backfill window up to today-3 (final data only).
  const gscRun = await ingestDates({
    source: 'gsc', siteId: site.id, dates: dateRange(gscStart, gscEnd),
    fetchDay: (date) => fetchGscForDate(site, date),
    writeDay: async (gsc) => {
      const out = await upsertGsc(site.id, gsc);
      console.log(`[GSC] site ${site.id} ${gsc.date}: ${gsc.totals.clicks} clicks, ${gsc.totals.impressions} impressions${out?.skipped ? ` (empty API answer, stored day kept)` : ''}${gsc.meta?.truncated?.length ? ` (row cap reached: ${gsc.meta.truncated.join(', ')})` : ''}`);
      return out;
    },
    record: recordIngestRun,
  });

  // GA4: same start, but extend through yesterday for freshness.
  const ga4Run = await ingestDates({
    source: 'ga4', siteId: site.id, dates: dateRange(gscStart, ga4End),
    fetchDay: (date) => fetchGa4ForDate(site, date),
    writeDay: async (ga4) => {
      await upsertGa4(site.id, ga4);
      console.log(`[GA4] site ${site.id} ${ga4.date ?? ''}: ${ga4.totals.users} users, ${ga4.totals.sessions} sessions`);
    },
    record: recordIngestRun,
  });

  const runs = [gscRun, ga4Run];
  const ingestErrors = runs.flatMap((r) => r.errors);
  const ingestNote = summarizeIngest(runs);
  // Callers that want the honest "could not fetch" (a brand-new client's day-0 baseline) still get a throw, but only once EVERYTHING failed.
  // The daily job passes throwOnError:false and carries the errors into its step list instead.
  if (throwOnError && runs.some((r) => r.days.length && r.failed === r.days.length)) {
    const first = ingestErrors[0];
    throw new Error(`${first.source} ${first.date}: ${first.error}`);
  }

  // Top pages history for days that predate the page list (migration 245). Returns, never throws, and does one indexed
  // query once everything is filled, so it cannot hold up or fail the ingest above.
  await backfillGa4Pages(site);

  return { site, reportDate: gscEnd, ingestErrors, ingestNote };
}

// Search Console's own screen totals for every connected project (migration 253), refreshed every few hours by cron so the
// Overview matches the Search Console screen. Failures are recorded per project and never stop the rest.
export async function runGscScreenRefreshForAllSites() {
  const { refreshScreenDaysForSite } = await import('./ingest/gsc-screen.js');
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    const r = await refreshScreenDaysForSite(site);
    if (!r.ok) console.error(`[gsc-screen] site ${site.id} "${site.name}" failed: ${r.error}`);
    results.push(r);
  }
  return results;
}

// Ingest the standard daily window for the single env-configured site.
// Preserved for CLI/backward compatibility (server/scripts/ingest.js).
export async function runDailyIngest() {
  const site = await getOrCreateSite();
  return runDailyIngestForSite(site);
}

// Runs DAILY_AGENT_IDS' daily-cadence specialist agents (11 today, per the
// constant above) fresh via the shared orchestrator, persists an
// executive-report row from that same result (same pattern as
// routes/command-center.js's refresh route — avoids a second call to
// executive-report.js re-running every daily agent again), then detects and
// delivers any notification-worthy events from what changed.
// This is what makes the Command Center's "Daily Morning Brief" and Recent
// Changes genuinely daily instead of only as fresh as the last manual
// refresh or Copilot question.
export async function runDailyAgentAnalysisForSite(site) {
  const end = daysAgoInTz(site.timezone, 0);
  const start = daysAgoInTz(site.timezone, 7);

  const result = await runOrchestration({ siteId: site.id, start, end, agentIds: DAILY_AGENT_IDS, persistSubAgentRuns: true });
  // runOrchestration never throws — it catches per agent and records each
  // one's own status — so writing a hardcoded 'ok' here meant a run in which
  // EVERY specialist agent failed persisted as a clean, empty result. This is
  // the daily path, and command-center.js:194 maps this row's status straight
  // onto what the user sees, so a total outage read as "ran clean, nothing
  // found" on the screen people actually look at. See orchestrationStatus for
  // why a sub-agent's own 'insufficient-data' deliberately does not downgrade.
  const health = orchestrationStatus(result.perAgent, DAILY_AGENT_IDS);
  await saveAgentRun({
    siteId: site.id, agentId: 'executive-report', agentVersion: execReportMeta.version,
    input: { siteId: site.id, start, end }, status: health.status,
    facts: {
      rangeStart: start, rangeEnd: end, sections: result.perAgent,
      topFindings: result.findings.slice(0, 3), findings: result.findings,
      failedAgentIds: health.failedAgentIds,
    },
    narrative: result.narrative, error: health.message, tookMs: null,
  });

  // The same score Command Center shows (every agent's latest findings, category-weighted). It was computed here from this run's own
  // findings alone, without the category weights, and written to the same daily slot: see agents/lib/current-health-score.js.
  const { score } = await computeCurrentHealthScore(site.id);
  const today = new Date().toISOString().slice(0, 10);
  await saveHealthScoreSnapshot(site.id, today, score)
    .catch((err) => console.error(`[job] site ${site.id} health score snapshot failed:`, err.message));
  const weekAgoDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const weekAgoScore = await getHealthScoreOnOrBefore(site.id, weekAgoDate);
  const trendWeek = weekAgoScore != null ? score - weekAgoScore : null;

  const events = await detectNotificationEvents(site.id, { trendWeek });
  await deliverToAllChannels(site.id, events);

  // Verify any existing-but-unstamped component templates against the live
  // site BEFORE grounding findings, so the list this run produces reflects
  // what is genuinely blocked. The design gate inside buildRecommendations is
  // pure and in-memory by design, so it can only read the stamps that already
  // exist — a template stamped later, at draft time, leaves every affected
  // recommendation showing as blocked for a full day.
  //
  // Never fatal, and never a reason to skip detection: this is an
  // opportunistic upgrade of some rows from "blocked" to "actionable".
  await repairSiteTemplates(site.id)
    .catch((err) => console.warn(`[job] site ${site.id} component-template repair failed:`, err.message));

  const recommendations = await buildRecommendations(site.id);

  // Cross-client learned repair, BEFORE anything is persisted: an issue this
  // platform has already proven it can fix — on this site or another one —
  // gets repaired into a real PR here, and never becomes an Action Center row
  // at all. Anything without proven, applicable evidence falls through
  // untouched. Fails open to today's exact behavior on any error, since a
  // learning optimization must never be able to lose a real finding.
  const grounded = await interceptWithLearnedRepairs(site.id, recommendations)
    .catch((err) => { console.error(`[job] site ${site.id} learned repair failed:`, err.message); return recommendations; });

  await syncFromGrounded(site.id, grounded)
    .catch((err) => console.error(`[job] site ${site.id} recommendation coordinator sync failed:`, err.message));

  // Deliberately does NOT ship here. THE authoritative shipping invocation is
  // runAutoRemediationForAllSites (cron.js's daily body, and its :35 catch-up
  // guard) — one call per site per day, under that site's own shipping lock.
  //
  // This function used to call autoRemediateSafeRecommendations(site.id)
  // itself, directly contradicting the comment that sat right below it. That
  // made shipping reachable from three places in a single day: here, the
  // chained site-wide run, and the :05 hourly catch-up guard, which re-enters
  // this very function while holding only the 'daily-job' lock and not the
  // shipping one — so the guard could open a second batch alongside a
  // shipping run already in progress. Detection fills the recommendations
  // table; shipping reads it. Keeping the two apart is what makes the day's
  // work land as ONE reviewable branch/commit/PR per client.

  // Deliberately the PRE-repair list, not `grounded`. A repaired item's issue
  // is still genuinely live on the site until a human merges its PR, so the
  // watchlist must keep tracking it — dropping it here would mark the problem
  // as handled before anything actually shipped.
  const groundedById = new Map(recommendations.items.map((item) => [item.id, item]));
  const watchlistSync = await syncWatchlist(site.id, result.findings, groundedById)
    .catch((err) => { console.error(`[job] site ${site.id} watchlist sync failed:`, err.message); return { added: 0, closed: 0 }; });

  return {
    ranAgentIds: result.ranAgentIds, findingsCount: result.findings.length, notificationsEmitted: events.length,
    watchlistAdded: watchlistSync.added, watchlistClosed: watchlistSync.closed,
  };
}

// The daily email, recorded in email_deliveries (kind 'daily', one per report date) so a failed send is retried and a sent one never repeats.
// True when the day's email is now sent (or already was), so the caller stamps daily_reports.emailed_at.
async function sendDailyEmailTracked(site, reportDate, day, narrative) {
  const r = await trackedSend({ siteId: site.id, kind: 'daily', key: `daily:${reportDate}`, send: () => sendDailyEmail(site, reportDate, day, narrative) });
  return r.status === 'sent' || r.status === 'already-sent' || (r.status === 'untracked' && r.sent === true);
}
const NARRATIVE_RETRY_CAP = 3;
const narrativeAttempts = new Map(); // `${siteId}:${reportDate}` -> failed summary attempts, per process

// Full daily pipeline for one already-resolved site: ingest → AI narrative →
// email → daily doc → agent analysis → notifications. Idempotent and safe
// to re-run — identical logic to the original single-site runDailyJob(),
// just parameterized by `site`.
export async function runDailyJobForSite(site, { isAborted = () => false } = {}) {
  // The ingest isolates its own dates and sources and does not throw for a partial failure; what broke is carried into stepErrors below.
  const { reportDate, ingestErrors = [], ingestNote = null } = await runDailyIngestForSite(site, { throwOnError: false });
  // The all-sites pass gives each site a time limit; when it stops waiting for a site, the abandoned run is
  // told here and stops at the next step boundary instead of carrying on beside the next site.
  const abandoned = (before) => {
    if (!isAborted()) return false;
    console.warn(`[job] daily job for site ${site.id} "${site.name}" ran past its time limit — stopping before ${before}.`);
    return true;
  };

  // Each step below already tolerates its own failure (logs and moves on,
  // so one broken step doesn't take down the rest of the pipeline) — but
  // that also means a partial failure would otherwise vanish into server
  // logs with nothing to show for it. stepErrors collects what actually
  // broke so notePipelineOutcome below can report the real outcome instead
  // of a false "ok" just because nothing threw all the way out.
  const stepErrors = [];
  if (ingestErrors.length) stepErrors.push(new Error(`ingest: ${ingestNote}`));

  if (abandoned('the narrative')) return { site, reportDate, narrative: '', abandoned: true };
  let narrative = '';
  let narrativeWaitsForWorker = false;
  try {
    narrative = await generateNarrative(site, reportDate);
    await saveNarrative(site.id, reportDate, narrative);
    console.log(`[report] site ${site.id} narrative saved for ${reportDate}`);
  } catch (err) {
    // All AI goes through the Claude worker. With the laptop closed (the 07:00 run) the narrative is not written and not an error: the hourly guard
    // writes it once the worker is online, and sends the day's email then, so no client gets an email without its narrative.
    if (err?.workerUnavailable) { narrativeWaitsForWorker = true; console.log(`[report] site ${site.id} narrative waits for the Claude worker (${reportDate})`); }
    else {
      const { message } = safeMessage(`job.runDailyJobForSite.narrative[site ${site.id}]`, err, 'narrative generation failed');
      stepErrors.push(new Error(message));
    }
  }

  const day = await getDay(site.id, reportDate);
  const existing = await getNarrative(site.id, reportDate);

  if (abandoned('the email')) return { site, reportDate, narrative, abandoned: true };
  try {
    // Email idempotency: only send once per report date, even across restarts/catch-ups.
    if (existing?.emailed_at) {
      console.log(`[report] site ${site.id} email already sent for ${reportDate} — skipping.`);
    } else if (narrativeWaitsForWorker || !String(narrative || '').trim()) {
      // No written summary (worker offline, or the summary failed): hold the email. It used to go out with a placeholder and be stamped sent, so
      // the corrected email never followed. The hourly guard writes the summary and sends then; after NARRATIVE_RETRY_CAP tries it sends once
      // with the visible "summary could not be generated" notice instead of never sending.
      console.log(`[report] site ${site.id} email held until the summary is written (${reportDate}).`);
    } else {
      const sent = await sendDailyEmailTracked(site, reportDate, day, narrative); // false for a suppressed project: nothing sent, nothing stamped
      if (sent) await saveNarrative(site.id, reportDate, narrative, new Date().toISOString());
    }
  } catch (err) {
    const { message } = safeMessage(`job.runDailyJobForSite.email[site ${site.id}]`, err, 'daily email send failed');
    stepErrors.push(new Error(message));
  }

  // No daily Google Doc: the Overview already compares today with the earlier days, so a per-day document
  // would only repeat it. (The daily email and the stored narrative are unchanged.)

  if (abandoned('the agent analysis')) return { site, reportDate, narrative, abandoned: true };
  try {
    const { ranAgentIds, findingsCount, notificationsEmitted, watchlistAdded, watchlistClosed } = await runDailyAgentAnalysisForSite(site);
    console.log(`[job] site ${site.id} daily agent analysis: ${ranAgentIds.length} agents, ${findingsCount} findings, ${notificationsEmitted} notification(s), watchlist +${watchlistAdded}/-${watchlistClosed}.`);
  } catch (err) {
    const { message } = safeMessage(`job.runDailyJobForSite.agentAnalysis[site ${site.id}]`, err, 'daily agent analysis failed');
    stepErrors.push(new Error(message));
  }

  await notePipelineOutcome(stepErrors.length === 0, stepErrors[0], site.id);

  return { site, reportDate, narrative };
}

// Full daily pipeline for the single env-configured site. Preserved for
// CLI/backward compatibility (server/scripts/daily-doc.js and manual use).
export async function runDailyJob() {
  const site = await getOrCreateSite();
  return runDailyJobForSite(site);
}

// Run the weekly doc report for the previous full week, but only if it hasn't
// been written yet (idempotent across cron + startup catch-up + restarts).
// Manual `npm run weekly -- <date>` bypasses this guard for backfills.
// Google Docs reports are written only once a project is fully connected: Search Console, Analytics AND
// its GitHub repository. Before that there is nothing real to report on and no agent working yet, so no doc
// is created (and nothing is made in the shared Drive for a half-set-up project).
export function docsAllowed(site) {
  return Boolean(site?.gsc_property && site?.ga4_property_id && site?.repo_owner && site?.repo_name);
}

const SUMMARY_RETRY_CAP = 3;
const summaryAttempts = new Map(); // `${kind}:${siteId}:${periodStart}` -> tries, per process (a restart allows a fresh try, which is fine)

export async function runWeeklyIfDue(site) {
  if (!docsAllowed(site)) {
    console.log(`[weekly] site ${site.id} is not fully connected yet (Search Console, Analytics and GitHub) — no weekly doc.`);
    return null;
  }
  const { start, end } = previousWeek(site.timezone);
  // Read as a plain YYYY-MM-DD string (PG DATE → JS Date would shift across timezones).
  const { rows } = await query(
    "SELECT to_char(weekly_last_done, 'YYYY-MM-DD') AS weekly_last_done FROM sites WHERE id = $1",
    [site.id]
  );
  const lastStr = rows[0]?.weekly_last_done || null;

  if (lastStr && lastStr >= start) {
    console.log(`[weekly] site ${site.id} week of ${start} already written — skipping.`);
    return null;
  }
  // The period is marked done only once its written summary exists. Without it the next trigger tries again, up to SUMMARY_RETRY_CAP times; the last
  // attempt writes the report with a visible "summary could not be generated" line and is then marked done (re-running replaces the same section).
  const attemptKey = `weekly:${site.id}:${start}`;
  const attempt = (summaryAttempts.get(attemptKey) || 0) + 1;
  summaryAttempts.set(attemptKey, attempt);
  const r = await runWeeklyDocReport(site, undefined, { finalAttempt: attempt >= SUMMARY_RETRY_CAP }); // no anchor → previous full week
  if (r?.summaryMissing && attempt < SUMMARY_RETRY_CAP) {
    console.warn(`[weekly] site ${site.id} week of ${start}: summary not written (try ${attempt}/${SUMMARY_RETRY_CAP}) — marker NOT set, retrying at the next run.`);
    return r;
  }
  await query('UPDATE sites SET weekly_last_done = $1 WHERE id = $2', [start, site.id]);
  console.log(`[weekly] site ${site.id} week of ${start} written; marker updated.`);
  return r;
}

// Run the Weekly AI Executive Report for the previous full week, but only if
// it hasn't been written yet — same idempotency pattern as runWeeklyIfDue,
// separate marker column so the two reports' schedules never interfere.
export async function runExecutiveIfDue(site) {
  const { start, end } = previousWeek(site.timezone);
  const { rows } = await query(
    "SELECT to_char(executive_last_done, 'YYYY-MM-DD') AS executive_last_done FROM sites WHERE id = $1",
    [site.id]
  );
  const lastStr = rows[0]?.executive_last_done || null;

  if (lastStr && lastStr >= start) {
    console.log(`[executive] site ${site.id} week of ${start} already written — skipping.`);
    return null;
  }
  const r = await runExecutiveDocReport(site); // no anchor → previous full week
  await query('UPDATE sites SET executive_last_done = $1 WHERE id = $2', [start, site.id]);
  console.log(`[executive] site ${site.id} week of ${start} written; marker updated.`);
  return r;
}

// Sites eligible for automation at all. A 'website' site still needs GSC/GA4
// actually connected — automation skips it (e.g. a newly onboarded client
// whose GSC/GA4 hasn't been wired up) rather than attempting and failing
// every cycle, and it starts receiving automation automatically the moment
// both are set on its `sites` row. A 'product' site (Universal Product
// Growth mode) is eligible without GSC/GA4 at all — it just won't get the
// GSC/GA4-only agents, which runner.js skips per-agent via
// meta.requiresCapabilities (see server/lib/site-capabilities.js). This is
// list-level eligibility only, not per-agent scheduling.
//
// status === 'active' (PLATFORM-ADMIN-DESIGN.md §D, §K Phase 3): a
// suspended or soft-deleted tenant stops consuming GSC/GA4 quota and
// stops receiving reports the moment it's suspended, without deleting or
// touching its saved properties — it picks back up automatically on
// reactivation, same "automatic the moment the row says so" behavior as
// the gsc_property/ga4_property_id filter above.
export async function listConnectedSites() {
  const sites = await listSites();
  return sites.filter((s) => {
    if (s.status !== 'active') return false;
    if (s.property_type === 'product') return true;
    return Boolean(s.gsc_property && s.ga4_property_id);
  });
}

// Run the full daily pipeline independently for every connected site. A
// failure for one site is logged and does not stop the others.
export async function runDailyJobForAllSites({ windowEndsAt = null } = {}) {
  const sites = rotateForToday(await listConnectedSites());
  const results = [];
  for (const [i, site] of sites.entries()) {
    if (windowClosed(windowEndsAt)) {
      console.log(`[job] daily job: the morning window is closed — ${sites.length - i} site(s) not started this run (they go earlier tomorrow).`);
      break;
    }
    // One slow or hung site must not hold the whole pass: it gets a time budget, and is
    // recorded and left behind if it overruns. Google requests carry their own timeouts, which
    // is what actually ends an abandoned call.
    const run = await runSiteWithDeadline(site, ({ isAborted }) => runDailyJobForSite(site, { isAborted }), { label: 'daily job', onTimeout: recordSiteRunTimeout });
    if (run.ok) {
      results.push(run.value);
      await noteGoogleAuthOutcome(true, undefined, site);
    } else if (run.timedOut) {
      await notePipelineOutcome(false, new Error(`daily job for site ${site.id} timed out`), site.id);
    } else {
      console.error(`[job] daily job failed for site ${site.id} "${site.name}":`, run.error.message);
      await noteGoogleAuthOutcome(false, run.error, site);
      await notePipelineOutcome(false, run.error, site.id);
    }
  }
  return results;
}

// A timed-out site run is shown in Integration Health against THAT site, so it is visible
// and attributable instead of only a log line.
async function recordSiteRunTimeout(site, label) {
  await recordIntegrationCheck('site-run', site.id, {
    ok: false, authStatus: 'unknown',
    errorMessage: `The ${label} ran past its time limit and was left behind so other sites could run.`,
    recoveryAction: 'It is tried again on the next run. If this repeats, check that the live site responds and that Google access is healthy.',
  }).catch(() => {});
}

// Run the weekly-if-due check independently for every connected site. A
// failure for one site is logged and does not stop the others.
export async function runWeeklyIfDueForAllSites() {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try {
      results.push(await runWeeklyIfDue(site));
      await noteGoogleAuthOutcome(true, undefined, site);
    } catch (err) {
      console.error(`[job] weekly doc failed for site ${site.id} "${site.name}":`, err.message);
      await noteGoogleAuthOutcome(false, err, site);
    }
  }
  return results;
}

// Real DataForSEO SERP-ranking ingest — monthly, matching the cadence of
// the actual competitor-intelligence agent analysis that consumes it (see
// runCompetitorIntelligenceIfDue below). Its own marker:
// getCompetitorRankingDates (real persisted check dates) instead of a
// sites column, since competitor_rankings already records when it last ran.
// Silently no-ops if no SERP provider (DataForSEO or the free Google Custom
// Search provider) is configured — the competitor-intelligence agent
// already reports "insufficient-data" plainly in that case, so there's
// nothing to force here.
export async function runCompetitorCheckIfDue(site) {
  if (!competitorProviderConfigured()) return null;

  const { start, end } = previousWeek(site.timezone); // still analyze the most recent real week of data when it does run
  const { year, month } = previousMonth(site.timezone);
  const threshold = monthBounds(year, month).start;
  const [latestDate] = await getCompetitorRankingDates(site.id, 1);
  if (latestDate && latestDate >= threshold) {
    console.log(`[competitors] site ${site.id} already checked this month — skipping.`);
    return null;
  }

  const checkDate = daysAgoInTz(site.timezone, 0);
  const rows = await fetchCompetitorRankings(site, checkDate, { start, end });
  await saveCompetitorRankings(site.id, rows);
  console.log(`[competitors] site ${site.id}: checked ${rows.length} real SERP ranking row(s).`);
  return { checked: rows.length };
}

export async function runCompetitorCheckIfDueForAllSites() {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try {
      results.push(await runCompetitorCheckIfDue(site));
    } catch (err) {
      console.error(`[job] competitor check failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return results;
}

// Real DataForSEO keyword-demand ingest — same "checked weekly, real work
// only once a month" shape as runCompetitorCheckIfDue above, for the
// search-volume-backed keyword_gaps rows the weekly keyword-gap ship cycle
// (runKeywordGapShipCycleForAllSites) then works through across the rest of
// the month. See server/agents/lib/keyword-demand.js.
export async function runKeywordDemandCheckIfDueForAllSites({ listSites = listConnectedSites, runDemand = runKeywordDemandIfDue, runOwn = null, record = null } = {}) {
  const sites = await listSites();
  const results = [];
  // Two independent discovery paths per project, each in its own try/catch so one failing (no AI credit, no DataForSEO credit) never stops the
  // other, and one project failing never stops the next. Whatever happens is written to keyword_discovery_status with its reason.
  const own = runOwn || (await import('./agents/lib/keyword-own-queries.js')).discoverKeywordsFromOwnQueries;
  const recordStatus = record || (await import('./store/keyword-discovery-status.js')).recordDiscoveryStatus;
  for (const site of sites) {
    try {
      results.push(await runDemand(site));
    } catch (err) {
      console.error(`[job] keyword demand check failed for site ${site.id} "${site.name}":`, err.message);
      await recordStatus(site.id, 'dataforseo_demand', { status: 'blocked', code: 'unexpected_error', message: `The search-volume keyword check crashed: ${String(err.message).slice(0, 200)}` }).catch(() => {});
    }
    try {
      const r = await own(site);
      if (r?.saved) console.log(`[job] keyword discovery (own search queries): site ${site.id} "${site.name}" saved ${r.saved} keyword(s).`);
      else console.log(`[job] keyword discovery (own search queries): site ${site.id} "${site.name}" ${r?.status}: ${r?.code}`);
    } catch (err) {
      console.error(`[job] own-query keyword discovery failed for site ${site.id} "${site.name}":`, err.message);
      await recordStatus(site.id, 'own_search_queries', { status: 'blocked', code: 'unexpected_error', message: `Keyword discovery from the project's own search queries crashed: ${String(err.message).slice(0, 200)}` }).catch(() => {});
    }
  }
  return results;
}

// Shared "checked often, acts rarely" guard for any agent that should only
// really run once a real calendar month (or, opt-in, week) has passed — the
// exact pattern competitor-intelligence proved first (see its comment
// history), now used by three agents (competitor-intelligence, authority,
// ai-recommendation) so a fourth doesn't need to hand-roll the same
// due-check a fourth time. Checked via the weekly cron block, same as
// everything else here, but only does real work once the chosen cadence's
// period has passed. persist:true since there's no wrapper (like
// executive-report's orchestration) persisting a row on this agent's behalf.
//
// `cadence` defaults to 'month' — every existing caller (competitor-
// intelligence, authority) is unaffected. 'week' is currently only used by
// ai-recommendation, and only when AI_RECOMMENDATION_CADENCE=week is
// explicitly set (see runAiRecommendationIfDue below) — this parameter
// exists so that opt-in lives entirely in the caller, not here.
async function runAgentIfDue(site, agentId, { start, end, cadence = 'month' } = {}) {
  const threshold = cadence === 'week'
    ? previousWeek(site.timezone).start
    : monthBounds(previousMonth(site.timezone).year, previousMonth(site.timezone).month).start;
  const [lastRun] = await getLatestAgentRuns(site.id, [agentId]);
  // A check that could not run at all ("no provider configured") is not a check. Without this, the failed run of 21 Oct / 4 Nov would
  // count as this month's analysis and keep the AI-answer check from retrying until the month after the switch was fixed.
  const couldNotRun = agentId === 'ai-recommendation' && lastRun?.status === 'insufficient-data';
  if (lastRun && !couldNotRun && new Date(lastRun.created_at) >= new Date(threshold)) {
    console.log(`[${agentId}] site ${site.id} already analyzed this ${cadence} — skipping.`);
    return null;
  }
  const range = start && end ? { start, end } : previousWeek(site.timezone); // still analyze the most recent real week of data when it does run
  const output = await runAgent(agentId, { siteId: site.id, start: range.start, end: range.end }, { persist: true });
  console.log(`[${agentId}] site ${site.id}: real ${cadence}ly analysis complete (status: ${output.status}).`);
  return { status: output.status, findingsCount: output.facts?.findings?.length || 0 };
}

async function runAgentIfDueForAllSites(agentId, options) {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try {
      results.push(await runAgentIfDue(site, agentId, options));
    } catch (err) {
      console.error(`[job] ${agentId} throttled run failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return results;
}

// The real competitor-intelligence AGENT run (crawls competitor homepages,
// real LLM/SERP discovery) — deliberately monthly, decoupled from
// executive-report's weekly orchestration (no longer in its meta.requires,
// see executive-report.js) specifically so it can have this slower cadence
// without either starving the weekly executive narrative of every OTHER
// agent's freshness, or forcing competitor-intelligence to re-run weekly
// just because it used to be bundled in.
export const runCompetitorIntelligenceIfDue = (site) => runAgentIfDue(site, 'competitor-intelligence');
export const runCompetitorIntelligenceIfDueForAllSites = () => runAgentIfDueForAllSites('competitor-intelligence');

// Authority Score — real DataForSEO backlink data doesn't meaningfully
// shift week to week, so monthly matches the underlying signal (same
// reasoning as competitor-intelligence above) and keeps DataForSEO
// Backlinks API cost negligible.
export const runAuthorityIfDue = (site) => runAgentIfDue(site, 'authority');
export const runAuthorityIfDueForAllSites = () => runAgentIfDueForAllSites('authority');

// Trend Radar — once per fortnight (agents/lib/trend-cadence.js), on its own
// daily cron entry that asks each site whether it is due. Not in RECOMMENDATION_AGENT_IDS (so
// never in the daily pass) and excluded from orchestrator.js's default
// fan-out — every run costs an LLM call plus feed fetches.
// First month the scheduled run is allowed. Moved to October 2026 (owner's
// call, 2026-10-07) so the fortnightly cycle starts on deploy instead of
// waiting for November. Override with TREND_RADAR_ENABLED_FROM=YYYY-MM to
// move it.
const TREND_RADAR_ENABLED_FROM = process.env.TREND_RADAR_ENABLED_FROM || '2026-10';

export async function runTrendRadarIfDue(site) {
  const [lastRun] = await getLatestAgentRuns(site.id, ['trend-radar']);
  if (!trendRadarDue(lastRun, { timeZone: site.timezone || 'UTC', enabledFrom: TREND_RADAR_ENABLED_FROM })) {
    console.log(`[trend-radar] site ${site.id} not due (ran within the last fortnight, or not enabled yet) — skipping.`);
    return null;
  }
  const output = await runAgent('trend-radar', { siteId: site.id }, { persist: true });
  console.log(`[trend-radar] site ${site.id}: fortnightly run complete (status: ${output.status}).`);
  return { status: output.status, findingsCount: output.facts?.findings?.length || 0 };
}

// News-based posts: weekly by default per project (site_news_config.interval_days), only for projects with a news config
// switched on. Same shape as trend radar: the cron fires daily and this decides, so a failed day is retried the next morning.
export async function runNewsPostsIfDue(site) {
  const { getNewsConfig } = await import('./store/site-news-config.js');
  const config = await getNewsConfig(site.id);
  if (!config?.enabled) return null;
  const [lastRun] = await getLatestAgentRuns(site.id, ['news-posts']);
  if (!trendRadarDue(lastRun, { timeZone: site.timezone || 'UTC', intervalDays: config.interval_days || 7 })) return null;
  const output = await runAgent('news-posts', { siteId: site.id }, { persist: true });
  console.log(`[news-posts] site ${site.id}: run complete (status: ${output.status}, confirmed ${output.facts?.confirmed ?? 0}, dropped ${output.facts?.dropped?.length ?? 0}).`);
  return { status: output.status, findingsCount: output.facts?.findings?.length || 0 };
}

export async function runNewsPostsIfDueForAllSites() {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try { results.push(await runNewsPostsIfDue(site)); } catch (err) { console.error(`[job] news-posts run failed for site ${site.id} "${site.name}":`, err.message); }
  }
  return results;
}

export async function runTrendRadarIfDueForAllSites() {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try {
      results.push(await runTrendRadarIfDue(site));
    } catch (err) {
      console.error(`[job] trend-radar run failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return results;
}

// font-consistency and visual-quality had their own runAgentIfDue wrappers
// here (monthly and weekly). Both are ordinary DAILY_AGENT_IDS members as of
// 2026-09-03 — see THROTTLED_AGENT_IDS above for why — so they now run
// through runDailyAgentAnalysisForSite like every other detection agent, and
// these wrappers plus their weekly cron.js callers are gone rather than left
// as no-ops that would silently re-skip on the throttle threshold.

// AI Recommendation — real AI prompt probes have a real per-call cost that
// multiplies with every additional configured provider (see
// lib/model-providers/); monthly (the default) keeps that cost negligible
// while still tracking real drift in what AI assistants recommend over
// time. AI_RECOMMENDATION_CADENCE=week opts into a faster, ~4.3x costlier
// cadence — left off by default; this is a real recurring-spend decision
// (same category as DATAFORSEO_LOGIN/PASSWORD being a pending-budget gate
// elsewhere in this codebase), never flipped on by this code itself.
const aiRecommendationCadence = () => (process.env.AI_RECOMMENDATION_CADENCE === 'week' ? 'week' : 'month');
export const runAiRecommendationIfDue = (site) => runAgentIfDue(site, 'ai-recommendation', { cadence: aiRecommendationCadence() });
export const runAiRecommendationIfDueForAllSites = () => runAgentIfDueForAllSites('ai-recommendation', { cadence: aiRecommendationCadence() });

// Prospect Discovery — real DataForSEO SERP calls, same monthly-cadence cost
// discipline as authority/competitor-intelligence above. The agent's own
// opt-in check (product_growth_config.prospect_discovery_enabled) means this
// honestly no-ops via insufficient-data for every site that hasn't turned it
// on, same as authority already does for missing DataForSEO credentials.
export const runProspectDiscoveryIfDue = (site) => runAgentIfDue(site, 'prospect-discovery');
export const runProspectDiscoveryIfDueForAllSites = () => runAgentIfDueForAllSites('prospect-discovery');

// Growth Query Discovery — real GSC query movement and page coverage don't
// meaningfully shift day to day, and its own LLM/page-fetch cost multiplies
// with frequency the same way competitor/authority checks do, so weekly
// (checked on the same weekly cron tick as everything else in this block,
// real work only once a week) matches the underlying signal.
export const runGrowthQueryDiscoveryIfDue = (site) => runAgentIfDue(site, 'growth-queries', { cadence: 'week' });
export const runGrowthQueryDiscoveryIfDueForAllSites = () => runAgentIfDueForAllSites('growth-queries', { cadence: 'week' });

// GEO Audit — runs weekly, same cadence as the weekly doc report.
// Uses the geo-audit generator to produce an AI visibility score,
// per-page findings, and prioritized fix list mapped to generators.
// Idempotent per week: skips if already run for the current week's
// start date (Monday in the site's timezone).
export async function runGeoAuditIfDue(site) {
  const { start } = previousWeek(site.timezone);
  const { rows } = await query(
    "SELECT to_char(geo_audit_last_done, 'YYYY-MM-DD') AS geo_audit_last_done FROM sites WHERE id = $1",
    [site.id]
  );
  const lastStr = rows[0]?.geo_audit_last_done || null;
  if (lastStr && lastStr >= start) {
    console.log(`[geo-audit] site ${site.id} already run this week — skipping.`);
    return null;
  }

  // generateDraft is the one shared persistence path — also used by the
  // MCP generate_geo_audit tool and the manual "Run Audit" button
  // (routes/action-center.js's generic /action-center/generate) — so
  // cron/MCP/manual can never diverge into separate implementations, and
  // the report this computes is actually saved as a draft instead of
  // being discarded. Dynamic import avoids a static circular dependency
  // with routes/action-center.js (which already imports from this file) —
  // same convention as runPrStatusPollForAllSites above.
  const { generateDraft } = await import('./routes/action-center.js');
  const draft = await generateDraft(site.id, {
    generatorId: 'geo-audit',
    params: { start, end: daysAgoInTz(site.timezone, 0) },
    source: 'cron',
  });
  await query('UPDATE sites SET geo_audit_last_done = $1 WHERE id = $2', [start, site.id]);
  console.log(`[geo-audit] site ${site.id} weekly GEO audit complete: ${draft.summary}`);
  return draft;
}

export async function runGeoAuditIfDueForAllSites() {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try {
      results.push(await runGeoAuditIfDue(site));
    } catch (err) {
      console.error(`[job] geo-audit failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return results;
}

// Real site-wide page discovery (sitemap, and BFS crawl once added) — kept
// weekly, same reasoning as runCompetitorCheckIfDue: a real crawl of up to
// a few hundred pages against a live site, run inside every daily cycle,
// would be both wasteful (a site's page list barely changes day to day) and
// impolite. Also folds in GSC's own top pages as a third discovery source,
// tagged 'gsc', so page_inventory becomes the single superset rather than
// just the sitemap+crawl subset.
export async function runSiteDiscoveryIfDue(site, {
  force = false,
  getLastDiscoveryAtFn = getLastDiscoveryAt,
  discoverFromSitemapsFn = discoverFromSitemaps,
  crawlSiteFn = crawlSite,
  getSearchPerformanceRangeFn = getSearchPerformanceRange,
  upsertPageInventoryBatchFn = upsertPageInventoryBatch,
  markOrphanedPagesFn = markOrphanedPages,
  ensureSitemapRegisteredFn = ensureSitemapRegistered,
} = {}) {
  const { start, end } = previousWeek(site.timezone);
  const lastDiscoveredAt = await getLastDiscoveryAtFn(site.id);
  if (!force && lastDiscoveredAt && new Date(lastDiscoveredAt) >= new Date(start)) {
    console.log(`[site-discovery] site ${site.id} week of ${start} already discovered — skipping.`);
    return null;
  }

  // Discovery reads the sitemaps Search Console has registered for the property, so make sure one is: a new
  // project (first sync) and one connected before this existed (weekly run) both get it submitted here, and
  // a project that already has one is left alone. Best-effort; the outcome comes back with the result.
  const sitemapRegistration = await ensureSitemapRegisteredFn(site).catch((err) => {
    console.error(`[site-discovery] site ${site.id} sitemap registration failed:`, err.message);
    return { status: 'failed', reason: 'unexpected-error' };
  });
  if (sitemapRegistration.status === 'submitted') console.log(`[site-discovery] site ${site.id}: submitted ${sitemapRegistration.sitemap} to Search Console.`);

  const [sitemapUrls, crawledUrls, gscPagesRaw] = await Promise.all([
    discoverFromSitemapsFn(site).catch((err) => { console.error(`[site-discovery] site ${site.id} sitemap fetch failed:`, err.message); return []; }),
    crawlSiteFn(site).catch((err) => { console.error(`[site-discovery] site ${site.id} crawl failed:`, err.message); return []; }),
    getSearchPerformanceRangeFn(site.id, start, end, 'page', 200),
  ]);
  const domain = ownDomains(site);
  // Own-domain match alone isn't enough — a prior owner's legacy platform
  // (e.g. chayceproperties.com's old ASP.NET storefront) shares the same
  // domain and passes that check, so it also needs the deterministic
  // spam-URL check (index-bloat.js) that technical-seo.js's own
  // legacy-index-spam finding already uses, applied here so those URLs
  // never enter page_inventory as 'gsc' pages in the first place.
  const gscPages = filterByScope(filterOwnDomainPages(gscPagesRaw, domain), site).filter((p) => !isForeignPlatformSpamUrl(p.dim_value));

  await upsertPageInventoryBatchFn(site.id, sitemapUrls, 'sitemap');
  await upsertPageInventoryBatchFn(site.id, crawledUrls, 'crawl');
  await upsertPageInventoryBatchFn(site.id, gscPages.map((p) => p.dim_value), 'gsc');

  // Real orphaned-page signal: a page the sitemap lists but this run's real
  // homepage-outward crawl never reached via any actual internal link — the
  // standard SEO definition, computed here from this run's own two
  // already-fetched lists (no new fetching). Trailing-slash normalization
  // only, since both lists are already full absolute URLs (sitemap <loc>
  // entries, and crawledUrls resolved via `new URL(href, pageUrl)` in
  // page-content.js) — not a guess at equivalence, just tolerant of the one
  // real formatting difference sites commonly have between the two sources.
  const normalize = (u) => u.replace(/\/+$/, '');
  const crawledSet = new Set(crawledUrls.map(normalize));
  // "Orphaned" means the crawl looked at the whole site and no page linked here. A crawl that stopped at its page cap (MAX_CRAWL_PAGES)
  // did not look at the whole site: zunkireelabs has 661 pages against a cap of 300, so 285 of its blog posts, every one listed on the
  // live blog pagination, were flagged orphaned, and two duplicate-detection agents skipped them. When the crawl was cut short we cannot
  // know, so nothing is flagged (and any earlier flag is cleared) instead of guessing.
  const crawlTruncated = crawledUrls.length >= MAX_CRAWL_PAGES;
  const orphanedUrls = crawlTruncated ? [] : sitemapUrls.filter((u) => !crawledSet.has(normalize(u)));
  await markOrphanedPagesFn(site.id, orphanedUrls);

  // Self-clean the ledger: drop rows that are provably not this site's real
  // pages (see store/page-inventory.js). Best-effort — a failure here must
  // never fail discovery itself.
  let prunedCount = 0;
  try {
    const { pruned } = await pruneStaleInventory(site.id, sitemapUrls);
    prunedCount = pruned.length;
    if (prunedCount) console.log(`[site-discovery] site ${site.id}: pruned ${prunedCount} stale inventory row(s): ${pruned.slice(0, 5).join(', ')}${prunedCount > 5 ? ' …' : ''}`);
  } catch (err) {
    console.error(`[site-discovery] site ${site.id} inventory prune failed:`, err.message);
  }

  console.log(`[site-discovery] site ${site.id}: ${sitemapUrls.length} sitemap URL(s), ${crawledUrls.length} crawled URL(s), ${gscPages.length} GSC page(s), ${orphanedUrls.length} orphaned${crawlTruncated ? ' (crawl hit its page cap, so no page was flagged orphaned)' : ''}.`);
  return { sitemapCount: sitemapUrls.length, crawlCount: crawledUrls.length, gscCount: gscPages.length, orphanedCount: orphanedUrls.length, crawlTruncated, prunedCount, sitemapRegistration };
}

// `force` bypasses only the weekly staleness gate (every other precondition
// still applies) — for the same reason design-profile rescanning gained one
// (see queueDesignProfileRescanForSite): page_inventory can go stale not
// just from time passing but from a site's OWN sitemap changing. Confirmed
// on chayceproperties.com: its real sitemap.xml lists /news/, but every
// existing page_inventory row is tagged discovered_via 'crawl', never
// 'sitemap' — the sitemap fetch never successfully landed a result there,
// so /news/ has stayed invisible to every page-level agent
// (selectCandidatePages, candidate-pages.js) regardless of how long it
// waits, since the weekly gate only asks "did we run recently," never
// "did the site change since." force-site-discovery.js is the one-time
// catch-up; routine weekly discovery resumes normally afterward.
// DAILY SITEMAP SYNC (discovery/sitemap-sync.js): adds any sitemap URL the inventory does not have yet, so a page published between two
// weekly discovery runs is not invisible for up to two weeks. Cheap (one sitemap read per site), never crawls, prunes or flags orphans.
export async function runSitemapSyncForAllSites({ listAllSites = listConnectedSites, syncForSite = syncSitemapIntoInventory } = {}) {
  const sites = await listAllSites();
  const results = [];
  for (const site of sites) {
    try {
      // eslint-disable-next-line no-await-in-loop -- sequential, same as every other fleet loop in this file
      const out = await syncForSite(site);
      if (out.added) console.log(`[sitemap-sync] site ${site.id}: ${out.added} new page(s) found in the sitemap and added to the inventory${out.sitemapResubmit?.ok ? '; Search Console asked to re-read the sitemap' : ''}.`);
      results.push({ siteId: site.id, ...out });
    } catch (err) {
      console.error(`[sitemap-sync] site ${site.id} failed:`, err.message);
    }
  }
  return results;
}

export async function runSiteDiscoveryIfDueForAllSites({
  force = false,
  listAllSites = listConnectedSites,
  runForSite = runSiteDiscoveryIfDue,
  windowEndsAt = null,
} = {}) {
  const sites = await listAllSites();
  const results = [];
  for (const site of sites) {
    if (windowClosed(windowEndsAt)) {
      console.log('[job] site discovery: the time set aside for it is used up — the remaining sites are checked on the next run.');
      break;
    }
    try {
      // One slow crawl must not hold the morning run: each site gets the usual per-site time budget.
      // eslint-disable-next-line no-await-in-loop -- sequential, same as every other fleet loop in this file
      const run = await runSiteWithDeadline(site, () => runForSite(site, { force }), { label: 'site discovery', onTimeout: recordSiteRunTimeout });
      if (run.ok) results.push(run.value);
      else if (!run.timedOut) throw run.error;
    } catch (err) {
      console.error(`[job] site discovery failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return results;
}

export async function runExecutiveIfDueForAllSites() {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try {
      results.push(await runExecutiveIfDue(site));
      await noteGoogleAuthOutcome(true, undefined, site);
    } catch (err) {
      console.error(`[job] executive report failed for site ${site.id} "${site.name}":`, err.message);
      await noteGoogleAuthOutcome(false, err, site);
    }
  }
  return results;
}

// Run the monthly Google Doc report for the previous full calendar month, but
// only if it hasn't been written yet this month — identical idempotency
// pattern to runWeeklyIfDue/runExecutiveIfDue above (own dedicated marker
// column, DATE compared against this period's start), not a special case.
// monthly_last_done already existed (migration 006_monthly_doc.sql, added
// alongside monthly_doc_id) but had never been read or written anywhere —
// this is that column's actual intended use, not a new field.
// Previously this report only ever ran via the manual `npm run monthly`
// script — the Reports page's Monthly tab had no automatic doc to link to.
// Manual `npm run monthly -- <ym>` bypasses this guard for backfills, same
// as weekly's manual override.
export async function runMonthlyIfDue(site) {
  if (!docsAllowed(site)) {
    console.log(`[monthly] site ${site.id} is not fully connected yet (Search Console, Analytics and GitHub) — no monthly doc.`);
    return null;
  }
  const { year, month } = previousMonth(site.timezone);
  const { start } = monthBounds(year, month); // first day of that month, YYYY-MM-DD
  // Read as a plain YYYY-MM-DD string (PG DATE → JS Date would shift across timezones).
  const { rows } = await query(
    "SELECT to_char(monthly_last_done, 'YYYY-MM-DD') AS monthly_last_done FROM sites WHERE id = $1",
    [site.id]
  );
  const lastStr = rows[0]?.monthly_last_done || null;

  if (lastStr && lastStr >= start) {
    console.log(`[monthly] site ${site.id} month of ${start} already written — skipping.`);
    return null;
  }
  const attemptKey = `monthly:${site.id}:${start}`;
  const attempt = (summaryAttempts.get(attemptKey) || 0) + 1;
  summaryAttempts.set(attemptKey, attempt);
  const r = await runMonthlyDocReport(site, undefined, { finalAttempt: attempt >= SUMMARY_RETRY_CAP }); // no anchor → previous full month
  if (r?.summaryMissing && attempt < SUMMARY_RETRY_CAP) {
    console.warn(`[monthly] site ${site.id} month of ${start}: summary not written (try ${attempt}/${SUMMARY_RETRY_CAP}) — marker NOT set, retrying at the next run.`);
    return r;
  }
  await query('UPDATE sites SET monthly_last_done = $1 WHERE id = $2', [start, site.id]);
  console.log(`[monthly] site ${site.id} month of ${start} written; marker updated.`);
  return r;
}

// Run the monthly-if-due check independently for every connected site. Meant
// to be checked on the same weekly cron trigger as competitor/authority/
// ai-recommendation below (cron.js) — cheap to check weekly, only actually
// writes once a month, same "checked weekly, real work only when due"
// convention those three already use.
export async function runMonthlyIfDueForAllSites() {
  const sites = await listConnectedSites();
  const results = [];
  for (const site of sites) {
    try {
      results.push(await runMonthlyIfDue(site));
    } catch (err) {
      console.error(`[job] monthly report failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return results;
}

// Hourly catch-up guard, run independently for every connected site: if a
// site's expected daily report is still missing past its own scheduled
// time, re-run the daily job (and weekly-if-due) for that site only. Same
// per-site idempotency as runDailyJob() itself — this just decides whether
// it's worth calling. `tz` is the fallback when a site has no timezone set.
//
// "Done" requires BOTH the narrative AND today's agent analysis to exist —
// not narrative alone. runDailyJobForSite writes the narrative early
// (ingest -> narrative -> email -> doc), well BEFORE the daily agent
// battery (runDailyAgentAnalysisForSite) that actually does detection and
// feeds shipping. Real incident, 2026-09-03: a hung GitHub request (fixed
// separately, see github/client.js) froze the 07:00 run partway through
// that battery — narrative/email/doc had already succeeded, so this guard
// saw a narrative and considered the whole day done, every hour, all day.
// The auto-remediation catch-up guard (runAutoRemediationCatchupForAllSites
// below) never got a reason to fire either, since nothing here ever
// re-opened the day. Checked via the same 'executive-report' agent_runs row
// runDailyAgentAnalysisForSite itself writes on completion (saveAgentRun) —
// created today in the site's own timezone, not just present at all, so a
// stale row from a PRIOR day's run (a still-connected site whose 07:00 pass
// hung every day this week, say) can't false-positive as "done" either.
// What the hourly guard should do for one site. Before this, a missing narrative alone made it re-run the WHOLE
// daily job (ingest + all 27 agents + LLM calls) every hour. The narrative is the one LLM step, so whenever the LLM
// was unavailable it was missing all day and every site ran its full battery 10-15 times a day (2026-11-15..20),
// which also burned the LLM spend that caused it. Now:
//   - day fully done                          -> 'skip'
//   - agents ran today, only narrative missing -> 'narrative-only' (one LLM call; no ingest, no agents)
//   - agents have not run today               -> 'full', at most MAX_FULL_CATCHUPS_PER_DAY times per site per day
//   - full catch-up already tried that often  -> 'gave-up' (logged; the next day's 07:00 run starts fresh)
export const MAX_FULL_CATCHUPS_PER_DAY = 2;
export function catchupAction({ hasNarrative, analysisDoneToday, fullAttemptsToday = 0, maxFull = MAX_FULL_CATCHUPS_PER_DAY }) {
  if (hasNarrative && analysisDoneToday) return 'skip';
  if (analysisDoneToday) return 'narrative-only';
  return fullAttemptsToday < maxFull ? 'full' : 'gave-up';
}
const fullCatchupAttempts = new Map(); // `${siteId}:${day}` -> count, per process (a restart allows a fresh attempt, which is fine)

export async function runHourlyCatchupForAllSites(tz) {
  // Emails whose earlier send failed are retried first, whatever state the day's analysis is in.
  await retryDueEmails({
    getSite: getSiteById,
    resend: {
      daily: async (site, date) => { const day = await getDay(site.id, date); const n = await getNarrative(site.id, date); const ok = await sendDailyEmail(site, date, day, n?.narrative || ''); if (ok && n?.narrative) await saveNarrative(site.id, date, n.narrative, new Date().toISOString()); return ok; },
      alert: (site, events) => sendNotificationEmail(site, events),
    },
  }).catch((err) => console.error('[job] email retry pass failed:', err.message));
  const sites = await listConnectedSites();
  for (const site of sites) {
    try {
      const siteTz = site.timezone || tz;
      const reportDate = daysAgoInTz(siteTz, GSC_LAG_DAYS);
      const [existing, [latestExecReport]] = await Promise.all([
        getNarrative(site.id, reportDate),
        getLatestAgentRuns(site.id, ['executive-report']),
      ]);
      const today = todayInTz(siteTz);
      const analysisDoneToday = latestExecReport != null
        && todayInTz(siteTz, new Date(latestExecReport.created_at)) === today;
      const attemptKey = `${site.id}:${today}`;
      const action = catchupAction({ hasNarrative: Boolean(existing?.narrative), analysisDoneToday, fullAttemptsToday: fullCatchupAttempts.get(attemptKey) || 0 });
      if (action === 'skip') continue; // whole day's work genuinely done

      if (action === 'narrative-only') {
        console.log(`[job] hourly guard: site ${site.id} "${site.name}" (${reportDate}) analysis done, narrative missing — retrying the narrative only`);
        try {
          const narrative = await generateNarrative(site, reportDate);
          if (narrative) {
            await saveNarrative(site.id, reportDate, narrative);
            // The 07:00 run held this day's email until the narrative existed (the worker was offline): send it now, once.
            if (!existing?.emailed_at) {
              const day = await getDay(site.id, reportDate);
              if (await sendDailyEmailTracked(site, reportDate, day, narrative)) await saveNarrative(site.id, reportDate, narrative, new Date().toISOString());
            }
          } else if (!existing?.emailed_at) {
            // Still no summary. After the cap the email goes out once with the visible notice (dailySummaryHtml), so the client is not left with nothing.
            const k = `${site.id}:${reportDate}`;
            const n = (narrativeAttempts.get(k) || 0) + 1;
            narrativeAttempts.set(k, n);
            if (n >= NARRATIVE_RETRY_CAP) {
              const day = await getDay(site.id, reportDate);
              console.warn(`[job] hourly guard: site ${site.id} summary still missing after ${n} tries — sending the ${reportDate} email with the "summary unavailable" notice.`);
              if (await sendDailyEmailTracked(site, reportDate, day, '')) await saveNarrative(site.id, reportDate, '', new Date().toISOString());
            }
          }
        } catch (err) {
          safeMessage(`job.hourlyGuard.narrative[site ${site.id}]`, err, 'narrative retry failed');
        }
        continue;
      }
      if (action === 'gave-up') {
        console.warn(`[job] hourly guard: site ${site.id} "${site.name}" daily analysis still incomplete after ${MAX_FULL_CATCHUPS_PER_DAY} catch-up runs today — not running it again until tomorrow's scheduled run.`);
        continue;
      }

      fullCatchupAttempts.set(attemptKey, (fullCatchupAttempts.get(attemptKey) || 0) + 1);
      const reason = !existing?.narrative ? 'report missing' : 'detection incomplete';
      console.log(`[job] hourly guard: daily report for site ${site.id} "${site.name}" (${reportDate}) ${reason} — running catch-up ${fullCatchupAttempts.get(attemptKey)}/${MAX_FULL_CATCHUPS_PER_DAY}`);
      const { reportDate: done } = await runDailyJobForSite(site);
      console.log(`[job] hourly guard: catch-up done for site ${site.id} — report date ${done}`);
      await runWeeklyIfDue(site);
      await runExecutiveIfDue(site);
      // GEO Audit shares the same Thursday-8am cron trigger as the two calls above (cron.js) but had no catch-up
      // here; if the process was down at that moment the whole week was skipped. See git history for the incident.
      await runGeoAuditIfDue(site);
      await noteGoogleAuthOutcome(true, undefined, site);
    } catch (err) {
      console.error(`[job] hourly guard failed for site ${site.id} "${site.name}":`, err.message);
      await noteGoogleAuthOutcome(false, err, site);
    }
  }
}

// THE FUSION PASS — runs BEFORE runAnalystSyncForAllSites below, on the same
// per-site, best-effort, never-throws posture. Combines decline-detection's
// page-level signals with the nightly insight pipeline's anomaly/forecast_risk/
// trend_shift rows and growth-opportunities.js's real-threshold opportunities
// into corroborated conclusions (analyst-fusion.js), gates them on real input
// freshness (analyst-freshness.js — the twelve-day MCP outage's fix), and
// ships only conclusions that clear the evidence bar as real recommendations
// through the SAME insertRecommendation/gates path syncAnalystInsightsToActionCenter
// already uses.
//
// Deliberately runs ahead of, not instead of, the two older sync functions:
// this covers page-dimension decline/growth signals with real corroboration;
// they still cover everything else (non-page insights, content-gap's own
// richer approval path). Where both would touch the same page+generator,
// findOpenRecommendation's existing-row check makes the second call a safe
// no-op — nothing here needed to change that idempotency contract.
// Why a night's analyst step wrote nothing for a site used to exist only as a log line, and every container restart wipes those: the analyst was silent for 5 nights
// (evidence last written 2026-11-26 for all six sites) and nobody could say why. A skipped, stale or failed site is now also recorded in cron_step_errors (the
// table the self-repair step reads), so the silence has a reason on record. Best-effort: recording never breaks the run.
async function recordFusionSilence(recordFailure, siteId, reason) {
  try {
    const record = recordFailure || (await import('./store/cron-step-errors.js')).recordStepFailure;
    await record(`analyst fusion site ${siteId}`, new Error(String(reason).slice(0, 400)));
  } catch { /* a missing table is not a second failure */ }
}

export async function runAnalystFusionForAllSites({ listSites = listConnectedSites, gate: injectedGate, fuse = runAnalystFusion, recordFailure = null } = {}) {
  const sites = await listSites();
  const totals = { sites: 0, created: 0, monitored: 0, stale: 0, blocked: 0 };
  const gate = injectedGate !== undefined ? injectedGate : (findingsGateEnabled() ? await loadFindingsGate() : null);
  for (const site of sites) {
    try {
      const allowed = gateForSite(gate, site.id);
      if (!allowed.allowed) {
        totals.blocked++;
        console.warn(`[job] analyst fusion: site ${site.id} "${site.name}" — the Data Analyst's findings are not used: ${allowed.reason}. The app's own fusion still runs on its own data.`);
        await recordFusionSilence(recordFailure, site.id, `skipped by the findings gate: ${allowed.reason}`);
        // Nothing is created from the unconfirmed Python findings, but the app's OWN analytics (Search Console declines, growth opportunities) must not wait for them: one dead
        // service used to switch both off. appDataOnly keeps every Python signal out of this run.
        try {
          const own = await fuse(site.id, { site, appDataOnly: true });
          totals.created += own?.created || 0;
          totals.monitored += own?.monitored || 0;
          totals.appDataOnly = (totals.appDataOnly || 0) + 1;
        } catch (err) {
          console.error(`[job] analyst fusion (app data only) failed for site ${site.id} "${site.name}":`, err.message);
          await recordFusionSilence(recordFailure, site.id, `app-data-only run failed: ${operatorDetail(err)}`);
        }
        continue;
      }
      const result = await fuse(site.id, { site });
      totals.sites++;
      totals.created += result.created;
      totals.monitored += result.monitored;
      if (result.freshness?.verdict === 'stale') {
        totals.stale++;
        await recordFusionSilence(recordFailure, site.id, `inputs stale (${result.freshness?.verdict})`);
      } else if (result.freshness?.analystInputsStale) {
        // The app's own findings still ran; only the Data Analyst's signals were left out. Recorded so its silence is not invisible.
        await recordFusionSilence(recordFailure, site.id, 'the Data Analyst\'s inputs are stale: fused from the app\'s own data only');
      }
    } catch (err) {
      console.error(`[job] analyst fusion failed for site ${site.id} "${site.name}":`, err.message);
      await recordFusionSilence(recordFailure, site.id, `failed: ${operatorDetail(err)}`);
    }
  }
  if (totals.created || totals.stale) {
    console.log(`[job] analyst fusion complete — ${totals.created} recommendation(s) created, ${totals.monitored} monitored, ${totals.stale} site(s) with stale inputs, across ${totals.sites} site(s).`);
  }
  return totals;
}

// The outcome half of the same loop: for recommendations the fusion pass
// above created, checks whether fix-impact.js's own due-driven sweep
// (runDueImpactMeasurements) has produced a real before/after measurement
// yet, and if so records it back onto the analyst_evidence row — see
// agents/lib/analyst-outcome.js for why this never re-measures anything
// itself.
export async function runAnalystOutcomeSweepForAllSites() {
  const sites = await listConnectedSites();
  const totals = { sites: 0, checked: 0, recorded: 0 };
  for (const site of sites) {
    try {
      const { checked, recorded } = await sweepAnalystOutcomes(site.id);
      totals.sites++; totals.checked += checked; totals.recorded += recorded;
    } catch (err) {
      console.error(`[job] analyst outcome sweep failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

// New-client FAQ coverage — the proactive half described in
// faq-onboarding-check.js's own doc comment: does this site have ANY FAQ
// content anywhere, and if genuinely not, generate one for the homepage
// instead of waiting for a reactive finding to notice. Cheap once a site
// has coverage (two DB checks, no fetch, no LLM call) — the one live fetch
// and (on a real gap) one recommendation insert only happen for a site that
// still has none, which stops happening forever once the first FAQ ships.
export async function runFaqOnboardingCoverageForAllSites() {
  const sites = await listConnectedSites();
  const totals = { sites: 0, created: 0 };
  for (const site of sites) {
    try {
      const result = await checkFaqOnboardingCoverage(site.id, { site });
      totals.sites++;
      if (result.created) {
        totals.created++;
        console.log(`[job] FAQ onboarding check: site ${site.id} "${site.name}" had no FAQ coverage anywhere — created a homepage FAQ recommendation.`);
      }
    } catch (err) {
      console.error(`[job] FAQ onboarding check failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

// Verify stage: re-checks every due fix_verifications row (real re-fetch of
// the exact flagged page, real re-run of the exact check that flagged it —
// see agents/lib/fix-verification.js). Due-ness is per-row (verify_after),
// not per-site, so this runs once globally rather than per connected site.
// Carries the 3am Analyst cycle's output into the Action Center.
//
// data-analyst-agent runs its full nightly pipeline at 03:00 UTC
// (ingest_schedule_hour_utc) — collectors, forecasts, insights, including
// forecast_risk insights that predict a decline before it shows up in
// reporting. Until now none of that reached the Action Center: the only ways
// an insight could become a recommendation were a human clicking approve on
// one item at a time. Every night's analysis simply sat in the Analyst page.
//
// Creates recommendations only, never drafts, so analyst findings flow
// through the same risk-tier/auto-remediation machinery as every agent
// finding rather than getting their own parallel autonomy path.
//
// Best-effort per site and never throws: the Analyst is a separate service,
// and it being down must not take the rest of the schedule with it.
export async function runAnalystSyncForAllSites({ listSites = listConnectedSites, gate: injectedGate, loadSkill = loadForecastSkill, fetchInsights = fetchAnalystInsights, sync = syncAnalystInsightsToActionCenter, predicted = queuePredictedKeywords } = {}) {
  const sites = await listSites();
  const totals = { sites: 0, created: 0, skipped: 0, ineligible: 0, registered: 0, blocked: 0, forecastsWithheld: 0 };
  // Findings count only when the analyst confirmed a complete analysis that covers the site (agents/lib/analyst-findings-gate.js).
  const gate = injectedGate !== undefined ? injectedGate : (findingsGateEnabled() ? await loadFindingsGate() : null);

  for (const site of sites) {
    try {
      const allowed = gateForSite(gate, site.id);
      if (!allowed.allowed) {
        totals.blocked++;
        console.warn(`[job] analyst sync: site ${site.id} "${site.name}" skipped — ${allowed.reason}. No recommendation was created from unconfirmed findings.`);
        continue;
      }
      // A project the analyst never heard of (the service was down when it was connected) gets registered
      // here, so it starts getting forecasts and anomaly checks instead of staying silently without them.
      const analyst = await ensureAnalystRegistered(site).catch((err) => ({ status: 'failed', error: err.message }));
      if (analyst.status === 'registered') { totals.registered++; console.log(`[job] analyst sync: site ${site.id} "${site.name}" was not registered with the Data Analyst — registered now.`); }
      else if (analyst.status === 'failed') console.error(`[job] analyst sync: could not register site ${site.id} "${site.name}" with the Data Analyst: ${analyst.error}`);
      // Its own catch: predictions being unavailable must not stop the findings below.
      totals.created += await predicted(site).then((r) => r.created, (err) => { console.warn(`[job] predicted keywords: site ${site.id} "${site.name}": ${err.message}`); return 0; });
      const fetched = await fetchInsights(site.id);
      // Only FRESH findings become recommendations (lib/analyst-insight-freshness.js): stale ones were being re-created nightly.
      const { fresh: freshInsights, stale } = splitByFreshness(fetched, { maxAgeDays: maxInsightAgeDays() });
      if (stale.length) console.log(`[job] analyst sync: site ${site.id} "${site.name}" skipped ${stale.length} stale insight(s) older than ${maxInsightAgeDays()} day(s).`);
      if (!freshInsights.length) continue;
      // The forecast skill gate (agents/lib/analyst-forecast-skill.js): a forecast that loses to "repeat the same weekday two weeks ago"
      // is withheld; one with too little scored history is passed on marked unproven (low priority, human review).
      const { insights, withheld } = applyForecastSkillGate(freshInsights, await loadSkill(site.id));
      if (withheld.length) {
        totals.forecastsWithheld += withheld.length;
        console.log(`[job] analyst sync: site ${site.id} "${site.name}" withheld ${withheld.length} forecast insight(s) — the forecast does worse than repeating history for that metric.`);
      }
      if (!insights.length) continue;
      const result = await sync(site.id, insights, { site });
      totals.sites++;
      totals.created += result.created;
      totals.skipped += result.skipped;
      totals.ineligible += result.ineligible;
      if (result.created) {
        console.log(`[job] analyst sync: site ${site.id} "${site.name}" created ${result.created} recommendation(s) from nightly insights.`);
      }
    } catch (err) {
      console.error(`[job] analyst sync failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  if (totals.created) console.log(`[job] analyst sync complete — ${totals.created} recommendation(s) across ${totals.sites} site(s).`);
  return totals;
}

// Website-wide Growth Opportunities (Analyst page, growth-opportunities.js)
// -> Action Center, weekly. Growth Opportunities is a read-time view over
// gsc_query_page (no cadence of its own — every call reflects the latest 30
// days), so this runs weekly rather than nightly: frequent enough to keep
// picking up newly-eligible opportunities as rankings move, without
// re-scoring the same mostly-unchanged month of GSC data every night the way
// the nightly analyst sync above does for genuinely new per-night insights.
//
// Same "recommendations only, never drafts" and best-effort-per-site
// discipline as runAnalystSyncForAllSites.
export async function runGrowthOpportunitiesSyncForAllSites() {
  const sites = await listConnectedSites();
  const totals = { sites: 0, created: 0, skipped: 0, ineligible: 0 };

  for (const site of sites) {
    try {
      const result = await syncGrowthOpportunitiesToActionCenter(site.id, { site });
      // Pages Google never shows get a link from a related page that earns clicks (agents/lib/zero-impression-pages.js).
      // Its own try: a failure here must not lose the growth sync's result for this site.
      try {
        const { syncZeroImpressionPages } = await import('./agents/lib/zero-impression-pages.js');
        const z = await syncZeroImpressionPages(site.id);
        if (z.created) console.log(`[job] zero-impression pages: site ${site.id} "${site.name}" queued ${z.created} link fix(es) (${z.invisible} invisible page(s)).`);
        result.created += z.created || 0;
      } catch (err) {
        console.error(`[job] zero-impression pages failed for site ${site.id} "${site.name}":`, err.message);
      }
      // Last, so it fills only the room everything above leaves.
      try {
        const { syncGrowthLinks } = await import('./agents/lib/link-growth.js');
        const g = await syncGrowthLinks(site.id, { site });
        if (g.created) console.log(`[job] growth links: site ${site.id} "${site.name}" had ${g.ready} fix(es) ready, queued ${g.created} link(s) to declining and nearly-first-page pages.`);
        result.created += g.created;
      } catch (err) {
        console.error(`[job] growth links failed for site ${site.id} "${site.name}":`, err.message);
      }
      totals.sites++;
      totals.created += result.created;
      totals.skipped += result.skipped;
      totals.ineligible += result.ineligible;
      if (result.created) {
        console.log(`[job] growth opportunities sync: site ${site.id} "${site.name}" created ${result.created} recommendation(s).`);
      }
    } catch (err) {
      console.error(`[job] growth opportunities sync failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  if (totals.created) console.log(`[job] growth opportunities sync complete — ${totals.created} recommendation(s) across ${totals.sites} site(s).`);
  return totals;
}

// The keyword schedule (agents/lib/keyword-schedule.js): per project, gather for the first 30 days, then every 14 days queue the
// next half of the keywords, book each blog its day, and count how the last batch did. Runs daily in the growth-sync cron slot.
export async function runKeywordScheduleForAllSites({ listAllSites = listConnectedSites } = {}) {
  const { runKeywordScheduleForSite, measureKeywordImpressions } = await import('./agents/lib/keyword-schedule.js');
  const totals = { sites: 0, queued: 0, booked: 0, measured: 0 };
  for (const site of await listAllSites()) {
    try {
      const { getSiteById } = await import('./store/read.js');
      const fresh = (await getSiteById(site.id)) || site;
      // Evaluate first: a keyword judged 'replace' today is replaced by the fresh ones this same run ships.
      const m = await measureKeywordImpressions(site.id);
      const r = await runKeywordScheduleForSite(site.id, fresh);
      totals.sites++; totals.queued += r.queued; totals.booked += r.booked; totals.measured += m.measured;
      if (r.queued || r.booked || m.measured) console.log(`[job] keyword schedule: site ${site.id} "${site.name}" ${r.phase} (day ${r.day}): queued ${r.queued}, booked ${r.booked} blog day(s), measured ${m.measured} keyword(s) (${m.retained} kept, ${m.weak} to improve, ${m.replaced} replaced).`);
    } catch (err) {
      console.error(`[job] keyword schedule failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

/** Judges waiting keywords in the worker's day, every project getting an equal share of the time. A topics-only project (client-topics.js) never ships these, so it is skipped, unless it turns them into landing pages. */
export async function judgeOpenKeywordsForAllSites({ budgetMs }) {
  const { topicsOnlyFor, topicsAsLandingFor } = await import('./agents/lib/client-topics.js');
  const sites = (await listConnectedSites()).filter((s) => !topicsOnlyFor(s) || topicsAsLandingFor(s));
  const endsAt = Date.now() + budgetMs;
  for (const [i, site] of sites.entries()) {
    try {
      const r = await judgeOpenKeywords(site.id, { deadlineAt: Date.now() + (endsAt - Date.now()) / (sites.length - i) });
      if (r.waiting) console.log(`[judge-keywords] site ${site.id} "${site.name}": ${r.judged} of ${r.waiting} waiting keyword(s) judged, ${r.fits} fit the business${r.failed ? `, ${r.failed} not answered` : ''}`);
    } catch (err) { console.error(`[judge-keywords] site ${site.id} "${site.name}" failed:`, err.message); }
  }
}

// Content-gap autonomous shipping, weekly discovery half — runs alongside
// growthOppsSync in the same Monday cron slot (server/cron.js). Records this
// week's real-GSC evidence for every still-pending keyword_gaps row and
// refreshes lazy classification, so qualifyAndShipContentGaps below always
// sees fresh data. This is discovery bookkeeping only — it never ships
// anything and never touches sites.keyword_gap_ship_cycle_last_done.
export async function runKeywordGapDiscoveryRefreshForAllSites() {
  const sites = await listConnectedSites();
  const totals = { sites: 0, gaps: 0, observed: 0, classified: 0 };
  for (const site of sites) {
    try {
      const result = await refreshPendingKeywordGapObservations(site.id);
      totals.sites++;
      totals.gaps += result.gaps;
      totals.observed += result.observed;
      totals.classified += result.classified;
    } catch (err) {
      console.error(`[job] keyword-gap discovery refresh failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  if (totals.observed) console.log(`[job] keyword-gap discovery refresh complete — ${totals.observed} observation(s) recorded across ${totals.sites} site(s).`);
  return totals;
}

// AI visibility: drafts for the prompts someone ticked on the AI visibility page and left for the
// daily run (ai_tracked_prompts.ship_requested_at, migration 205). Runs in the morning pass just
// before autonomous shipping, so the drafts it makes are in Action Center when shipping looks.
// Capped per site per run so one long tick-list cannot burn a day's LLM budget in one go.
// Deps injectable, same shape as runKeywordGapShipCycleForAllSites (job.js cannot be loaded under
// the test loader, see that function's note).
// True for every site that ships unattended; false for a site that needs approval before anything is written (strict-topics, review-first). Decided from the site's own config.
async function promptsShipUnattended(site) {
  const [{ topicsOnlyFor, topicsAsLandingFor }, { isReviewFirst }] = await Promise.all([import('./agents/lib/client-topics.js'), import('./lib/ship-mode.js')]);
  // A landing-page site: queued too, so the worker drafts it in its own hours (drafting it here, in the morning, failed every day with the laptop closed). Approval is unchanged.
  return topicsAsLandingFor(site) || (!topicsOnlyFor(site) && !isReviewFirst(site));
}

export async function runAiVisibilityShipForAllSites({
  listAllSites = listConnectedSites,
  listAwaiting = async (siteId, limit) => (await import('./store/ai-recommendation.js')).listPromptsAwaitingShip(siteId, limit),
  // Every site except one that needs approval (strict-topics or review-first, e.g. MOBILISE) ships prompts unattended: the prompt becomes an open blog recommendation in the
  // normal blog lane (blog day, its ceiling and gates). Those sites keep getting a draft for a person to approve.
  ship = async (siteId, prompt, site = null) => {
    const store = await import('./store/ai-recommendation.js');
    const { shipPromptDraft } = await import('./agents/lib/ai-visibility-ship.js');
    if (!site || !(await promptsShipUnattended(site))) return shipPromptDraft(siteId, prompt, store);
    const { queuePromptBlogRecommendation } = await import('./agents/lib/analyst-seo-mapping.js');
    return shipPromptDraft(siteId, prompt, { ...store, queueRecommendation: (pr) => queuePromptBlogRecommendation(siteId, site, pr) });
  },
  perSiteLimit = 100,
  // Queues the most worth-covering missing prompts itself (see pickMissingPrompts), so drafting does not wait for someone to tick them. Stops while a site already has
  // maxOpenBlogDrafts blog drafts waiting for a person.
  autoQueue = async (siteId, limit, maxOpen, site = null) => {
    const store = await import('./store/ai-recommendation.js');
    // A site that ships unattended: only the prompt blogs waiting for their prompt day count (the keyword blogs have their own lane and must not starve this one).
    // A site that needs approval: the blog drafts waiting for a person.
    const unattended = Boolean(site && await promptsShipUnattended(site));
    const open = unattended ? await store.countOpenPromptRecommendations(siteId) : await store.countOpenBlogDrafts(siteId);
    if (open >= maxOpen) return 0;
    const { pickMissingPrompts } = await import('./agents/lib/ai-visibility-ship.js');
    const ids = pickMissingPrompts(await store.listPromptsWithRuns(siteId), Math.min(limit, maxOpen - open), await store.listPromptIdsWithRecommendation(siteId));
    return (await store.requestPromptShip(siteId, ids)).length;
  },
  autoQueueLimit = Number(process.env.AI_VISIBILITY_AUTO_QUEUE_PER_RUN ?? 100),
  maxOpenBlogDrafts = Number(process.env.AI_VISIBILITY_MAX_OPEN_BLOG_DRAFTS ?? 100),
} = {}) {
  const sites = await listAllSites();
  const totals = { sites: 0, drafted: 0, failed: 0, queued: 0 };
  for (const site of sites) {
    try {
      if (autoQueueLimit > 0) {
        const queued = await autoQueue(site.id, autoQueueLimit, maxOpenBlogDrafts, site).catch((err) => { console.error(`[job] ai-visibility auto-queue failed for site ${site.id}:`, err.message); return 0; });
        totals.queued += queued;
      }
      const awaiting = await listAwaiting(site.id, perSiteLimit);
      if (!awaiting.length) continue;
      totals.sites++;
      let drafted = 0;
      for (const prompt of awaiting) {
        const r = await ship(site.id, prompt, site);
        if (r.ok) { totals.drafted++; drafted++; } else totals.failed++;
      }
      console.log(`[job] ai-visibility ship: site ${site.id} "${site.name}" drafted ${drafted} of ${awaiting.length} prompt(s).`);
    } catch (err) {
      console.error(`[job] ai-visibility ship failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

// Content-gap autonomous shipping — runs every Monday, for every eligible
// site, alongside the weekly discovery refresh above. Previously gated by a
// per-site 14-day cooldown on sites.keyword_gap_ship_cycle_last_done
// (migration 129), on the theory that discovery ran every 14 days so
// shipping should only check in every 14 days too. That theory was wrong in
// practice: discovery (keyword_clustering.py's RECLUSTER_INTERVAL_DAYS) runs
// weekly, and qualifyAndShipContentGaps already has its own evidence-based
// qualification gate (observation_count >= 2, relevance, non-decreasing
// demand) plus per-gap idempotency (a shipped gap moves to status='approved'
// and drops out of getKeywordGaps(siteId, 'pending_review'), so it can never
// be shipped twice) — the site-level cooldown on top of that just meant most
// Mondays silently shipped nothing for a site regardless of how many gaps
// had newly qualified. Removed; sites.keyword_gap_ship_cycle_last_done is
// still written, now purely as a "last shipped at" audit timestamp, read by
// nothing.
// Deps are injectable (matching queueDesignAgentDerivationsForAllSites'
// shape) so this can be unit-tested with plain fakes — job.js's own import
// graph reaches openai's formdata-node dependency, which fails to load
// under node:test's module-mocking loader (see job.design-agent-eligibility
// .test.js's precedent), so mock.module is not an option here.
export async function runKeywordGapShipCycleForAllSites({
  listAllSites = listConnectedSites,
  shipForSite = qualifyAndShipContentGaps,
  markShipped = (siteId) => query('UPDATE sites SET keyword_gap_ship_cycle_last_done = now() WHERE id = $1', [siteId]),
} = {}) {
  const sites = await listAllSites();
  const totals = { sites: 0, shipped: 0 };
  for (const site of sites) {
    try {
      const result = await shipForSite(site.id, site);
      await markShipped(site.id);
      totals.sites++;
      totals.shipped += result.shipped;
      if (result.shipped) {
        console.log(`[job] keyword-gap ship cycle: site ${site.id} "${site.name}" shipped ${result.shipped} of ${result.candidates} qualified gap(s).`);
      }
    } catch (err) {
      console.error(`[job] keyword-gap ship cycle failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

// Reads the Analyst service's own insights endpoint (GET /clients/{client_id}
// /insights — data-analyst-agent/app/api/routes/dashboard.py's
// _recent_insights, the same recent-insights read GET /dashboard/{client_id}
// itself builds from). Uses the shared admin-key-injecting client
// (lib/data-analyst-client.js) like every other Node->Python call — a
// hand-rolled fetch() here previously sent no X-Admin-Key at all, which
// get_active_client's require_admin_key dependency rejects on every
// /clients/{client_id}/* route.
export async function fetchAnalystInsights(siteId) {
  // Every fresh insight, paged (the plain endpoint is a 200-row dashboard cap that hides eligible findings on a noisy night).
  const { fetchAllFreshInsights } = await import('./lib/analyst-insight-feed.js');
  const { maxInsightAgeDays } = await import('./lib/analyst-insight-freshness.js');
  const { insights } = await fetchAllFreshInsights(siteId, { call: callDataAnalystAgent, sinceDays: Math.max(1, Math.ceil(maxInsightAgeDays())) });
  return insights;
}

// The SHIPPING half of the day, deliberately separated from the DETECTION
// half (runDailyAgentAnalysisForSite, 07:00). This is what turns the
// recommendations that morning found into a real branch + PR, highest
// priority first: listOpenRecommendations already orders high -> medium ->
// low, and auto-remediation takes the first N within the site's daily budget
// off that ordered list, so severity ordering needs no second implementation
// here.
//
// Per-site isolation is the point of the loop: one tenant's revoked token,
// conflicted batch branch, or unreachable repo must never stop another
// tenant's PR from being opened. Same shape as every other *ForAllSites
// runner in this file.
//
// Repo-connected rather than listConnectedSites' GSC/GA4 filter — the same
// choice runPrStatusPollForAllSites makes below, and for the same reason:
// whether a site can have work SHIPPED depends on repo_owner/repo_name.
// A site with analytics but no repo has nothing to push to, and
// autoRemediateSafeRecommendations' own auto_remediation_enabled gate stays
// the real opt-in on top of that.
// Optional platform-wide safety ceiling on top of every site's own
// auto_remediation_daily_limit (item 7a) — unset by default, in which case
// globalRemainingSeed() returns Infinity and behavior is byte-for-byte
// unchanged from before this existed. Each site's per-site budget is still
// the precise control; this is a blunt additional backstop for "the total
// across every onboarded site got too large," not a replacement for it.
// Seeded from a real count of today's already-shipped drafts (not reset to
// 0) so the hourly catch-up loop below correctly resumes the same day's
// running total rather than re-granting a fresh ceiling every time it fires.
// Counts EVERY autonomous shipping lane, not just auto-remediation's — the
// same canonical source list agents/lib/auto-remediation.js sizes its own
// per-site budget against (server/lib/autonomous-quota.js), imported rather
// than re-listed here: a locally re-declared copy previously went stale and
// silently dropped 'learned-repair', 'content-repair',
// 'template-capability-repair' and 'design-agent' from the platform-wide
// ceiling while the per-site budget still counted them.
async function globalRemainingSeed() {
  const ceiling = Number(process.env.AUTO_REMEDIATION_GLOBAL_DAILY_CEILING);
  if (!Number.isFinite(ceiling) || ceiling < 0) return Infinity;
  // Drafts-table spend (auto-remediation, analyst-keyword-gap, learned-repair
  // once shipped, design-agent) plus the file-edits queue's own spend
  // (content-repair, template-capability-repair — see
  // store/shipping-queue.js's countShippedFileEditsTodayAllSites for why that
  // second count exists and why it is scoped to kind:'file-edits' only, to
  // avoid double-counting learned-repair's shipped queue rows against the
  // drafts row that same fix already produced).
  const [draftsShipped, fileEditsShipped] = await Promise.all([
    countDraftsBySourceTodayAllSites(AUTONOMOUS_DRAFT_SOURCES),
    countShippedFileEditsTodayAllSites(),
  ]);
  return Math.max(0, ceiling - draftsShipped - fileEditsShipped);
}

// Runs server/scripts/repair-template-capability.js's core for every
// repo-connected site — the shared-template ('site-fact') half of the
// capability-repair story, distinct from autoHealFileMapping/
// autoHealNewContentTarget (implementers/lib/discover-*.js, already run
// inline inside every recommendation-gates.js pass, no separate cron entry
// needed). It still gets its own step here, run BEFORE
// runAutoRemediationForAllSites in the same morning chain (see cron.js) —
// not because it opens its own PR any more (it doesn't: like
// repair-site-content-live.js, its edits are queued via
// store/shipping-queue.js and shipped in the SAME single batch/PR the
// shipping run below opens), but because unblocking a capability gap here is
// what lets THIS SAME morning's auto-remediation pass actually draft the
// recommendations that gap was blocking.
// Per-site error isolation, same as every other *ForAllSites function: one
// site's repo failure must never cost every other site its own run.
export async function runTemplateCapabilityRepairForAllSites() {
  const { repairTemplateCapabilitiesForSite } = await import('./scripts/repair-template-capability.js');
  const sites = (await listSites()).filter((s) => s.repo_owner && s.repo_name && isActiveSite(s));
  const results = [];
  for (const site of sites) {
    try {
      const report = await repairTemplateCapabilitiesForSite(site.id);
      const queuedCount = report.queued ? 1 : 0;
      const fixedCount = report.plumbingGapsFixed.length + report.safeCapabilityGapsRepaired.length;
      if (queuedCount || fixedCount) {
        console.log(`[job] template-capability-repair site ${site.id} "${site.name}": ${fixedCount} config fix(es), ${queuedCount ? 'queued for the shared shipping run' : 'nothing queued'}, ${report.architecturalGapsBlocked.length} still needing a human decision.`);
      }
      results.push({ siteId: site.id, ...report });
    } catch (err) {
      console.error(`[job] template-capability-repair failed for site ${site.id} "${site.name}":`, err.message);
      results.push({ siteId: site.id, error: err.message });
    }
  }
  return results;
}

// Runs the role-correction pass (server/scripts/repair-design-profile-roles.js)
// against every site with a stored design profile, every morning — the
// role-mismatch defect it fixes (a real, live class assigned to the wrong
// typography slot) is a property of the DERIVATION, so it can recur on any
// site whenever its profile is re-derived (queueDesignProfileRescanForAllSites,
// weekly). Deliberately runs BEFORE runContentRepairForAllSites in the same
// morning chain, so content-repair always re-renders shipped content through
// whatever this pass just corrected, never a stale template.
export async function runDesignProfileRoleCorrectionForAllSites() {
  const { repairDesignProfileRolesForSites } = await import('./scripts/repair-design-profile-roles.js');
  const { rows: sites } = await query(`select * from sites
     where url_file_map->'siteRoot'->'designProfile' is not null order by id`);
  const result = await repairDesignProfileRolesForSites(sites, { commit: true });
  if (result.changed) {
    console.log(`[job] design-profile role correction: ${result.changed}/${result.examined} site(s) had role corrections, ${result.failed} failed.`);
  }
  return result;
}

// The systemic counterpart to repair-design-profile-roles.js's morning role
// re-verification (see queueDesignProfileRescanForAllSites/cron.js): correcting
// the STORED templates fixes what a site generates from now on, but content
// already spliced into the repo before the correction stays wrong until
// something re-renders it. This is that something, run every morning against
// every connected site rather than once by hand — the exact repair used to fix
// zunkireelabs.com's shipped content (component-template restyling,
// visible_faq_cap enforcement, blog front-matter contract, directory-collection
// self-inclusion, and unresolved-placeholder/fabricated-competitor removal),
// now automated. See scripts/repair-site-content-live.js's own module comment.
//
// Queues, never ships. repairSiteContentLive computes and validates its
// edits here but no longer commits or opens a PR — it enqueues them onto the
// shared shipping queue (source='content-repair', migration 148) for the
// 07:00 auto-remediation run to include in that day's ONE batch/commit/PR
// alongside every other autonomous lane. This is one of the two
// previously-independent PR-opening paths closed for "one build, one
// commit, one PR" (the other is learned-repair.js).
export async function runContentRepairForAllSites() {
  const { repairSiteContentLive } = await import('./scripts/repair-site-content-live.js');
  const sites = (await listSites()).filter((s) => s.repo_owner && s.repo_name && isActiveSite(s));
  const results = [];
  for (const site of sites) {
    try {
      const report = await repairSiteContentLive(site.id);
      if (report.queued) {
        console.log(`[job] content-repair site ${site.id} "${site.name}": ${report.changedFiles.length} file(s) repaired, queued (shipping_queue #${report.queued.id}) for the 07:00 shared shipping run — no PR opened here.`);
      }
      results.push(report);
    } catch (err) {
      console.error(`[job] content-repair failed for site ${site.id} "${site.name}":`, err.message);
      results.push({ siteId: site.id, error: err.message });
    }
  }
  return results;
}

// Daily counterpart to runTemplateCapabilityRepairForAllSites above — runs
// right after it so it sees the SAME morning's freshly-healed config
// (autoHealNewContentTarget/autoHealFileMapping already ran, any
// architectural gap already got its capability-repair job dispatched).
// Re-validates every open, currently-blocked recommendation against that
// live state and writes back whatever changed: a block whose root cause got
// fixed clears (the recommendation re-enters the normal risk-tier/shipping
// flow the same morning), one that regressed re-blocks. Excludes
// content-gap-derived rows on purpose — those get their own slower weekly
// pass (see refreshContentGapRecommendationsForAllSites) so a topic
// approved last week isn't re-validated every single day for no reason.
// Never touches anything already shipped/merged/closed: refreshBlockedRecommendations
// only ever reads/writes status = 'open' rows.
export async function refreshBlockedRecommendationsForAllSites() {
  const sites = (await listSites()).filter((s) => s.repo_owner && s.repo_name && isActiveSite(s));
  const results = [];
  for (const site of sites) {
    try {
      const result = await refreshBlockedRecommendations(site.id, { excludeDetectingAgent: 'analyst-keyword-gaps' });
      if (result.checked) {
        console.log(`[job] blocked-recommendation refresh site ${site.id} "${site.name}": ${result.checked} checked, ${result.updated} unblocked/updated.`);
      }
      results.push({ siteId: site.id, ...result });
    } catch (err) {
      console.error(`[job] blocked-recommendation refresh failed for site ${site.id} "${site.name}":`, err.message);
      results.push({ siteId: site.id, error: err.message });
    }
  }
  return results;
}

// Weekly counterpart, scoped to exactly the rows the daily pass above
// excludes: recommendations created by createActionCenterRecommendationForGap
// (analyst-seo-mapping.js) — blog-outline, landing-page, comparison-page,
// gap-based faq. These are never re-detected by any daily agent (content-gap
// approval is a one-time human/MCP action, not part of the grounded
// detection pass), so without this they'd stay frozen on whatever
// blocked_reason they had at approval time forever. Weekly matches the cadence
// content itself is meant to be revisited on, mirroring the existing
// weekly design-context rescan pattern in cron.js.
export async function refreshContentGapRecommendationsForAllSites() {
  const sites = (await listSites()).filter((s) => s.repo_owner && s.repo_name && isActiveSite(s));
  const results = [];
  for (const site of sites) {
    try {
      const result = await refreshBlockedRecommendations(site.id, { onlyDetectingAgent: 'analyst-keyword-gaps' });
      if (result.checked) {
        console.log(`[job] content-gap recommendation refresh site ${site.id} "${site.name}": ${result.checked} checked, ${result.updated} unblocked/updated.`);
      }
      results.push({ siteId: site.id, ...result });
    } catch (err) {
      console.error(`[job] content-gap recommendation refresh failed for site ${site.id} "${site.name}":`, err.message);
      results.push({ siteId: site.id, error: err.message });
    }
  }
  return results;
}

// Shared by both shipping loops below. Nests the per-site lock inside a
// per-CREDENTIAL lock (see ship-window.js's GITHUB_CREDENTIAL_LOCK_JOB_NAME
// for why the credential lock exists at all): a site never ships without
// first holding the budget its GitHub calls will actually spend from.
// Acquire order matters here — credential outside, site inside — so two
// sites sharing one credential contend on the SAME outer lock and are
// serialized by it, while two sites on distinct credentials never share a
// key and never wait on each other.
// shipSiteWithLocks under a per-site time budget (see lib/site-run.js). Resolves { timedOut: true } when the
// site overran, otherwise what shipSiteWithLocks returns. An abandoned run can still ship after we stop
// waiting, so callers re-read the platform-wide remainder from the database rather than assuming zero.
async function shipWithDeadline(site, globalRemaining, { drainOnly = false, windowEndsAt = null } = {}) {
  // The worker's cut-off also bounds the item loop: the item in hand finishes (its draft goes into the day's batch), no new item starts after the cut-off.
  const run = await runSiteWithDeadline(site, ({ deadlineAt }) => shipSiteWithLocks(site, globalRemaining, { deadlineAt: windowEndsAt ? Math.min(deadlineAt ?? Infinity, windowEndsAt) : deadlineAt, drainOnly }),
    { label: 'shipping run', timeoutMs: SHIP_SITE_TIMEOUT_MS, onTimeout: recordSiteRunTimeout });
  if (run.timedOut) return { timedOut: true };
  if (!run.ok) throw run.error;
  return run.value;
}

// 60 minutes per project per pass (was 30). An item takes about 8 minutes end to end (2026-11-27: the design preview alone is about 6), so 30 minutes ended a pass after 4 of a
// project's 60 queued items. Projects now run up to SHIP_SITE_CONCURRENCY at a time, so a longer slice no longer makes the others wait for it.
const SHIP_SITE_TIMEOUT_MS = Number(process.env.SHIP_SITE_TIMEOUT_MS) || 60 * 60 * 1000;
// A shipping run still pending this long after its own time limit is hung: its credential and site leases stop being renewed (lib/job-lock.js maxHoldMs) so other projects are not blocked by it.
const SHIP_LOCK_MAX_HOLD_MS = SHIP_SITE_TIMEOUT_MS + 15 * 60 * 1000;
async function shipSiteWithLocks(site, globalRemaining, { deadlineAt = null, drainOnly = false } = {}) {
  const { ran: credRan, result } = await withJobLock(
    jobKeyFor(GITHUB_CREDENTIAL_LOCK_JOB_NAME, rateLimitKey(site)),
    () => withJobLock(
      jobKeyFor(SHIP_LOCK_JOB_NAME, site.id),
      async () => {
        // Arbitration runs INSIDE the site's ship lock and immediately
        // before shipping. That position is the only correct one: it has to
        // see the whole set of proposals (so it cannot run while they are
        // still being produced) and it has to settle them before any one is
        // drafted (or the losing proposal has already cost a generation).
        //
        // Flag-gated and best-effort — a site whose contests could not be
        // arbitrated ships exactly as it did before, by first-come.
        await runWorkArbiter(site.id, { site }).catch((err) =>
          console.warn(`[work-arbiter] site ${site.id}: ${err.message}`));
        // What a person approved (Content picks and design choices) is built here, once a day, before the safe auto-fixes, so
        // it lands in the same branch and pull request. Approved after today's run? It waits for tomorrow's. Best-effort:
        // a failure here must never stop the rest.
        await buildApprovedForToday(site)
          .then((r) => {
            if (r.skipped) return;
            const n = (x) => (x ? `built ${x.built}, ${x.withdrawn ?? x.backToPerson ?? 0} sent back, ${x.retryLater} retry later` : 'none');
            console.log(`[approved] site ${site.id}: picks ${n(r.picks)}; design choices ${n(r.choices)}`);
          })
          .catch((err) => console.warn(`[approved] site ${site.id}: ${err.message}`));
        return autoRemediateSafeRecommendations(site.id, { globalRemaining, deadlineAt, drainOnly });
      },
      { maxHoldMs: SHIP_LOCK_MAX_HOLD_MS },
    ),
    { maxHoldMs: SHIP_LOCK_MAX_HOLD_MS },
  );
  if (!credRan) return { ran: false, reason: 'credential-locked' };
  const { ran: siteRan, result: siteResult } = result;
  if (!siteRan) return { ran: false, reason: 'site-locked' };
  return { ran: true, result: siteResult };
}

// Runs after every ship attempt (scheduled run and catch-up guard alike),
// right where result.shipped is known. detectNotificationEvents can't do this
// itself — it runs earlier in the daily chain (runDailyJobForSite), before
// runAutoRemediationForAllSites ships anything — so this stays inline here
// rather than forcing a bad fit into that function. Same cooldown pattern
// (hasRecentNotification) as every other notification type in detect.js:
// once per site per day is enough, so a re-check by the catch-up guard an
// hour later doesn't refire the same alert.
// `shipped` must be the site's TOTAL for the day, not just one call's
// increment — the catch-up guard's own ship is normally a small top-up on
// top of whatever the morning run already shipped, and comparing that
// increment alone against the full daily target would misfire on a perfectly
// healthy day.
// Shipping is held (on purpose) for a project whose design could not be captured after every retry. Say so, once
// per episode, so a person looks instead of the project silently going without fixes.
async function alertIfDesignCaptureHeld(site) {
  try {
    if (await designCaptureNeedsPerson(site)) await notifyDesignCaptureHeld(site);
  } catch (err) {
    console.warn(`[job] design-capture-held check failed for site ${site.id}:`, err.message);
  }
}

const SHIP_STALL_COOLDOWN_DAYS = 1;
const SHIP_STALL_STAFF_LOOKBACK_DAYS = 3;
// Judged on the whole day, not the run that just ended: a late run with nothing left is not a stall.
async function alertIfShipStalled(site) {
  const shipped = await countDeliveredToday(site.id, site.timezone || 'UTC');
  const stallEvent = checkShipStall({ site, shipped });
  if (!stallEvent) return;
  const alreadyNotified = await hasRecentNotification(site.id, stallEvent.type, SHIP_STALL_COOLDOWN_DAYS);
  // Read BEFORE today's notification is written below, so a row found here is an earlier day's.
  const stalledEarlier = alreadyNotified ? false : await hasRecentNotification(site.id, stallEvent.type, SHIP_STALL_STAFF_LOOKBACK_DAYS);
  if (alreadyNotified) return;
  await deliverToAllChannels(site.id, [stallEvent])
    .catch((err) => console.error(`[job] ship-stall alert delivery failed for site ${site.id}:`, err.message));
  if (!isNotificationSuppressed(site) && shouldNotifyStaffOfStall({ stallEvent, alreadyNotifiedToday: alreadyNotified, stalledEarlier })) {
    try {
      const causes = await recentFailureCauses(site.id);
      await sendStaffShipStallEmail({ siteName: site.name, days: 2, causes: causes.map((c) => ({ reason: c.reason, n: c.n })) });
    } catch (err) {
      console.error(`[job] staff ship-stall email failed for site ${site.id}:`, err.message);
    }
  }
}

// EVERY scheduled shipping attempt leaves a row, including the ones that never started. A site skipped because another site held
// its GitHub credential, because the morning window had closed, or because the platform ceiling was reached used to leave nothing
// at all, so "why did this project not run today?" (Zunkiree, 2026-11-21) could not be answered from the database. Same table as a
// real run (auto_remediation_runs): attempted 0, stopped_reason = the reason code, selection.runSkipped = true. Best effort and
// never throws: recording must not be able to break shipping.
export const SKIP_REASON = Object.freeze({
  CREDENTIAL_LOCKED: 'credential-locked', SITE_LOCKED: 'site-locked', WINDOW_CLOSED: 'window-closed',
  CEILING_REACHED: 'global-ceiling-reached', TIMED_OUT: 'timed-out', RUN_ERROR: 'run-error',
});
export async function recordSkippedShipRun(site, reason, detail = null, { drainOnly = false, record = recordAutoRemediationRun } = {}) {
  try {
    const at = new Date();
    await record(site.id, {
      startedAt: at, finishedAt: at, attempted: 0, shipped: 0, failed: 0, refused: 0, skipped: 0,
      dailyLimit: site.auto_remediation_daily_limit ?? null, stoppedReason: reason,
      selection: { runSkipped: true, reason, detail: detail ? sanitizeForCustomer(String(detail).slice(0, 300), 'The run failed before it started; see the server log.') : null, scheduledAt: at.toISOString(), lane: drainOnly ? 'drain-only' : 'full' },
    });
  } catch { /* observability must never break the run */ }
}

// drainOnly: ship only what the shared queues already hold (repairs, learned repairs); generate nothing new inline. Used by the
// pipeline's 11:00 run, where new fixes come only from the PREPARE stage.
export async function runAutoRemediationForAllSites({ windowEndsAt = null, drainOnly = false } = {}) {
  await resumeDueAutoRemediationPauses().catch((err) => console.error('[job] resumeDueAutoRemediationPauses failed:', err.message));
  // Most important open work first (open high-priority recommendations per site), the daily rotation breaking ties. If the count cannot be read the order is
  // simply today's rotation, as before.
  const urgency = await query(`SELECT site_id, count(*)::int AS n FROM recommendations WHERE status = 'open' AND priority = 'high' GROUP BY site_id`)
    .then((r) => new Map(r.rows.map((row) => [row.site_id, row.n]))).catch(() => new Map());
  // Then whoever was served longest ago today goes first (the day record knows each project's last pass). Unreadable: the urgency order stands.
  const servedAt = await (async () => {
    const { cycleDateIn } = await import('./lib/delivery-cycle.js');
    const { workerSessionTimezone } = await import('./lib/worker-session.js');
    const { rows } = await query(`SELECT site_id, last_pass_at FROM delivery_cycles WHERE cycle_date = $1 AND last_pass_at IS NOT NULL`, [cycleDateIn(workerSessionTimezone())]);
    return new Map(rows.map((r) => [r.site_id, new Date(r.last_pass_at).getTime()]));
  })().catch(() => new Map());
  const sites = orderByTurn(orderByUrgency(rotateForToday((await listSites()).filter(isShippable)), urgency), servedAt);
  const results = [];
  let globalRemaining = await globalRemainingSeed();
  const unreachable = [];
  // UP TO SHIP_SITE_CONCURRENCY (default 3, max 4) PROJECTS AT ONCE. One project after another gave each a 30-minute slice and about four passes a day, so a project
  // with 60 items queued got through 4 (2026-11-27) while the Claude worker's lanes sat idle. Each project already has its own ship lock and its own time limit; two
  // projects that share one GitHub credential are never run together (their rate-limit tracking would blind-side each other, see shipSiteWithLocks). With a finite platform-wide
  // daily ceiling the run stays one project at a time, because several in flight could each spend the same remaining budget. SHIP_SITE_CONCURRENCY=1 restores the old order.
  const concurrency = Number.isFinite(globalRemaining) ? 1 : Math.max(1, Math.min(Number(process.env.SHIP_SITE_CONCURRENCY) || 3, 4));
  const processSite = async (site) => {
    try {
      // Per-SITE lock nested inside a per-CREDENTIAL lock (shipSiteWithLocks
      // above). The work this protects (a GitHub App token's budget, one
      // batch branch) is per-tenant, so a single platform-wide key made one
      // slow tenant stall every other tenant's PR for the rest of the pass —
      // but two tenants sharing one actual credential (see
      // GITHUB_CREDENTIAL_LOCK_JOB_NAME) must still ship one at a time, or
      // each process's own in-memory rate-limit tracking blind-sides the
      // other's. The cross-process protection either lock exists for (the
      // 2026-09-08 laptop-vs-VPS double-run) is unchanged: two processes
      // still cannot ship the same site, or spend the same credential's
      // budget, at the same time.
      const outcome = await shipWithDeadline(site, globalRemaining, { drainOnly, windowEndsAt });
      if (outcome.timedOut) { await recordSkippedShipRun(site, SKIP_REASON.TIMED_OUT, 'The project\'s shipping run exceeded its time limit and was left behind.', { drainOnly }); results.push({ siteId: site.id, error: 'timed-out' }); globalRemaining = await globalRemainingSeed(); return; }
      const { ran, reason, result } = outcome;
      if (!ran) {
        console.log(`[job] auto-remediation site ${site.id} "${site.name}" skipped — ${reason === 'credential-locked' ? 'another site sharing its GitHub credential is shipping right now' : "another process holds this site's shipping lock"}`);
        await recordSkippedShipRun(site, reason === 'credential-locked' ? SKIP_REASON.CREDENTIAL_LOCKED : SKIP_REASON.SITE_LOCKED,
          reason === 'credential-locked' ? 'Another project sharing this project\'s GitHub credential was shipping at the time.' : 'Another process held this project\'s shipping lock.', { drainOnly });
        results.push({ siteId: site.id, skipped: reason === 'credential-locked' ? 'credential-locked' : 'locked' });
        return;
      }
      globalRemaining -= result.shipped || 0;
      if (result.stoppedReason === 'onboarding-analysis-pending') await alertIfDesignCaptureHeld(site);
      if (result.attempted || result.shipped) {
        console.log(`[job] auto-remediation site ${site.id} "${site.name}": attempted ${result.attempted}, shipped ${result.shipped}, failed ${result.failed}${result.stoppedReason ? ` (stopped: ${result.stoppedReason})` : ''}`);
      }
      if (result.stoppedReason === 'site-unreachable') {
        // Everyone else goes first; this client's site is tried again below.
        unreachable.push(site);
        return;
      }
      await alertIfShipStalled(site);
      results.push({ siteId: site.id, ...result });
      // Its hour ended with items left: back in line now. It used to wait for every other project to finish first (2026-12-25: Zunkiree idle from 12:27 to 14:20).
      // Only inside a window, which is what ends the line; and only if it did something, so a stuck project cannot spin.
      return windowEndsAt && result.stoppedReason === 'site-time-limit' && result.attempted > 0 ? 'again' : null;
    } catch (err) {
      console.error(`[job] auto-remediation failed for site ${site.id} "${site.name}":`, err.message);
      await recordSkippedShipRun(site, SKIP_REASON.RUN_ERROR, err.message, { drainOnly });
      results.push({ siteId: site.id, error: err.message });
    }
  };
  await runSitesConcurrently({
    sites, concurrency, keyOf: rateLimitKey, processSite,
    halt: () => (windowClosed(windowEndsAt) ? 'window' : (globalRemaining <= 0 ? 'ceiling' : null)),
    onError: (site, err) => console.error(`[job] auto-remediation: unexpected error for site ${site.id}:`, err.message),
    onHalt: async (reason, notStarted) => {
      if (reason === 'window') console.log(`[job] auto-remediation: the morning window is closed — ${notStarted.length} site(s) not started this run; the hourly catch-up picks them up and they go earlier tomorrow.`);
      else console.log(`[job] auto-remediation: platform-wide daily ceiling reached — skipping remaining ${notStarted.length} site(s) this run.`);
      for (const site of notStarted) {
        await recordSkippedShipRun(site, reason === 'window' ? SKIP_REASON.WINDOW_CLOSED : SKIP_REASON.CEILING_REACHED,
          reason === 'window' ? 'The morning shipping window closed before this project was reached.' : 'The platform-wide daily ceiling was already reached.', { drainOnly }).catch(() => {});
      }
    },
  });
  // One more look at sites that could not be reached the first time round.
  for (const site of unreachable) {
    if (globalRemaining <= 0 || windowClosed(windowEndsAt)) break;
    try {
      const outcome = await shipWithDeadline(site, globalRemaining, { windowEndsAt });
      if (outcome.timedOut) { results.push({ siteId: site.id, error: 'timed-out' }); globalRemaining = await globalRemainingSeed(); continue; }
      const { ran, result } = outcome;
      if (!ran) { results.push({ siteId: site.id, skipped: 'locked' }); continue; }
      globalRemaining -= result.shipped || 0;
      if (result.stoppedReason === 'site-unreachable') {
        console.error(`[job] auto-remediation site ${site.id} "${site.name}": live site still unreachable on the second try — its work stays queued for the next run.`);
      }
      await alertIfShipStalled(site);
      results.push({ siteId: site.id, retriedAfterUnreachable: true, ...result });
    } catch (err) {
      console.error(`[job] auto-remediation retry failed for site ${site.id} "${site.name}":`, err.message);
      results.push({ siteId: site.id, error: err.message });
    }
  }
  return results;
}

// Catch-up guard for the shipping run above, mirroring runHourlyCatchupForAllSites'
// role for the morning job. Recorded engineering lesson
// (job-scheduling-reliability): cron alone is not a reliable trigger on a
// machine that sleeps, and this app is in fact hosted on one — a missed 13:00
// fire would otherwise mean a whole day with no PR and nothing to notice it.
//
// The guard asks what was DELIVERED today in the site's timezone (countDeliveredToday), against sites.auto_remediation_daily_limit: a refused or
// unpushed draft is not a fix, so it does not stop the retry. The run itself is still held to the ceiling by its slots (see
// isShipCatchupOwed). This also catches a run that shipped something but
// stopped short of the budget (the circuit breaker tripping mid-run is the
// common case), not just a run that shipped nothing at all. A site with
// budget left re-checks cheaply each hour, which is the same trade the
// narrative guard already makes, and is useful rather than wasteful: a
// recommendation detected later in the day still ships the same day, onto the
// same batch branch/PR.
export async function runAutoRemediationCatchupForAllSites(tz) {
  await resumeDueAutoRemediationPauses().catch((err) => console.error('[job] resumeDueAutoRemediationPauses failed:', err.message));
  const sites = rotateForToday((await listSites()).filter(isShippable));
  let globalRemaining = await globalRemainingSeed();
  for (const site of sites) {
    if (globalRemaining <= 0) {
      console.log('[job] auto-remediation catch-up: platform-wide daily ceiling already reached — skipping this pass.');
      break;
    }
    try {
      const alreadyShippedToday = await countDeliveredToday(site.id, site.timezone || tz);
      if (!isShipCatchupOwed({ site, alreadyShippedToday, fallbackTimezone: tz })) continue;

      // Same locks the scheduled run above takes (shipSiteWithLocks), which
      // is what makes this guard incapable of opening a second batch
      // alongside a run already in flight for this site, or spending a
      // credential another site is mid-batch against — in this process or
      // another one.
      const outcome = await shipWithDeadline(site, globalRemaining);
      if (outcome.timedOut) { globalRemaining = await globalRemainingSeed(); continue; }
      const { ran, result } = outcome;
      if (!ran) continue; // this site, or its GitHub credential, is already shipping right now
      globalRemaining -= result.shipped || 0;
      if (result.shipped) console.log(`[job] auto-remediation catch-up: site ${site.id} shipped ${result.shipped} after a missed ${SHIP_HOUR_LOCAL}:00 run`);
      await alertIfShipStalled(site);
    } catch (err) {
      console.error(`[job] auto-remediation catch-up failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
}

// Impact measurement's due-sweep, the sibling of runFixVerificationsForAllSites
// below. Also global rather than per-site: due-ness is per ROW (28 days after
// that draft's own merge), not per site, so there is nothing to iterate sites
// for. See agents/lib/fix-impact.js for why the delay is as long as it is.
export async function runFixImpactMeasurementsForAllSites() {
  try {
    return await runDueImpactMeasurements();
  } catch (err) {
    console.error('[job] fix impact measurement failed:', err.message);
    return [];
  }
}

// Proactive Design Agent trigger — scheduled at 06:00 local (cron.js), a full
// hour ahead of the 07:00 detect+ship pass. Before this existed, a site's
// design profile was only ever queued REACTIVELY, the first time a draft
// attempt hit resolveOrCreateComponentTemplate — which for a site with no
// profile yet meant the very same 07:00 pass that needed it, racing
// design-drift.js's bounded wait (DESIGN_AGENT_WAIT_MS) instead of having any
// real lead time. This gives every site connected before this run a full
// hour of head start, so by 07:00 its profile is normally already done and
// that bounded wait becomes a safety net for genuinely new same-morning
// sites, not the main path.
//
// Fire-and-forget: queues, does not wait — the always-running design-agent
// worker container drains the queue on its own schedule. One bad site's
// queue-insert failure must never block another site's.
//
// Also called directly (not just from the 06:00 sweep) the moment a site's
// repo gets connected — see routes/clients.js's repo-connect route — so a
// site added mid-day starts deriving its design profile right away instead
// of sitting unverified until the next 06:00 pass.
// Deps are injectable (same pattern as design-drift.js's
// resolveOrCreateComponentTemplate) so the eligibility gate itself —
// job.design-agent-eligibility.test.js — is unit-testable with plain
// imports. job.js's own import graph reaches openai's formdata-node
// dependency, which cannot load under node:test's module-mocking loader, so
// mock.module is not an option here the way it is for smaller modules.
export async function queueDesignAgentDerivationForSite(site, {
  hasUsableProfile = siteHasUsableDesignProfile,
  findQueuedProfileJob = getQueuedComponentTemplateJob,
  enqueueProfileJob = createDesignProfileJob,
  resolvePageUrl = sitePageUrl,
} = {}) {
  // Eligibility used to also require auto_remediation_enabled, on the
  // reasoning that a repo-connected site becomes eligible "the moment a
  // human has done the one-time auto-remediation review." The
  // design-integrity gate (design-drift.js's designReviewState,
  // validateAutoRemediationRequest in routes/clients.js) inverted that: a
  // site can no longer GET auto_remediation_enabled until its design has
  // been reviewed, and there is nothing to review until a profile has been
  // derived — so requiring auto_remediation_enabled here made this
  // permanently unreachable for every site going through this path,
  // deadlocked on itself. Derivation is read-only (it only writes
  // designProfile/componentTemplates config, never touches the live repo),
  // so it never needed that consent in the first place — only SHIPPING
  // styled markup does, and that is gated separately and directly at apply
  // time (backend.js's computeMarkerMerge / frontend.js's apply, both via
  // designReviewState). A connected repo is still required: this queues a
  // real Design Agent job against that repo's live pages.
  if (!site?.repo_owner || !site?.repo_name) return false;
  if (hasUsableProfile(site)) return false;
  try {
    const pending = await findQueuedProfileJob(site.id, DESIGN_PROFILE_JOB_KEY);
    if (pending) return false;
    await enqueueProfileJob(site.id, { requestedBy: null, pageUrl: resolvePageUrl(site) });
    return true;
  } catch (err) {
    console.error(`[job] could not queue design-profile derivation for site ${site.id}:`, err.message);
    return false;
  }
}

export async function queueDesignAgentDerivationsForAllSites({
  listAllSites = listSites,
  queueForSite = queueDesignAgentDerivationForSite,
} = {}) {
  // Matches queueDesignAgentDerivationForSite's own gate — no longer filters
  // on auto_remediation_enabled, for the same deadlock reason (see that
  // function's comment). A site awaiting its first design review is exactly
  // the site this daily sweep most needs to reach — without a profile it
  // can never move past 'unreviewed'.
  const sites = (await listAllSites()).filter((s) => s.repo_owner && s.repo_name);
  let queued = 0;
  for (const site of sites) {
    if (await queueForSite(site)) queued++;
  }
  if (queued) console.log(`[job] design-agent: queued ${queued} whole-site derivation(s) ahead of today's 07:00 run`);
  return { queued };
}

// Queues the FIRST design-profile derivation as part of onboarding itself
// (routes/clients.js's runBaselineSequence), not on a cron a new client may
// sit unqueued in front of for hours. This is the design-integrity-gate
// proposal's change 01: reading a client's design leads onboarding rather
// than trailing behind it — staff can review and sign off (change 04's
// gate) in the same sitting they connect GSC/GA4/the repo, before this
// site's agents are ever allowed to ship a single styled fix.
//
// Deliberately repo-INDEPENDENT, unlike queueDesignAgentDerivationForSite
// above: derivation only needs a reachable live URL to look at (sitePageUrl)
// — the repository is needed to SHIP a template, never to compose or review
// one, and per this platform's own account, no client site has a repo
// connected at onboarding time. Requiring one here would mean design review
// — and therefore the ability to ever enable autonomy — waits on a step
// that, for every real client today, hasn't happened yet.
export async function queueDesignProfileDerivationForOnboarding(site, {
  hasUsableProfile = siteHasUsableDesignProfile,
  findQueuedProfileJob = getQueuedComponentTemplateJob,
  enqueueProfileJob = createDesignProfileJob,
  resolvePageUrl = sitePageUrl,
} = {}) {
  const pageUrl = resolvePageUrl(site);
  if (!pageUrl) return false;
  if (hasUsableProfile(site)) return false;
  try {
    const pending = await findQueuedProfileJob(site.id, DESIGN_PROFILE_JOB_KEY);
    if (pending) return false;
    await enqueueProfileJob(site.id, { requestedBy: null, pageUrl });
    return true;
  } catch (err) {
    console.error(`[job] could not queue onboarding design-profile derivation for site ${site.id}:`, err.message);
    return false;
  }
}

// Design Context (design-agent/live-analysis/) is a durable asset, not
// derived fresh per draft — see live-analysis-handler.js's own comment.
// This is what keeps it current: once a week, every site whose profile is
// older than staleAfterMs gets a fresh live-site analysis queued, so a real
// redesign is picked up automatically instead of drafts silently following
// a design the site abandoned. Deliberately a SEPARATE function from
// queueDesignAgentDerivationForSite above rather than one function with a
// branch — that one's whole contract is "only ever queues a FIRST
// derivation" (hasUsableProfile a site already has short-circuits it), and
// conflating "never analyzed" with "analyzed a week ago" would blur two
// different situations (a broken site vs. a routine refresh) behind one
// piece of logic.
// Shorter than the monthly cron's gap (28-31 days), so a profile derived late in one cycle is still due on the next 1st.
const DESIGN_PROFILE_RESCAN_STALE_AFTER_MS = 25 * 24 * 60 * 60 * 1000;

export async function queueDesignProfileRescanForSite(site, {
  hasUsableProfile = siteHasUsableDesignProfile,
  getProfile = getDesignProfile,
  findQueuedProfileJob = getQueuedComponentTemplateJob,
  enqueueProfileJob = createDesignProfileJob,
  resolvePageUrl = sitePageUrl,
  now = () => Date.now(),
  staleAfterMs = DESIGN_PROFILE_RESCAN_STALE_AFTER_MS,
  // Bypasses the staleness check only — every other precondition (usable
  // profile required, no double-queueing) still applies. For the one-time
  // post-deploy catch-up (server/scripts/force-design-profile-rescan.js):
  // a fix to HOW the profile is derived (a capture-cap change, a correction-
  // pass bug fix) makes every EXISTING profile worth re-deriving immediately,
  // regardless of how recently it happened to run under the old code. The
  // routine weekly cadence resumes normally the moment this one force-run
  // completes, since it goes through the exact same job and re-sets
  // derivedAt like any other rescan.
  force = false,
} = {}) {
  if (!site?.auto_remediation_enabled || !site?.repo_owner || !site?.repo_name) return false;
  // A site with no usable profile yet is queueDesignAgentDerivationForSite's
  // job (the reactive first-derivation path also covers it) — this function
  // only ever refreshes an EXISTING profile.
  if (!hasUsableProfile(site)) return false;

  const profile = getProfile(site);
  const derivedAt = profile?.derivedAt ? Date.parse(profile.derivedAt) : NaN;
  if (!force && Number.isFinite(derivedAt) && now() - derivedAt < staleAfterMs) return false;

  try {
    const pending = await findQueuedProfileJob(site.id, DESIGN_PROFILE_JOB_KEY);
    if (pending) return false;
    await enqueueProfileJob(site.id, { requestedBy: null, pageUrl: resolvePageUrl(site) });
    return true;
  } catch (err) {
    console.error(`[job] could not queue design-profile rescan for site ${site.id}:`, err.message);
    return false;
  }
}

// Weekly, cheap: compares a hash of each repo-connected site's live stylesheets
// with last week's. First sight just records it. A change queues a full
// re-capture right away (force), so a redesign is picked up within a week
// instead of waiting for the monthly rescan. An unreadable site leaves the
// stored value alone: no information is never "changed".
export async function checkDesignChangesForAllSites({
  listAllSites = listSites,
  fingerprint = async (url) => (await import('./design-agent/lib/design-fingerprint.js')).computeDesignFingerprint(url),
  queueRescan = (site) => queueDesignProfileRescanForSite(site, { force: true }),
  save = async (siteId, fp) => query('UPDATE sites SET design_fingerprint = $2, design_fingerprint_at = now() WHERE id = $1', [siteId, fp]),
  // A redesign voids the stored baselines and component references (design_baselines): they are re-requested and recaptured, never served stale.
  invalidateBaselines = async (siteId) => (await import('./lib/design-protection/store.js')).invalidateSiteBaselines(siteId),
} = {}) {
  const sites = (await listAllSites()).filter((s) => s.auto_remediation_enabled && s.repo_owner && s.repo_name && isActiveSite(s));
  let changed = 0;
  for (const site of sites) {
    try {
      const url = sitePageUrl(site);
      if (!url) continue;
      const fp = await fingerprint(url);
      if (!fp) continue;
      if (site.design_fingerprint && site.design_fingerprint !== fp) {
        console.log(`[job] design-change: site ${site.id} "${site.name}" stylesheets changed since last week — queueing a full design re-capture.`);
        if (await queueRescan(site)) { changed++; await invalidateBaselines(site.id).catch((err) => console.error(`[job] could not invalidate design baselines for site ${site.id}:`, err.message)); }
        else continue; // not queued (a job is already pending, or no usable profile yet): keep the old fingerprint so the change is seen again next week
      }
      if (site.design_fingerprint !== fp) await save(site.id, fp);
    } catch (err) {
      console.error(`[job] design-change check failed for site ${site.id}:`, err.message);
    }
  }
  return { checked: sites.length, changed };
}

export async function queueDesignProfileRescanForAllSites({
  listAllSites = listSites,
  queueForSite = queueDesignProfileRescanForSite,
  force = false,
} = {}) {
  const sites = (await listAllSites()).filter((s) => s.auto_remediation_enabled && s.repo_owner && s.repo_name);
  let queued = 0;
  for (const site of sites) {
    // eslint-disable-next-line no-await-in-loop -- sequential enqueue, same as every other fleet loop in this file
    if (await queueForSite(site, { force })) queued++;
  }
  if (queued) console.log(`[job] design-agent: queued ${queued} design-profile rescan(s) for ${force ? 'every site (forced)' : 'sites with a stale profile'}`);
  return { queued };
}

// Whole-site design-consistency scan (agents/lib/design-consistency.js,
// design-agent/live-analysis/consistency-check.js) — the "does every real
// page still match the site's own design" check the daily
// runContentRepairForAllSites pass never covers, because that one is
// scoped to SEOAI-marker regions only. Same weekly cadence and staleness
// gate as the design-profile rescan just above (a real browser capture per
// page type is genuinely expensive — this is not a per-agent-run inline
// check the way technical-seo.js/mobile-usability.js's static-fetch checks
// are), and the same hard precondition: a site needs a USABLE STORED
// PROFILE to compare against, so this only ever runs for a site the
// profile rescan above has already kept current.
const CONSISTENCY_SCAN_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

export async function queueConsistencyScanForSite(site, {
  hasUsableProfile = siteHasUsableDesignProfile,
  findQueuedScanJob = getQueuedComponentTemplateJob,
  getLatestScanJob = getLatestDesignAgentJob,
  enqueueScanJob = createConsistencyScanJob,
  resolvePageUrl = sitePageUrl,
  now = () => Date.now(),
  staleAfterMs = CONSISTENCY_SCAN_STALE_AFTER_MS,
} = {}) {
  if (!site?.auto_remediation_enabled || !site?.repo_owner || !site?.repo_name) return false;
  if (!hasUsableProfile(site)) return false; // nothing real to compare against yet

  try {
    const pending = await findQueuedScanJob(site.id, CONSISTENCY_SCAN_JOB_KEY);
    if (pending) return false;

    const latest = await getLatestScanJob(site.id, CONSISTENCY_SCAN_JOB_KEY);
    const finishedAt = latest?.finished_at ? Date.parse(latest.finished_at) : NaN;
    if (Number.isFinite(finishedAt) && now() - finishedAt < staleAfterMs) return false;

    await enqueueScanJob(site.id, { requestedBy: null, pageUrl: resolvePageUrl(site) });
    return true;
  } catch (err) {
    console.error(`[job] could not queue consistency scan for site ${site.id}:`, err.message);
    return false;
  }
}

export async function queueConsistencyScanForAllSites({
  listAllSites = listSites,
  queueForSite = queueConsistencyScanForSite,
} = {}) {
  const sites = (await listAllSites()).filter((s) => s.auto_remediation_enabled && s.repo_owner && s.repo_name);
  let queued = 0;
  for (const site of sites) {
    if (await queueForSite(site)) queued++;
  }
  if (queued) console.log(`[job] design-agent: queued ${queued} whole-site consistency scan(s)`);
  return { queued };
}

// Every night: re-read the live page behind every open issue and close the ones that are fixed (agents/lib/nightly-recheck.js).
// Never throws; one project's failure is logged and the rest continue.
// THE DAY'S CLOSE (lib/delivery-cycle.js). Called when the worker window ends, and again at startup after a restart: idempotent, so a
// second call changes nothing. Every active project leaves the day with one closed record, including ones nothing reached.
export async function runDeliveryDayClose({ now = new Date() } = {}) {
  const { closeDeliveryDay } = await import('./lib/delivery-cycle.js');
  const { workerSessionTimezone, closeIsForced } = await import('./lib/worker-session.js');
  const sites = (await listConnectedSites()).filter(isActiveSite);
  const timezone = workerSessionTimezone();
  // The deadline step first (idempotent): any project with pushed work and no PR gets one last try before its day is recorded.
  await runDeliveryConsolidation({ now, sites }).catch((err) => console.error('[delivery-day] consolidation failed:', err.message));
  // How much eligible work was still waiting, as of each project's last real pass (the selection that pass recorded).
  const eligibleFor = async (siteId) => {
    const { rows } = await query(
      `SELECT shipped, selection FROM auto_remediation_runs WHERE site_id = $1 AND COALESCE((selection->>'runSkipped')::boolean, false) = false
        ORDER BY started_at DESC LIMIT 1`, [siteId]);
    if (!rows[0]) return null;
    return Math.max(0, Number(rows[0].selection?.eligible || 0) - Number(rows[0].shipped || 0));
  };
  const results = await closeDeliveryDay({ sites, timezone, now, eligibleFor, isInFlight: isShipLockHeld, force: closeIsForced(timezone, now) });
  for (const r of results) console.log(`[delivery-day] site ${r.siteId}: ${r.status}${r.blocker ? ` — ${r.blocker}` : ''}${r.why ? ` — ${r.why}` : ''}`);
  return results;
}

// THE ALERTS (lib/delivery-alerts.js): hourly, cheap (database only, no GitHub). Each alert key is stated once per day: the key is remembered on the day record of
// the project it is about (or the company project's, for platform-wide ones). Critical and high alerts are mailed to staff; all are logged and shown on the status view.
export async function runDeliveryAlerts({ now = new Date(), mail = sendStaffDeliveryAlertEmail } = {}) {
  const { alertsMode } = await import('./lib/delivery-modes.js');
  const mode = alertsMode();
  if (mode === 'off') return { evaluated: 0, fresh: 0, mailed: 0, mode };
  const { evaluateAlerts, evaluateVerificationAlerts } = await import('./lib/delivery-alerts.js');
  const { cycleDateIn, getOrOpenCycle } = await import('./lib/delivery-cycle.js');
  const { listLifecycleDrafts, summarizeLifecycle } = await import('./lib/delivery-lifecycle.js');
  const { workerSessionTimezone, sessionState } = await import('./lib/worker-session.js');
  const timezone = workerSessionTimezone();
  const sites = (await listConnectedSites()).filter(isActiveSite);
  const day = cycleDateIn(timezone, now);
  const { rows: cycles } = await query(`SELECT * FROM delivery_cycles WHERE site_id = ANY($1::int[]) AND cycle_date = $2::date`, [sites.map((s) => s.id), day]);
  const { rows: locks } = await query(`SELECT job_key, acquired_at, heartbeat_at, expires_at FROM job_locks`);
  const mergedByBot = []; const mergedUnverified = [];
  for (const s of sites) { const lc = summarizeLifecycle(await listLifecycleDrafts(s.id).catch(() => []), { now }); mergedByBot.push(...lc.mergedBot); mergedUnverified.push(...lc.mergedUnverified); }
  let capabilityFindings = [];
  try { capabilityFindings = await (await import('./lib/self-repair/index.js')).listOpenFindings(); } catch { /* the findings table may not exist yet: no findings */ }
  // Fixes whose re-check found a problem. Runs LOG-ONLY (warning severity: logged, never emailed) until VERIFICATION_ALERTS_ENFORCE=true, and the
  // "nothing checkable" rule stays off until VERIFICATION_UNVERIFIABLE_ALERTS=true (after Phase 1's re-plan has settled).
  let verificationRows = [];
  try {
    ({ rows: verificationRows } = await query(
      `SELECT id, site_id, outcome, attempts, page_url, checked_at, (evidence ? 'replan') AS replanned FROM fix_verifications
        WHERE outcome IN ('still-present', 'unreachable', 'unverifiable') AND checked_at >= now() - interval '7 days'`));
  } catch (err) { console.warn('[delivery-alert] verification rows unavailable:', err.message); }
  const alerts = [
    ...evaluateAlerts({ now, timezone, sites, cycles, locks, mergedByBot, mergedUnverified, skippedTicks: sessionState().skippedTicks, capabilityFindings }),
    ...evaluateVerificationAlerts({ rows: verificationRows, sites, now, enforce: process.env.VERIFICATION_ALERTS_ENFORCE === 'true', includeUnverifiable: process.env.VERIFICATION_UNVERIFIABLE_ALERTS === 'true' }),
  ];
  const homeSite = (a) => a.siteId ?? Number(process.env.COMPANY_SITE_ID) ?? sites[0]?.id;
  const fresh = [];
  const isMailable = (a) => mode === 'on' && (a.severity === 'critical' || a.severity === 'high') && !isNotificationSuppressed(a.siteId);
  const stamp = async (a) => {
    const home = homeSite(a); if (!home) return;
    const cycle = await getOrOpenCycle(home, { timezone, now });
    await query(`UPDATE delivery_cycles SET stages = jsonb_set(stages, '{alertsSent}', COALESCE(stages->'alertsSent', '[]'::jsonb) || to_jsonb($2::text), true) WHERE id = $1`, [cycle.id, a.key]);
  };
  for (const a of alerts) {
    const home = homeSite(a); if (!home) continue;
    const cycle = await getOrOpenCycle(home, { timezone, now });
    const sent = new Set(cycle.stages?.alertsSent || []);
    if (sent.has(a.key)) continue;
    fresh.push(a);
    // An alert that WILL be emailed is marked sent only after the email went out: marking it first meant a failed mail was never retried.
    if (!isMailable(a)) await stamp(a);
  }
  for (const a of fresh) console.warn(`[delivery-alert] ${a.severity}: ${a.message}`);
  const mailable = fresh.filter(isMailable);
  if (mailable.length) {
    try { await mail({ alerts: mailable }); for (const a of mailable) await stamp(a); }
    catch (err) { console.error('[delivery-alert] could not email staff (will retry on the next evaluation):', err.message); }
  }
  return { evaluated: alerts.length, fresh: fresh.length, mailed: mailable.length, mode };
}

// True while a shipping pass holds this project's lock (probed by taking and releasing it). The deadline steps never act on such a project.
async function isShipLockHeld(site) {
  const { ran } = await withJobLock(jobKeyFor(SHIP_LOCK_JOB_NAME, site.id), async () => true);
  return !ran;
}

// A review-first project's drafts are approved by a person and then waited for two more clicks ("push", "open the PR"), which the screen only offers once NOTHING else is undecided:
// four approved MOBILISE pages sat for days behind 42 undecided drafts. What a person approved is delivered with the day's work; merging the PR stays a person's decision.
// On an auto project only a post held for missing sources is retried (pushing searches for them again): otherwise it is thrown away after 24 idle hours and
// rewritten days later. Its PR is opened by the consolidation step that follows.
const heldForSources = (d) => d.action_type === 'blog-outline' && /requires .*sources.* on every new post/i.test(d.apply_error || '');
export async function deliverApprovedDrafts(sites, deps = {}) {
  const { isReviewFirst } = await import('./lib/ship-mode.js');
  const { push, openPr, isLocked = isShipLockHeld } = deps.push ? deps : await import('./routes/action-center.js').then((m) => ({ push: m.pushApprovedDrafts, openPr: m.openPrForPushedDrafts }));
  for (const site of sites.filter((s) => s.repo_owner && s.repo_name)) {
    try {
      if (await isLocked(site)) continue; // a pass is running; the close retries come back
      const reviewFirst = isReviewFirst(site);
      const pushed = reviewFirst ? await push(site.id) : await push(site.id, { only: heldForSources });
      const pr = reviewFirst ? await openPr(site.id) : { ok: true };
      if (pushed.pushed || pushed.failed || pr.opened || !pr.ok) console.log(`[delivery-approved] site ${site.id}: ${pushed.pushed} approved draft(s) pushed, ${pushed.failed} not applied${pr.prUrl ? `, PR ${pr.prUrl}` : ''}${[pushed.error, ...(pushed.errors || []), pr.error].filter(Boolean).map((e) => ` | ${String(e).slice(0, 200)}`).join('')}`);
    } catch (err) { console.error(`[delivery-approved] site ${site.id} failed:`, err.message); }
  }
}

// PHASE 4's deadline step: each project's validated work is brought to ONE pull request, or preserved with the exact reason (lib/delivery-consolidation.js).
export async function runDeliveryConsolidation({ now = new Date(), sites = null } = {}) {
  const { consolidationMode } = await import('./lib/delivery-modes.js');
  const mode = consolidationMode();
  if (mode === 'off') return [];
  const { consolidateDay } = await import('./lib/delivery-consolidation.js');
  const { workerSessionTimezone } = await import('./lib/worker-session.js');
  const { recoverUnopenedBatchPrs } = await import('./lib/batch-pr-recovery.js');
  const { getBranchSha, listCommitSubjectsAheadOfBase } = await import('./github/client.js');
  const list = sites || (await listConnectedSites()).filter(isActiveSite);
  if (mode === 'on') await deliverApprovedDrafts(list);
  const results = await consolidateDay({
    sites: list, now, timezone: workerSessionTimezone(), dryRun: mode === 'log',
    isLocked: isShipLockHeld,
    recover: (siteId) => recoverUnopenedBatchPrs(siteId, { apply: true, openPr: async (id, draftId) => (await import('./routes/action-center.js')).openDraftPr(id, draftId) }),
    describeBranch: async (site, branch) => ({ headSha: await getBranchSha(site, branch).catch(() => null), commitSubjects: await listCommitSubjectsAheadOfBase(site, branch).catch(() => null) }),
  });
  for (const r of results) if (r.outcome !== 'nothing-to-open') console.log(`[delivery-consolidation]${mode === 'log' ? ' (log only)' : ''} site ${r.siteId}: ${r.outcome}${r.why ? ` (${r.why})` : ''}${r.error ? ` ${r.error}` : ''}`);
  return results;
}

// The whole re-check pass gets NIGHTLY_RECHECK_BUDGET_MIN (default 45) and each project NIGHTLY_RECHECK_SITE_TIMEOUT_MIN (default 10). `deadlineAt` was
// only ever checked BETWEEN steps, so one hung page fetch or model call never returned: the pass, the worker-session lock (its heartbeat renews it while
// the work runs) and the shipping stage behind it all waited forever (Zennly, 2026-12). Now a project that is still running past its limit (+ a short
// grace for the step in hand) is abandoned and marked timed out; it is made harmless (isAborted: no further close or stamp), so the pass can move on and
// the lock can be released without an unsafe write following. What it did not reach keeps its old last_rechecked_at and is first in line tomorrow.
export const RECHECK_SITE_TIMEOUT_MS = (Number(process.env.NIGHTLY_RECHECK_SITE_TIMEOUT_MIN) || 10) * 60_000;
export const RECHECK_PASS_BUDGET_MS = (Number(process.env.NIGHTLY_RECHECK_BUDGET_MIN) || 45) * 60_000;
export const RECHECK_GRACE_MS = Number(process.env.NIGHTLY_RECHECK_GRACE_SEC ?? 120) * 1000;

export async function runNightlyIssueRecheckForAllSites({ deadlineAt = null, siteTimeoutMs = RECHECK_SITE_TIMEOUT_MS, graceMs = RECHECK_GRACE_MS, deps = {} } = {}) {
  const { recheckOpenIssuesForSite, closeSatisfiedIdeasForSite } = await import('./agents/lib/nightly-recheck.js');
  const sites = deps.sites || (await listConnectedSites()).filter(isActiveSite);
  const recheck = deps.recheck || recheckOpenIssuesForSite;
  const closeIdeas = deps.closeIdeas || closeSatisfiedIdeasForSite;
  const alert = deps.alert || recordRecheckOverdue;
  const now = deps.now || Date.now;
  // A pass with no deadline (the fixed-clock cron) is still capped.
  const passEnd = deadlineAt ?? now() + RECHECK_PASS_BUDGET_MS;
  const results = [];
  for (const site of sites) {
    if (now() >= passEnd) {
      console.log(`[nightly-recheck] deadline reached before site ${site.id}: it and the sites after it are checked first tomorrow night.`);
      results.push({ siteId: site.id, skipped: 'deadline' });
      continue;
    }
    const progress = { step: 'starting' };
    const startedAt = now();
    // Hard limit = min(site limit, time left in the pass) + grace, so the pass can never run past its budget by more than the grace.
    const timeoutMs = Math.max(1, Math.min(siteTimeoutMs, passEnd - startedAt));
    const run = await runSiteWithDeadline(site, async ({ deadlineAt: siteSoft, isAborted }) => {
      const r = await recheck(site.id, { deadlineAt: Math.min(siteSoft, passEnd), isAborted, progress });
      progress.step = 'idea coverage';
      const ideas = await closeIdeas(site.id, { isAborted, progress }).catch(() => ({ closed: 0 }));
      r.ideasClosed = ideas.closed;
      return r;
    }, {
      label: 'nightly re-check', timeoutMs, graceMs, now,
      onTimeout: async () => {
        const elapsedMs = now() - startedAt;
        const why = timeoutMs < siteTimeoutMs ? 'pass budget used up' : 'site time limit';
        const reason = `${why}: still running after ${Math.round(elapsedMs / 1000)}s at step "${progress.step}"`;
        console.error(`[nightly-recheck] OVERDUE site ${site.id} "${site.name}": ${reason}. Abandoned; its issues keep their old check date and go first tomorrow. The run was told to stop writing.`);
        results.push({ siteId: site.id, timedOut: true, step: progress.step, elapsedMs, reason });
        await alert(site, { step: progress.step, elapsedMs, reason });
      },
    });
    if (run.ok) {
      const r = run.value;
      console.log(`[nightly-recheck] site ${site.id}: ${r.fixed} fixed, ${r.stillOpen} still open, ${r.unverified} not verified, ${r.notCheckable ?? 0} with no page re-check (${r.degraded ?? 0} held because the AI provider failed during the check), ${r.ideasClosed} idea(s) already covered, ${r.errors} error(s)`);
      results.push(r);
    } else if (!run.timedOut) {
      console.error(`[nightly-recheck] site ${site.id} failed:`, run.error?.message);
      results.push({ siteId: site.id, failed: true, error: operatorDetail(run.error, 200) });
    }
  }
  const overdue = results.filter((r) => r.timedOut);
  if (overdue.length) console.error(`[nightly-recheck] pass finished with ${overdue.length} overdue site(s): ${overdue.map((r) => `${r.siteId} (${r.step})`).join(', ')}`);
  return results;
}

// Shown against the site in Integration Health, and counted as a failed step so the self-repair step raises it.
async function recordRecheckOverdue(site, { step, elapsedMs, reason }) {
  const message = `Nightly re-check overdue for site ${site.id}: ${reason}`;
  await recordIntegrationCheck('site-run', site.id, {
    ok: false, authStatus: 'unknown',
    errorMessage: `The nightly re-check ran past its time limit (${Math.round(elapsedMs / 60000)} min, stuck at: ${step}) and was left behind so other projects and the fixes could run.`,
    recoveryAction: 'It is tried again on the next run, oldest-checked issues first. If this repeats, check that the live site responds and that the AI worker is healthy.',
  }).catch(() => {});
  try { (await import('./store/cron-step-errors.js')).recordStepFailure('nightly issue re-check overdue', new Error(message)); } catch { /* best effort */ }
}

export async function runFixVerificationsForAllSites() {
  try {
    // Blog posts left 'unverifiable' or wrongly 'still-present' are queued again here, so this same pass checks them.
    try {
      const { autoReplan } = await import('./agents/lib/verification-replan.js');
      const { pool } = await import('./db.js');
      const { getSiteById } = await import('./store/read.js');
      const replanned = await autoReplan({ db: pool, getSite: getSiteById });
      if (replanned) console.log(`[job] fix verification: queued ${replanned.written} blog post(s) again for site ${replanned.siteId} (run ${replanned.runId})`);
    } catch (err) {
      console.error('[job] verification re-plan failed:', err.message);
    }
    try {
      const { repairOverwrittenHeadlines } = await import('./agents/lib/title-field-repair.js');
      const { pool } = await import('./db.js');
      const { getSiteById } = await import('./store/read.js');
      for (const url of await repairOverwrittenHeadlines({ db: pool, getSite: getSiteById })) console.log(`[job] title repair: opened ${url}`);
    } catch (err) {
      console.error('[job] title repair failed:', err.message);
    }
    const results = await runDueVerifications();
    if (results.length) console.log(`[job] fix verification: checked ${results.length} due row(s)`);
    const { closeVerifiedStillOpen } = await import('./store/recommendations.js');
    const closed = await closeVerifiedStillOpen();
    if (closed) console.log(`[job] fix verification: closed ${closed} item(s) already confirmed live`);
    const { releaseUnfixedDrafts } = await import('./store/drafts.js');
    const released = await releaseUnfixedDrafts();
    if (released) console.log(`[job] fix verification: ${released} shipped fix(es) did not work, their items are open to the worker again`);
    return results;
  } catch (err) {
    console.error('[job] fix verification failed:', err.message);
    return [];
  }
}

// Polling fallback for PR-merge detection — the GitHub webhook (routes/
// webhooks.js) already handles this in real time when it fires, but webhook
// registration on a client's repo is a fully manual GitHub-settings step
// with nothing in this app that verifies it was actually done, and a
// misconfigured/never-created webhook would otherwise strand a draft at
// 'pr_opened' forever with no automated recovery. This is a safety net, not
// a replacement — both stay active, and both call the exact same
// checkDraftPrStatus so behavior can never diverge. Errors are logged per
// draft, never fatal to the sweep — one bad PR read shouldn't block every
// other site's check. Dynamic import avoids a static circular dependency
// with routes/action-center.js (which already imports from this file).
export async function runPrStatusPollForAllSites() {
  const { listDrafts } = await import('./store/drafts.js');
  const { checkDraftPrStatus } = await import('./routes/action-center.js');
  // Repo-connected, not GSC/GA4-connected (listConnectedSites' filter) —
  // whether a site has open GitHub PRs to check depends on repo_owner/
  // repo_name, not analytics integration status.
  const sites = (await listSites()).filter((s) => s.repo_owner && s.repo_name && isActiveSite(s));
  let checked = 0;
  for (const site of sites) {
    let openDrafts;
    try {
      openDrafts = await listDrafts(site.id, { status: 'pr_opened' });
    } catch (err) {
      console.error(`[job] pr-status poll: could not list drafts for site ${site.id}:`, err.message);
      continue;
    }
    for (const draft of openDrafts) {
      try {
        await checkDraftPrStatus(site.id, draft.id);
        checked++;
      } catch (err) {
        console.error(`[job] pr-status poll: check failed for site ${site.id} draft ${draft.id}:`, err.message);
      }
    }
  }
  if (checked) console.log(`[job] pr-status poll: checked ${checked} open PR draft(s)`);
  return checked;
}

// Reconciles any recommendation left blocked by config that got fixed while
// this process was down. Every deploy restarts the process — without this, a
// config fix (connect-repo, a manual url_file_map edit, the very code fix a
// deploy is shipping) sits invisible until the next 07:00 local cron tick
// instead of unblocking the moment the fix is actually running. Real
// incident (2026-08-27): a deploy that fixed a Design Agent build failure
// left ~250 already-resolvable recommendations sitting blocked for hours
// because nothing re-evaluated them until the next scheduled pass.
//
// Deliberately NOT gated by DISABLE_CATCHUP, unlike runStartupCatchup below:
// staging sets DISABLE_CATCHUP=true unconditionally (guarding against
// re-running ingestion/weekly-doc/email on every redeploy-triggered
// restart), which meant this reconciliation silently never ran there either
// — confirmed live on 2026-09-15, ~130 recommendations across 3 sites still
// carrying a blocked_reason from a build failure that had already succeeded
// on later runs. Pure read-modify-write on rows that already exist — no
// ingestion, no email, no PR side effects — so it's safe on every restart
// regardless of that flag, including a crash-loop.
export async function reconcileBlockedRecommendationsOnStartup() {
  try {
    const [daily, contentGap] = await Promise.all([
      refreshBlockedRecommendationsForAllSites(),
      refreshContentGapRecommendationsForAllSites(),
    ]);
    const updated = [...daily, ...contentGap].reduce((n, r) => n + (r.updated || 0), 0);
    if (updated) console.log(`[catchup] blocked-recommendation reconciliation: ${updated} recommendation(s) unblocked/updated.`);
  } catch (err) {
    console.error('[catchup] blocked-recommendation reconciliation error:', err.message);
  }
}

// One-shot catch-up run on server boot: ingest recent days (backfills anything
// missed while the machine was off/asleep) and write the weekly doc if it's
// due, independently for every connected site. Guarded by DISABLE_CATCHUP.
// Errors are logged per site, never crash the server.
export async function runStartupCatchup() {
  if (process.env.DISABLE_CATCHUP === 'true') {
    console.log('[catchup] disabled via DISABLE_CATCHUP.');
    return;
  }
  // Same lock the 07:00 pass holds, so a restart (every deploy) can never run
  // the daily job alongside it, or alongside another process's catch-up.
  const { ran } = await withJobLock(jobKeyFor('daily-job', 'all-sites'), async () => {
    const sites = await listConnectedSites();
    for (const site of sites) {
      try {
        // A restart is not a reason to redo a day that is already complete:
        // same "genuinely done today" test the hourly guard uses.
        const reportDate = daysAgoInTz(site.timezone || process.env.TZ || 'Asia/Kolkata', GSC_LAG_DAYS);
        const tzName = site.timezone || process.env.TZ || 'Asia/Kolkata';
        const [existing, [latestExecReport]] = await Promise.all([
          getNarrative(site.id, reportDate),
          getLatestAgentRuns(site.id, ['executive-report']),
        ]);
        const doneToday = latestExecReport != null
          && todayInTz(tzName, new Date(latestExecReport.created_at)) === todayInTz(tzName);
        if (existing?.narrative && doneToday) {
          console.log(`[catchup] site ${site.id} "${site.name}": today's work already complete — skipping.`);
          continue;
        }
        console.log(`[catchup] running daily job on startup for site ${site.id} "${site.name}"…`);
        await runDailyJobForSite(site);
        await runWeeklyIfDue(site);
        await runExecutiveIfDue(site);
        await runGeoAuditIfDue(site);
        await noteGoogleAuthOutcome(true, undefined, site);
      } catch (err) {
        console.error(`[catchup] error for site ${site.id} "${site.name}":`, err.message);
        await noteGoogleAuthOutcome(false, err, site);
      }
    }
  });
  if (!ran) {
    console.log('[catchup] skipped — another process already holds the daily-job lock.');
    return;
  }
  console.log('[catchup] done.');
}

// ── Competitor growth cycle (migrations 231-236) ────────────────────────────
// Market discovery -> rival footprints -> scored opportunities in the EXISTING keyword_gaps queue, plus the outcome
// learning that reads what actually happened. Nothing here ships anything: the weekly keyword-gap ship cycle, the
// recommendation gates and a human merge remain the only path to a client's site.
//
// OFF for every site until `sites.competitor_growth_enabled` is set (migration 236 defaults it to false), so deploying
// this changes nothing for any existing client and a pilot is one UPDATE on one site.
//
// Two cadences, both decided per site so a cadence change needs no cron change:
//   - the full cycle runs at most every COMPETITOR_GROWTH_INTERVAL_DAYS, because its paid stages (discovery,
//     footprints) have their own freshness windows and buying them more often would spend money for the same answer;
//   - outcome learning runs every day, because it is free, reads only what already happened, and a measured result
//     should reach the scorer close to when it was measured rather than waiting for the next paid cycle.
const COMPETITOR_GROWTH_INTERVAL_DAYS = Number(process.env.COMPETITOR_GROWTH_INTERVAL_DAYS || 7);

export async function listCompetitorGrowthSites({ runQuery = query } = {}) {
  const { rows } = await runQuery(
    `SELECT id, name, timezone, country_code, language_code, target_scope, target_markets,
            website_domain, additional_own_domains, scope_include_paths, scope_exclude_paths, gsc_property, property_type, url_file_map,
            competitor_growth_last_done
       FROM sites
      WHERE competitor_growth_enabled = true
      ORDER BY competitor_growth_last_done ASC NULLS FIRST, id`
  );
  return rows;
}

export function competitorGrowthDue(site, { now = new Date(), intervalDays = COMPETITOR_GROWTH_INTERVAL_DAYS } = {}) {
  if (!site?.competitor_growth_last_done) return true; // never run: due
  const elapsedDays = (now.getTime() - new Date(site.competitor_growth_last_done).getTime()) / 86400000;
  return elapsedDays >= intervalDays;
}

// Per-site isolation is the point of the loop, same as every other *ForAllSites runner here: one tenant's provider
// outage, budget refusal or bad config must never stop another tenant's cycle. Deps are injectable so this is testable
// with plain fakes (job.js's import graph reaches openai's formdata-node, which fails under node:test's module-mocking
// loader — the same reason runKeywordGapShipCycleForAllSites takes its deps this way).
export async function runCompetitorGrowthCycleForAllSites({
  listSitesFn = listCompetitorGrowthSites,
  runCycle = null,
  markDone = (siteId) => query('UPDATE sites SET competitor_growth_last_done = now() WHERE id = $1', [siteId]),
  now = new Date(),
  intervalDays = COMPETITOR_GROWTH_INTERVAL_DAYS,
} = {}) {
  const sites = await listSitesFn();
  const totals = { sites: 0, ran: 0, skipped: 0, costUsd: 0, opportunities: 0 };
  if (!sites.length) return totals;

  const cycle = runCycle
    || (await import('./agents/lib/competitor-growth-cycle.js')).runCompetitorGrowthCycle;

  for (const site of sites) {
    totals.sites += 1;
    if (!competitorGrowthDue(site, { now, intervalDays })) {
      totals.skipped += 1;
      continue;
    }
    try {
      const report = await cycle(site, { save: true });
      // Stamped even when a stage was skipped or refused: the cadence is "we looked", not "we succeeded". Without
      // this a site whose provider is down would be retried every single night and pay for the retry each time.
      await markDone(site.id);
      totals.ran += 1;
      totals.costUsd += report.costUsd || 0;
      totals.opportunities += report.opportunities?.written?.inserted || 0;
      console.log(
        `[job] competitor growth: site ${site.id} "${site.name}" — `
        + `${report.opportunities?.ran ? `${report.opportunities.built} built, ${report.opportunities.written.inserted} new` : `opportunities skipped (${report.opportunities?.reason})`}`
        + `, cost ${(report.costUsd || 0).toFixed(4)} USD`
      );
    } catch (err) {
      console.error(`[job] competitor growth failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

// Free, daily: advance each opted-in site's opportunity lifecycle from the records the pipeline already wrote, and
// count any outcome that has newly reached a measured result. Makes no provider call and ships nothing.
export async function runCompetitorOutcomeLearningForAllSites({
  listSitesFn = listCompetitorGrowthSites,
  learn = null,
} = {}) {
  const sites = await listSitesFn();
  const totals = { sites: 0, advanced: 0, counted: 0 };
  if (!sites.length) return totals;

  const learnFn = learn
    || (await import('./agents/lib/competitor-outcome-learning.js')).learnFromCompetitorOutcomes;

  for (const site of sites) {
    totals.sites += 1;
    try {
      const out = await learnFn(site.id);
      totals.advanced += out.advanced?.length || 0;
      totals.counted += out.counted?.length || 0;
      if (out.advanced?.length || out.counted?.length) {
        console.log(`[job] competitor outcomes: site ${site.id} "${site.name}" — ${out.advanced.length} lifecycle change(s), ${out.counted.length} verified outcome(s) counted.`);
      }
    } catch (err) {
      console.error(`[job] competitor outcome learning failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

// ── Rank tracking (migration 237) ───────────────────────────────────────────
// Where this site actually ranks for the keywords it deliberately chose to watch. OFF for every site until
// `sites.rank_tracking_enabled` is set, and bounded by that site's own `rank_tracking_max_keywords` ceiling, so the
// worst case for a misconfigured site is (ceiling x one SERP call) per cadence, not an open-ended bill.
const RANK_TRACKING_INTERVAL_DAYS = Number(process.env.RANK_TRACKING_INTERVAL_DAYS || 7);

export async function listRankTrackingSites({ runQuery = query } = {}) {
  const { rows } = await runQuery(
    `SELECT id, name, timezone, website_domain, additional_own_domains, scope_include_paths, scope_exclude_paths, gsc_property,
            rank_tracking_max_keywords, rank_tracking_last_done
       FROM sites
      WHERE rank_tracking_enabled = true
      ORDER BY rank_tracking_last_done ASC NULLS FIRST, id`
  );
  return rows;
}

export function rankTrackingDue(site, { now = new Date(), intervalDays = RANK_TRACKING_INTERVAL_DAYS } = {}) {
  if (!site?.rank_tracking_last_done) return true;
  return (now.getTime() - new Date(site.rank_tracking_last_done).getTime()) / 86400000 >= intervalDays;
}

export async function runRankTrackingForAllSites({
  listSitesFn = listRankTrackingSites,
  check = null,
  markDone = (siteId) => query('UPDATE sites SET rank_tracking_last_done = now() WHERE id = $1', [siteId]),
  now = new Date(),
  intervalDays = RANK_TRACKING_INTERVAL_DAYS,
} = {}) {
  const sites = await listSitesFn();
  const totals = { sites: 0, ran: 0, skipped: 0, keywords: 0, costUsd: 0 };
  if (!sites.length) return totals;

  const runCheck = check || (await import('./agents/lib/rank-tracking.js')).runRankCheck;

  for (const site of sites) {
    totals.sites += 1;
    if (!rankTrackingDue(site, { now, intervalDays })) {
      totals.skipped += 1;
      continue;
    }
    try {
      // The site's own ceiling is the run limit: the store clamps it again in SQL, so a wrong value here cannot
      // overspend, but passing it keeps the intent visible at the call site.
      const out = await runCheck(site, { limit: site.rank_tracking_max_keywords ?? 25 });
      await markDone(site.id);
      totals.ran += 1;
      totals.keywords += out.checked.length;
      totals.costUsd += out.costUsd || 0;
      const ranked = out.checked.filter((c) => c.position != null).length;
      console.log(
        `[job] rank tracking: site ${site.id} "${site.name}" — ${out.checked.length} keyword(s) checked, `
        + `${ranked} ranking in the top 10, cost ${(out.costUsd || 0).toFixed(4)} USD`
        + `${out.stoppedEarly ? ` (stopped early: ${out.stoppedEarly})` : ''}`
      );
    } catch (err) {
      console.error(`[job] rank tracking failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}

// ── PostHog daily ingest (migrations 239/240) ───────────────────────────────
// Optional per project: only a site that deliberately connected PostHog is fetched, so a platform where nobody uses
// it does one indexed query a night and stops. Costs nothing — it reads the client's OWN PostHog with the client's
// own key, so there is no provider bill to cap, unlike the DataForSEO lanes.
//
// GSC lags by a day and so does this, for the same reason and with the same helper: asking PostHog for today returns
// a partial day that would then be stored as if it were final.
const POSTHOG_LAG_DAYS = Number(process.env.POSTHOG_LAG_DAYS || 1);

export async function runPosthogIngestForAllSites({
  listSitesFn = null,
  credentialsFor = null,
  fetchDay = null,
  fetchDrops = null,
  fetchActions = null,
  saveDay = null,
  recordStatus = null,
  now = new Date(),
} = {}) {
  const store = await import('./store/project-posthog.js');
  const listSites = listSitesFn || store.listPosthogConnectedSites;
  const getCredentials = credentialsFor || store.getPosthogCredentials;
  const save = saveDay || store.upsertPosthogDay;
  const status = recordStatus || store.recordPosthogStatus;

  const sites = await listSites();
  const totals = { sites: 0, ingested: 0, failed: 0 };
  if (!sites.length) return totals;

  const posthog = (fetchDay && fetchDrops && fetchActions) ? null : await import('./ingest/posthog.js');
  const day = fetchDay || posthog.fetchPosthogForDate;
  const drops = fetchDrops || posthog.fetchDropOffs;
  const actions = fetchActions || posthog.fetchTopActions;

  for (const site of sites) {
    totals.sites += 1;
    const date = daysAgoInTz(site.timezone || process.env.TZ || 'Asia/Kolkata', POSTHOG_LAG_DAYS, now);
    try {
      const credentials = await getCredentials(site.id);
      if (!credentials) { totals.failed += 1; continue; } // disconnected between listing and fetching

      const metrics = await day(credentials, date);
      if (!metrics.ok) {
        // A refused key or grant, a project that is gone or an unusable address marks THEIR connection and stops there; the
        // nightly job then skips it until it is reconnected. A timeout, an HTTP 5xx or a rate limit says nothing about the
        // connection and must NOT: the status stays as it was and tomorrow's run retries. Either way it never throws: this
        // loop also serves every other project.
        const permanent = store.isPermanentPosthogFailure(metrics.reason);
        if (permanent) await status(site.id, false, metrics.detail || metrics.reason);
        totals.failed += 1;
        console.warn(`[job] posthog: site ${site.id} "${site.name}" — ${metrics.reason}: ${metrics.detail || ''}${permanent ? ' (connection marked as needing attention)' : ' (will retry tomorrow)'}`);
        continue;
      }

      // Drop-offs are the reason PostHog is worth connecting, but a failure here must not lose the day's totals,
      // which already succeeded. Stored as none; the upsert keeps any earlier good result for the same date.
      const dropResult = await drops(credentials, date).catch(() => ({ ok: false }));

      // Same for the clicks and form steps behind "What visitors did".
      const actionResult = await actions(credentials, date).catch(() => ({ ok: false }));

      await save(site.id, {
        date, totals: metrics.totals,
        dropOffs: dropResult.ok ? dropResult.dropOffs : [],
        topActions: actionResult.ok ? actionResult.topActions : [],
      });
      await status(site.id, true);
      totals.ingested += 1;
      console.log(
        `[job] posthog: site ${site.id} "${site.name}" ${date} — `
        + `${metrics.totals.events ?? 'no'} event(s), ${metrics.totals.sessions ?? 'no'} session(s)`
        + `${dropResult.ok ? `, ${dropResult.dropOffs.length} drop-off point(s)` : ', drop-offs unavailable'}`
        + `${actionResult.ok ? `, ${actionResult.topActions.length} action(s)` : ', actions unavailable'}`
      );
    } catch (err) {
      totals.failed += 1;
      console.error(`[job] posthog ingest failed for site ${site.id} "${site.name}":`, err.message);
    }
  }
  return totals;
}
