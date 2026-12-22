import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { pool, updateSiteRepoConfig, updateSiteAutoRemediation } from '../db.js';
import { getSiteById } from '../store/read.js';
import { auditSite } from './audit-url-file-map.js';
import { runDiscovery } from '../discovery/run-discovery.js';
import { shouldAutoEnableOnConnect } from '../routes/clients.js';
import { queueDesignAgentDerivationForSite } from '../job.js';
import { refreshBlockedRecommendations } from '../agents/lib/recommendation-coordinator.js';
import { recordAuditEvent } from '../store/admin/audit-log.js';
import { persistDerivedContentConfig } from '../lib/derive-repo-content-config.js';
import { assessTenantReadiness, printReadiness } from '../lib/tenant-provisioning.js';

// A synthetic req so recordAuditEvent's resolveActor(req) records this as a
// 'system' actor rather than throwing on a missing req.userId — same shape
// design-drift.js's own systemActorReq uses for the same reason.
function systemActorReq(siteId) {
  return { userId: null, siteId, ip: null, get: () => null };
}

// Attach a GitHub repo to a site already created via `npm run create-client`,
// so the Action Center can apply approved drafts as real pull requests
// (server/implementers/, server/github/client.js). Mirrors connect-site.js's
// one-time-setup shape — run once per site, not re-given per draft.
//
//   node server/scripts/connect-repo.js --site-id <id> \
//     --repo-owner "zunkiree-labs" --repo-name "zunkireelabs-site" \
//     [--repo-url "https://github.com/zunkiree-labs/zunkireelabs-site"] \
//     [--default-branch main] [--tech-stack astro] \
//     [--github-pat-env-var GITHUB_PAT] \
//     [--github-app-id <id> --github-app-private-key-env-var GITHUB_APP_PRIVATE_KEY_B64_<CLIENT>] \
//     [--url-file-map path/to/url-file-map.json]
//
// --github-app-id / --github-app-private-key-env-var are for a client with
// their OWN registered GitHub App (migration 154) rather than the shared
// default one — this is what gives that tenant its own GitHub API rate-limit
// budget instead of sharing the default App's with every other tenant. Omit
// both to keep using the shared default App (still set via
// --github-app-installation-id alone, as before).
//
// url-file-map.json shape (see server/implementers/types.js / migration 028):
//   { "pages": {...}, "patterns": [...], "newContentTargets": {...}, "siteRoot": {...},
//     "renderCapabilities": {...} }
//
// renderCapabilities is REQUIRED before any newContentTargets entry (net-new
// pages: landing-page, blog-outline, direct-answer, translation, legal/
// compliance pages) can actually apply — see types.js's "Render capability"
// doc block. It records, per file extension (and optionally per action
// type), whether this repo's own static-site generator actually runs a
// Markdown pass on that target — e.g.:
//   "renderCapabilities": {
//     "generator": "eleventy",
//     "extensions": { ".md": {"markdown": true}, ".njk": {"markdown": false} },
//     "overrides": { "landing-page": {"markdown": true} }
//   }
// `npm run audit-url-file-map` (auto-run below) reports any newContentTargets
// entry missing a matching renderCapabilities entry as a config gap.

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    }
  }
  return flags;
}

