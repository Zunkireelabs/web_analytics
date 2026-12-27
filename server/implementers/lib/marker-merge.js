import { renderRelatedGuides, standardRelatedGuides } from './related-guides-card.js';
import { groupObservedClass } from '../../design-agent/lib/layout-groups.js';
import { groundBlockInPage } from './page-design-match.js';
import { nativeFaqTemplate } from './native-faq-exemplar.js';
import { renderComponent } from '../../lib/design-protection/component-render.js';
import { resolveComponent, styleFromTokens } from '../../lib/design-protection/standard-component.js';
import { designNativeStrict } from '../../lib/design-protection/mode.js';
import { projectComponentTemplate, projectExpandContentCard, pageUsesCardSections, cx, projectTable } from '../../design-agent/lib/design-profile.js';
import { classifyPageType } from '../../design-agent/live-analysis/schema.js';
import { isSectionScaleTextClass, isFixedHeightClass } from '../../lib/text-scale.js';
// Marker-based splice — the only merge strategy this codebase uses for
// editing an EXISTING page's real template file, because it never requires
// parsing or understanding an unknown site's real templating syntax
// (Nunjucks/Astro/Next.js/Hugo/plain HTML/...): a literal text replacement
// anchored on exact, human-placed marker comments works identically no
// matter what surrounds them. The client (or their webmaster) adds these
// once per template, a real one-time step — same spirit as the GSC-access
// grant already required at onboarding.
//
// Two real marker conventions — the client picks whichever fits a given
// field's real syntax context:
//
//   BLOCK (multi-line HTML body content, e.g. an FAQ section):
//     <!-- SEOAI:NAME:START -->...content...<!-- SEOAI:NAME:END -->
//
//   LINE (a single quoted value, e.g. YAML/JS front matter — confirmed
//   against this platform's own real production site, which stores
//   title/description as `title: "..."` front matter, not an HTML <title>
//   tag). A block wrapper placed INSIDE the quotes would leak literal
//   comment text into the rendered page, since front-matter values are
//   substituted verbatim — so this form anchors on a trailing comment
//   instead and rewrites the quoted value on that same line:
//     title: "current value" # SEOAI:NAME

import { isJsxFile } from './structural-detect.js';
import { parseComponentTag, skipBraces, firstComponentTag } from './astro-tag.js';
import { isFaqCapableTemplate } from '../../lib/fix-design-options.js';
import { findMergeValueIssues, describeIssues, isEmptyMarkerValue } from '../../generators/lib/output-guard.js';

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function blockRegex(name) {
  const start = `<!-- SEOAI:${name}:START -->`;
  const end = `<!-- SEOAI:${name}:END -->`;
  // [\s\S] (not .) so this matches across newlines. Captures the start/end
  // tags too, so a replacement can re-wrap them exactly, preserving the
  // marker for the next real merge.
  return new RegExp(`(${escapeRegExp(start)})([\\s\\S]*?)(${escapeRegExp(end)})`);
}

// JSX/TSX's own comment convention — `<!-- -->` is NOT a comment inside JSX
// (JSX has no HTML-comment syntax; that literal text would render as
// visible garbage on the live page), so a `.jsx`/`.tsx` file needs its own
// marker form, `{/* SEOAI:NAME:START */}`, which Babel/React strip like any
// other JS comment. Same start/end capture shape as blockRegex so
// findMarker/applyMarker can treat both conventions uniformly aside from
// the wrapper syntax itself. Written and consumed only by
// structural-detect.js's bootstrap flow and this module — never hand-placed
// by a human, since JSX file structure makes a plain-text instruction less
// obvious to place correctly than the HTML comment form.
function jsxBlockRegex(name) {
  const start = `{/* SEOAI:${name}:START */}`;
  const end = `{/* SEOAI:${name}:END */}`;
  return new RegExp(`(${escapeRegExp(start)})([\\s\\S]*?)(${escapeRegExp(end)})`);
}

// Matches a line ending in a trailing `# SEOAI:<name>` (or `<!-- SEOAI:<name> -->`,
// for a YAML/HTML-comment-style single-line marker) comment, capturing the
// quoted value earlier on that same line so it can be replaced in place.
//
// A comma may sit between the closing quote and the comment: `"title": "x", # SEOAI:TITLE` is the JSON-style front matter that
// Eleventy sites converted from static HTML use (mobilise.agency: the whole block between the `---` fences is `{ "layout": ..., "title":
// ..., }`). It is valid YAML (a flow mapping, and comments are allowed after a comma), and the comma stays in the captured suffix, so a
// rewrite of the value never touches it. Before this, such a line could not carry or be found by a marker at all.
function lineRegex(name) {
  const marker = `(?:#\\s*SEOAI:${escapeRegExp(name)}\\s*|<!--\\s*SEOAI:${escapeRegExp(name)}\\s*-->)`;
  return new RegExp(`^(.*?)(["'])((?:(?!\\2)[^\\\\]|\\\\.)*)\\2(\\s*,?\\s*${marker}\\s*)$`, 'm');
}

// ATTRIBUTE marker (Astro, JSX): `title={/* SEOAI:TITLE */ "the value"}`. A component tag's attribute value, wrapped in an expression that carries the
// marker as a comment. It renders exactly as `title="the value"` did (the comment is inside the expression), and a fix rewrites only the quoted value.
// This is how a static Astro page's `<Layout title="..." description="...">` gets a title and description marker without any front matter.
function attrRegex(name) {
  return new RegExp(`(=\\{\\s*\\/\\*\\s*SEOAI:${escapeRegExp(name)}\\s*\\*\\/\\s*)(["'])((?:(?!\\2)[^\\\\]|\\\\.)*)\\2(\\s*\\})`);
}

function findMarker(fileContent, name) {
  const block = blockRegex(name).exec(fileContent);
  if (block) return { kind: 'block', old: block[2] };
  const jsx = jsxBlockRegex(name).exec(fileContent);
  if (jsx) return { kind: 'jsx', old: jsx[2] };
  const attr = attrRegex(name).exec(fileContent);
  if (attr) return { kind: 'attr', old: attr[3] };
  const line = lineRegex(name).exec(fileContent);
  if (line) return { kind: 'line', old: line[3] };
  return null;
}

// Exact, deterministic presence check — the one piece of render-mode
// evidence (lib/render-inspector.js) that's always answered by regex, never
// guessed at by an LLM: does this exact marker already exist in the file.
export function hasMarker(fileContent, name) {
  return !!findMarker(fileContent, name);
}

// Every marker token (LINE or BLOCK/JSX, any name) appearing anywhere in a
// file, regardless of convention — the generic union of lineRegex/blockRegex/
// jsxBlockRegex's marker syntax above, used only to COUNT occurrences rather
// than to capture a value for replacement.
const ANY_MARKER_TOKEN_RE = /#\s*SEOAI:([A-Za-z0-9_-]+)(?::(START|END))?|<!--\s*SEOAI:([A-Za-z0-9_-]+)(?::(START|END))?\s*-->|\{\/\*\s*SEOAI:([A-Za-z0-9_-]+)(?::(START|END))?\s*\*\/\}|\/\*\s*SEOAI:([A-Za-z0-9_-]+)\s*\*\//g;

