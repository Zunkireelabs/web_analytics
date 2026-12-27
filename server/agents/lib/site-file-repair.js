// Some refusals are about the client's FILES, not about what was written: one template renders many pages, or the headline and the search title
// are one field, or the page is built from live data. No rewrite clears those, so the worker edits the files. The edits join the client's ONE batch of the day (shipping-queue.js,
// 'file-edits'), so the client still gets one commit, one push and one pull request; a person merges it.
import { createHash } from 'node:crypto';
import { parse as babelParse } from '@babel/parser';
import * as github from '../../github/client.js';
import * as shippingQueue from '../../store/shipping-queue.js';
import { closeRecommendation } from '../../store/recommendations.js';
import { liveDataRouteOf } from '../../implementers/lib/action-scope.js';
import { operatorDetail } from '../../lib/errors.js';
import { titleLayoutFor } from '../../implementers/lib/layout-slot.js';

const REPAIRABLE = /shared template|title is also the visible headline|from the site's live data/i;
const MAX_PER_RUN = 5;
const RETRY_AFTER_MS = 14 * 86400000;

const SYSTEM = 'You are a careful web developer. A tool could not safely change one page of this website, for the reason given. Edit the site\'s files so that '
  + 'page can be changed on its own: for a shared template, let this page supply its own title, description, intro and links with the current text as the default; '
  + 'for one field used as both headline and search title, add an optional seoTitle that falls back to title, make the layout print `seoTitle or title` in <title>, and give this page a seoTitle equal to its current title. Every page must look and read exactly as before. '
  + 'No new styling, no new dependencies, no text changes. Respond with ONLY JSON: {"summary": "...", "edits": [{"path": "...", "find": "...", "replace": "..."}]}. '
  + 'Each find must be copied exactly from the file and occur once. If it cannot be done safely from these files, return {"edits": []}.';

const LIVE_SYSTEM = 'You are a careful web developer. One file of this website builds many pages from live data (names, services, prices). Improve that file for the need given, '
  + 'using the words people really search. For meta-title: better wording of the title and description, about 60 and 155 characters. For expand-content: one short, useful section '
  + 'made only from data the page already loads. For internal-links: a link to the page named, only if it truly helps this page\'s reader. '
  + 'The change must read correctly on EVERY page the file builds. Every live value stays computed: never type a price, count, name or claim. Use only components and class names already in '
  + 'these files. No new dependencies. Respond with ONLY JSON: {"summary": "...", "edits": [{"path": "...", "find": "...", "replace": "..."}]}. '
  + 'Each find must be copied exactly from the file and occur once. If it cannot be done well from these files, return {"edits": []}.';

const isCode = (path) => /\.[jt]sx?$/.test(path);
const parses = ({ path, content }) => { if (!isCode(path)) return true; try { babelParse(content, { sourceType: 'module', plugins: ['jsx', 'typescript'] }); return true; } catch { return false; } };
/** Pure. A number of 3+ digits that none of the shown files contains: a price or count typed in by hand. */
export const typedNumber = (files, edits) => edits.some((e) => (String(e.replace).match(/\d[\d,]{2,}/g) || []).some((n) => !files.some((f) => f.content.includes(n))));

