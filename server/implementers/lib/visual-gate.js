// VISUAL GATE — "render it and compare it" before a batch PR can open.
//
// The structural gates (design-drift, page-design integrity, output guard) judge a change from its source. They cannot see what a visitor sees. This runs the platform's own
// build-and-compare check (scripts/validate-site-change.js: builds the base and the batch branch of the client's repo, diffs the rendered pages, screenshots the changed pages at
// desktop / tablet / mobile) on the analytics server, between "the batch is pushed" and "the PR opens" (github-ops.js openPrForBranch).
//
// MODES (VISUAL_GATE_MODE): 'off' skips it; 'log' (default) runs it and RECORDS the verdict, blocking nothing; 'enforce' refuses to open the PR on a real violation. The default is
// 'log' because this has not yet run against a real client repo: a false positive in enforce mode would hold every PR, so it is proven in log mode first.
//
// VERDICTS: 'pass' (rendered output as intended), 'violation' (something a visitor would see broke: a page this batch never targeted changed, a lost title/h1/JSON-LD, a broken
// image or link, a horizontal overflow on a phone), 'unvalidated' (it could not be checked: no build recipe, no credentials, build or browser unavailable, timeout). 'unvalidated'
// never blocks, and is never reported as a pass: it is recorded as needs-verification.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'validate-site-change.js');
const TIMEOUT_MS = Number(process.env.VISUAL_GATE_TIMEOUT_MS) || 10 * 60 * 1000;

export function visualGateMode(env = process.env) {
  const m = String(env.VISUAL_GATE_MODE || 'log').toLowerCase();
  return m === 'off' || m === 'enforce' ? m : 'log';
}

// Types whose change is confined to the one page they name. Anything else (analytics tags, security headers, llms.txt, sitemaps, shared layout markers) can move every page,
// so for a batch containing one the "a page this batch did not target changed" check cannot apply; every other check still does.
const PAGE_SCOPED = new Set(['meta-title', 'faq', 'schema', 'internal-links', 'canonical', 'open-graph', 'expand-content', 'refresh-content', 'qa-content', 'table', 'cta', 'breadcrumbs', 'alt-text', 'blog-outline', 'landing-page', 'blog-image', 'broken-link-fix', 'direct-answer']);

const pathOf = (u) => { try { return new URL(u, 'https://x.invalid').pathname.replace(/\/+$/, '') || '/'; } catch { return null; } };

/**
 * Pure. The pages a batch meant to change, and whether any draft in it can legitimately move other pages.
 * `urlPrefix` is for a site whose buildable part is served under a prefix (Zennly's marketing pages live at /businesses/* but are built from the repo root of an Eleventy workspace):
 * a page under the prefix is looked up in the build without it, and a page outside the prefix is NOT part of what this build can show, so it is counted as `uncovered`, never as checked.
 */
export function intendedPagesFor(drafts, { urlPrefix = null } = {}) {
  const intended = new Set();
  let siteWide = false; let covered = 0; let uncovered = 0;
  const prefix = urlPrefix ? `/${String(urlPrefix).replace(/^\/+|\/+$/g, '')}` : null;
  for (const d of drafts || []) {
    if (!PAGE_SCOPED.has(d.action_type)) siteWide = true;
    const page = d.input?.page || d.input?.url || d.input?.pageUrl || null;
    let p = page ? pathOf(page) : null;
    if (p && prefix) {
      if (p === prefix || p.startsWith(`${prefix}/`)) { p = p.slice(prefix.length) || '/'; covered++; } else { uncovered++; continue; }
    } else if (p) covered++;
    if (p) intended.add(p);
    else if (d.action_type !== 'blog-outline' && d.action_type !== 'landing-page') siteWide = true; // a draft that names no page cannot be scoped
    else covered++;
  }
  return { intended: [...intended], siteWide, covered, uncovered };
}

/** Pure. Turns the validator's exit code and report into a verdict. */
export function judgeValidation({ exitCode, report, siteWide = false }) {
  if (exitCode === 2 || report == null) return { verdict: 'unvalidated', reason: 'the build or comparison could not be completed', blocking: [] };
  let blocking = (report.violations || []).filter((v) => v.severity !== 'info');
  if (siteWide) blocking = blocking.filter((v) => v.code !== 'unintended-change');
  if (exitCode === 0 && !blocking.length) return { verdict: 'pass', blocking: [] };
  if (!blocking.length) return { verdict: 'pass', blocking: [] };
  return { verdict: 'violation', blocking };
}

function runProcess(cmd, args, { env, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; let err = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ exitCode: 2, out, err: `${err}\ntimed out after ${timeoutMs}ms` }); }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; if (out.length > 4e6) out = out.slice(-4e6); });
    child.stderr.on('data', (d) => { err += d; if (err.length > 4e6) err = err.slice(-4e6); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ exitCode: 2, out, err: String(e.message) }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ exitCode: code ?? 2, out, err }); });
  });
}

// The environment a child gets. NEVER the server's own: the validator runs the client's install and build scripts, which must not be able to read our database URL or tokens.
const SAFE_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'PLAYWRIGHT_BROWSERS_PATH'];
export const minimalEnv = (extra = {}, src = process.env) => ({ ...Object.fromEntries(SAFE_KEYS.filter((k) => src[k]).map((k) => [k, src[k]])), ...extra });

