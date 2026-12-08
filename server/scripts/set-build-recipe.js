import { fileURLToPath } from 'node:url';

// Records the build recipe the visual gate (implementers/lib/visual-gate.js) needs: url_file_map.renderCapabilities.build = { installCommand, buildCommand, outputDir }.
// Only that one key is written, under the row lock (db.js patchUrlFileMap), never the rest of the map. DRY-RUN BY DEFAULT: it reads, prints the previous value and the change,
// and writes nothing unless --apply is passed. One site per command.
//
//   node server/scripts/set-build-recipe.js --site 8871            (dry run)
//   node server/scripts/set-build-recipe.js --site 8871 --apply
//   add --force to replace a DIFFERENT recipe that is already recorded
//
// The recipes below were read from each client's own repo on 2026-12-07 (package.json scripts and the build config's output folder), not guessed.
// Zennly (8872): its Next.js app is a server bundle (needs Node 22, a Prisma client and a database), so it is NOT built. The pages we edit for it (blog, features, solutions, nepal,
// compare) are an Eleventy workspace inside the repo (marketing/), plain static HTML, so only that workspace is built: install with --ignore-scripts (no Prisma postinstall), build that
// one workspace, output marketing/_site, served under /businesses (urlPrefix). Tested 2026-12-07 on Node 24 and Node 20.20: 4s install, about 1 minute, 123 pages. The Next app's own
// pages are outside this build; a batch touching only those is reported as "could not check", never as a pass.
export const RECIPES = {
  1: { installCommand: 'npm ci', buildCommand: 'npm run build', outputDir: 'dist' },          // zunkireelabs-web: Eleventy + Vite, dir.output "dist"
  8862: { installCommand: 'npm ci', buildCommand: 'npm run build', outputDir: 'out' },        // admizz-web-dev: Next.js, output "export"
  8864: { installCommand: 'npm ci', buildCommand: 'npm run build', outputDir: '_site' },      // web-chayce-properties: Eleventy, dir.output "_site"
  8871: { installCommand: 'npm ci', buildCommand: 'npm run build', outputDir: 'dist' },       // superrank-web: Astro (default dist)
  8872: { installCommand: 'npm ci --workspace=marketing --ignore-scripts', buildCommand: 'npm run build --workspace=marketing', outputDir: 'marketing/_site', urlPrefix: '/businesses' }, // zennly-marketplace: marketing/ Eleventy workspace only
  8874: { installCommand: 'npm ci', buildCommand: 'npm run build', outputDir: '_site' },      // mobilise-website-11ty: Eleventy, dir.output "_site"
};

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Pure. What would change, or why it must not. */
export function planRecipe(siteId, current) {
  const recipe = RECIPES[siteId];
  if (!recipe) return { ok: false, reason: `no recipe is recorded in this script for site ${siteId}` };
  const existing = current?.renderCapabilities?.build || null;
  if (existing && same(existing, recipe)) return { ok: true, noop: true, recipe, existing };
  return { ok: true, noop: false, recipe, existing };
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (n) => { const i = argv.indexOf(`--${n}`); return i === -1 ? null : argv[i + 1]; };
  const siteId = Number(flag('site'));
  const apply = argv.includes('--apply'); const force = argv.includes('--force');
  if (!Number.isInteger(siteId)) { console.error('missing --site <id>'); process.exit(2); }
  const { pool, patchUrlFileMap } = await import('../db.js');
  try {
    const { rows } = await pool.query('SELECT url_file_map FROM sites WHERE id = $1', [siteId]);
    if (!rows[0]) { console.error(`no site ${siteId}`); process.exit(2); }
    const plan = planRecipe(siteId, rows[0].url_file_map);
    if (!plan.ok) { console.error(plan.reason); process.exit(2); }
    console.log(JSON.stringify({ site: siteId, previous: plan.existing, proposed: plan.recipe, noop: plan.noop }, null, 2));
    if (plan.noop) { console.log('already recorded: nothing to do.'); return; }
    if (plan.existing && !force) { console.error('a DIFFERENT recipe is already recorded: re-run with --force to replace it.'); process.exit(2); }
    if (!apply) { console.log('DRY RUN: nothing written. Add --apply to write.'); return; }
    const res = await patchUrlFileMap(siteId, (map) => {
      const next = { ...map, renderCapabilities: { ...(map.renderCapabilities || {}), build: plan.recipe } };
      return next;
    });
    console.log(`written: ${res.changed ? 'yes' : 'no change'}`);
  } finally { await pool.end(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
