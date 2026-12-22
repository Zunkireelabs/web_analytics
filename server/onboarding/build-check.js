import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { compareBuilds, hasBuildOutput, collectPages } from '../implementers/lib/site-diff.js';
import { screenshots } from '../implementers/lib/site-screenshots.js';

// Onboarding's TEST + VALIDATE for a local checkout: builds the site twice in throwaway copies (as it is, and with every probe edit
// applied), then checks with the platform's existing tools that each probe really shows on its page (site-diff.compareBuilds for
// "nothing else changed", site-screenshots for desktop/tablet/mobile rendering). The client's own checkout is never written.

const OUTPUT_DIRS = ['_site', 'dist', 'out', 'build', 'public'];
const COPY_EXCLUDES = ['node_modules', '.git', '_site', 'dist', '.next', '.astro', 'out', '.cache'];

// The project a file belongs to: the nearest folder (up to the repo root) whose package.json has a build script.
function buildRootOf(repoDir, file) {
  for (let d = dirname(file); ; d = dirname(d)) {
    const pkg = join(repoDir, d === '.' ? '' : d, 'package.json');
    if (existsSync(pkg)) { try { if (JSON.parse(readFileSync(pkg, 'utf8')).scripts?.build) return d === '.' ? '' : d; } catch { /* not a project */ } }
    if (d === '.' || d === '/' || d === '') return null;
  }
}

function run(cmd, args, cwd, timeout) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout, maxBuffer: 256 << 20, env: { ...process.env, CI: '1' } });
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.slice(-2500), error: r.error?.message };
}

// A page whose only difference is inside its links, with as many links as before, is a site's own related-posts block choosing again after a title
// changed (Zunkiree ranks every post against every other, so one new title moves links on posts nobody edited). Anything outside a link is not.
export function onlyLinksDiffer(before, after) {
  const links = (h) => (h.match(/<a\b/g) || []).length;
  const rest = (h) => h.replace(/<a\b[\s\S]*?<\/a>/g, '<a/>').replace(/\s+/g, ' ');
  return links(before) === links(after) && rest(before) === rest(after);
}

