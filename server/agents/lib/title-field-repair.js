// A title fix once wrote into `title:` (the visible headline) on posts whose <title> comes from `seoTitle:`. The writer is fixed
// (markdown-native.js planMarkdownTitleField); this repairs what it had already written. The old headline comes from the fix's own PR diff.
// The worker opens a PR and never merges it. Running it again does nothing: the PR already exists, or the file no longer matches.
import * as github from '../../github/client.js';

const lineRe = (key) => new RegExp(`^${key}:[ \\t]*"((?:[^"\\\\\\n]|\\\\.)*)"[^\\n]*$`, 'm');
const read = (text, key) => { const m = lineRe(key).exec(text); return m ? JSON.parse(`"${m[1]}"`) : null; };
const front = (content) => /^---\r?\n[\s\S]*?\r?\n---/.exec(content || '')?.[0] || '';

/** Pure. The headline a PR's diff replaced with `wanted`, or null. */
export function replacedHeadline(patch, wanted) {
  const side = (sign) => String(patch || '').split('\n').filter((l) => l.startsWith(`${sign}title:`)).map((l) => read(l.slice(1), 'title'));
  return side('+').includes(wanted) ? side('-').find((t) => t && t !== wanted) ?? null : null;
}

/** Pure. { content } with the headline back and `wanted` in seoTitle; { done: true } if already so; null if this is not that damage. */
export function planRestore(content, { wanted, headline }) {
  const fm = front(content);
  if (read(fm, 'seoTitle') === wanted && read(fm, 'title') !== wanted) return { done: true };
  if (!headline || read(fm, 'title') !== wanted || read(fm, 'seoTitle') === null) return null;
  const next = fm
    .replace(lineRe('title'), () => `title: ${JSON.stringify(headline)}`)
    .replace(lineRe('seoTitle'), () => `seoTitle: ${JSON.stringify(wanted)} # SEOAI:TITLE`);
  return { content: content.replace(fm, () => next) };
}

export async function repairOverwrittenHeadlines({ db, getSite, gh = github }) {
  const { rows } = await db.query(
    `SELECT v.id, v.site_id, d.id AS draft_id, d.pr_url, v.expected->>'title' AS wanted
       FROM fix_verifications v JOIN drafts d ON d.id = v.draft_id
      WHERE v.outcome = 'still-present' AND v.method = $1 AND v.generator_id = 'meta-title' AND d.status = 'implemented'`,
    ['meta-tags'],
  );
  const opened = [];
  for (const r of rows) {
    try {
      const prNumber = Number(/\/pull\/(\d+)/.exec(r.pr_url || '')?.[1]);
      if (!prNumber || !r.wanted) continue;
      const site = await getSite(r.site_id);
      const base = gh.prTargetBranchName(site);
      for (const f of await gh.listPullRequestFiles(site, prNumber)) {
        const headline = replacedHeadline(f.patch, r.wanted);
        if (!headline) continue;
        const file = await gh.getFileContent(site, f.path, base);
        const plan = planRestore(file?.content, { wanted: r.wanted, headline });
        if (plan?.done) {
          await db.query(`UPDATE fix_verifications SET outcome = 'pending', verify_after = now() WHERE id = $1`, [r.id]);
        } else if (plan) {
          const branch = `fix/superrank-title-${r.draft_id}`;
          if ((await gh.listOpenPullRequestsForBranch(site, branch)).length || await gh.findMergedPullRequestForHead(site, branch)) break;
          await gh.createBranch(site, branch, await gh.getBranchSha(site, base));
          await gh.commitFilesAtomic(site, branch, [{ path: f.path, content: plan.content }], 'SuperRank: restore the headline a title fix overwrote');
          const pr = await gh.openPullRequest(site, {
            branch, base, title: 'SuperRank: restore a headline a title fix overwrote',
            body: `An earlier title fix replaced the visible headline.\n\n- Headline back to: ${headline}\n- Search title (seoTitle): ${r.wanted}`,
          });
          opened.push(pr.url);
        }
        break;
      }
    } catch (err) {
      console.error(`[title-repair] verification ${r.id}: ${err.message}`);
    }
  }
  return opened;
}
