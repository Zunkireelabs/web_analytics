import { readFileSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { runDiscovery } from '../discovery/run-discovery.js';
import { inferDataFamilies, proposeAdapterPatterns, inferNextMetadataPages, proposeAdapterPages, inferKeyedRecordSources, keyedRecordImports, inferHugoDataLookups, parsePagination, inferPageDataLists, checkDataSettings, correctSettings, inferPageDataObjects } from '../discovery/content-sources.js';
import { findNamedExport } from '../implementers/adapters/lib/ts-export-data.js';
import { getAdapter } from '../implementers/adapters/registry.js';
import { findObjectRange, findRootArrayBounds } from '../implementers/adapters/lib/js-data-splice.js';
import { ensureMarkers, spliceMarkers } from '../implementers/lib/marker-merge.js';

// UNIVERSAL ONBOARDING: one pass, the same for every site, CONNECT -> DISCOVER -> MAP -> UNDERSTAND -> PROFILE -> AUDIT -> ADAPT -> TEST ->
// VALIDATE -> READY. It reuses what exists (runDiscovery, the adapters, marker-merge) and adds what was missing: content-source mapping,
// automatic adapter selection, a probe edit per editing method through the REAL adapter code, and one honest classification.
//
// READ-ONLY by default: findings are not persisted, url_file_map is not written, nothing is pushed. The adapter config it infers comes back
// as `proposedMap` for a human to review and apply (scripts/apply-url-file-map-proposal.js does the three-way merge). Probe edits are
// computed in memory and, with `build`, written only into a throwaway copy of a LOCAL checkout.

export const CLASSIFICATION = Object.freeze({
  SUPPORTED: 'fully-supported', PARTIAL: 'partially-understood', UNSUPPORTED: 'unsupported-architecture',
  MISSING_ACCESS: 'missing-access', INSUFFICIENT: 'insufficient-evidence',
});

// Unmistakable text, so a probe can be found in the output and never confused with real content.
// `T(text, tag)` makes each probe's text unique, so a page that changed in the build can be traced to the one probe that changed it.
const T = (text, tag) => (tag ? `${text} ${tag}` : text);
export const PROBE = Object.freeze({ question: 'SuperRank onboarding probe question 7f3a?', answer: 'SuperRank onboarding probe answer 7f3a.', title: 'SuperRank onboarding probe title 7f3a', description: 'SuperRank onboarding probe description 7f3a.' });

// A repository the pass can read: a local checkout or the GitHub API, same interface.
export function localRepo(dir) {
  return {
    kind: 'local', dir,
    async files() {
      // A git checkout lists its own files (ignored ones such as node_modules left out); an extracted tarball is walked.
      try { return execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: dir, maxBuffer: 1e8, stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\n').filter(Boolean); }
      catch { return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath ?? e.path, e.name))).filter((f) => !/(^|\/)(node_modules|\.git)\//.test(f)); }
    },
    async read(path) { try { return readFileSync(join(dir, path), 'utf8'); } catch { return null; } },
  };
}
// The connected repository as a tarball extracted to a temp folder (one API call, not one per file), read like a local checkout.
// Call `cleanup()` when done. An unreachable repository becomes a repo whose listing fails, which the pass reports as missing access.
export async function tarballRepo(site) {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  if (!site.repo_owner || !site.repo_name) return { kind: 'github', async files() { throw new Error('no repository connected'); }, async read() { return null; }, cleanup() {} };
  const { checkoutRepoTarball } = await import('../design-agent/repo-checkout.js');
  const dir = mkdtempSync(join(tmpdir(), `onboard-${site.id ?? 'site'}-`));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try { await checkoutRepoTarball(site, dir, { ref: site.repo_default_branch || 'main' }); }
  catch (err) { cleanup(); return { kind: 'github', async files() { throw err; }, async read() { return null; }, cleanup() {} }; }
  return { ...localRepo(dir), kind: 'github-tarball', cleanup };
}

export function githubRepo(site) {
  const ref = site.repo_default_branch || 'main';
  return {
    kind: 'github',
    async files() { const { getRepoTree } = await import('../github/client.js'); return (await getRepoTree(site, ref)).files; },
    async read(path) { const { getFileContent } = await import('../github/client.js'); return (await getFileContent(site, path, ref).catch(() => null))?.content ?? null; },
  };
}

const stage = (status, detail = {}) => ({ status, ...detail });
// A concrete path for a route regex's first capture: `^/category/([^/]+)/?$` + "visa" -> /category/visa/. Null when the regex is not that simple.
// `trailingSlash` follows the site's own URL style (Next.js serves /slug unless next.config sets trailingSlash: true), so the probe resolves
// through the same patterns a live URL would.
export function routeFor(pattern, key, { trailingSlash = true } = {}) {
  const body = String(pattern).replace(/^\^/, '').replace(/\$$/, '').replace(/\/\?$/, '/');
  const path = body.replace(/\((?!\?)[^)]*\)/, key).replace(/\\(.)/g, '$1');
  if (/[()[\]*+?|^$]/.test(path)) return null;
  const bare = path.replace(/\/$/, '') || '/';
  return trailingSlash ? `${bare.replace(/\/$/, '')}/` : bare;
}
const hostOf = (site) => String(site.website_domain || 'example.com').replace(/^https?:\/\//, '').replace(/\/.*$/, '');

// Pages that are documentation, drafts or e-mail templates in the repo, not pages of the site.
const NOT_SITE_PAGES = /^(docs|content-holding|emails?|\.github|scripts|tests?|__tests__|src\/content-drafts)(\/|$)/;

// A file a title edit means something on: not a redirect or noindex stub, and not an .html fragment (a footer or header partial has
// neither front matter nor an <html> element).
export function isEditablePage(file, content) {
  if (/<meta[^>]+(http-equiv=["']refresh|content=["'][^"']*noindex)/i.test(content)) return false;
  return !/\.html$/.test(file) || /^---\r?\n/.test(content) || /<html[\s>]/i.test(content);
}

// Where each detected project's PAGES live, so files outside them (an old static template folder, docs, drafts) are not taken for site pages.
// Eleventy's input folder comes from its own config; the others use their fixed conventions. `at` is a nested project's folder ('' = root).
const ELEVENTY_CONFIGS = ['.eleventy.js', 'eleventy.config.js', 'eleventy.config.mjs', '.eleventy.cjs'];
export function siteRoots(framework, readSync) {
  const projects = [{ id: framework.id, at: '' }, ...(framework.nestedProjects || []).map((n) => ({ id: n.id, at: n.at }))];
  const roots = [];
  for (const { id, at } of projects) {
    const pre = at ? `${at}/` : '';
    if (id === 'eleventy') {
      const cfg = ELEVENTY_CONFIGS.map((c) => readSync(`${pre}${c}`)).find(Boolean) || '';
      const input = cfg.match(/\binput\s*:\s*["'`]([^"'`]+)["'`]/)?.[1]?.replace(/^\.\/?|\/$/g, '') || '';
      roots.push(`${pre}${input}`.replace(/\/$/, ''));
    } else if (id === 'astro') roots.push(`${pre}src/pages`, `${pre}src/content`);
    else if (id === 'nextjs') roots.push(`${pre}app`, `${pre}src/app`, `${pre}pages`, `${pre}src/pages`);
    else if (id === 'hugo') roots.push(`${pre}content`, `${pre}layouts`);
    else roots.push(at); // unknown layout: the whole project
  }
  return roots;
}
const underRoots = (dir, roots) => roots.some((r) => r === '' || dir === r || dir.startsWith(`${r}/`));

// The byte window a change touched: everything outside it must be identical.
function changedWindow(a, b) {
  let s = 0; while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0; while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  return { start: s, endOld: a.length - e };
}

// --- probes: the real adapter code, with a reader over the repository instead of the GitHub API ------------------------------------------
async function probeDataFamily(site, map, family, actionType, repo, tag = '') {
  const cfg = family.adapters[actionType];
  const page = `https://${hostOf(site)}${family.sampleRoute}`;
  const content = actionType === 'faq'
    ? { page, items: [{ question: T(PROBE.question, tag), answer: PROBE.answer }] }
    : { page, selectedTitle: T(PROBE.title, tag), metaDescription: T(PROBE.description, tag) };
  const adapter = await getAdapter(cfg.id);
  const fetchFile = async (_s, path) => { const c = await repo.read(path); return c == null ? null : { content: c }; };
  const r = await adapter.computeChange({ ...site, url_file_map: map }, { action_type: actionType, content }, fetchFile, 'probe');
  if (!r.ok) return { ok: false, reason: r.reason, error: r.error };
  // The text this config can write: a description-only mapping never receives the title.
  const probeText = T(actionType === 'faq' ? PROBE.question : (cfg.fields && !cfg.fields.title ? PROBE.description : PROBE.title), tag);
  const checks = [];
  checks.push({ check: 'probe text written', ok: r.newContent.includes(probeText) });
  // Confined: nothing outside the one data entry (data arrays) or the one exported record (data modules) changed.
  const old = r.oldContent ?? (await repo.read(cfg.dataFile));
  const w = changedWindow(old, r.newContent);
  let region; let label;
  if (cfg.id === 'data-array-content' && cfg.shape === 'flat-array') {
    region = findRootArrayBounds(old, cfg.format); label = `the list in ${cfg.dataFile}`;
  } else if (cfg.id === 'data-array-content') {
    const id = family.sampleRoute.replace(/\/$/, '').split('/').pop().slice((family.idPrefix || '').length);
    region = findObjectRange(old, cfg.idField || 'id', id, cfg.format); label = `entry "${id}"`;
  } else {
    const exp = findNamedExport(old, cfg.exportName); region = exp?.ok ? exp : null; label = `export ${cfg.exportName}`;
  }
  checks.push({ check: `change confined to ${label}`, ok: Boolean(region) && w.start >= region.start && w.endOld <= region.end + 1 });
  return { ok: checks.every((c) => c.ok), file: r.filePath, checks, newContent: r.newContent, route: family.sampleRoute, probeText };
}

async function probeNextMetadata(site, map, page, repo, tag = '') {
  const adapter = await getAdapter('nextjs-metadata-export');
  const fetchFile = async (_s, path) => { const c = await repo.read(path); return c == null ? null : { content: c }; };
  const r = await adapter.computeChange({ ...site, url_file_map: map }, { action_type: 'meta-title', content: { page: `https://${hostOf(site)}${page.route}`, selectedTitle: T(PROBE.title, tag) } }, fetchFile, 'probe');
  if (!r.ok) return { ok: false, reason: r.reason, error: r.error };
  const checks = [{ check: 'probe title written into the metadata object', ok: r.newContent.includes(T(PROBE.title, tag)) }];
  return { ok: checks.every((c) => c.ok), file: r.filePath, checks, newContent: r.newContent, route: page.route, probeText: T(PROBE.title, tag) };
}

// Template/markdown pages: the default implementer's own marker placement and splice, on one real page file.
async function probeTemplate(file, repo, tag = '') {
  const before = await repo.read(file);
  if (!before) return { ok: false, reason: 'file-not-found' };
  const { content } = ensureMarkers(before, { title: 'TITLE' }, file);
  const text = T(PROBE.title, tag);
  const spliced = spliceMarkers(content, { title: 'TITLE' }, { title: text });
  const after = spliced.content ?? spliced.newContent ?? null;
  if (!after || spliced.missingMarkers?.length) return { ok: false, reason: 'no-safe-marker', error: `no title marker could be placed in ${file}` };
  return { ok: after.includes(text), file, checks: [{ check: 'title marker placed and filled', ok: after.includes(text) }], newContent: after, probeText: text };
}

// --- the pass ----------------------------------------------------------------------------------------------------------------------------
export async function runOnboarding(site, { repo = githubRepo(site), build = null, audit = null } = {}) {
  const report = { site: { id: site.id ?? null, name: site.name ?? null, domain: site.website_domain ?? null }, stages: {}, profile: null, editingMethods: [], unresolved: [], probes: [], proposedMap: null, classification: null };
  const S = report.stages;

  // CONNECT
  let files;
  try { files = await repo.files(); } catch (err) { files = null; S.connect = stage('failed', { reason: err.message }); }
  if (!files?.length) {
    S.connect ??= stage('failed', { reason: 'repository could not be listed (no repo configured, or no access)' });
    report.classification = { level: CLASSIFICATION.MISSING_ACCESS, reasons: [S.connect.reason] };
    return report;
  }
  S.connect = stage('ok', { files: files.length, source: repo.kind });

  // DISCOVER: the existing discovery, with persistence and config writes captured instead of performed.
  const cache = new Map();
  const readAll = async (paths) => { await Promise.all(paths.filter((p) => !cache.has(p)).map(async (p) => cache.set(p, await repo.read(p)))); };
  await readAll(files.filter((f) => /(^|\/)(package\.json|next\.config\.[cm]?[jt]s|[\w-]+\.11tydata\.c?js|\.eleventy\.c?js|eleventy\.config\.[cm]?js)$|\.(njk|liquid|html|md|mdx|astro|hbs)$|(^|\/)_?data\/|(^|\/)page\.(t|j)sx?$|(^|\/)_includes\//.test(f) && !f.includes('node_modules/')));
  const readSync = (p) => (cache.has(p) ? cache.get(p) : null);
  const wouldSave = []; // discovery's url_file_map writes land here, never in the database
  const discovery = await runDiscovery({ ...site, repo_owner: site.repo_owner || 'local', repo_name: site.repo_name || 'checkout' }, {
    fetchTree: async () => ({ files, truncated: false }),
    fetchFile: async (_s, p) => { await readAll([p]); const c = readSync(p); return c == null ? null : { content: c }; },
    readFile: readSync,
    persist: async (_id, row) => ({ status: row.status }),
    summarize: async () => [],
    saveConfig: async (args) => { wouldSave.push(args); },
  });
  const tech = discovery.technology;
  S.discover = stage(discovery.ok ? 'ok' : 'failed', {
    framework: tech.framework ? { id: tech.framework.id, confidence: tech.framework.confidence.value, ambiguous: tech.framework.ambiguous, nested: tech.framework.nestedProjects } : null,
    contentPlatforms: tech.contentPlatforms, findings: discovery.findings.length,
  });

  // MAP: routes and where each family's content really comes from.
  const data = inferDataFamilies({ files, readFile: readSync });
  const staticRoutes = discovery.routes.routes.filter((r) => /\.(t|j)sx?$/.test(r.file || ''));
  const next = inferNextMetadataPages({ routes: staticRoutes, readFile: readSync });
  await readAll(keyedRecordImports({ families: discovery.routes.families, files, readFile: readSync }));
  const nextConfig = ['next.config.js', 'next.config.mjs', 'next.config.ts'].map((f) => readSync(f)).find(Boolean) || '';
  const nextTrailingSlash = /trailingSlash\s*:\s*true/.test(nextConfig);
  const keyed = inferKeyedRecordSources({ families: discovery.routes.families, files, readFile: readSync });
  // As families, so proposal and probing share one path: the route a sample key renders at, from the route regex itself.
  for (const k of keyed.sources) {
    data.families.push({ mechanism: k.mechanism, template: k.template, dataFile: k.dataFile, match: k.match, adapters: { [k.actionType]: k.adapter }, sampleRoute: routeFor(k.match, k.sampleKey, { trailingSlash: nextTrailingSlash }), evidence: k.evidence, confidence: k.confidence });
  }
  data.unresolved.push(...keyed.unresolved, ...inferHugoDataLookups({ files, readFile: readSync }).unresolved);
  const lists = inferPageDataLists({ files, readFile: readSync, routes: discovery.routes.routes });
  for (const l of lists.pages) {
    data.families.push({ mechanism: 'page-data-list', template: l.file, dataFile: l.adapters.faq.dataFile, match: null, page: { route: l.route, file: l.file }, adapters: l.adapters, sampleRoute: l.route.endsWith('/') ? l.route : `${l.route}/`, evidence: l.evidence, confidence: 0.9 });
  }
  data.unresolved.push(...lists.unresolved);
  const roots = tech.framework ? siteRoots(tech.framework, readSync) : [''];
  const pageTypes = discovery.structure.pageTypes.filter((pt) => !NOT_SITE_PAGES.test(pt.directory) && underRoots(pt.directory, roots));
  const outsideRoots = discovery.structure.pageTypes.filter((pt) => !NOT_SITE_PAGES.test(pt.directory) && !underRoots(pt.directory, roots)).map((pt) => pt.directory);
  S.map = stage('ok', {
    siteRoots: roots, ignoredOutsideRoots: outsideRoots,
    routes: discovery.routes.routes.length, routeFamilies: discovery.routes.families.length, pageTypes: pageTypes.length,
    dataFamilies: data.families.length, keyedRecordSources: keyed.sources.length, pageDataLists: lists.pages.length, nextMetadataPages: next.pages.length,
    dataSources: discovery.structure.dataSources.length, sharedInfrastructure: discovery.structure.sharedInfrastructure.length,
  });

  // UNDERSTAND: an editing method per content source, from the adapters that already exist.
  const methods = report.editingMethods;
  for (const f of data.families) {
    for (const type of Object.keys(f.adapters)) methods.push({ method: f.mechanism === 'keyed-record' ? 'data-module' : 'data-file', adapter: f.adapters[type].id, actionType: type, scope: f.match ?? f.page?.route, source: f.dataFile, mechanism: f.mechanism, confidence: f.confidence, evidence: f.evidence, family: f });
    if (!Object.keys(f.adapters).length) report.unresolved.push({ scope: f.match, source: f.dataFile, reason: 'data-bound pages, but no field the template renders could be matched to an adapter action (FAQ or title)' });
  }
  // Every static-metadata page is probed through the adapter itself; only pages it can really write are proposed, the rest are listed.
  const nextOk = [];
  for (const pg of next.pages) {
    const probeMap = proposeAdapterPages(site.url_file_map || {}, [pg]).map;
    const r = await probeNextMetadata(site, probeMap, pg, { read: async (p) => readSync(p) ?? repo.read(p) });
    if (r.ok) nextOk.push(pg); else report.unresolved.push({ scope: pg.route, source: pg.file, reason: `metadata not writable: ${r.error || r.reason}` });
  }
  next.pages = nextOk;
  if (nextOk.length) methods.push({ method: 'nextjs-metadata', adapter: 'nextjs-metadata-export', actionType: 'meta-title', scope: `${nextOk.length} page(s)`, source: nextOk[0].file, confidence: 0.9, evidence: nextOk[0].evidence, pages: nextOk });
  const dataObjects = [];
  for (const pg of inferPageDataObjects({ routes: staticRoutes, readFile: readSync })) {
    const adapter = await getAdapter('page-data-object');
    const fetchFile = async (_s, p) => { const c = readSync(p) ?? await repo.read(p); return c == null ? null : { content: c }; };
    const r = await adapter.computeChange({ ...site, url_file_map: proposeAdapterPages(site.url_file_map || {}, [pg]).map }, { action_type: 'faq', content: { page: `https://${hostOf(site)}${pg.route}`, items: [{ question: PROBE.question, answer: PROBE.answer }] } }, fetchFile, 'probe');
    if (r.ok) dataObjects.push(pg);
  }
  if (dataObjects.length) methods.push({ method: 'page-data-object', adapter: 'page-data-object', actionType: 'faq', scope: `${dataObjects.length} page(s)`, source: dataObjects[0].file, confidence: 0.9, evidence: dataObjects[0].evidence, pages: dataObjects });
  // Template and markdown pages are edited by the default implementers through markers; one sample per page type.
  for (const pt of pageTypes.slice(0, 12)) { // a sample per page type, at most 12: enough to prove the method, bounded for big sites
    // A dynamic-route template (`[slug].astro`) renders many pages from a content source; those pages are edited through that source.
    // A paginated template is the same case: it renders one page per data entry, and a marker in it would change all of them.
    const sample = pt.files?.find((f) => /\.(njk|liquid|html|md|mdx|astro|hbs)$/.test(f) && !/\[[^\]]+\]/.test(f) && !parsePagination(readSync(f) || '') && isEditablePage(f, readSync(f) || ''));
    if (sample) methods.push({ method: /\.mdx?$/.test(sample) ? 'markdown-front-matter' : 'template-markers', adapter: 'default (marker-merge)', actionType: 'meta-title', scope: pt.directory, source: sample, confidence: pt.confidence?.value ?? 0.7, evidence: pt.evidence });
  }
  for (const c of tech.contentPlatforms) {
    if (c.adapter) methods.push({ method: 'cms-api', adapter: c.adapter, actionType: 'meta-title', scope: c.id, source: 'cms', confidence: 0.6, evidence: c.evidence, needsCredentials: true });
    else report.unresolved.push({ scope: c.id, source: 'package.json', reason: c.kind === 'runtime-database' ? `pages rendered from ${c.id} rows are runtime data: no repository edit reaches them` : `${c.id} CMS detected: no adapter exists for it yet` });
  }
  report.unresolved.push(...data.unresolved.filter((u) => !/listing page/.test(u.reason)).map((u) => ({ scope: u.template, source: u.data, reason: u.reason, ...(u.adapterNeeded ? { adapterNeeded: u.adapterNeeded } : {}) })));
  report.unresolved.push(...next.unresolved.slice(0, 20).map((u) => ({ scope: u.route, source: u.file, reason: u.reason })));
  S.understand = stage(methods.length ? 'ok' : 'failed', { methods: [...new Set(methods.map((m) => m.method))], unresolved: report.unresolved.length });

  // PROFILE
  const existingMap = site.url_file_map || {};
  // Existing settings are kept unless the repository shows one cannot work; those are corrected in the proposal and listed.
  await readAll(files.filter((f) => /(^|\/)_data\/.*\.(json|js|cjs|mjs)$/.test(f)));
  const checked = checkDataSettings({ files, readFile: readSync, map: existingMap });
  report.settings = checked;
  const corrected = correctSettings(existingMap, checked.problems);
  const withPatterns = proposeAdapterPatterns(corrected.map, data.families.filter((f) => !f.page));
  const withPages = proposeAdapterPages(withPatterns.map, [...next.pages, ...dataObjects, ...data.families.filter((f) => f.page).map((f) => ({ ...f.page, adapters: f.adapters }))]);
  report.proposedMap = { map: withPages.map, added: [...withPatterns.added, ...withPages.added], corrected: corrected.corrected };
  report.profile = {
    framework: S.discover.framework, packageManager: tech.packageManager?.id ?? null, buildScripts: tech.buildScripts, deploymentTargets: tech.deploymentTargets.map((d) => d.id),
    templateLanguages: tech.templateLanguages.map((t) => t.id), contentPlatforms: tech.contentPlatforms.map((c) => `${c.id} (${c.kind})`),
    routes: { static: discovery.routes.routes.length, families: discovery.routes.families.map((f) => f.routePattern) },
    pageTypes: pageTypes.map((p) => ({ directory: p.directory, kind: p.kind, files: p.fileCount })),
    contentSources: data.families.map((f) => ({ route: f.match, dataFile: f.dataFile, mechanism: f.mechanism, fields: Object.fromEntries(Object.entries(f.adapters).map(([k, v]) => [k, v.itemsParentField ? `${v.itemsParentField}.${v.itemsField}` : v.itemsField || v.fields])) })),
    protectedAreas: discovery.structure.sharedInfrastructure.map((s) => s.path),
    designProfile: discovery.designProfile,
    unknowns: report.unresolved.map((u) => `${u.scope}: ${u.reason}`),
  };
  S.profile = stage('ok');

  // AUDIT: the live site's technical SEO/AEO/GEO, when a live auditor is supplied (it fetches the public site).
  if (audit) {
    try { S.audit = stage('ok', { result: await audit(site) }); } catch (err) { S.audit = stage('failed', { reason: err.message }); }
  } else S.audit = stage('skipped', { reason: 'no live audit requested (offline run)' });

  // ADAPT: one probe edit per editing method, through the real adapter code, against the proposed map.
  const map = withPages.map;
  const routeOfFile = new Map(discovery.routes.routes.map((r) => [r.file ?? r.sourceFile, r.route]));
  // Eleventy's default address for a page with no permalink: its path under the input folder (index -> folder). Discovery does not claim
  // it (it cannot see the input folder); here the input folder is read from the config, and the build check confirms the page exists.
  if (tech.framework?.id === 'eleventy' || tech.framework?.nestedProjects?.some((n) => n.id === 'eleventy')) {
    for (const root of roots.filter((r) => r !== '' || roots.length === 1)) {
      for (const f of files) {
        if (routeOfFile.has(f) || !/\.(njk|md|html|liquid)$/.test(f) || (root && !f.startsWith(`${root}/`)) || /(^|\/)_(includes|data|layouts)\//.test(f)) continue;
        const fm = readSync(f) || '';
        if (/^---[\s\S]*?^permalink:/m.test(fm) || parsePagination(fm)) continue;
        const rel = root ? f.slice(root.length + 1) : f;
        const route = `/${rel.replace(/\.(njk|md|html|liquid)$/, '').replace(/(^|\/)index$/, '')}/`.replace(/\/+/g, '/');
        routeOfFile.set(f, route);
      }
    }
  }
  const seen = new Set();
  for (const m of methods) {
    // Proven above by the adapter itself; the platform's own content fields are proven by the template drawing them.
    if (m.method === 'page-data-object' || !['faq', 'meta-title'].includes(m.actionType)) continue;
    const key = `${m.method}|${m.scope}|${m.actionType}`;
    if (seen.has(key)) continue; seen.add(key);
    let probe;
    if (m.method === 'data-file' || m.method === 'data-module') probe = m.family.sampleRoute ? await probeDataFamily(site, map, m.family, m.actionType, { read: async (p) => readSync(p) ?? repo.read(p) }, `p${seen.size}`) : { ok: false, reason: 'no sample route' };
    else if (m.method === 'nextjs-metadata') probe = await probeNextMetadata(site, map, m.pages[0], { read: async (p) => readSync(p) ?? repo.read(p) }, `p${seen.size}`);
    else if (m.method === 'cms-api') probe = { ok: null, reason: 'needs the CMS credentials; not probed offline' };
    else probe = { ...(await probeTemplate(m.source, { read: async (p) => readSync(p) ?? repo.read(p) }, `p${seen.size}`)), route: routeOfFile.get(m.source) ?? null };
    m.probe = { ok: probe.ok, reason: probe.reason ?? null, error: probe.error ?? null, file: probe.file ?? null, checks: probe.checks ?? [] };
    report.probes.push({ method: m.method, actionType: m.actionType, scope: m.scope, ...m.probe, route: probe.route ?? null, newContent: probe.newContent, probeText: probe.probeText });
  }
  const probed = report.probes.filter((p) => p.ok !== null);
  S.adapt = stage(probed.some((p) => p.ok) ? 'ok' : 'failed', { probes: probed.length, passed: probed.filter((p) => p.ok).length });

  // TEST + VALIDATE: build a throwaway copy with the probes applied and check the output (local checkouts only).
  if (build && repo.kind === 'local') {
    try { S.test = stage('ok', await build(repo.dir, report.probes.filter((p) => p.ok && p.route))); }
    catch (err) { S.test = stage('failed', { reason: err.message }); }
  } else S.test = stage('skipped', { reason: build ? 'builds run only on a local checkout' : 'no build requested' });
  S.validate = stage(probed.length && probed.every((p) => p.ok) && S.test.status !== 'failed' ? 'ok' : 'partial', {
    failedProbes: probed.filter((p) => !p.ok).map((p) => `${p.method} ${p.scope}: ${p.error || p.reason || p.checks.filter((c) => !c.ok).map((c) => c.check).join(', ')}`),
  });

  // READY
  report.classification = classify(report);
  for (const p of report.probes) delete p.newContent;
  for (const m of methods) { delete m.family; delete m.pages; }
  return report;
}

// The one verdict. Fully supported needs a confident stack, every editing method proven by a probe, the build (when run) to show the probes,
// and nothing on the site the engine could not place.
export function classify(report) {
  const S = report.stages;
  const fw = S.discover?.framework;
  const reasons = [];
  if (S.connect?.status !== 'ok') return { level: CLASSIFICATION.MISSING_ACCESS, reasons: [S.connect?.reason] };
  if (!fw) return { level: CLASSIFICATION.UNSUPPORTED, reasons: ['no known framework or static-site generator found'] };
  const probed = report.probes.filter((p) => p.ok !== null);
  if (!probed.some((p) => p.ok)) return { level: fw.confidence < 0.5 ? CLASSIFICATION.INSUFFICIENT : CLASSIFICATION.UNSUPPORTED, reasons: ['no editing method could be proven with a probe edit'] };
  if (fw.confidence < 0.85) reasons.push(`framework ${fw.id} at confidence ${fw.confidence}${fw.nested?.length ? ` (nested project: ${fw.nested.map((n) => `${n.id} at ${n.at}`).join(', ')})` : ''}`);
  if (probed.some((p) => !p.ok)) reasons.push(`${probed.filter((p) => !p.ok).length} of ${probed.length} probe edit(s) failed`);
  if (report.unresolved.length) reasons.push(`${report.unresolved.length} content source(s) not mapped to an adapter`);
  if (report.settings?.problems.length) reasons.push(`${report.settings.problems.length} existing editing setting(s) do not match the site`);
  if (S.test?.status === 'failed') reasons.push(`build check failed: ${S.test.reason}`);
  if (S.test?.status === 'ok' && S.test.missing?.length) reasons.push(`${S.test.missing.length} probe(s) not visible in the built output`);
  // A page that changed because it shows the edited field (a title on a listing card) is reported per field, not counted as an accident.
  const unexplained = (S.test?.unintended || []).filter((u) => !u.causedBy || u.causedBy[0]?.startsWith('not attributable'));
  if (S.test?.status === 'ok' && unexplained.length) reasons.push(`${unexplained.length} other page(s) changed in the build with no probe text on them`);
  if (S.test?.status === 'ok' && S.test.introduced?.length) reasons.push(`${S.test.introduced.length} new problem(s) on the edited pages: ${S.test.introduced.slice(0, 3).join('; ')}`);
  return { level: reasons.length ? CLASSIFICATION.PARTIAL : CLASSIFICATION.SUPPORTED, reasons };
}
