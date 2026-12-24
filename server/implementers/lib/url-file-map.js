// Resolves a draft to a real file path in the site's repo using the explicit,
// human-populated `sites.url_file_map` config (see migration 028) — this
// module NEVER guesses a path from framework conventions. If nothing in the
// map matches, callers must treat that as an honest "not configured yet"
// failure (reason: 'no-file-mapping'), not attempt a fallback guess.

import { knownDomain, hostnameOf, siteOriginFor } from '../../agents/lib/site-domain.js';
import { urlInScope } from '../../agents/lib/site-scope.js';
import { JSON_EDIT_ACTIONS, jsonPostConfigFor } from './json-post-target.js';

// `pages`/`patterns` at the TOP of url_file_map are host-agnostic by
// original design — every site used to have exactly one hostname, so a bare
// path was the whole identity of a page. That stopped being true the moment
// a site could register more than one real hostname (additional_own_domains,
// migration 123 — a hero product on its own subdomain, e.g. Zunkiree Labs'
// edgex.zunkireelabs.com CRM alongside the main marketing site): `/` and
// `/contact/` exist on EVERY hostname, and without hostname in the identity,
// resolving edgex.zunkireelabs.com/ silently returned the MAIN site's
// homepage file — a real incident, not a hypothetical (dismissed
// recommendations 60-63/71/78-89 on site 1, 2026-08-24).
//
// Fix: hostname is now part of a page's identity, via a NEW,
// EXPLICIT-ONLY `url_file_map.hosts[hostname] = { pages, patterns }`
// namespace, resolved here — everything below this point (resolveFile,
// resolveAdapter, resolvePlacement, resolveLinkDataSources, isPageMapped)
// is unaffected: they all still just call getPageEntry/getMatchingPattern.
//
// Scoping rule, in order:
//   1. No hostname could be parsed from pageUrl (a bare path was passed —
//      every internal caller that already did this keeps working exactly as
//      before), OR the site has no `website_domain` configured yet (nothing
//      to compare a hostname against) -> LEGACY scope: the flat top-level
//      `pages`/`patterns`, unchanged, unscoped. This is what keeps every
//      existing single-hostname site's mappings working with zero migration.
//   2. hostname === the site's own primary website_domain -> PRIMARY scope:
//      also the flat top-level `pages`/`patterns` — the common case (one
//      hostname per site) behaves identically to before this change.
//   3. Any other hostname (a registered additional_own_domain, OR a foreign
//      one — this function does not itself distinguish the two; the
//      own-domain guard in discover-file-mapping.js's autoHealFileMapping is
//      what refuses a foreign one before ever reaching here) -> HOST scope:
//      `url_file_map.hosts[hostname]`, which starts empty and is populated
//      ONLY by an explicit config write. A path with no entry here resolves
//      to nothing, however identical it looks to a path the primary domain
//      already has mapped — that is the whole fix.
export function resolveHostScope(site, pageUrl) {
  const map = site?.url_file_map || {};
  const host = hostnameOf(pageUrl);
  const primary = knownDomain(site);
  if (!host || !primary || host === primary) {
    return { pages: map.pages || {}, patterns: map.patterns || [], scope: host && primary ? 'primary' : 'legacy', host: host || primary || null };
  }
  const hostMap = map.hosts?.[host];
  return { pages: hostMap?.pages || {}, patterns: hostMap?.patterns || [], scope: 'host', host };
}


// ONE SITE, SEVERAL APPS (real case: zennly.io is a Next.js marketplace at "/", "/search", "/providers/*", "/account/*" AND a separate
// Eleventy marketing site, web-zenly, served under "/businesses/*"). Two optional, explicit url_file_map settings describe it, so the agent
// never has to guess which repo a URL belongs to:
//
//   mounts:    [{ prefix: "/businesses" }]
//       The connected repo's pages are served under this public prefix. "/businesses/faq" is the repo's "/faq". Without this, every
//       lookup for a /businesses/... URL missed the map (the map still described the pre-move paths) and the agent reported "not mapped".
//
//   otherApps: [{ name: "zennly-marketplace", repo: "Zunkireelabs/zennly-marketplace", paths: ["/"], prefixes: ["/search", "/providers"] }]
//       URLs served by an app that is NOT the connected repo. Nothing may be drafted, applied or retried for them against this repo: a
//       change written to the wrong repo can only fail at apply time (or worse, land somewhere unrelated). resolveOwnership() reports it.
//
// Both are absent for every existing site, and then everything below behaves exactly as before.
function pathOf(pageUrl) {
  try { return new URL(pageUrl).pathname; } catch { return String(pageUrl || ''); }
}
const trimSlash = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

/** The path a page has INSIDE the connected repo: the public path with a configured mount prefix removed (or unchanged). */
export function mapPathOf(site, pageUrl) {
  const path = pathOf(pageUrl);
  for (const m of site?.url_file_map?.mounts || []) {
    const prefix = trimSlash(String(m?.prefix || ''));
    if (!prefix || prefix === '/') continue;
    const norm = trimSlash(path);
    if (norm === prefix) return '/';
    if (norm.startsWith(`${prefix}/`)) return path.slice(prefix.length) || '/';
  }
  return path;
}

/**
 * Who serves this URL? { owner: 'connected' } for the connected repo (the default), or
 * { owner: 'other', app, repo, message } when it is declared as another app's. Mount prefixes win: a URL under a mounted prefix is the
 * connected repo's, even if a broader otherApps entry would also match it.
 */