export function localBuildCheck({ workRoot, screenshotsOn = true, timeoutMs = 10 * 60 * 1000, origin = 'https://example.com', keep = false } = {}) {
  return async (repoDir, probes) => {
    const result = { projects: [], missing: [], relinked: [], unintended: [], introduced: [], skipped: [], verified: 0 };
    const groups = new Map();
    const seenFiles = new Set();
    for (const p of probes) {
      if (!p.file || !p.route) continue;
      // Each probe was computed against the original file; a second probe on the same file would overwrite the first.
      if (seenFiles.has(p.file)) { result.skipped.push({ file: p.file, route: p.route, reason: 'another probe already edits this file in the build' }); continue; }
      seenFiles.add(p.file);
      const root = buildRootOf(repoDir, p.file);
      if (root === null) { result.skipped.push({ file: p.file, reason: 'no package.json with a build script above this file' }); continue; }
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(p);
    }
    for (const [root, ps] of groups) {
      const pkg = JSON.parse(readFileSync(join(repoDir, root, 'package.json'), 'utf8'));
      // A server-rendered Next.js build has no folder of HTML to compare; only a static export does.
      if (/\bnext build\b/.test(pkg.scripts.build) && !/output\s*:\s*['"]export['"]/.test(['next.config.js', 'next.config.mjs', 'next.config.ts'].map((f) => { try { return readFileSync(join(repoDir, root, f), 'utf8'); } catch { return ''; } }).join(''))) {
        result.skipped.push({ project: root || '(root)', reason: 'Next.js server build (not a static export): no HTML folder to compare; probes were verified at source level only' });
        continue;
      }
      const work = join(workRoot, `${Date.now().toString(36)}-${(root || 'root').replace(/\W+/g, '_')}`);
      const dirs = { base: join(work, 'base'), cand: join(work, 'cand') };
      const project = { project: root || '(root)', work, builds: {} };
      // Two full copies of a repo are gigabytes: removed when the project is checked (screenshots stay), unless `keep`.
      const dropCopies = () => { if (!keep) for (const d of Object.values(dirs)) rmSync(d, { recursive: true, force: true }); };
      try {
        for (const [k, d] of Object.entries(dirs)) {
          mkdirSync(d, { recursive: true });
          const copy = run('rsync', ['-a', ...COPY_EXCLUDES.flatMap((e) => ['--exclude', e]), `${repoDir}/`, `${d}/`], repoDir, timeoutMs);
          if (!copy.ok) throw new Error(`copy failed: ${copy.out || copy.error}`);
          for (const nm of new Set([root, ''])) { const src = join(repoDir, nm, 'node_modules'); if (existsSync(src) && !existsSync(join(d, nm, 'node_modules'))) symlinkSync(src, join(d, nm, 'node_modules')); }
          if (k === 'cand') for (const p of ps) writeFileSync(join(d, p.file), p.newContent);
          const b = run('npm', ['run', 'build', '--silent'], join(d, root), timeoutMs);
          project.builds[k] = b.ok ? 'ok' : 'failed';
          if (!b.ok) { project.error = `${k} build failed: ${b.error || b.out}`; break; }
        }
        result.projects.push(project);
        if (project.error) { if (project.builds.cand === 'failed' && project.builds.base === 'ok') throw new Error(`a probe edit broke the build of ${project.project}: ${project.error}`); continue; }
        const out = OUTPUT_DIRS.find((o) => hasBuildOutput(join(dirs.cand, root, o)));
        if (!out) { project.error = 'build produced no folder of HTML'; continue; }
        const baseDir = join(dirs.base, root, out); const candDir = join(dirs.cand, root, out);
        const pages = collectPages(candDir).pages;
        const basePages = collectPages(baseDir).pages;
        const norm = (u) => (u.length > 1 ? u.replace(/\/+$/, '') : u);
        // The live URL may carry a mount prefix the build does not (Zennly serves marketing/ under /businesses/): matched by its tail.
        const pageFor = (route) => { const r = norm(route).replace(/\.html$/, '') || '/'; return pages.get(r) || [...pages].find(([u]) => r.endsWith(u) && u !== '/')?.[1] || null; };
        const intended = [];
        for (const p of ps) {
          const file = pageFor(p.route);
          const shown = file ? readFileSync(file, 'utf8').includes(p.probeText.replace(/&/g, '&amp;')) || readFileSync(file, 'utf8').includes(p.probeText) : false;
          if (file) intended.push([...pages].find(([, f]) => f === file)[0]);
          if (shown) result.verified++;
          if (!shown) result.missing.push({ route: p.route, method: p.method, reason: file ? 'probe text not in the built page' : 'no built page for this route' });
        }
        const cmp = compareBuilds({ baseDir, candDir, origin, intendedUrls: intended });
        // Only what the probes INTRODUCED counts: the same checks on the unmodified build give the intended pages' pre-existing problems
        // (a link to a path another app serves, a JSON-LD block that never parsed), which are reported apart, not blamed on the edit.
        const before = new Set(compareBuilds({ baseDir, candDir: baseDir, origin, intendedUrls: intended }).violations.map((v) => `${v.code}|${v.url}|${v.detail}`));
        const introduced = cmp.violations.filter((v) => !before.has(`${v.code}|${v.url}|${v.detail}`));
        project.compare = { ok: introduced.every((v) => v.severity === 'info'), stats: cmp.stats, introduced: introduced.slice(0, 20), preExisting: cmp.violations.length - introduced.length };
        result.introduced.push(...introduced.filter((v) => !['unintended-change', 'page-removed'].includes(v.code) && v.severity !== 'info').map((v) => `${v.code} ${v.url}: ${v.detail}`));
        // Which probe moved each other page: a page that now shows a probe's text renders that same field (a card, a listing, a shared
        // block), which is exactly what a person must know before that field is edited.
        for (const v of introduced.filter((x) => x.code === 'unintended-change' || x.code === 'page-removed')) {
          const html = pages.get(v.url) ? readFileSync(pages.get(v.url), 'utf8') : '';
          const by = ps.filter((p) => html.includes(p.probeText)).map((p) => `${p.method} ${p.actionType} (${p.file})`);
          if (!by.length && html && basePages.get(v.url) && onlyLinksDiffer(readFileSync(basePages.get(v.url), 'utf8'), html)) { result.relinked.push(v.url); continue; }
          result.unintended.push({ url: v.url, code: v.code, causedBy: by.length ? by : ['not attributable to one probe from the page text'] });
        }
        if (screenshotsOn && intended.length) {
          const shotDir = join(work, 'screenshots'); mkdirSync(shotDir, { recursive: true });
          const shots = await screenshots(candDir, intended.slice(0, 4), shotDir, 'cand');
          project.screenshots = shots.skipped ? { skipped: shots.skipped } : shots.shots.map((s) => ({ url: s.url, viewport: s.viewport, file: s.file, horizontalOverflow: s.horizontalOverflow, failedRequests: s.failedRequests.length }));
          for (const s of shots.shots || []) if (s.horizontalOverflow) result.missing.push({ route: s.url, method: 'render', reason: `horizontal overflow at ${s.viewport}` });
        }
      } finally { dropCopies(); }
    }
    if (!result.verified && !result.missing.length) throw new Error(`no probe could be built and checked (${result.skipped.map((x) => x.reason).filter((v, i, a) => a.indexOf(v) === i).join('; ') || 'no probe has a known route'})`);
    return result;
  };
}
