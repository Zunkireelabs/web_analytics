import { query } from '../db.js';
import { recordIntegrationCheck } from './upsert.js';

// The daily pipeline's own outcome. One row PER SITE (site_id = the project) holds that project's outcome, so a later project succeeding can
// no longer erase an earlier one's failure (every project used to write the same global row, and the last one won). The global row
// (site_id null) is only the aggregate System Health and the Ops Center read: 'error' while ANY active project's own row is in error.
export async function recordPipelineOutcome(ok, err, siteId = null) {
  const detail = {
    ok, authStatus: null,
    errorMessage: ok ? null : (err?.message || String(err)),
    recoveryAction: ok ? null : 'Check server logs for the failing step (ingest, narrative, agents, or notifications) for this site, fix it, then re-run the daily job manually.',
  };
  if (siteId == null) { await recordIntegrationCheck('daily-pipeline', null, detail).catch(() => {}); return; }
  await recordIntegrationCheck('daily-pipeline', siteId, detail).catch(() => {});
  // Only active projects count: a removed project's last failure must not keep the aggregate red for ever.
  const { rows } = await query(
    `SELECT COUNT(*)::int AS failing
       FROM integration_health h JOIN sites s ON s.id = h.site_id
      WHERE h.integration_id = 'daily-pipeline' AND h.status = 'error' AND s.status IS DISTINCT FROM 'soft_deleted'`
  ).catch(() => ({ rows: [{ failing: 0 }] }));
  const failing = rows[0]?.failing || 0;
  await recordIntegrationCheck('daily-pipeline', null, {
    ok: failing === 0, authStatus: null,
    errorMessage: failing === 0 ? null : (ok ? `${failing} project(s) have a failing daily pipeline: see each project's own row.` : detail.errorMessage),
    recoveryAction: failing === 0 ? null : detail.recoveryAction,
  }).catch(() => {});
}
