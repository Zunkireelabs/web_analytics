// Does the layout a page declares OUTPUT the page's own body?
//
// An Eleventy/Jekyll page can be nothing but front-matter data (hero, intro, points) with an empty body: the layout renders the data and, somewhere
// in its markup, `{{ content }}`, the slot where the body goes. That slot is part of the EXISTING design. Writing into it changes no template, no
// class, no section order; it is the same place a person would put hand-written content. Chayce's v2-page.njk is the real case: `{{ content | safe }}`
// sits between the stories and the tips/local/FAQ/CTA sections, so a body block lands above the FAQ and CTA.
//
// This reads that evidence and nothing else. true  = the layout file was found and outputs the body.
//                                            false = the layout file was found and does NOT (the page really has no body slot: a template change).
//                                            null  = the layout file could not be read; nothing is proven either way.

import { getFileContent, defaultBranchName } from '../../github/client.js';

const LAYOUT_DIRS = ['_includes', '_includes/layouts', '_layouts', 'layouts', 'includes'];

/** Pure. The `layout:` value of a page's front matter, or null. A layout of `false`/`null`/`none` means no layout. */
export function frontMatterLayout(fileContent) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(fileContent || ''));
  if (!fm) return null;
  const m = /^layout\s*:\s*["']?([^"'\s#]+)["']?/m.exec(fm[1]);
  if (!m || /^(false|null|none|~)$/i.test(m[1])) return null;
  return m[1];
}

/** Pure. Repo paths a layout name could live at, nearest first: next to the page's own folders, then the repo root. */
export function layoutCandidatePaths(pageFilePath, layoutName) {
  const name = String(layoutName || '').replace(/^\/+/, '');
  if (!name || name.includes('..')) return [];
  const dirs = String(pageFilePath || '').split('/').slice(0, -1);
  const prefixes = [];
  for (let i = dirs.length; i >= 0; i--) prefixes.push(dirs.slice(0, i).join('/'));
  const out = [];
  for (const prefix of prefixes) {
    for (const d of LAYOUT_DIRS) {
      for (const n of /\.\w+$/.test(name) ? [name] : [name, `${name}.njk`, `${name}.html`, `${name}.liquid`]) out.push(`${prefix ? `${prefix}/` : ''}${d}/${n}`);
    }
  }
  return out;
}

/** Pure. True when the layout source prints the page body: `{{ content }}`, `{{ content | safe }}`, `{{ layoutContent }}`, `{{{ content }}}`. Template comments do not count. */
export function layoutOutputsContent(layoutSource) {
  const src = String(layoutSource || '').replace(/{#[\s\S]*?#}|{%-?\s*comment\s*-?%}[\s\S]*?{%-?\s*endcomment\s*-?%}|<!--[\s\S]*?-->/g, ' ');
  return /\{\{\{?-?\s*(?:content|layoutContent)\s*(?:\|[^}]*)?-?\}\}\}?/.test(src);
}

// ASTRO. A page is `<Layout ...>children</Layout>`; the layout prints the children where it has a `<slot />`. The page body is proven only for the plain shape: the
// page's whole template is ONE root component imported by a relative path, and that layout has exactly one unnamed `<slot />`, inside <main>/<article>, outside
// header/nav/footer and outside any `{expression}`. Anything else (a nested layout, an alias import, a conditional slot, two slots) is null: nothing is proven.

import { posix } from 'node:path';
import * as cheerio from 'cheerio';

/** Pure. The root component of an Astro page and the relative `.astro` file it is imported from, or null. */
export function astroRootLayout(pageContent) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*\r?\n/.exec(String(pageContent || ''));
  if (!fm) return null;
  const template = String(pageContent).slice(fm[0].length).replace(/<!--[\s\S]*?-->/g, '');
  const root = /^\s*<([A-Z]\w*)\b/.exec(template);
  const imp = root && new RegExp(`import\\s+${root[1]}\\s+from\\s+['"](\\.{1,2}/[^'"]+\\.astro)['"]`).exec(fm[1]);
  return imp ? { name: root[1], spec: imp[1] } : null;
}

