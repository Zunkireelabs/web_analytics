import { query } from '../db.js';

// Shared read helpers used by both the daily report and the dashboard API.

export async function listSites() {
  const { rows } = await query('SELECT * FROM sites ORDER BY id');
  return rows;
}

export async function getSiteById(id) {
  const { rows } = await query('SELECT * FROM sites WHERE id = $1', [id]);
  return rows[0] || null;
}

// Reverse lookup for inbound GitHub webhooks (server/routes/webhooks.js),
// which only carry the repo's owner/name in the payload, never our internal
// site id. Case-insensitive since GitHub's own owner/repo casing can drift
// from whatever was typed into `npm run connect-repo` at setup time.
export async function getSiteByRepo(repoOwner, repoName) {
  const { rows } = await query(
    'SELECT * FROM sites WHERE lower(repo_owner) = lower($1) AND lower(repo_name) = lower($2)',
    [repoOwner, repoName]
  );
  return rows[0] || null;
}

// Single-column lookup for the suspension check every authenticated/MCP
// request now runs (PLATFORM-ADMIN-DESIGN.md §D, §I) — deliberately not
// getSiteById's full row, since this runs on every request across all three
// auth lanes and has nothing to do with the rest of the site record. Returns
// null (not 'active') for a site id that no longer exists, so callers that
// compare against 'active' fail closed by default.
export async function getSiteStatus(id) {
  const { rows } = await query('SELECT status FROM sites WHERE id = $1', [id]);
  return rows[0]?.status ?? null;
}

// Combined GSC + GA4 daily series for a site over an inclusive date range.
export async function getDailySeries(siteId, start, end) {
  // Search figures come from Search Console's screen totals (gsc_screen_daily) where we have them, else the final own-domain
  // totals (gsc_daily): the Overview shows what Search Console shows.
  const { rows } = await query(
    `SELECT
        to_char(d, 'YYYY-MM-DD') AS date,
        COALESCE(s.clicks, g.clicks) AS clicks, COALESCE(s.impressions, g.impressions) AS impressions,
        COALESCE(s.ctr, g.ctr) AS ctr, COALESCE(s.position, g.position) AS position,
        a.users, a.new_users, a.sessions, a.engaged_sessions,
        a.avg_engagement_time, a.conversions, a.bounce_rate
     FROM generate_series($2::date, $3::date, '1 day') AS d
     LEFT JOIN gsc_screen_daily s ON s.site_id = $1 AND s.date = d::date
     LEFT JOIN gsc_daily g ON g.site_id = $1 AND g.date = d::date
     LEFT JOIN ga4_daily a ON a.site_id = $1 AND a.date = d::date
     ORDER BY d`,
    [siteId, start, end]
  );
  return rows;
}

// One day's combined metrics (or nulls if missing).
export async function getDay(siteId, date) {
  const { rows } = await getDailySeries(siteId, date, date).then((r) => ({ rows: r }));
  return rows[0] || null;
}

export async function getBreakdown(siteId, date, dimType, limit = 10) {
  const { rows } = await query(
    `SELECT dim_value, clicks, impressions, ctr, position
       FROM gsc_breakdown
      WHERE site_id = $1 AND date = $2 AND dim_type = $3
      ORDER BY clicks DESC, impressions DESC
      LIMIT $4`,
    [siteId, date, dimType, limit]
  );
  return rows;
}

// Top queries (or, with dimType 'page', top pages) aggregated over a date range.
export async function getRangeTopQueries(siteId, start, end, limit = 5, dimType = 'query') {
  const { rows } = await query(
    `SELECT dim_value,
            SUM(clicks)      AS clicks,
            SUM(impressions) AS impressions
       FROM gsc_breakdown
      WHERE site_id = $1 AND dim_type = $5 AND date BETWEEN $2 AND $3
      GROUP BY dim_value
      ORDER BY clicks DESC, impressions DESC
      LIMIT $4`,
    [siteId, start, end, limit, dimType]
  );
  return rows;
}

// Channels aggregated over a date range (so low-traffic single days don't look empty).
export async function getChannelsRange(siteId, start, end) {
  const { rows } = await query(
    `SELECT channel, SUM(sessions) AS sessions, SUM(users) AS users
       FROM ga4_channels
      WHERE site_id = $1 AND date BETWEEN $2 AND $3
      GROUP BY channel
      ORDER BY sessions DESC`,
    [siteId, start, end]
  );
  return rows;
}