export function resolveOwnership(site, pageUrl) {
  const apps = site?.url_file_map?.otherApps;
  if (!Array.isArray(apps) || !apps.length || !pageUrl) return { owner: 'connected' };
  const path = trimSlash(pathOf(pageUrl));
  const mounted = mapPathOf(site, pageUrl) !== pathOf(pageUrl);
  if (mounted) return { owner: 'connected' };
  for (const app of apps) {
    const exact = (app.paths || []).some((p) => trimSlash(String(p)) === path);
    const prefixed = (app.prefixes || []).some((p) => { const q = trimSlash(String(p)); return path === q || path.startsWith(`${q}/`); });
    if (exact || prefixed) {
      return {
        owner: 'other', app: app.name || app.repo || 'another app', repo: app.repo || null,
        message: `This page is served by ${app.name || 'another app'}${app.repo ? ` (repo ${app.repo})` : ''}, not by the repository connected to this site, so SuperRank cannot change it from here. Connect that repository to this site, or make the change there by hand.`,
      };
    }
  }
  return { owner: 'connected' };
}

// Shared by every resolver below — normalizes a page URL to its pathname
// (with/without a trailing slash) and looks up the matching `pages` entry
// from the correct hostname scope (see resolveHostScope above), so both
// path-normalization AND host-scoping logic exist exactly once.
function getPageEntry(site, pageUrl) {
  if (!pageUrl) return null;
  if (resolveOwnership(site, pageUrl).owner === 'other') return null;
  if (!urlInScope(site, pageUrl)) return null; // path scope (migration 261): another site's page is never mapped to a file here
  const { pages } = resolveHostScope(site, pageUrl);
  const path = mapPathOf(site, pageUrl);
  const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path;
  // Map keys are written both ways ("/privacy-policy/" and "/faq"); a public URL may use either, so try the slashed form as well.
  return pages?.[path] || pages?.[normalized] || pages?.[`${normalized}/`] || null;
}

// The first `patterns[]` entry whose regex matches this URL, from the
// correct hostname scope — same matching logic resolveFile uses for file
// paths, shared here so pattern-level placement config (resolvePlacement
// below) can reuse it instead of a second regex-matching implementation.
export function getMatchingPattern(site, pageUrl) {
  if (!pageUrl) return null;
  if (resolveOwnership(site, pageUrl).owner === 'other') return null;
  if (!urlInScope(site, pageUrl)) return null;
  const { patterns } = resolveHostScope(site, pageUrl);
  const path = mapPathOf(site, pageUrl);
  const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path;
  for (const p of patterns || []) {
    if (!p.match) continue;
    const re = new RegExp(p.match);
    if (re.test(normalized) || re.test(path)) return p;
  }
  return null;
}

// A site's explicit, reasoned statement that an action type does NOT apply to a page or a family of pages, because the site's own
// template already provides it (a product page whose FAQ and FAQPage schema are rendered from its data file, a page whose front matter
// renders its FAQ). Declared in url_file_map.notApplicable as
//   [{ "match": "<regex on the path>", "actions": ["faq", "schema"], "reason": "why", "scope"?: "..." }]
// An entry without a non-empty `reason`, a list of actions or a valid regex is ignored: a declaration must say why. Both the recommendation
// gate (no draft is made) and the config audit (the row is listed under its reason, not counted as a gap) read this, so they cannot disagree.
export function resolveNotApplicable(site, pageUrl, actionType) {
  const rules = site?.url_file_map?.notApplicable;
  if (!Array.isArray(rules) || !rules.length || !pageUrl || !actionType) return null;
  if (resolveOwnership(site, pageUrl).owner === 'other') return null;
  if (!urlInScope(site, pageUrl)) return null;
  const path = mapPathOf(site, pageUrl);
  const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path;
  for (const rule of rules) {
    if (!rule || typeof rule.match !== 'string' || !rule.match) continue;
    if (typeof rule.reason !== 'string' || !rule.reason.trim()) continue;
    if (!Array.isArray(rule.actions) || !(rule.actions.includes(actionType) || rule.actions.includes('*'))) continue;
    let re; try { re = new RegExp(rule.match); } catch { continue; }
    if (re.test(normalized) || re.test(path)) return { reason: rule.reason.trim(), match: rule.match };
  }
  return null;
}

// A site's explicit, reasoned statement that it does NOT create a kind of net-new page through SuperRank, because those pages are built and
// maintained by hand (Admizz's cookie-policy, terms-of-service and privacy-policy pages exist at their own URLs; its landing pages are hand-built
// and it has no generated-landing-page component; it has no locale routes for translation). Declared in
//   url_file_map.newContentNotApplicable: { "<action type>": "why" }
// An entry with an empty reason is ignored. The recommendation gate drops the type (no draft, nothing blocked, nothing to configure) and the
// config audit lists it under its reason instead of as an unconfigured target.
export function resolveNewContentNotApplicable(site, actionType) {
  const decl = site?.url_file_map?.newContentNotApplicable;
  if (!decl || typeof decl !== 'object' || Array.isArray(decl) || !actionType) return null;
  const reason = decl[actionType];
  return typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : null;
}

// Existing-page generators (schema, meta-title, faq, internal-links,
// translation) resolve against `pages` (exact match) then `patterns` (regex
// with $1-style capture-group substitution, for templated routes like
// /blog/:slug that a single exact-match entry per URL can't cover).
export function resolveFile(site, pageUrl) {
  const entry = getPageEntry(site, pageUrl);
  if (entry?.file) return entry.file;

  const pattern = getMatchingPattern(site, pageUrl);
  if (!pattern?.file) return null;

  const path = mapPathOf(site, pageUrl);
  const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path;
  const re = new RegExp(pattern.match);
  const m = normalized.match(re) || path.match(re);
  return m ? pattern.file.replace(/\$(\d+)/g, (_, n) => m[Number(n)] ?? '') : null;
}

/**
 * True when this page's file is a SHARED template: no page-specific entry, and the matching pattern points every URL at one fixed file
 * (no $1-style capture). A static, page-specific edit written into such a file would show on EVERY page that uses it (one category's
 * breadcrumb trail on all categories). Callers that write page-specific content must not do that; the fix there is code that builds the
 * value from the page's own data. A per-page entry, or a pattern whose file name carries the capture (one file per URL), is not shared.
 */