// Detects a marker left in a structurally invalid state: a LINE marker
// (title's `field: "value" # SEOAI:NAME` convention) appearing more than
// once, or a BLOCK/JSX marker whose START and END counts don't match (or
// exceed one each) — real content, never just a false-positive substring
// match, since every SEOAI: token this codebase ever writes is unique by
// construction (spliceMarkers/ensureMarkers only ever touch an existing
// marker in place or insert a genuinely missing one).
//
// Exists because of one concrete failure mode: getOrInitBatchBranch
// (github-ops.js) syncs a shared per-day batch branch by merging the site's
// default branch INTO it via GitHub's server-side merge endpoint. A REAL
// same-line conflict (both branches edited the identical line differently)
// correctly comes back 409 and is already handled. But two commits that
// each replaced the SAME marker's line independently — one applied straight
// to main, one applied to the batch branch, starting from the same original
// line — can diff to non-overlapping hunks that git's merge algorithm
// resolves cleanly, KEEPING BOTH lines: a duplicated `title:` key that's
// invalid YAML, breaking every downstream build. Confirmed on
// zunkireelabs-web PR #87 (2026-09-08): two independent meta-title drafts
// (#1287 landed on `main`, #1430 landed on the batch branch) collided this
// way — GitHub's merge returned 201 (no conflict reported), yet the
// resulting front matter had two `title:` lines and broke Eleventy/CI. A
// git-level "clean" merge is therefore not sufficient evidence the sync is
// actually safe; this function is the content-level check that catches what
// git's line-based diff cannot.
// A YAML front matter that names the same top-level key twice is invalid: Astro (js-yaml) stops the build with "duplicated mapping key", Eleventy and Jekyll
// fail the same way. Found on superrank-web PR #15 (2026-11-23). The marker counts below cannot see it, because the two lines need not carry a marker at all
// (one can be the page's own key and the other a key a draft wrote), so the keys are read directly. Only a key that starts in column 0 counts: indented lines
// belong to a nested value or a block scalar. Returns the repeated key names, in order of first repetition. Only markdown/template files are read; a `.astro`
// or script file's `---` fence holds code, not YAML.
const YAML_FRONT_MATTER_FILE = /\.(md|markdown|mdx|njk|liquid|html?)$/i;
export function findDuplicateFrontMatterKeys(fileContent, filePath = '') {
  if (filePath && !YAML_FRONT_MATTER_FILE.test(filePath)) return [];
  const fmLen = frontMatterLength(String(fileContent || ''));
  if (fmLen == null) return [];
  const seen = new Set();
  const repeated = [];
  for (const line of fileContent.slice(0, fmLen).split(/\r?\n/)) {
    const m = /^(["']?)([A-Za-z0-9_.-]+)\1\s*:(\s|$)/.exec(line);
    if (!m) continue;
    if (seen.has(m[2])) { if (!repeated.includes(m[2])) repeated.push(m[2]); } else seen.add(m[2]);
  }
  return repeated;
}

// The repair for findDuplicateFrontMatterKeys: a key written twice keeps its FIRST line (the one an in-place edit leaves; when a merge keeps both the
// draft's and main's copy, the draft's comes first), and the later copies go, with any indented lines belonging to them. Nothing else in the file is
// touched. Returns the content unchanged when there is nothing to repair.
export function dedupeFrontMatterKeys(fileContent, filePath = '') {
  if (!findDuplicateFrontMatterKeys(fileContent, filePath).length) return fileContent;
  const fmLen = frontMatterLength(fileContent);
  const lines = fileContent.slice(0, fmLen).split('\n');
  const seen = new Set(); const out = []; let skipping = false;
  for (const line of lines) {
    const m = /^(["']?)([A-Za-z0-9_.-]+)\1\s*:(\s|$)/.exec(line);
    if (/^---\s*$/.test(line)) skipping = false; // the fence is never part of a repeated key
    else if (m) { skipping = seen.has(m[2]); seen.add(m[2]); }
    else if (skipping && line.trim() && !/^\s/.test(line)) skipping = false;
    if (!skipping) out.push(line);
  }
  return out.join('\n') + fileContent.slice(fmLen);
}

export function findMarkerCorruption(fileContent, filePath = '') {
  const lineCounts = new Map();
  const blockCounts = new Map();
  let m;
  ANY_MARKER_TOKEN_RE.lastIndex = 0;
  while ((m = ANY_MARKER_TOKEN_RE.exec(fileContent))) {
    const name = m[1] ?? m[3] ?? m[5] ?? m[7];
    const kind = m[2] ?? m[4] ?? m[6]; // 'START' | 'END' | undefined (LINE or ATTRIBUTE marker)
    if (!kind) {
      lineCounts.set(name, (lineCounts.get(name) || 0) + 1);
    } else {
      const counts = blockCounts.get(name) || { start: 0, end: 0 };
      counts[kind === 'START' ? 'start' : 'end'] += 1;
      blockCounts.set(name, counts);
    }
  }

  const corrupted = [];
  for (const [name, count] of lineCounts) {
    if (count > 1) corrupted.push(name);
  }
  for (const [name, { start, end }] of blockCounts) {
    if (start > 1 || end > 1 || start !== end) corrupted.push(name);
  }
  for (const key of findDuplicateFrontMatterKeys(fileContent, filePath)) corrupted.push(`front-matter key "${key}"`);
  return corrupted;
}

/**
 * Pure. A hand-resolved merge conflict can keep BOTH versions of one block (Chayce's fully managed moving page, 2026-12-25: five questions shown twice). When the copies say the
 * same words and exactly one is built like the live page's block, that one is kept. Anything else is left alone and named, for a person. A repeat the live page already has is ignored.
 * @returns {{ content: string, unresolved: string[] }}
 */
export function removeRepeatedBlocks(fileContent, liveContent = '') {
  const blocksOf = (text, name) => [...text.matchAll(new RegExp(`(<!--|\\{/\\*)\\s*SEOAI:${escapeRegExp(name)}:START\\s*(?:-->|\\*/\\})([\\s\\S]*?)\\1\\s*SEOAI:${escapeRegExp(name)}:END\\s*(?:-->|\\*/\\})`, 'g'))];
  const words = (html) => html.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  const tags = (html) => (html.match(/<\/?[a-z][a-z0-9]*/gi) || []).join('');
  const already = new Set(findMarkerCorruption(liveContent || ''));
  const unresolved = [];
  let content = fileContent;
  for (const name of findMarkerCorruption(fileContent)) {
    if (already.has(name)) continue;
    const copies = blocksOf(content, name);
    const live = blocksOf(liveContent || '', name)[0]?.[2];
    const keep = live === undefined ? [] : copies.filter((c) => tags(c[2]) === tags(live));
    if (copies.length < 2 || keep.length !== 1 || copies.some((c) => words(c[2]) !== words(copies[0][2]))) { unresolved.push(name); continue; }
    let fixed = content;
    for (const c of [...copies].reverse()) if (c !== keep[0]) fixed = fixed.slice(0, c.index) + fixed.slice(c.index + c[0].length).replace(/^\s*\n/, '');
    if (findMarkerCorruption(fixed).includes(name)) unresolved.push(name); else content = fixed;
  }
  return { content, unresolved };
}

// A block value (expanded content, FAQ, ...) is spliced into a page between its markers, so an unclosed or extra <div>/<section> breaks every section after it. Returns the tags that do not balance.
export function findUnbalancedBlockHtml(html) {
  const bad = [];
  for (const tag of ['div', 'section']) {
    const open = (String(html).match(new RegExp(`<${tag}[\\s>]`, 'gi')) || []).length;
    const close = (String(html).match(new RegExp(`</${tag}\\s*>`, 'gi')) || []).length;
    if (open !== close) bad.push(`<${tag}> ${open} open / ${close} close`);
  }
  return bad;
}

// Fields using the LINE convention (a single quoted front-matter value) —
// established by this codebase's only real precedent, meta-title's `title`
// field (see module comment above). Everything else is a BLOCK marker.
//
// `description` (meta-title's other real field) belongs here too, not in
// HEAD_SCOPED_FIELDS below: this platform's target SSGs (Eleventy/Jekyll/
// Hugo/11ty) render meta description from a front-matter LINE field, the
// same as title, never from a nested <head> region a page template embeds
// directly — see url-file-map.js's PLATFORM_DEFAULT_MARKERS['meta-title']
// for the full history of what went wrong before this field was wired in at
// all (it fell through every branch below to the BLOCK/EOF default, which
// would have spliced the description as VISIBLE body text at the end of the
// file — worse than canonical/open-graph's merely SEO-invisible failure mode
// that HEAD_SCOPED_FIELDS exists to prevent).
const LINE_CONVENTION_FIELDS = new Set(['title', 'description']);

// Fields whose real HTML context is <head> specifically (canonical, Open
// Graph tags, and any future head-metadata generator — meta description,
// meta robots, hreflang, verification tags, ...). The default BLOCK
// convention's EOF auto-insert (insertBlockMarker below) is safe for body
// content, but a <link rel="canonical">/og:* tag placed in <body> or after
// </html> is browser-tolerant yet SEO-invisible — a "successful" splice
// that silently does nothing. These fields are therefore never auto-
// inserted at EOF. They're only ever auto-created NESTED inside the site's
// own one-time, human-placed <!-- SEOAI:HEAD:START/END --> region — safe
// because a human confirmed that region is genuinely inside their real
// <head>. If that region doesn't exist yet, this fails honestly (no draft
// applied) rather than drafting a tag that will never take effect. A future
// head-metadata generator just adds its field name here — no per-generator
// placement code.
// analytics-install has ONE field per PROVIDER, not one shared field, so a
// GA4 draft and a Facebook Pixel draft can both be configured and applied
// without clobbering each other. Before this, both providers wrote to the
// same `analyticsScript` field/marker — spliceMarkers replaces whatever's
// between a marker's START/END on every apply, so approving both drafts
// meant whichever merged second silently overwrote the first one's script,
// leaving only one tracking script actually live despite two "successful"
// PRs. Exported so backend.js's computeMarkerMerge/markerConfigExample can
// build a provider-aware error hint instead of a generic wrong one.
export const ANALYTICS_PROVIDER_FIELDS = { ga4: 'analyticsScriptGa4', 'facebook-pixel': 'analyticsScriptFacebookPixel' };

const HEAD_SCOPED_FIELDS = new Set(['canonical', 'openGraph', ...Object.values(ANALYTICS_PROVIDER_FIELDS)]);
const HEAD_MARKER_NAME = 'HEAD';

// Fields that, when no nested SEOAI:HEAD region can be found or created in
// the page's own file, can fall back to a front-matter LINE value instead —
// the site's shared layout renders it into <head> itself. This is the common
// case on a shared-layout SSG (Eleventy/Hugo/Jekyll/11ty, ...), where <head>
// exists only once, in one shared layout file, never in the individual page
// file a canonical/open-graph draft actually targets — so the nested-HEAD
// convention above can never apply there, the same way meta-title's `title`
// field already relies on a front-matter value the layout reads
// (`{{ title }}`), not an HTML <title> tag spliced into the page file.
// Confirmed real, not hypothetical: chayceproperties.com (Eleventy, one
// shared src/_includes/base.njk) — every page's own file is a body fragment
// with no literal <head>, so canonical/open-graph were fatally blocked on
// every single page until this fallback existed.
//
// Maps the generator's field name to the literal front-matter KEY this
// fallback writes — a new key (not reusing the field name), a real,
// one-time template variable a human wires into the layout once, same
// one-time step the SEOAI:HEAD region itself already is.
//
// open-graph is deliberately NOT here yet: it emits several composite
// values (og:title/description/image, twitter:*) under one field, which
// would need several distinct front-matter keys and matching generator
// changes to support the same way — a real, separate follow-up, not a
// quick addition alongside canonical's single-URL case.
const LINE_HEAD_FALLBACK_KEY = { canonical: 'canonicalUrl' };

// Exposed so callers (backend.js's computeMarkerMerge) can give a more
// specific "marker not found" error for a head-scoped field — pointing at
// the missing HEAD region itself, not just the field's own marker name.
export function isHeadScopedField(field) {
  return HEAD_SCOPED_FIELDS.has(field);
}

// Every field that isn't LINE-convention or HEAD-scoped is a generic
// body-content BLOCK field (faq, schema, internal-links, breadcrumbSchema,
// expandedContent, qaContent, and any future one) — and NONE of them can
// safely assume "wherever the file happens to end" is inside the rendered
// body. A component-based page (React/Next/Astro/.jsx/.tsx) has real markup
// after its last line of source — outside the rendered component tree
// entirely — so a blind EOF auto-insert would "succeed" (marker created, PR
// merges, build passes) while producing a marker that never renders on the
// live page. Same hazard HEAD_SCOPED_FIELDS already guards against for
// <head> tags; this is the body-content equivalent. `ensureMarkers` below
// therefore only auto-inserts a body-scoped marker at EOF on a plain
// Markdown/MDX file (isPlainMarkdownFile — the one shape where EOF really
// is inside the rendered body); everywhere else, real structural detection
// is required — see insertion-engine.js's `resolveInsertion`, which
// `ensureMarkers` here defers to via its caller (backend.js) rather than
// ever guessing an EOF position itself.
//
// Exposed so callers can give a more specific "marker not found" error for
// a body-scoped field — same spirit as isHeadScopedField above.
export function isNoEofInsertField(field) {
  return !LINE_CONVENTION_FIELDS.has(field) && !HEAD_SCOPED_FIELDS.has(field);
}

// Exposed so insertion-engine.js's resolveInsertion can tell a LINE field
// (front-matter value — its own safe, narrow auto-heal path in ensureMarkers
// below, never structural detection) apart from a generic body-scoped BLOCK
// field, the same way isHeadScopedField already lets it distinguish that
// third category.
export function isLineConventionField(field) {
  return LINE_CONVENTION_FIELDS.has(field);
}

// Single source of truth for "will the marker-existence pipeline actually be
// able to create this marker automatically, or is there genuinely no safe
// anchor" — used by BOTH ensureMarkers/insertion-engine.js (the apply-time
// behavior) and audit-url-file-map.js (the diagnostic script), so the two
// can never silently disagree about what counts as a real gap. Before this
// existed, the audit script counted every missing marker equally, even ones
// that self-heal automatically at apply time — inflating its gap count with
// noise and burying the marker gaps that actually need attention.
//
// Returns 'self-heals' (no action needed — either ensureMarkers' own
// LINE/HEAD-nested paths, or real structural detection, will resolve it) or
// a specific 'fatal-*' reason naming the missing anchor. `detectors` (both
// optional) are structural-detect.js's real detection functions —
// `detectBody` (`detectInsertionPoint`) and `detectHead` (`detectHeadRegion`)
// — injected rather than imported directly so this module (already the
// lowest-level, most-imported implementer lib) never needs a static
// dependency on the AST/DOM parsing stack. Omitting them falls back to the
// conservative pre-structural-detection answer (matches this function's
// contract before the universal insertion engine existed) rather than
// silently claiming something self-heals that was never actually checked.
export function classifyMarkerGap(field, filePath, fileContent, detectors = {}) {
  if (LINE_CONVENTION_FIELDS.has(field)) {
    // An .astro file's `---` fence holds JavaScript, not data: it counts as a place for the value only when an attribute marker or a real
    // `title:` line can actually be created there, the same two things ensureMarkers tries.
    if (isAttrFile(filePath)) return (insertAttrMarker(fileContent, field, 'X') || insertLineMarker(fileContent, field, 'X')) ? 'self-heals' : 'fatal-no-front-matter';
    return frontMatterLength(fileContent) != null ? 'self-heals' : 'fatal-no-front-matter';
  }
  if (HEAD_SCOPED_FIELDS.has(field)) {
    const headRegex = isJsxFile(filePath) ? jsxBlockRegex(HEAD_MARKER_NAME) : blockRegex(HEAD_MARKER_NAME);
    if (headRegex.test(fileContent)) return 'self-heals';
    if (detectors.detectHead && detectors.detectHead(fileContent).ok) return 'self-heals';
    // Front-matter fallback (LINE_HEAD_FALLBACK_KEY above) — only reachable
    // once a real <head> is confirmed absent from this file, never preferred
    // over a genuine nested-HEAD region.
    if (LINE_HEAD_FALLBACK_KEY[field] && frontMatterLength(fileContent) != null) return 'self-heals';
    return 'fatal-no-head-region';
  }
  if (isPlainMarkdownFile(filePath)) return 'self-heals';
  if (!detectors.detectBody) return 'fatal-no-safe-anchor';
  return detectors.detectBody(fileContent, filePath).ok ? 'self-heals' : 'fatal-no-safe-anchor';
}

// The one case where EOF genuinely IS inside the rendered body: a pure
// content file with no component wrapper at all — this codebase's own
// newContentTargets convention (blog-outline, direct-answer; see
// frontend.js) uses plain `.md`/`.mdx` files whose entire body is handed to
// a markdown renderer as the article. There's no markup "after the last
// line" the way a .jsx/.tsx/.astro component has — the last line of the
// file IS the end of the rendered article. So for these extensions only,
// the EOF fallback below is safe and isNoEofInsertField's guard doesn't
// apply. Anything else (component templates, unknown extensions) keeps the
// conservative "fail honestly" behavior.
function isPlainMarkdownFile(filePath) {
  return /\.mdx?$/i.test(filePath || '');
}

// Auto-creates a head-scoped field's own empty marker, nested inside the
// site's already-placed SEOAI:HEAD region — never at EOF. Returns null when
// that region doesn't exist yet (an onboarding step the operator hasn't done
// for this template), leaving spliceMarkers' existing "marker not found"
// failure as the honest outcome, same discipline as insertLineMarker's
// null-on-unsafe return below.
//
// `filePath`-aware on both sides: the HEAD region itself may exist in either
// convention (a `.jsx`/`.tsx` file gets one via ensureHeadRegion's own
// isJsxFile check, insertion-engine.js), so this must match whichever form
// is actually present — and the nested marker it creates must match that
// SAME form, never assume HTML-comment. Confirmed real: admizz-web-dev
// (Next.js App Router) shipped a raw `<!-- SEOAI:HEAD:START -->` into
// layout.tsx and broke the build (`Expected '</', got '!'`) — JSX has no
// HTML-comment syntax, so that text is parsed as markup, not a comment.
function insertHeadScopedMarker(fileContent, markerName, filePath) {
  const jsx = isJsxFile(filePath);
  const regex = jsx ? jsxBlockRegex(HEAD_MARKER_NAME) : blockRegex(HEAD_MARKER_NAME);
  const match = regex.exec(fileContent);
  if (!match) return null;
  const [full, start, inner, end] = match;
  // Matches the outer HEAD marker's own line indentation — see lineIndent's
  // comment: on chayceproperties.com (Eleventy), the whole SEOAI:HEAD region
  // for src/index.njk lives inside a `headExtra: |` YAML block-scalar
  // front-matter value, indented 2 spaces. Nesting this new marker at column
  // 0 (the previous behavior) put a less-indented line inside that block
  // scalar, which YAML treats as ending the scalar right there — the very
  // next real front-matter key (`footScripts: |`) then gets misparsed as
  // stray content instead of a mapping key. Confirmed real: PR #17 on
  // web-chayce-properties failed Eleventy's build this exact way.
  const indent = lineIndent(fileContent, match.index);
  const nested = jsx
    ? `{/* SEOAI:${markerName}:START */}{/* SEOAI:${markerName}:END */}`
    : `<!-- SEOAI:${markerName}:START --><!-- SEOAI:${markerName}:END -->`;
  const newInner = `${inner}\n${indent}${nested}`;
  return fileContent.slice(0, match.index) + start + newInner + end + fileContent.slice(match.index + full.length);
}

// The leading whitespace on the source line containing `index`, but only
// when everything from that line's start up to `index` is whitespace —
// i.e. `index` really is the start of the line's visible content, not
// partway through other text. Returns '' otherwise (safe no-op default).
// Used wherever this module splices multi-line content at a marker's
// position, so the splice preserves whatever indentation that marker's own
// line already had instead of always starting subsequent lines at column 0
// (see insertHeadScopedMarker and applyMarker's BLOCK path above/below).
function lineIndent(fileContent, index) {
  const lineStart = fileContent.lastIndexOf('\n', index - 1) + 1;
  const prefix = fileContent.slice(lineStart, index);
  return /^[ \t]*$/.test(prefix) ? prefix : '';
}

// Re-applies `indent` to every line after the first in `text` — a no-op for
// single-line text or when there's no indent to preserve.
function reindentContinuationLines(text, indent) {
  if (!indent) return text;
  return String(text).split('\n').join(`\n${indent}`);
}

// LINE_HEAD_FALLBACK_KEY's own insertion: adds a brand-new front-matter key
// (never one that already exists — insertLineMarker below only ever
// annotates an EXISTING line, by design, so it can't be reused here) just
// before the closing `---` fence, with an empty placeholder value and the
// field's marker comment already attached. Purely additive to the front
// matter block, so it can never misinterpret or disturb an existing key —
// unlike insertLineMarker's escaping concerns, there is no existing value
// here to preserve. spliceMarkers' normal LINE-marker splice (applyMarker)
// then fills in the real value the same way it fills in `title`'s.
function insertNewFrontMatterField(fileContent, key, markerName) {
  const fmLen = frontMatterLength(fileContent);
  if (fmLen == null) return null;
  const frontMatter = fileContent.slice(0, fmLen);
  const rest = fileContent.slice(fmLen);
  const closing = /^([\s\S]*?)(---\r?\n)$/.exec(frontMatter);
  if (!closing) return null;
  const newFrontMatter = `${closing[1]}${key}: "" # SEOAI:${markerName}\n${closing[2]}`;
  return newFrontMatter + rest;
}

/**
 * Why a LINE field (title, description) could not be annotated, said accurately: the file really has no front matter, or it has one but no `<key>:` line to annotate
 * (the site reads this field from another key, or the page declares none). The old reason was "no-front-matter" for both, which sent people looking for missing front
 * matter on files that had it.
 */
export function explainLineGap(fileContent, key) {
  const len = frontMatterLength(fileContent);
  if (len == null) return 'no-front-matter';
  return new RegExp(`^${String(key).replace(/[^\w-]/g, '')}\\s*:`, 'm').test(String(fileContent).slice(0, len)) ? 'front-matter-value-not-safe-to-annotate' : `no-${key}-line-in-front-matter`;
}

// The front-matter block only, `---\n...\n---\n` at the very start of the
// file — auto-insertion for a LINE marker is restricted to inside this
// block so it can never mistake an unrelated `title:`-looking string
// elsewhere in the file's real body content for the front-matter field.
function frontMatterLength(fileContent) {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(fileContent);
  return match ? match[0].length : null;
}

// A plain (unquoted) YAML scalar is unsafe to mechanically wrap in double
// quotes without a real YAML parser if it contains an unescaped '"' (we
// don't escape it), a '#' (ambiguous comment-start once quoted), or opens
// with a flow/anchor/tag/block-scalar indicator that changes meaning once
// quoted (e.g. `[`, `{`, `&`, `*`, `!`, `|`, `>`, `%`, `@`, backtick).
// Anything matching this bails out to the honest "marker not found"
// failure instead of risking a wrong rewrite — same conservatism as the
// quoted-value path, just drawing the safe boundary around a wider (and,
// on this site's own real pages, at least as common) case.
// A plain (unquoted) front-matter value is quoted only when quoting cannot change what it means: no quote, backslash or `#`, no leading YAML indicator, and
// not a word or number YAML reads as something other than a string (`true`, `no`, `null`, `2024`), which quoting would turn into a string.
const UNSAFE_UNQUOTED_VALUE = /["#\\]|^[[{&*!|>%@`]|: |^(?:true|false|yes|no|on|off|null|~)$|^[-+]?(?:\d[\d_]*\.?\d*|\.\d+)(?:e[-+]?\d+)?$|^0x[\da-f]+$/i;
export const isSafeToQuotePlainValue = (v) => !UNSAFE_UNQUOTED_VALUE.test(String(v));

// Auto-inserts a trailing `# SEOAI:<name>` comment onto an existing
// `field: value` front-matter line — deliberately conservative: only
// proceeds when front matter exists. Two forms, tried in order:
//   1. `field: "value"` / `field: 'value'` (already quoted) — the marker
//      comment is simply appended after the closing quote.
//   2. `field: value` (a plain, unquoted scalar) — wrapping it in double
//      quotes doesn't change its parsed value, so this is safe to do
//      automatically UNLESS the value itself needs real YAML-aware
//      escaping/interpretation (see UNSAFE_UNQUOTED_VALUE) — that case is
//      left for a human to quote and mark by hand, same as before this
//      form existed at all.
// Returns null on anything less than a clean, safe match, leaving the
// caller to fall back to today's honest "marker not found" failure rather
// than guess further.
function insertLineMarker(fileContent, field, markerName) {
  const fmLen = frontMatterLength(fileContent);
  if (fmLen == null) return null;
  const frontMatter = fileContent.slice(0, fmLen);
  const rest = fileContent.slice(fmLen);

  // JSON-style front matter (see lineRegex): `  "title": "x",` with a quoted key and an optional trailing comma. Only when the key appears
  // exactly ONCE in the block, so a nested object that also has a "title" can never be annotated by mistake.
  const jsonKey = new RegExp(`"${escapeRegExp(field)}"\\s*:`, 'g');
  if ((frontMatter.match(jsonKey) || []).length === 1) {
    const jsonRe = new RegExp(`^(\\s*"${escapeRegExp(field)}"\\s*:\\s*)"((?:[^"\\\\]|\\\\.)*)"(\\s*,?)[ \\t]*$`, 'm');
    if (jsonRe.test(frontMatter)) {
      const newFrontMatter = frontMatter.replace(jsonRe, (_m, prefix, val, comma) => `${prefix}"${val}"${comma} # SEOAI:${markerName}`);
      return newFrontMatter + rest;
    }
  }

  const quotedRe = new RegExp(`^(${escapeRegExp(field)}:\\s*)(["'])((?:(?!\\2)[^\\\\]|\\\\.)*)\\2\\s*$`, 'm');
  if (quotedRe.test(frontMatter)) {
    const newFrontMatter = frontMatter.replace(quotedRe, (_m, prefix, q, val) => `${prefix}${q}${val}${q} # SEOAI:${markerName}`);
    return newFrontMatter + rest;
  }

  const unquotedRe = new RegExp(`^(${escapeRegExp(field)}:\\s*)(\\S.*?)\\s*$`, 'm');
  const unquoted = unquotedRe.exec(frontMatter);
  if (unquoted && !UNSAFE_UNQUOTED_VALUE.test(unquoted[2])) {
    const newFrontMatter = frontMatter.replace(unquotedRe, (_m, prefix, val) => `${prefix}"${val}" # SEOAI:${markerName}`);
    return newFrontMatter + rest;
  }

  return null;
}


// ---- ATTRIBUTE markers on an Astro page's layout tag ---------------------------------------------------------------------------------------------
// A static Astro page gives its title and description to the shared layout as attributes: `<Layout title="..." description="..." >`. There is no
// front matter to hold a marker, so the marker goes on the value itself: `title={/* SEOAI:TITLE */ "..."}` (see attrRegex). Only the FIRST component
// in the template is considered, and only when it carries BOTH attributes as plain string literals; anything else is refused with a reason.

export const isAttrFile = (filePath) => /\.astro$/i.test(filePath || '');

// Why an attribute marker cannot be placed, in words a report can use; null when it can be.
export function explainAttrGap(content, field) {
  const tag = firstComponentTag(content);
  if (!tag) return 'no-component-tag';
  const t = tag.attrs.find((a) => a.name === 'title'); const d = tag.attrs.find((a) => a.name === 'description');
  if (!t || !d) return 'layout-tag-has-no-title-and-description';
  const literal = (a) => a.kind === 'string' || a.kind === 'marked';
  const target = field === 'title' ? t : d;
  if (!literal(target)) return `${field}-is-an-expression`;
  if (!(literal(t) && literal(d))) return 'title-or-description-is-an-expression';
  return null;
}

// Wraps the layout tag's literal `title="x"` / `description="x"` value in the marker expression. Null when it cannot be done safely.
export function insertAttrMarker(content, field, markerName) {
  if (explainAttrGap(content, field)) return null;
  const tag = firstComponentTag(content);
  const a = tag.attrs.find((x) => x.name === field);
  if (a.kind === 'marked') return null;                                   // already carries a marker
  const before = content.slice(0, a.valueStart); const after = content.slice(a.valueEnd);
  const literal = content.slice(a.valueStart, a.valueEnd);              // "x" or 'x', quotes included, byte for byte
  return `${before}{/* SEOAI:${markerName} */ ${literal}}${after}`;
}

// Appends an empty block marker at the very end of the file — purely
// additive, so it can never disturb existing template syntax, front
// matter, or layout regardless of framework. The same position every
// block marker has been manually placed at by hand this session.
// `filePath`-aware: a .jsx/.tsx file gets the JSX comment convention (see
// jsxBlockRegex above) since `<!-- -->` isn't a real comment in JSX and
// would otherwise render as literal visible text.
function insertBlockMarker(fileContent, markerName, filePath) {
  const sep = fileContent.length > 0 && !fileContent.endsWith('\n') ? '\n' : '';
  const marker = isJsxFile(filePath)
    ? `{/* SEOAI:${markerName}:START */}{/* SEOAI:${markerName}:END */}`
    : `<!-- SEOAI:${markerName}:START --><!-- SEOAI:${markerName}:END -->`;
  return `${fileContent}${sep}${marker}\n`;
}

// Auto-creates any marker referenced in markerMap that isn't already
// present in fileContent, so a draft never has to wait on a human
// hand-placing an empty marker first. Never touches an existing marker
// (hasMarker guard) — only ever adds genuinely missing ones. A LINE marker
// that can't be safely placed (see insertLineMarker) is simply skipped,
// leaving spliceMarkers()'s existing "marker not found" failure as the
// honest fallback for that one field.
export function ensureMarkers(fileContent, markerMap, filePath, { lineKeys = null } = {}) {
  let content = fileContent;
  const inserted = [];
  for (const [field, markerName] of Object.entries(markerMap)) {
    if (hasMarker(content, markerName)) continue;
    if (LINE_CONVENTION_FIELDS.has(field)) {
      // The key the value lives under: the field's own name unless the site's layout reads it from another (lineKeys). An Astro attribute is always
      // named by the field (`title=`, `description=`), because the layout's props are.
      const key = lineKeys?.[field] || field;
      const updated = (isAttrFile(filePath) ? insertAttrMarker(content, field, markerName) : null) ?? insertLineMarker(content, key, markerName);
      if (updated) { content = updated; inserted.push(markerName); }
      continue;
    }
    if (HEAD_SCOPED_FIELDS.has(field)) {
      const fallbackKey = LINE_HEAD_FALLBACK_KEY[field];
      const updated = insertHeadScopedMarker(content, markerName, filePath)
        ?? (fallbackKey ? insertNewFrontMatterField(content, fallbackKey, markerName) : null);
      if (updated) { content = updated; inserted.push(markerName); }
      continue; // no EOF fallback — an honest "marker not found" is correct here
    }
    if (isNoEofInsertField(field) && !isPlainMarkdownFile(filePath)) continue; // no EOF fallback — see isNoEofInsertField's comment above; insertion-engine.js's resolveInsertion handles this case via real structural detection
    content = insertBlockMarker(content, markerName, filePath);
    inserted.push(markerName);
  }
  return { content, inserted };
}

// Whatever's currently sitting inside a marker, verbatim — used to show an
// implemented draft's real, live content (routes/action-center.js's preview
// for an already-merged draft) without recomputing anything: the marker
// already holds whatever was actually applied, so there's nothing to build
// or diff against, just read what's there.
export function getMarkerContent(fileContent, name) {
  return findMarker(fileContent, name)?.old ?? null;
}

// Raw HTML (renderFaqHtml/renderQaHtml/... output below) is not valid JSX
// source — unquoted attributes like `class="faq"`, void elements, and any
// literal `{`/`}` in generated text would all be JS/JSX syntax errors if
// spliced in as literal JSX children. Wrapping it as a single
// dangerouslySetInnerHTML expression is the one form that's simultaneously
// (a) valid JSX regardless of what the HTML inside contains, since it's a
// JS string literal, not parsed markup, and (b) renders the exact same
// visible HTML a non-JSX template would get via a literal splice.
// suppressHydrationWarning is a real, standard React DOM prop (harmless
// even outside Next.js) — without it, a Next.js SSR build can log a
// hydration-mismatch warning here even though the content itself is correct
// and static, because this div's children are set via __html/injected
// after the fact rather than usual JSX-rendered markup.
// The site's own wrapper element is the host whenever the HTML is ONE root element with simple attributes (a FAQ's `<dl class="...">`, a section's `<div class="...">`):
// `<dl className="..." suppressHydrationWarning dangerouslySetInnerHTML={{ __html: "<rows>" }} />` renders exactly the same DOM as the raw HTML, with no extra element.
// The old form always added a classless `<div>` around the block, and the design gate (findBareAddedBlock) rightly refuses a block that starts with a classless
// container: every FAQ for a Next.js page was held for that reason (Zennly home page, 2026-11-25). Anything else (several roots, other attributes, a void element)
// keeps the wrapper `<div>` exactly as before.
const JSX_HOST_ATTR = /^(class|id|role|aria-[\w-]+|data-[\w-]+)$/;
function singleRootHost(rawHtml) {
  const html = String(rawHtml).trim();
  const open = /^<([a-z][a-z0-9]*)((?:\s+[a-z][\w:-]*\s*=\s*"[^"{}\n]*")*)\s*>/i.exec(html);
  if (!open) return null;
  const tag = open[1].toLowerCase();
  if (['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr'].includes(tag)) return null;
  const close = `</${tag}>`;
  if (!html.toLowerCase().endsWith(close)) return null;
  // the root's closing tag must be the LAST one: scan the nesting of this tag name
  let depth = 0;
  for (const m of html.matchAll(new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'gi'))) {
    if (m[0][1] === '/') depth--; else depth++;
    if (depth === 0 && m.index + m[0].length < html.length) return null;
  }
  if (depth !== 0) return null;
  const attrs = [];
  for (const a of open[2].matchAll(/([a-z][\w:-]*)\s*=\s*"([^"]*)"/gi)) {
    const name = a[1].toLowerCase();
    if (!JSX_HOST_ATTR.test(name)) return null;
    attrs.push(`${name === 'class' ? 'className' : name}=${JSON.stringify(a[2])}`);
  }
  if (!attrs.length) return null; // a classless root adds nothing: keep today's wrapper so nothing changes
  return { tag, attrs, inner: html.slice(open[0].length, html.length - close.length) };
}
function jsxSafeWrap(rawHtml) {
  // A FAQ/Q&A block is ONE styled root followed by its JSON-LD <script>. Two roots used to fall through to the classless wrapper <div>, which the design gate
  // refuses (Zennly home page FAQ, 2026-11-26). Render the root as its own host and the script as a sibling instead.
  const ld = /^([\s\S]*?)\s*(<script\b[^>]*type="application\/ld\+json"[^>]*>[\s\S]*?<\/script>)\s*$/i.exec(String(rawHtml).trim());
  if (ld) {
    const rootHost = singleRootHost(ld[1]);
    const sm = /^<script\b[^>]*>([\s\S]*?)<\/script>$/i.exec(ld[2]);
    if (rootHost && sm) {
      return `<><${rootHost.tag} ${rootHost.attrs.join(' ')} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: ${JSON.stringify(rootHost.inner)} }} />`
        + `<script type="application/ld+json" suppressHydrationWarning dangerouslySetInnerHTML={{ __html: ${JSON.stringify(sm[1])} }} /></>`;
    }
  }
  const host = singleRootHost(rawHtml);
  if (host) return `<${host.tag} ${host.attrs.join(' ')} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: ${JSON.stringify(host.inner)} }} />`;
  return `<div suppressHydrationWarning dangerouslySetInnerHTML={{ __html: ${JSON.stringify(String(rawHtml))} }} />`;
}

function applyMarker(fileContent, name, newValue) {
  const block = blockRegex(name);
  const blockMatch = block.exec(fileContent);
  if (blockMatch) {
    // Same indentation hazard as insertHeadScopedMarker above: `newValue`
    // (e.g. open-graph.js's multi-line og:/twitter: meta tags, joined by
    // '\n') must keep the marker's own line indentation on every line, not
    // just the first, or it can break a YAML block-scalar front-matter
    // value this marker happens to be nested inside.
    const indent = lineIndent(fileContent, blockMatch.index);
    const indented = reindentContinuationLines(newValue, indent);
    return fileContent.slice(0, blockMatch.index) + blockMatch[1] + indented + blockMatch[3]
      + fileContent.slice(blockMatch.index + blockMatch[0].length);
  }
  const jsx = jsxBlockRegex(name);
  if (jsx.test(fileContent)) {
    return fileContent.replace(jsx, (_m, start, _old, end) => `${start}${jsxSafeWrap(newValue)}${end}`);
  }
  const attr = attrRegex(name).exec(fileContent);
  if (attr) {
    const q = attr[2];
    const escapedValue = String(newValue).replace(/\\/g, '\\\\').replace(new RegExp(q, 'g'), `\\${q}`);
    return fileContent.slice(0, attr.index) + attr[1] + q + escapedValue + q + attr[4] + fileContent.slice(attr.index + attr[0].length);
  }
  const line = lineRegex(name);
  const match = line.exec(fileContent);
  if (match) {
    const quote = match[2];
    // Minimal, safe re-escaping for a quoted YAML/JS-style string —
    // backslashes and the matched quote character only.
    const escaped = String(newValue).replace(/\\/g, '\\\\').replace(new RegExp(quote, 'g'), `\\${quote}`);
    return fileContent.replace(line, (_m, prefix, q, _old, suffix) => `${prefix}${q}${escaped}${q}${suffix}`);
  }
  return fileContent; // caller already confirmed the marker exists via findMarker before calling this
}

// Validates every marker this draft needs is ACTUALLY present in the real
// fetched file content — not just configured in url_file_map, which can
// drift from the live file — before changing anything. A stale/wrong
// config fails honestly here (`missingMarkers`) instead of silently doing
// nothing or writing a corrupted file.
export function spliceMarkers(fileContent, markerMap, values) {
  const missingMarkers = [];
  const changedRegions = [];

  for (const [field, markerName] of Object.entries(markerMap)) {
    if (!(field in values)) continue; // this draft type doesn't set this field
    // Never write an empty value into a marker (an empty wrapper / empty
    // JSON-LD block ships as a blank strip or a broken schema). The marker is
    // left exactly as it was.
    if (isEmptyMarkerValue(values[field])) continue;
    const found = findMarker(fileContent, markerName);
    if (!found) { missingMarkers.push(markerName); continue; }
    // A field with a LINE_HEAD_FALLBACK_KEY (currently just `canonical`)
    // carries TWO real representations of the same content — a full HTML
    // tag for the nested-HEAD-region convention, a bare value for the
    // front-matter LINE convention — because buildMergeValues is computed
    // before it's known which convention this file's marker actually ended
    // up using (ensureMarkers/resolveInsertion decide that, at insertion
    // time). `found.kind` (from the SAME findMarker call above, against the
    // SAME already-resolved file) is the one place that answer is already
    // known, so it picks the matching representation here rather than
    // guessing earlier. Every other field's value is still a plain string,
    // unchanged — this only ever applies to values buildMergeValues built as
    // `{block, line}` on purpose.
    let after = values[field];
    if (after && typeof after === 'object' && !Array.isArray(after)) {
      after = found.kind === 'line' ? after.line : after.block;
      if (after == null) { missingMarkers.push(markerName); continue; }
    }
    changedRegions.push({ field, markerName, before: found.old, after });
  }

  if (missingMarkers.length) return { ok: false, missingMarkers };

  let result = fileContent;
  for (const { markerName, after } of changedRegions) {
    result = applyMarker(result, markerName, after);
  }

  return { ok: true, newContent: result, changedRegions };
}

// JSON-LD inside a <script> tag: `<` is written as \u003c so a `</script>` in any value cannot end the tag (same escaping as the landing-page writers). Still the same JSON.
const jsonLdScript = (value) => `<script type="application/ld+json">${JSON.stringify(value).replace(/</g, '\\u003c')}</script>`;

export function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Fills a `{{PLACEHOLDER}}` template string with escaped-HTML values — the
// one substitution mechanism shared by every injected content type below.
// Split/join instead of a regex replace so a value that itself happens to
// contain `{{...}}`-shaped text (rare but possible in LLM output) is never
// misinterpreted as another placeholder.
export function fillTemplate(template, vars) {
  return Object.entries(vars).reduce((s, [key, value]) => s.split(`{{${key}}}`).join(value), template);
}

// Real HTML for an injected content block is now a per-site config value
// (site.url_file_map.siteRoot.componentTemplates.{faq,expandContent,
// internalLinks} — see types.js), not code. Every tenant's real site has its
// own template/CSS framework/component library; baking any one tenant's
// markup into this shared implementer would inject the WRONG site's styling
// into every OTHER tenant's pages. A site's real template is captured once,
// at onboarding (`npm run connect-repo --url-file-map ...`), the same way
// url_file_map.siteRoot.layoutTemplate/nginxConfig/robotsTxt already are.
//
// `wrapper` is filled once with {{ROWS}} (the joined, already-filled rows);
// `row` is filled once per item with that content type's own fields. Sites
// with no configured template yet fall back to the DEFAULT_* templates
// below — deliberately plain, zero-CSS-assumption markup (the same shape
// this code emitted before per-site templates existed) rather than any
// specific tenant's real styling, so an unconfigured site never gets
// another tenant's component injected into it.
export function renderFromTemplate(template, rows) {
  return fillTemplate(template.wrapper, { ROWS: rows.join('\n') });
}

const DEFAULT_FAQ_TEMPLATE = {
  wrapper: '<dl class="faq">\n{{ROWS}}\n</dl>',
  row: '  <dt>{{QUESTION}}</dt>\n  <dd>{{ANSWER}}</dd>',
};

// A captured componentTemplate carries whatever Tailwind classes the Design
// Agent found literally on the site's real FAQ/Q&A element (design-drift.js).
// Those classes were observed on a specific instance of the component, in a
// specific container — verification only proves each class is LIVE in the
// site's CSS (classExistsInCss), never that it is safe to reuse verbatim on
// arbitrary future content or inside a different container. Two classes of
// captured class break that assumption and are stripped before every render:
//
// A fixed pixel/number height on the element wrapping drafted Q&A text is
// never valid regardless of where it's injected — it was the on-page height
// of whatever question happened to be captured, not a real constraint, and
// clips or overlaps any question/answer of different length. This is the
// defect reported 2026-09-09: site 8862's captured faq/qaContent wrapper
// carried `h-[70px]`, and a longer real question broke out of it.
// Shared with the profile derivation via lib/text-scale.js's
// isFixedHeightClass, so a fixed height is rejected at the point it would be
// STORED as a spacing convention, not only stripped at render time.

// Page-level section-container sizing (the site's own FAQ section width,
// centering, and outer padding) is only correct when the component is
// injected as its own full-bleed section, e.g. on a landing page. A blog
// post's FAQ/Q&A block is nested inside the post body's own, already-
// constrained content column — reapplying the site's wider section
// container on top of that stretches/misaligns the block against the
// column around it, which is the same 2026-09-09 defect (site 8862's
// wrapper also carried `max-w-7xl mx-auto px-4 sm:px-6 lg:px-8`). The
// WRAPPER is stripped of these; row-level weight/color still carry over so
// the questions/answers still look like the rest of the site, just flowing
// in the post's own column instead of fighting it for width. Row-level
// font-SIZE gets its own, narrower strip below (BLOG_UNSAFE_HEADING_SIZE_RE)
// — a section-headline-scale heading is exactly as wrong nested in an
// article as a full-bleed section container is.
const BLOG_UNSAFE_WRAPPER_CLASS_RE = /^(container(-\w+)?|max-w-\S+|mx-auto)$/;

// A captured row heading (an FAQ question, e.g.) carries whatever font-size
// utility the source element had — correct when that source was itself a
// section headline (a homepage FAQ block's question IS the section's visual
// anchor), wrong when the same markup is spliced inline into a blog post's
// body copy, where a section-headline-scale heading reads as an oversized,
// out-of-place H1 sitting in the middle of a paragraph flow (2026-09-10:
// site 1's captured componentTemplates.faq/qaContent row carried
// `text-2xl md:text-3xl`, rendering as an H1-sized heading inside every
// blog post it was spliced into). Same reasoning as BLOG_UNSAFE_WRAPPER_CLASS_RE
// above, applied to the row instead of the wrapper — text-3xl and up is
// section-headline scale in virtually every real Tailwind config; text-2xl
// and below is ordinary in-article subheading scale and is left alone.
// Responsive variants (`md:text-3xl`) carry the same prefix.
//
// Now notation-agnostic (lib/text-scale.js). This was a bare regex over NAMED
// scales only, which meant a site expressing type in arbitrary values —
// `text-[50px]`, `md:text-[3.5rem]` — matched nothing and got no protection at
// all. Confirmed live: admizzeducation.com's FAQ questions shipped at
// `md:text-[50px]` (larger than that site's own 42px section headings) with
// this strip running over them and finding nothing to strip.
const isBlogUnsafeHeadingSize = isSectionScaleTextClass;

// Section-scale VERTICAL RHYTHM, stripped from the wrapper for the same
// reason BLOG_UNSAFE_WRAPPER_CLASS_RE strips section-scale width: a
// standalone section on a page of its own earns `py-12 md:py-20`, but the
// same markup spliced into the middle of an article opens a visible gap that
// reads as a different page breaking into the copy — the exact complaint
// this was reported as. Only py/my at 10+ (2.5rem+) qualifies as section
// scale; ordinary in-flow spacing (py-4, mb-6, ...) is left alone, since
// SOME breathing room is correct for an inserted block. Responsive variants
// carry the same prefix convention as the size rule above.
const BLOG_UNSAFE_SECTION_SPACING_RE = /^(?:[\w-]+:)?(?:py|my)-(?:1[0-9]|[2-9][0-9])$/;

// Generalized beyond "blog" (2026-09-10): the real question was never
// specifically about /blog/ — it's whether the TARGET page is one where an
// inserted component is a small addition to an established page (an
// article, a legal page, a location/service page, ...) versus a page type
// this site conventionally builds AS a full-bleed section/page (a
// homepage, a landing page, a dedicated FAQ page, a blog LISTING).
// classifyPageType (design-agent/live-analysis/schema.js) is the same
// classifier the rest of the platform already uses for page-type-aware
// guidance (page-templates.js) — reusing it here means a legal page, a
// location page, or any future client's equivalent all get the same
// protection a blog post did, not just URLs containing "/blog/".
// Deliberately NOT 'service'/'location' (or 'homepage'/'landing'/'faq'):
// those page types conventionally have their OWN dedicated, section-scale
// FAQ/CTA block as part of the page's normal design (the 2026-09-09 fix's
// own regression coverage treats a /services/ page's real section sizing as
// correct, not a defect to strip). 'blog-article' and 'legal' are pure prose
// flow with no section-building convention at all.
//
// 'other' is NOT included, even though it's unclassified — confirmed live on
// site 1 (2026-09-17, PR #103): classifyPageType has no dedicated case for
// /about/ (or /team/, /contact/, /careers/, /customers/, /pricing/, a
// products index, ...), so every one of those genuinely full-section pages
// fell into 'other' and got treated as inline prose. expand-content's
// external-citations draft then had its wrapper's `container-custom py-12
// md:py-20` stripped to nothing and its heading shrunk from
// `text-3xl md:text-4xl lg:text-5xl` to `text-2xl`, breaking the entire
// About page's layout (no container = no width constraint, no padding) on
// a page that was never inline prose to begin with. Treating a genuinely
// unknown page type as "assume the riskier of the two guesses" was the
// wrong default — a false-narrow classification (missing the strip on a
// truly inline unclassified page) just means captured section markup keeps
// its normal section scale, which still looks like it belongs on the site;
// a false-wide one (this incident) breaks the page outright.
const INLINE_CONTENT_PAGE_TYPES = new Set(['blog-article', 'legal']);

export function isInlineContentPage(pageUrl) {
  if (typeof pageUrl !== 'string' || !pageUrl) return false;
  return INLINE_CONTENT_PAGE_TYPES.has(classifyPageType(pageUrl));
}

// When the site's OWN design profile has real, live-observed typography for
// a SUBHEADING role on this exact page type (profile.pageTypePatterns —
// same evidence page-templates.js's canonical page templates already draw
// on), that is a strictly better correction than blindly stripping the
// captured template's oversized class down to nothing: it's the real class
// this site already uses for an in-page subheading on THIS page type, not a
// guess. Only 'subheading' counts — 'heading' is the page's own H1/top-level
// anchor, never the right role for an inserted FAQ question or similar.
// Falls back to null (never invents a class) only when the site has NEITHER
// piece of real evidence — no page-type-specific subheading class AND no
// site-wide section-heading class. That floor matters because
// pageTypePatterns[type].textHierarchy is a page-TYPE-specific summary a
// site only has once the Design Agent has actually seen a page of that
// type; a site mid-rollout (freshly onboarded, or a page type the weekly
// rescan hasn't covered yet) can easily have neither. Rather than stripping
// straight to an unstyled tag in that gap, typography.heading.section is
// used instead — the site's own real h2/section-heading class, already
// cross-checked against live evidence by correctHeadingTypography
// (profile-extract.js), just not specific to this exact page type. Still
// 100% grounded in something this site's own pages actually use, never a
// guess, same discipline as every other slot here.
// Whatever class is chosen here is about to be applied to a heading nested
// INSIDE an article's body copy, so it can never be allowed to carry a
// section-headline size — that is the exact defect the caller is correcting.
// Filtering the chosen class rather than trusting its source is what makes
// this safe for both branches below: a page-type-specific subheading class is
// real evidence but still comes from a page where that role may render at
// section scale, and typography.heading.item is a site-wide item scale that
// legitimately includes `md:text-3xl` on some sites (site 1's does).
function inlineSafeHeadingClass(classes) {
  const kept = String(classes || '').split(/\s+/).filter((c) => c && !isBlogUnsafeHeadingSize(c));
  return kept.length ? kept.join(' ') : null;
}

function groundedInlineHeadingClass(designProfile, pageUrl) {
  const pageType = typeof pageUrl === 'string' ? classifyPageType(pageUrl) : null;
  const hierarchy = pageType && designProfile?.pageTypePatterns?.[pageType]?.textHierarchy;
  const entry = Array.isArray(hierarchy) && hierarchy.find((h) => h?.role === 'subheading' && h.classes);
  // typography.heading.ITEM, not .section. The old fallback here was
  // .section — the site's own page/section HEADLINE class — which made this
  // function INFLATE the very heading it exists to shrink whenever a site had
  // no page-type-specific evidence (confirmed live on site 1: every block
  // spliced into a blog post rendered at `text-3xl md:text-4xl lg:text-5xl`,
  // because pageTypePatterns had no 'blog-article' entry to draw on — see
  // design-agent/live-analysis/capture.js's DEEPER_SAMPLE_TYPES for why that
  // entry was systematically missing). .item is the site's own repeating-item
  // scale, which is what an in-article subheading actually is. Falling through
  // to null (leave the stripped heading unsized, inheriting the article's own
  // copy) is strictly better than restoring a hero size.
  // Most exact first: the subheading class observed on THIS page's own design
  // group sample (profile.layoutGroups — every known page was compared, so a
  // post built differently from the other posts uses its own template's
  // class). Falls through to the page-type summary, then the site-wide item
  // scale, exactly as before, whenever the page is not in a saved group or its
  // sample shows no subheading class.
  // `null` from the group means the sample's subheadings are genuinely plain
  // (no class): the exact design is "inherit the article's styling", so no
  // heading class is applied — never a homepage class borrowed from elsewhere.
  const groupClass = groupObservedClass(designProfile, pageUrl, 'subheading');
  if (groupClass === null) return null;
  const candidate = groupClass || (entry ? entry.classes : designProfile?.typography?.heading?.item);
  return candidate ? inlineSafeHeadingClass(candidate) : null;
}

function stripClassesMatching(html, predicate) {
  if (!html) return html;
  return html.replace(/class="([^"]*)"/g, (full, list) => {
    const kept = list.split(/\s+/).filter((c) => c && !predicate(c));
    return kept.length ? `class="${kept.join(' ')}"` : '';
  });
}

// Exported standalone (not just through sanitizeCapturedTemplate below) for
// newpage-render.js's contentWrapper — that one wraps a WHOLE net-new page
// body, not a section nested inside an existing page, so the BLOG_UNSAFE
// container-sizing strip below never applies to it (a page's own top-level
// layout container is correct there by definition); only a fixed height
// is unconditionally wrong on any element holding arbitrary-length body copy.
//
// Skips <svg> elements: an icon's fixed h-N (paired with w-N, e.g. an arrow
// glyph next to a link) is a completely different case from a fixed height
// on a text-flow wrapper — an SVG scales its own fixed viewBox, it never
// holds arbitrary-length body copy that a height could clip or overlap.
// Confirmed live: zunkireelabs.com's related-resources link row carries a
// `w-4 h-4` arrow icon, and stripping only the h-4 (leaving w-4) rendered the
// icon at browser-default intrinsic height instead of its real square size.
export function stripFixedHeightClass(html) {
  if (!html) return html;
  return html.replace(/(<(svg|[a-zA-Z][\w-]*)\b[^>]*\sclass=")([^"]*)(")/g, (full, prefix, tag, list, suffix) => {
    if (tag.toLowerCase() === 'svg') return full;
    const kept = list.split(/\s+/).filter((c) => c && !isFixedHeightClass(c));
    return kept.length ? `${prefix}${kept.join(' ')}${suffix}` : `${prefix}${suffix}`;
  });
}

