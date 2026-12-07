// WORKER-ASSISTED FILE MAPPING. The last evidence tier of discover-file-mapping.js's autoHealFileMapping: when sibling-pattern, filename, directory-index, permalink front
// matter and code search all fail to find the one file a page lives in, the Claude worker reads the repository's candidate files and the live page and names the file.
//
// It is a SUGGESTION, never a trusted answer. A file is only returned when ALL of these hold, and the caller still runs sharedTargetVeto on it afterwards:
//   1. the worker chose a file that was in the shortlist we gave it (it cannot invent a path),
//   2. the file really exists on the base branch (we read it),
//   3. the file's own text carries the live page's identity: its front-matter permalink is this page's path, or it contains the page's <h1> (all of it, or
//      at least 70% of its words when it has three or more).
// Anything less is 'ambiguous' and nothing is written. So a wrong guess cannot become a mapping; the worst case is the page stays blocked with the reason.
import * as cheerio from 'cheerio';
import { callLLMForJson } from '../../llm.js';
import { operatorDetail } from '../../lib/errors.js';

export const WORKER_RESOLVER_GENERATOR_ID = 'file-mapping-resolver';
const TEMPLATE_EXT = /\.(njk|html|liquid|hbs|ejs|md|mdx|jsx|tsx|astro|vue)$/i;
// Shared by many pages by definition: never a page's own file.
const SHARED_DIRS = /(^|\/)(node_modules|dist|build|\.git|\.next|_includes|_layouts|layouts|components|partials|snippets|_site|public)\//i;
const MAX_SHORTLIST = 12;
const MAX_READ = 6;
const HEAD_CHARS = 1800;

// A bound on model calls: an unmapped site can have hundreds of pages, and each worker lookup is a request the laptop must answer. Per site, per hour.
const WINDOW_MS = 3_600_000;
const usage = new Map();
export const resolveBudgetPerHour = (env = process.env) => Math.max(0, Number(env.WORKER_FILE_RESOLVE_PER_HOUR) || 25);
export function takeResolveSlot(siteId, now = Date.now(), env = process.env) {
  const u = usage.get(siteId);
  if (!u || now - u.start >= WINDOW_MS) { usage.set(siteId, { start: now, n: 1 }); return resolveBudgetPerHour(env) > 0; }
  if (u.n >= resolveBudgetPerHour(env)) return false;
  u.n += 1;
  return true;
}
export const resetResolveBudgetForTests = () => usage.clear();

const pathOf = (pageUrl) => {
  try { return new URL(pageUrl).pathname.replace(/\/+$/, '') || '/'; } catch { return String(pageUrl || '').replace(/\/+$/, '') || '/'; }
};
const tokens = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1);
const textOf = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

/** Template-like files that could be ONE page's own file, best path match first. Pure. */
export function shortlistFiles(pageUrl, files, { limit = MAX_SHORTLIST } = {}) {
  const want = tokens(pathOf(pageUrl));
  if (!want.length) return [];
  const scored = [];
  for (const f of files || []) {
    const path = typeof f === 'string' ? f : f?.path;
    if (!path || !TEMPLATE_EXT.test(path) || SHARED_DIRS.test(path)) continue;
    const have = new Set(tokens(path.replace(TEMPLATE_EXT, '')));
    const hits = want.filter((t) => have.has(t)).length;
    if (hits > 0) scored.push({ path, hits, len: path.length });
  }
  return scored.sort((a, b) => b.hits - a.hits || a.len - b.len).slice(0, limit).map((s) => s.path);
}

/**
 * Pure. Does this candidate live where the site's OTHER mapped pages live? A file can carry a page's heading without being its source (on a real private repo, static product pages in
 * src/product-pages/ repeated headings of pages whose source is in src/pages/). Two ways to follow the convention, either is enough:
 *   shape: with the page's own path words replaced by *, the candidate has the same shape as another mapped page's file (src/careers/index.njk and src/terms/index.njk are both src/*\/index.njk)
 *   root:  the candidate's first two path segments are a root that at least a third of the other mapped files sit under (src/pages)
 * With fewer than three other mapped files there is no convention to judge by and the answer is true (the other checks still apply).
 */
export function followsMappingConvention(candidate, site, { excludeFile = null, pagePath = null } = {}) {
  const entries = Object.entries(site?.url_file_map?.pages || {}).filter(([, v]) => typeof v?.file === 'string' && v.file !== excludeFile);
  if (entries.length < 3) return true;
  const root = (f) => f.split('/').slice(0, 2).join('/');
  const shape = (file, path) => {
    const words = new Set(String(path || '').split('/').filter(Boolean).map((w) => w.toLowerCase()));
    return file.split('/').map((seg, i, all) => (i === all.length - 1 ? seg.replace(/\.[^.]+$/, (e) => `\u0000${e}`).split('\u0000') : [seg])).flat().map((seg) => (words.has(seg.toLowerCase()) ? '*' : seg)).join('/');
  };
  const rootCount = entries.filter(([, v]) => root(v.file) === root(candidate)).length;
  if (rootCount >= entries.length / 3) return true;
  const want = shape(candidate, pagePath);
  return want.includes('*') && entries.some(([k, v]) => shape(v.file, k) === want);
}

/** The live page's identity: its <title> and first <h1>. Pure. */
export function pageFingerprint(html) {
  try {
    const $ = cheerio.load(String(html || ''));
    return { title: $('title').first().text().replace(/\s+/g, ' ').trim(), h1: $('h1').first().text().replace(/\s+/g, ' ').trim() };
  } catch { return { title: '', h1: '' }; }
}