// Core logic, exported so onboard-client.js (the single coherent onboarding
// flow) can run this same step in-process. Takes an already-loaded site row;
// returns { site, connected } — `connected` false means no repo flags were
// passed, which is a legitimate day-1 state (many clients don't need Action
// Center apply on day one), not an error, when driven from the combined flow.
export async function performRepoConnect(site, flags) {
  const siteId = site.id;
  const update = {};
  if (flags['repo-owner'] != null) update.repoOwner = flags['repo-owner'];
  if (flags['repo-name'] != null) update.repoName = flags['repo-name'];
  if (flags['repo-url'] != null) update.repoUrl = flags['repo-url'];
  if (flags['default-branch'] != null) update.repoDefaultBranch = flags['default-branch'];
  if (flags['tech-stack'] != null) update.techStack = flags['tech-stack'];
  if (flags['github-pat-env-var'] != null) update.githubPatEnvVar = flags['github-pat-env-var'];
  // The tenant installs the GitHub App on their own repo and GitHub assigns an
  // installation id; passing it here switches this site off PAT auth entirely
  // (see server/github/credentials.js). 'none' moves it back to its PAT.
  if (flags['github-app-installation-id'] != null) {
    update.githubAppInstallationId = flags['github-app-installation-id'] === 'none'
      ? null
      : Number(flags['github-app-installation-id']);
    if (update.githubAppInstallationId !== null && !Number.isInteger(update.githubAppInstallationId)) {
      throw new Error('--github-app-installation-id must be an integer (or "none" to clear it).');
    }
  }
  // A client with their own registered GitHub App (migration 154) instead of
  // the shared default one — gives this site its own GitHub API rate-limit
  // budget rather than sharing the default App's with every other tenant.
  // 'none' moves the site back onto the shared default App.
  if (flags['github-app-id'] != null) {
    update.githubAppId = flags['github-app-id'] === 'none' ? null : Number(flags['github-app-id']);
    if (update.githubAppId !== null && !Number.isInteger(update.githubAppId)) {
      throw new Error('--github-app-id must be an integer (or "none" to clear it).');
    }
  }
  if (flags['github-app-private-key-env-var'] != null) {
    update.githubAppPrivateKeyEnvVar = flags['github-app-private-key-env-var'] === 'none'
      ? null
      : flags['github-app-private-key-env-var'];
  }
  if (flags['url-file-map'] != null) update.urlFileMap = JSON.parse(readFileSync(flags['url-file-map'], 'utf8'));

  if (!Object.keys(update).length) {
    return { site, connected: false };
  }

  let updated = await updateSiteRepoConfig({ siteId, ...update });
  console.log(`Updated site #${updated.id} "${updated.name}":`);
  if (update.repoOwner !== undefined) console.log(`  repo_owner → ${updated.repo_owner}`);
  if (update.repoName !== undefined) console.log(`  repo_name → ${updated.repo_name}`);
  if (update.repoUrl !== undefined) console.log(`  repo_url → ${updated.repo_url}`);
  if (update.repoDefaultBranch !== undefined) console.log(`  repo_default_branch → ${updated.repo_default_branch}`);
  if (update.techStack !== undefined) console.log(`  tech_stack → ${updated.tech_stack}`);
  if (update.githubPatEnvVar !== undefined) console.log(`  github_pat_env_var → ${updated.github_pat_env_var}`);
  if (update.githubAppInstallationId !== undefined) console.log(`  github_app_installation_id → ${updated.github_app_installation_id ?? '(none — uses PAT)'}`);
  if (update.githubAppId !== undefined) console.log(`  github_app_id → ${updated.github_app_id ?? '(none — uses the shared default App)'}`);
  if (update.githubAppPrivateKeyEnvVar !== undefined) console.log(`  github_app_private_key_env_var → ${updated.github_app_private_key_env_var ?? '(none)'}`);
  if (update.urlFileMap !== undefined) console.log('  url_file_map → updated');

  if (updated.repo_owner && updated.repo_name) {
    console.log(`Repo configured: ${updated.repo_owner}/${updated.repo_name}. Make sure the ${updated.github_pat_env_var} env var is set, then check Integration Health for "GitHub (Action Center)".`);

    // Full onboarding autonomy — same rule and same shouldAutoEnableOnConnect
    // function routes/clients.js's HTTP /connect-repo route uses, so a site
    // connected via this CLI script (the path staff actually use for
    // onboarding, per the action-center-onboarding runbook) enters the
    // self-healing/auto-remediation pipeline exactly the same way a site
    // connected through the admin UI would — no separate manual click either
    // way. Scoped to a genuinely first connection only; see that function's
    // own comment for why re-running this script against an already-connected
    // site must never re-flip a human's later decision to turn it off.
    if (shouldAutoEnableOnConnect({ existing: site, site: updated })) {
      updated = await updateSiteAutoRemediation({ siteId, enabled: true, dailyLimit: updated.auto_remediation_daily_limit });
      console.log(`  auto_remediation_enabled → true (daily limit ${updated.auto_remediation_daily_limit}) — full onboarding autonomy granted on this first repo connection.`);
      await recordAuditEvent(systemActorReq(siteId), {
        action: 'tenant.auto_remediation_enabled',
        targetType: 'site',
        targetId: String(siteId),
        tenantSiteId: siteId,
        tenantName: updated.name,
        metadata: { enabled: true, dailyLimit: updated.auto_remediation_daily_limit, autoEnabledAtOnboarding: true, via: 'connect-repo.js' },
        success: true,
      }).catch((err) => console.warn(`Could not record audit event: ${err.message}`));
    }

    // Best-effort, same as the HTTP route: queue the whole-site Design Agent
    // derivation right away rather than waiting for the next 06:00 sweep.
    queueDesignAgentDerivationForSite(updated).catch((err) =>
      console.warn(`Could not queue Design Agent derivation: ${err.message} — the next daily sweep will pick this up instead.`)
    );

    // Automatic repo discovery — the actual fix for the class of onboarding
    // gap that left url_file_map.pages/patterns empty (or wrong, e.g. an
    // assumed `/<slug>/ -> src/app/$1/page.tsx` regex that never matched
    // this framework's real routing) whenever nobody hand-authored a
    // --url-file-map JSON. Inspects the connected repo, detects its real
    // framework and routing structure (Next.js App/Pages Router, Astro,
    // Eleventy/Jekyll/Hugo front-matter routing — see discovery/run-discovery.js),
    // and writes ONLY what it can prove by reading the result back through
    // the exact same resolvers backend.js uses (discovery/auto-configure.js).
    // Anything it can't prove is left for a human, not guessed — see the
    // config-completeness check right after this, which reports exactly
    // what's still missing. Best-effort: a failure here must not undo the
    // repo config write above.
    console.log('\nRunning repo discovery (framework, routes, render capabilities)...');
    try {
      const discovery = await runDiscovery(updated);
      if (discovery.ok) {
        console.log(`  framework: ${discovery.technology.framework?.name || '(not detected)'}${discovery.technology.framework?.ambiguous ? ' (ambiguous — see site_understanding)' : ''}`);
        console.log(`  routes discovered: ${discovery.routes.routes.length} static, ${discovery.routes.families.length} pattern famil${discovery.routes.families.length === 1 ? 'y' : 'ies'}, ${discovery.routes.unresolved.length} unresolved`);
        console.log(`  auto-configured: ${discovery.autoConfigured.applied} url_file_map entrie(s) written and verified`);
        updated = (await getSiteById(siteId)) || updated;

        // renderCapabilities + newContentTargets, derived from the same
        // discovery result. Previously both were left for a human to
        // hand-author and in practice nobody did, which is the single largest
        // source of blocked autonomous work: every net-new page generator
        // (landing-page, blog-outline, direct-answer, translation, the three
        // compliance pages, missing-page-create) fails closed without them.
        // Derives only what the repo proves; anything else is reported as a
        // named gap rather than defaulted.
        try {
          const content = await persistDerivedContentConfig(updated, discovery);
          if (content.applied) {
            updated = content.site || updated;
            console.log(`  render capabilities: ${Object.keys(content.patch.renderCapabilities?.extensions || {}).length} extension(s) recorded${content.markdownProven ? '' : ' (no Markdown-safe extension proven)'}`);
            if (content.derivedTargets.length) {
              console.log(`  new-page targets derived: ${content.derivedTargets.length}`);
              for (const t of content.derivedTargets) console.log(`    ${t.type} → ${t.dir}/*${t.extension}  (${t.reason})`);
            }
          }
          for (const gap of content.gaps) console.log(`  gap: ${gap}`);
        } catch (err) {
          console.warn(`  Could not derive render capabilities/new-page targets: ${err.message}`);
        }
      } else {
        console.log(`  discovery skipped: ${discovery.reason}`);
      }
    } catch (err) {
      console.warn(`Repo discovery failed to run: ${err.message} — falling back to whatever url_file_map was passed by hand.`);
    }

    // Auto-run the same config-completeness check `npm run audit-url-file-map`
    // does, right now, instead of leaving it as a separate step someone has
    // to remember — this is exactly the gap that let drafts get stuck on
    // missing url_file_map entries / vanished SEOAI markers after onboarding
    // looked "done." Runs AFTER discovery above so its gap count reflects
    // what's genuinely still missing, not what discovery would have filled
    // in anyway. Best-effort: a failure here (e.g. GitHub API hiccup) must
    // not undo the repo config write above.
    console.log('\nRunning config-completeness check...');
    try {
      await auditSite(siteId);
    } catch (err) {
      console.warn(`Config check failed to run: ${err.message} — run \`npm run audit-url-file-map -- --site-id ${siteId}\` manually before relying on this site's drafts.`);
    }

    // The universal onboarding pass (onboarding/run-onboarding.js): maps where each page family's content really lives, picks the adapter
    // that edits it, proves each with an in-memory probe edit, and gives one verdict. The adapter config it infers is a PROPOSAL, printed
    // and kept in the finding for review — never written into url_file_map here. Best-effort, like the steps around it.
    console.log('\nRunning universal onboarding (content sources, adapter selection, probe edits)...');
    try {
      const { runOnboarding, tarballRepo } = await import('../onboarding/run-onboarding.js');
      const { recordFinding } = await import('../store/site-understanding.js');
      const site = (await getSiteById(siteId)) || updated;
      const repo = await tarballRepo(site);
      try {
        const r = await runOnboarding(site, { repo });
        console.log(`  verdict: ${r.classification.level}`);
        for (const reason of r.classification.reasons) console.log(`    - ${reason}`);
        console.log(`  probes passed: ${r.probes.filter((p) => p.ok).length}/${r.probes.filter((p) => p.ok !== null).length}; proposed adapter entries: ${r.proposedMap.added.length} (review with: node server/scripts/onboard-site.js --site ${siteId} --proposal-out <file>)`);
        for (const p of r.settings.problems) console.log(`    setting to fix: ${p.actionType} ${p.scope}: ${p.problem}`);
        await recordFinding(siteId, {
          category: 'onboarding', subject: 'classification',
          finding: { level: r.classification.level, reasons: r.classification.reasons, stages: Object.fromEntries(Object.entries(r.stages).map(([k, v]) => [k, v.status])), proposedAdditions: r.proposedMap.added, unresolved: r.unresolved, settingsProblems: r.settings.problems },
          evidence: r.probes.map((p) => ({ kind: 'probe-edit', detail: `${p.method} ${p.actionType} ${p.ok ? 'passed' : `failed: ${p.error || p.reason || 'checks'}`}`, source: p.file || String(p.scope) })).concat([{ kind: 'onboarding-run', detail: `stages: ${Object.keys(r.stages).join(' -> ')}`, source: 'onboarding/run-onboarding.js' }]),
          confidence: r.classification.level === 'fully-supported' ? 0.9 : 0.6,
          risk: 'low', status: 'discovered',
        });
      } finally { repo.cleanup(); }
    } catch (err) {
      console.warn(`  Onboarding pass failed to run: ${err.message} — run \`node server/scripts/onboard-site.js --site ${siteId}\` by hand.`);
    }

    // Re-evaluate any recommendation this site already had sitting blocked
    // BEFORE this connect/reconfigure — the repo/url_file_map write above is
    // exactly the kind of fix refreshBlockedRecommendations exists to detect,
    // and without this it would otherwise sit stale until the next daily
    // (07:00 local) / weekly cron tick. Both passes (see job.js's own split)
    // so a resolved gap of either kind clears immediately rather than
    // waiting on its own cadence. Best-effort, same reasoning as the audit
    // above: a failure here must not undo the repo config write.
    console.log('Re-checking previously blocked recommendations against the updated config...');
    try {
      const [daily, weekly] = await Promise.all([
        refreshBlockedRecommendations(siteId, { excludeDetectingAgent: 'analyst-keyword-gaps' }),
        refreshBlockedRecommendations(siteId, { onlyDetectingAgent: 'analyst-keyword-gaps' }),
      ]);
      const updated = (daily.updated || 0) + (weekly.updated || 0);
      const checked = (daily.checked || 0) + (weekly.checked || 0);
      console.log(`Reconciled ${checked} blocked recommendation(s), ${updated} unblocked/updated.`);
    } catch (err) {
      console.warn(`Reconciliation failed to run: ${err.message} — the daily/weekly cron will pick this up instead.`);
    }
  } else {
    console.log('Still missing repo_owner/repo_name — Apply Change will 400 until both are set.');
  }

  // One unambiguous statement of what this tenant still needs, instead of
  // leaving "connected" and "actually works end to end" as different things
  // nobody reconciles.
  const fresh = (await getSiteById(siteId)) || updated;
  printReadiness(await assessTenantReadiness(fresh));
  return { site: fresh, connected: true };
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const siteId = Number(flags['site-id']);
  if (!siteId) {
    throw new Error(
      'Usage: connect-repo.js --site-id <id> --repo-owner <org> --repo-name <repo> [--repo-url <url>] [--default-branch main] [--tech-stack astro] [--github-pat-env-var GITHUB_PAT] [--github-app-installation-id <id>|none] [--github-app-id <id>|none] [--github-app-private-key-env-var <VAR>|none] [--url-file-map path.json]'
    );
  }

  const site = await getSiteById(siteId);
  if (!site) throw new Error(`No site found with id ${siteId}.`);

  const anyFlag = ['repo-owner', 'repo-name', 'repo-url', 'default-branch', 'tech-stack', 'github-pat-env-var', 'github-app-installation-id', 'github-app-id', 'github-app-private-key-env-var', 'url-file-map']
    .some((k) => flags[k] != null);
  if (!anyFlag) {
    throw new Error('Pass at least one of --repo-owner, --repo-name, --repo-url, --default-branch, --tech-stack, --github-pat-env-var, --github-app-installation-id, --github-app-id, --github-app-private-key-env-var, --url-file-map.');
  }

  await performRepoConnect(site, flags);
}

main()
  .then(() => pool.end())
  .catch(async (err) => {
    console.error('connect-repo failed:', err.message);
    await pool.end();
    process.exit(1);
  });