// Applied to every captured template right before render — DEFAULT_* templates
// carry no classes at all, so this is a no-op for them. `inline` replaces
// the old blog-only `blog` flag (see isInlineContentPage above);
// `groundedHeadingClass`, when the site's own design profile has real
// evidence for this exact page type, REPLACES the stripped heading-size
// class with the site's own real subheading class instead of leaving the
// row with no size class at all — a grounded correction, not just removal.
export function sanitizeCapturedTemplate(template, { inline = false, groundedHeadingClass = null } = {}) {
  if (!template) return template;
  const strippedRow = stripClassesMatching(stripFixedHeightClass(template.row),
    (c) => inline && isBlogUnsafeHeadingSize(c));
  return {
    ...template,
    wrapper: stripClassesMatching(stripFixedHeightClass(template.wrapper),
      (c) => inline && (BLOG_UNSAFE_WRAPPER_CLASS_RE.test(c) || BLOG_UNSAFE_SECTION_SPACING_RE.test(c))),
    row: (inline && groundedHeadingClass && strippedRow !== template.row)
      ? applyHeadingClass(strippedRow, groundedHeadingClass)
      : strippedRow,
  };
}

// The replacement class belongs on the HEADING the size was just stripped
// from, not on whatever element happens to carry the row's first class
// attribute. Those are frequently not the same element: expand-content's row
// opens with a <section> wrapper and only then the <h2>, so the old
// first-class-attribute replace put a heading class on the section (where it
// cascades onto every child) and left the real <h2> with no size at all —
// visible live on site 1 as an oversized block whose own heading was unstyled.
// Falls back to the previous behaviour only when the row has no heading tag
// at all, so a template shape this doesn't understand degrades rather than
// silently dropping the correction.
const HEADING_WITH_CLASS_RE = /(<h[1-6]\b[^>]*?\sclass=")([^"]*)(")/i;
const HEADING_WITHOUT_CLASS_RE = /(<h[1-6])(\s|>)/i;
function applyHeadingClass(row, headingClass) {
  if (HEADING_WITH_CLASS_RE.test(row)) {
    return row.replace(HEADING_WITH_CLASS_RE, (full, open, list, close) => `${open}${cx(list, headingClass)}${close}`);
  }
  if (HEADING_WITHOUT_CLASS_RE.test(row)) {
    return row.replace(HEADING_WITHOUT_CLASS_RE, (full, tag, after) => `${tag} class="${headingClass}"${after}`);
  }
  return row.replace(/class="([^"]*)"/, (full, list) => `class="${cx(list, headingClass)}"`);
}

