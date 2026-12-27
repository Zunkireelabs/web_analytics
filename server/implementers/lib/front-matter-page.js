// LANDING PAGES FOR A PAGE THAT IS ALL FRONT MATTER (real case: Chayce, Eleventy `v2-page.njk`): the layout draws the whole page from YAML, so a new page is
// the approved reference page's front matter with new words in the same shape. The design is never touched. Opt-in: newContentTargets["landing-page"] =
// { mode: "clone-sibling", referencePage, dir, extension, urlPattern, drop?: [keys] } with no `layouts`.
import yaml from 'js-yaml';

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
// Layout plumbing, copied as it is. The last three are written by buildFrontMatterPage itself.
const KEEP = new Set(['layout', 'activeKey', 'bodyClass', 'headExtra', 'modified', 'permalink', 'crumbs']);

// Real customers' words (client stories, reviews, testimonials, case studies) belong to the reference page only: rewritten for a new topic they would be invented.
const EVIDENCE = /^(stor(y|ies)|testimonials?|reviews?|case[-_]?stud|quotes?|clients?[A-Z_-]|ratings?)/i;
const dropped = (k, cfg) => EVIDENCE.test(k) || (cfg.drop || []).includes(k);

export const isFrontMatterFeed = (cfg) => cfg?.mode === 'clone-sibling' && Boolean(cfg.referencePage) && !cfg.layouts;

const readFront = (source) => yaml.load(FRONT.exec(source || '')?.[1] || '', { schema: yaml.JSON_SCHEMA }) || null;

/** The reference page's text fields: what a new page has to supply. `drop` = keys that are evidence about the reference's own topic (client stories). */
export function referenceFields(source, cfg = {}) {
  const data = readFront(source);
  if (!data?.layout) return null;
  return Object.fromEntries(Object.entries(data).filter(([k]) => !KEEP.has(k) && !dropped(k, cfg)));
}

/** Why `value` cannot stand in for `ref` in the template, or null. */
export function shapeProblem(ref, value, at = 'page') {
  if (Array.isArray(ref)) {
    if (!Array.isArray(value) || !value.length) return `${at} must be a non-empty list`;
    return value.map((v, i) => shapeProblem(ref[0], v, `${at}[${i}]`)).find(Boolean) || null;
  }
  if (ref && typeof ref === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return `${at} must be an object`;
    return Object.keys(ref).map((k) => shapeProblem(ref[k], value[k], `${at}.${k}`)).find(Boolean) || null;
  }
  if (typeof ref === 'string' && ref.trim() && !(typeof value === 'string' && value.trim())) return `${at} is missing`;
  return null;
}

export function buildFrontMatterPage(source, fields, cfg, { slug, today }) {
  const wanted = referenceFields(source, cfg);
  if (!wanted) return { ok: false, error: 'The reference page has no readable front matter with a layout.' };
  const problem = shapeProblem(wanted, fields);
  if (problem) return { ok: false, error: `The draft does not fit the reference page: ${problem}.` };
  const data = readFront(source);
  const url = String(cfg.urlPattern || '/{slug}/').replace('{slug}', slug);
  const out = {};
  for (const k of Object.keys(data)) {
    if (dropped(k, cfg)) continue;
    out[k] = k in wanted ? fields[k] : data[k];
  }
  out.permalink = url;
  if ('modified' in data) out.modified = today;
  if (Array.isArray(data.crumbs)) out.crumbs = [...data.crumbs.slice(0, -1), [url, fields.service?.name || fields.title]];
  // The reference page's own body is about its own topic, so it is not copied.
  return { ok: true, body: `---\n${yaml.dump(out, { lineWidth: -1 })}---\n` };
}

/** The new words as headed paragraphs, so the existing preview and text checks can read them. */
export function fieldSections(fields) {
  const text = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(text) : []);
  return Object.entries(fields || {}).filter(([, v]) => v && typeof v === 'object').map(([k, v]) => ({ heading: k, body: text(v).join('\n\n') }));
}

// ───────── Finding the template on its own, for any client ─────────
// A page qualifies as a reference when its file has an empty body (generated-content blocks aside) and the words a visitor reads on the LIVE page come
// from its front matter. The live check is what keeps out a page whose front matter only names an id into a data file (Zunkiree's serviceId pages):
// copying that page would show the other page's text under a new title.
const strings = (v) => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
const norm = (s) => String(s).replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();

