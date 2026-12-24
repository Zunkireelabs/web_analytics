import { query } from '../db.js';

// Persistence for fix_impact (migration 104) — "what did this merged fix
// actually do to real Search Console numbers", as opposed to
// fix-verifications.js's "is the issue genuinely gone from the live page".
// Same append-then-resolve shape as that module: a pending row is created the
// moment a PR merges, and a later sweep fills in the measurement.

// How long after the merge to measure. 28 days of post-merge data is the
// shortest window in which a search-performance change is worth reading at all,
// and GSC finalizes with a real ~3-day lag (see job.js's GSC_LAG_DAYS), so the
// data for day 28 does not exist until day 31. Measuring earlier would not be
// "an early read", it would be reading a window the database has not been given
// yet — and reporting a fabricated-looking zero.
const WINDOW_DAYS = Number(process.env.FIX_IMPACT_WINDOW_DAYS) || 28;
const GSC_LAG_DAYS = 3;
export const IMPACT_DELAY_DAYS = WINDOW_DAYS + GSC_LAG_DAYS;
export { WINDOW_DAYS as IMPACT_WINDOW_DAYS };

// Site-level fixes have no single page whose metrics could be attributed to
// them — llms-txt, robots-fix and sitemap change how the whole site is
// crawled/understood. Recorded as 'unmeasurable' up front rather than being
// attributed to the homepage, which would be an invented attribution.
const SITE_LEVEL_GENERATOR_IDS = new Set([
  'llms-txt', 'robots-fix', 'sitemap', 'security-headers', 'html-lang',
  'cookie-policy', 'privacy-policy', 'terms-of-service',
]);

export function isMeasurableFix(generatorId, pageUrl) {
  return !SITE_LEVEL_GENERATOR_IDS.has(generatorId) && !!pageUrl;
}

// Why a change cannot be measured, in words a person can read. Stored on the row (in `delta`, which an unmeasurable row otherwise leaves empty) so
// "unmeasurable" is never an unexplained bucket. null when the change IS measurable.
export function unmeasurableReason(generatorId, pageUrl) {
  if (SITE_LEVEL_GENERATOR_IDS.has(generatorId)) return `${generatorId} changes the whole site, so there is no single page whose clicks could be attributed to it.`;
  if (!pageUrl) return 'No page URL was recorded for this change, so there is no page to measure.';
  return null;
}

// Idempotent on draft_id (unique index): a draft that somehow merges twice
// updates its pending row rather than accumulating duplicate measurements of
// the same window. Never overwrites an already-completed measurement.
// goalId (migration 172): the goal the shipping recommendation was aligned
// with at merge time, if any — a fact of this measurement, not recomputed
// later. Foundation only for now: nothing reads it back yet beyond the row
// itself (no "Goal Progress" view exists), but scheduling it here means a
// future one needs zero new plumbing to group already-measured outcomes by
// goal. Best-effort, same as the rest of this call: a failed goal lookup
// must never block scheduling the (already real) measurement.
//
// deploymentId (migration 175): the same deployments.js row (migration 153)
// fix-verification.js's live re-check promotes to 'deployed' — see
// agents/lib/fix-impact.js's measureOne, which consults it before measuring
// rather than assuming this scheduling call's mergedAt was itself a live
// deploy. Optional: a row with no deployment tracked (an older merge, or one
// where recordDeploymentObserved itself failed) measures exactly as before.
export async function scheduleImpactMeasurement(siteId, { draftId, pageUrl, generatorId, mergedAt, goalId = null, deploymentId = null }) {
  const measurable = isMeasurableFix(generatorId, pageUrl);
  const { rows } = await query(
    `INSERT INTO fix_impact (site_id, draft_id, page_url, generator_id, merged_at, measure_after, status, goal_id, deployment_id, delta)
     VALUES ($1, $2, $3, $4, COALESCE($5, now()), COALESCE($5, now()) + ($6 * interval '1 day'), $7, $8, $9, $10::jsonb)
     ON CONFLICT (draft_id) DO UPDATE
       SET merged_at = EXCLUDED.merged_at,
           measure_after = EXCLUDED.measure_after,
           page_url = EXCLUDED.page_url,
           goal_id = EXCLUDED.goal_id,
           deployment_id = EXCLUDED.deployment_id
     WHERE fix_impact.status = 'pending'
     RETURNING *`,
    [siteId, draftId, pageUrl || null, generatorId, mergedAt || null, IMPACT_DELAY_DAYS,
      measurable ? 'pending' : 'unmeasurable', goalId || null, deploymentId || null,
      measurable ? null : JSON.stringify({ reason: unmeasurableReason(generatorId, pageUrl) })]
  );
  return rows[0] || null;
}

