import { query } from '../db.js';

// The day's staged batch, saved between passes and until the 16:00 delivery (migration 281). One row per client per batch branch.
// A staged file is whole file content: the later write to the same path replaces the earlier one, exactly as the in-memory batch did.

/** @returns {Promise<{files: {path:string, content:string}[], entries: string[]} | null>} */
export async function loadStaged(siteId, branchName) {
  const { rows } = await query(`SELECT files, entries FROM batch_staging WHERE site_id = $1 AND branch_name = $2`, [siteId, branchName]);
  if (!rows[0]) return null;
  return { files: Array.isArray(rows[0].files) ? rows[0].files : [], entries: Array.isArray(rows[0].entries) ? rows[0].entries : [] };
}

/** Saves the whole staged state for the branch (the caller holds the seeded files plus this pass's new ones). */
export async function saveStaged(siteId, branchName, { files, entries }) {
  await query(
    `INSERT INTO batch_staging (site_id, branch_name, files, entries) VALUES ($1, $2, $3::jsonb, $4::jsonb)
     ON CONFLICT (site_id, branch_name) DO UPDATE SET files = EXCLUDED.files, entries = EXCLUDED.entries, updated_at = now()`,
    [siteId, branchName, JSON.stringify(files), JSON.stringify(entries)],
  );
}

export async function clearStaged(siteId, branchName) {
  await query(`DELETE FROM batch_staging WHERE site_id = $1 AND branch_name = $2`, [siteId, branchName]);
}

/** Branch names that hold staged work for a client (any day: a delivery that was missed is made up on the next one). */
export async function listStagedBranches(siteId) {
  const { rows } = await query(`SELECT branch_name FROM batch_staging WHERE site_id = $1 ORDER BY created_at ASC`, [siteId]);
  return rows.map((r) => r.branch_name);
}