export function isSharedTemplateFile(site, pageUrl) {
  if (getPageEntry(site, pageUrl)?.file) return false;
  const pattern = getMatchingPattern(site, pageUrl);
  return Boolean(pattern?.file) && !/\$\d+/.test(pattern.file);
}

// Whether a (page, actionType) recommendation could ever actually apply —
// checked BEFORE a recommendation is persisted/surfaced (see
// agents/lib/recommendations.js's buildRecommendations) instead of only
// discovering "No url_file_map entry matches" at approve/apply time
// (backend.js/frontend.js's own resolveFile calls). Real incident: a
// /compare/:slug pattern configured `adapters` for faq/meta-title but not
// schema, so geo-signals.js's Review/AggregateRating schema finding kept
// generating an "auto-eligible" recommendation that failed every time
// someone tried to apply it. An adapter route is trusted on its own
// (without also requiring resolveFile) — an adapter's dataFile is a
// separate concern it validates itself, at apply time.
export function isPageMapped(site, pageUrl, actionType) {
  if (resolveAdapter(site, pageUrl, actionType)) return true;
  return !!resolveFile(site, pageUrl);
}

// Recommended, non-exhaustive slot vocabulary for placement config below —
// documentation/consistency only (e.g. a future UI dropdown), never
// validated against. A site is free to use any other string as a slot name.
export const STANDARD_SLOTS = [
  'metadata', 'head', 'hero', 'page-top', 'content',
  'related-content', 'faq', 'before-footer', 'page-end', 'site-root',
];

// Default slot per action type — WHERE a type conventionally belongs, not
// WHAT fields it produces (that knowledge stays entirely in
// lib/marker-merge.js; this module never hardcodes a type's field names).
// Types with no entry (blog-outline/landing-page/translation — net-new
// content, resolved via resolveNewContentTarget/resolveTranslationTarget
// below, never marker-based) simply have no default placement; that's a
// normal, expected outcome, not an error.
const DEFAULT_SLOT_BY_ACTION_TYPE = {
  'meta-title': 'metadata',
  'faq': 'faq',
  'schema': 'head',
  'internal-links': 'related-content',
  'llms-txt': 'site-root',
  'analytics-install': 'head',
};

// The real field name buildMergeValues() (marker-merge.js) expects for each
// marker-merge action type — same field->MARKER naming convention
// zunkireelabs-web's hand-authored `defaults.placements` already uses in
// production (e.g. faq -> FAQ, schema -> SCHEMA). Exported so backend.js's
// error-message helper (markerConfigExample) reads this instead of keeping
// its own drift-prone copy.
export const MARKER_FIELD_BY_ACTION_TYPE = {
  'meta-title': 'title',
  faq: 'faq',
  schema: 'schema',
  'internal-links': 'links',
  canonical: 'canonical',
  'open-graph': 'openGraph',
  'expand-content': 'expandedContent',
  // Deliberately the SAME field as expand-content — see refresh-content.js's
  // own comment: reusing the real, already-onboarded marker every site has
  // for expand-content, rather than requiring a second onboarding pass.
  'refresh-content': 'expandedContent',
  'qa-content': 'qaContent',
  breadcrumbs: 'breadcrumbSchema',
  table: 'table',
  cta: 'cta',
};

// None of these marker names are a genuine per-tenant naming choice — same
// reasoning analytics-install (the original, sole entry here) already
// established: there is exactly one real field per action type
// (MARKER_FIELD_BY_ACTION_TYPE above / marker-merge.js's
// ANALYTICS_PROVIDER_FIELDS), fixed by the generator itself, and no tenant
// has ever had a reason to want a different name for e.g. "the FAQ marker."
// Until this covered every marker-merge type, only Zunkiree Labs (the one
// site with a hand-authored `defaults.placements` block) could ever get a
// draft to apply for these action types — every OTHER newly connected site
// (e.g. Admizz, the first Next.js/App-Router site onboarded) had file paths
// mapped by discovery but resolveMarkers() returned null for all of them,
// silently blocking every draft with no visible error. Requiring a human to
// hand-author the same generic block per site is exactly the class of
// pointless manual step `defaults.placements` inheritance already exists to
// avoid — so these are now ALL built-in platform defaults, used only as the
// last resort (a site-level, page-level, or pattern-level config a human (or
// discovery) actually wrote always wins — see the resolution order below).
// A site that genuinely wants different marker names still can, by
// configuring `defaults.placements[actionType]` explicitly.
//
// Not simply `field.toUpperCase()` — Zunkiree Labs' real, already-live
// config names `internal-links`' marker INTERNALLINKS (the action type),
// not LINKS (the field), and there is no reason to invent a new, different
// name now rather than match the one convention already proven in
// production. Every other entry does happen to equal field.toUpperCase();
// spelled out explicitly anyway so this table is never silently wrong for
// the next field whose name doesn't match its action type either.
const MARKER_NAME_BY_ACTION_TYPE = {
  'meta-title': 'TITLE',
  faq: 'FAQ',
  schema: 'SCHEMA',
  'internal-links': 'INTERNALLINKS',
  canonical: 'CANONICAL',
  'open-graph': 'OPENGRAPH',
  'expand-content': 'EXPANDEDCONTENT',
  'refresh-content': 'EXPANDEDCONTENT',
  'qa-content': 'QACONTENT',
  breadcrumbs: 'BREADCRUMBSCHEMA',
  table: 'TABLE',
  cta: 'CTA',
};