// Real per-day, per-channel rows over a range, unaggregated — distinct from
// getChannelsRange above (which sums the whole range into one row per
// channel, for the dashboard's range-totals view). Callers needing a daily
// time series per channel (e.g. the Data Analyst Agent's channel-level
// ingestion/anomaly-detection/forecast pipeline) need this shape instead —
// one call for the whole window rather than one call per day.
export async function getChannelsDailySeries(siteId, start, end) {
  const { rows } = await query(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, channel, sessions, users
       FROM ga4_channels
      WHERE site_id = $1 AND date BETWEEN $2 AND $3
      ORDER BY date ASC, channel ASC`,
    [siteId, start, end]
  );
  return rows;
}

export async function getChannels(siteId, date) {
  const { rows } = await query(
    `SELECT channel, sessions, users
       FROM ga4_channels
      WHERE site_id = $1 AND date = $2
      ORDER BY sessions DESC`,
    [siteId, date]
  );
  return rows;
}

export async function getNarrative(siteId, date) {
  const { rows } = await query(
    'SELECT narrative, emailed_at, daily_doc_done FROM daily_reports WHERE site_id = $1 AND date = $2',
    [siteId, date]
  );
  return rows[0] || null;
}

// Website Health score as it stood on a given date (or the closest earlier
// day we have one for) — used for the Command Center's trend chip ("+3 this
// week"). Nullable: a site with no snapshot yet simply shows no trend.
export async function getHealthScoreOnOrBefore(siteId, date) {
  const { rows } = await query(
    `SELECT website_health_score, date FROM daily_reports
      WHERE site_id = $1 AND date <= $2 AND website_health_score IS NOT NULL
      ORDER BY date DESC LIMIT 1`,
    [siteId, date]
  );
  return rows[0]?.website_health_score ?? null;
}

// Every real snapshot between two dates, oldest first — the Review Report's
// (agents/lib/review-report.js) health-score trend. Unlike
// getHealthScoreOnOrBefore (one as-of value), this is the real series a
// trend needs; honestly sparse/empty if snapshots haven't accumulated yet.
export async function getHealthScoreSeries(siteId, start, end) {
  const { rows } = await query(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, website_health_score FROM daily_reports
      WHERE site_id = $1 AND date BETWEEN $2 AND $3 AND website_health_score IS NOT NULL
      ORDER BY date ASC`,
    [siteId, start, end]
  );
  return rows;
}

// Every persisted integration_health row relevant to a site — both rows
// scoped to this site and system-wide rows (site_id IS NULL, e.g. the shared
// Google OAuth connection every site currently uses). Keyed by integration_id
// so the route can join against the registry's meta for anything never
// checked yet (no row = 'unknown', not an error).
export async function getIntegrationHealth(siteId) {
  const { rows } = await query(
    `SELECT integration_id, status, auth_status, last_success_at, last_failure_at,
            last_checked_at, error_message, recovery_action
       FROM integration_health
      WHERE site_id = $1 OR site_id IS NULL
      ORDER BY integration_id`,
    [siteId]
  );
  return rows;
}

// Most recent distinct dates competitor rankings were checked, newest first
// — rankings are fetched weekly (not daily), so "recent vs prior" for the
// competitor-intelligence agent means the last two checked dates, not a
// fixed day offset like every other agent's period comparison.
export async function getCompetitorRankingDates(siteId, limit = 2) {
  const { rows } = await query(
    'SELECT DISTINCT date FROM competitor_rankings WHERE site_id = $1 ORDER BY date DESC LIMIT $2',
    [siteId, limit]
  );
  return rows.map((r) => r.date.toISOString().slice(0, 10));
}

export async function getCompetitorRankingsOn(siteId, date) {
  const { rows } = await query(
    `SELECT query, domain, url, position, is_own_domain
       FROM competitor_rankings WHERE site_id = $1 AND date = $2
      ORDER BY query, position`,
    [siteId, date]
  );
  return rows;
}

// Available data date range for a site.
// `freshest` = newest day with FINAL search data (the best "complete" day to show).
// `earliest` = oldest day we have. `latestVisitor` = newest GA4 day (a bit fresher).
export async function getDataRange(siteId) {
  const { rows } = await query(
    `SELECT
        to_char(min(g.date), 'YYYY-MM-DD') AS earliest,
        to_char(max(g.date), 'YYYY-MM-DD') AS freshest,
        (SELECT to_char(max(date), 'YYYY-MM-DD') FROM ga4_daily WHERE site_id = $1) AS latest_visitor
       FROM gsc_daily g WHERE g.site_id = $1`,
    [siteId]
  );
  return rows[0] || { earliest: null, freshest: null, latest_visitor: null };
}

// The Overview's range: the same, but a day counts as soon as Search Console's screen shows it (gsc_screen_daily), not only
// once it is final. Used by the dashboard route only; reports and the Analyst keep getDataRange above.
export async function getScreenDataRange(siteId) {
  const { rows } = await query(
    `SELECT
        to_char(min(d), 'YYYY-MM-DD') AS earliest,
        to_char(max(d), 'YYYY-MM-DD') AS freshest,
        (SELECT to_char(max(date), 'YYYY-MM-DD') FROM ga4_daily WHERE site_id = $1) AS latest_visitor
       FROM (SELECT date AS d FROM gsc_daily WHERE site_id = $1
             UNION SELECT date FROM gsc_screen_daily WHERE site_id = $1) x`,
    [siteId]
  );
  return rows[0] || { earliest: null, freshest: null, latest_visitor: null };
}

