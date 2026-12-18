// Applies server/config/client-roster.json to the sites it lists, through the audited url_file_map path. DRY RUN unless --apply.
//   node server/scripts/apply-client-roster.js                 show what would change, per client
//   node server/scripts/apply-client-roster.js --only 8862     one client
//   node server/scripts/apply-client-roster.js --apply         write (a write to shared data: needs the owner's OK; DATABASE_URL decides which database)
import { loadRoster, rosterProblems, planClient } from '../lib/client-roster.js';

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const only = args.includes('--only') ? Number(args[args.indexOf('--only') + 1]) : null;

const roster = loadRoster();
const problems = rosterProblems(roster);
if (problems.length) { console.error(`Roster is invalid:\n- ${problems.join('\n- ')}`); process.exit(1); }

const { pool, writeUrlFileMapAudited } = await import('../db.js');
let failed = 0;
try {
  for (const entry of roster.clients.filter((c) => !only || c.siteId === only)) {
    const row = (await pool.query('SELECT name, url_file_map FROM sites WHERE id = $1', [entry.siteId])).rows[0];
    if (!row) { console.log(`site ${entry.siteId} (${entry.name}): not in this database, skipped`); continue; }
    const plan = planClient(entry, row.url_file_map);
    const note = plan.conflicts.length ? `  CONFLICT, left as is: ${plan.conflicts.join('; ')}` : '';
    if (!plan.changes.length) { console.log(`site ${entry.siteId} (${entry.name}): no change${note}`); continue; }
    console.log(`site ${entry.siteId} (${entry.name}): ${apply ? 'writing' : 'would change'} ${plan.changes.join(', ')}${note}`);
    if (!apply) continue;
    try {
      // Re-plan against the row as locked, so nothing written since the read above is lost.
      await writeUrlFileMapAudited(entry.siteId, (cur) => planClient(entry, cur).next, { actor: 'apply-client-roster', reason: `roster: ${plan.changes.join(', ')}` });
    } catch (e) { failed++; console.error(`site ${entry.siteId}: ${e.message}`); }
  }
} finally { await pool.end(); }
if (!apply) console.log('\nDry run: nothing was written. Add --apply to write.');
process.exit(failed ? 1 : 0);
