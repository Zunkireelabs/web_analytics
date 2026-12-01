// Remedies the worker can apply ITSELF for a repeated refusal, once a person has switched SELF_REPAIR_ACT=on (index.js actOnFindings; default off).
// Each one changes ONE whitelisted key of ONE project's blog target, atomically in SQL (never "replace the map with a snapshot"), only when the project's own
// evidence supports it, and returns before/after so the change can be reviewed and undone. Nothing here invents a fact: a domain is trusted only if the
// project's own live posts already cite it, and a cover-less project is never switched off images.
import { coverConfigFor } from '../../generators/lib/gradient-cover.js';

const BLOG = `'{newContentTargets,blog-outline}'`;
const bump = `jsonb_build_object('_rev', coalesce((url_file_map->>'_rev')::int, 0) + 1)`;

/** Pure. Hostname without www, or null. */
export function hostOf(url) {
  try { return new URL(String(url)).hostname.toLowerCase().replace(/^www\./, '') || null; } catch { return null; }
}

/** Pure. Domains that at least `minPosts` DIFFERENT live posts of the project already cite in their sources, minus the project's own domain. */
export function domainsCitedByOwnPosts(posts, { ownDomain = '', minPosts = 2 } = {}) {
  const own = String(ownDomain).toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '');
  const seen = new Map();
  for (const raw of posts) {
    const block = /(?:^|\n)sources:\s*\n((?:\s+.*\n?)+)/i.exec(raw || '')?.[1] || '';
    const urls = [...block.matchAll(/https?:\/\/[^\s"')\]]+/g)].map((m) => hostOf(m[0])).filter(Boolean);
    for (const d of new Set(urls)) if (d !== own && !d.endsWith(`.${own}`)) seen.set(d, (seen.get(d) || 0) + 1);
  }
  return [...seen].filter(([, n]) => n >= minPosts).map(([d]) => d).sort();
}

/** Pure. Is "no image found" a refusal this project can end by itself? Only when its posts already carry their own cover. */
export const canUseOwnCover = (site) => Boolean(coverConfigFor(site));

export const REMEDY_ACTIONS = {
  // Image refusals: the site has its own gradient cover, so a stock photo is never needed.
  'set-blog-featured-image-none': async (siteId, deps) => {
    const { rows: [site] } = await deps.query(`SELECT id, url_file_map FROM sites WHERE id = $1`, [siteId]);
    if (!site || !canUseOwnCover(site)) return { applied: false, reason: 'no-own-cover' };
    const { rows } = await deps.query(
      `UPDATE sites SET url_file_map = jsonb_set(url_file_map, '{newContentTargets,blog-outline,featuredImage}', '"none"') || ${bump}
        WHERE id = $1 AND (url_file_map #>> '{newContentTargets,blog-outline,featuredImage}') IS DISTINCT FROM 'none' RETURNING id`, [siteId]);
    return { applied: rows.length > 0, key: 'featuredImage', before: site.url_file_map?.newContentTargets?.['blog-outline']?.featuredImage ?? null, after: 'none' };
  },
  // Source refusals: trust the authorities the project's own live posts already cite (read through the project's own repo access).
  'add-trusted-source-domains': async (siteId, deps) => {
    const { rows: [site] } = await deps.query(`SELECT id, website_domain, url_file_map FROM sites WHERE id = $1`, [siteId]);
    const target = site?.url_file_map?.newContentTargets?.['blog-outline'];
    if (!target?.dir) return { applied: false, reason: 'no-blog-target' };
    const posts = await (deps.readOwnPosts || defaultReadOwnPosts)(site, target);
    const found = domainsCitedByOwnPosts(posts, { ownDomain: site.website_domain });
    const have = new Set((target.trustedSourceDomains || []).map((d) => String(d).toLowerCase()));
    const add = found.filter((d) => !have.has(d));
    if (!found.length) return { applied: false, reason: 'no-evidence', postsRead: posts.length };
    if (!add.length) return { applied: false, reason: 'already-trusted' };
    await deps.query(
      `UPDATE sites SET url_file_map = jsonb_set(url_file_map, '{newContentTargets,blog-outline,trustedSourceDomains}', $2::jsonb) || ${bump} WHERE id = $1`,
      [siteId, JSON.stringify([...(target.trustedSourceDomains || []), ...add])]);
    return { applied: true, key: 'trustedSourceDomains', before: target.trustedSourceDomains || [], added: add };
  },
};

async function defaultReadOwnPosts(site, target) {
  const gh = await import('../../github/client.js');
  const { listPostPaths } = await import('../../generators/lib/blog-frontmatter.js');
  const ref = gh.defaultBranchName(site);
  const { files } = await gh.getRepoTree(site, ref);
  const out = [];
  for (const p of listPostPaths(files, target).slice(0, 40)) {
    const f = await gh.getFileContent(site, p, ref);
    out.push(typeof f === 'string' ? f : f?.content || '');
  }
  return out;
}