export function bodyIsEmpty(source) {
  const m = FRONT.exec(source || ''); if (!m) return false;
  const rest = source.slice(m[0].length).replace(/<!--\s*SEOAI:(\w+):START[\s\S]*?SEOAI:\1:END\s*-->/g, '').replace(/\{#[\s\S]*?#\}|<!--[\s\S]*?-->/g, '');
  return rest.replace(/\s+/g, '').length < 200;
}

/** Share of the live page's sentences (inside <main>, or the body without header/nav/footer) that appear in the front matter's text. */
export function frontMatterCoverage(source, liveHtml) {
  const data = readFront(source); if (!data) return 0;
  const hay = ` ${strings(data).map(norm).join(' | ')} `;
  const html = String(liveHtml || '').replace(/<(script|style|noscript|svg|header|nav|footer)\b[\s\S]*?<\/\1>/gi, ' ');
  const main = (/<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html) || [, html])[1].replace(/<!--\s*SEOAI:(\w+):START[\s\S]*?SEOAI:\1:END\s*-->/g, '');
  const chunks = main.split(/<[^>]+>/).map(norm).filter((t) => t.split(' ').length >= 5);
  if (chunks.length < 5) return 0;
  return chunks.filter((t) => hay.includes(` ${t} `) || hay.includes(t)).length / chunks.length;
}

// ───────── Which reference suits a particular new page ─────────
// A town page rewritten into a service page (or the reverse) keeps the wrong sections, so the choice follows the new page's purpose, read from the
// pages themselves: a page whose data names a place is a place page, and the words shared with the topic (rare words count most) pick among the rest.
const PLACE_KEY = /^(town|city|location|place|region|suburb|county|area)$/i;
export function placeOf(data) {
  if (!data || typeof data !== 'object') return null;
  for (const [k, v] of Object.entries(data)) {
    if (PLACE_KEY.test(k) && typeof v === 'string' && v.trim()) return v.trim();
    const inner = placeOf(v); if (inner) return inner;
  }
  return null;
}

const words = (s) => new Set(norm(s).split(' ').filter((w) => w.length > 2));
// A page's address and service name say what it IS; its title and description of the service only say what it mentions, so those count half.
const identity = (c) => {
  const d = readFront(c.content) || {};
  const core = words([c.url, d.service?.name].filter(Boolean).join(' '));
  return { core, all: new Set([...core, ...words([d.title, d.service?.type, d.hero?.title].filter(Boolean).join(' '))]) };
};

/** The candidates (already in typicality order) re-ordered for one new page. `place` = the city or market the page is for, when it is for one. */
export function rankForPurpose(candidates, { topic = '', place = null } = {}) {
  if (!topic && !place) return candidates;
  const isPlacePage = new Map(candidates.map((c) => [c, placeOf(readFront(c.content))]));
  const text = `${topic} ${place || ''}`;
  const forPlace = Boolean(place) || [...isPlacePage.values()].some((v) => v && ` ${norm(text)} `.includes(` ${norm(v)} `)) || /\b(in|near)\s+\p{Lu}\p{Ll}+/u.test(text);
  // A kind the site has no page of falls back to every page, rather than to no page at all.
  const same = candidates.filter((c) => Boolean(isPlacePage.get(c)) === forPlace);
  const pool = same.length ? same : candidates;
  const ids = new Map(pool.map((c) => [c, identity(c)]));
  const rarity = (w) => Math.log((pool.length + 1) / [...ids.values()].filter((id) => id.all.has(w)).length);
  const wanted = words(topic);
  // shortcut: shared words only ("death of a partner" does not find the bereavement page); have the drafting model name the reference if that shows up in drafts.
  const score = (c) => [...ids.get(c).all].filter((w) => wanted.has(w)).reduce((sum, w) => sum + rarity(w) * (ids.get(c).core.has(w) ? 2 : 1), 0);
  return pool.map((c, i) => ({ c, i, score: score(c) })).sort((a, b) => b.score - a.score || a.i - b.i).map((x) => x.c);
}

const MIN_COVERAGE = 0.7;
const MAX_CANDIDATES = 60;
const cache = new Map(); // site id -> { at, found, live: Map(file -> boolean) }; re-read once a day

/**
 * The landing-page target for a site whose pages are drawn from front matter, found from its own pages: { mode, referencePage, dir, extension, urlPattern }.
 * A configured referencePage wins. null when the site has no such page (a markup page, a data-file site, a Next.js app): nothing changes for it.
 */
export async function findFrontMatterTarget(site, { readFile, fetchPage, ref = 'main', now = Date.now(), topic = '', place = null, referencePage = null, strict = false } = {}) {
  const cfg = site?.url_file_map?.newContentTargets?.['landing-page'] || {};
  if (isFrontMatterFeed(cfg)) return cfg;
  if (cfg.mode === 'clone-sibling' || cfg.filename) return null;
  let entry = cache.get(site.id);
  if (!entry || now - entry.at >= 24 * 3600e3) {
    const unread = [];
    entry = { at: now, found: await candidatePages(site, { readFile, ref, unread }), live: new Map() };
    if (strict && unread.length) throw new Error(`${unread.length} page file(s) could not be read`);
    cache.set(site.id, entry);
  }
  const origin = String(site.website_domain || '').replace(/^(?!https?:\/\/)/, 'https://').replace(/\/+$/, '');
  // A draft names the page it was written from: it is rebuilt from that page or not at all.
  const ordered = referencePage ? entry.found.filter((c) => c.file === referencePage) : rankForPurpose(entry.found, { topic, place });
  let pick = null; let unreachable = false;
  for (const c of ordered.slice(0, 3)) {
    if (!entry.live.has(c.file)) {
      const live = await fetchPage(`${origin}${c.url.startsWith('/') ? '' : '/'}${c.url.replace(/^https?:\/\/[^/]+/, '')}`).catch(() => null);
      // An unreachable page is not remembered as unsuitable: it is asked again next time.
      if (!live?.ok) { unreachable = true; continue; }
      entry.live.set(c.file, frontMatterCoverage(c.content, live.html) >= MIN_COVERAGE);
    }
    if (entry.live.get(c.file)) { pick = c; break; }
  }
  // strict: "no template" must be a fact, never a page that happened not to answer.
  if (strict && !pick && unreachable) throw new Error('a possible template page could not be opened');
  const permalink = pick && readFront(pick.content).permalink;
  return pick && typeof permalink === 'string' ? {
    mode: 'clone-sibling', referencePage: pick.file, dir: pick.file.split('/').slice(0, -1).join('/'), extension: pick.file.slice(pick.file.lastIndexOf('.')),
    urlPattern: permalink.replace(/[^/]+\/?$/, (seg) => `{slug}${seg.endsWith('/') ? '/' : ''}`), drop: cfg.drop || [], found: true,
  } : null;
}

async function candidatePages(site, { readFile, ref, unread = [] }) {
  const pages = Object.entries(site?.url_file_map?.pages || {})
    .filter(([url, e]) => /\.(njk|md|html)$/i.test(e?.file || '') && !/\[|(^|\/)(blog|_includes|_data)\//i.test(e.file) && url.split('/').filter(Boolean).length >= 1)
    .slice(0, 200);
  const found = [];
  for (const [url, e] of pages) {
    if (found.length >= MAX_CANDIDATES) break;
    const file = await readFile(site, e.file, ref).catch(() => { unread.push(e.file); return null; });
    if (!file?.content || !bodyIsEmpty(file.content)) continue;
    const fields = referenceFields(file.content);
    const structured = fields && Object.values(fields).filter((v) => v && typeof v === 'object').length;
    if (structured >= 3) found.push({ url, file: e.file, content: file.content, structured });
  }
  // The most typical page of the family (fields its siblings share), not the one with the most extras: a location page or a page with client stories is a variant.
  const keys = (c) => new Set(Object.keys(readFront(c.content)));
  const jaccard = (a, b) => [...a].filter((k) => b.has(k)).length / new Set([...a, ...b]).size;
  for (const c of found) { const k = keys(c); c.typical = found.reduce((sum, o) => sum + (o === c ? 0 : jaccard(k, keys(o))), 0); }
  found.sort((a, b) => b.typical - a.typical || b.structured - a.structured);
  return found;
}
