import { query } from '../db.js';

// Per (project, source, date) outcome of the ingest (migration 286). Best-effort: until the migration is applied the table does not exist,
// and that must never fail an ingest, so a missing table is reported once and skipped.
let warned = false;
export async function recordIngestRun(siteId, { source, date, status, rowCount = null, rowLimit = null, error = null }) {
  try {
    await query(
      `INSERT INTO ingest_source_runs (site_id, source, date, status, row_count, row_limit, error, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, now())
       ON CONFLICT (site_id, source, date) DO UPDATE SET
         status = EXCLUDED.status, row_count = EXCLUDED.row_count, row_limit = EXCLUDED.row_limit,
         error = EXCLUDED.error, updated_at = now()`,
      [siteId, source, date, status, rowCount, rowLimit, error ? String(error).slice(0, 500) : null]
    );
  } catch (err) {
    if (err?.code === '42P01') { if (!warned) { warned = true; console.warn('[ingest] ingest_source_runs does not exist yet (migration 286) — per-day outcomes are not recorded.'); } return; }
    throw err;
  }
}

// Newest day each source has stored for a project, and how many days of the expected window have no row at all. The window ends at the
// source's own lag (Search Console publishes about 3 days late; GA4 is near-live), so the lag itself is never counted as a gap. Reads the
// data tables, not ingest_source_runs, so it works before the migration and cannot disagree with what the dashboards show.
export const SOURCE_LAG_DAYS = { gsc: 3, ga4: 0 };
export async function sourceFreshness(siteId, { windowDays = 14, lag = SOURCE_LAG_DAYS } = {}) {
  const out = {};
  for (const [source, table] of [['gsc', 'gsc_daily'], ['ga4', 'ga4_daily']]) {
    const { rows } = await query(
      `WITH want AS (SELECT d::date AS date FROM generate_series(CURRENT_DATE - $2::int - $3::int + 1, CURRENT_DATE - $3::int, interval '1 day') d)
       SELECT (SELECT MAX(date)::text FROM ${table} WHERE site_id = $1) AS newest,
              (SELECT COUNT(*)::int FROM want w WHERE NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.site_id = $1 AND t.date = w.date)) AS gap_days`,
      [siteId, windowDays, lag[source]]
    );
    out[source] = { newest: rows[0]?.newest || null, gapDays: rows[0]?.gap_days ?? 0 };
  }
  return out;
}

// What the project health card adds to the GSC "as of" date: GA4's newest day and how many expected days are missing. A failed lookup is
// reported as an error flag (shown as "could not check"), never as zero gaps.
export async function healthExtras(siteId) {
  try {
    const f = await sourceFreshness(siteId);
    return { ga4AsOf: f.ga4.newest, gapDays: Math.max(f.gsc.gapDays, f.ga4.gapDays), error: false };
  } catch (err) {
    console.warn(`[freshness] site ${siteId}: could not read source freshness: ${err.message}`);
    return { ga4AsOf: undefined, gapDays: 0, error: true };
  }
}
