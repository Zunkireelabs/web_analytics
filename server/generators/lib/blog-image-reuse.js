// WHEN A PHOTO MAY BE REUSED (owner, 2026-12-07). The search skips every Pexels photo the site already uses, so a site with many posts on a narrow subject
// (Superrank: AI search, Zennly: salon and spa software) runs out of NEW relevant photos and every post is refused "No relevant real image was found" (122 stuck
// blog-image items, and blogs held for it). Only Chayce Properties keeps unique photos; every other client may reuse a photo it already used. Reuse changes
// nothing else: the SAME relevance bar still applies (a wrong photo is still worse than none), so a post with no relevant photo at all is still refused.
// Per site: `newContentTargets['blog-outline'].uniquePhotos = true`, or BLOG_IMAGE_UNIQUE_SITES (comma separated site ids, default 8864 = Chayce).
import { searchImage } from './pexels-client.js';

export function uniquePhotoSites(env = process.env) {
  return new Set(String(env.BLOG_IMAGE_UNIQUE_SITES ?? '8864').split(',').map((s) => Number(s.trim())).filter(Number.isFinite));
}

export function photoReuseAllowed(site, env = process.env) {
  if (site?.url_file_map?.newContentTargets?.['blog-outline']?.uniquePhotos === true) return false;
  return !uniquePhotoSites(env).has(Number(site?.id));
}

/**
 * searchImage, then (only for a site that may reuse, and only when something was excluded) the same search with nothing excluded.
 * `search` is injectable for tests.
 */
export async function searchImageAllowingReuse(queries, { site, excludePhotoIds, perPage, search = searchImage, env = process.env } = {}) {
  const first = await search(queries, { excludePhotoIds, perPage });
  if (first || !photoReuseAllowed(site, env) || !excludePhotoIds?.size) return first;
  return search(queries, { perPage });
}