// The JSON-LD itself (content.schemaJsonLd) is already a deterministic
// transform of the same approved items (server/generators/faq.js), reused
// verbatim here rather than re-derived, so there's exactly one source of
// truth for it — only the visible HTML representation varies per site.
export function renderFaqHtml(items, template = DEFAULT_FAQ_TEMPLATE) {
  const rows = items.map((qa, i) => fillTemplate(template.row, {
    INDEX: String(i + 1), QUESTION: escapeHtml(qa.question), ANSWER: escapeHtml(qa.answer),
  }));
  return renderFromTemplate(template, rows);

}

// Deliberately NOT DEFAULT_FAQ_TEMPLATE's <dl>/<dt>/<dd> shape, even though
// this reuses the same accordion styling intent — a <dt> is not a heading
// tag, so content rendered that way would never satisfy the real
// "question-style heading" check (page-content.js's questionHeadingCount:
// h1/h2/h3 whose text ends in "?") that this generator exists to fix,
// regardless of how it looks. <details>/<summary> is a native, always-
// reasonably-styled disclosure widget (unlike the retired qa-subheadings
// bug's bare <h2> dumped in body text — see ai-visibility.js's retirement
// note), so it never ships looking broken even with zero site-specific CSS,
// while still nesting a real <h3> so the check the audit runs actually
// passes. A site can still capture componentTemplates.qaContent later for
// exact visual parity with its own accordion, same as faq/expand-content
// support — this default just never requires that onboarding step first.
const DEFAULT_QA_TEMPLATE = {
  wrapper: '<div class="qa-content">\n{{ROWS}}\n</div>',
  row: '  <details>\n    <summary><h3>{{QUESTION}}</h3></summary>\n    <p>{{ANSWER}}</p>\n  </details>',
};

