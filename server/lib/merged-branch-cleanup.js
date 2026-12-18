// Deletes the `action-center/*` branches whose pull request is already merged into the site's main branch.
// Safe by construction: only that prefix, only when the branch tip is still the exact commit the PR merged
// (no later commits), so nothing unmerged is ever lost. Scheduled every 10 days from cron.js.
import { getBranchSha, deleteBranch, listMergedPullRequestsForBase, defaultBranchName } from '../github/client.js';

const PREFIX = 'action-center/';
// Our six client sites only (Zunkiree web, Chayce, Admizz, SuperRank web, Zennly, MOBILISE). Northline (8873) is not ours.
const SITE_IDS = [1, 8862, 8864, 8871, 8872, 8874];

export async function cleanMergedBranchesForSite(site, deps = {}) {
  const { getSha = getBranchSha, del = deleteBranch, listMerged = listMergedPullRequestsForBase } = deps;
  const merged = await listMerged(site, defaultBranchName(site), { pages: 3 });
  let deleted = 0;
  for (const pr of merged) {
    if (!pr.headRef?.startsWith(PREFIX)) continue;
    let tip;
    try { tip = await getSha(site, pr.headRef); } catch { continue; } // branch already gone
    if (tip !== pr.headSha) continue; // has commits the PR never merged: leave it
    await del(site, pr.headRef);
    deleted += 1;
  }
  return deleted;
}

export async function runMergedBranchCleanupForAllSites(deps = {}) {
  const query = deps.query || (await import('../db.js')).query;
  const { rows } = await query(`SELECT * FROM sites WHERE id = ANY($1::int[]) AND repo_owner IS NOT NULL AND status = 'active' ORDER BY id`, [SITE_IDS]);
  const totals = { sites: rows.length, deleted: 0, failed: 0 };
  for (const site of rows) {
    try { totals.deleted += await cleanMergedBranchesForSite(site, deps); } catch (err) {
      totals.failed += 1; console.error(`[branch-cleanup] site ${site.id}: ${err.message}`);
    }
  }
  return totals;
}
