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

const LAYOUT_DIRS = ['_includes', '_layouts', 'layouts', 'includes'];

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

/**
 * The page's layout proven to output the page body (see the top of this file). Never throws: a failed read is null, never false.
 * `fetchFile` is injectable for tests.
 */
export async function layoutSlotsContent(site, pageContent, pageFilePath, { fetchFile = getFileContent, ref = defaultBranchName(site) } = {}) {
  const layout = frontMatterLayout(pageContent);
  if (!layout) return null;
  for (const path of layoutCandidatePaths(pageFilePath, layout)) {
    let file = null;
    try { file = await fetchFile(site, path, ref); } catch { file = null; }
    if (file?.content != null) return layoutOutputsContent(file.content);
  }
  return null;
}
