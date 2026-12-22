// Real pictures of the Content options: each option (a landing page layout, a translation, a blog post) drawn with the
// SITE'S OWN look instead of a generic sketch, so two options differ the way they will on the page. The look is the
// computed style the site's design profile recorded for its real headings, body text and buttons (font, size, weight,
// colour, line height), with the site's own web fonts loaded and its brand colour on the buttons. Only the arrangement
// (grids, gaps) is ours, and the copy is sample wording. Shown in a script-less sandboxed frame; nothing here runs.
import { publicFetch } from './public-fetch.js';
import { createHash } from 'node:crypto';
import { renderedHtml } from './rendered-html.js';
import { accentOf, normalizeHex, onColor } from '../report/brand.js';

const ORIGIN_TTL = 6 * 3600 * 1000;
const cache = new Map(); // origin -> { at, hrefs }
const inflight = new Map(); // origin -> Promise<hrefs>: one fetch at a time per site, however many screens ask
const PREVIEW_TTL = 3600 * 1000;
const PREVIEW_MAX = 200;
const previewCache = new Map(); // key -> { at, out }: built previews, per site + design + stylesheets + which kinds

const originOf = (site) => {
  const raw = String(site?.website_domain || '').trim();
  if (!raw) return null;
  try { return new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).origin; } catch { return null; }
};