// A site that captured its real FAQ accordion but never captured a separate
// qaContent template should get its OWN accordion for Q&A content too, not
// the generic default above. To a reader these are the same component, and
// letting one page render the site's real accordion while another renders a
// bare <details> block is exactly the "the FAQ on this page doesn't look like
// the FAQ on the other pages" inconsistency reported on site 1 (/team/ and
// blog posts against / and /resources/). componentTemplates.qaContent still
// wins outright when a site really has captured a distinct one.
//
// Gated on the captured row carrying a real h1/h2/h3, because qa-content
// exists to satisfy questionHeadingCount (page-content.js counts h1/h2/h3
// whose text ends in "?"). Borrowing an faq template built on <dt> or <span>
// would look right and silently fail the very check the draft was queued to
// fix — the same trap DEFAULT_QA_TEMPLATE's own comment describes.
export function faqTemplateUsableForQa(faqTemplate) {
  if (!faqTemplate?.row) return null;
  return /<h[123][\s>]/i.test(faqTemplate.row) ? faqTemplate : null;
}

// INDEX mirrors renderFaqHtml's own fill exactly — a captured qaContent
// template is real site markup that may reuse the same interactive
// accordion pattern as componentTemplates.faq (activeIndex-keyed toggle
// state, e.g. Alpine's `x-show="activeIndex === {{INDEX}}"`), so this must
// substitute the same placeholder faq's own row template does. Harmless
// no-op for a plain DEFAULT_QA_TEMPLATE/static template with no {{INDEX}}
// token — fillTemplate only replaces tokens that are actually present.
/** Pure. The sections whose heading the page does not already have in its own text (our earlier added block does not count, so a re-apply keeps its sections). */
export function newSectionsOnly(fileContent, sections) {
  const own = String(fileContent || '').replace(/<!--\s*SEOAI:EXPANDEDCONTENT:START\s*-->[\s\S]*?<!--\s*SEOAI:EXPANDEDCONTENT:END\s*-->/g, '');
  const plain = (t) => String(t || '').replace(/<[^>]+>|[*_`#?:]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const have = new Set([...own.matchAll(/^#{1,3}\s+(.+)$|<h[1-3]\b[^>]*>([\s\S]*?)<\/h[1-3]>/gm)].map((x) => plain(x[1] ?? x[2])));
  return sections.filter((s) => !have.has(plain(s?.heading)));
}

export function renderQaHtml(items, template = DEFAULT_QA_TEMPLATE) {
  const rows = items.map((qa, i) => fillTemplate(template.row, {
    INDEX: String(i + 1), QUESTION: escapeHtml(qa.question), ANSWER: escapeHtml(qa.answer),
  }));
  return renderFromTemplate(template, rows);
}

const DEFAULT_LINKS_TEMPLATE = {
  wrapper: '<ul class="related-links">\n{{ROWS}}\n</ul>',
  row: '  <li><a href="{{URL}}">{{ANCHOR_TEXT}}</a></li>',
};

// anchorText/targetUrl are escaped since they ultimately come from LLM
// output (already filtered against real candidate URLs at generation time,
// see generators/internal-links.js, but still untrusted as raw HTML).
export function renderLinksHtml(suggestions, template = DEFAULT_LINKS_TEMPLATE) {
  const rows = suggestions.map((s) => fillTemplate(template.row, {
    URL: escapeHtml(s.targetUrl), ANCHOR_TEXT: escapeHtml(s.anchorText),
  }));
  return renderFromTemplate(template, rows);
}

const DEFAULT_EXPAND_TEMPLATE = {
  wrapper: '<div>\n{{ROWS}}\n</div>',
  // No <p> wrapper here: markdownToHtml already wraps every block it emits
  // (prose in <p>, "- " lists in <ul>) itself, since a body can legally
  // contain both — a fixed outer <p> would nest a <ul> inside a <p>, which
  // is invalid HTML that browsers recover from by force-closing the <p>
  // early, silently dropping/misplacing whatever body text came after the
  // list (see the marker-merge.test.js regression for a live example).
  row: '  <h2>{{HEADING}}</h2>\n  {{BODY}}',
};

// Converts the light markdown expand-content's prompts sometimes produce
// (bold/italic emphasis, inline links, and — the external-citations focus's
// natural way of listing several sources — a "- item" bullet list) into real
// HTML instead of leaking literal `**`/`[text](url)`/`- ` syntax as visible
// text (escapeHtml alone just escapes <>&", it never parses markdown). A
// link is only ever rendered as a real <a> when its href is an actual
// http(s) URL; anything else (a bare "#", empty, or missing href) is
// deliberately downgraded to its plain text — expand-content.js's own
// prompt no longer asks for placeholder citation links, but this is the
// last line of defense against ever publishing a dead anchor to a live
// site.
function markdownInline(text, linkClass) {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (m, label, href) => `<a href="${href}"${attrIf(linkClass)}>${label}</a>`)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
}

// A GFM-style pipe-table row: at least one `|` with real content around it
// (excludes a stray line that merely contains a literal "|" in prose).
const TABLE_ROW_RE = /^\s*\|?.*\|.*\|?\s*$/;
// The required separator row directly under a table's header, e.g.
// `|---|:--:|--:|` — this is what actually distinguishes a real table from
// prose that happens to contain pipe characters.
const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

// Splits one pipe-delimited row into trimmed cells, dropping the empty
// leading/trailing entries a row's optional outer `|` produces.
function splitTableRow(line) {
  const cells = line.trim().split('|').map((c) => c.trim());
  if (cells.length && cells[0] === '') cells.shift();
  if (cells.length && cells[cells.length - 1] === '') cells.pop();
  return cells;
}

// generators/expand-content.js's SYSTEM_COMPARISON focus explicitly asks the
// LLM for "a comparison table structure", and it reliably answers with GFM
// pipe-table syntax in the body's free-form prose — this function's only
// caller runs on exactly that kind of text. Without this, a table's `|`/`-`
// syntax matched none of the bullet/paragraph branches below, so it fell
// through to the plain-paragraph case and shipped as one long line of
// literal pipes and dashes straight to a live page (confirmed live:
// zunkireelabs.com/locations/kathmandu/, PR #64 on zunkireelabs-web).
// `style` is the SAME per-tenant table convention renderComparisonTable
// below already applies (componentTemplates.table, captured from a real
// table in the tenant's own repo). Without it, a comparison table the model
// happened to write as MARKDOWN shipped as a bare, class-less <table> —
// no borders, no padding, no header contrast — sitting directly beside a
// STRUCTURED table on the same page that did carry the site's real classes.
// On a Tailwind site that is a visibly foreign block, and it reached live
// pages autonomously: the styling was threaded to the structured path and
// silently not to this one, even though the same prompt produces both
// shapes interchangeably.
function markdownTable(lines, startIndex, style = {}) {
  const header = splitTableRow(lines[startIndex]);
  const rows = [];
  let i = startIndex + 2; // skip the header row and its separator row
  while (i < lines.length && TABLE_ROW_RE.test(lines[i]) && !TABLE_SEPARATOR_RE.test(lines[i])) {
    rows.push(splitTableRow(lines[i]));
    i++;
  }
  const th = header.map((c) => `<th${attrIf(style.th)}>${markdownInline(c, style.linkClass)}</th>`).join('');
  const body = rows.map((r) => `<tr${attrIf(style.tr)}>${r.map((c, idx) => (
    `<td${attrIf(idx === 0 ? (style.tdFirst || style.td) : style.td)}>${markdownInline(c, style.linkClass)}</td>`
  )).join('')}</tr>`).join('');
  const html = `<table${attrIf(style.table)}><thead${attrIf(style.thead)}><tr>${th}</tr></thead>`
    + `<tbody${attrIf(style.tbody)}>${body}</tbody></table>`;
  return { html: style.wrapper ? `<div class="${style.wrapper}">${html}</div>` : html, nextIndex: i };
}

// A table whose row breaks were lost, arriving as ONE line:
// `| Feature | A | B | |---|---|---| | Row | x | y |`. The line-based
// detection above cannot see it — there is no next line to test for a
// separator row — so it fell through to the plain-paragraph branch and
// shipped as literal pipes and dashes on a live page, exactly the failure
// markdownTable itself was added to stop (see its comment above).
//
// The only place two pipes appear with nothing but spaces/tabs between them
// in a well-formed pipe table is a row boundary: the previous row's closing
// pipe followed by the next row's opening pipe (an interior cell separator
// always has real content on at least one side). Newlines are deliberately
// NOT matched, so an already-correct multi-line table is never touched.
const COLLAPSED_TABLE_LINE_RE = /\|[ \t]*:?-{2,}/;
const ROW_BOUNDARY_RE = /\|([ \t]+)\|/g;

function reflowCollapsedTableRows(line) {
  // Only a line carrying a separator run INSIDE it is treated as collapsed.
  // A normal single row with an empty middle cell ("| A |  | C |") also has
  // two pipes separated by spaces, and must never be split on that alone.
  if (!COLLAPSED_TABLE_LINE_RE.test(line)) return [line];
  return line.replace(ROW_BOUNDARY_RE, '|\n|').split('\n');
}

// generators/expand-content.js's SYSTEM_COMPARISON prompt asks for "a
// comparison table structure" without dictating a format, so the model's
// answer isn't consistently GFM markdown (handled by the table parser
// below) — it sometimes writes the table as literal HTML instead. Passed
// through the escape-everything path below, that real markup got neutered
// into visible `&lt;table class=...&gt;` text on a live page (confirmed:
// zunkireelabs.com/locations/, PR #64 on zunkireelabs-web). This is trusted
// content from this platform's own generation pipeline, not untrusted user
// input, so a body that already opens with a real HTML block tag is used
// verbatim instead of being escaped and reparsed as prose.
const HTML_BLOCK_RE = /^\s*<(table|div|section|ul|ol)\b/i;

// `style` carries both this platform's table classes (table/th/tr/td/
// wrapper — see tableStyleFor below) and its real paragraph/list/link
// typography (bodyClass/linkClass/listWrapperClass/listItemClass — see
// proseStyleFor). Applying the site's OWN typography here, not just a
// wrapper around the whole block, is what markdown-prose-render.js's own
// comment identifies as the actual fix for "generated text looks flat next
// to the real ones" — that module already does this for whole-new-page
// bodies; this brings the same real classes to expand-content/faq prose,
// the one rendering path that was still shipping bare <p>/<ul>.
function markdownToHtml(text, style = {}) {
  if (HTML_BLOCK_RE.test(text)) return text.trim();
  const escaped = escapeHtml(text);
  const parts = [];
  let listItems = [];
  let textLines = [];
  const flushText = () => {
    if (textLines.length) {
      parts.push(`<p${attrIf(style.bodyClass)}>${textLines.map((line) => markdownInline(line, style.linkClass)).join('\n')}</p>`);
      textLines = [];
    }
  };
  const flushList = () => {
    if (listItems.length) {
      parts.push(`<ul${attrIf(style.listWrapperClass)}>${listItems.map((item) => `<li${attrIf(style.listItemClass)}>${markdownInline(item, style.linkClass)}</li>`).join('')}</ul>`);
      listItems = [];
    }
  };
  // Split on real newlines first, then restore the row breaks of any table
  // that arrived collapsed onto one line (reflowCollapsedTableRows) — after
  // this, both shapes look identical to the line-based detection below.
  const lines = escaped.split('\n').flatMap(reflowCollapsedTableRows);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const bullet = /^-\s+(.*)$/.exec(line);
    if (TABLE_ROW_RE.test(line) && TABLE_SEPARATOR_RE.test(lines[i + 1] || '')) {
      flushText();
      flushList();
      const { html, nextIndex } = markdownTable(lines, i, style);
      parts.push(html);
      i = nextIndex - 1; // for-loop's own i++ advances past the last consumed row
    } else if (bullet) {
      flushText();
      listItems.push(bullet[1]);
    } else {
      flushList();
      if (!line.trim()) { flushText(); continue; } // a blank line starts a new paragraph
      textLines.push(line);
    }
  }
  flushText();
  flushList();
  return parts.join('\n');
}

// column key ("zunkiree_labs", "serviceArea") -> a real header label
// ("Zunkiree Labs", "Service Area"), for a comparison table whose columns
// are whatever keys the model chose (see renderComparisonTable below).
function toTitleCase(key) {
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

// generators/expand-content.js's comparison-content focus can attach a
// structured "table" alongside a section's body — an array of plain
// {column: value} rows, every row sharing the first row's key set (its
// generation-time sanitizer, sanitizeTable, already enforces this shape and
// caps its size — this only re-derives columns from row[0] defensively).
// Rendered with OUR OWN escaped markup, never whatever HTML/CSS a model
// might invent for the same data (that's exactly the class of bug
// markdownToHtml's HTML_BLOCK_RE passthrough exists to contain elsewhere,
// not extend here) — column labels are Title Cased from the row keys so
// "zunkiree_labs" reads as "Zunkiree Labs" rather than leaking the raw
// field name. Returns '' (not a stray empty <table>) for anything
// malformed, so a caller can always safely concatenate this after body
// prose.
// `style` is the site's own table convention. Best case, it's a real
// captured tenant table (componentTemplates.table, a class map captured from
// a real table in the tenant's repo — see scripts/capture-component-
// template.js). When no site has ever captured one — the common case, since
// nothing prompts a table capture the way faq/expand-content are captured on
// first use — tableStyleFor falls back to design-profile.js's projectTable(),
// the site's own real typography/color tokens composed into a table, the
// same grounded fallback markdown-table-render.js's buildTableHtml already
// gives every OTHER generated table on this platform. Only a site with
// NEITHER a captured table nor any usable typography/color evidence at all
// gets the bare '' fallback every slot below still has.
function attrIf(cls) {
  return cls ? ` class="${cls}"` : '';
}

function styleAttrIf(inline) {
  return inline ? ` style="${inline}"` : '';
}

// A tenant with no captured componentTemplates.table (and no captured card
// style to project one from — confirmed live on Chayce Properties, which has
// neither) previously fell straight through to a completely bare <table>:
// no width, no padding, no borders, no header contrast. A bare <table> is
// NOT "reasonably styled" by default the way DEFAULT_QA_TEMPLATE's native
// <details> is — browsers give it no sensible layout at all, so it shrinks
// to its content width and sits in the page next to a large dead gap where
// the rest of the row should be (the reported Chayce Properties defect: a
// comparison table only filling half its row). Deliberately inline CSS, not
// a class, and deliberately colorless (currentColor / a neutral gray-alpha
// border) rather than any brand choice — the same "never borrow another
// tenant's look" rule the class-based styling above already follows, just
// extended to cover the case where there's no captured class-based style to
// fall back to either.
const DEFAULT_TABLE_STYLE = {
  table: 'width:100%;border-collapse:collapse',
  th: 'text-align:left;padding:0.5em 0.75em;border-bottom:2px solid currentColor;opacity:0.85',
  td: 'padding:0.5em 0.75em;border-bottom:1px solid rgba(128,128,128,0.25)',
  tdFirst: 'padding:0.5em 0.75em;border-bottom:1px solid rgba(128,128,128,0.25);font-weight:600',
};

// Whether an expand/refresh draft would render ANY table (a structured section.table, or a Markdown table in a body).
// backend.js used to hold such a draft until a table was captured; since 2026-11-26 it is built (captured table, else projected, else DEFAULT_TABLE_STYLE).
export function draftHasTable(content) {
  const sections = Array.isArray(content?.sections) ? content.sections : [];
  return sections.some((sec) => (Array.isArray(sec?.table) && sec.table.length > 0)
    || /^\s*\|.*\|\s*$\n^\s*\|?\s*:?-{3,}/m.test(String(sec?.body || '')));
}

function renderComparisonTable(table, style = {}) {
  if (!Array.isArray(table) || !table.length) return '';
  const columns = Object.keys(table[0]);
  if (!columns.length) return '';
  const hasCapturedStyle = Boolean(style.table || style.th || style.td || style.tdFirst || style.thead || style.tbody);
  const resolved = hasCapturedStyle ? style : DEFAULT_TABLE_STYLE;
  const attr = hasCapturedStyle ? attrIf : styleAttrIf;
  const th = columns.map((c) => `<th${attr(resolved.th)}>${escapeHtml(toTitleCase(c))}</th>`).join('');
  const body = table.map((row) => `<tr${attr(resolved.tr)}>${columns.map((c, i) => (
    // The first column is the row label on every comparison table this renders,
    // and the site's own tables give it more weight than the values beside it.
    `<td${attr(i === 0 ? (resolved.tdFirst || resolved.td) : resolved.td)}>${escapeHtml(String(row?.[c] ?? ''))}</td>`
  )).join('')}</tr>`).join('');
  const html = `<table${attr(resolved.table)}><thead${attr(resolved.thead)}><tr>${th}</tr></thead>`
    + `<tbody${attr(resolved.tbody)}>${body}</tbody></table>`;
  // The wrapper carries the border/rounding on the sites that use one, and
  // keeps a wide table scrollable instead of overflowing its column.
  return style.wrapper ? `<div class="${style.wrapper}">${html}</div>` : html;
}

// Each section is a real, LLM-grounded heading+body pair (generators/
// expand-content.js). Heading stays plain-escaped (never expected to carry
// markdown); body runs through markdownToHtml since it's free-form prose.
// An optional structured table (see renderComparisonTable) renders as a
// sibling block right after the body — never nested inside body's own <p>,
// same "block content is never trapped in a <p>" rule markdownToHtml's own
// list/table handling already follows.
// A site's captured template can put {{BODY}} inside a <p>, because the real
// example it was captured from is one paragraph of prose. A generated body is
// not: markdownToHtml emits <p>/<ul>/<table> blocks, and renderComparisonTable
// appends a <div><table>. A <table> inside a <p> is invalid HTML, and browsers
// "fix" it by closing the <p> early — which strands the table OUTSIDE the
// styled wrapper it was supposed to be in, on the live page, silently.
//
// Swapping the slot's <p> for a <div> keeps the same class and the same visual
// result while being valid either way. Only done when the body actually
// contains a block element, so a one-paragraph body still renders as the
// site's own example did.
const BLOCK_LEVEL = /<(table|ul|ol|div|h[1-6]|blockquote|pre|figure|section|p)[\s>]/i;

function blockSafeRow(rowTemplate, body, slot) {
  if (!BLOCK_LEVEL.test(body)) return rowTemplate;
  const re = new RegExp(`<p(\\s[^>]*)?>(\\s*\\{\\{${slot}\\}\\}\\s*)</p>`);
  return rowTemplate.replace(re, (m, attrs, inner) => `<div${attrs || ''}>${inner}</div>`);
}

// A focus whose content is a single short line (author-byline: "By the X
// Team") gets the exact same full section-level padding as a multi-row
// comparison table when both are wrapped with the plain expand-content
// template — confirmed live on chayceproperties.com, where the wrapper's
// own .seoai-content-section rule (56px vertical padding, added so an
// injected section reads as a real page section rather than flat text —
// see that site's src/css/seoai-content.css) gives a one-sentence byline the
// same footprint as a whole comparison block. Appending this modifier class
// alongside — never replacing — the wrapper's own classes lets a site opt
// into a lighter treatment for exactly this case by defining
// `.seoai-content-section--compact` in its own stylesheet; a site with no
// such rule (i.e. every site but the ones that need it) gets an inert,
// unused class name and nothing else changes.
const COMPACT_EXPAND_FOCUSES = new Set(['author-byline']);

function appendWrapperClass(wrapperTemplate, extraClass) {
  if (!wrapperTemplate) return wrapperTemplate;
  const classAttr = wrapperTemplate.match(/^(<div\s+class=")([^"]*)("[^>]*>)/);
  if (classAttr) {
    return `${classAttr[1]}${classAttr[2]} ${extraClass}${classAttr[3]}${wrapperTemplate.slice(classAttr[0].length)}`;
  }
  const bareDiv = wrapperTemplate.match(/^(<div)(\s|>)/);
  if (bareDiv) {
    return `${bareDiv[1]} class="${extraClass}"${bareDiv[2]}${wrapperTemplate.slice(bareDiv[0].length)}`;
  }
  return wrapperTemplate;
}

export function renderExpandedHtml(sections, template = DEFAULT_EXPAND_TEMPLATE, style = {}) {
  const rows = sections.map((s) => {
    const body = markdownToHtml(s.body, style) + renderComparisonTable(s.table, style);
    return fillTemplate(blockSafeRow(template.row, body, 'BODY'), {
      HEADING: escapeHtml(s.heading), BODY: body,
    });
  });
  return renderFromTemplate(template, rows);
}

// Turns one APPROVED draft's already-locked content into the literal
// marker values to splice in — the only place that decides "what text goes
// where." Every value here is either already-approved content verbatim
// (meta-title, faq questions/answers, the existing schemaJsonLd transform)
// or a deterministic wrapper around it — never a new LLM call, so preview
// and apply can never diverge from what a human actually approved.
//
// `mode` (see implementers/lib/render-inspector.js's inspectRenderMode and
// implementers/types.js for the full contract — decided by live page
// inspection, not static config) selects which representation
// of the content to splice, for any type that has more than one:
//   'visible' (default) — today's exact original behavior, unchanged.
//   'schema-only' — only the structured-data fragment, for a content type
//     that has one (currently just faq — schema is already schema-only by
//     nature). A content type with no schema fragment (meta-title,
//     internal-links) honestly errors rather than silently no-op'ing —
//     same no-fabrication discipline as agents/ai-visibility.js.
//
// `componentTemplates` is the calling site's
// url_file_map.siteRoot.componentTemplates ({faq,expandContent,
// internalLinks,qaContent}, each optional).
//
// `designProfile` (optional) is the site's whole design language
// (design-agent/lib/design-profile.js). When a specific template is absent,
// a projection from that profile is used BEFORE any DEFAULT_* fallback —
// that ordering is the point. The DEFAULT_* templates are generic markup
// invented here, so two generators falling back to them on the same site
// present content in two different visual languages, neither of which is the
// site's. A projection is the site's own typography, spacing and component
// conventions. DEFAULT_* now only applies to a site with no design knowledge
// at all.
// Adapts design-profile.js's projectTable() output shape ({tableClass,
// headerCellClass, rowClass, cellClass}) onto the flat {table, th, tr, td,
// wrapper} shape markdownTable/renderComparisonTable consume — the exact
// same real, grounded classes markdown-table-render.js's buildTableHtml
// already uses for every OTHER generated table on this platform (content-
// integrity-repair, whole-new-page bodies), just mapped onto this renderer's
// field names instead of leaving expand-content as a second table pipeline
// with no grounding of its own. No real per-tenant wrapper evidence exists
// for a PROJECTED table (only a captured componentTemplates.table has one),
// so buildTableHtml's own structural default — a horizontal-scroll wrapper —
// applies here too; that is a layout safety net, not a style choice.
function projectedTableStyle(designProfile) {
  const projected = projectTable(designProfile);
  if (!projected) return null;
  return {
    table: projected.tableClass, th: projected.headerCellClass, td: projected.cellClass, tr: projected.rowClass,
    wrapper: 'overflow-x-auto',
  };
}

// A real captured tenant table (componentTemplates.table) always wins when
// present; a projection from the site's own typography/color tokens is the
// grounded fallback — same "configured || projected || bare" precedence
// every other component template here already follows (see templateFor) —
// so a site with no captured table markup no longer ships one with zero
// classes at all.
function tableStyleFor(componentTemplates, designProfile) {
  return componentTemplates.table || projectedTableStyle(designProfile) || {};
}

// The site's own real paragraph/list/link typography — the same source
// markdown-prose-render.js's projectMarkdownProseInBody already applies to
// whole-new-page bodies. Wired in here too so expand-content/faq prose
// doesn't stay the one rendering path still shipping bare, unstyled <p>/
// <ul> — see that module's own comment on why a wrapper alone never fixes
// this ("the wrapper is not what styles a heading").
export function proseStyleFor(designProfile) {
  const typography = designProfile?.typography;
  if (!typography) return {};
  return {
    bodyClass: typography.body || null,
    linkClass: typography.link || null,
    listWrapperClass: designProfile?.components?.list?.wrapper || null,
    listItemClass: designProfile?.components?.list?.item || null,
  };
}

// The output guard (generators/lib/output-guard.js) runs on every value this
// returns, so hand-built and auto-built drafts are both covered: a rendered
// value with an empty wrapper, scraped-navigation/self-review JSON-LD, a
// header-less table, a link whose anchor doesn't describe its target, or an
// empty marker is refused here instead of being spliced into a client file.
// `resolveLinkTarget(url)` is optional (backend.js passes the site's
// url_file_map resolver); without it only the anchor/empty checks run.
/** A page that already shows a block under the card's heading (a post's own "More from the blog") gets "Related guides" instead of the same heading twice. */
function withoutRepeatedHeading(html, heading, pageHtml) {
  if (!heading || !pageHtml) return html;
  const re = new RegExp(`(<h[1-6][^>]*>)\\s*${heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(?=</h)`, 'i');
  // Our own earlier block is not the page's: it is what this one replaces.
  const own = pageHtml.replace(/<!-- SEOAI:INTERNALLINKS:START -->[\s\S]*?<!-- SEOAI:INTERNALLINKS:END -->/g, '');
  // Under ANY usual related heading of the page's own, not only the same words: the site's build allows one such section.
  return re.test(own) || /<h[23][^>]*>\s*(?:related (?:insights|reading|resources|articles)|more from the blog|more insights|keep reading)\s*</i.test(own) ? html.replace(re, '$1Related guides') : html;
}

export function buildMergeValues(actionType, content, mode = 'visible', componentTemplates = {}, designProfile = null, options = {}) {
  const built = buildMergeValuesUnchecked(actionType, content, mode, componentTemplates, designProfile, options);
  if (!built.ok) return built;
  // For expand/refresh only the NEW render is checked: the stored marker may
  // legitimately carry older sibling-focus content this draft does not own.
  const guardIssues = findMergeValueIssues(built.fresh || built.values, {
    suggestions: actionType === 'internal-links' ? content?.suggestions : null,
    resolves: options.resolveLinkTarget || null,
  });
  if (guardIssues.length) {
    return { ok: false, reason: 'output-guard', issues: guardIssues, error: `Output guard refused this draft before it reached the file: ${describeIssues(guardIssues)}.` };
  }
  const { fresh, ...rest } = built;
  // Ground the block in the page it lands on (page-design-match.js). Only with the page file in hand (apply/preview); the grounded classes are listed in `notes` so a person sees them.
  const pageEvidence = options.pageHtml || options.fileContent; // the LIVE page when the caller has it (colours often live in the layout, not the page file)
  if (pageEvidence && GROUNDED_ACTION_TYPES.has(actionType) && !(actionType === 'internal-links' && (componentTemplates.relatedGuidesCard || componentTemplates.relatedGuidesStandard))) {
    const notes = [];
    for (const [field, value] of Object.entries(rest.values || {})) {
      if (typeof value !== 'string') continue;
      const part = (fresh && typeof fresh[field] === 'string' && value.includes(fresh[field])) ? fresh[field] : value;
      const g = groundBlockInPage(part, pageEvidence, { markerName: GROUNDED_MARKER[actionType] });
      if (!g.changes.length) continue;
      rest.values[field] = value.replace(part, () => g.html);
      for (const c of g.changes) notes.push(`<${c.tag}> classes "${c.from}" replaced with the page's own "${c.to}".`);
    }
    if (notes.length) rest.notes = [...(rest.notes || []), ...[...new Set(notes)]];
  }
  return rest;
}

// ---- Verified stored components (design_baselines.components): the site's OWN cards / related-links / prose section / table, taken from its live pages and
// verified in a browser (lib/design-protection/component-*.js). Internal-links and expand-content render through them when they exist; they never invent markup.
// Anything the stored component cannot carry faithfully (a bullet list, a link inside a paragraph, a missing image) returns { ok:false, reason }: the caller then
// falls back to today's behaviour, or, in DESIGN_NATIVE_STRICT mode, stops and says why (mode.js).
const NO_TOKENS = (what) => ({ ok: false, reason: 'no-reliable-tokens', error: `This site shows no ${what} of its own and its design baseline has no reliable measured typography to style the standard one from, so nothing was generated. A look is never invented.` });
const hasText = (v) => typeof v === 'string' && v.trim().length > 0;

/** Pure. Internal-links through the template's verified cards (title, description, image, link) or related-links (title, link). null = none stored. */
export function storedRelatedLinks(suggestions, stored, heading = 'Related guides') {
  const items = suggestions.map((sg) => ({ url: sg.targetUrl, title: sg.meta?.title || sg.targetTitle || sg.anchorText, text: sg.meta?.description || null, image: sg.meta?.image || null }));
  const tried = [];
  if (stored?.cards?.wrapper) {
    const r = renderComponent('cards', stored.cards, { heading, items });
    if (r.ok) return { ok: true, html: r.html, kind: 'cards' };
    tried.push(`cards: ${r.reason}`);
  }
  if (stored?.['related-links']?.wrapper) {
    const r = renderComponent('related-links', stored['related-links'], { heading, items });
    if (r.ok) return { ok: true, html: r.html, kind: 'related-links' };
    tried.push(`related-links: ${r.reason}`);
  }
  return tried.length ? { ok: false, reason: tried.join('; ') } : null;
}

/** Pure. Internal-links through the platform's STANDARD cards (or plain related links when no item has a description), styled from this client's tokens. null when the tokens carry no look. */
export function standardRelatedLinks(suggestions, tokens, heading = 'Related guides') {
  const items = suggestions.map((sg) => ({ url: sg.targetUrl, title: sg.meta?.title || sg.targetTitle || sg.anchorText, text: sg.meta?.description || null }));
  const kind = items.every((i) => hasText(i.text)) ? 'cards' : 'related-links';
  const c = resolveComponent(kind, null, tokens);
  if (!c) return null;
  const r = renderComponent(kind, c.rec, { heading, items });
  return r.ok ? { ok: true, html: r.html, kind } : { ok: false, reason: `${kind}: ${r.reason}` };
}

/**
 * Pure. A component that stands ALONE (a table, a CTA): the client's own verified one when it has one, else the universal one styled from its tokens. Neither needs a prose
 * section or any other component beside it.
 */
export function standaloneComponent(kind, content, stored, tokens) {
  const c = resolveComponent(kind, stored?.[kind], tokens);
  if (!c) return NO_TOKENS(kind === 'cta' ? 'call-to-action' : kind);
  const r = renderComponent(kind, c.rec, content);
  if (!r.ok) return { ok: false, reason: 'component-unfillable', error: `The ${c.via === 'native' ? "site's verified" : 'standard'} ${kind} component could not be filled from this draft (${r.reason}).` };
  return { ok: true, html: r.html, via: c.via };
}

/** Pure. Paragraph blocks of a draft body, as escaped inline HTML; null when the body holds anything a paragraph component cannot carry (lists, headings, quotes, tables, links). */
export function plainParagraphs(body) {
  const blocks = String(body || '').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean);
  if (!blocks.length) return null;
  const rich = /^(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|\||<)|\n\s*([-*+]|\d+[.)]|\|)\s?|\[[^\]]+\]\(/;
  if (blocks.some((b) => rich.test(b))) return null;
  return blocks.map((b) => markdownInline(escapeHtml(b.replace(/\n/g, ' ')), undefined));
}

