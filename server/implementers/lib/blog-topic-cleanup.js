// Brings a topics-only site's blog back to the subjects its client asked for, in ONE pull request a person merges (never merged here):
//   1. REMOVE   every blog on the stage branch that is not around the client's subjects: its post, its head include, its cover image and its card on
//               the listing pages. A post that is live on the default branch is never removed here; it is listed in the PR for a person to decide.
//   2. COVER    every blog that stays and has no generated gradient cover gets one (the site's own cover style, lib/gradient-cover.js).
// The branch is cut FROM the stage branch, so the diff is exactly these edits and the stage-deletion refusal (github-ops.js findStageDeletions, which
// guards batches cut from the default branch) is not involved: that refusal exists for a different failure and stays as it is.
import { buildGradientCover } from '../../generators/lib/gradient-cover.js';

const pathOf = (f) => (typeof f === 'string' ? f : f?.path);
const textOf = (f) => (typeof f === 'string' ? f : f?.content) || '';
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pure. { slug } for every post directory under the blog dir (`<dir>/<slug>/index.njk`); the listing pages (`all`) are not posts. */
export function postSlugs(paths, dir = 'src/blog') {
  const d = String(dir).replace(/\/+$/, '');
  const re = new RegExp(`^${esc(d)}/([^/]+)/index\\.njk$`);
  return paths.map((p) => re.exec(p)?.[1]).filter((s) => s && s !== 'all');
}

/** Pure. The post's heading, used to judge which subject it is about. */
export function postTitle(raw) {
  const h1 = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(raw || '');
  if (h1) return h1[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
  const t = /"title":\s*"([^"]+)"/.exec(raw || '');
  return t ? t[1].replace(/\s*\|.*$/, '').trim() : null;
}

