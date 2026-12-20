// Two expand/refresh drafts for the SAME page, built from different bases while an earlier batch PR is still open, both write the one EXPANDEDCONTENT block.
// Merged together they leave two STARTs and one END and a broken page (Chayce downsizing page, 2026-12-14). So a body-block draft waits while another open PR
// into the same base already changes its page file, and is retried after that PR merges.

const BODY_BLOCK_ACTIONS = new Set(['expand-content', 'refresh-content']);

// Pure: which of `paths` another open PR already changes. openPrs = [{ number, headRef, files: [path] }].
export function collidingOpenPrs(paths, openPrs, ownBranch = null) {
  const mine = new Set(paths);
  const out = [];
  for (const pr of openPrs) {
    if (pr.headRef && pr.headRef === ownBranch) continue;
    const hit = (pr.files || []).filter((p) => mine.has(p));
    if (hit.length) out.push({ number: pr.number, headRef: pr.headRef, paths: hit });
  }
  return out;
}

export async function validateNoOpenPrCollision(site, draft, files, { base, ownBranch = null, listOpen = null, listFiles = null } = {}) {
  if (!BODY_BLOCK_ACTIONS.has(draft?.action_type) || !files?.length) return { ok: true };
  let openPrs;
  try {
    // Lazy: this gate must not cost the push its other gates if the GitHub client cannot load.
    const client = listOpen && listFiles ? null : await import('../../github/client.js');
    listOpen = listOpen || client.listOpenPullRequestsForBase;
    listFiles = listFiles || client.listPullRequestFiles;
    const prs = await listOpen(site, base);
    openPrs = await Promise.all(prs.filter((pr) => pr.headRef !== ownBranch).map(async (pr) => ({ ...pr, files: (await listFiles(site, pr.number)).map((f) => f.path) })));
  } catch (err) {
    // shortcut: GitHub unreadable -> do not stall every draft; the apply-time marker guard still refuses a file that is already broken.
    console.warn(`[open-pr-collision-gate] could not list open PRs for site ${site?.id}: ${err.message}`);
    return { ok: true };
  }
  const hits = collidingOpenPrs(files.map((f) => f.path), openPrs, ownBranch);
  if (!hits.length) return { ok: true };
  const list = hits.map((h) => `#${h.number} (${h.paths.join(', ')})`).join('; ');
  return { ok: false, reason: 'file-in-open-pr', retryable: true, error: `Nothing was written. Another open pull request already changes this page: ${list}. Writing a second expanded block now would collide with it when both merge; this draft is retried once that PR is merged.` };
}
