// Which JSON blog posts of a site can be EDITED, found from the site's own blog settings (no per-page url_file_map entry needed).
// A site whose blog is one JSON file per post (Zennly: src/content/business-blog/<slug>.json) declares where posts live and what address they serve at
// (newContentTargets['blog-outline'] and sitePolicy.audiences[].blogTarget: { dir, extension: '.json', urlPattern: '/businesses/blog/{slug}' }).
// The same declaration that lets us CREATE a post tells us which file an existing post address belongs to. Pure; imports nothing so url-file-map.js can use it.
export const JSON_EDIT_ACTIONS = ['meta-title', 'faq', 'expand-content', 'qa-content', 'internal-links'];
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function targetsOf(site) {
  const map = site?.url_file_map || {};
  const base = map.newContentTargets?.['blog-outline'] || null;
  const out = [];
  for (const a of map.sitePolicy?.audiences || []) if (a?.blogTarget && typeof a.blogTarget === 'object') out.push({ ...(base || {}), ...a.blogTarget });
  if (base) out.push(base);
  const seen = new Set();
  return out.filter((t) => String(t.extension || '').toLowerCase() === '.json' && !t.holdReason && !t.filename && t.mode !== 'clone-sibling'
    && t.dir && typeof t.urlPattern === 'string' && t.urlPattern.includes('{slug}') && !seen.has(`${t.dir}|${t.urlPattern}`) && seen.add(`${t.dir}|${t.urlPattern}`));
}

/** @returns {{id:'json-post-edit', slug:string, filePath:string, dir:string, urlPattern:string} | null} */
export function jsonPostConfigFor(site, pageUrl) {
  let path; try { path = new URL(pageUrl).pathname; } catch { path = typeof pageUrl === 'string' && pageUrl.startsWith('/') ? pageUrl.split(/[?#]/)[0] : null; }
  if (!path) return null;
  path = path.length > 1 ? path.replace(/\/+$/, '') : path;
  for (const t of targetsOf(site)) {
    const pat = t.urlPattern.replace(/\/+$/, '');
    const m = new RegExp(`^${escRe(pat).replace(escRe('{slug}'), '([a-z0-9][a-z0-9-]*)')}$`, 'i').exec(path);
    if (m) return { id: 'json-post-edit', slug: m[1], dir: t.dir, urlPattern: t.urlPattern, filePath: `${t.dir.replace(/\/+$/, '')}/${m[1]}.json` };
  }
  return null;
}