/** Does this file's own text carry the page's identity? Returns the evidence or null. Pure. */
export function fileMatchesPage(content, pageUrl, fp) {
  const body = String(content || '');
  const path = pathOf(pageUrl);
  const permalink = /^\s*permalink:\s*["']?([^"'\s]+)["']?\s*$/mi.exec(body.slice(0, 2000));
  if (permalink && permalink[1].replace(/\/+$/, '') === path.replace(/\/+$/, '')) return { kind: 'permalink', detail: permalink[1] };
  const h1 = textOf(fp?.h1);
  if (!h1) return null;
  const hay = textOf(body);
  const hayWords = ` ${tokens(hay).join(' ')} `; // whole words only: a short heading must not match inside a longer word
  const words = tokens(h1);
  if (words.join('').length >= 4 && hayWords.includes(` ${words.join(' ')} `)) return { kind: 'h1-exact', detail: fp.h1 };
  // A heading assembled from fragments still carries a long unbroken run of its own words. Scattered words do not count: on a real private repo (MOBILISE, 2026-12-02) counting
  // words "present anywhere" confirmed 5 of 30 wrong page/file pairs.
  if (words.length >= 3) {
    let best = 0;
    for (let i = 0; i < words.length; i++) for (let j = i + best; j < words.length; j++) { if (hayWords.includes(` ${words.slice(i, j + 1).join(' ')} `)) best = j - i + 1; else break; }
    if (best >= Math.max(3, Math.ceil(words.length * 0.7))) return { kind: 'h1-phrase', detail: `${best}/${words.length} consecutive words of "${fp.h1}"` };
  }
  return null;
}

const SYSTEM = `You map a live web page to the ONE source file in its repository that holds that page's own content (not a shared layout or component).
You are given the page URL, the live page's title and H1, and candidate files with the start of each. Choose the single file only when the evidence clearly shows it is this page's own file.
If none clearly is, or two could be, answer null. Never invent a path: the file must be one of the candidates.
Respond with ONLY JSON: {"file": "<candidate path>" | null, "reason": "<one sentence of evidence>"}`;

/**
 * @returns {Promise<{kind:'resolved', file:string, evidence:object, reason:string} | {kind:'ambiguous', candidates:string[], reason:string}>}
 */
export async function resolveFileWithWorker(site, pageUrl, { tree, fetchFile, branch, fetchLivePage, llm = callLLMForJson } = {}) {
  const shortlist = shortlistFiles(pageUrl, tree?.files);
  if (!shortlist.length) return { kind: 'ambiguous', candidates: [], reason: 'no candidate file in the repository resembles this page\'s path' };
  if (!takeResolveSlot(site?.id)) return { kind: 'ambiguous', candidates: shortlist, reason: 'the hourly limit of worker file lookups for this site was reached; it is retried on a later pass' };

  let fp = { title: '', h1: '' };
  try { fp = pageFingerprint((await fetchLivePage(pageUrl))?.html); } catch { /* the page's identity is evidence we need; without it nothing can be confirmed below */ }
  if (!fp.h1) return { kind: 'ambiguous', candidates: shortlist, reason: 'the live page could not be read for its heading, so a file cannot be confirmed' };

  const read = [];
  for (const path of shortlist.slice(0, MAX_READ)) {
    const file = await fetchFile(site, path, branch).catch(() => null);
    if (file?.content != null) read.push({ path, content: String(file.content) });
  }
  if (!read.length) return { kind: 'ambiguous', candidates: shortlist, reason: 'none of the candidate files could be read' };

  const user = `PAGE: ${pageUrl}\nLIVE TITLE: ${fp.title}\nLIVE H1: ${fp.h1}\n\nCANDIDATES:\n${read.map((r) => `--- ${r.path}\n${r.content.slice(0, HEAD_CHARS)}`).join('\n\n')}`;
  let answer;
  try {
    answer = await llm(SYSTEM, user, {
      task: 'analysis', maxTokens: 400, generatorId: WORKER_RESOLVER_GENERATOR_ID, siteId: site?.id, pageUrl, workerWaitMs: 8 * 60_000,
      validate: (a) => a && typeof a === 'object' && 'file' in a,
    });
  } catch (err) { return { kind: 'ambiguous', candidates: shortlist, reason: `the worker gave no usable answer (${operatorDetail(err)})` }; }

  const chosen = typeof answer?.file === 'string' ? answer.file : null;
  if (!chosen) return { kind: 'ambiguous', candidates: shortlist, reason: String(answer?.reason || 'the worker found no file it was sure of').slice(0, 300) };
  const hit = read.find((r) => r.path === chosen);
  if (!hit) return { kind: 'ambiguous', candidates: shortlist, reason: 'the worker named a file that was not one of the candidates it was shown' };
  const evidence = fileMatchesPage(hit.content, pageUrl, fp);
  if (evidence && !followsMappingConvention(chosen, site, { pagePath: pathOf(pageUrl) })) return { kind: 'ambiguous', candidates: shortlist, reason: `${chosen} carries the page's heading but is not where this site's other pages are mapped, so it is not trusted as the page's source` };
  if (!evidence) return { kind: 'ambiguous', candidates: shortlist, reason: `${chosen} does not carry this page's heading or permalink, so the worker's choice is not confirmed` };
  return { kind: 'resolved', file: chosen, evidence, reason: String(answer.reason || '').slice(0, 300) };
}