// The site's stylesheet links, read from its public home page. Cached; a slow or failing site just means an unstyled
// preview, never an error.
async function fetchHrefs(origin, fetchImpl) {
  try {
    const res = await fetchImpl(origin, { signal: AbortSignal.timeout(4000), redirect: 'follow', headers: { 'user-agent': 'SuperRank-preview' } });
    const html = res.ok ? await res.text() : '';
    return [...html.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0])
      .filter((tag) => /rel=["']?stylesheet/i.test(tag))
      .map((tag) => /href=["']([^"']+)["']/i.exec(tag)?.[1])
      .filter(Boolean)
      .filter((h) => /fonts\.googleapis\.com/.test(h)) // the site's web fonts; its utility CSS is not served as a file
      .map((h) => { try { return new URL(h, origin).href; } catch { return null; } })
      .filter((h) => h && h.startsWith('http'));
  } catch { return []; }
}
function refreshHrefs(origin, fetchImpl) {
  if (!inflight.has(origin)) {
    inflight.set(origin, fetchHrefs(origin, fetchImpl).then((hrefs) => { cache.set(origin, { at: Date.now(), hrefs }); return hrefs; }).finally(() => inflight.delete(origin)));
  }
  return inflight.get(origin);
}
// `wait: false` never holds the caller on the site: a stale answer is served while a fresh one is fetched behind it, and a cold cache answers with no
// stylesheets this time (the fetch still runs, so the next screen has them). The default waits, as before.
export async function getSiteStylesheets(site, fetchImpl = publicFetch, { wait = true } = {}) {
  const origin = originOf(site);
  if (!origin) return { origin: null, hrefs: [] };
  const hit = cache.get(origin);
  if (hit && Date.now() - hit.at < ORIGIN_TTL) return { origin, hrefs: hit.hrefs };
  const pending = refreshHrefs(origin, fetchImpl);
  if (hit) { pending.catch(() => {}); return { origin, hrefs: hit.hrefs }; }
  if (!wait) { pending.catch(() => {}); return { origin, hrefs: [] }; }
  return { origin, hrefs: await pending };
}

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
const GRAY = { 50: '#f9fafb', 100: '#f3f4f6', 200: '#e5e7eb', 300: '#d1d5db', 600: '#4b5563', 900: '#111827' };
// 'border-gray-200' -> '#e5e7eb'; anything else falls back.
const grayOf = (cls, fallback) => { const m = /gray-(\d+)/.exec(String(cls || '')); return (m && GRAY[m[1]]) || fallback; };

// One element's recorded computed style as inline CSS (only safe properties, values stripped of anything that could
// break out of the attribute).
const safe = (v) => String(v ?? '').replace(/[^\w\s.,%#()"'\-]/g, '').replace(/"/g, "'");
function inlineStyle(st, fallback) {
  const o = { ...fallback, ...(st ? { color: st.color, 'font-size': st.fontSize, 'font-family': st.fontFamily, 'font-weight': st.fontWeight, 'line-height': st.lineHeight, 'letter-spacing': st.letterSpacing } : {}) };
  return Object.entries(o).filter(([, v]) => v && v !== 'normal').map(([k, v]) => `${k}:${safe(v)}`).join(';');
}

// The site's real type and colours, from its design profile (anything missing falls back to a plain neutral value).
export function designKitFor(site) {
  const dp = site?.url_file_map?.siteRoot?.designProfile || {};
  const texts = (dp.pages || []).flatMap((pg) => (pg.sections || []).flatMap((sec) => sec.textHierarchy || []));
  const styleOf = (pred) => texts.find((t) => t.style && pred(t))?.style;
  const h1 = styleOf((t) => t.tag === 'h1');
  const body = styleOf((t) => t.tag === 'p' && t.role === 'body') || styleOf((t) => t.role === 'body');
  const font = h1?.fontFamily || body?.fontFamily || FONT;
  const brand = accentOf(site) || normalizeHex('#171717');
  return {
    h1: inlineStyle(h1, { 'font-family': font, 'font-size': '56px', 'line-height': '1.1', 'font-weight': '400', color: '#111827' }),
    h2: inlineStyle(styleOf((t) => t.tag === 'h2'), { 'font-family': font, 'font-size': '34px', 'line-height': '1.2', 'font-weight': '400', color: '#111827' }),
    h3: inlineStyle(styleOf((t) => t.tag === 'h3'), { 'font-family': font, 'font-size': '22px', 'line-height': '1.3', 'font-weight': '400', color: '#111827' }),
    body: inlineStyle(body, { 'font-family': font, 'font-size': '19px', 'line-height': '1.6', color: '#4b5563' }),
    font,
    brand, onBrand: onColor(brand),
    border: grayOf(dp.color?.border, GRAY[200]), surface: grayOf(dp.color?.surface, GRAY[50]),
  };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const LAYOUT_CSS = `*{box-sizing:border-box}body{margin:0;background:#fff}.pv{max-width:1000px;margin:0 auto;padding:44px 32px}
.pv-grid{display:grid;gap:18px}.pv-3{grid-template-columns:repeat(3,1fr)}.pv-2{grid-template-columns:repeat(2,1fr)}.pv-card{border:1px solid;padding:22px}
.pv-field{border:1px solid #d1d5db;background:#fff;height:44px;margin-bottom:12px;padding:0 12px;display:flex;align-items:center;color:#9ca3af;font-size:15px}
.pv-form{border:1px solid #e5e7eb;padding:24px}.pv-quote{border-left:3px solid;padding-left:18px}p{margin:0}h1,h2,h3{margin:0}`;

const btn = (k, text) => `<span style="display:inline-flex;align-items:center;justify-content:center;padding:14px 28px;background:${k.brand};color:${k.onBrand};font:500 16px ${safe(k.font)}">${esc(text)}</span>`;
const card = (k, title, text) => `<div class="pv-card" style="border-color:${k.border};background:${k.surface}"><h3 style="${k.h3};font-size:20px;margin-bottom:8px">${esc(title)}</h3><p style="${k.body};font-size:15px;line-height:23px">${esc(text)}</p></div>`;
const h1 = (k, t) => `<h1 style="${k.h1};margin-bottom:16px">${esc(t)}</h1>`;
const h2 = (k, t) => `<h2 style="${k.h2};font-size:28px;margin-bottom:10px">${esc(t)}</h2>`;
const p = (k, t) => `<p style="${k.body};margin-bottom:18px">${esc(t)}</p>`;

export function renderOption(generatorId, optionKey, k, name = 'Your business') {
  const benefits = [['Clear answers', 'Plain wording that says what you do and who it is for.'], ['Found in search', 'Built for the searches your customers already make.'], ['Easy to act on', 'One obvious next step on every screen.']];
  let body = '';
  if (generatorId === 'landing-page') {
    if (optionKey === 'A') body = `${h1(k, `${name}, explained clearly`)}${p(k, 'What we do, who it is for, and how it works.')}<div style="margin-bottom:28px">${btn(k, 'Get started')}</div><div class="pv-grid pv-3">${benefits.map(([t, x]) => card(k, t, x)).join('')}</div>`;
    else if (optionKey === 'B') body = `<div class="pv-grid pv-2" style="align-items:center"><div>${h1(k, 'Talk to us today')}${p(k, 'Tell us what you need and we will reply the same day.')}</div><div class="pv-form"><div class="pv-field">Your name</div><div class="pv-field">Your email</div>${btn(k, 'Send enquiry')}</div></div><div class="pv-grid pv-3" style="margin-top:28px">${benefits.map(([t, x]) => card(k, t, x)).join('')}</div>`;
    else body = `${h1(k, 'What our clients say')}<div class="pv-grid pv-2" style="margin:24px 0 28px">${[['“They made our site easy to find.”', 'Client one'], ['“Clear, fast and honest work.”', 'Client two']].map(([q, a]) => `<div class="pv-quote" style="border-color:${k.brand}"><h3 style="${k.h3};font-size:21px;line-height:29px;margin-bottom:8px">${esc(q)}</h3><p style="${k.body};font-size:14px">${esc(a)}</p></div>`).join('')}</div>${btn(k, 'Start your project')}`;
  } else if (generatorId === 'translation') {
    // The same page in another language; languages run longer or shorter than English, which is the whole choice.
    if (optionKey === 'A') body = `${h1(k, 'Infraestructura de IA, construida correctamente')}${p(k, 'Construimos sistemas de IA de nivel de infraestructura para empresas modernas.')}${btn(k, 'Explorar nuestros productos')}`;
    else if (optionKey === 'B') body = `${h1(k, 'Infraestructura de inteligencia artificial, construida correctamente desde el primer día')}${p(k, 'Construimos sistemas de inteligencia artificial de nivel de infraestructura para empresas modernas.')}${btn(k, 'Explorar todos nuestros productos y servicios')}`;
    else body = `${h1(k, 'IA bien construida')}${p(k, 'Sistemas de IA para empresas modernas.')}${btn(k, 'Ver productos')}`;
  } else if (generatorId === 'blog-outline') {
    const sec = (t) => `${h2(k, t)}${p(k, 'A short, useful paragraph that answers the point directly and links to the next step.')}`;
    if (optionKey === 'A') body = `${h1(k, 'A complete guide to getting found online')}${p(k, 'An introduction to what this guide covers and who it is for.')}${sec('Why it matters')}${sec('How to start')}`;
    else if (optionKey === 'B') body = `${h1(k, 'How do you get found online?')}<div class="pv-card" style="border-color:${k.border};background:${k.surface};margin-bottom:22px"><div style="font:600 12px ${safe(k.font)};letter-spacing:.08em;text-transform:uppercase;color:#6b7280;margin-bottom:6px">Short answer</div><h3 style="${k.h3};font-size:22px;line-height:30px">Make each page answer one clear question, in plain words, with a clear next step.</h3></div>${sec('The detail')}`;
    else body = `${h1(k, 'Getting found online: your questions')}${['How long does it take?', 'Do I need a new website?', 'What does it cost?'].map((q) => `<div style="border-bottom:1px solid ${k.border};padding:14px 0"><h3 style="${k.h3};font-size:21px;margin-bottom:6px">${esc(q)}</h3><p style="${k.body};font-size:15px">A direct answer in two or three sentences.</p></div>`).join('')}`;
  }
  return body ? `<div class="pv">${body}</div>` : null;
}

// True while the site's fonts are still being read for the first time, so pictures drawn right now lack them and a second ask in a moment will have them.
export const stylesheetsPending = (site) => { const o = originOf(site); return Boolean(o && inflight.has(o)); };

// { [generatorId]: { [optionKey]: '<html>' } } for one site, or {} when there is nothing to draw.
// Built once per site and design: the same design, stylesheets and kinds return the stored pictures. `catalog` may be just the kinds on screen.
export async function previewsFor(site, catalog, deps = {}) {
  const { origin, hrefs } = await getSiteStylesheets(site, deps.fetchImpl, { wait: deps.wait !== false });
  const kit = designKitFor(site);
  const key = createHash('sha1').update(JSON.stringify([site?.id ?? origin, site?.name, kit, hrefs, Object.keys(catalog)])).digest('hex');
  const hit = previewCache.get(key);
  if (hit && Date.now() - hit.at < PREVIEW_TTL) return hit.out;
  const head = `<!doctype html><meta charset="utf-8">${origin ? `<base href="${esc(origin)}/">` : ''}${hrefs.slice(0, 4).map((h) => `<link rel="stylesheet" href="${esc(h)}">`).join('')}<style>${LAYOUT_CSS}</style>`;
  const out = {};
  for (const [generatorId, def] of Object.entries(catalog)) {
    for (const o of def.options) {
      const html = renderOption(generatorId, o.key, kit, site?.name);
      if (html) (out[generatorId] ||= {})[o.key] = head + html;
    }
  }
  if (previewCache.size >= PREVIEW_MAX) previewCache.delete(previewCache.keys().next().value);
  previewCache.set(key, { at: Date.now(), out });
  return out;
}

// A real DRAFT (not a sample option) drawn the same way: its own words, in the site's own look. Used by the side panel the client opens
// from Drafted and History, so they see the page as it will read on their site. Returns null for a kind that is not a page of copy
// (a meta title, a schema block): those are shown another way. Everything from the draft is escaped.
/**
 * The preview of a landing page for a "converted" static site (newContentTargets['landing-page'].mode = 'clone-sibling'): the WHOLE page as it will be built, not a card sketch.
 * The site's own reference page for the draft's layout is fetched from its live domain (never run: scripts are dropped), its stylesheets, nav and footer are kept, and the draft's
 * layout is rendered between them with the shared call-to-action. Returns null when the site or draft is not of that kind, or a short notice when the draft is not complete.
 */
export async function convertedLandingPreview(site, draft, { fetchImpl = publicFetch } = {}) {
  const cfg = site?.url_file_map?.newContentTargets?.['landing-page']; const c = draft?.content;
  if (draft?.action_type !== 'landing-page' || cfg?.mode !== 'clone-sibling' || !c?.layout) return null;
  const { landingContentProblem, renderLandingMain, LANDING_CTA_CSS } = await import('../implementers/lib/converted-landing-page.js');
  const { originFor } = await import('../implementers/lib/converted-blog-resolve.js');
  const notice = (m) => `<!doctype html><meta charset="utf-8"><body style="font:16px/1.5 system-ui;padding:32px;color:#444">${esc(m)}</body>`;
  const problem = landingContentProblem(c); if (problem) return notice(`This draft is not complete yet: ${problem}.`);
  // `previewOrigin`: where the reference pages can be read when they are not on the live domain yet (MOBILISE's Compare and location pages exist on its stage site only).
  const origin = cfg.previewOrigin ? String(cfg.previewOrigin).replace(/\/+$/, '') : originFor(site); const refPath = cfg.layouts?.[c.layout]?.referencePage;
  if (!origin || !refPath) return notice(`No reference page is set for the "${c.layout}" layout, so the page cannot be drawn.`);
  const refUrl = `/${refPath.replace(/^src\//, '').replace(/index\.[a-z]+$/, '')}`;
  const unread = notice(`The site's ${refUrl} page could not be read just now.`);
  let html; try { const r = await fetchImpl(`${origin}${refUrl}`, { redirect: 'follow' }); if (!r.ok) return unread; html = await r.text(); } catch { return unread; }
  const inner = (id) => { const i = html.indexOf(`<div id="${id}"`); if (i < 0) return ''; const j = html.indexOf('>', i) + 1; let d = 1; const re = /<div\b|<\/div>/g; re.lastIndex = j; let m; while ((m = re.exec(html))) { d += m[0][1] === '/' ? -1 : 1; if (!d) return html.slice(j, m.index); } return ''; };
  const head = (/<head[^>]*>([\s\S]*?)<\/head>/i.exec(html) || [, ''])[1].replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<base\b[^>]*>/gi, '');
  const bodyAttrs = (/<body([^>]*)>/i.exec(html) || [, ''])[1].replace(/\son\w+="[^"]*"/gi, '');
  const main = (/<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(html) || [, ''])[1]; const mainTag = (/<main\b[^>]*>/i.exec(html) || ['<main>'])[0];
  const keep = { where: (/<section class="where-sec"[\s\S]*?<\/section>/.exec(main) || [''])[0], facts: (/<section class="cmp-facts">[\s\S]*?<\/section>/.exec(main) || [''])[0] };
  const base = '../'.repeat(refUrl.split('/').filter(Boolean).length);
  return `<!doctype html><html lang="en"><head><base href="${esc(origin + refUrl)}">${head}${LANDING_CTA_CSS}</head><body${bodyAttrs}>${inner('navbar-placeholder')}${mainTag}${renderLandingMain(c, base, keep)}</main>${inner('footer-placeholder')}</body></html>`;
}

export function renderDraft(draft, k) {
  const c = draft?.content || {};
  const type = draft?.action_type;
  const paras = (t) => String(t || '').split(/\n{2,}/).map((x) => x.trim()).filter(Boolean).map((x) => p(k, x)).join('');
  let body = '';
  if (type === 'blog-outline') {
    if (!c.title) return null;
    body = `${h1(k, c.title)}${c.metaDescription ? p(k, c.metaDescription) : ''}${(c.sections || []).map((s) => `${h2(k, s.heading || '')}${paras(s.body)}`).join('')}`
      + (c.suggestedFaqTopics?.length ? `${h2(k, 'Questions readers ask')}${c.suggestedFaqTopics.map((q) => `<div style="border-bottom:1px solid ${k.border};padding:14px 0"><h3 style="${k.h3};font-size:18px">${esc(q)}</h3></div>`).join('')}` : '');
  } else if (type === 'landing-page') {
    if (!c.headline) return null;
    const secs = c.sections || [];
    body = `${h1(k, c.headline)}${c.subheadline ? p(k, c.subheadline) : ''}${c.cta ? `<div style="margin:6px 0 32px">${btn(k, c.cta)}</div>` : ''}`
      + (secs.length ? `<div class="pv-grid ${secs.length >= 3 ? 'pv-3' : 'pv-2'}" style="margin-bottom:28px">${secs.map((s) => card(k, s.heading || '', s.body || '')).join('')}</div>` : '');
  } else if (type === 'translation') {
    if (!c.translatedTitle && !c.translatedContent) return null;
    body = `${c.translatedTitle ? h1(k, c.translatedTitle) : ''}${c.translatedMetaDescription ? p(k, c.translatedMetaDescription) : ''}${paras(c.translatedContent)}`;
  } else if (type === 'faq') {
    if (!c.items?.length) return null;
    body = `${h2(k, 'Frequently asked questions')}${c.items.map((q) => `<div style="border-bottom:1px solid ${k.border};padding:16px 0"><h3 style="${k.h3};font-size:19px;margin-bottom:6px">${esc(q.question || '')}</h3>${p(k, q.answer || '')}</div>`).join('')}`;
  } else if (type === 'meta-title') {
    const title = c.selectedTitle || (c.titles || [])[0];
    if (!title) return null;
    const page = draft?.input?.page || '';
    // Not the client's design: this is Google's own result card, which is what a title is for.
    body = `<div style="font-family:Arial,sans-serif;max-width:640px"><div style="font-size:14px;color:#202124;margin-bottom:4px">${esc(String(page).replace(/^https?:\/\//, ''))}</div>`
      + `<div style="font-size:21px;line-height:1.3;color:#1a0dab;margin-bottom:4px">${esc(title)}</div>`
      + (c.metaDescription ? `<div style="font-size:14px;line-height:1.58;color:#4d5156">${esc(c.metaDescription)}</div>` : '') + '</div>';
  } else return null;
  return `<div class="pv">${body}</div>`;
}

/**
 * Any other site: the draft's words inside the site's REAL page shell. A real page of the site (the page the draft is for, else the site's configured previewReferenceUrl) is fetched from the live domain,
 * scripts are dropped, and everything between the header and the footer (its <main>, else the region between them) is replaced by the draft drawn in the site's measured look,
 * so the site's own head, stylesheets, navigation and footer surround the text. Returns null when no shell can be found (a script-rendered page has none), and the caller falls back to the sketch.
 */
export async function siteShellPreview(site, draft, k, { fetchImpl = publicFetch, render = null } = {}) {
  const body = renderDraft(draft, k); const origin = originOf(site);
  if (!body || !origin || draft?.action_type === 'meta-title') return null;
  // The page the draft is for, else the site's configured `previewReferenceUrl` (an ordinary inner page of that client). Never the home page: it carries intro animations and hero blocks that are not a page shell.
  const pg = draft?.input?.page || draft?.content?.page || site?.url_file_map?.siteRoot?.previewReferenceUrl; let url = null;
  if (pg) { try { const u = new URL(String(pg), `${origin}/`); if (u.origin === origin && u.pathname !== '/') url = u.href; } catch { /* no shell */ } }
  if (!url) return null;
  let html; try { const r = await fetchImpl(url, { redirect: 'follow' }); if (r.ok) html = await r.text(); } catch { /* try the rendered page */ }
  // A navigation or footer that a script builds is not in the plain page: read the page as a browser shows it instead.
  const hasNav = (h) => /<(nav|header)\b[\s\S]*?<a\s/i.test(h || '') && /<footer\b[\s\S]*?(<a\s|\w{4})/i.test(h || '');
  if (!hasNav(html)) { const r = await (render || renderedHtml)(url); if (r && hasNav(r)) html = r; }
  if (!html) return null;
  const clean = html.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<noscript\b[\s\S]*?<\/noscript>/gi, '').replace(/\son\w+="[^"]*"/gi, '');
  const open = /<main\b[^>]*>/i.exec(clean); const close = clean.search(/<\/main>/i);
  let before; let after;
  if (open && close > open.index) { before = clean.slice(0, open.index + open[0].length); after = clean.slice(close); }
  else {
    const h = clean.search(/<\/header>/i); const f = clean.search(/<footer\b/i);
    if (h < 0 || f < 0 || f < h) return null;
    before = clean.slice(0, h + '</header>'.length); after = clean.slice(f);
  }
  const hasBase = /<base\b/i.test(before);
  return `${hasBase ? '' : before.replace(/<head([^>]*)>/i, `<head$1><base href="${esc(url)}">`)}${hasBase ? before : ''}<style>${LAYOUT_CSS}</style>${body}${after}`;
}

// The full document for a draft, in the site's own design (its stylesheets, fonts and colours), or null when there is nothing to draw.
export async function draftPreviewFor(site, draft, deps = {}) {
  const converted = await convertedLandingPreview(site, draft, { fetchImpl: deps.fetchImpl || publicFetch });
  if (converted) return converted;
  const kit = designKitFor(site);
  const html = renderDraft(draft, kit);
  if (!html) return null;
  const shell = await siteShellPreview(site, draft, kit, { fetchImpl: deps.fetchImpl || publicFetch, render: deps.render });
  if (shell) return shell;
  const { origin, hrefs } = await getSiteStylesheets(site, deps.fetchImpl);
  const head = `<!doctype html><meta charset="utf-8">${origin ? `<base href="${esc(origin)}/">` : ''}${hrefs.slice(0, 4).map((h) => `<link rel="stylesheet" href="${esc(h)}">`).join('')}<style>${LAYOUT_CSS}</style>`;
  return head + html;
}