// GSC breakdown aggregated over a date range (clicks/impressions/ctr/avg_position by dim_value).
export async function getGscBreakdownRange(siteId, start, end, dimType, limit = 10) {
  const { rows } = await query(
    `SELECT dim_value,
            SUM(clicks)      AS clicks,
            SUM(impressions) AS impressions,
            CASE WHEN SUM(impressions) = 0 THEN 0
                 ELSE ROUND(SUM(clicks)::numeric / SUM(impressions), 5) END AS ctr,
            CASE WHEN SUM(impressions) = 0 THEN NULL
                 ELSE ROUND(SUM(position * impressions) / SUM(impressions), 2) END AS avg_position
       FROM gsc_breakdown
      WHERE site_id = $1 AND dim_type = $2 AND date BETWEEN $3 AND $4
      GROUP BY dim_value
      ORDER BY clicks DESC, impressions DESC
      LIMIT $5`,
    [siteId, dimType, start, end, limit]
  );
  return rows;
}

// GA4 breakdown aggregated over a date range (sessions/users by dim_value).
export async function getGa4BreakdownRange(siteId, start, end, dimType, limit = 10) {
  const { rows } = await query(
    `SELECT dim_value,
            SUM(sessions) AS sessions,
            SUM(users)    AS users
       FROM ga4_breakdown
      WHERE site_id = $1 AND dim_type = $2 AND date BETWEEN $3 AND $4
      GROUP BY dim_value
      ORDER BY sessions DESC, users DESC
      LIMIT $5`,
    [siteId, dimType, start, end, limit]
  );
  return rows;
}