const wordsOf = (texts) => new Set(texts.join(' ').match(/[\p{L}\p{N}]+/gu) || []);
// Text a visitor could read: quoted strings and tag text of three or more words.
const proseOf = (code) => [...String(code).matchAll(/(["'`])((?:(?!\1)[^\n\\])*)\1|>([^<>{}]+)</g)].map((m) => (m[2] ?? m[3]).trim()).filter((s) => s.split(/\s+/).length >= 3);

/** Pure. A repair only makes a page editable: every word it takes out is still in what it puts back, it writes no new text (a shared template would show
 * one page's text on every page), and a new seoTitle is the title the page has now. */
export function keepsWording(files, edits) {
  const shown = files.map((f) => f.content).join('\n');
  if (!edits.every((e) => proseOf(e.replace).every((s) => shown.includes(s)))) return false;
  const after = wordsOf(edits.map((e) => e.replace));
  if (![...wordsOf(edits.map((e) => e.find))].every((w) => after.has(w))) return false;
  const value = (text, key) => new RegExp(`^${key}:\\s*["']?(.*?)["']?\\s*$`, 'm').exec(text)?.[1];
  return edits.every((e) => { const seo = value(e.replace, 'seoTitle'); return seo === undefined || seo === value(files.find((f) => f.path === e.path)?.content || '', 'title'); });
}

/** The route file plus the site's own modules it takes its wording from: for a title, those its generateMetadata uses; otherwise all of them, up to a size the worker can read. */
async function routeFiles(site, route, type, { gh, base }) {
  const page = await gh.getFileContent(site, route, base);
  if (!page?.content) return [];
  const files = [{ path: route, content: page.content }];
  const tree = new Set((await gh.getRepoTree(site, base))?.files || []);
  const from = page.content.indexOf('generateMetadata');
  const scope = type === 'meta-title' && from >= 0 ? page.content.slice(from, page.content.indexOf('export default', from)) : page.content;
  let room = 60000 - page.content.length;
  for (const m of page.content.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+["']@\/([^"']+)["']/g)) {
    if (!m[1].split(',').some((n) => new RegExp(`\\b${n.trim().split(/\s+/).pop()}\\b`).test(scope) && n.trim())) continue;
    const path = ['ts', 'tsx'].map((x) => `src/${m[2]}.${x}`).find((p) => tree.has(p));
    const file = path && await gh.getFileContent(site, path, base);
    if (file?.content && file.content.length <= room) { files.push({ path, content: file.content }); room -= file.content.length; }
  }
  return files;
}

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

/** Pure. A Nunjucks layout whose <title> prints only `title`, given an optional seoTitle that falls back to it; null for any other shape. */
export function withSeoTitle({ path, content, keys }) {
  const re = /(<title>\s*\{\{-?\s*)title(?=\s*(?:\||-?\}\}))/g;
  if (!/\.njk$/.test(path) || keys.join() !== 'title' || (content.match(re) || []).length !== 1) return null;
  return content.replace(re, '$1(seoTitle or title)');
}

const tried = new Set(); // one attempt per item per day: a file the worker cannot fix is not asked about again every pass

/**
 * Prepares up to MAX_PER_RUN repairs for one project and puts them in the day's batch. Pages that share a file and a need are one repair. Never throws.
 * Returns how many were prepared.
 */
export async function repairSiteFiles(site, rows, { resolveFile, llm, gh = github, queue = shippingQueue, close = closeRecommendation, now = Date.now, log = console.log, ranking = [] }) {
  const base = gh.baseBranch?.(site) ?? github.defaultBranchName(site);
  const groups = new Map();
  for (const rec of rows.filter((r) => REPAIRABLE.test(r.blocked_reason || ''))) {
    try {
      const live = liveDataRouteOf(rec.blocked_reason);
      if (live) {
        const key = `site-repair:live:${rec.recommendation_type}:${live}`;
        if (!groups.has(key)) groups.set(key, { key, live, recs: [] });
        groups.get(key).recs.push(rec);
        continue;
      }
      const path = resolveFile(site, rec.page);
      if (!path || path.includes('[...')) continue; // a catch-all route never holds this page's own content
      const file = await gh.getFileContent(site, path, base);
      if (!file?.content) continue;
      const layout = await titleLayoutFor(site, file.content, path, { fetchFile: gh.getFileContent, ref: base });
      const isTitle = /title is also the visible headline/i.test(rec.blocked_reason);
      // One layout prints the title of many pages, so its repair is one change, not one per page.
      const key = isTitle && layout ? `site-repair:title:${layout.path}` : `site-repair:${rec.id}`;
      if (!groups.has(key)) groups.set(key, { key, recs: [], files: [{ path, content: file.content }, ...(layout ? [layout] : [])], fixedLayout: isTitle && layout ? withSeoTitle(layout) : null, layout });
      groups.get(key).recs.push(rec);
    } catch (err) { log(`[site-repair] site ${site.id}: rec ${rec.id}: ${operatorDetail(err)}`); }
  }

  let prepared = 0;
  for (const g of groups.values()) {
    if (prepared >= MAX_PER_RUN) break;
    try {
      const last = await queue.latestForFinding(site.id, g.key);
      if (last && ['preparing', 'prepared', 'shipping'].includes(last.state)) continue;
      if (last?.state === 'shipped') {
        const proof = last.params?.proof || [];
        const merged = proof.length > 0 && (await Promise.all(proof.map(async (p) => (await gh.getFileContent(site, p.path, base))?.content?.includes(p.text)))).every(Boolean);
        // On the live branch: the work on a live-data page is done. (A title or template repair clears its own rows: the gate reads the changed file.)
        if (merged) { if (g.live) for (const rec of g.recs) await close(rec.id); continue; }
        if (now() - new Date(last.shipped_at).getTime() < RETRY_AFTER_MS) continue; // waiting in the client's pull request
      }
      const day = `${site.id}:${g.key}:${new Date(now()).toISOString().slice(0, 10)}`;
      if (tried.has(day)) continue;
      tried.add(day);
      // Its push failed and the queue handed it back; the batch only takes 'prepared' items, so it would wait for ever. Prepared again from today's files.
      if (last?.state === 'queued') await queue.markSuperseded(last.id, 'push failed; prepared again from the current files');

      const files = g.live ? await routeFiles(site, g.live, g.recs[0].recommendation_type, { gh, base }) : g.files;
      if (!files.length) continue;
      const needs = g.recs.map((r) => `- ${r.page}${r.params?.query ? ` (searched: "${r.params.query}")` : ''}${r.params?.mustLinkTo ? ` (link to: ${r.params.mustLinkTo})` : ''}: ${g.live ? r.reason : r.blocked_reason}`).join('\n');
      const answer = g.fixedLayout ? { summary: `${g.layout.path} prints an optional seoTitle in <title>, falling back to title.`, edits: [] }
        : await llm(g.live ? LIVE_SYSTEM : SYSTEM, `Need: ${g.recs[0].recommendation_type}\nPages:\n${needs}\n${ranking.length ? `These pages already rank well. If this file builds one of them, its title, description and headline must come out exactly as they are now: ${ranking.join(', ')}\n` : ''}\n${files.map((f) => `=== ${f.path} ===\n${f.content}`).join('\n\n')}`);
      const changed = g.fixedLayout ? [{ path: g.layout.path, content: g.fixedLayout }] : applyEdits(files, answer?.edits);
      if (!changed?.length || !changed.every(parses) || (g.live ? typedNumber(files, answer.edits) : !keepsWording(files, answer.edits))) {
        log(`[site-repair] site ${site.id}: ${g.key} — the worker could not do this safely from ${files.map((f) => f.path).join(', ')}`); continue;
      }
      const original = (path) => files.find((f) => f.path === path).content;
      const proof = g.fixedLayout ? [{ path: g.layout.path, text: '(seoTitle or title)' }] : answer.edits.filter((e) => e.replace.trim()).map((e) => ({ path: e.path, text: e.replace }));
      const { row, created } = await queue.enqueue(site.id, {
        source: 'template-capability-repair', kind: 'file-edits', findingId: g.key, score: 1_000_000, // it unblocks other work, like the lane's other items
        params: {
          edits: changed.map((f) => ({ ...f, base: createHash('sha1').update(original(f.path)).digest('hex') })), // same as github-ops.js fileVersion: a file changed since is kept
          commitMessage: `Let blocked pages be improved\n\n${String(answer.summary || '').slice(0, 800)}\n\n${g.recs.map((r) => `- ${r.page}`).join('\n')}`, proof,
        },
      });
      if (!row || !created) continue;
      await queue.markPrepared(row.id, { filePaths: changed.map((f) => f.path), score: 1_000_000 });
      prepared += 1;
    } catch (err) {
      log(`[site-repair] site ${site.id}: ${g.key}: ${operatorDetail(err)}`);
    }
  }
  return prepared;
}
