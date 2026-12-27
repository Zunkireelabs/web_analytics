import { getFileContent } from '../../github/client.js';
import { pushDraftBranch, getOrInitBatchBranch, baseBranch, batchBranchConflictError } from '../lib/github-ops.js';
import { resolveAdapter, resolveFile, getMatchingPattern, isSharedTemplateFile } from '../lib/url-file-map.js';
import { isDynamicRouteFile } from '../lib/page-source.js';
import { familyWriteAllowed } from '../lib/action-scope.js';
import { detectInsertionPoint, isJsxFile } from '../lib/structural-detect.js';
import {
  scanBalanced, findArrayFieldRange, findObjectFieldRange, spliceMarkedArray, parseManagedFaqItems,
  dedupeAndValidateFaqItems, diffFaqItems,
} from './lib/js-data-splice.js';
import { openPrWithSnapshot, rollbackFromSnapshot } from './lib/data-file-writer.js';

// A second Next.js App Router adapter, sibling to nextjs-metadata-export.js
// — for a different real shape found on the same repo (Admizz Education,
// confirmed 2026-09-11): a handful of pages (country/city landing pages —
// study-in-australia, birgunj, etc.) aren't authored as JSX body content at
// all. Each page.tsx builds one large local data object (e.g. `ausData`)
// and returns a single self-closing call into a shared template:
//   return <CountryPageTemplate data={ausData} blogPosts={blogPosts} />;
// structural-detect.js's detectJsxContainer correctly refuses these
// ('self-closing-root-no-body') — there is genuinely no JSX to insert
// markup into. But the real content isn't missing, it's just data-shaped:
// this adapter finds that SAME local object (by following the `data={...}`
// prop back to its `const <var> = {...}` declaration in the same file) and
// writes into its `faqItems` array field, reusing the exact array-splice
// primitives data-array-content.js already uses for shared _data files —
// same AI-managed-region-inside-the-array convention, so hand-authored FAQ
// items already on the page are never touched or reordered.
//
// Deliberately narrow, matching every other implementer here: only `faq`.
// `schema` has no equivalent — these templates render no JSON-LD today, and
// (per 2026-09-11 product decision) FAQPage schema for these pages is
// auto-derived from the same faqItems array by the template itself once
// wired, rather than drafted per page — see CountryPageTemplate.tsx /
// NepalVariantTemplate.tsx's own FAQPage <script> block. meta-title/
// canonical/open-graph already have a real Next.js adapter
// (nextjs-metadata-export.js) and are not handled here either.
//
// url_file_map config shape (patterns[].adapters.faq / pages[url].adapters.faq):
// just `{ "id": "page-data-object" }` — no per-site parameters, same as
// nextjs-metadata-export. Only ever applies where resolveFile() already
// resolves a real file (this adapter changes HOW the edit is made, not
// which file).

// A SECOND, explicit mode for pages whose content object is NOT declared in the page file but imported from a data module
// (Admizz's city pages: `import { birgunjData } from "@/data/cities/birgunj"`, FAQ at `faq.items` as { q, a }). Opt-in per page, nothing
// is inferred or followed automatically:
//   { "id": "page-data-object", "dataFile": "src/data/cities/birgunj.ts", "exportName": "birgunjData",
//     "itemsPath": ["faq", "items"], "itemKeys": { "question": "q", "answer": "a" } }
// `dataFile` must be a plain repo-relative source path (no `..`, no leading slash), `exportName` and every `itemsPath` segment a plain
// identifier. The edit is the same AI-managed region as everywhere else, written with the data file's own item key names. Without
// `dataFile` the adapter behaves exactly as before.
export const meta = {
  id: 'page-data-object',
  description: 'Writes faq items into a Next.js page\'s own local `const <var> = {...}` data object (the one passed as `data={...}` to a shared template component), for pages whose real content is data-shaped rather than JSX body content.',
};

const DATA_PROP_PATTERN = /<[A-Za-z][\w.]*\s+[^>]*\bdata=\{(\w+)\}/;
// The same hand-off written as a props spread: `return <GeneratedBlogPost {...post} />` (Admizz's generated blog and
// answer pages). `data={x}` is always tried first. A spread is only followed when the identifier resolves to a LOCAL
// `const <var> = {...}` in this file that carries a `faqItems` array — anything else is refused below, so an unrelated
// `<Foo {...props} />` can never be mistaken for a content object.
const SPREAD_PROP_PATTERN = /<[A-Z][\w.]*\s+[^>]*\{\.\.\.(\w+)\}/;
// GeneratedBlogPost renders its visible FAQ only when `faqSchemaOnly` is not true; with it set, faqItems feed the
// JSON-LD alone and the visible FAQ is written by hand in the body. This adapter's draft is rendered as a VISIBLE
// FAQ (renderMode 'visible'), so writing into such a page would publish schema with no matching on-page FAQ.
const FAQ_SCHEMA_ONLY_PATTERN = /["']?faqSchemaOnly["']?\s*:\s*true\b/;

// Finds the `data={<var>}` prop passed to whichever component this page
// returns, then the byte range of that var's own `const <var> = {...}`
// object literal — same two-step "follow a reference, then bound its
// object" shape findMetadataObjectRange (nextjs-metadata-export.js) uses
// for `export const metadata`, just starting from a JSX prop instead of an
// export name.
const DATA_FILE_RE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_@./-]+\.(?:ts|tsx|js|jsx|mjs)$/;
const IDENT_RE = /^[A-Za-z_$][\w$]*$/;