// A body with lists, links or a table, in the page's own text style. A numbered line starts its own paragraph and keeps its number.
function richBody(s, pageLook) {
  const st = styleFromTokens(pageLook); const top = `margin-top:${parseFloat(st.gap) / 2}px`;
  const css = { p: `${st.p};${top}`, ul: `margin:0;${top};padding:0 0 0 1.25em;list-style:disc`, li: `${st.p};${top}` };
  const text = String(s.body || '').replace(/^[*+]\s+/gm, '- ').replace(/\n(?=\d+[.)]\s)/g, '\n\n');
  const html = markdownToHtml(text).replace(/<(p|ul|li)>/g, (_, t) => `<${t} style="${css[t]}">`);
  if (!s.table?.length) return html;
  const cols = Object.keys(s.table[0]);
  const t = standaloneComponent('table', { headers: cols.map(toTitleCase), rows: s.table.map((row) => cols.map((c) => String(row?.[c] ?? ''))) }, null, pageLook);
  return `${html}<div style="${top}">${t.ok ? t.html : renderComparisonTable(s.table, {})}</div>`;
}

/** Pure. Added sections as ONE section in the page's own look: one heading, the rest as cards, or one under the other when a body has a list, a link or a table. null when nothing was measured to style it from. */
export function sectionGroup(sections, pageLook) {
  const rec = pageLook && resolveComponent('section-group', null, pageLook)?.rec;
  if (!rec) return null;
  const items = sections.map((s) => ({ heading: s.heading, paragraphsHtml: s.table?.length ? null : plainParagraphs(s.body), points: s.points }));
  const stacked = items.length < 2 || items.some((i) => !i.paragraphsHtml);
  const r = renderComponent('section-group', rec, stacked ? { stacked, sections: sections.map((s) => ({ heading: s.heading, bodyHtml: richBody(s, pageLook) })) } : { sections: items });
  return r.ok ? r.html : null;
}