/** Merged blog posts whose measurement was written off because no address was recorded, with what is needed to work it out. */
export async function listPostsWithoutAddress() {
  const { rows } = await query(
    `SELECT f.id, f.site_id, d.action_type, d.target_file_path, d.content FROM fix_impact f JOIN drafts d ON d.id = f.draft_id
      WHERE f.status = 'unmeasurable' AND f.page_url IS NULL AND f.generator_id = 'blog-outline'`);
  return rows;
}
export async function setImpactAddress(id, pageUrl) {
  await query(`UPDATE fix_impact SET page_url = $2, status = 'pending', delta = NULL WHERE id = $1 AND status = 'unmeasurable'`, [id, pageUrl]);
}

export async function getDueImpactMeasurements(limit = 50) {
  const { rows } = await query(
    `SELECT * FROM fix_impact
      WHERE status = 'pending' AND measure_after <= now()
      ORDER BY measure_after
      LIMIT $1`,
    [limit]
  );
  return rows;
}

export async function recordImpactOutcome(id, { status, beforeWindow, afterWindow, delta }) {
  const { rows } = await query(
    `UPDATE fix_impact
        SET status = $2, measured_at = now(),
            before_window = $3, after_window = $4, delta = $5
      WHERE id = $1
      RETURNING *`,
    [id, status,
      beforeWindow ? JSON.stringify(beforeWindow) : null,
      afterWindow ? JSON.stringify(afterWindow) : null,
      delta ? JSON.stringify(delta) : null]
  );
  return rows[0] || null;
}

// Real Search Console totals for ONE page over a date range. gsc_breakdown's
// per-page rows are what the dashboard already reads; this aggregates them the
// same way getSearchPerformanceRange does (impression-weighted position, not a
// plain average of daily positions, which would over-weight low-traffic days).
//
// Returns null when the page has no impressions in the window at all — an
// honest "no data", distinct from a real zero, so the caller can report
// insufficient-data rather than a fabricated 0% change.
export async function getPageSearchTotals(siteId, page, start, end) {
  const { rows } = await query(
    `SELECT SUM(clicks)::int AS clicks,
            SUM(impressions)::int AS impressions,
            CASE WHEN SUM(impressions) = 0 THEN NULL
                 ELSE ROUND(SUM(clicks)::numeric / SUM(impressions), 5) END AS ctr,
            CASE WHEN SUM(impressions) = 0 THEN NULL
                 ELSE ROUND(SUM(position * impressions) / SUM(impressions), 2) END AS avg_position
       FROM gsc_breakdown
      WHERE site_id = $1 AND dim_type = 'page' AND dim_value = ANY($2::text[])
        AND date BETWEEN $3 AND $4`,
    // Search Console reports whichever form the site serves; our record may have the other one.
    [siteId, [String(page).replace(/\/+$/, ''), `${String(page).replace(/\/+$/, '')}/`], start, end]
  );
  const r = rows[0];
  if (!r || !r.impressions) return null;
  return {
    clicks: r.clicks, impressions: r.impressions,
    ctr: r.ctr == null ? null : Number(r.ctr),
    avgPosition: r.avg_position == null ? null : Number(r.avg_position),
    start, end,
  };
}

