// Plans the removal of blog posts that are not around a topics-only client's subjects (agents/lib/client-topics.js decides WHICH; this decides exactly
// WHAT to take out of the repo, and refuses anything it cannot take out cleanly). Pure: every repo read goes through the `io` argument, so it is tested
// without GitHub and nothing here can write.
//
// For an Eleventy blog like MOBILISE's, one post is four pieces:
//   the post            <dir>/<slug>/<filename>                       (newContentTargets['blog-outline'].dir / filename)
//   its head include    <headDir>/heads/blog-<slug>-index.njk         (the post's own front matter `headInclude`, when readable)
//   its cover           <cover.dir>/<slug>.svg                        (only when the site has a cover config)
//   its listing card    one <a ... class="blog-card"> in the listing page (newContentTargets['blog-outline'].listingPage)
//
// A post is NOT removed when another post that stays still links to it (a related-posts card, an inline link): removing it would leave a dead link on a page
// the client keeps. It is reported as skipped, with the pages that link to it, and left for a person.

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const trimSlashes = (s) => String(s || '').replace(/^\/+|\/+$/g, '');

/** Pure. The repo paths that make up one post, from the site's own blog config. null when the config cannot say where posts live. */
export function removalPaths(site, slug, { headInclude = null } = {}) {
  const t = site?.url_file_map?.newContentTargets?.['blog-outline'];
  const safe = String(slug || '').trim();
  if (!t?.dir || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(safe)) return null;
  const dir = trimSlashes(t.dir);
  const filename = t.filename || 'index.njk';
  const headDir = t.headDir ? trimSlashes(t.headDir) : null;
  const head = headInclude
    ? (headDir ? `${headDir}/${trimSlashes(headInclude)}` : null)
    : (headDir ? `${headDir}/heads/blog-${safe}-index.njk` : null);
  const coverDir = t.cover?.dir ? trimSlashes(t.cover.dir) : null;
  return {
    post: `${dir}/${safe}/${filename}`,
    head,
    cover: coverDir ? `${coverDir}/${safe}.svg` : null,
    listing: t.listingPage ? trimSlashes(t.listingPage) : null,
  };
}

/** Pure. Takes the one card for `slug` out of the listing page. { html, removed } where removed is false unless EXACTLY one card matched. */
export function removeCardFromListing(html, slug) {
  const card = new RegExp(`[ \\t]*<a\\b[^>]*href="(?:\\.\\./|/blog/)${esc(slug)}/?"[^>]*class="[^"]*\\bblog-card\\b[^"]*"[^>]*>[\\s\\S]*?</a>[ \\t]*\\r?\\n?`, 'g');
  const cardAlt = new RegExp(`[ \\t]*<a\\b[^>]*class="[^"]*\\bblog-card\\b[^"]*"[^>]*href="(?:\\.\\./|/blog/)${esc(slug)}/?"[^>]*>[\\s\\S]*?</a>[ \\t]*\\r?\\n?`, 'g');
  const matches = [...String(html || '').matchAll(card), ...String(html || '').matchAll(cardAlt)];
  if (matches.length !== 1) return { html: String(html || ''), removed: false, matches: matches.length };
  const re = matches[0][0];
  return { html: String(html).replace(re, ''), removed: true, matches: 1 };
}

/** Pure. Does this page link to the post? (its URL in an href or src, either relative or absolute) */
export function linksToPost(content, slug) {
  return new RegExp(`(?:href|src|content)\\s*=\\s*["'][^"']*(?:/blog/|\\.\\./|/)${esc(slug)}/?["'#?]`, 'i').test(String(content || ''));
}

/**
 * The files to change so that `slugs` are gone. `io` = { readFile(path) -> string|null, listFiles() -> string[] }.
 * Returns { files, removed, skipped }: files are { path, delete: true } or { path, content }, every one flagged allowRemoval so the push gates
 * know this is the deliberate removal and not a stray loss; removed = slugs fully planned; skipped = [{ slug, reason, detail }].
 */
export async function planRemoval(site, slugs, io) {
  const wanted = [...new Set((slugs || []).map((s) => String(s || '').trim()).filter(Boolean))];
  const out = { files: [], removed: [], skipped: [] };
  if (!wanted.length) return out;
  const first = removalPaths(site, wanted[0]);
  if (!first) return { ...out, skipped: wanted.map((slug) => ({ slug, reason: 'no-blog-config', detail: 'the site has no blog directory configured' })) };
  if (!first.listing) return { ...out, skipped: wanted.map((slug) => ({ slug, reason: 'no-listing-page', detail: 'the site config does not say which page lists the posts' })) };

  const all = await io.listFiles();
  const t = site.url_file_map.newContentTargets['blog-outline'];
  const dir = trimSlashes(t.dir); const filename = t.filename || 'index.njk';
  const isPost = (p) => p.startsWith(`${dir}/`) && p.endsWith(`/${filename}`) && p.split('/').length === dir.split('/').length + 2;
  const posts = all.filter(isPost);
  let listing = await io.readFile(first.listing);
  if (listing == null) return { ...out, skipped: wanted.map((slug) => ({ slug, reason: 'listing-unreadable', detail: first.listing })) };

  const plans = [];
  for (const slug of wanted) {
    const post = removalPaths(site, slug).post;
    const body = await io.readFile(post);
    if (body == null) { out.skipped.push({ slug, reason: 'already-gone', detail: post }); continue; }
    const headInclude = /["']?headInclude["']?\s*:\s*["']([^"']+)["']/.exec(body.slice(0, 2000))?.[1] || null;
    plans.push({ slug, paths: removalPaths(site, slug, { headInclude }), post });
  }
  const goingPaths = new Set(plans.map((p) => p.post));

  // Which kept posts link to a post that is going?
  const keep = posts.filter((p) => !goingPaths.has(p) && p !== first.listing); // the listing page links to every post by design: its cards are handled below
  const keptBodies = new Map();
  for (const p of keep) keptBodies.set(p, (await io.readFile(p)) || '');

  for (const plan of plans) {
    const linkedFrom = keep.filter((p) => linksToPost(keptBodies.get(p), plan.slug));
    // A kept post that is itself about to go does not count (it is not in `keep`).
    if (linkedFrom.length) { out.skipped.push({ slug: plan.slug, reason: 'linked-from-kept-posts', detail: linkedFrom.slice(0, 5).join(', ') }); continue; }
    const card = removeCardFromListing(listing, plan.slug);
    if (card.matches > 1) { out.skipped.push({ slug: plan.slug, reason: 'listing-card-ambiguous', detail: `${card.matches} cards match` }); continue; }
    listing = card.html; // 0 matches: the post was never listed, which is fine; the files still go
    out.files.push({ path: plan.post, delete: true, allowRemoval: true });
    for (const extra of [plan.paths.head, plan.paths.cover]) {
      if (extra && await io.readFile(extra) != null) out.files.push({ path: extra, delete: true, allowRemoval: true });
    }
    out.removed.push(plan.slug);
  }
  if (out.removed.length) out.files.push({ path: first.listing, content: listing, allowRemoval: true });
  return out;
}