/** Pure. true = one unnamed slot in a main/article body; false = no unnamed slot at all (the layout never prints children); null = present but not provably safe. */
export function astroLayoutSlotsBody(layoutSource) {
  const src = String(layoutSource || '').replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*\r?\n/, '').replace(/<!--[\s\S]*?-->/g, '');
  if (/Astro\.slots\.render\(\s*['"]default['"]/.test(String(layoutSource || ''))) return null; // children are rendered to a string and printed elsewhere: where they land is not provable here
  const defaults = [...src.matchAll(/<slot\b([^>]*)>/g)].filter((m) => !/\bname\s*=/.test(m[1]));
  if (!defaults.length) return false;
  if (defaults.length > 1) return null;
  const before = src.slice(0, defaults[0].index);
  if ((before.match(/\{/g) || []).length !== (before.match(/\}/g) || []).length) return null; // inside an expression: conditional or looped
  const $ = cheerio.load(src);
  const slot = $('slot').not('[name]').first();
  if (!slot.closest('main, article').length || slot.closest('header, nav, footer, aside, template').length) return null;
  return true;
}

/**
 * The page's layout proven to output the page body (see the top of this file). Never throws: a failed read is null, never false.
 * `fetchFile` is injectable for tests.
 */
export async function layoutSlotsContent(site, pageContent, pageFilePath, { fetchFile = getFileContent, ref = defaultBranchName(site) } = {}) {
  if (/\.astro$/i.test(pageFilePath || '')) {
    const root = astroRootLayout(pageContent);
    if (!root) return null;
    let file = null;
    try { file = await fetchFile(site, posix.normalize(posix.join(posix.dirname(pageFilePath), root.spec)), ref); } catch { file = null; }
    return file?.content != null ? astroLayoutSlotsBody(file.content) : null;
  }
  const source = await layoutSourceFor(site, pageContent, pageFilePath, { fetchFile, ref });
  return source == null ? null : layoutOutputsContent(source);
}

/** The source of the layout a page names in its front matter, or null when it names none or it cannot be read. Never throws. */
export async function layoutSourceFor(site, pageContent, pageFilePath, { fetchFile = getFileContent, ref = defaultBranchName(site) } = {}) {
  const layout = frontMatterLayout(pageContent);
  if (!layout) return null;
  for (const path of layoutCandidatePaths(pageFilePath, layout)) {
    let file = null;
    try { file = await fetchFile(site, path, ref); } catch { file = null; }
    if (file?.content != null) return file.content;
  }
  return null;
}

/** Pure. The HTML file an Astro page prints as its whole body (`import body from '../x.html?raw'` + `<Fragment set:html={body} />`), as a repo path; null when it does not have exactly one. */
export function importedBodyPath(pageContent, pageFilePath) {
  if (!/\.astro$/i.test(pageFilePath || '')) return null;
  const src = String(pageContent || '');
  const used = [...src.matchAll(/^import\s+(\w+)\s+from\s+['"](\.{1,2}\/[^'"]+\.html)\?raw['"]/gm)].filter((m) => new RegExp(`<Fragment\\s+set:html=\\{\\s*${m[1]}\\s*\\}`).test(src));
  if (used.length !== 1) return null;
  const path = posix.normalize(posix.join(posix.dirname(pageFilePath), used[0][2]));
  return path.startsWith('..') ? null : path;
}

/**
 * Pure. The front-matter keys a layout prints inside <title>: `{{ seoTitle or title | safe }}` -> ['seoTitle', 'title']. Dotted names (site.name), filters and
 * template comments are ignored. null when the layout has no <title> (it may be in a parent layout).
 */
export function layoutTitleKeys(layoutSource) {
  const src = String(layoutSource || '').replace(/{#[\s\S]*?#}|<!--[\s\S]*?-->/g, ' ');
  const t = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(src);
  if (!t) return null;
  const keys = [];
  for (const m of t[1].matchAll(/\{\{-?\s*([\s\S]*?)\s*-?\}\}/g)) {
    for (const part of m[1].split('|')[0].replace(/[()]/g, ' ').split(/\s+or\s+|\|\|/)) { const k = part.trim(); if (/^[A-Za-z_]\w*$/.test(k) && !keys.includes(k)) keys.push(k); }
  }
  return keys;
}

/** The layout a page gets from its folder's data file (Eleventy: src/blog/blog.json), nearest folder first, when its own front matter names none. */
// shortcut: JSON data files only, add .11tydata.js when a client's site sets its layout there
async function folderLayout(site, pageFilePath, fetchFile, ref) {
  const dirs = String(pageFilePath || '').split('/').slice(0, -1);
  for (let i = dirs.length; i > 0; i--) {
    for (const ext of ['11tydata.json', 'json']) {
      const file = await fetchFile(site, `${dirs.slice(0, i).join('/')}/${dirs[i - 1]}.${ext}`, ref).catch(() => null);
      try { const { layout } = JSON.parse(file?.content || '{}'); if (typeof layout === 'string' && layout) return layout; } catch { /* not a data file */ }
    }
  }
  return null;
}

/**
 * The layout file that prints the page's <title>, as { path, content, keys } (layoutTitleKeys), following each layout's own `layout:` up to 4 levels
 * (blog-post.njk -> base.njk). Never throws: a layout that cannot be read is null, nothing proven.
 */
export async function titleLayoutFor(site, pageContent, pageFilePath, { fetchFile = getFileContent, ref = defaultBranchName(site) } = {}) {
  const read = async (...a) => fetchFile(...a);
  let content = pageContent; let from = pageFilePath;
  for (let depth = 0; depth < 4; depth++) {
    const ownFm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(content || ''))?.[1];
    const layout = frontMatterLayout(content)
      || (depth === 0 && ownFm !== undefined && !/^layout\s*:/m.test(ownFm) ? await folderLayout(site, pageFilePath, read, ref) : null);
    if (!layout) return null;
    let file = null; let at = null;
    for (const path of layoutCandidatePaths(from, layout)) {
      try { file = await fetchFile(site, path, ref); } catch { file = null; }
      if (file?.content != null) { at = path; break; }
    }
    if (file?.content == null) return null;
    const keys = layoutTitleKeys(file.content);
    if (keys) return { path: at, content: file.content, keys };
    content = file.content; from = at;
  }
  return null;
}

/** The front-matter keys that layout prints in <title>, or null. */
export const layoutTitleKeysFor = async (...args) => (await titleLayoutFor(...args))?.keys ?? null;