// The whole site's search totals for a window, from the daily series. This is the CONTROL for a page measurement: a
// page's clicks rising 40% while the entire site rose 40% says the season or the algorithm moved, not the fix. Same
// shape and same null-means-no-data rule as getPageSearchTotals, so the two are compared like for like.
export async function getSiteSearchTotals(siteId, start, end) {
  const { rows } = await query(
    `SELECT SUM(clicks)::int AS clicks,
            SUM(impressions)::int AS impressions,
            CASE WHEN SUM(impressions) = 0 THEN NULL
                 ELSE ROUND(SUM(clicks)::numeric / SUM(impressions), 5) END AS ctr,
            CASE WHEN SUM(impressions) = 0 THEN NULL
                 ELSE ROUND(SUM(position * impressions) / SUM(impressions), 2) END AS avg_position
       FROM gsc_daily
      WHERE site_id = $1 AND date BETWEEN $2 AND $3`,
    [siteId, start, end]
  );
  const r = rows[0];
  if (!r || !r.impressions) return null;
  return {
    clicks: r.clicks, impressions: r.impressions,
    ctr: r.ctr == null ? null : Number(r.ctr),
    avgPosition: r.avg_position == null ? null : Number(r.avg_position),
    start, end,
  };
}

// Other merged drafts on the SAME page inside [start, end]. Any hit means the page's movement belongs to several
// changes at once, so the measurement cannot be attributed to one generator.
export async function getOverlappingDraftIds(siteId, pageUrl, draftId, start, end) {
  const { rows } = await query(
    `SELECT draft_id FROM fix_impact
      WHERE site_id = $1 AND page_url = $2 AND draft_id IS DISTINCT FROM $3
        AND merged_at::date BETWEEN $4 AND $5
      ORDER BY draft_id`,
    [siteId, pageUrl, draftId, start, end]
  );
  return rows.map((r) => r.draft_id);
}

// The per-page CONTROL: the site's other pages that had no merged change anywhere in [before.start, after.end], summed
// over each window. null when either window has no data, so the caller can fall back to the whole-site series.
export async function getControlSearchTotals(siteId, page, windows) {
  const { rows } = await query(
    `SELECT CASE WHEN date <= $4::date THEN 'before' ELSE 'after' END AS side,
            SUM(clicks)::int AS clicks, SUM(impressions)::int AS impressions
       FROM gsc_breakdown b
      WHERE b.site_id = $1 AND b.dim_type = 'page' AND b.dim_value <> $2
        AND (b.date BETWEEN $3 AND $4 OR b.date BETWEEN $5 AND $6)
        AND NOT EXISTS (SELECT 1 FROM fix_impact f
                         WHERE f.site_id = b.site_id AND f.page_url = b.dim_value
                           AND f.merged_at::date BETWEEN $3 AND $6)
      GROUP BY 1`,
    [siteId, page, windows.before.start, windows.before.end, windows.after.start, windows.after.end]
  );
  const side = (k) => rows.find((r) => r.side === k);
  const before = side('before'), after = side('after');
  if (!before?.impressions || !after?.impressions) return null;
  const pick = (r) => ({ clicks: r.clicks, impressions: r.impressions });
  return { before: pick(before), after: pick(after) };
}

// Measured outcomes for reporting. Only rows that actually produced a
// measurement — 'pending'/'unmeasurable' rows would pad a report with entries
// carrying no information.
export async function listMeasuredImpact(siteId, limit = 50) {
  const { rows } = await query(
    `SELECT * FROM fix_impact
      WHERE site_id = $1 AND status = 'measured'
      ORDER BY measured_at DESC
      LIMIT $2`,
    [siteId, limit]
  );
  return rows;
}

// Aggregate measured outcomes per generator — the shape a future calibration
// step needs to ask "does this generator's expectedImpact resemble what
// actually happens?". Deliberately just the real numbers; nothing here decides
// what to do with them yet.
export async function impactByGenerator(siteId) {
  const { rows } = await query(
    `SELECT generator_id,
            count(*)::int AS measured,
            SUM((delta->>'impressions')::numeric)::int AS impressions_delta,
            SUM((delta->>'clicks')::numeric)::int AS clicks_delta,
            ROUND(AVG((delta->>'avgPosition')::numeric), 2) AS avg_position_delta
       FROM fix_impact
      WHERE site_id = $1 AND status = 'measured' AND delta IS NOT NULL
        AND delta->'overlap' IS NULL
      GROUP BY generator_id
      ORDER BY measured DESC`,
    [siteId]
  );
  return rows;
}
