import { query, pool } from '../db.js';
import { replaceGa4PagesForDay } from './ga4-pages.js';

// All upserts use ON CONFLICT DO UPDATE keyed on the primary key, so re-running
// the ingest for the same day overwrites with fresh values (never duplicates).

// ONE transaction per day. It used to be a series of separate statements, so a failure part-way left the day with totals but no (or
// partial) breakdown rows, and the DELETE-then-INSERT left a gap a reader could see. Now a failure rolls the whole day back and the
// previous day's rows stay as they were.
//
// An EMPTY API answer (`meta.empty`: no totals row, no rows at all) never overwrites a day that already has traffic: Search Console
// returning nothing is not a measurement of zero. A day with nothing stored yet still gets its zero row, as before. Returns { skipped }.
export async function upsertGsc(siteId, { date, totals, queries, pages, devices = [], countries = [], queryPages = [], meta = null }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await upsertGscDay(client, siteId, { date, totals, queries, pages, devices, countries, queryPages, meta });
    await client.query(out.skipped ? 'ROLLBACK' : 'COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function upsertGscDay(db, siteId, { date, totals, queries, pages, devices, countries, queryPages, meta }) {
  const query = (sql, params) => db.query(sql, params);
  if (meta?.empty) {
    const { rows } = await query('SELECT impressions, clicks FROM gsc_daily WHERE site_id = $1 AND date = $2', [siteId, date]);
    if (rows[0] && (Number(rows[0].impressions) > 0 || Number(rows[0].clicks) > 0)) return { skipped: 'empty-response' };
  }
  await query(
    `INSERT INTO gsc_daily (site_id, date, clicks, impressions, ctr, position)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (site_id, date) DO UPDATE SET
       clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions,
       ctr = EXCLUDED.ctr, position = EXCLUDED.position`,
    [siteId, date, totals.clicks, totals.impressions, totals.ctr, totals.position]
  );

  // Replace the day's breakdown rows so stale entries don't linger.
  await query('DELETE FROM gsc_breakdown WHERE site_id = $1 AND date = $2', [siteId, date]);

  const rows = [
    ...queries.map((r) => ({ ...r, dim_type: 'query' })),
    ...pages.map((r) => ({ ...r, dim_type: 'page' })),
    ...devices.map((r) => ({ ...r, dim_type: 'device' })),
    ...countries.map((r) => ({ ...r, dim_type: 'country' })),
  ];
  for (const r of rows) {
    await query(
      `INSERT INTO gsc_breakdown (site_id, date, dim_type, dim_value, clicks, impressions, ctr, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (site_id, date, dim_type, dim_value) DO UPDATE SET
         clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions,
         ctr = EXCLUDED.ctr, position = EXCLUDED.position`,
      [siteId, date, r.dim_type, r.dim_value, r.clicks, r.impressions, r.ctr, r.position]
    );
  }

  // Replace the day's query+page rows so stale entries don't linger.
  await query('DELETE FROM gsc_query_page WHERE site_id = $1 AND date = $2', [siteId, date]);
  for (const r of queryPages) {
    await query(
      `INSERT INTO gsc_query_page (site_id, date, query, page, device, country, clicks, impressions, ctr, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (site_id, date, query, page, device, country) DO UPDATE SET
         clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions,
         ctr = EXCLUDED.ctr, position = EXCLUDED.position`,
      [siteId, date, r.query, r.page, r.device, r.country, r.clicks, r.impressions, r.ctr, r.position]
    );
  }
  return { skipped: null };
}

export async function upsertGa4(siteId, { date, totals, channels, devices = [], countries = [], cities = [], languages = [], browsers = [], dataQuality = null, sourceMediums = [], pages = null }) {
  await query(
    `INSERT INTO ga4_daily
       (site_id, date, users, new_users, sessions, engaged_sessions, avg_engagement_time, conversions, bounce_rate,
        data_confidence, data_quality)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb)
     ON CONFLICT (site_id, date) DO UPDATE SET
       users = EXCLUDED.users, new_users = EXCLUDED.new_users,
       sessions = EXCLUDED.sessions, engaged_sessions = EXCLUDED.engaged_sessions,
       avg_engagement_time = EXCLUDED.avg_engagement_time, conversions = EXCLUDED.conversions,
       bounce_rate = EXCLUDED.bounce_rate,
       -- A re-ingest of the same day re-assesses it, but must never DOWNGRADE a stored verdict to "unknown": a
       -- caller that did not compute one (an older code path, a partial backfill) leaves the existing one alone.
       data_confidence = COALESCE(EXCLUDED.data_confidence, ga4_daily.data_confidence),
       -- The day's quality JSON is refreshed, but its 'pages' key (how well the top-pages list covers the day, migration
       -- 245) belongs to the page-title fetch: when this run did not fetch pages, the incoming JSON has no such key, and
       -- overwriting would drop a coverage note whose ga4_pages rows are still there. So an incoming JSON without 'pages'
       -- inherits the stored one; one WITH 'pages' (a successful fetch) replaces it.
       data_quality = CASE
         WHEN EXCLUDED.data_quality IS NULL THEN ga4_daily.data_quality
         WHEN NOT (EXCLUDED.data_quality ? 'pages') AND ga4_daily.data_quality ? 'pages'
           THEN EXCLUDED.data_quality || jsonb_build_object('pages', ga4_daily.data_quality->'pages')
         ELSE EXCLUDED.data_quality
       END`,
    [
      siteId, date, totals.users, totals.new_users, totals.sessions,
      totals.engaged_sessions, totals.avg_engagement_time, totals.conversions, totals.bounce_rate,
      dataQuality?.confidence ?? null,
      dataQuality ? JSON.stringify(dataQuality) : null,
    ]
  );

  await query('DELETE FROM ga4_channels WHERE site_id = $1 AND date = $2', [siteId, date]);
  for (const c of channels) {
    await query(
      `INSERT INTO ga4_channels (site_id, date, channel, sessions, users)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (site_id, date, channel) DO UPDATE SET
         sessions = EXCLUDED.sessions, users = EXCLUDED.users`,
      [siteId, date, c.channel, c.sessions, c.users]
    );
  }

  // GA4 device + country + city + language + browser + source/medium breakdowns → ga4_breakdown (replace the day's rows).
  await query('DELETE FROM ga4_breakdown WHERE site_id = $1 AND date = $2', [siteId, date]);
  const ga4Rows = [
    ...devices.map((r) => ({ ...r, dim_type: 'device' })),
    ...countries.map((r) => ({ ...r, dim_type: 'country' })),
    ...cities.map((r) => ({ ...r, dim_type: 'city' })),
    ...languages.map((r) => ({ ...r, dim_type: 'language' })),
    ...browsers.map((r) => ({ ...r, dim_type: 'browser' })),
    ...sourceMediums.map((r) => ({ ...r, dim_type: 'source_medium' })),
  ];
  for (const r of ga4Rows) {
    await query(
      `INSERT INTO ga4_breakdown (site_id, date, dim_type, dim_value, sessions, users)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (site_id, date, dim_type, dim_value) DO UPDATE SET
         sessions = EXCLUDED.sessions, users = EXCLUDED.users`,
      [siteId, date, r.dim_type, r.dim_value, r.sessions, r.users]
    );
  }

  // Top pages (migration 245). `null` means the caller did not fetch them (an older code path, or the fetch failed), and
  // an earlier list for the day is then left alone; an array, even an empty one, is GA4's answer and replaces it.
  if (Array.isArray(pages)) await replaceGa4PagesForDay(siteId, date, pages);
}

export async function saveNarrative(siteId, date, narrative, emailedAt = null) {
  await query(
    `INSERT INTO daily_reports (site_id, date, narrative, emailed_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (site_id, date) DO UPDATE SET
       narrative = EXCLUDED.narrative,
       emailed_at = COALESCE(EXCLUDED.emailed_at, daily_reports.emailed_at)`,
    [siteId, date, narrative, emailedAt]
  );
}

export async function saveDailyReportNarrative(siteId, date, narrative) {
  await query(
    'UPDATE sites SET daily_report_narrative = $1, daily_report_narrative_date = $2 WHERE id = $3',
    [narrative, date, siteId]
  );
}

export async function saveWeeklyReportNarrative(siteId, start, end, narrative) {
  await query(
    `UPDATE sites SET weekly_report_narrative = $1,
       weekly_report_narrative_start = $2, weekly_report_narrative_end = $3 WHERE id = $4`,
    [narrative, start, end, siteId]
  );
}

export async function saveMonthlyReportNarrative(siteId, ym, narrative) {
  await query(
    'UPDATE sites SET monthly_report_narrative = $1, monthly_report_narrative_ym = $2 WHERE id = $3',
    [narrative, ym, siteId]
  );
}

// Milestones' agent-written growth-plan narrative (server/agents/lib/
// growth-plan.js) — auditRunId is the audit_runs.id it was generated from,
// read back by buildGrowthReport to decide whether a newer completed audit
// has made the cached narrative stale.
export async function saveGrowthPlanNarrative(siteId, { sections, auditRunId }) {
  await query(
    `UPDATE sites SET growth_plan_narrative = $1, growth_plan_narrative_generated_at = now(),
       growth_plan_narrative_audit_run_id = $2 WHERE id = $3`,
    [JSON.stringify(sections), auditRunId, siteId]
  );
}

// One row per (site, date, query, domain) — see migrations/018 and
// ingest/competitors.js. Re-running the same week overwrites (never
// duplicates), same convention as every other upsert in this file.
export async function saveCompetitorRankings(siteId, rows) {
  for (const r of rows) {
    await query(
      `INSERT INTO competitor_rankings (site_id, date, query, domain, url, position, is_own_domain)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (site_id, date, query, domain) DO UPDATE SET
         url = EXCLUDED.url, position = EXCLUDED.position, is_own_domain = EXCLUDED.is_own_domain`,
      [siteId, r.date, r.query, r.domain, r.url, r.position, r.isOwnDomain]
    );
  }
}

// One row per site per day — called each time the Command Center computes a
// fresh score, so same-day calls just overwrite today's value; the trend
// only changes once the calendar day does.
export async function saveHealthScoreSnapshot(siteId, date, score) {
  await query(
    `INSERT INTO daily_reports (site_id, date, website_health_score)
     VALUES ($1, $2, $3)
     ON CONFLICT (site_id, date) DO UPDATE SET website_health_score = EXCLUDED.website_health_score`,
    [siteId, date, score]
  );
}

// Sets the real "day 0" anchor for a client — the first real baseline agent
// run completing during onboarding (server/routes/clients.js). Safe to call
// again (e.g. /connect or /retry-baseline re-run after an earlier attempt
// failed before onboarded_at was ever set) — but only ever WRITES on that
// first successful call: the `onboarded_at IS NULL` guard makes this a true
// once-only anchor, so re-running /connect or /retry-baseline against a site
// that's already onboarded can never silently reset its real history.
export async function setOnboardingBaseline(siteId, baselineRunId) {
  await query(
    `UPDATE sites SET onboarded_at = now(), baseline_run_id = $2 WHERE id = $1 AND onboarded_at IS NULL`,
    [siteId, baselineRunId]
  );
}

// One row per (integration, site) — see migrations/020 and
// integrations/registry.js. Called from both the on-demand "Test connection"
// route and job.js's organic per-site failure handling, so there's a single
// place recording status regardless of how the check happened. last_success_at
// / last_failure_at only advance forward (COALESCE keeps the prior value on
// the branch that didn't just happen), so a failing integration keeps its
// last real success timestamp instead of losing it on the next failed check.
export async function recordIntegrationCheck(integrationId, siteId, { ok, authStatus, errorMessage, recoveryAction }) {
  const now = new Date();
  await query(
    `INSERT INTO integration_health
       (integration_id, site_id, status, auth_status, last_success_at, last_failure_at, last_checked_at, error_message, recovery_action, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $7)
     ON CONFLICT (integration_id, COALESCE(site_id, -1)) DO UPDATE SET
       status = EXCLUDED.status,
       auth_status = EXCLUDED.auth_status,
       last_success_at = COALESCE(EXCLUDED.last_success_at, integration_health.last_success_at),
       last_failure_at = COALESCE(EXCLUDED.last_failure_at, integration_health.last_failure_at),
       last_checked_at = EXCLUDED.last_checked_at,
       error_message = EXCLUDED.error_message,
       recovery_action = EXCLUDED.recovery_action,
       updated_at = EXCLUDED.updated_at`,
    [
      integrationId, siteId ?? null, ok ? 'ok' : 'error', authStatus ?? null,
      ok ? now : null, ok ? null : now, now, errorMessage ?? null, recoveryAction ?? null,
    ]
  );
}

export async function markDailyDocDone(siteId, date) {
  await query(
    `INSERT INTO daily_reports (site_id, date, daily_doc_done)
     VALUES ($1, $2, now())
     ON CONFLICT (site_id, date) DO UPDATE SET daily_doc_done = now()`,
    [siteId, date]
  );
}

// Search Console's screen totals (migration 253). A re-read REPLACES the day: fresh numbers move until Google finalises them.
// Days NEWER than `lastFinalDate` are not on Search Console's screen yet. An earlier version of the fetch stored the fresh, still-changing
// day as well; it would otherwise stay in the table and be added to every total. Returns how many rows were removed.
export async function deleteGscScreenDaysAfter(siteId, lastFinalDate) {
  const { rowCount } = await query('DELETE FROM gsc_screen_daily WHERE site_id = $1 AND date > $2::date', [siteId, lastFinalDate]);
  return rowCount;
}

export async function upsertGscScreenDays(siteId, days) {
  for (const d of days) {
    await query(
      `INSERT INTO gsc_screen_daily (site_id, date, clicks, impressions, ctr, position, fetched_at)
       VALUES ($1, $2, $3, $4, $5, $6, now())
       ON CONFLICT (site_id, date) DO UPDATE SET
         clicks = EXCLUDED.clicks, impressions = EXCLUDED.impressions, ctr = EXCLUDED.ctr, position = EXCLUDED.position, fetched_at = now()`,
      [siteId, d.date, d.clicks, d.impressions, d.ctr, d.position]
    );
  }
  return days.length;
}