/** Pure. Expand-content sections through the template's verified prose section (and table). null = nothing stored for it; { ok:false } = stored but cannot carry this draft. */
export function storedExpandedSections(sections, stored, tokens = null, { standardSection = false } = {}) {
  const sec = resolveComponent('content-section', stored?.['content-section'], standardSection ? tokens : null)?.rec; if (!sec?.wrapper) return null;
  const out = [];
  for (const s of sections) {
    const paragraphsHtml = plainParagraphs(s.body);
    if (!hasText(s.heading) || !paragraphsHtml) return { ok: false, reason: 'section body has lists, links or other markup a paragraph component cannot carry' };
    const r = renderComponent('content-section', sec, { heading: s.heading, paragraphsHtml });
    if (!r.ok) return { ok: false, reason: r.reason };
    out.push(r.html);
    if (Array.isArray(s.table) && s.table.length) {
      const tbl = resolveComponent('table', stored?.table, tokens)?.rec; if (!tbl?.wrapper) return { ok: false, reason: 'the draft has a table and the template shows no verified table' };
      const cols = Object.keys(s.table[0]); const t = renderComponent('table', tbl, { headers: cols.map(toTitleCase), rows: s.table.map((row) => cols.map((c) => String(row?.[c] ?? ''))) });
      if (!t.ok) return { ok: false, reason: `table: ${t.reason}` };
      out.push(t.html);
    }
  }
  return { ok: true, html: out.join('\n') };
}

const GROUNDED_MARKER = { 'expand-content': 'EXPANDEDCONTENT', 'refresh-content': 'EXPANDEDCONTENT', faq: 'FAQ', 'qa-content': 'QACONTENT', 'internal-links': 'INTERNALLINKS' };
const GROUNDED_ACTION_TYPES = new Set(Object.keys(GROUNDED_MARKER));