const PLATFORM_DEFAULT_MARKERS = {
  ...Object.fromEntries(
    Object.entries(MARKER_FIELD_BY_ACTION_TYPE).map(([actionType, field]) => [actionType, { [field]: MARKER_NAME_BY_ACTION_TYPE[actionType] }])
  ),
  'analytics-install': { analyticsScriptGa4: 'ANALYTICSSCRIPTGA4', analyticsScriptFacebookPixel: 'ANALYTICSSCRIPTFACEBOOKPIXEL' },
  // meta-title is the one marker-merge action type with TWO real fields, not
  // one — marker-merge.js's buildMergeValues sets both `title` and (when the
  // draft has one) a meta-description value on `values`. The generic
  // single-field derivation above (MARKER_FIELD_BY_ACTION_TYPE has exactly
  // one field per actionType, for every OTHER action type here) silently
  // dropped the description field from this map entirely, so spliceMarkers —
  // which only ever iterates markerMap's OWN keys, never values' — never
  // even looked at the drafted description, regardless of retries. Confirmed
  // live on site 1: title updated correctly (its "TITLE" marker exists and
  // matches the shipped draft) on every one of ~10 meta-title
  // recommendations, but each page's `description:` front-matter field
  // carried no marker at all and a value matching neither draft ever
  // generated — the field was never once written, so every post-ship
  // verification pass re-found "Meta description length" still broken and
  // kept re-drafting forever.
  //
  // The field key here is `description`, not `metaDescription` (the
  // generator's own draft.content field name) — deliberately, to match
  // `title`'s own precedent: LINE_CONVENTION_FIELDS/insertLineMarker find an
  // existing front-matter field by searching for a literal `${field}:` line,
  // and every SSG convention this platform targets (Eleventy/Jekyll/Hugo/
  // 11ty) names that field `description:`, never `metaDescription:`. Using
  // the generator's internal name here would search for a front-matter key
  // that never exists, failing exactly the same way this bug already did.
  // buildMergeValues maps the generator's `metaDescription` onto this
  // `description` marker field for exactly this reason — see its own
  // comment. A site that wants a different name for this marker can still
  // override it via `defaults.placements['meta-title'].markers`, same as any
  // other field.
  'meta-title': { title: 'TITLE', description: 'METADESCRIPTION' },
};

// Single source of truth for "where does this (page, action type) land."
// Resolution order, highest priority first:
//   1. page-level `pages[url].placements[actionType]` — { slot?, markers }
//   2. pattern-level `patterns[].placements[actionType]` — same shape,
//      applies to every URL that pattern matches (e.g. one config entry
//      covers every /blog/:slug post instead of configuring each one
//      individually — mirrors how resolveFile already resolves a file path
//      for an unconfigured page via the matching pattern)
//   3. site-level `defaults.placements[actionType]` — same shape, inherited
//      by every page that doesn't set its own (configuration inheritance,
//      for conventions a whole site shares instead of repeating per page)
//   4. legacy flat `pages[url].markers` (pre-placement config, read
//      unmodified — full backward compatibility, no migration required)
//   5. nothing configured — { slot: <default or null>, markers: null }
// `markers` is always a raw `{field: markerName}` object exactly as the
// config author wrote it; this resolver has zero knowledge of which fields
// a given action type actually produces — lib/marker-merge.js's
// spliceMarkers already filters marker entries by whatever fields are
// present in the built values, so that coupling never needs to exist here.
// Marker NAMES are fixed strings, not $1-substituted like resolveFile's
// file paths — a shared marker convention (e.g. "TITLE") is exactly the
// point of configuring it once at the pattern level.
// A meta-title placement that names only `title` (site 1's defaults did) used to drop the description marker entirely, so every draft's
// meta description was silently never written and its own pre-ship check then refused it ("descriptionFound":false). The description marker
// is part of a meta-title change; a config that overrides the title marker's name keeps the platform's description marker.
function withDefaultDescriptionMarker(actionType, markers) {
  if (actionType !== 'meta-title' || !markers || typeof markers !== 'object' || 'description' in markers) return markers;
  return { ...markers, description: PLATFORM_DEFAULT_MARKERS['meta-title'].description };
}

export function resolvePlacement(site, pageUrl, actionType) {
  const defaultSlot = DEFAULT_SLOT_BY_ACTION_TYPE[actionType] || null;
  const entry = getPageEntry(site, pageUrl);

  // A configured placement may also name the FILE this action type is written to (`file`, with $1-style groups when it sits on a pattern) and
  // the front-matter KEY a line field lives under when it is not the field's own name (`lineKeys: { description: 'metaDescription' }`: a site whose
  // layout renders `<meta name="description" content="{{ metaDescription }}">`). Read only from configuration, never from the platform defaults, so a
  // project that sets none behaves exactly as before. A placement that names a file or keys but no markers gets the platform's default marker names.
  const fromConfigured = (c) => ({
    slot: c.slot || defaultSlot,
    markers: withDefaultDescriptionMarker(actionType, c.markers || ((c.file || c.lineKeys) ? (PLATFORM_DEFAULT_MARKERS[actionType] || null) : null)),
    file: c.file || null,
    lineKeys: c.lineKeys || null,
  });

  const pageConfigured = entry?.placements?.[actionType];
  if (pageConfigured) return fromConfigured(pageConfigured);

  const patternConfigured = getMatchingPattern(site, pageUrl)?.placements?.[actionType];
  if (patternConfigured) return fromConfigured(patternConfigured);

  const siteConfigured = site.url_file_map?.defaults?.placements?.[actionType];
  if (siteConfigured) return fromConfigured(siteConfigured);

  if (entry?.markers) return { slot: defaultSlot, markers: entry.markers, file: null, lineKeys: null };

  return { slot: defaultSlot, markers: PLATFORM_DEFAULT_MARKERS[actionType] || null, file: null, lineKeys: null };
}