// Validates the explicit dataFile mode config. Returns { mode: 'local' } when there is no dataFile (the original behaviour).
export function readDataFileConfig(config) {
  if (!config || config.dataFile === undefined) return { ok: true, mode: 'local' };
  if (typeof config.dataFile !== 'string' || !DATA_FILE_RE.test(config.dataFile)) return { ok: false, error: `page-data-object "dataFile" must be a plain repo-relative .ts/.tsx/.js/.jsx/.mjs path (no "..", no leading slash); got ${JSON.stringify(config.dataFile)}.` };
  if (typeof config.exportName !== 'string' || !IDENT_RE.test(config.exportName)) return { ok: false, error: '"exportName" must be the exported object\'s identifier.' };
  const path = config.itemsPath === undefined ? ['faqItems'] : config.itemsPath;
  if (!Array.isArray(path) || !path.length || path.length > 4 || !path.every((x) => typeof x === 'string' && IDENT_RE.test(x))) return { ok: false, error: '"itemsPath" must be 1 to 4 plain property names, e.g. ["faq", "items"].' };
  const keys = config.itemKeys === undefined ? { question: 'question', answer: 'answer' } : config.itemKeys;
  if (!keys || !IDENT_RE.test(keys.question || '') || !IDENT_RE.test(keys.answer || '') || keys.question === keys.answer) return { ok: false, error: '"itemKeys" must name two different properties, e.g. { "question": "q", "answer": "a" }.' };
  return { ok: true, mode: 'dataFile', dataFile: config.dataFile, exportName: config.exportName, itemsPath: path, keys: { question: keys.question, answer: keys.answer } };
}

// Where a draft for this page is written, for the PR/rollback steps that only need the path.
export function targetFilePath(site, page, actionType = 'faq') {
  if (actionType === 'expand-content') {
    const e = readExpandConfig(resolveAdapter(site, page, 'expand-content'));
    if (e.ok && e.dataFile) return e.dataFile;
    return resolveFile(site, page);
  }
  const cfg = readDataFileConfig(resolveAdapter(site, page, 'faq'));
  if (cfg.ok && cfg.mode === 'dataFile') return cfg.dataFile;
  return resolveFile(site, page);
}

// The exported `const <name> = {...}` object in a data module, then the array at `itemsPath` inside it (walking nested objects).
function findExportedItemsArray(content, cfg) {
  const decl = new RegExp(`const\\s+${cfg.exportName}\\s*(?::\\s*[\\w.<>[\\], ]+)?\\s*=\\s*\\{`).exec(content);
  if (!decl) return { error: `no "const ${cfg.exportName} = {...}" declaration in ${cfg.dataFile}.` };
  const braceStart = decl.index + decl[0].length - 1;
  const end = scanBalanced(content, braceStart + 1, '{', '}');
  if (end === -1) return { error: `could not find the closing brace of ${cfg.exportName}.` };
  let obj = { start: braceStart, end };
  for (const seg of cfg.itemsPath.slice(0, -1)) {
    const next = findObjectFieldRange(content, obj, seg);
    if (!next) return { error: `"${seg}" is not an object property of ${cfg.exportName} (path ${cfg.itemsPath.join('.')}).` };
    obj = next;
  }
  const last = cfg.itemsPath[cfg.itemsPath.length - 1];
  const arr = findArrayFieldRange(content, obj, last);
  if (!arr) return { error: `${cfg.exportName}.${cfg.itemsPath.join('.')} is not an existing array in ${cfg.dataFile}.` };
  return { objRange: { start: braceStart, end }, arrayRange: arr };
}

function findPageDataObjectRange(content) {
  const propMatch = DATA_PROP_PATTERN.exec(content) || SPREAD_PROP_PATTERN.exec(content);
  if (!propMatch) return { range: null, varName: null, error: 'No JSX element in this file passes a `data={...}` prop (or a `{...obj}` spread) to a template component.' };
  const varName = propMatch[1];

  const declPattern = new RegExp(`const\\s+${varName}\\s*(?::\\s*[\\w.<>[\\], ]+)?\\s*=\\s*\\{`);
  const declMatch = declPattern.exec(content);
  if (!declMatch) return { range: null, varName, error: `Found "data={${varName}}" but no local "const ${varName} = {...}" declaration in this file — it may be imported from elsewhere, which this adapter does not follow.` };

  const braceStart = declMatch.index + declMatch[0].length - 1;
  const end = scanBalanced(content, braceStart + 1, '{', '}');
  if (end === -1) return { range: null, varName, error: `Could not find the closing brace of "const ${varName} = {...}".` };
  return { range: { start: braceStart, end }, varName, error: null };
}