/**
 * Fetches (shallow) the base and batch branches of the client's repo, fetches the base and batch branches and runs the validator. Never throws: any failure to check is 'unvalidated'.
 * deps are injectable so the verdict logic is testable without a repo, a token or a browser.
 */
export async function runVisualGate(site, { branch, base, drafts = [] }, {
  mode = visualGateMode(),
  resolveToken = async (s) => (await import('../../github/credentials.js')).resolveGithubToken(s),
  run = runProcess,
  timeoutMs = TIMEOUT_MS,
} = {}) {
  if (mode === 'off') return { verdict: 'skipped', mode };
  const build = site?.url_file_map?.renderCapabilities?.build || {};
  if (!build.buildCommand || !build.outputDir) return { verdict: 'unvalidated', mode, reason: 'this site has no recorded build recipe (url_file_map.renderCapabilities.build)' };
  if (!site.repo_owner || !site.repo_name || !site.website_domain) return { verdict: 'unvalidated', mode, reason: 'no repository or domain recorded for this site' };
  const token = await resolveToken(site).catch(() => null);
  if (!token) return { verdict: 'unvalidated', mode, reason: 'no GitHub credential available to read the repository' };

  const work = mkdtempSync(join(tmpdir(), 'visual-gate-'));
  try {
    const repoDir = join(work, 'repo');
    // The credential travels in the child's environment, never in an argument (a command line is visible to every process on the machine).
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    const gitEnv = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.extraheader', GIT_CONFIG_VALUE_0: `Authorization: basic ${basic}`, GIT_TERMINAL_PROMPT: '0' };
    const url = `https://github.com/${site.repo_owner}/${site.repo_name}.git`;
    // Shallow, and fetched once: everything after this needs no network and no credential.
    const init = await run('git', ['init', '--quiet', repoDir], { env: minimalEnv(), timeoutMs });
    if (init.exitCode !== 0) return { verdict: 'unvalidated', mode, reason: 'could not prepare a working folder' };
    const fetch = await run('git', ['-C', repoDir, 'fetch', '--quiet', '--no-tags', '--depth', '1', url, `${base}:refs/remotes/origin/${base}`, `${branch}:refs/remotes/origin/${branch}`], { env: minimalEnv(gitEnv), timeoutMs });
    if (fetch.exitCode !== 0) return { verdict: 'unvalidated', mode, reason: 'could not fetch the base and batch branches' };

    const { intended, siteWide, covered, uncovered } = intendedPagesFor(drafts, { urlPrefix: build.urlPrefix });
    // A batch made only of pages this build cannot show (outside the prefix) has not been looked at: it must never read as a pass.
    if (build.urlPrefix && drafts.length && covered === 0) return { verdict: 'unvalidated', mode, reason: `every page in this batch is outside the part of the site that can be built here (${build.urlPrefix}/*)` };
    const args = [SCRIPT, '--repo-dir', repoDir, '--base-ref', `origin/${base}`, '--cand-ref', `origin/${branch}`, '--origin', `https://${String(site.website_domain).replace(/^https?:\/\//, '').replace(/\/.*$/, '')}`,
      '--build', build.buildCommand, '--output-dir', build.outputDir, '--screenshots'];
    if (build.installCommand) args.push('--install', build.installCommand);
    if (intended.length) args.push('--intended', intended.join(','));
    for (const [k, v] of Object.entries(build.env || {})) args.push('--env', `${k}=${v}`);
    const res = await run('node', args, { env: minimalEnv(), timeoutMs });

    let report = null;
    try { report = JSON.parse(res.out.slice(res.out.indexOf('{'))); } catch { /* no usable report */ }
    // Only a bounded, secret-free summary is ever returned: never raw build output.
    const judged = judgeValidation({ exitCode: res.exitCode, report, siteWide });
    return { ...judged, mode, intended: intended.length, siteWide, ...(uncovered ? { uncovered } : {}), stats: report?.stats || null, screenshots: report?.screenshots ?? null };
  } catch (err) {
    return { verdict: 'unvalidated', mode, reason: `the check could not run (${String(err.message).slice(0, 120)})` };
  } finally {
    try { rmSync(work, { recursive: true, force: true }); } catch { /* best effort */ }
  }
}

// ONE CHECK AT A TIME on this server. Each is two installs and two builds of a client's site; several at once would starve the server's other jobs. Later ones wait their turn.
let tail = Promise.resolve();
export function runVisualGateSerial(site, args, deps) {
  const p = tail.then(() => runVisualGate(site, args, deps));
  tail = p.catch(() => {});
  return p;
}

/** One readable line for a log or an attempt record. */
export function describeVerdict(v) {
  if (v.verdict === 'violation') return `visual check found ${v.blocking.length} problem(s): ${v.blocking.slice(0, 5).map((b) => `${b.code} ${b.url || ''}`.trim()).join('; ')}`;
  if (v.verdict === 'unvalidated') return `visual check could not be completed: ${v.reason}`;
  if (v.verdict === 'skipped') return 'visual check is off';
  return v.uncovered ? `visual check passed for the pages it can build; ${v.uncovered} page(s) in the batch are outside that part of the site and were not checked` : 'visual check passed';
}
