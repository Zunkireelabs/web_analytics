// Some refusals are about the client's FILES, not about what was written: one template renders many pages, or the headline and the search title
// are one field. No rewrite clears those, so the worker edits the files. It opens a pull request and never merges it: a person reviews the change.
import * as github from '../../github/client.js';
import { operatorDetail } from '../../lib/errors.js';

const REPAIRABLE = /shared template|title is also the visible headline/i;

const SYSTEM = 'You are a careful web developer. A tool could not safely change one page of this website, for the reason given. Edit the site\'s files so that '
  + 'page can be changed on its own: for a shared template, let this page supply its own title, description, intro and links with the current text as the default; '
  + 'for one field used as both headline and search title, add an optional seoTitle that falls back to title, make the layout print `seoTitle or title` in <title>, and give this page a seoTitle equal to its current title. Every page must look and read exactly as before. '
  + 'No new styling, no new dependencies, no text changes. Respond with ONLY JSON: {"summary": "...", "edits": [{"path": "...", "find": "...", "replace": "..."}]}. '
  + 'Each find must be copied exactly from the file and occur once. If it cannot be done safely from these files, return {"edits": []}.';

/** Pure. The changed files, or null if any edit is not exact: a path that was not shown, or text that is not there exactly once. */
export function applyEdits(files, edits) {
  if (!Array.isArray(edits) || !edits.length) return null;
  const next = new Map(files.map((f) => [f.path, f.content]));
  for (const e of edits) {
    const text = next.get(e?.path);
    if (text === undefined || typeof e.find !== 'string' || !e.find || typeof e.replace !== 'string' || text.split(e.find).length !== 2) return null;
    next.set(e.path, text.replace(e.find, () => e.replace));
  }
  return files.filter((f) => next.get(f.path) !== f.content).map((f) => ({ path: f.path, content: next.get(f.path) }));
}

const tried = new Set(); // one attempt per item per day: a file the worker cannot fix is not asked about again every pass

/** One repair per project per run, the first blocked item that has none yet. Never throws. Returns the opened pull request's URL, or null. */
export async function repairSiteFiles(site, rows, { resolveFile, llm, gh = github, log = console.log }) {
  for (const rec of rows.filter((r) => REPAIRABLE.test(r.blocked_reason || ''))) {
    const key = `${site.id}:${rec.id}:${new Date().toISOString().slice(0, 10)}`;
    if (tried.has(key)) continue;
    tried.add(key);
    try {
      const branch = `fix/SRANK-49-site-repair-${rec.id}`;
      if ((await gh.listOpenPullRequestsForBranch(site, branch)).length || await gh.findMergedPullRequestForHead(site, branch)) continue;
      const base = gh.prTargetBranchName(site);
      const path = resolveFile(site, rec.page);
      const file = path && await gh.getFileContent(site, path, base);
      if (!file?.content) continue;
      const files = [{ path, content: file.content }];
      const layout = /^layout:\s*["']?([\w./-]+)/m.exec(file.content)?.[1];
      if (layout) {
        const dir = path.startsWith('src/') ? 'src/_includes' : '_includes';
        const found = await gh.getFileContent(site, `${dir}/${layout}`, base).catch(() => null);
        if (found?.content) files.push({ path: `${dir}/${layout}`, content: found.content });
      }
      const answer = await llm(SYSTEM, `Page: ${rec.page}\nWhy it could not be changed: ${rec.blocked_reason}\n\n${files.map((f) => `=== ${f.path} ===\n${f.content}`).join('\n\n')}`);
      const changed = applyEdits(files, answer?.edits);
      if (!changed?.length) { log(`[site-repair] site ${site.id}: rec ${rec.id} — the worker could not do this safely from ${files.map((f) => f.path).join(', ')}`); continue; }
      await gh.createBranch(site, branch, await gh.getBranchSha(site, base));
      await gh.commitFilesAtomic(site, branch, changed, 'SRANK-49: let this page be changed on its own');
      const pr = await gh.openPullRequest(site, {
        branch, base, title: 'SRANK-49: let a page be changed on its own',
        body: `Written by the SuperRank worker. Please review before merging.\n\n- Page: ${rec.page}\n- Why: ${rec.blocked_reason}\n- Change: ${String(answer.summary || '').slice(0, 800)}\n\nPages should look exactly as before.`,
      });
      return pr.url;
    } catch (err) {
      log(`[site-repair] site ${site.id}: rec ${rec.id}: ${operatorDetail(err)}`);
    }
  }
  return null;
}
