import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runOnboarding, localRepo, tarballRepo } from '../onboarding/run-onboarding.js';
import { localBuildCheck } from '../onboarding/build-check.js';

// Runs the universal onboarding pass (onboarding/run-onboarding.js) on one website and prints the report. READ-ONLY: no database write,
// no GitHub write, nothing pushed; the client's checkout is never modified (builds run in throwaway copies).
//
//   node server/scripts/onboard-site.js --local ~/Projects/<repo> --domain example.com [--map url-file-map.json] [--build] [--live] [--out report.json] [--proposal-out map.json]
//   node server/scripts/onboard-site.js --site <id> [--build] [--live] [--out report.json] [--proposal-out map.json]
//
// --live audits the public homepage (a normal GET of the site). --site reads the site row (SELECT only) and the repo as a tarball into a temp folder. --proposal-out writes the url_file_map the pass
// proposes, for review; applying it is a separate, human step (scripts/apply-url-file-map-proposal.js does the three-way merge).

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(`--${n}`); return i === -1 ? null : args[i + 1]; };
const has = (n) => args.includes(`--${n}`);

async function loadSite() {
  if (flag('local')) {
    return {
      site: { name: flag('local').split('/').pop(), website_domain: flag('domain') || null, url_file_map: flag('map') ? JSON.parse(readFileSync(flag('map'), 'utf8')) : {} },
      repo: localRepo(flag('local')), cleanup: () => {},
    };
  }
  const id = Number(flag('site'));
  if (!id) throw new Error('pass --local <dir> or --site <id>');
  const { getSiteById } = await import('../store/read.js');
  const site = await getSiteById(id);
  if (!site) throw new Error(`site ${id} not found`);
  const repo = await tarballRepo(site);
  return { site, repo, cleanup: repo.cleanup };
}

async function main() {
  const { site, repo, cleanup } = await loadSite();
  try {
    const origin = `https://${String(site.website_domain || 'example.com').replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`;
    const build = has('build') ? localBuildCheck({ workRoot: mkdtempSync(join(tmpdir(), 'onboard-build-')), origin }) : null;
    // --live: the site's public homepage through the free audit's own SEO/AEO/GEO checks (the same SSRF-guarded fetch it always uses).
    const audit = has('live') ? async () => {
      const { runAudit } = await import('../free-audit/runAudit.js');
      const a = await runAudit(origin);
      return { url: a.finalUrl, overall: a.overall, notPassing: a.checks.filter((c) => c.passed === false).map((c) => ({ id: c.id, category: c.category, score: c.score, maxScore: c.maxScore })) };
    } : null;
    const report = await runOnboarding(site, { repo, build, audit });
    if (flag('out')) writeFileSync(flag('out'), JSON.stringify(report, null, 2));
    if (flag('proposal-out')) writeFileSync(flag('proposal-out'), JSON.stringify(report.proposedMap.map, null, 2));
    console.log(`${site.name ?? site.id}: ${report.classification.level}`);
    for (const r of report.classification.reasons) console.log(`  - ${r}`);
    for (const [k, v] of Object.entries(report.stages)) console.log(`  ${k.padEnd(10)} ${v.status}${v.reason ? `: ${v.reason}` : ''}`);
    if (report.stages.audit.result) console.log(`  live audit: ${JSON.stringify(report.stages.audit.result.overall)}; not passing: ${report.stages.audit.result.notPassing.map((c) => c.id).join(', ') || 'none'}`);
    console.log(`  editing methods: ${[...new Set(report.editingMethods.map((m) => `${m.method} (${m.adapter})`))].join(', ') || 'none'}`);
    console.log(`  probes: ${report.probes.filter((p) => p.ok).length}/${report.probes.filter((p) => p.ok !== null).length} passed`);
    for (const p of report.probes.filter((x) => x.ok === false)) console.log(`    FAIL ${p.method} ${p.scope}: ${p.error || p.reason || p.checks.filter((c) => !c.ok).map((c) => c.check).join(', ')}`);
    for (const u of report.unresolved) console.log(`  unresolved ${u.scope}: ${u.reason}`);
    for (const p of report.settings.problems) console.log(`  setting ${p.actionType} ${p.scope}: ${p.problem}${p.correction === undefined ? '' : p.correction ? ' (correction proposed)' : ' (removal proposed)'}`);
    console.log(`  proposed url_file_map additions: ${report.proposedMap.added.length}${flag('proposal-out') ? ` (written to ${flag('proposal-out')}, not applied)` : ''}`);
  } finally { cleanup(); }
}

main().then(() => process.exit(0), (e) => { console.error(e.message); process.exit(2); });
