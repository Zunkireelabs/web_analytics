import { getRepoTree } from '../../github/client.js';

// REFERENCED-ASSET GATE. Runs in pushDraftBranch, the one function every client's push goes through, before anything is written.
//
// A post that names a local image (front matter `featuredImage: "/assets/images/blog/x.svg"`) must not be pushed unless that file is in the repo or in the same change.
// zunkireelabs-web, 2026-12-07: two new posts were pushed pointing at cover SVGs that were never committed, so the blog listing showed broken pictures on the dev
// site; the generated text had passed every other check because none of them look at what the text points to.
//
// Remote URLs (https://...) cannot be judged without a network call and are left alone, exactly as agents/blog-image.js does. A repo tree GitHub reports as truncated
// cannot prove a file is absent, and a failed tree read must not stall every client's push, so both let the push through (and say so in the log).

const IMAGE_KEYS = ['featuredImage', 'image', 'heroImage', 'thumbnail'];
const IMAGE_EXT = /\.(svg|png|jpe?g|webp|gif|avif)(\?.*)?$/i;
const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---/;
const TEXT_PAGE = /\.(md|markdown|mdx|njk|html|astro)$/i;

/** Pure. The local image paths a file's front matter points at (leading "/", an image extension, not a remote or protocol-relative URL). */
export function localImageRefs(path, content) {
  if (!TEXT_PAGE.test(String(path || '')) || typeof content !== 'string') return [];
  const m = FRONT_MATTER.exec(content);
  if (!m) return [];
  const refs = [];
  for (const key of IMAGE_KEYS) {
    const line = new RegExp(`^${key}\\s*:\\s*(.*?)\\s*$`, 'm').exec(m[1]);
    if (!line) continue;
    const quoted = /^"((?:[^"\\]|\\.)*)"/.exec(line[1]) || /^'((?:[^']|'')*)'/.exec(line[1]);
    const value = (quoted ? quoted[1] : line[1].replace(/\s+#.*$/, '')).trim();
    if (value.startsWith('/') && !value.startsWith('//') && IMAGE_EXT.test(value)) refs.push(value.split('?')[0]);
  }
  return refs;
}

/** Pure. Whether the local path is one of the repo files (same match as the blog-image agent: exact, or under any directory such as src/ or public/). */
export function assetInTree(url, treeFiles) {
  const trimmed = String(url).replace(/^\//, '');
  return treeFiles.some((f) => f === trimmed || f.endsWith(`/${trimmed}`));
}

/**
 * @param files    [{ path, content, delete? }] about to be committed
 * @param opts.ref the branch the files land on (the batch branch if it exists, else the default branch)
 * @param opts.pending paths already staged in this run's batch but not committed yet
 * @param opts.getTree injected for tests: async (site, ref) => ({ files, truncated })
 */
export async function validateReferencedAssets(site, files, { ref, pending = [], getTree = getRepoTree } = {}) {
  const wanted = [];
  for (const f of files || []) {
    if (f?.delete) continue;
    for (const url of localImageRefs(f.path, f.content)) wanted.push({ page: f.path, url });
  }
  if (!wanted.length) return { ok: true };
  const inChange = [...(files || []).filter((f) => !f?.delete).map((f) => f.path), ...pending];
  const unresolved = wanted.filter((w) => !assetInTree(w.url, inChange));
  if (!unresolved.length) return { ok: true };
  let tree;
  try { tree = await getTree(site, ref); } catch (err) {
    console.error(`[referenced-asset-gate] could not read ${ref} for site ${site?.id}: ${err.message}`);
    return { ok: true };
  }
  if (tree.truncated) return { ok: true };
  const missing = unresolved.filter((w) => !assetInTree(w.url, tree.files));
  if (!missing.length) return { ok: true };
  const list = missing.slice(0, 5).map((w) => `${w.page} points at ${w.url}`).join('; ');
  return {
    ok: false,
    reason: 'referenced-asset-missing',
    error: `Nothing was pushed: ${list}${missing.length > 5 ? ` (and ${missing.length - 5} more)` : ''}, and that image is neither in the repository nor part of this change, so the page would show a broken picture.`,
    missing,
  };
}