// ---- INTERNAL LINKS into the page's own data object ------------------------------------------------------------------------------------------------------------------------
// A page whose whole body is one self-closing template call (`<GeneratedBlogPost {...post} />`) has no JSX to put a link block in, so the marker route refuses it. Its content is
// the data object's `sections` ({ heading, body } with a Markdown body the template renders in the site's own style), so the links are written there as ONE managed
// "Related guides" section: the template's own renderer, no template change, nothing hand-written touched. It goes before the post's closing "Sources" section when
// there is one (references stay last), at the end of `sections` otherwise, and re-applying replaces it in place.
const LINKS_SECTION_HEADING = 'Related guides';
const ALLOW_LINK_LIST_SECTION = false; // a bulleted list is never written; see computeLinksChange
const LINKS_KEYS = { question: 'heading', answer: 'body' };
// Its own marker name, so it can never be mistaken for (or replaced by) the FAQ adapter's managed region on a page that has both.
const LINKS_MARKERS = { start: '/* SEOAI:INTERNALLINKS:START */', end: '/* SEOAI:INTERNALLINKS:END */' };
const MANAGED_LINKS_RE = /[ \t]*\/\* SEOAI:INTERNALLINKS:START \*\/[\s\S]*?\/\* SEOAI:INTERNALLINKS:END \*\/[ \t]*\n?/;
/** Pure. True when the file carries OUR managed "Related guides" list (the markers are ours; a hand-written section is never matched). */
export const hasManagedLinksSection = (content) => MANAGED_LINKS_RE.test(content || '');
/** Pure. The file without our managed "Related guides" list; hand-written sections and the template's own related cards are untouched. */
export const withoutManagedLinksSection = (content) => String(content || '').replace(MANAGED_LINKS_RE, '');
const CLOSING_SECTION = /\{\s*["']?heading["']?\s*:\s*["'](?:sources?|references?)["']/gi;

/** Pure. The array range to splice into: the whole `sections` interior, or only what precedes a final Sources/References section. */
export function linksSectionRange(content, sectionsRange) {
  const interior = content.slice(sectionsRange.start, sectionsRange.end);
  let last = null; let m; CLOSING_SECTION.lastIndex = 0;
  while ((m = CLOSING_SECTION.exec(interior))) last = m;
  if (!last) return sectionsRange;
  const open = sectionsRange.start + last.index;
  const close = scanBalanced(content, open + 1, '{', '}');
  if (close === -1 || content.slice(close + 1, sectionsRange.end).replace(/[\s,]/g, '') !== '') return sectionsRange; // not the last element: append at the end instead
  const before = content.slice(sectionsRange.start, open).replace(/\s+$/, '');
  return { start: sectionsRange.start, end: sectionsRange.start + before.length };
}

const clean = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');
const mdSafeAnchor = (v) => clean(v).replace(/[\[\]]/g, '');

/** Pure. Markdown list for the suggestions not already linked from the file; { ok:false } when nothing is left to add. */
export function buildRelatedGuidesBody(suggestions, fileContent) {
  const have = (url) => new RegExp(`\\]\\(\\s*${String(url).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*[)\\s"]`, 'i').test(fileContent) || new RegExp(`href=["'{]\\s*${String(url).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(fileContent);
  const seen = new Set(); const lines = [];
  for (const sg of suggestions || []) {
    const url = clean(sg?.targetUrl); const anchor = mdSafeAnchor(sg?.anchorText);
    if (!url || !anchor || /\s/.test(url) || !/^(https?:\/\/|\/)/.test(url) || seen.has(url.toLowerCase())) continue;
    seen.add(url.toLowerCase());
    if (have(url)) continue;
    lines.push(`- [${anchor}](${url})`);
  }
  return lines.length ? { ok: true, body: lines.join('\n'), count: lines.length } : { ok: false };
}

// ---- INTERNAL LINKS as the template's own related cards --------------------------------------------------------------------------------------------------------------
// A template whose own source accepts a `relatedSlugs` list (Admizz GeneratedBlogPost, SRANK-49) draws those posts as cards in its existing Related Articles block. That is the ONLY
// way links are written into a data object: never a bulleted list. Whether a template takes it is a fact about the template, read from its source, never assumed.
const RELATED_FIELD = 'relatedSlugs';

/** Pure. The post slug a suggested link points at: the last path segment of a same-site URL (absolute on the site's own domain, or relative). null for anything else. */
export function slugOfTarget(url, domain) {
  const u = clean(url);
  if (!u) return null;
  let path = u;
  if (/^https?:\/\//i.test(u)) {
    try { const x = new URL(u); if (domain && x.hostname.replace(/^www\./, '') !== String(domain).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')) return null; path = x.pathname; } catch { return null; }
  } else if (!u.startsWith('/')) return null;
  const parts = path.split(/[?#]/)[0].split('/').filter(Boolean);
  return parts.length === 1 && /^[a-z0-9][a-z0-9-]*$/i.test(parts[0]) ? parts[0] : null;
}

/**
 * Can the data-object route carry internal links on this page? The ONE answer both the pre-draft gate and computeLinksChange use (SRANK-49: they disagreed,
 * so drafts were written for Admizz posts and refused at apply as "already linked").
 *   null          not a data-object page (one self-closing template call with a `sections` array): the normal route decides
 *   'accepts'     its template takes `relatedSlugs` and draws them as its own related cards
 *   'own-cards'   its template draws its own related cards and takes no hand-picked links (GeneratedBlogPost): nothing to draft
 *   'unknown'     a data-object page whose template could not be read
 *   'related-links' no `sections`, but the page's OWN object feeds a template that draws a `relatedLinks` list ({ label, href }) in its own "Related guides" card beside its Sources card (Admizz NepalVariantTemplate); a page with no `sources` is 'no-slot'
 *   'no-slot'     no `sections`, and the template takes no hand-picked links at all (Admizz CityLandingTemplate, or CountryPageTemplate before it has `relatedLinks`): adding one would be a design change
 * Never throws.
 */
export async function dataObjectLinksVerdict(site, filePath, fileContent, fetchFile = getFileContent, ref = baseBranch(site)) {
  try {
    if (!filePath || !isJsxFile(filePath) || !fileContent) return null;
    if (detectInsertionPoint(fileContent, filePath).reason !== 'self-closing-root-no-body') return null;
    if (!(DATA_PROP_PATTERN.test(fileContent) || SPREAD_PROP_PATTERN.test(fileContent))) return null;
    const { range } = findPageDataObjectRange(fileContent);
    const hasSections = Boolean(range && findArrayFieldRange(fileContent, range, 'sections'));
    if (hasSections && ALLOW_LINK_LIST_SECTION) return 'accepts';
    const tplPath = templateImportPath(fileContent);
    const tpl = tplPath ? await fetchFile(site, tplPath, ref).catch(() => null) : null;
    if (!tpl?.content) return hasSections ? 'unknown' : null; // unreadable proves nothing: the gate carries on, the apply step still refuses
    if (hasSections) return new RegExp(`\\b${RELATED_FIELD}\\b`).test(tpl.content) ? 'accepts' : 'own-cards';
    // The site only ever shows this box BESIDE a Sources box (all four Admizz pages that have it also have `sources`); alone it sits at half width, a layout the site never uses.
    // A page without sources gets no box: its related reading is the site's own category cards (StudyAbroadInsights), which need no hand-picked link.
    if (/\bdata\.relatedLinks\b/.test(tpl.content)) return !range ? 'unknown' : (/\bdata\.sources\b/.test(tpl.content) && !/\bsources\s*:/.test(fileContent.slice(range.start, range.end)) ? 'no-slot' : 'related-links'); // shortcut: an imported data module is not followed for links; add when a page needs it
    return /\bdata\.(relatedSlugs|relatedLinks|links)\b/.test(tpl.content) ? 'unknown' : 'no-slot';
  } catch { return null; }
}

/** Pure. How many items the page's own data object already has in `faqItems` (what its template shows as the visible FAQ, schema included). 0 when none or not a data-object page. */
export function dataObjectFaqCount(fileContent) {
  const { range } = findPageDataObjectRange(fileContent || '');
  const arr = range && findArrayFieldRange(fileContent, range, 'faqItems');
  return arr ? (fileContent.slice(arr.start, arr.end).match(/["']?question["']?\s*:/g) || []).length : 0;
}

// ---- INTERNAL LINKS into the template's own `relatedLinks` list ------------------------------------------------------------------------------------------------------------
// NepalVariantTemplate draws `data.relatedLinks` ({ label, href, description? }) as its own "Related guides" card. Links go there as one managed region at the end of the
// list (hand-written entries untouched, re-applying replaces the region); the field is created when the page has none yet. Same-site paths only.
const RELATED_LINKS_FIELD = 'relatedLinks';
const RELATED_LINKS_KEYS = { question: 'label', answer: 'href' };
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Pure. The site-relative path a suggestion points at ("/x/y"), or null when it is off-site, not a page path, or malformed. */
export function sitePathOfTarget(url, domain) {
  const u = clean(url);
  if (!u || /\s/.test(u)) return null;
  let path = u;
  if (/^https?:\/\//i.test(u)) {
    try { const x = new URL(u); if (!domain || x.hostname.replace(/^www\./, '') !== String(domain).replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')) return null; path = x.pathname; } catch { return null; }
  } else if (!u.startsWith('/') || u.startsWith('//')) return null;
  path = path.split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  return /^\/[a-z0-9/_-]*$/i.test(path) ? path : null;
}

/** Pure. { label, href } items (as question/answer for the splice) for suggestions the file does not already link; the page's own path is skipped. */
export function relatedLinkItems(suggestions, fileContent, domain, ownPath = null) {
  const items = []; const seen = new Set(ownPath ? [ownPath] : []);
  for (const sg of suggestions || []) {
    const href = sitePathOfTarget(sg?.targetUrl, domain); const label = clean(sg?.anchorText);
    if (!href || !label || seen.has(href)) continue;
    seen.add(href);
    if (new RegExp(`["']?href["']?\\s*:\\s*["']${escRe(href)}/?["']`).test(fileContent)) continue;
    items.push({ question: label, answer: href });
  }
  return items;
}

function computeRelatedLinksChange(site, page, draft, filePath, file) {
  const stripped = withoutManagedLinksSection(file.content);
  const items = relatedLinkItems(draft.content?.suggestions, stripped, site.website_domain, sitePathOfTarget(page, site.website_domain));
  if (!items.length) return { ok: false, reason: 'already-linked', error: 'This page already links to every suggested target, so nothing was added.' };
  const objRange = findPageDataObjectRange(file.content).range;
  let content = file.content;
  let arr = findArrayFieldRange(content, objRange, RELATED_LINKS_FIELD);
  if (!arr) { content = addEmptyArrayField(content, objRange, RELATED_LINKS_FIELD); arr = findArrayFieldRange(content, findPageDataObjectRange(content).range, RELATED_LINKS_FIELD); }
  const newContent = spliceMarkedArray(content, arr, items, 'js-export-array', RELATED_LINKS_KEYS, LINKS_MARKERS);
  return {
    ok: true, filePath, oldContent: file.content, newContent,
    changedRegions: [{ field: RELATED_LINKS_FIELD, markerName: 'AI-managed', before: '(previously AI-added links)', after: `${items.length} link(s) in the page's Related guides card` }],
  };
}

/**
 * The suggested targets that are real posts drawn by the SAME template as this page: a one-segment path alone is not a post (/register, /about,
 * /affiliate-dashboard all are). The target's own file must exist and make the same root template call.
 */
export async function realPostSlugs(site, suggestions, templatePath, fetchFile, ref) {
  const out = [];
  for (const sg of suggestions || []) {
    const slug = slugOfTarget(sg?.targetUrl, site.website_domain);
    if (!slug || out.includes(slug)) continue;
    const targetFile = resolveFile(site, `/${slug}`);
    const target = targetFile ? await fetchFile(site, targetFile, ref).catch(() => null) : null;
    if (target?.content && templateImportPath(target.content) === templatePath) out.push(slug);
  }
  return out;
}

/** Pure. The source path of the template component the page's root call imports through "@/", or null. */
export function templateImportPath(pageContent) {
  const call = /return\s*\(?\s*<\s*([A-Z][A-Za-z0-9]*)\b/.exec(pageContent || '');
  if (!call) return null;
  const imp = new RegExp(`import\\s+${call[1]}\\s+from\\s+["']@/([^"']+)["']`).exec(pageContent);
  return imp ? `src/${imp[1]}.tsx` : null;
}

/** Pure. Adds the slugs to the data object's `relatedSlugs` (creating the field after "slug" when absent), keeping the ones already there. null when nothing new. */
export function withRelatedSlugs(content, objRange, slugs) {
  const body = content.slice(objRange.start, objRange.end);
  const have = /["']?relatedSlugs["']?\s*:\s*\[([^\]]*)\]/.exec(body);
  const existing = have ? [...have[1].matchAll(/["']([^"']+)["']/g)].map((m) => m[1]) : [];
  const merged = [...new Set([...existing, ...slugs])];
  if (merged.length === existing.length) return null;
  const literal = `"${RELATED_FIELD}": [${merged.map((x) => `"${x}"`).join(', ')}]`;
  let nextBody;
  if (have) nextBody = body.replace(have[0], literal);
  else {
    const slugLine = /(\n[ \t]*["']?slug["']?\s*:\s*[^\n]*,)/.exec(body);
    if (!slugLine) return null;
    const indent = /\n([ \t]*)/.exec(slugLine[1])[1];
    nextBody = body.replace(slugLine[1], `${slugLine[1]}\n${indent}${literal},`);
  }
  return content.slice(0, objRange.start) + nextBody + content.slice(objRange.end);
}

async function computeLinksChange(site, draft, fetchFile, beforeRef) {
  const page = draft.content?.page || draft.input?.page;
  if (!page) return { ok: false, reason: 'draft-not-ready', error: 'Draft has no page URL' };
  const filePath = resolveFile(site, page);
  if (!filePath) return { ok: false, reason: 'no-file-mapping', error: `No url_file_map file mapping for ${page}` };
  const file = await fetchFile(site, filePath, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${beforeRef}".` };
  const { range: objRange, error: objError } = findPageDataObjectRange(file.content);
  if (!objRange) return { ok: false, reason: 'no-insertion-marker', error: `${filePath}: ${objError}` };
  const sections = findArrayFieldRange(file.content, objRange, 'sections');
  if (!sections) {
    const verdict = await dataObjectLinksVerdict(site, filePath, file.content, fetchFile, beforeRef);
    if (verdict === 'related-links') return computeRelatedLinksChange(site, page, draft, filePath, file);
    if (verdict === 'no-slot') return { ok: false, reason: 'already-linked', error: 'This page\'s template has no place for hand-picked links (it draws its own cards or none), so a list is not added.' };
    return { ok: false, reason: 'no-insertion-marker', error: `${filePath}'s data object has no "sections" array for the related-guides section to be written into.` };
  }
  // NEVER a bulleted "Related guides" list (Admizz, 2026-12-07: bare Markdown bullets in posts whose template draws its own Related Articles cards and whose own rule is that nothing adds
  // design to the page). If the page's template accepts `relatedSlugs`, the links go there and the template draws them as cards. If it does not, this is an ANSWER ("already linked"),
  // not a draft: it closes the recommendation instead of shipping a list that does not match the site.
  if (!ALLOW_LINK_LIST_SECTION) {
    // A bare list an earlier run wrote between OUR markers (Admizz, 2026-12-07) is taken out here, in the normal draft and PR flow: only the managed region goes.
    const stripped = withoutManagedLinksSection(file.content);
    const hadList = stripped !== file.content;
    const removal = { ok: true, filePath, oldContent: file.content, newContent: stripped, changedRegions: [{ field: 'sections', markerName: 'AI-managed', before: `${LINKS_SECTION_HEADING} (bulleted list added earlier)`, after: '(removed: the template draws its own related cards)' }] };
    if (await dataObjectLinksVerdict(site, filePath, stripped, fetchFile, beforeRef) !== 'accepts') {
      if (hadList) return removal;
      return { ok: false, reason: 'already-linked', error: 'This page\'s template shows related-article cards of its own and takes no hand-picked links, so a plain list of links is not added.' };
    }
    const slugs = await realPostSlugs(site, draft.content?.suggestions, templateImportPath(stripped), fetchFile, beforeRef);
    const withSlugs = slugs.length ? withRelatedSlugs(stripped, findPageDataObjectRange(stripped).range, slugs) : null;
    const newContent = withSlugs || (hadList ? stripped : null);
    if (!newContent) return { ok: false, reason: 'already-linked', error: 'This page already links to every suggested target, so nothing was added.' };
    return {
      ok: true, filePath, oldContent: file.content, newContent,
      changedRegions: [{ field: RELATED_FIELD, markerName: 'AI-managed', before: hadList ? '(earlier bulleted list)' : '(related cards)', after: withSlugs ? `${slugs.length} post(s) shown as related cards` : '(earlier list removed)' }],
    };
  }
  const built = buildRelatedGuidesBody(draft.content?.suggestions, file.content.replace(/\/\* SEOAI:INTERNALLINKS:START \*\/[\s\S]*?\/\* SEOAI:INTERNALLINKS:END \*\//, ''));
  if (!built.ok) return { ok: false, reason: 'already-linked', error: 'This page already links to every suggested target, so nothing was added.' };
  const range = linksSectionRange(file.content, sections);
  const item = { question: LINKS_SECTION_HEADING, answer: built.body };
  const newContent = spliceMarkedArray(file.content, range, [item], 'js-export-array', LINKS_KEYS, LINKS_MARKERS);
  return {
    ok: true, filePath, oldContent: file.content, newContent,
    changedRegions: [{ field: 'sections', markerName: 'AI-managed', before: '(previously AI-added section)', after: `${LINKS_SECTION_HEADING}: ${built.count} link(s)` }],
  };
}

/**
 * Whether internal links for this page go through this adapter: only when the marker route CANNOT work (the page's root is one self-closing template call) AND the page's data
 * object has a `sections` array to write into. Pages that take markers keep taking markers. Never throws: null/false means "use the normal route".
 */
async function hasSectionsRoute(site, page, fetchFile, ref, { orRelatedLinks = false } = {}) {
  try {
    const filePath = resolveFile(site, page);
    if (!filePath || !isJsxFile(filePath)) return false;
    const file = await fetchFile(site, filePath, ref);
    if (!file?.content) return false;
    if (detectInsertionPoint(file.content, filePath).reason !== 'self-closing-root-no-body') return false;
    const { range } = findPageDataObjectRange(file.content);
    if (range && findArrayFieldRange(file.content, range, 'sections')) return true;
    if (orRelatedLinks) return await dataObjectLinksVerdict(site, filePath, file.content, fetchFile, ref) === 'related-links';
    return Boolean(await templateExpandConfig(site, file.content, fetchFile, ref));
  } catch { return false; }
}
// Internal links also take a template's own `relatedLinks` list (NepalVariantTemplate).
export const canHandleInternalLinks = (site, page, fetchFile = getFileContent, ref = baseBranch(site)) => hasSectionsRoute(site, page, fetchFile, ref, { orRelatedLinks: true });

// ---- EXPANDED CONTENT into the page's own data object --------------------------------------------------------------------------------------------------------------------
// expand-content drafts are `{ heading, body }` sections. A page that is one self-closing template call has no JSX body to hold them, but its data object already has a list
// of sections the template renders in the site's own style, so the draft goes there: no template change, no new markup, nothing hand-written touched.
//   default            -> `sections: [{ heading, body }]` (Admizz GeneratedBlogPost; the body is the post's own Markdown)
//   explicit per page  -> url_file_map adapters['expand-content'] = { "id": "page-data-object", "field": "extraSections",
//                          "itemKeys": { "heading": "title", "body": "intro" }, "idKey": "id", "paragraphs": false,
//                          "dataFile": "src/data/cities/birgunj.ts", "exportName": "birgunjData" /* only when the object is exported from a data module */ }   (Admizz NepalVariantTemplate renders `extraSections` through its own GuideBlock)
// `paragraphs` says whether the template splits the body on blank lines into separate paragraphs. Absent/false = it prints the body in ONE paragraph, so the blank lines
// are collapsed to a single space rather than shipping text that renders run together. `sections` (Markdown) always keeps its paragraph breaks.
// The explicit form is opt-in per page, like every other mode here: whether a template renders that field is a fact about the template, so it is never inferred.
// The AI-managed region has its own marker, sits ABOVE a managed "Related guides" section and any closing Sources/References section, and re-applying replaces it in place.
const EXPAND_MARKERS = { start: '/* SEOAI:EXPAND:START */', end: '/* SEOAI:EXPAND:END */' };
const FIELD_RE = /^[A-Za-z_$][\w$]*$/;
const HTML_TAG = /<\/?[a-z][^>]*>/i;

/** Pure. Validates the per-page config; the default is the `sections` route. */
export function readExpandConfig(config) {
  const field = config?.field === undefined ? 'sections' : config.field;
  const keys = config?.itemKeys === undefined ? { heading: 'heading', body: 'body' } : config.itemKeys;
  const idKey = config?.idKey === undefined ? null : config.idKey;
  if (typeof field !== 'string' || !FIELD_RE.test(field)) return { ok: false, error: '"field" must be a plain property name, e.g. "extraSections".' };
  if (!keys || !FIELD_RE.test(keys.heading || '') || !FIELD_RE.test(keys.body || '') || keys.heading === keys.body) return { ok: false, error: '"itemKeys" must name two different properties, e.g. { "heading": "title", "body": "intro" }.' };
  if (idKey !== null && (typeof idKey !== 'string' || !FIELD_RE.test(idKey) || idKey === keys.heading || idKey === keys.body)) return { ok: false, error: '"idKey" must be a third plain property name, e.g. "id".' };
  if (config?.paragraphs !== undefined && typeof config.paragraphs !== 'boolean') return { ok: false, error: '"paragraphs" must be true or false.' };
  // Opt-in, like the FAQ route's dataFile mode: the page's content object is exported from a data module (Admizz's city pages) instead of declared in the page file.
  let dataFile = null; let exportName = null;
  if (config?.dataFile !== undefined) {
    const d = readDataFileConfig({ dataFile: config.dataFile, exportName: config.exportName });
    if (!d.ok) return { ok: false, error: d.error };
    dataFile = d.dataFile; exportName = d.exportName;
  }
  return { ok: true, field, keys, idKey, keepParagraphs: field === 'sections' || config?.paragraphs === true, dataFile, exportName };
}

/** Pure. { ok, items } from a draft's sections, or { ok:false, error }. Plain text / light Markdown only: HTML and tables have no representation in these fields. */
export function expandItemsFromDraft(sections, { idKey = null, keepParagraphs = true } = {}) {
  const list = Array.isArray(sections) ? sections : [];
  const items = []; const seen = new Set();
  for (const sec of list) {
    const heading = clean(sec?.heading); let body = typeof sec?.body === 'string' ? sec.body.replace(/\r\n/g, '\n').trim() : '';
    if (!keepParagraphs) body = body.replace(/\s*\n+\s*/g, ' ');
    if (!heading || !body) continue;
    if (sec.table) return { ok: false, error: `Section "${heading}" carries a table, which the page's data object cannot hold; the draft was not applied.` };
    if (HTML_TAG.test(heading) || HTML_TAG.test(body)) return { ok: false, error: `Section "${heading}" contains HTML; this route writes plain text or Markdown only, so the draft was not applied.` };
    const key = heading.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const item = { question: heading, answer: body };
    if (idKey) item.extra = { [idKey]: `${heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'section'}` };
    items.push(item);
  }
  return items.length ? { ok: true, items } : { ok: false, error: 'The draft has no usable section (each needs a heading and a body).' };
}

/** Pure. The exported `const <exportName> = {...}` object of a data module. */
export function findExportedObjectRange(content, { exportName, dataFile }) {
  const decl = new RegExp(`const\\s+${exportName}\\s*(?::\\s*[\\w.<>[\\], ]+)?\\s*=\\s*\\{`).exec(content);
  if (!decl) return { range: null, error: `no "const ${exportName} = {...}" declaration in ${dataFile}.` };
  const braceStart = decl.index + decl[0].length - 1;
  const end = scanBalanced(content, braceStart + 1, '{', '}');
  return end === -1 ? { range: null, error: `could not find the closing brace of ${exportName}.` } : { range: { start: braceStart, end }, error: null };
}

/** Pure. `field: []` appended as the object's last property, comma-safe, so the managed region can then be spliced in with the same marker every later apply replaces. */
export function addEmptyArrayField(content, objRange, field) {
  const interior = content.slice(objRange.start + 1, objRange.end);
  const trimmed = interior.replace(/\s+$/, '');
  const at = objRange.start + 1 + trimmed.length;
  return `${content.slice(0, at)}${trimmed.length && !trimmed.endsWith(',') ? ',' : ''}\n    ${field}: [],${content.slice(at)}`;
}

/** Pure. Where the expanded region goes inside `sections`: before a managed Related guides section and before a closing Sources/References section. */
export function expandSectionRange(content, sectionsRange) {
  const r = linksSectionRange(content, sectionsRange);
  const interior = content.slice(r.start, r.end);
  const at = interior.indexOf(LINKS_MARKERS.start);
  if (at < 0) return r;
  const before = interior.slice(0, at).replace(/\s+$/, '');
  return { start: r.start, end: r.start + before.length };
}

// A template's own extra-sections list, read from its source (Admizz NepalVariantTemplate: `data.extraSections` drawn by GuideBlock from section.id / .title / .intro,
// intro printed as ONE paragraph). Only for a page whose own object has no `sections`; an explicit adapters['expand-content'] config always wins. null when not proven.
const EXTRA_SECTIONS_CONFIG = { id: 'page-data-object', field: 'extraSections', itemKeys: { heading: 'title', body: 'intro' }, idKey: 'id', paragraphs: false };
export async function templateExpandConfig(site, pageContent, fetchFile, ref) {
  const { range } = findPageDataObjectRange(pageContent || '');
  if (!range || findArrayFieldRange(pageContent, range, 'sections')) return null;
  const tplPath = templateImportPath(pageContent);
  const tpl = tplPath ? await fetchFile(site, tplPath, ref).catch(() => null) : null;
  const src = tpl?.content || '';
  return /\bdata\.extraSections\b/.test(src) && ['id', 'title', 'intro'].every((k) => new RegExp(`\\bsection\\.${k}\\b`).test(src)) ? EXTRA_SECTIONS_CONFIG : null;
}

async function computeExpandChange(site, draft, fetchFile, beforeRef) {
  const page = draft.content?.page || draft.input?.page;
  if (!page) return { ok: false, reason: 'draft-not-ready', error: 'Draft has no page URL' };
  let rawCfg = resolveAdapter(site, page, 'expand-content');
  if (!rawCfg && resolveFile(site, page)) {
    const pageFile = await fetchFile(site, resolveFile(site, page), beforeRef);
    rawCfg = pageFile?.content ? await templateExpandConfig(site, pageFile.content, fetchFile, beforeRef) : null;
  }
  const cfg = readExpandConfig(rawCfg);
  if (!cfg.ok) return { ok: false, reason: 'invalid-config', error: cfg.error };
  const filePath = cfg.dataFile || resolveFile(site, page);
  if (!filePath) return { ok: false, reason: 'no-file-mapping', error: `No url_file_map file mapping for ${page}` };
  const built = expandItemsFromDraft(draft.content?.sections, { idKey: cfg.idKey, keepParagraphs: cfg.keepParagraphs });
  if (!built.ok) return { ok: false, reason: 'draft-not-ready', error: built.error };
  const file = await fetchFile(site, filePath, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${beforeRef}".` };
  const { range: objRange, error: objError } = cfg.dataFile ? findExportedObjectRange(file.content, cfg) : findPageDataObjectRange(file.content);
  if (!objRange) return { ok: false, reason: 'no-insertion-marker', error: `${filePath}: ${objError}` };
  const locate = (text) => (cfg.dataFile ? findExportedObjectRange(text, cfg).range : findPageDataObjectRange(text).range);
  const arrayRange = findArrayFieldRange(file.content, objRange, cfg.field);
  const keys = { question: cfg.keys.heading, answer: cfg.keys.body };
  let newContent;
  if (arrayRange) {
    newContent = spliceMarkedArray(file.content, cfg.field === 'sections' ? expandSectionRange(file.content, arrayRange) : arrayRange, built.items, 'js-export-array', keys, EXPAND_MARKERS);
  } else if (cfg.field !== 'sections') {
    // The template is declared (by config) to render this field; the page's object just does not carry it yet. Adding the property is a data edit, not a template change.
    const withField = addEmptyArrayField(file.content, objRange, cfg.field);
    const created = findArrayFieldRange(withField, locate(withField), cfg.field);
    newContent = spliceMarkedArray(withField, created, built.items, 'js-export-array', keys, EXPAND_MARKERS);
  } else {
    return { ok: false, reason: 'no-insertion-marker', error: `${filePath}'s data object has no "sections" array for the expanded content to be written into.` };
  }
  return {
    ok: true, filePath, oldContent: file.content, newContent,
    changedRegions: [{ field: cfg.field, markerName: 'AI-managed', before: '(previously AI-added sections)', after: built.items.map((i) => i.question).join(' | ') }],
  };
}

/**
 * Whether expanded content for this page goes through this adapter by default: same condition as internal links (the marker route cannot work because the page is one
 * self-closing template call, and the data object has a `sections` array). An explicit adapters['expand-content'] config bypasses this and is resolved by the caller.
 */
// Also a template's own `extraSections` list (templateExpandConfig).
export const canHandleExpandContent = (site, page, fetchFile = getFileContent, ref = baseBranch(site)) => hasSectionsRoute(site, page, fetchFile, ref);

/**
 * Pure. Why writing this page's content into `filePath` would put it on other pages too, or null when the file is the page's own data entry.
 * A shared file is: a [param] route or fixed-file pattern target, or a data module configured on a whole pattern.
 */
export function sharedDataWriteError(site, page, actionType, filePath) {
  if (familyWriteAllowed(site, page, actionType)) return null;
  const config = resolveAdapter(site, page, actionType);
  const shared = config?.dataFile
    ? getMatchingPattern(site, page)?.adapters?.[actionType] === config
    : isSharedTemplateFile(site, page) || isDynamicRouteFile(filePath);
  return shared ? `${filePath} is used by more than one page, so ${page}'s content written there would appear on all of them. Configure this page's own data entry.` : null;
}

/** Whether a FAQ with no configured adapter can go into the page's own data object: one template call, an existing `faqItems` the template draws, not yet a visible FAQ. */
export async function canHandleFaq(site, page, fetchFile = getFileContent, ref = baseBranch(site)) {
  try {
    const filePath = resolveFile(site, page);
    if (!filePath || !isJsxFile(filePath) || sharedDataWriteError(site, page, 'faq', filePath)) return false;
    const content = (await fetchFile(site, filePath, ref))?.content;
    if (!content || detectInsertionPoint(content, filePath).reason !== 'self-closing-root-no-body') return false;
    const { range } = findPageDataObjectRange(content);
    if (!range || !findArrayFieldRange(content, range, 'faqItems') || FAQ_SCHEMA_ONLY_PATTERN.test(content.slice(range.start, range.end))) return false;
    if (dataObjectFaqCount(content) >= 2) return false;
    const tplPath = templateImportPath(content);
    const tpl = tplPath ? await fetchFile(site, tplPath, ref) : null;
    return /\bfaqItems\b/.test(tpl?.content || '');
  } catch { return false; }
}

export async function computeChange(site, draft, fetchFile = getFileContent, beforeRef = baseBranch(site)) {
  const target = draft.content?.page || draft.input?.page;
  const written = target && targetFilePath(site, target, draft.action_type);
  const leak = written && sharedDataWriteError(site, target, draft.action_type, written);
  if (leak) return { ok: false, reason: 'shared-template-write', error: leak };
  if (draft.action_type === 'expand-content') return computeExpandChange(site, draft, fetchFile, beforeRef);
  if (draft.action_type === 'internal-links') return computeLinksChange(site, draft, fetchFile, beforeRef);
  if (draft.action_type !== 'faq') {
    return { ok: false, reason: 'invalid-config', error: `page-data-object does not support action type "${draft.action_type}" — only "faq", "internal-links" and "expand-content" have an equivalent in a page's own data object.` };
  }

  const page = draft.content?.page || draft.input?.page;
  if (!page) return { ok: false, reason: 'draft-not-ready', error: 'Draft has no page URL' };

  const config = resolveAdapter(site, page, draft.action_type);
  const dataCfg = readDataFileConfig(config);
  if (!dataCfg.ok) return { ok: false, reason: 'invalid-config', error: dataCfg.error };

  const filePath = dataCfg.mode === 'dataFile' ? dataCfg.dataFile : resolveFile(site, page);
  if (!filePath) return { ok: false, reason: 'no-file-mapping', error: `No url_file_map file mapping for ${page}` };

  const validated = dedupeAndValidateFaqItems(draft.content?.items);
  if (!validated.ok) return { ok: false, reason: 'draft-not-ready', error: validated.error };

  const file = await fetchFile(site, filePath, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${beforeRef}".` };

  if (dataCfg.mode === 'dataFile') {
    const found = findExportedItemsArray(file.content, dataCfg);
    if (found.error) return { ok: false, reason: 'no-insertion-marker', error: `${filePath}: ${found.error}` };
    if (FAQ_SCHEMA_ONLY_PATTERN.test(file.content.slice(found.objRange.start, found.objRange.end))) {
      return { ok: false, reason: 'faq-schema-only', error: `${filePath}: this data sets "faqSchemaOnly": true — its visible FAQ is hand-written, so a visible-FAQ draft cannot be applied. Edit it by hand.` };
    }
    const existingItems = parseManagedFaqItems(file.content.slice(found.arrayRange.start, found.arrayRange.end), 'js-export-array', dataCfg.keys);
    const newContent = spliceMarkedArray(file.content, found.arrayRange, validated.items, 'js-export-array', dataCfg.keys);
    return {
      ok: true, filePath, oldContent: file.content, newContent,
      changedRegions: [{ field: dataCfg.itemsPath.join('.'), markerName: 'AI-managed', before: '(previously AI-added items)', after: JSON.stringify(validated.items) }],
      faqDiff: diffFaqItems(existingItems, validated.items),
      renderMode: 'visible',
    };
  }

  const { range: objRange, error: objError } = findPageDataObjectRange(file.content);
  if (!objRange) return { ok: false, reason: 'no-insertion-marker', error: `${filePath}: ${objError}` };
  if (FAQ_SCHEMA_ONLY_PATTERN.test(file.content.slice(objRange.start, objRange.end))) {
    return { ok: false, reason: 'faq-schema-only', error: `${filePath}: this page sets "faqSchemaOnly": true — its visible FAQ is hand-written in the body and faqItems only feed the FAQPage schema, so a visible-FAQ draft cannot be applied here. Edit it by hand.` };
  }

  const arrayRange = findArrayFieldRange(file.content, objRange, 'faqItems');
  if (!arrayRange) {
    return { ok: false, reason: 'no-insertion-marker', error: `${filePath}'s data object has no existing "faqItems" array for this adapter to write into — this page has no FAQ content yet, which needs a one-time human-authored starting point (never fabricated) before this can apply.` };
  }

  const existingItems = parseManagedFaqItems(file.content.slice(arrayRange.start, arrayRange.end));
  const newContent = spliceMarkedArray(file.content, arrayRange, validated.items);

  return {
    ok: true,
    filePath,
    oldContent: file.content,
    newContent,
    changedRegions: [{ field: 'faqItems', markerName: 'AI-managed', before: arrayRange ? '(previously AI-added items)' : '(none)', after: JSON.stringify(validated.items) }],
    faqDiff: diffFaqItems(existingItems, validated.items),
    // Same reasoning as data-array-content.js's own 'faq' path: this only
    // ever runs once render-mode has already resolved to 'visible', so the
    // sitewide visible-FAQ cap and cross-mechanism duplicate guard need to
    // see this draft the same way they see that adapter's writes.
    renderMode: 'visible',
  };
}

export async function preview(site, draft) {
  const batchInfo = await getOrInitBatchBranch(site);
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  const beforeRef = batchInfo.exists ? batchInfo.branchName : baseBranch(site);
  return computeChange(site, draft, getFileContent, beforeRef);
}

export async function apply(site, draft) {
  const batchInfo = await getOrInitBatchBranch(site);
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  const beforeRef = batchInfo.exists ? batchInfo.branchName : baseBranch(site);
  const computed = await computeChange(site, draft, getFileContent, beforeRef);
  if (!computed.ok) return computed;
  return pushDraftBranch(site, draft, [{ path: computed.filePath, content: computed.newContent }], batchInfo);
}

export async function mergeToStage(site, draft) {
  const page = draft.content?.page || draft.input?.page;
  const filePath = targetFilePath(site, page, draft.action_type);
  return openPrWithSnapshot(site, draft, filePath);
}

export async function rollback(site, draft) {
  const page = draft.content?.page || draft.input?.page;
  const filePath = targetFilePath(site, page, draft.action_type);
  return rollbackFromSnapshot(site, draft, filePath);
}

export const __testables = { findPageDataObjectRange, findExportedItemsArray, readDataFileConfig, targetFilePath };
