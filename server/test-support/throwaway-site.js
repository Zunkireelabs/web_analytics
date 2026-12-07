// Fixture sites for real-database tests that survive an interrupted run. A killed run leaves its site row behind; the next run's insert then fails on the
// unique (gsc_property, ga4_property_id) key, `site` stays undefined, and `after()` crashes on `site.id` - so one kill poisoned every later run.
// create purges any leftover with the same property first; drop never throws when setup failed. Only `*.example` properties may be purged, so a real site can never match.
const NO_ACTION_TABLES = ['drafts', 'llm_usage', 'llm_usage_limits', 'recommendations', 'execution_jobs', 'layout_suggestions', 'ai_compare_cache'];

async function purge(query, id) {
  for (const t of NO_ACTION_TABLES) await query(`DELETE FROM ${t} WHERE site_id = $1`, [id]).catch(() => {}); // a table a given database lacks is not an error here
  await query('DELETE FROM sites WHERE id = $1', [id]);
}

/** Inserts the site described by `cols` (must include a `.example` gsc_property) after removing a leftover one from a killed run. Returns the new row. */
export async function createThrowawaySite(query, cols) {
  if (!/\.example$/.test(cols?.gsc_property || '')) throw new Error('a throwaway site needs a gsc_property ending in .example');
  const { rows: stale } = await query('SELECT id FROM sites WHERE gsc_property = $1', [cols.gsc_property]);
  for (const s of stale) await purge(query, s.id);
  const keys = Object.keys(cols);
  const { rows } = await query(`INSERT INTO sites (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`, keys.map((k) => cols[k]));
  return rows[0];
}

/** Removes the site and everything that blocks its deletion. Safe to call when `site` was never created. */
export async function dropThrowawaySite(query, site) { if (site?.id) await purge(query, site.id); }