// The file a marker-merge draft of THIS action type is written to. The page's own file (resolveFile) unless a configured placement names
// another one: an Eleventy site whose `<head>` lives in a per-page include (`src/_includes/heads/<page>.njk`) sends open-graph and canonical
// there, and the title, which lives in the page's front matter, stays on the page file. `$1`-style groups in a pattern-level file are
// filled from that pattern's own match, so one entry covers a family of pages. No configured file: exactly resolveFile.
export function resolveActionFile(site, pageUrl, actionType) {
  if (!urlInScope(site, pageUrl)) return null;
  const placement = resolvePlacementFile(site, pageUrl, actionType);
  return placement || resolveFile(site, pageUrl);
}

function resolvePlacementFile(site, pageUrl, actionType) {
  const entry = getPageEntry(site, pageUrl);
  const pageFile = entry?.placements?.[actionType]?.file;
  if (pageFile) return pageFile;

  const pattern = getMatchingPattern(site, pageUrl);
  const patternFile = pattern?.placements?.[actionType]?.file;
  if (patternFile) {
    let path;
    try { path = new URL(pageUrl).pathname; } catch { path = String(pageUrl); }
    const normalized = path.length > 1 ? path.replace(/\/+$/, '') : path;
    const re = new RegExp(pattern.match);
    const m = normalized.match(re) || path.match(re);
    return m ? patternFile.replace(/\$(\d+)/g, (_, n) => m[Number(n)] ?? '') : null;
  }

  return site.url_file_map?.defaults?.placements?.[actionType]?.file || null;
}

// The front-matter key a LINE field is written under when it differs from the field's own name (`description` -> `metaDescription`), or null.
export function resolveLineKeys(site, pageUrl, actionType) {
  return resolvePlacement(site, pageUrl, actionType).lineKeys;
}

// Marker names for a splice-based merge (meta-title/faq — see
// implementers/lib/marker-merge.js), e.g. { title: "TITLE", faq: "FAQ" }.
// Thin projection of resolvePlacement — kept as its own export since most
// callers (backend.js) only ever need the markers, not the slot.
export function resolveMarkers(site, pageUrl, actionType) {
  return resolvePlacement(site, pageUrl, actionType).markers;
}

// Adapter routing: whether a (page, action type) is routed to a named
// adapter (server/implementers/adapters/<id>.js) instead of the default
// backend/frontend implementer. This is a routing/integration decision
// (which framework-specific code owns writing the change), not a content-
// placement judgment call — so unlike render mode below, it stays explicit,
// static config; there's no "evidence in the page" that tells you which
// adapter to use. `url_file_map.pages[url].adapters` (or `.patterns[].adapters`
// for a whole family of pages sharing one data-driven target, e.g. every
// /locations/:slug/ page routing to the same generic data-array adapter)
// shape: { [actionType]: { id: 'adapter-id', ...adapter-specific params } }
// — e.g. data-array-content.js expects { id, format, dataFile, idField,
// itemsField }. The object (not just a bare id string) is what makes the
// adapter itself generic/reusable across tenants: which FILE and which
// FIELD NAMES to use are per-site config, never hardcoded in the adapter's
// own code. Page-level wins over pattern-level. No config → no adapter,
// default routing.
//
// This is the deliberate seam for "content-only" generation: an adapter
// writes pure structured content into a file the SITE's own template
// already renders with its own current styling (see
// adapters/data-array-content.js), never HTML/CSS. The default routing —
// marker-merge.js splicing a componentTemplates-supplied HTML template — is
// the correct, permanent fallback for any (site, page, action type) that
// has no real site-side component to write into yet, not a mechanism to
// eliminate outright. Expect this fallback's footprint to shrink over time
// as more pages grow real, data-driven components (and more adapter config
// gets added here to route to them) — never auto-detected or LLM-guessed:
// a wrong adapter-routing guess can corrupt a file every page's build
// imports (breaking the whole site's build), a materially higher blast
// radius than a wrong render-mode guess below, which affects one page.
export function resolveAdapter(site, pageUrl, actionType) {
  const entry = getPageEntry(site, pageUrl);
  if (entry?.adapters?.[actionType]) return entry.adapters[actionType];
  const own = getMatchingPattern(site, pageUrl)?.adapters?.[actionType];
  if (own) return own;
  // A page that is a JSON blog post (the site's own blog settings say so) is edited in its post file, with no map entry of its own.
  return JSON_EDIT_ACTIONS.includes(actionType) && resolveOwnership(site, pageUrl).owner !== 'other' ? jsonPostConfigFor(site, pageUrl) : null;
}

// Additional candidate files broken-link-fix's Layer 1 should also check for
// a page, beyond the page's own mapped template file (resolveFile above) —
// for a link that's rendered by a SHARED layout from a data array, not
// hardcoded in the page's own file at all (e.g. zunkireelabs-web's product
// pages: `src/pages/products/<id>.njk` is just front-matter, the real
// "Resources" links render from `src/_data/productsDetails.json`'s
// `resources[]`, via the shared `product.njk` layout — confirmed 2026-08-10
// investigating a stuck broken-link-fix draft where neither the mapped page
// file nor GitHub code search could find the link). Unlike resolveAdapter,
// this is never a full replacement for who writes the change — it's purely
// more places to LOOK, so backend.js's own Layer 1 still tries resolveFile's
// page-template file first, same file-content-plus-regex verification
// either way (never trusted on config alone). Shape: [{ dataFile, itemsField,
// urlField, format? }, ...] — `format` defaults to 'json-array' (see
// js-data-splice.js's removeArrayItemByField, the only format it supports
// today). The per-entry id to match within dataFile is always the page URL's
// own last path segment (same convention as adapters/data-array-content.js's
// idFromPageUrl) — no separate idField needed since every real case so far
// is "one entry per page, keyed by its own URL slug."
export function resolveLinkDataSources(site, pageUrl) {
  const entry = getPageEntry(site, pageUrl);
  if (entry?.linkDataSources) return entry.linkDataSources;
  return getMatchingPattern(site, pageUrl)?.linkDataSources || [];
}