// Real per-day, per-dim_value rows over a range, unaggregated — distinct
// from getGscBreakdownRange/getGa4BreakdownRange above (which sum the whole
// range into one row per dim_value, for the dashboard's top-N view).
// Callers needing a daily time series per dimension value (e.g. the Data
// Analyst Agent's device/country ingestion pipeline) need this shape
// instead — one call for the whole window rather than one call per day.
export async function getGscBreakdownDailySeries(siteId, start, end, dimType) {
  const { rows } = await query(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, dim_value, clicks, impressions, ctr, position
       FROM gsc_breakdown
      WHERE site_id = $1 AND dim_type = $2 AND date BETWEEN $3 AND $4
      ORDER BY date ASC, dim_value ASC`,
    [siteId, dimType, start, end]
  );
  return rows;
}

export async function getGa4BreakdownDailySeries(siteId, start, end, dimType) {
  const { rows } = await query(
    `SELECT to_char(date, 'YYYY-MM-DD') AS date, dim_value, sessions, users
       FROM ga4_breakdown
      WHERE site_id = $1 AND dim_type = $2 AND date BETWEEN $3 AND $4
      ORDER BY date ASC, dim_value ASC`,
    [siteId, dimType, start, end]
  );
  return rows;
}

// Real per-day rows for 'page'/'query' dim_types, but bounded to the top N
// (by clicks) PER DAY, unlike getGscBreakdownDailySeries above — real page/
// query cardinality can be thousands of distinct values per day, so an
// unbounded per-day series (fine for the handful of devices/countries that
// function serves) isn't safe here. Same shape as get_gsc_breakdown's
// range-aggregated top-N, but per day.
export async function getGscBreakdownDailyTopN(siteId, start, end, dimType, limit = 50) {
  const { rows } = await query(
    `SELECT date, dim_value, clicks, impressions, ctr, position FROM (
       SELECT to_char(date, 'YYYY-MM-DD') AS date, dim_value, clicks, impressions, ctr, position,
              ROW_NUMBER() OVER (PARTITION BY date ORDER BY clicks DESC NULLS LAST) AS rn
         FROM gsc_breakdown
        WHERE site_id = $1 AND dim_type = $2 AND date BETWEEN $3 AND $4
     ) ranked
     WHERE rn <= $5
     ORDER BY date ASC, clicks DESC`,
    [siteId, dimType, start, end, limit]
  );
  return rows;
}

// Top landing page per query over a date range — one row per query, picking the
// page with the most clicks. Lets the UI answer "which page did this query land on?"
export async function getTopPagePerQuery(siteId, start, end) {
  const { rows } = await query(
    `SELECT DISTINCT ON (query) query, page, clicks
       FROM (
         SELECT query, page, SUM(clicks) AS clicks
           FROM gsc_query_page
          WHERE site_id = $1 AND date BETWEEN $2 AND $3
          GROUP BY query, page
       ) t
      ORDER BY query, clicks DESC`,
    [siteId, start, end]
  );
  return rows;
}

// Real query cannibalization: queries where 2+ of the site's OWN pages both
// genuinely rank (real position, real impressions) for the same real query
// — getTopPagePerQuery deliberately collapses to one winning page per query
// (DISTINCT ON), which is exactly why this was invisible before. Grouped in
// JS rather than a single SQL query since "2+ real-ranking pages for the
// same query" needs a per-query array, not a flat row set.
// minImpressions was 5: a page with a handful of stray impressions on a query
// is not "competing" for it — raised to 20 so both pages need real exposure.
export async function getCannibalizedQueries(siteId, start, end, { minImpressions = 20, maxPosition = 20, limit = 20 } = {}) {
  const { rows } = await query(
    `SELECT query, page,
            SUM(clicks) AS clicks,
            SUM(impressions) AS impressions,
            ROUND(SUM(position * impressions) / NULLIF(SUM(impressions), 0), 2) AS avg_position
       FROM gsc_query_page
      WHERE site_id = $1 AND date BETWEEN $2 AND $3
      GROUP BY query, page
     HAVING SUM(impressions) >= $4`,
    [siteId, start, end, minImpressions]
  );

  const byQuery = new Map();
  for (const r of rows) {
    if (!byQuery.has(r.query)) byQuery.set(r.query, []);
    byQuery.get(r.query).push(r);
  }

  const conflicts = [];
  for (const [q, pages] of byQuery) {
    // Both/all pages must genuinely rank (real position within maxPosition)
    // — real impression noise from an unranked page shouldn't count as
    // "competing," matching the source guidance this check is modeled on
    // ("similar positions, both in top 20, split clicks").
    const ranking = pages.filter((p) => p.avg_position != null && Number(p.avg_position) <= maxPosition);
    if (ranking.length < 2) continue;
    ranking.sort((a, b) => Number(b.clicks) - Number(a.clicks));
    conflicts.push({ query: q, pages: ranking });
  }

  conflicts.sort((a, b) =>
    b.pages.reduce((s, p) => s + Number(p.clicks), 0) - a.pages.reduce((s, p) => s + Number(p.clicks), 0)
  );
  return conflicts.slice(0, limit);
}

// One row per (query, page) actually seen in gsc_query_page over the range,
// with clicks/impressions/CTR/position all together — the join
// getTopPagePerQuery deliberately drops (it keeps page only, no metrics) and
// keyword_clusters never had (append-only 14-day snapshots with no page
// column at all, see agents/lib/growth-opportunities.js for why this
// replaces that as the Analyst page's opportunity source). Real numbers
// only: no estimated search volume exists anywhere in this schema.
export async function getQueryPageMetrics(siteId, start, end, { minImpressions = 5 } = {}) {
  const { rows } = await query(
    `SELECT query, page,
            SUM(clicks) AS clicks,
            SUM(impressions) AS impressions,
            ROUND(SUM(position * impressions) / NULLIF(SUM(impressions), 0), 2) AS avg_position,
            ROUND((SUM(clicks)::numeric / NULLIF(SUM(impressions), 0)), 4) AS ctr
       FROM gsc_query_page
      WHERE site_id = $1 AND date BETWEEN $2 AND $3
      GROUP BY query, page
     HAVING SUM(impressions) >= $4`,
    [siteId, start, end, minImpressions]
  );
  return rows.map((r) => ({
    query: r.query,
    page: r.page,
    clicks: Number(r.clicks),
    impressions: Number(r.impressions),
    avgPosition: r.avg_position != null ? Number(r.avg_position) : null,
    ctr: r.ctr != null ? Number(r.ctr) : 0,
  }));
}

// Top queries driving traffic to a single landing page over a date range —
// the reverse of getTopPagePerQuery, used by the Content Gap Agent to know
// which real query to check a page's content against (e.g. does it signal
// comparison intent).
export async function getQueriesForPage(siteId, start, end, page, limit = 3) {
  const { rows } = await query(
    `SELECT query, SUM(clicks) AS clicks, SUM(impressions) AS impressions
       FROM gsc_query_page
      WHERE site_id = $1 AND page = $2 AND date BETWEEN $3 AND $4
      GROUP BY query
      ORDER BY clicks DESC, impressions DESC
      LIMIT $5`,
    [siteId, page, start, end, limit]
  );
  return rows;
}

// Top device+country for each query over a date range — one row per query,
// picking the device/country combo with the most clicks. Lets the UI show
// "mostly mobile · Indonesia" alongside the landing page for that query.
export async function getTopDeviceCountryPerQuery(siteId, start, end) {
  const { rows } = await query(
    `SELECT DISTINCT ON (query) query, device, country, clicks
       FROM (
         SELECT query, device, country, SUM(clicks) AS clicks
           FROM gsc_query_page
          WHERE site_id = $1 AND date BETWEEN $2 AND $3
          GROUP BY query, device, country
       ) t
      ORDER BY query, clicks DESC`,
    [siteId, start, end]
  );
  return rows;
}

// Drops movers that are noise or an artifact of what the breakdown table
// happens to contain. Pure so it is unit-testable without a DB.
//   minClicks      — the LARGER of the two periods must reach this, so a
//                    '2 to 0' / '1 to 3' wobble is never a mover.
//   significantZ   — |recent-prior|/sqrt(recent+prior) (a Poisson-difference
//                    z) must reach this; 0 disables the test.
//   requireBoth    — the query must have a row in BOTH windows. gsc_breakdown
//                    stores only the top-N queries per day (and anonymised
//                    queries not at all: query-dimension clicks are ~37% of
//                    total on site 1, with per-day rows jumping ~25 -> 60-120
//                    on 2026-08-29), so a query ABSENT from one window may
//                    simply have fallen out of the top-N — absence is not 0.
export function filterMovers(rows, { minClicks = 0, significantZ = 0, requireBoth = false } = {}) {
  return rows.filter((x) => {
    const recent = Number(x.recent);
    const prior = Number(x.prior);
    if (recent - prior === 0) return false;
    if (requireBoth && (!x.in_recent || !x.in_prior)) return false;
    if (Math.max(recent, prior) < minClicks) return false;
    if (significantZ > 0 && Math.abs(recent - prior) / Math.sqrt(recent + prior) < significantZ) return false;
    return true;
  });
}

// Top movers: change in query clicks, recent week vs the week before.
// Returns gainers (biggest increase) and droppers (biggest decrease).
// `opts` is filterMovers' options; the default (none) is the legacy
// unfiltered behavior that the daily/weekly report and dashboard still use —
// the query-intelligence agent opts in to the conservative filters.
export async function getTopMovers(siteId, recent, prior, limit = 8, opts = {}) {
  const { rows } = await query(
    `WITH r AS (
        SELECT dim_value, SUM(clicks) clicks FROM gsc_breakdown
         WHERE site_id=$1 AND dim_type='query' AND date BETWEEN $2 AND $3
         GROUP BY dim_value),
      p AS (
        SELECT dim_value, SUM(clicks) clicks FROM gsc_breakdown
         WHERE site_id=$1 AND dim_type='query' AND date BETWEEN $4 AND $5
         GROUP BY dim_value)
     SELECT COALESCE(r.dim_value, p.dim_value) AS query,
            COALESCE(r.clicks,0) AS recent,
            COALESCE(p.clicks,0) AS prior,
            COALESCE(r.clicks,0) - COALESCE(p.clicks,0) AS delta,
            (r.dim_value IS NOT NULL) AS in_recent,
            (p.dim_value IS NOT NULL) AS in_prior
       FROM r FULL OUTER JOIN p ON r.dim_value = p.dim_value`,
    [siteId, recent.start, recent.end, prior.start, prior.end]
  );
  const moved = filterMovers(rows, opts);
  const gainers = moved.filter((x) => x.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, limit);
  const droppers = moved.filter((x) => x.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, limit);
  return { gainers, droppers };
}

// Window helper: every date in [start, end] that `table` has at least one row
// for (table is 'gsc' -> gsc_breakdown, 'ga4' -> ga4_breakdown). Feeds
// agents/lib/window-coverage.js's assessWindows so a recent-vs-prior
// comparison can abstain when a window is mostly missing. Read-only.
export async function getBreakdownDataDates(siteId, source, dimType, start, end) {
  const table = source === 'ga4' ? 'ga4_breakdown' : 'gsc_breakdown';
  const { rows } = await query(
    `SELECT DISTINCT to_char(date, 'YYYY-MM-DD') AS d FROM ${table}
      WHERE site_id = $1 AND dim_type = $2 AND date BETWEEN $3 AND $4`,
    [siteId, dimType, start, end]
  );
  return rows.map((r) => r.d);
}

// Clicks/impressions/position for ONE exact query over a range, straight from
// gsc_breakdown — a direct lookup, not a scan of the top-N queries, so a
// query outside the top 200 is still found. Null when it has no rows.
export async function getQueryPerformance(siteId, queryText, start, end) {
  const { rows } = await query(
    `SELECT SUM(clicks) AS clicks, SUM(impressions) AS impressions,
            CASE WHEN SUM(impressions) = 0 THEN NULL
                 ELSE ROUND(SUM(position * impressions) / SUM(impressions), 2) END AS avg_position
       FROM gsc_breakdown
      WHERE site_id = $1 AND dim_type = 'query' AND dim_value = $2 AND date BETWEEN $3 AND $4
     HAVING COUNT(*) > 0 AND SUM(impressions) > 0`,
    [siteId, queryText, start, end]
  );
  return rows[0] || null;
}

// Per-dim_value search performance aggregated over a date range: clicks,
// impressions, an impression-weighted average position, and CTR computed
// from the summed clicks/impressions (not an average of daily CTRs, which
// would over-weight low-traffic days). Used by agents that need real
// position/CTR — unlike getGscBreakdownRange, which only sums clicks/impressions.
export async function getSearchPerformanceRange(siteId, start, end, dimType, limit = 50) {
  const { rows } = await query(
    `SELECT dim_value,
            SUM(clicks) AS clicks,
            SUM(impressions) AS impressions,
            CASE WHEN SUM(impressions) = 0 THEN 0
                 ELSE ROUND(SUM(clicks)::numeric / SUM(impressions), 5) END AS ctr,
            CASE WHEN SUM(impressions) = 0 THEN NULL
                 ELSE ROUND(SUM(position * impressions) / SUM(impressions), 2) END AS avg_position
       FROM gsc_breakdown
      WHERE site_id = $1 AND dim_type = $2 AND date BETWEEN $3 AND $4
      GROUP BY dim_value
     HAVING SUM(impressions) > 0
      ORDER BY impressions DESC
      LIMIT $5`,
    [siteId, dimType, start, end, limit]
  );
  return rows;
}

// Real impressions for a specific, small list of pages — not a top-N cut.
// getSearchPerformanceRange's `limit` means a page ranked just outside it
// (e.g. #150 on a site with 100+ actively-trafficked pages) is invisible to
// callers that only use the top-N result, which previously led candidate-
// pages.js to treat "not in the top N" as "zero impressions" — false for
// any such page. This targets exactly the pages asked for, so "no row
// returned" here really does mean zero real impressions in this range.
export async function getSearchPerformanceForPages(siteId, start, end, pages) {
  if (!pages?.length) return [];
  const { rows } = await query(
    `SELECT dim_value, SUM(clicks) AS clicks, SUM(impressions) AS impressions
       FROM gsc_breakdown
      WHERE site_id = $1 AND dim_type = 'page' AND date BETWEEN $2 AND $3 AND dim_value = ANY($4)
      GROUP BY dim_value
     HAVING SUM(impressions) > 0`,
    [siteId, start, end, pages]
  );
  return rows;
}

// The pages actually driving one specific device's real search volume,
// ranked by impressions — the missing piece device-ctr-diagnosis.js needs
// to go from "this DEVICE's CTR is low" (device-intelligence.js's own
// sitewide gsc_breakdown aggregate) to "these are the real PAGES behind it,
// worth inspecting for a page-level cause." gsc_query_page already stores a
// device column per row (ingest/gsc.js's 4-dim query/page/device/country
// pull); nothing before this read it grouped by (page, device) — every
// existing device query (getSearchPerformanceRange, getTopDeviceCountryPerQuery)
// aggregates by query or by device alone, never surfacing which pages sit
// behind a device's own numbers.
export async function getPagePerformanceByDevice(siteId, start, end, device, limit = 10) {
  const { rows } = await query(
    `SELECT page,
            SUM(clicks) AS clicks,
            SUM(impressions) AS impressions,
            CASE WHEN SUM(impressions) = 0 THEN 0
                 ELSE ROUND(SUM(clicks)::numeric / SUM(impressions), 5) END AS ctr
       FROM gsc_query_page
      WHERE site_id = $1 AND device = $2 AND date BETWEEN $3 AND $4
      GROUP BY page
     HAVING SUM(impressions) > 0
      ORDER BY impressions DESC
      LIMIT $5`,
    [siteId, device, start, end, limit]
  );
  return rows.map((r) => ({ page: r.page, clicks: Number(r.clicks), impressions: Number(r.impressions), ctr: Number(r.ctr) }));
}

// Top movers for a ga4_breakdown dimension (e.g. 'country'): change in
// sessions, recent period vs an equal-length prior period. Same gainers/
// droppers shape as getTopMovers, but against GA4 visitor data instead of
// GSC query clicks.
export async function getGa4BreakdownDelta(siteId, dimType, recent, prior, limit = 8) {
  const { rows } = await query(
    `WITH r AS (
        SELECT dim_value, SUM(sessions) sessions FROM ga4_breakdown
         WHERE site_id=$1 AND dim_type=$2 AND date BETWEEN $3 AND $4
         GROUP BY dim_value),
      p AS (
        SELECT dim_value, SUM(sessions) sessions FROM ga4_breakdown
         WHERE site_id=$1 AND dim_type=$2 AND date BETWEEN $5 AND $6
         GROUP BY dim_value)
     SELECT COALESCE(r.dim_value, p.dim_value) AS dim_value,
            COALESCE(r.sessions,0) AS recent,
            COALESCE(p.sessions,0) AS prior,
            COALESCE(r.sessions,0) - COALESCE(p.sessions,0) AS delta
       FROM r FULL OUTER JOIN p ON r.dim_value = p.dim_value`,
    [siteId, dimType, recent.start, recent.end, prior.start, prior.end]
  );
  const moved = rows.filter((x) => Number(x.delta) !== 0);
  const gainers = moved.filter((x) => x.delta > 0).sort((a, b) => b.delta - a.delta).slice(0, limit);
  const droppers = moved.filter((x) => x.delta < 0).sort((a, b) => a.delta - b.delta).slice(0, limit);
  return { gainers, droppers };
}

// The weekly report doc URL for a site, or null if not created yet.
export async function getWeeklyDocUrl(siteId) {
  const { rows } = await query('SELECT weekly_doc_id FROM sites WHERE id = $1', [siteId]);
  const id = rows[0]?.weekly_doc_id;
  return id ? `https://docs.google.com/document/d/${id}/edit` : null;
}

// The daily report doc URL for a site, or null if not created yet.
export async function getDailyDocUrl(siteId) {
  const { rows } = await query('SELECT daily_doc_id FROM sites WHERE id = $1', [siteId]);
  const id = rows[0]?.daily_doc_id;
  return id ? `https://docs.google.com/document/d/${id}/edit` : null;
}

// The monthly report doc URL for a site, or null if not created yet.
export async function getMonthlyDocUrl(siteId) {
  const { rows } = await query('SELECT monthly_doc_id FROM sites WHERE id = $1', [siteId]);
  const id = rows[0]?.monthly_doc_id;
  return id ? `https://docs.google.com/document/d/${id}/edit` : null;
}

// Aggregate totals for any explicit date range — used by week comparison.
// avg_position deliberately has NO COALESCE: 0 is a real (the best possible)
// rank, so coercing "no GSC rows this period" to 0 would fabricate a perfect
// position instead of honestly reporting no data — same rule Overview.jsx's
// position handling already follows. Real NULL flows through to the
// frontend, which already renders it as "—".
export async function getRangeTotals(siteId, start, end) {
  const { rows } = await query(
    `SELECT
        COALESCE(SUM(COALESCE(s.clicks, g.clicks)),0)       AS clicks,
        COALESCE(SUM(COALESCE(s.impressions, g.impressions)),0)  AS impressions,
        CASE WHEN SUM(COALESCE(s.impressions, g.impressions)) > 0
             THEN ROUND(SUM(COALESCE(s.position, g.position) * COALESCE(s.impressions, g.impressions)) / SUM(COALESCE(s.impressions, g.impressions)), 2)
             ELSE NULL END              AS avg_position,
        COALESCE(SUM(a.users),0)        AS users,
        COALESCE(SUM(a.new_users),0)    AS new_users,
        COALESCE(SUM(a.sessions),0)     AS sessions,
        COALESCE(SUM(a.conversions),0)  AS conversions
     FROM generate_series($2::date, $3::date, '1 day') AS d
     LEFT JOIN gsc_screen_daily s ON s.site_id = $1 AND s.date = d::date
     LEFT JOIN gsc_daily g ON g.site_id = $1 AND g.date = d::date
     LEFT JOIN ga4_daily a ON a.site_id = $1 AND a.date = d::date`,
    [siteId, start, end]
  );
  return rows[0];
}

// Aggregate totals for a month (YYYY-MM) — used by the comparison view.
export async function getMonthlyTotals(siteId, year, month) {
  const start = `${year}-${String(month).padStart(2, '0')}-01`;
  const { rows } = await query(
    `SELECT
        COALESCE(SUM(COALESCE(s.clicks, g.clicks)),0)       AS clicks,
        COALESCE(SUM(COALESCE(s.impressions, g.impressions)),0)  AS impressions,
        CASE WHEN SUM(COALESCE(s.impressions, g.impressions)) > 0
             THEN ROUND(SUM(COALESCE(s.position, g.position) * COALESCE(s.impressions, g.impressions)) / SUM(COALESCE(s.impressions, g.impressions)), 2)
             ELSE NULL END              AS avg_position,
        COALESCE(SUM(a.users),0)        AS users,
        COALESCE(SUM(a.new_users),0)    AS new_users,
        COALESCE(SUM(a.sessions),0)     AS sessions,
        COALESCE(SUM(a.conversions),0)  AS conversions
     FROM generate_series($2::date, ($2::date + interval '1 month' - interval '1 day'), '1 day') AS d
     LEFT JOIN gsc_screen_daily s ON s.site_id = $1 AND s.date = d::date
     LEFT JOIN gsc_daily g ON g.site_id = $1 AND g.date = d::date
     LEFT JOIN ga4_daily a ON a.site_id = $1 AND a.date = d::date`,
    [siteId, start]
  );
  return rows[0];
}

// Staleness cache for metrics.js's /ai-compare and /ai-compare-range — lets
// the route skip a fresh callLLM when the underlying totals for the same
// (site, compareType, paramsKey) haven't changed since the last generation.
// See migration 160.
export async function getAiCompareCache(siteId, compareType, paramsKey) {
  const { rows } = await query(
    `SELECT data_signature, plan, generated_at
       FROM ai_compare_cache
      WHERE site_id = $1 AND compare_type = $2 AND params_key = $3`,
    [siteId, compareType, paramsKey]
  );
  return rows[0] || null;
}

export async function saveAiCompareCache(siteId, compareType, paramsKey, dataSignature, plan) {
  const { rows } = await query(
    `INSERT INTO ai_compare_cache (site_id, compare_type, params_key, data_signature, plan)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (site_id, compare_type, params_key)
     DO UPDATE SET data_signature = EXCLUDED.data_signature, plan = EXCLUDED.plan, generated_at = now()
     RETURNING data_signature, plan, generated_at`,
    [siteId, compareType, paramsKey, JSON.stringify(dataSignature), plan]
  );
  return rows[0];
}

// How much a date range's GA4 figures can be trusted (migration 238), for display beside them.
//
// Returns the WORST verdict in the range plus the days behind it, because a week containing one sampled day is not a
// clean week — showing its total without a word would overstate what GA4 actually returned. Days ingested before the
// verdict existed are counted as `unassessed` and deliberately NOT treated as clean: we do not know, and saying
// "complete" about a day we never assessed would be a claim we cannot support.
//
// `worst` is null only when nothing in the range was assessed at all, which readers render as no badge rather than a
// reassuring one.
export async function getGa4DataQuality(siteId, start, end) {
  const { rows } = await query(
    `SELECT date, data_confidence, data_quality
       FROM ga4_daily
      WHERE site_id = $1 AND date BETWEEN $2 AND $3
      ORDER BY date`,
    [siteId, start, end]
  );
  if (!rows.length) return { worst: null, days: 0, unassessed: 0, counts: {}, affectedDays: [], notes: [] };

  const RANK = { complete: 0, partial: 1, estimated: 2 };
  const counts = { complete: 0, partial: 0, estimated: 0 };
  let unassessed = 0;
  let worst = null;
  const affectedDays = [];
  const notes = new Set();

  // Notes are rebuilt from the stored FLAGS, not from each day's stored note text. The text contains that day's own
  // percentage, so de-duplicating the strings keeps one line per distinct number — which is how a 30-day period ended
  // up telling someone "the city breakdown accounts for 93%…" and "…73%…" as if they were two separate problems. One
  // cause is one sentence, however many days it ran for.
  const sampled = { days: 0, lowestRatio: null };
  let thresholdedDays = 0;
  let otherRowDays = 0;
  const incompleteByDimension = new Map(); // dimension -> { days, worstMissingShare }

  for (const r of rows) {
    const verdict = r.data_confidence;
    if (!verdict) { unassessed += 1; continue; }
    counts[verdict] = (counts[verdict] || 0) + 1;
    if (worst == null || RANK[verdict] > RANK[worst]) worst = verdict;
    if (verdict === 'complete') continue;

    affectedDays.push({ date: r.date, confidence: verdict });
    const flags = r.data_quality?.flags || {};
    if (verdict === 'estimated') {
      sampled.days += 1;
      const ratio = r.data_quality?.samplingRatio;
      if (typeof ratio === 'number' && (sampled.lowestRatio == null || ratio < sampled.lowestRatio)) sampled.lowestRatio = ratio;
    }
    if (flags.thresholded) thresholdedDays += 1;
    if (flags.otherRowPresent) otherRowDays += 1;
    for (const b of flags.incompleteBreakdowns || []) {
      const current = incompleteByDimension.get(b.dimension) || { days: 0, worstMissingShare: 0 };
      current.days += 1;
      current.worstMissingShare = Math.max(current.worstMissingShare, Number(b.missingShare) || 0);
      incompleteByDimension.set(b.dimension, current);
    }
  }

  const dayWord = (n) => (n === 1 ? 'day' : 'days');
  if (sampled.days) {
    const share = sampled.lowestRatio != null ? ` (as little as ${Math.round(sampled.lowestRatio * 100)}% of events on one day)` : '';
    notes.add(`Google returned sampled data on ${sampled.days} ${dayWord(sampled.days)}${share}, so those figures are estimates rather than exact counts.`);
  }
  if (thresholdedDays) {
    notes.add(`Google withheld some rows on ${thresholdedDays} ${dayWord(thresholdedDays)} to protect individual privacy, which happens when traffic is low or when demographics and signals are enabled. Totals are still Google's own; some breakdown rows are missing.`);
  }
  if (otherRowDays) {
    notes.add(`On ${otherRowDays} ${dayWord(otherRowDays)} some rows were grouped into "(other)" by Google because the dimension had too many distinct values, so that list is not complete.`);
  }
  for (const [dimension, info] of [...incompleteByDimension].sort((a, b) => b[1].worstMissingShare - a[1].worstMissingShare)) {
    const lowest = Math.round((1 - info.worstMissingShare) * 100);
    notes.add(`The ${dimension} breakdown was incomplete on ${info.days} ${dayWord(info.days)} — as little as ${lowest}% of the day's total was returned.`);
  }

  return {
    worst, days: rows.length, unassessed, counts, affectedDays,
    // De-duplicated across the range: the same cause repeated for 30 days is one thing to tell someone, not thirty.
    notes: [...notes],
  };
}
