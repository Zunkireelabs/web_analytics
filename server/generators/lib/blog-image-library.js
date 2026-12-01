import { getRepoTree, getFileContent, defaultBranchName } from '../../github/client.js';
import { query } from '../../db.js';
import { extractImageUrl, listPostPaths } from './blog-frontmatter.js';

// A site that keeps its own blog images (Zennly: product shots already in its repo) opts in with
//   newContentTargets['blog-outline'] = { featuredImage: 'library', imageLibrary: [{ url, alt }, ...] }
// The generator then picks from that list and never searches Pexels. Per site on purpose.

const PENDING = ['draft', 'submitted_for_approval', 'approved', 'branch_pushed', 'pr_opened'];

export function libraryModeFor(target) {
  return target?.featuredImage === 'library';
}

export function libraryImagesFor(target) {
  if (!libraryModeFor(target) || !Array.isArray(target.imageLibrary)) return [];
  return target.imageLibrary
    .map((i) => (typeof i === 'string' ? { url: i, alt: '' } : i))
    .filter((i) => i && typeof i.url === 'string' && i.url.startsWith('/'));
}

// Least-used image first, list order breaks ties. `used` is a Map url -> count.
export function pickLibraryImage(library, used = new Map()) {
  if (!library.length) return null;
  const best = library.reduce((a, b) => ((used.get(b.url) || 0) < (used.get(a.url) || 0) ? b : a));
  return { url: best.url, alt: best.alt || '', photographer: null };
}

// How often each library image is already used: posts on the default branch plus this site's not-yet-merged blog drafts.
export async function libraryUsage(site, library) {
  const counts = new Map();
  const bump = (u) => { if (u && library.some((l) => l.url === u)) counts.set(u, (counts.get(u) || 0) + 1); };
  const target = site?.url_file_map?.newContentTargets?.['blog-outline'];
  try {
    if (target?.dir) {
      const ref = defaultBranchName(site);
      const { files } = await getRepoTree(site, ref);
      for (const filePath of listPostPaths(files, target)) {
        // eslint-disable-next-line no-await-in-loop
        const file = await getFileContent(site, filePath, ref);
        const raw = typeof file === 'string' ? file : file?.content;
        if (raw) bump(extractImageUrl(raw));
      }
    }
  } catch (err) {
    console.error(`[blog-image-library] repo scan failed for site ${site?.id}, usage is partial:`, err.message);
  }
  try {
    if (site?.id) {
      const { rows } = await query(
        `SELECT content->'featuredImage'->>'url' AS u FROM drafts
          WHERE site_id = $1 AND action_type = 'blog-outline' AND status = ANY($2) AND content->'featuredImage'->>'url' IS NOT NULL`,
        [site.id, PENDING],
      );
      for (const r of rows) bump(r.u);
    }
  } catch (err) {
    console.error(`[blog-image-library] pending-draft scan failed for site ${site?.id}:`, err.message);
  }
  return counts;
}