// Same shape/discovery reasoning as resolveLinkDataSources above, for
// alt-text-inject.js's own version of the identical problem: an image's
// `src` (and, once configured, its `alt`) can be rendered from a shared
// data file via a template variable (`<img src="{{ service.heroImage }}"
// alt="">`) rather than hardcoded in the page's own file OR any file at
// all as literal text — confirmed on zunkireelabs-web's service pages
// (2026-09-11): `service.heroImage` in `servicesDetails.json` drives a
// build-time-hashed output filename (`/assets/images/data-systems-hero.webp`
// source -> `/assets/data-systems-hero-ByIjgOS7.webp` rendered), so no
// literal-text search, however complete, can ever find that `src` string —
// it was never written down anywhere as text. alt-text-inject's Layer 2
// (repo-local-search) correctly finds a shared LAYOUT that merely renders
// hardcoded `alt=""`, but the fix belongs in the DATA the layout reads, not
// the layout markup itself. Shape: [{ dataFile, srcField, altField,
// format? }, ...] — same id convention as linkDataSources (the page URL's
// own last path segment), `format` defaults to 'json-array'.
export function resolveAltTextDataSources(site, pageUrl) {
  const entry = getPageEntry(site, pageUrl);
  if (entry?.altTextDataSources) return entry.altTextDataSources;
  return getMatchingPattern(site, pageUrl)?.altTextDataSources || [];
}

// Render mode (visible vs. schema-only) is NOT resolved here, and
// deliberately has no static config surface — see
// implementers/lib/render-inspector.js. It's decided fresh on every call by
// inspecting the actual live file content (deterministic evidence first,
// LLM only when genuinely ambiguous), never read from a stored decision,
// so it always reflects the template's current state rather than whatever
// was true the last time someone looked.

// Net-new-content generators (blog-outline, landing-page) have no existing
// URL — resolves a deterministic new file path from the configured target
// directory/extension plus a slugified title.
// `filename` (optional) is for frameworks that route by DIRECTORY rather than
// by file — a Next.js App Router page lives at `dir/<slug>/page.tsx`, never
// at a flat `dir/<slug>.tsx`, unlike every flat-file target (Eleventy's
// `src/blog/<slug>.md`) this function was originally written for. When set,
// it names the fixed filename every new post's own directory contains;
// `extension` still describes what KIND of file that is (used by
// newcontent-contract.js's sibling matching), it just no longer participates
// in the path itself.
export function resolveNewContentTarget(site, actionType, title) {
  const target = site.url_file_map?.newContentTargets?.[actionType];
  if (!target?.dir || !target?.extension) return null;
  // A new page whose public URL falls outside this site's path scope would be written into another site's section.
  if (target.urlPattern?.includes('{slug}') && !urlInScope(site, target.urlPattern.replace('{slug}', slugifyTitle(title)))) return null;
  if (target.filename) return `${target.dir}/${slugifyTitle(title)}/${target.filename}`;
  return `${target.dir}/${slugifyTitle(title)}${target.extension}`;
}

// The single slug both the file path above and the public URL below derive
// from — they must agree, or a page gets written to one place and declares
// it lives at another.
// Exported so callers building something ELSE keyed on the same slug (e.g.
// frontend.js's generated-posts manifest entry) always derive it identically
// to the file path/URL above — never a second, driftable slugify call.
export function slugifyTitle(title) {
  return String(title || 'untitled')
    .toLowerCase().trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'untitled';
}

// The public URL path that same new page will live at — the other half of
// resolveNewContentTarget, and what lets a new page reach the site's sitemap
// without a second draft and a second PR.
//
// This exists because a static-site generator decides a page's URL at BUILD
// time from the page's own front matter, not from where its file sits.
// zunkireelabs-web's sitemap is src/sitemap.njk (permalink: /sitemap.xml)
// iterating collections.all, so every page Eleventy builds is already in the
// sitemap automatically and the sitemap file itself needs no edit — there is
// no sitemap.xml in the repo to edit. What a new page actually needs is a
// correct `permalink`. That site's own two directories show why it can't be
// inferred: src/blog/blog.json sets "permalink": "/blog/{{ page.fileSlug }}/"
// for every post (so blog posts are already correct), while src/pages/*.njk
// each carry their own explicit `permalink: /about/` with no directory
// default — a new file dropped into src/pages/ would publish at Eleventy's
// fallback /pages/<slug>/ and be listed in the sitemap at that wrong URL.
//
// `urlPattern` is therefore per-target CONFIG ("/services/{slug}/"), not
// inference: the directory -> URL mapping is a property of the site's build
// setup this code cannot observe, and a guessed URL is worse than none — it
// would publish a real page at a URL that 404s and then advertise that URL
// in the sitemap. No urlPattern (or an unusable one) returns null, and every
// caller falls back to exactly today's behavior: write the page, add no
// permalink, let the build decide.
// The `layout` a genuinely-new page should declare, so it renders inside the
// site's real chrome (navbar/footer/head) instead of as a bare document with
// correct content and no site around it.
//
// Resolved from the configured siteRoot.layoutTemplate by BASENAME, because
// that is what a layout front-matter value actually means: Eleventy resolves
// it relative to `dir.layouts`, not to the project root. Confirmed against
// the real repo rather than assumed — zunkireelabs-web's .eleventy.js sets
// dir.layouts = "_includes/layouts", its layoutTemplate config is
// "src/_includes/layouts/base.njk", and its own src/pages/about.njk declares
// exactly `layout: base.njk`.
//
// The per-target override exists for one real, non-hypothetical reason: a
// directory data file can already supply a layout for everything in that
// directory, and front matter OVERRIDES directory data. On this same site
// src/blog/blog.json sets "layout": "blog-post.njk" for every post, so
// emitting the generic site layout on a new blog post would silently
// downgrade it from the blog layout to the base one. Setting
// newContentTargets["blog-outline"].layout = null suppresses it for that
// target; a string overrides it outright.
//
// Nothing configured -> null -> the key is omitted and the build decides,
// exactly as today. Deliberately conservative: a layout name that doesn't
// resolve is not a cosmetic problem, it fails the site BUILD, so this only
// ever emits a name derived from real configuration, never a guess.
// The raw { dir, extension } a net-new target writes into — the same config
// resolveNewContentTarget builds a file path from, exposed on its own so
// newcontent-contract.js can read that directory's existing files without
// re-deriving the config or being handed an already-slugified path.
export function resolveNewContentTargetConfig(site, actionType) {
  const target = site?.url_file_map?.newContentTargets?.[actionType];
  if (!target?.dir || !target?.extension) return {};
  return {
    dir: target.dir, extension: target.extension, filename: target.filename || null,
    // "clone-sibling": a converted static site whose pages are made by copying a real post (lib/converted-blog-resolve.js). Absent for every other site.
    ...(target.mode === 'clone-sibling' ? { mode: 'clone-sibling', referencePage: target.referencePage || null, headDir: target.headDir || null, listingPage: target.listingPage || null, urlPattern: target.urlPattern || null, layouts: target.layouts || null, ...(target.hub ? { hub: target.hub } : {}), ...(target.nav ? { nav: target.nav } : {}), ...(target.sitemap ? { sitemap: target.sitemap } : {}) } : {}),
  };
}