/** Pure. The image the post shows (its `blog-image` img src), or null. */
export function postImageSrc(raw) {
  const m = /<img[^>]*class="blog-image"[^>]*src="([^"]+)"/i.exec(raw || '') || /<img[^>]*src="([^"]+)"[^>]*class="blog-image"/i.exec(raw || '');
  return m ? m[1] : null;
}

/** Pure. The listing page without the removed post's card (one card per line). Unchanged text when it has none. */
export function stripCardLines(text, slug) {
  const card = new RegExp(`href="(?:\\.\\./|/blog/)${esc(slug)}/?"`);
  const lines = String(text).split('\n');
  const kept = lines.filter((l) => !(card.test(l) && l.includes('blog-card')));
  return kept.length === lines.length ? text : kept.join('\n');
}

/** Pure. Posts that stay and still link to a post being removed: a person fixes these before merging (they would 404). */
export function inboundLinks(removedSlug, keptPosts) {
  const link = new RegExp(`(?:href|src)="[^"]*/${esc(removedSlug)}/?"`);
  return keptPosts.filter((p) => link.test(p.raw)).map((p) => p.slug);
}

/** Pure. Swaps the file name of an image path and keeps the folder prefix the page already uses (`../../images/blog/x.jpg` -> `../../images/blog/<slug>.svg`). */
export const withCoverName = (src, slug) => src.replace(/[^/]+$/, `${slug}.svg`);

/**
 * Pure. What the PR changes. `posts` = [{ slug, raw, onDefaultBranch, around }] (around: true/false from the judge, null = unknown = left alone).
 * `listings` = { path: text } for the card pages. `exists(path)` tells which of a post's own files are really there.
 */
export function planCleanup({ site, dir = 'src/blog', posts, listings, exists = () => true }) {
  const files = []; const report = { removed: [], protectedLive: [], covered: [], linkedFromKept: [] };
  const nextListings = { ...listings };
  const keptPosts = posts.filter((p) => p.around !== false || p.onDefaultBranch);
  for (const p of posts) {
    if (p.around !== false) continue;
    if (p.onDefaultBranch) { report.protectedLive.push(p.slug); continue; }
    const img = postImageSrc(p.raw);
    const own = [
      `${dir}/${p.slug}/index.njk`,
      `src/_includes/heads/blog-${p.slug}-index.njk`,
      ...(img && img.replace(/^.*\//, '').replace(/\.[^.]+$/, '') === p.slug ? [`src/assets/images/blog/${img.replace(/^.*\//, '')}`] : []), // only an image named for this post: a shared one (b1.jpg) stays
    ];
    for (const path of own) if (exists(path)) files.push({ path, delete: true });
    for (const lp of Object.keys(nextListings)) nextListings[lp] = stripCardLines(nextListings[lp], p.slug);
    const links = inboundLinks(p.slug, keptPosts);
    if (links.length) report.linkedFromKept.push({ slug: p.slug, from: links });
    report.removed.push(p.slug);
  }
  const removedSet = new Set(report.removed);
  for (const p of keptPosts) {
    if (removedSet.has(p.slug)) continue;
    // A post that is live on the default branch is the client's own, hand-made post: neither removed nor given a new cover here (owner, 2026-12-01: leave the 3 older MOBILISE
    // posts and their photos alone). Only stage-only posts get the gradient.
    if (p.onDefaultBranch) continue;
    const src = postImageSrc(p.raw);
    if (!src || /\.svg$/i.test(src)) continue; // already a generated cover (or no image slot to fill)
    const cover = buildGradientCover(site, { slug: p.slug });
    if (!cover) continue;
    const newSrc = withCoverName(src, p.slug);
    files.push({ path: `${dir}/${p.slug}/index.njk`, content: p.raw.split(src).join(newSrc) });
    files.push({ path: cover.file.path, content: cover.file.content });
    for (const lp of Object.keys(nextListings)) {
      // the listing card for this post points at the old image: swap that one image, on that post's own card line only
      const card = new RegExp(`href="(?:\\.\\./|/blog/)${esc(p.slug)}/?"`);
      nextListings[lp] = nextListings[lp].split('\n').map((l) => (card.test(l) && l.includes('blog-card') ? l.split(src.replace(/^.*\/images\//, 'images/')).join(newSrc.replace(/^.*\/images\//, 'images/')) : l)).join('\n');
    }
    report.covered.push(p.slug);
  }
  for (const lp of Object.keys(nextListings)) if (nextListings[lp] !== listings[lp]) files.push({ path: lp, content: nextListings[lp] });
  // one entry per path; a later edit of the same file wins (a post edited for its cover is never also a deletion)
  const byPath = new Map(); for (const f of files) byPath.set(f.path, f);
  return { files: [...byPath.values()], report };
}

export function prBody(report, base) {
  const list = (a) => (a.length ? a.map((s) => `- ${s}`).join('\n') : '- none');
  return `Brings the blog back to the subjects this client asked for in its documents. Cut from \`${base}\`; review and merge into \`${base}\`.\n\n`
    + `**Removed (not around the client's subjects): ${report.removed.length}**\n${list(report.removed)}\n\n`
    + `**Left alone because they are live on the default branch (a person decides): ${report.protectedLive.length}**\n${list(report.protectedLive)}\n\n`
    + `**Gradient cover added to: ${report.covered.length}**\n${list(report.covered)}\n\n`
    + (report.linkedFromKept.length ? `**Fix before merging: kept posts that link to a removed post**\n${report.linkedFromKept.map((l) => `- ${l.slug} <- ${l.from.join(', ')}`).join('\n')}\n\n` : '')
    + 'Nothing here is merged by the system.';
}

/**
 * The orchestrator: reads the stage branch, judges each post, and opens the PR. Returns { opened, reason?, prUrl?, report? }. Never merges.
 * `deps` lets tests replace every outside call.
 */
export async function openTopicCleanupPr(site, { subjects, judge, deps = {}, now = new Date() }) {
  const gh = deps.github || await import('../../github/client.js');
  const base = gh.prTargetBranchName(site);
  const main = gh.defaultBranchName(site);
  if (!base || base === main) return { opened: false, reason: 'no-stage-branch' };
  const target = site?.url_file_map?.newContentTargets?.['blog-outline'] || {};
  const dir = String(target.dir || 'src/blog');
  const branch = `action-center/topic-cleanup-${now.toISOString().slice(0, 10)}`;
  if ((await gh.listOpenPullRequestsForBranch(site, branch)).length) return { opened: false, reason: 'pr-already-open' };

  const read = async (p, ref) => { const f = await gh.getFileContent(site, p, ref); return textOf(f); };
  const stagePaths = (await gh.getRepoTree(site, base)).files.map(pathOf);
  const mainSlugs = new Set(postSlugs((await gh.getRepoTree(site, main)).files.map(pathOf), dir));
  const slugs = postSlugs(stagePaths, dir);
  const posts = [];
  for (const slug of slugs) posts.push({ slug, raw: await read(`${dir}/${slug}/index.njk`, base), onDefaultBranch: mainSlugs.has(slug) });
  const titles = posts.map((p) => postTitle(p.raw));
  const verdicts = await judge(subjects, titles.filter(Boolean));
  if (!verdicts) return { opened: false, reason: 'judge-unavailable' }; // never remove anything on a failed judge
  posts.forEach((p, i) => { p.around = titles[i] && verdicts.has(titles[i]) ? verdicts.get(titles[i]) : null; });

  const listings = {};
  for (const lp of [`${dir}/all/index.njk`, `${dir}/index.njk`]) if (stagePaths.includes(lp)) listings[lp] = await read(lp, base);
  const { files, report } = planCleanup({ site, dir, posts, listings, exists: (p) => stagePaths.includes(p) });
  if (!files.length) return { opened: false, reason: 'nothing-to-change', report };

  await gh.createBranch(site, branch, await gh.getBranchSha(site, base));
  await gh.commitFilesAtomic(site, branch, files, `Blog topics: remove ${report.removed.length} off-topic post(s), add gradient cover to ${report.covered.length}`);
  const pr = await gh.openPullRequest(site, { branch, base, title: `Blog topics: remove ${report.removed.length} off-topic post(s), gradient cover on the rest`, body: prBody(report, base) });
  return { opened: true, prUrl: pr.url, prNumber: pr.number, report };
}
