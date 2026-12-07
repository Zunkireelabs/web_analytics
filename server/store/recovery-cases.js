// PER-ISSUE RECOVERY HISTORY (migration 284, recovery_cases). Every time the worker tries to repair what blocked or failed an item, the attempt is a case: the original failure, the root cause,
// the investigation, the repair and the files it touched, how it was validated, how often the item was retried, and how it ended or what a person must do. Logs alone lose this on restart.
// Never throws into the caller: a history write failing must not be why a repair (or a fix) stopped.
import { query as defaultQuery } from '../db.js';

const MAX_TEXT = 1000;
const clip = (s) => (s == null ? null : String(s).slice(0, MAX_TEXT));
const step = (kind, detail, ok = null) => JSON.stringify([{ at: new Date().toISOString(), step: kind, detail: clip(detail), ok }]);

/** Opens the case for this issue, or returns the one already open (a repeat failure joins it). */
export async function openCase(siteId, { kind, recommendationId = null, generatorId = null, page = null, originalFailure }, { queryFn = defaultQuery } = {}) {
  try {
    const { rows } = await queryFn(
      `INSERT INTO recovery_cases (site_id, kind, recommendation_id, generator_id, page, original_failure)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (site_id, kind, COALESCE(recommendation_id, 0), COALESCE(generator_id, ''), COALESCE(page, '')) WHERE closed_at IS NULL
       DO UPDATE SET updated_at = now() RETURNING id`,
      [siteId, kind, recommendationId, generatorId, page, clip(originalFailure) || 'unknown']);
    return rows[0]?.id ?? null;
  } catch (err) { console.error(`[recovery-cases] could not open a case for site ${siteId}: ${err.message}`); return null; }
}

/** Appends one step and updates whichever summary fields the step carries. */
export async function recordStep(caseId, kind, detail, { ok = null, rootCause, affectedFiles, validation, retried = false, status, requiredIntervention } = {}, { queryFn = defaultQuery } = {}) {
  if (!caseId) return;
  try {
    await queryFn(
      `UPDATE recovery_cases SET steps = steps || $2::jsonb, updated_at = now(),
         root_cause = COALESCE($3, root_cause),
         affected_files = (SELECT COALESCE(array_agg(DISTINCT f), '{}') FROM unnest(affected_files || COALESCE($4::text[], '{}')) f),
         validation = COALESCE($5::jsonb, validation),
         retries = retries + $6,
         status = COALESCE($7, status),
         required_intervention = COALESCE($8, required_intervention)
       WHERE id = $1 AND closed_at IS NULL`,
      [caseId, step(kind, detail, ok), clip(rootCause), affectedFiles?.length ? affectedFiles : null, validation ? JSON.stringify(validation) : null, retried ? 1 : 0, status || null, clip(requiredIntervention)]);
  } catch (err) { console.error(`[recovery-cases] could not record a step on case ${caseId}: ${err.message}`); }
}

/** Closes the case with its final outcome. A case that needs a person says exactly what the person must do. */
export async function closeCase(caseId, { status, finalOutcome, requiredIntervention = null }, { queryFn = defaultQuery } = {}) {
  if (!caseId) return;
  if (!['resolved', 'needs-intervention', 'abandoned'].includes(status)) throw new Error(`closeCase: bad status ${status}`);
  if (status === 'needs-intervention' && !requiredIntervention) throw new Error('closeCase: needs-intervention requires the exact intervention');
  try {
    await queryFn(`UPDATE recovery_cases SET status = $2, final_outcome = $3, required_intervention = $4, closed_at = now(), updated_at = now() WHERE id = $1 AND closed_at IS NULL`,
      [caseId, status, clip(finalOutcome), clip(requiredIntervention)]);
  } catch (err) { console.error(`[recovery-cases] could not close case ${caseId}: ${err.message}`); }
}

export async function listCases(siteId, { limit = 50, onlyOpen = false } = {}, { queryFn = defaultQuery } = {}) {
  const { rows } = await queryFn(`SELECT * FROM recovery_cases WHERE site_id = $1 ${onlyOpen ? 'AND closed_at IS NULL' : ''} ORDER BY updated_at DESC LIMIT $2`, [siteId, limit]);
  return rows;
}

/**
 * The original item was retried after its repair: this is that retry's result. Success closes every open case on the item as resolved; a failure is a recorded step and the case stays
 * open (flagged as needing a person once the retries reach `maxRetries`, with the exact reason).
 */
export async function settleCasesForRecommendation(siteId, recommendationId, { ok, detail }, { queryFn = defaultQuery, maxRetries = 3 } = {}) {
  try {
    const { rows } = await queryFn(`SELECT id, retries FROM recovery_cases WHERE site_id = $1 AND recommendation_id = $2 AND closed_at IS NULL`, [siteId, recommendationId]);
    for (const c of rows) {
      await recordStep(c.id, 'retry', detail, { ok, retried: true, status: ok ? 'retried' : undefined,
        requiredIntervention: !ok && c.retries + 1 >= maxRetries ? `The item failed ${c.retries + 1} times after its repair. Last error: ${String(detail).slice(0, 300)}. A person must look at the item.` : undefined,
        ...(!ok && c.retries + 1 >= maxRetries ? { status: 'needs-intervention' } : {}) }, { queryFn });
      if (ok) await closeCase(c.id, { status: 'resolved', finalOutcome: `Original fix shipped after the repair (${String(detail).slice(0, 200)})` }, { queryFn });
    }
    return rows.length;
  } catch (err) { console.error(`[recovery-cases] could not settle cases for recommendation ${recommendationId}: ${err.message}`); return 0; }
}