// Is this site's page for `actionType` made FROM the site's own templates and real pages, so its design comes with it? True for a copy of a real
// page (mode clone-sibling) and for an Eleventy/Nunjucks post (.njk/.html written from the site's own posts, lib/njk-post.js). Such a page has no
// design to project from a captured profile, so the "does the captured design cover it" gate does not apply to it (design-completeness.js).
export function isTemplateDrivenTarget(site, actionType) {
  const cfg = resolveNewContentTargetConfig(site, actionType);
  if (!cfg.dir) return false;
  return cfg.mode === 'clone-sibling' || (['.njk', '.html'].includes(String(cfg.extension || '').toLowerCase()) && !cfg.filename);
}

export function resolveNewContentLayout(site, actionType) {
  const target = site?.url_file_map?.newContentTargets?.[actionType];
  // Explicit per-target config wins, including an explicit null/'' meaning
  // "this directory already supplies its own layout — do not emit one."
  if (target && 'layout' in target) return target.layout || null;

  const configured = site?.url_file_map?.siteRoot?.layoutTemplate;
  if (!configured) return null;
  const basename = configured.split('/').filter(Boolean).pop();
  return basename || null;
}

export function resolveNewContentUrl(site, actionType, title) {
  const urlPattern = site.url_file_map?.newContentTargets?.[actionType]?.urlPattern;
  if (!urlPattern || !urlPattern.includes('{slug}')) return null;
  const url = urlPattern.replace('{slug}', slugifyTitle(title));
  // Must be a site-root-relative path. Anything else — a full URL, a
  // traversal, a doubled separator from an empty segment — is malformed
  // config, not something to normalize into a guess.
  if (!url.startsWith('/') || url.includes('..') || url.includes('//')) return null;
  return url;
}

// The public URL of a page that was ACTUALLY written, from the file it went to: the file name is the slug the site's own router uses, so this stays right when the title was
// edited or its spelling was put right after the file name was chosen. Null when the site has no urlPattern or the path has no usable name.
export function resolveNewContentUrlForFile(site, actionType, filePath) {
  const cfg = site?.url_file_map?.newContentTargets?.[actionType];
  if (!cfg?.urlPattern || !String(cfg.urlPattern).includes('{slug}') || typeof filePath !== 'string' || !filePath) return null;
  // The file must sit inside the configured target folder, in the shape that target writes (<dir>/<slug><ext> or <dir>/<slug>/<filename>). A file anywhere else is not
  // a published page of this target, and a URL derived from its name would be a guess that checks a page that never existed.
  const dir = String(cfg.dir || '').replace(/\/+$/, '');
  const rest = dir && filePath.startsWith(dir + '/') ? filePath.slice(dir.length + 1).split('/').filter(Boolean) : null;
  if (!rest || rest.length !== (cfg.filename ? 2 : 1) || (cfg.filename && rest[1] !== cfg.filename)) return null;
  const parts = filePath.split('/').filter(Boolean);
  // A directory-per-page target (blog/<slug>/page.tsx) names the page by its folder; a flat target (blog/<slug>.md) by the file.
  const raw = cfg.filename ? parts[parts.length - 2] : (parts[parts.length - 1] || '').replace(/\.[^.]+$/, '');
  if (!raw || !/^[a-z0-9][a-z0-9-_]*$/i.test(raw)) return null;
  const url = String(cfg.urlPattern).replace('{slug}', raw);
  return url.startsWith('/') && !url.includes('..') && !url.includes('//') ? url : null;
}

// Where a merged blog post is live. When the draft recorded the file it wrote, ONLY that file decides (and a file outside the target folder gives null: no guess);
// the title-derived URL is the fallback solely for a draft that recorded no file at all.
export function newPostUrlFor(site, draft) {
  const file = draft.target_file_path || draft.content?.appliedFiles?.[0]?.filePath;
  if (file) return resolveNewContentUrlForFile(site, 'blog-outline', file);
  return resolveNewContentUrl(site, 'blog-outline', draft.content?.title || draft.content?.topic);
}

/** The full address of a merged blog post, or null (another kind of draft, or no address can be proven). */
export function newPostAddress(site, draft) {
  const path = draft?.action_type === 'blog-outline' ? newPostUrlFor(site, draft) : null;
  const origin = path ? siteOriginFor(site) : null;
  return origin ? new URL(path, origin).href : null;
}