function buildMergeValuesUnchecked(actionType, content, mode = 'visible', componentTemplates = {}, designProfile = null, { suppressSchema = false, siteId = null, page = null, fileContent = null, pageHtml = null, storedFaq = null, storedComponents = null, designTokens = null, pageLook = null, cardsOnly = false } = {}) {
  // Resolved per call rather than precomputed: only the branch that actually
  // renders visible HTML for this action type ever needs one.
  // sanitizeCapturedTemplate runs here, once, for every actionType that
  // resolves a componentTemplate — not just faq/qa-content — so a bug like
  // 2026-09-09's (one site's Design Agent capture stamping `h-[70px]` onto
  // EVERY component wrapper: faq, qaContent, expandContent, internalLinks,
  // contentWrapper alike) can't ship on any of them, present or future.
  const inline = isInlineContentPage(page);
  const groundedHeadingClass = inline ? groundedInlineHeadingClass(designProfile, page) : null;
  const templateFor = (actionType_, configured, fallback) => sanitizeCapturedTemplate(
    configured
    || (designProfile ? projectComponentTemplate(designProfile, actionType_) : null)
    || fallback,
    { inline, groundedHeadingClass },
  );

  // expand-content only: a page whose OWN sections are built from the site's
  // card component (a portfolio/case-study grid — see
  // pageUsesCardSections/projectExpandContentCard) gets the card-wrapped
  // variant instead of the plain heading+paragraph row every other page uses.
  // `componentTemplates.expandContentCard` is a captured/verified override,
  // same precedence as every other slot here; falls through to a live
  // projection, then to the plain template exactly as before for a page (or
  // site) with no card evidence — never invents a card look.
  const expandContentTemplate = () => {
    if (page && pageUsesCardSections(designProfile, page)) {
      const chosen = componentTemplates.expandContentCard
        || (designProfile ? projectExpandContentCard(designProfile) : null);
      if (chosen) return sanitizeCapturedTemplate(chosen, { inline, groundedHeadingClass });
    }
    return templateFor('expand-content', componentTemplates.expandContent, DEFAULT_EXPAND_TEMPLATE);
  };
  if (actionType === 'meta-title') {
    if (mode === 'schema-only') return { ok: false, error: '"meta-title" has no schema-only representation.' };
    if (!content.selectedTitle) {
      return { ok: false, error: 'No title selected yet — pick one of the candidate titles (Draft Preview → "Use this") before this can be applied.' };
    }
    const values = { title: content.selectedTitle };
    // Marker-map field is `description` (matching the real front-matter key
    // this platform's target SSGs use), not the generator's own
    // `metaDescription` content field name — see LINE_CONVENTION_FIELDS'
    // and PLATFORM_DEFAULT_MARKERS['meta-title']'s comments for why the
    // names must differ here.
    if (content.metaDescription) values.description = content.metaDescription;
    return { ok: true, values };
  }

  if (actionType === 'faq') {
    if (!content.items?.length) return { ok: false, error: 'This FAQ draft has no items.' };
    // A blog/article/legal page (isInlineContentPage — same classifier
    // sanitizeCapturedTemplate's stripping above uses) gets the site's
    // captured inline Q&A treatment instead of its section-scale accordion,
    // same "different page type, different real component" precedent as
    // expandContentTemplate's card variant above. componentTemplates.faqInline
    // is authored to already match the page's own body typography (see
    // scripts/store-inline-faq-template.js), so it only needs the fixed-
    // height strip every captured template gets, not the blog-unsafe one.
    // Falls back to the ordinary faq template/projection when no inline
    // variant has been captured yet — never invents a look.
    // A person's design choice (Action Center, "Needs your design choice") names one of the site's OWN templates; it wins
    // over the default selection below, but only if that template really can show FAQ items on this site.
    const pickedKey = typeof content.designTemplate === 'string' ? content.designTemplate : null;
    const picked = pickedKey && isFaqCapableTemplate(componentTemplates[pickedKey]) ? componentTemplates[pickedKey] : null;
    // The page's OWN accordion, cloned (native-faq-exemplar.js): the LIVE rendered page only (never a source file: JSX/Astro would not survive a clone). Null for anything it cannot clone safely.
    // Else the template's VERIFIED stored exemplar (design_baselines.components): for a page whose FAQ slot is empty but whose template shows a FAQ elsewhere.
    const pageNativeFaq = picked ? null : nativeFaqTemplate(pageHtml);
    const faqRec = storedFaq || storedComponents?.faq || null;
    const stored = !picked && !pageNativeFaq && faqRec?.wrapper && faqRec?.row ? faqRec : null;
    // The site's own FAQ in every form it can show it: a person's pick, the page's own, the template's verified stored one, or a captured template of the site.
    // Only when it shows none is the STANDARD FAQ used, styled from this site's measured tokens (standard-component.js): the same structure for every client, its own look.
    const siteHasFaqTemplate = Boolean(componentTemplates.faq || (inline && componentTemplates.faqInline));
    const standardFaq = !picked && !pageNativeFaq && !stored && !siteHasFaqTemplate ? resolveComponent('faq', null, designTokens) : null;
    if (designNativeStrict(process.env, siteId) && !picked && !pageNativeFaq && !stored && !siteHasFaqTemplate && !standardFaq) return NO_TOKENS('FAQ component');
    const faqTemplate = picked
      ? sanitizeCapturedTemplate(picked, { inline, groundedHeadingClass })
      : pageNativeFaq
        ? pageNativeFaq
      : inline && componentTemplates.faqInline
        ? sanitizeCapturedTemplate(componentTemplates.faqInline)
        : templateFor('faq', componentTemplates.faq, DEFAULT_FAQ_TEMPLATE);
    // A stored component renders through component-render.js: a JS-driven accordion carries its observed behaviour with it (a plain template fill would leave it inert).
    const storedOut = stored ? renderComponent('faq', stored, { items: content.items }) : standardFaq ? renderComponent('faq', standardFaq.rec, { items: content.items }) : null;
    if (storedOut && !storedOut.ok) return { ok: false, reason: 'stored-component-unfillable', error: `The ${stored ? "site's verified" : 'standard'} FAQ component could not be filled from this draft (${storedOut.reason}).` };
    const visible = storedOut ? storedOut.html : renderFaqHtml(content.items, faqTemplate);
    // suppressSchema: the page already carries an FAQPage schema from the
    // OTHER FAQ/Q&A slot (qa-content) — see backend.js's hasExistingFaqSchema
    // check. 'faq' and 'qa-content' are independent marker fields, so
    // marker-merge's splice never overwrites one with the other; without
    // this, a page can end up with two separate FAQPage JSON-LD blocks.
    const schema = (!suppressSchema && content.schemaJsonLd) ? jsonLdScript(content.schemaJsonLd) : null;
    if (mode === 'schema-only') {
      if (!schema) {
        return { ok: false, error: suppressSchema
          ? 'This page already has an FAQPage schema from another FAQ/Q&A draft — nothing left to publish in schema-only mode.'
          : 'This FAQ draft has no schema/JSON-LD data to publish in schema-only mode.' };
      }
      return { ok: true, values: { faq: schema } };
    }
    return { ok: true, ...(stored ? { nativeKind: 'faq', componentOrigin: 'native' } : {}), ...(standardFaq ? { componentOrigin: 'standard', notes: ['This site shows no FAQ of its own, so the standard FAQ was built from its measured typography, colours and spacing. Check how it looks before approving.'] } : {}), values: { faq: schema ? `${visible}\n${schema}` : visible } };
  }

  if (actionType === 'schema') {
    if (!content.jsonLd) return { ok: false, error: 'This schema draft has no JSON-LD to apply.' };
    if (content.placeholderFields?.length) {
      return { ok: false, error: `This schema draft has ${content.placeholderFields.length} unverified placeholder field(s) (${content.placeholderFields.join(', ')}) — the model couldn't confirm these from the real page text. Fill them in manually (edit the draft) before this can be applied.` };
    }
    // Already structured-data-only by nature — every mode produces the same value.
    return { ok: true, values: { schema: jsonLdScript(content.jsonLd) } };
  }

  if (actionType === 'breadcrumbs') {
    if (mode === 'schema-only') return { ok: false, error: '"breadcrumbs" has no schema-only representation — it is already schema-only by nature.' };
    if (!content.jsonLd) return { ok: false, error: 'This breadcrumbs draft has no JSON-LD to apply.' };
    // Its own field, distinct from 'schema' — a page can have real Article/
    // Product/etc. schema (schema.js) AND a BreadcrumbList at the same time,
    // and marker-merge's splice is a wholesale replace, not an append (see
    // spliceMarkers below), so sharing one field/marker would mean whichever
    // of schema.js/breadcrumbs.js applies second silently destroys the
    // other's JSON-LD. Same reasoning faq.js's schemaJsonLd already gets its
    // own 'faq' field instead of also using 'schema'.
    return { ok: true, values: { breadcrumbSchema: jsonLdScript(content.jsonLd) } };
  }

  if (actionType === 'internal-links') {
    if (mode === 'schema-only') return { ok: false, error: '"internal-links" has no schema-only representation.' };
    if (!content.suggestions?.length) return { ok: false, error: 'This internal-links draft has no suggestions to apply.' };
    // Cards in the site's own design when it has one saved (componentTemplates.relatedGuidesCard, copied from its own page) or measured tokens for the
    // platform standard card (componentTemplates.relatedGuidesStandard); otherwise exactly the plain list this has always produced.
    // One card per target page, however many anchor phrases the draft holds for it.
    const suggestions = [...new Map(content.suggestions.map((sg) => [sg.targetUrl, sg])).values()];
    const items = suggestions.map((sg) => ({ url: sg.targetUrl, title: sg.meta?.title || sg.targetTitle || sg.anchorText, description: sg.meta?.description || null, image: sg.meta?.image || null }));
    const ownCard = componentTemplates.relatedGuidesCard?.card && componentTemplates.relatedGuidesCard?.section ? renderRelatedGuides(componentTemplates.relatedGuidesCard, items) : null;
    if (ownCard?.ok) return { ok: true, builtFromSite: true, values: { links: withoutRepeatedHeading(ownCard.html, componentTemplates.relatedGuidesCard.heading, pageHtml) }, notes: [] };
    // The template's browser-verified native component (cards, else related links) comes before the platform standard card or the plain list.
    const nativeLinks = storedRelatedLinks(suggestions, cardsOnly ? { cards: storedComponents?.cards } : storedComponents, content.heading || undefined);
    if (nativeLinks?.ok) return { ok: true, nativeKind: nativeLinks.kind, componentOrigin: 'native', values: { links: nativeLinks.html }, notes: [`Built from the site's own verified ${nativeLinks.kind} component.`] };
    // the site's own component exists but cannot carry these links: never a generic one in its place
    if (designNativeStrict(process.env, siteId) && nativeLinks) return { ok: false, reason: 'native-component-unfillable', error: `The site's verified component could not carry these links (${nativeLinks.reason}), so nothing was generated.` };
    const standard = componentTemplates.relatedGuidesStandard ? standardRelatedGuides(items, componentTemplates.relatedGuidesStandard) : null;
    if (standard?.ok) return { ok: true, builtFromSite: true, values: { links: standard.html }, notes: ['This site has no related-guides card of its own, so the platform standard card was built from its measured look. Check how it looks before approving; once approved it is the site\'s saved standard.'] };
    const universal = !componentTemplates.relatedGuidesCard && !componentTemplates.relatedGuidesStandard && !nativeLinks ? standardRelatedLinks(suggestions, designTokens, content.heading || undefined) : null;
    if (universal?.ok && !(cardsOnly && universal.kind !== 'cards')) return { ok: true, componentOrigin: 'standard', values: { links: universal.html }, notes: [`This site shows no ${universal.kind === 'cards' ? 'card' : 'related-links'} component of its own, so the standard one was built from its measured typography, colours and spacing. Check how it looks before approving.`] };
    // The site HAS a related-guides card but it could not be built (no usable items, a template missing a slot): a plain list on a card site is a design break, so this draft waits.
    if (componentTemplates.relatedGuidesCard || componentTemplates.relatedGuidesStandard) {
      return { ok: false, error: `This site shows related guides as cards, but the card could not be built for this draft (${ownCard?.reason || standard?.reason || 'unknown'}). A plain list would not match the site, so it was not generated.` };
    }
    if (cardsOnly) return { ok: false, reason: 'no-card-design', error: 'No card design could be read from this site, so no links were added: a plain list is never used.' };
    // Never the bare list, strict mode or not: it shipped as stray unstyled text on zunkireelabs-web's home page (PR #170, 2026-12-07) and broke Admizz's pages
    // before it. A site with no card of its own, no verified component and no measured tokens gets no internal-links block until one of them exists.
    if (!componentTemplates.internalLinks) return NO_TOKENS('related-guides component');
    // A links template captured from the header, footer, menu or page shell would ship body links dressed as site chrome (SRANK-49): never used.
    if (isNavigationTemplate(componentTemplates.internalLinks)) return { ok: false, reason: 'template-is-navigation', error: 'The stored internal-links template was captured from the site\'s header, footer or page frame, not from a related-content block, so it was not used. Capture the page\'s own related-guides block first.' };
    return { ok: true, values: { links: renderLinksHtml(suggestions, templateFor('internal-links', componentTemplates.internalLinks, DEFAULT_LINKS_TEMPLATE)) } };
  }

  // Standalone components: each has its own path and needs no prose section or other component beside it.
  if (actionType === 'table' || actionType === 'cta') {
    if (mode === 'schema-only') return { ok: false, error: `"${actionType}" has no schema-only representation.` };
    const r = standaloneComponent(actionType, content, storedComponents, designTokens);
    if (!r.ok) return r;
    return { ok: true, componentOrigin: r.via, ...(r.via === 'native' ? { nativeKind: actionType } : {}), values: { [actionType]: r.html }, notes: [r.via === 'native' ? `Built from the site's own verified ${actionType} component.` : `This site shows no ${actionType} component of its own, so the standard one was built from its measured typography, colours and spacing. Check how it looks before approving.`] };
  }

  if (actionType === 'canonical') {
    if (mode === 'schema-only') return { ok: false, error: '"canonical" has no schema-only representation.' };
    if (!content.canonicalUrl) return { ok: false, error: 'This canonical draft has no URL.' };
    // Object-shaped, not a plain string — see LINE_HEAD_FALLBACK_KEY and
    // spliceMarkers' own comment above for why: this same draft can land
    // either as a nested-HEAD-region <link> tag or a front-matter value,
    // and which one wins isn't known yet at this point in the pipeline.
    return {
      ok: true,
      values: {
        canonical: {
          block: `<link rel="canonical" href="${escapeHtml(content.canonicalUrl)}">`,
          line: content.canonicalUrl,
        },
      },
    };
  }

  if (actionType === 'open-graph') {
    if (mode === 'schema-only') return { ok: false, error: '"open-graph" has no schema-only representation.' };
    if (!content.ogTitle) return { ok: false, error: 'This Open Graph draft has no title.' };
    if (content.placeholderFields?.length) {
      return { ok: false, error: `This Open Graph draft has ${content.placeholderFields.length} unverified placeholder field(s) (${content.placeholderFields.join(', ')}) — the page had no real title/description to draft from. Fill them in manually (edit the draft) before this can be applied.` };
    }
    const tags = [
      `<meta property="og:title" content="${escapeHtml(content.ogTitle)}">`,
      `<meta property="og:description" content="${escapeHtml(content.ogDescription || '')}">`,
      // Twitter Card tags — deterministic mirror of the same real og:title/
      // description (see generators/open-graph.js), under the SAME
      // 'openGraph' field/marker rather than a new one: one generator, one
      // draft, one PR already covers both, so there's no coexistence
      // conflict the way schema.js/breadcrumbs.js has (nothing else ever
      // writes into this same marker).
      `<meta name="twitter:card" content="${escapeHtml(content.twitterCard || 'summary_large_image')}">`,
      `<meta name="twitter:title" content="${escapeHtml(content.twitterTitle || content.ogTitle)}">`,
      `<meta name="twitter:description" content="${escapeHtml(content.twitterDescription || content.ogDescription || '')}">`,
    ].join('\n');
    return { ok: true, values: { openGraph: tags } };
  }

  if (actionType === 'expand-content' || actionType === 'refresh-content') {
    if (mode === 'schema-only') return { ok: false, error: `"${actionType}" has no schema-only representation.` };
    if (!content.sections?.length) return { ok: false, error: `This ${actionType === 'refresh-content' ? 'content-refresh' : 'content-expansion'} draft has no sections.` };
    // refresh-content deliberately shares expand-content's real, per-site
    // 'expandedContent' marker/template — see refresh-content.js's own
    // comment: a second marker would need every onboarded site re-onboarded
    // before this could ever ship.
    const baseTemplate = expandContentTemplate();
    const template = COMPACT_EXPAND_FOCUSES.has(content.focus)
      ? { ...baseTemplate, wrapper: appendWrapperClass(baseTemplate.wrapper, 'seoai-content-section--compact') }
      : baseTemplate;
    const strict = designNativeStrict(process.env, siteId);
    // An article is a run of headings by design; on any other page several sections become one. A single section uses the site's own design when it has one.
    const ownDesign = storedComponents?.['content-section']?.wrapper || componentTemplates.expandContent?.wrapper;
    const group = inline || (content.sections.length === 1 && ownDesign) ? null : sectionGroup(content.sections, pageLook);
    // strict: no site-profile projection; the site's own section, else the standard one from its tokens. Otherwise only the table falls back to the standard (a section keeps today's projection).
    const nativeExpanded = storedExpandedSections(content.sections, storedComponents, designTokens, { standardSection: strict && !componentTemplates.expandContent });
    if (!group && strict && !nativeExpanded?.ok && !componentTemplates.expandContent) {
      return nativeExpanded ? { ok: false, reason: 'native-component-unfillable', error: `The section component could not carry this draft (${nativeExpanded.reason}), so nothing was generated.` } : NO_TOKENS('content section');
    }
    const newHtml = group || (nativeExpanded?.ok ? nativeExpanded.html : renderExpandedHtml(
      content.sections,
      template,
      { ...tableStyleFor(componentTemplates, designProfile), ...proseStyleFor(designProfile) },
    ));
    // A different FOCUS (comparison-content, author-byline, freshness-date,
    // external-citations, ...) is each its own recommendation/draft, but
    // they all share this one marker. Blindly overwriting it with only this
    // draft's own section(s) silently deleted whatever an earlier,
    // different-focus draft had already shipped there — confirmed live on
    // site 1 (2026-09-18): an author-byline/freshness-date draft for
    // src/pages/services/saas-development.njk would have deleted an already
    // -shipped comparison-content section's <table>, correctly caught by
    // section-preservation-gate.js. Preserving the marker's current content
    // ahead of the new render means the gate sees an ADD, not a swap.
    // The marker's real on-file name is 'EXPANDEDCONTENT' (url-file-map.js's
    // MARKER_NAME_BY_ACTION_TYPE), not the 'expandedContent' field name used
    // everywhere else in this function.
    //
    // Every block is tagged with an invisible `<!-- SEOAI:FOCUS:x --> `
    // comment naming which focus produced it — the ONLY reliable way to
    // recognise "this focus already has a section here" on a retry. The old
    // dedup signal was matching the NEW draft's heading TEXT against the
    // existing HTML, which only works when a retry reproduces the exact same
    // wording. comparison-content's heading is LLM-written and varies draft
    // to draft ("Comparison of Moving Services" one day, "Comparison of Home
    // Moving Services" the next) — confirmed live on site 8864
    // (chayceproperties.com, 2026-09-20): two separate comparison-content
    // drafts for /our-services/, three days apart, both had genuinely
    // different heading text, so the text check never recognised the second
    // as a repeat and appended it alongside the first instead of replacing
    // it. The focus marker sidesteps wording entirely.
    const existing = fileContent ? getMarkerContent(fileContent, 'EXPANDEDCONTENT') : null;
    const focusMarker = content.focus ? `<!-- SEOAI:FOCUS:${content.focus} -->` : null;
    const taggedHtml = focusMarker ? `${focusMarker}${newHtml}` : newHtml;

    let html;
    if (!existing || !existing.trim()) {
      html = taggedHtml;
    } else if (focusMarker && existing.includes(focusMarker)) {
      // A genuine retry of the SAME focus — replace only ITS OWN previously
      // tagged block (up to the next focus marker, or the end of the
      // region), leaving every OTHER focus's already-shipped content
      // untouched. Unlike the old text-based check, this never wipes a
      // sibling focus's section just because this retry's own heading text
      // happens to also appear somewhere in the marker.
      const startIdx = existing.indexOf(focusMarker);
      const nextIdx = existing.indexOf('<!-- SEOAI:FOCUS:', startIdx + focusMarker.length);
      const before = existing.slice(0, startIdx);
      const after = nextIdx === -1 ? '' : existing.slice(nextIdx);
      html = `${before}${taggedHtml}${after}`.trim();
    } else if (content.sections.some((s) => existing.includes(escapeHtml(s.heading)))) {
      // Fallback for content that shipped before focus markers existed (no
      // tag to match against yet) — the old exact-heading-text signal still
      // catches an identical-wording retry and replaces the whole marker,
      // same as before this fix.
      html = taggedHtml;
    } else {
      // A genuinely new, not-yet-seen focus (or an unmarked legacy focus
      // whose wording changed) — add alongside what's already there.
      html = `${existing.trim()}\n${taggedHtml}`;
    }
    return { ok: true, ...(group ? { componentOrigin: 'standard' } : nativeExpanded?.ok ? { nativeKind: 'content-section', componentOrigin: storedComponents?.['content-section']?.wrapper ? 'native' : 'standard' } : {}), values: { expandedContent: html }, fresh: { expandedContent: newHtml } };
  }

  if (actionType === 'qa-content') {
    if (!content.items?.length) return { ok: false, error: 'This Q&A draft has no items.' };
    const visible = renderQaHtml(content.items, templateFor(
      'qa-content',
      // The site's own captured FAQ accordion stands in when it has no
      // distinct qaContent template — see faqTemplateUsableForQa. Ordered
      // ahead of the design-profile projection inside templateFor because a
      // real captured component is closer to the site than a projection of
      // it, and far closer than DEFAULT_QA_TEMPLATE.
      componentTemplates.qaContent || faqTemplateUsableForQa(componentTemplates.faq),
      DEFAULT_QA_TEMPLATE,
    ));
    // suppressSchema: mirror of 'faq' above — avoids a second FAQPage schema
    // when the 'faq' slot already published one for this same page.
    const schema = (!suppressSchema && content.schemaJsonLd) ? jsonLdScript(content.schemaJsonLd) : null;
    if (mode === 'schema-only') {
      if (!schema) {
        return { ok: false, error: suppressSchema
          ? 'This page already has an FAQPage schema from another FAQ/Q&A draft — nothing left to publish in schema-only mode.'
          : 'This Q&A draft has no schema/JSON-LD data to publish in schema-only mode.' };
      }
      return { ok: true, values: { qaContent: schema } };
    }
    return { ok: true, values: { qaContent: schema ? `${visible}\n${schema}` : visible } };
  }

  if (actionType === 'analytics-install') {
    if (mode === 'schema-only') return { ok: false, error: '"analytics-install" has no schema-only representation.' };
    if (!content.script) return { ok: false, error: 'This analytics-install draft has no script.' };
    if (content.placeholderFields?.length) {
      return { ok: false, error: `This analytics-install draft has ${content.placeholderFields.length} unverified placeholder field(s) (${content.placeholderFields.join(', ')}) — the site's real tracking ID wasn't given. Fill it in manually (edit the draft) before this can be applied.` };
    }
    const field = ANALYTICS_PROVIDER_FIELDS[content.provider];
    if (!field) return { ok: false, error: `Unknown analytics-install provider "${content.provider}" — no marker field mapped for it.` };
    return { ok: true, values: { [field]: content.script } };
  }

  return { ok: false, error: `No merge strategy for action type "${actionType}".` };
}

// Minimal, non-real content sufficient to reach each actionType's OWN
// values-object construction inside buildMergeValues above — never written
// anywhere, never treated as real content, exists only so
// deriveMergeValueKey (below) can ask the real merge-strategy switch what
// field name it uses for a generatorId, instead of maintaining a second,
// hand-copied list that inevitably drifts out of sync with this one (the
// real incident: 25 of 28 registered generatorIds — including "schema" on
// /compare/* routes — were simply missing from that list, so template
// capability repair refused to derive an otherwise-derivable adapter field
// purely because nobody had remembered to add an entry for them).
// actionTypes absent from this table (meta-title, analytics-install, and
// every non-marker-merge generator) are deliberately not probed: they either
// return more than one field (meta-title) or a provider-dependent field
// (analytics-install), so there is no single value key to derive — callers
// must treat that as "cannot safely derive," never guess one.
const PROBE_CONTENT_BY_ACTION_TYPE = {
  faq: { items: [{ question: 'q', answer: 'a' }] },
  schema: { jsonLd: { '@type': 'Thing' } },
  breadcrumbs: { jsonLd: { '@type': 'BreadcrumbList' } },
  'internal-links': { suggestions: [{ url: '/x', targetUrl: '/x', anchorText: 'x' }] },
  canonical: { canonicalUrl: 'https://example.invalid/x' },
  'open-graph': { ogTitle: 'x' },
  'expand-content': { sections: [{ heading: 'h', body: 'b' }] },
  'refresh-content': { sections: [{ heading: 'h', body: 'b' }] },
  'qa-content': { items: [{ question: 'q', answer: 'a' }] },
  table: { headers: ['a', 'b'], rows: [['1', '2']] },
  cta: { heading: 'h', text: 't', linkText: 'l', linkUrl: '/x' },
};

// The single field name buildMergeValues uses for `actionType`'s rendered
// value — derived by actually running the real merge switch above against
// minimal probe content, not a second, independently-maintained mapping.
// Returns null when `actionType` has no single-field shape to derive from
// (multi-field, provider-dependent, or not a marker-merge action type at
// all) — callers must treat null as "cannot safely derive," never fall back
// to a guess.
// only so the probe of a standalone component (table, cta) can render at all; the key it derives does not depend on the look
const PROBE_TOKENS = { desktop: { p: { fontSize: 16 }, h2: { fontSize: 24 } }, mobile: null };
const mergeValueKeyCache = new Map();
export function deriveMergeValueKey(actionType) {
  if (mergeValueKeyCache.has(actionType)) return mergeValueKeyCache.get(actionType);
  const probe = PROBE_CONTENT_BY_ACTION_TYPE[actionType];
  let key = null;
  if (probe) {
    const result = buildMergeValuesUnchecked(actionType, probe, 'visible', {}, null, { designTokens: PROBE_TOKENS });
    const keys = result.ok ? Object.keys(result.values) : [];
    if (keys.length === 1) key = keys[0];
  }
  mergeValueKeyCache.set(actionType, key);
  return key;
}

/**
 * Pure. Was this stored links template captured from the site's CHROME (header, footer, menu) or its page shell rather than a content block? Production, 2026-12-10:
 * MOBILISE's came from the footer (footer-link-list), Admizz's from the full-page wrapper (min-h-[80vh]); links built from them look like the footer or the page frame.
 */
export function isNavigationTemplate(template) {
  const t = typeof template === 'string' ? template : JSON.stringify(template || '');
  // a bare <nav> can be a legitimate related-links block; the site header and footer elements are not
  if (/<\\?(?:header|footer)\b/i.test(t)) return true;
  // whole class names only ("card-header" is a content card): chrome families and the page shell
  return /class(?:Name)?=\\?["'](?:[^"'\\]*\s)?(?:(?:nav|navbar|menu|header|footer|dropdown|site-header|site-footer|main-menu)(?:-[\w-]+)?|min-h-screen|min-h-\[\d+(?:\.\d+)?d?vh\])(?=[\s"'\\])/i.test(t);
}