// Where a page that SHOULD exist at `href` would have to be written, derived
// from the real files of its already-existing siblings rather than from
// per-target config.
//
// missing-page-create deliberately does not use resolveNewContentTarget's
// newContentTargets config, for two reasons. First, that config is one fixed
// dir+extension per action type, but a missing page can be missing from any
// section (/resources/, /blog/, /guides/) and each maps to a different
// directory — one config key cannot express that. Second, requiring new
// per-site config would gate this behind an onboarding step on every tenant,
// when the answer is already sitting in the url_file_map entries the
// siblings resolve through.
//
// The siblings passed here are the same ones dead-link-intent.js required
// before allowing creation at all, so if this returns null the caller has
// already lost nothing: it falls back to removing the link.
//
// The slug comes from the dead URL itself, never from a slugified title — the
// whole point is to make THAT href resolve, and a page written at any other
// slug would leave the original link just as broken.
export function resolveMissingPageTarget(site, href, siblings = []) {
  let slug;
  try {
    slug = new URL(href).pathname.split('/').filter(Boolean).pop() || '';
  } catch { return null; }
  // The slug lands in a repo path, so anything that could escape the target
  // directory or name a file we didn't intend disqualifies it outright.
  if (!slug || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(slug) || slug.includes('..')) return null;
  const bareSlug = slug.replace(/\.[a-zA-Z0-9]+$/, '');
  if (!bareSlug) return null;

  for (const sibling of siblings) {
    const file = resolveFile(site, sibling);
    if (!file) continue;
    const lastSlash = file.lastIndexOf('/');
    if (lastSlash < 0) continue;
    const dir = file.slice(0, lastSlash);
    const dot = file.lastIndexOf('.');
    const extension = dot > lastSlash ? file.slice(dot) : '';
    if (!extension) continue;
    return { filePath: `${dir}/${bareSlug}${extension}`, dir, extension, modelFile: file };
  }
  return null;
}

// Site-level (not per-page) targets — today only llms.txt/robots.txt.
export function resolveSiteRootFile(site, key) {
  return site.url_file_map?.siteRoot?.[key] || null;
}

// Onboarding-declared author/org avatar assets — one entry per avatar image
// a client site's own template renders, e.g.:
//   siteRoot.authorAvatars: [
//     { label: "Some Person", imagePath: "src/assets/images/team/person.webp", expectedFit: "circular-cover" },
//     { label: "Org Team", imagePath: "src/assets/images/logo-round.svg", expectedFit: "contain" },
//   ]
// expectedFit is the human-declared truth about how the template actually
// renders it — 'circular-cover' (rounded-full + object-cover, or any other
// crop-to-fill treatment) or 'contain' (natural aspect ratio preserved).
// audit-url-file-map.js uses this list plus avatar-aspect-check.js to catch
// a non-square image declared 'circular-cover' onboarding-time, instead of
// it being discovered by eye on a live page (see avatar-aspect-check.js's
// module comment for the real incident this exists to stop from repeating).
// Nothing here auto-discovers avatar assets — same manual-declaration
// discipline as every other siteRoot/newContentTargets field in this file.
//
// Restored 2026-09-07: commit f717350 (a blog-image hotlinking revert) also
// deleted this accessor, which that revert had nothing to do with, while
// leaving its only caller in audit-url-file-map.js intact — so the whole
// audit script crashed at import with "does not provide an export named
// resolveAuthorAvatars" and no site could be audited at all.
export function resolveAuthorAvatars(site) {
  return site.url_file_map?.siteRoot?.authorAvatars || [];
}

// Common language name -> ISO 639-1 code, for targetLanguage values an LLM
// might return as a full name (e.g. "Spanish") rather than a code. Best-
// effort only — an unrecognized name falls back to a short slug rather than
// failing, since the exact code matters less than the file simply landing
// somewhere real and reviewable.
const LANGUAGE_CODES = {
  spanish: 'es', french: 'fr', german: 'de', portuguese: 'pt', italian: 'it',
  japanese: 'ja', chinese: 'zh', 'simplified chinese': 'zh', 'traditional chinese': 'zh',
  korean: 'ko', arabic: 'ar', hindi: 'hi', nepali: 'ne', russian: 'ru', dutch: 'nl',
  vietnamese: 'vi', thai: 'th', indonesian: 'id', turkish: 'tr', polish: 'pl',
};
function languageCode(targetLanguage) {
  const norm = String(targetLanguage || '').trim().toLowerCase();
  if (!norm) return 'xx';
  if (/^[a-z]{2}$/.test(norm)) return norm; // already a 2-letter code
  if (LANGUAGE_CODES[norm]) return LANGUAGE_CODES[norm];
  return norm.replace(/[^a-z]/g, '').slice(0, 2) || 'xx';
}

// Translation has no `newContentTargets` entry of its own — its real target
// is a language-suffixed sibling of the SOURCE page's own real file
// (about.njk -> about.es.njk), derived from resolveFile's already-resolved
// path, not a separate directory/extension config. No existing route in
// this codebase's `pages`/`patterns` convention needs to know about
// translated variants ahead of time for this to work.
export function resolveTranslationTarget(sourcePath, targetLanguage) {
  if (!sourcePath) return null;
  const code = languageCode(targetLanguage);
  // Next.js App Router reserves the literal filename `page.(t|j)sx`/`page.js`
  // as its route-segment marker — a sibling FILE renamed `page.fr.tsx` is not
  // a recognized route at all (silently never served, not a build error),
  // unlike every other framework this function resolves for. The equivalent
  // "same page, another language" target there is a sibling DIRECTORY
  // suffixed with the language code, which keeps the reserved `page.tsx`
  // filename intact and gets Next.js its own real route (e.g. /about-fr).
  const appRouterMatch = sourcePath.match(/^(.*)\/(page\.(?:tsx|jsx|js))$/);
  if (appRouterMatch) {
    const [, dir, filename] = appRouterMatch;
    return `${dir}-${code}/${filename}`;
  }
  return sourcePath.replace(/(\.[^./]+)$/, `.${code}$1`);
}
