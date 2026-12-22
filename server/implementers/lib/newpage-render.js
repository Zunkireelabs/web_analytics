import { projectPageWrapper, projectCta, projectCard } from '../../design-agent/lib/design-profile.js';
import { projectMarkdownTablesInBody } from '../../generators/lib/markdown-table-render.js';
import { projectMarkdownProseInBody } from '../../generators/lib/markdown-prose-render.js';
import { stripFixedHeightClass, isInlineContentPage } from './marker-merge.js';
import { resolvePageRole, isInlineRole } from './page-role.js';
import { classifyPageType } from '../../design-agent/live-analysis/schema.js';
import { slugifyTitle } from './url-file-map.js';
// Real body-generation for the three net-new-content types (landing-page,
// blog-outline, translation). Unlike marker-merge.js's splice (which never
// needs to understand a template's syntax because it only replaces text
// between human-placed markers), these produce a brand-new file from
// scratch — there's no existing structure to splice into. Output is a
// minimal, generic Markdown-with-YAML-front-matter file (the same
// title/description front-matter shape confirmed against this platform's
// own real production templates, see marker-merge.js's header comment) —
// not a byte-perfect clone of any specific site's full page template
// (layout wrappers, includes, nav, etc.), since draft.content never
// contains that structure to begin with. A human reviews the real PR before
// merging — this is a deliberately conservative, always-buildable default,
// not a guess at unknown framework/component syntax.

function escapeYaml(s) {
  return String(s ?? '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// Every renderXBody() below always writes a real Markdown-syntax body
// (#, ##, > blockquote — see module comment). Eleventy only runs its
// Markdown pass on the `.md` template format by default; a `.njk`/`.html`
// target gets none, so that raw syntax would ship unrendered to visitors
// (confirmed live on zunkireelabs-web's /terms/, /privacy/, /cookies/ before
// this was added — see fix/legal-page-unrendered-markdown). Eleventy's own
// `templateEngineOverride` front-matter field runs a file through Nunjucks
// then Markdown regardless of its extension, with zero build-config change,
// so this is added unconditionally for any Eleventy site — harmless on
// `.md` targets that already get a native Markdown pass. `site` is optional
// (some callers, e.g. tests, don't have one) — no site/no generator match
// means no override, same as today's behavior for non-Eleventy stacks,
// which this function has no evidence about and must not guess for.
function templateEngineOverrideField(site) {
  return site?.url_file_map?.renderCapabilities?.generator === 'eleventy'
    ? ['templateEngineOverride', 'njk, md']
    : null;
}

// A value from site config, as YAML: a scalar, an array of scalars (inline), or one level of nested keys (an Astro `cover: { kind: agent }`). Anything
// deeper is refused by being skipped: a platform that guesses at YAML nesting writes files the build rejects.
function yamlScalar(v) { return typeof v === 'string' ? JSON.stringify(v) : String(v); }
const isScalar = (v) => ['string', 'number', 'boolean'].includes(typeof v);
function defaultsYaml(defaults, taken) {
  const out = [];
  for (const [key, value] of Object.entries(defaults || {})) {
    if (taken.has(key) || !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) continue;
    if (isScalar(value)) out.push(`${key}: ${yamlScalar(value)}`);
    else if (Array.isArray(value) && value.every(isScalar)) out.push(`${key}: [${value.map(yamlScalar).join(', ')}]`);
    else if (value && typeof value === 'object' && !Array.isArray(value)) {
      const inner = Object.entries(value).filter(([k, v]) => /^[A-Za-z_][A-Za-z0-9_-]*$/.test(k) && (isScalar(v) || (Array.isArray(v) && v.every(isScalar))))
        .map(([k, v]) => `  ${k}: ${Array.isArray(v) ? `[${v.map(yamlScalar).join(', ')}]` : yamlScalar(v)}`);
      if (inner.length) out.push(`${key}:`, ...inner);
    }
  }
  return out;
}

function frontMatter(fields, site, defaults = null) {
  const lines = ['---'];
  const override = templateEngineOverrideField(site);
  if (override) fields = [override, ...fields];
  const taken = new Set();
  for (const [key, value] of fields) {
    if (value == null || value === '') continue;
    lines.push(`${key}: "${escapeYaml(value)}"`);
    taken.add(key);
  }
  lines.push(...defaultsYaml(defaults, taken));
  lines.push('---', '');
  return lines.join('\n');
}

// `permalink` (every renderer below) is the page's real public URL path,
// resolved by frontend.js from the site's own newContentTargets.urlPattern
// config — null whenever that config is absent or unusable, in which case it
// is simply omitted and the build decides the URL exactly as it does today.
// It is what puts a new page into a build-time-generated sitemap at the right
// URL (see url-file-map.js's resolveNewContentUrl) with no second draft, no
// second PR, and no edit to a sitemap file that in the Eleventy case doesn't
// exist in the repo at all.
// featuredImage front matter is deliberately opt-IN here, unlike
// renderBlogOutlineBody's guessed default (imageKey/altKey/creditKey above) —
// a blog post having a hero image is an established convention this
// platform can safely assume; a landing page or direct-answer page having
// one is not (this renderer emitted nothing image-related at all until
// site-wide Pexels sourcing was requested). So the field is only written
// when `fieldNames.featuredImage` came from REAL sibling evidence
// (newcontent-contract.js sampled an existing page in this same directory
// that already has one) — never a guessed key for a page type with no
// established image convention on this site.
function featuredImageFields(content, fieldNames) {
  if (!fieldNames?.featuredImage || !content.featuredImage?.url) return [];
  return [
    [fieldNames.featuredImage, content.featuredImage.url],
    [fieldNames.featuredImageAlt || 'featuredImageAlt', content.featuredImage.alt],
    [fieldNames.featuredImageCredit || 'featuredImageCredit', content.featuredImage.photographer
      ? `Photo by ${content.featuredImage.photographer} on Pexels`
      : null],
  ];
}

export function renderLandingPageBody(content, site, { permalink = null, layout = null, fieldNames = {}, frontMatterDefaults = null } = {}) {
  const front = frontMatter([
    ['layout', layout],
    ['permalink', permalink],
    ['title', content.metaTitle || content.headline],
    [fieldNames.description || 'description', content.metaDescription || content.subheadline],
    ...featuredImageFields(content, fieldNames),
  ], site, frontMatterDefaults);
  const parts = [`# ${content.headline || content.target}`];
  if (content.subheadline) parts.push(content.subheadline);
  for (const s of content.sections || []) {
    const rendered = renderSection(s, site);
    if (rendered) parts.push(rendered);
  }
  const cta = renderCta(content.cta, site);
  if (cta) parts.push(cta);
  return `${front}\n${wrapInSiteProse(parts.join('\n\n'), site, permalink, { actionType: 'landing-page' })}\n`;
}

const escFaq = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** One FAQ block for a markdown post: the site's learned design (`{wrapper, row}`, see html-faq-learn.js) or a plain section. */
export function renderFaqBlock(items, template = null) {
  if (template?.wrapper && template?.row) {
    // Function replacers: a question or answer holding `$&`, `$'` or `$$` (a price, a currency) must be inserted as it is, never read as a replacement pattern.
    // The answer is filled first so a question that happens to contain the text {{ANSWER}} cannot be filled in by mistake.
    const rows = items.map((i) => template.row.replace('{{ANSWER}}', () => escFaq(i.answer)).replace('{{QUESTION}}', () => escFaq(i.question))).join('');
    return `<!-- SEOAI:FAQ:START -->${template.wrapper.replace('{{ROWS}}', () => rows)}<!-- SEOAI:FAQ:END -->`;
  }
  return `<!-- SEOAI:FAQ:START -->\n\n## Frequently asked questions\n\n${items.map((i) => `### ${String(i.question).replace(/\s+/g, ' ').trim()}\n\n${String(i.answer).trim()}`).join('\n\n')}\n\n<!-- SEOAI:FAQ:END -->`;
}

export function renderBlogOutlineBody(content, site, { permalink = null, layout = null, fieldNames = {}, frontMatterDefaults = null, sourcesInFrontMatter = false, bodyStyle = null, faqTemplate = null, allowedCategories = null } = {}) {
  // A draft's category counts only when it is one the site's own posts use; otherwise it is left out and the site's own default (frontMatterDefaults) applies.
  const category = Array.isArray(allowedCategories) && allowedCategories.length
    ? (allowedCategories.find((c) => String(c).toLowerCase() === String(content.category || '').toLowerCase()) || null)
    : content.category;
  // `fieldNames` maps a canonical field onto whatever THIS directory's
  // existing posts call it (newcontent-contract.js). The defaults below are
  // only what gets used when no sibling could be read — they are not a
  // contract any particular site honours. This mattered: a hardcoded `image`
  // key meant zunkireelabs.com's blog template, which reads `featuredImage`,
  // rendered no image on any generated post even though the Pexels URL was
  // sitting right there in the front matter. Fixed by defaulting to the exact
  // same canonical names FIELD_ALIASES itself lists first/most-likely for
  // each field (newcontent-contract.js) — the no-siblings case should guess
  // the platform's own best-known name, not an arbitrary lower-priority
  // alias from that same list.
  const imageKey = fieldNames.featuredImage || 'featuredImage';
  const altKey = fieldNames.featuredImageAlt || 'featuredImageAlt';
  const creditKey = fieldNames.featuredImageCredit || 'featuredImageCredit';
  let front = frontMatter([
    ['layout', layout],
    ['permalink', permalink],
    ['title', content.title || content.topic],
    [fieldNames.description || 'description', content.metaDescription],
    ['date', new Date().toISOString().slice(0, 10)],
    // Optional single-label category (e.g. 'Insights' for trend posts) —
    // only when the draft carries one, via blog-outline.js's params.category.
    // The Eleventy blog already reads front-matter `category` for the card
    // label and the /blog/insights/ filter.
    ['category', category],
    // Optional — only present when blog-outline.js's Pexels search
    // (generators/lib/pexels-client.js) found a match; omitted otherwise via
    // frontMatter()'s existing null/empty skip, same as every other field
    // here. A remote URL in front matter, not a binary committed to the
    // repo — the client's blog template is responsible for rendering it.
    [imageKey, content.featuredImage?.url],
    [altKey, content.featuredImage?.alt],
    [creditKey, content.featuredImage?.photographer
      ? `Photo by ${content.featuredImage.photographer} on Pexels`
      : null],
  ], site, frontMatterDefaults);
  const parts = [];
  for (const s of content.sections || []) {
    if (!s?.heading) continue;
    parts.push(`## ${s.heading}\n\n${s.body || ''}`);
  }
  // The post's FAQ, in the site's own FAQ design when its other posts have one (generators/lib/html-faq-learn.js), else as a plain "Frequently asked questions" section.
  // Between the same SEOAI:FAQ markers the FAQ step uses, so that step sees this FAQ is there and never adds a second one. Before this a post's FAQ answers were
  // written on the draft and never published by a markdown site.
  const faqItems = (content.faqItems || []).filter((x) => x?.question && x?.answer);
  if (faqItems.length) parts.push(renderFaqBlock(faqItems, faqTemplate));
  // Verified sources only (generators/lib/verified-sources.js). A site whose existing posts declare a `sources:` front-matter list gets one in the same
  // `- name / url` shape; every other site gets a visible "Sources" section at the end. Never both, never from anything the model merely said.
  const sources = (content.sources || []).filter((x) => x?.label && /^https:\/\//.test(x.url || ''));
  if (sources.length && sourcesInFrontMatter) {
    front = front.replace(/---\n$/, `sources:\n${sources.map((x) => `  - name: ${JSON.stringify(x.label)}\n    url: ${JSON.stringify(x.url)}`).join('\n')}\n---\n`);
  } else if (sources.length) {
    parts.push(`## Sources\n\n${sources.map((x) => `- [${x.label.replace(/[\[\]]/g, '')}](${x.url})`).join('\n')}`);
  }
  // content.suggestedFaqTopics and content.suggestedInternalLinks are
  // deliberately NOT rendered. They are instructions ABOUT the article, aimed at
  // whoever (or whatever) works on it next — "FAQ topics to cover", "Suggested
  // internal links" — and they used to be appended as real ## sections, so a
  // published post ended with a visible editorial checklist. Harmless while a
  // human reviewed every blog draft by hand; the moment blog-outline can open a
  // PR unattended it becomes the first thing a reader sees at the bottom of the
  // page.
  //
  // Nothing is lost by dropping them here: both fields stay on the draft, so the
  // Action Center still shows them, the faq generator can still act on the
  // topics, and internal-links can still place the links — in context, where an
  // internal link is actually worth something, rather than as a bare list under
  // a heading that announces it was machine-generated.
  //
  // Worth knowing for any future net-new content type: the Quality Gate
  // (generators/lib/quality-gate.js, including content-scaffolding-guard's
  // explicit checks for exactly this kind of text) inspects the generator's
  // `content` object, but the artifact that actually gets committed is the
  // markdown rendered HERE, at apply time. Scaffolding introduced during
  // rendering is invisible to every guard by construction — so it has to not be
  // introduced.
  return `${front}\n${wrapInSiteProse(parts.join('\n\n'), site, permalink, { actionType: 'blog-outline', bodyStyle })}\n`;
}

// Next.js App Router variant of renderBlogOutlineBody, for a
// newContentTargets["blog-outline"] configured with `filename` (a
// directory-per-post framework — see url-file-map.js's resolveNewContentTarget).
// Deliberately does NOT hand-write JSX around the generated title/body text:
// a title or paragraph containing a brace, angle bracket, quote or backtick
// would either break the surrounding TSX as source code or (worse) be
// silently parsed as a JSX expression instead of literal text. Content is
// instead serialized with JSON.stringify — a plain, always-valid JS object
// literal — and handed as props to GeneratedBlogPost, a small shared
// component this page imports and that owns 100% of the actual markup. The
// component is written once per site (a real, human-reviewed file in the
// client's own repo, not generated per post) and can be restyled without
// regenerating any existing post.
//
// `post` is exported (not a private `const`) so a listing page can import
// title/featuredImage/publishedAt straight out of each generated post's own
// file at build time — the single source of truth this file already writes,
// rather than a second sidecar/metadata file that could drift from it. See
// e.g. Admizz's src/app/blogs/page.tsx, which merges these with its Sanity
// posts.
// A canonical must be an absolute address. resolveNewContentUrl returns a site path ("/slug") when the target's urlPattern is a path, so a relative
// value is completed from the site's own domain. Already-absolute values are returned unchanged; with no usable domain the value is left as given.
export function absoluteCanonical(url, site) {
  if (!url) return null;
  if (/^https?:\/\//i.test(url)) return url;
  if (!url.startsWith('/')) return url;
  const raw = String(site?.website_domain || '').trim();
  if (!raw) return url;
  try { return new URL(url, /^https?:\/\//i.test(raw) ? raw : `https://${raw}`).href; } catch { return url; }
}

export function renderBlogOutlineBodyTsx(content, site, { canonicalUrl: canonicalIn = null } = {}) {
  const canonicalUrl = absoluteCanonical(canonicalIn, site);
  // A Next.js page file may only export the names Next knows (default, metadata, generateStaticParams, ...). Exporting `post` as well makes
  // `next build` fail its type check on Next 15/16 — found by running Admizz's real build on a generated post. So it is a plain const unless
  // the site's own listing really imports it (newContentTargets['blog-outline'].exportPost === true).
  const exportPost = site?.url_file_map?.newContentTargets?.['blog-outline']?.exportPost === true;
  const title = content.title || content.topic || 'Untitled';
  const props = {
    title,
    // The post's own identity — same slugifyTitle call resolveNewContentTarget
    // used to decide this file's own directory name, so GeneratedBlogPost's
    // "exclude myself from related posts" check can never disagree with the
    // real URL. featuredImage/categories are optional real facts, never
    // invented if absent (see blog-outline.js's own fetchRealCategories).
    slug: slugifyTitle(title),
    sections: (content.sections || [])
      .filter((s) => s?.heading)
      .map((s) => ({ heading: s.heading, body: s.body || '' })),
    featuredImage: content.featuredImage?.url
      ? { url: content.featuredImage.url, alt: content.featuredImage.alt || null }
      : null,
    categories: Array.isArray(content.categories) ? content.categories : [],
    publishedAt: content.publishedAt || new Date().toISOString(),
  };
  // The post's real public path, taken from its own canonical URL. Without it a component that defaults to "/blogs/<slug>" (Admizz's
  // GeneratedBlogPost does) builds a canonical and related-post links for a URL that redirects, on a site whose posts live at "/<slug>".
  if (canonicalUrl) { try { const p = new URL(canonicalUrl, 'https://placeholder.invalid').pathname; if (p && p !== '/') props.path = p.replace(/\/+$/, '') || p; } catch { /* a relative canonical has no origin; leave it */ } }
  // Optional, real fields only — never invented. A client whose build requires them (see frontend.js's postContract check) refuses a
  // draft that lacks them instead of shipping a post its own build rejects.
  if (typeof content.quickAnswer === 'string' && content.quickAnswer.trim()) props.quickAnswer = content.quickAnswer.trim();
  if (Array.isArray(content.faqItems) && content.faqItems.length) {
    props.faqItems = content.faqItems.filter((x) => x?.question && x?.answer).map((x) => ({ question: x.question, answer: x.answer }));
  }
  if (Array.isArray(content.sources) && content.sources.length) {
    props.sections = [...props.sections, { heading: 'Sources', body: content.sources.filter((x) => x?.label && /^https:\/\//.test(x.url || '')).map((x) => `- [${x.label}](${x.url})`).join('\n') }];
  }
  const metaTitle = content.title || content.topic || 'Untitled';
  const metaDescription = content.metaDescription || '';
  const lines = [
    'import type { Metadata } from "next";',
    'import GeneratedBlogPost from "@/components/GeneratedBlogPost";',
    '',
    `${exportPost ? 'export ' : ''}const post = ${JSON.stringify(props, null, 2)};`,
    '',
    'export const metadata: Metadata = {',
    `  title: ${JSON.stringify(metaTitle)},`,
    `  description: ${JSON.stringify(metaDescription)},`,
    ...(canonicalUrl ? [`  alternates: { canonical: ${JSON.stringify(canonicalUrl)} },`] : []),
    '};',
    '',
    'export default function Page() {',
    '  return <GeneratedBlogPost {...post} />;',
    '}',
    '',
  ];
  return lines.join('\n');
}

// The direct-answer paragraph goes immediately after the heading — no
// filler sections before it — since the whole point of this content type is
// the AI-citation "answer-first" pattern: a real assistant (or a human
// skimming) gets the complete answer without scrolling past preamble.
export function renderDirectAnswerBody(content, site, { permalink = null, layout = null, fieldNames = {}, frontMatterDefaults = null } = {}) {
  const front = frontMatter([
    ['layout', layout],
    ['permalink', permalink],
    ['title', content.title || content.heading || content.query],
    [fieldNames.description || 'description', content.directAnswer?.slice(0, 155)],
    ['date', new Date().toISOString().slice(0, 10)],
    ...featuredImageFields(content, fieldNames),
  ], site, frontMatterDefaults);
  // In the blog's own folder the post layout already prints the title as the page's <h1>, as for blog-outline: a second one in the body is a duplicate heading (2026-12-20).
  const targets = site?.url_file_map?.newContentTargets || {};
  const inBlog = Boolean(targets['direct-answer']?.dir) && targets['direct-answer'].dir === targets['blog-outline']?.dir;
  const parts = [...(inBlog ? [] : [`# ${content.heading || content.query}`]), content.directAnswer || ''];
  for (const s of content.supportingSections || []) {
    if (s?.heading) parts.push(`## ${s.heading}\n\n${s.body || ''}`);
  }
  // Same editorial-scaffolding removal as renderBlogOutlineBody above, for the
  // same reason — see the long comment there. Both fields remain on the draft;
  // they just never reach a reader.
  return `${front}\n${wrapInSiteProse(parts.join('\n\n'), site, permalink, { actionType: 'direct-answer' })}\n`;
}

// Next.js App Router variant of renderDirectAnswerBody, for a
// newContentTargets["direct-answer"] configured with `filename` — same
// directory-per-page framework and same reason as renderBlogOutlineBodyTsx
// above: this repo's page.tsx files are TypeScript source, not Markdown, so
// generated text is handed to a shared, human-authored component as a
// JSON.stringify'd prop object rather than interpolated into JSX (a heading
// or answer containing a brace/quote/backtick would otherwise break the
// file or be silently misparsed as a JSX expression). The component name
// (`GeneratedDirectAnswer`) mirrors GeneratedBlogPost's: written once per
// site, in the client's own repo, and can be restyled without regenerating
// any existing answer page.
export function renderDirectAnswerBodyTsx(content, site, { canonicalUrl: canonicalIn = null } = {}) {
  const canonicalUrl = absoluteCanonical(canonicalIn, site);
  const heading = content.title || content.heading || content.query || 'Untitled';
  const props = {
    heading,
    directAnswer: content.directAnswer || '',
    supportingSections: (content.supportingSections || [])
      .filter((s) => s?.heading)
      .map((s) => ({ heading: s.heading, body: s.body || '' })),
    featuredImage: content.featuredImage?.url
      ? { url: content.featuredImage.url, alt: content.featuredImage.alt || null }
      : null,
  };
  const metaTitle = content.title || content.heading || content.query || 'Untitled';
  const metaDescription = content.directAnswer?.slice(0, 155) || '';
  // A Next.js page file may only export the names Next knows (default, metadata, generateStaticParams, ...); an extra `export const answer`
  // fails `next build`'s type check. A plain const, unless the site's own code really imports it (newContentTargets['direct-answer'].exportAnswer).
  const exportAnswer = site?.url_file_map?.newContentTargets?.['direct-answer']?.exportAnswer === true;
  const lines = [
    'import type { Metadata } from "next";',
    'import GeneratedDirectAnswer from "@/components/GeneratedDirectAnswer";',
    '',
    `${exportAnswer ? 'export ' : ''}const answer = ${JSON.stringify(props, null, 2)};`,
    '',
    'export const metadata: Metadata = {',
    `  title: ${JSON.stringify(metaTitle)},`,
    `  description: ${JSON.stringify(metaDescription)},`,
    ...(canonicalUrl ? [`  alternates: { canonical: ${JSON.stringify(canonicalUrl)} },`] : []),
    '};',
    '',
    'export default function Page() {',
    '  return <GeneratedDirectAnswer {...answer} />;',
    '}',
    '',
  ];
  return lines.join('\n');
}

// The page a dead internal link already pointed at (generators/
// missing-page-create.js). The permalink is the dead URL's own path rather
// than a urlPattern-derived one — every other net-new renderer here is
// creating a page at a URL of its own choosing, whereas this one exists to
// make one specific already-published URL resolve, and a page that builds to
// any other path leaves that link broken.
export function renderMissingPageBody(content, site, { permalink = null, layout = null } = {}) {
  const front = frontMatter([
    ['layout', layout],
    ['permalink', permalink],
    ['title', content.title],
    ['description', content.metaDescription],
    ['date', new Date().toISOString().slice(0, 10)],
  ], site);
  const parts = [];
  for (const s of content.sections || []) {
    if (!s?.heading) continue;
    parts.push(`## ${s.heading}\n\n${s.body || ''}`);
  }
  // content.siblings/modelPage/sourcePages are review metadata (which pages
  // justified creating this and which one it was modelled on) — same reason
  // renderBlogOutlineBody withholds its editorial fields, they must never
  // reach a reader.
  return `${front}\n${wrapInSiteProse(parts.join('\n\n'), site, permalink, { actionType: 'missing-page' })}\n`;
}

// Deliberately NOT a structural clone of the source page (draft.content only
// has the source's extracted plain text, not its raw template source — see
// generators/translation.js) — a minimal new page with the real translated
// title/description/content. A reviewer adapts layout/includes on the real
// PR as needed, same as landing-page/blog-outline.
export function renderTranslationBody(content, site, { permalink = null, layout = null } = {}) {
  const front = frontMatter([
    ['layout', layout],
    ['permalink', permalink],
    ['title', content.translatedTitle || content.sourceTitle],
    ['description', content.translatedMetaDescription || content.sourceMetaDescription],
  ], site);
  return `${front}\n${wrapInSiteProse(content.translatedContent || '', site, permalink, { actionType: 'translation' })}\n`;
}

// Next.js App Router variant of renderTranslationBody, for a
// newContentTargets["translation"] configured with `filename`. Same
// JSON.stringify-as-props approach as the other TSX renderers above, and
// same reason. No `alternates.canonical` is emitted — deliberately, matching
// renderTranslationBody's own permalink-less contract (see the long comment
// on the `actionType === 'translation'` branch in frontend.js: a translation
// targets a language-suffixed sibling of the source file, with no
// newContentTargets urlPattern to resolve a canonical URL against, so "the
// build decides" here too). `content.translatedContent` is a single opaque
// string (no section splitting exists for translation today), so it is
// passed through as one `content` field rather than a `sections[]` array.
export function renderTranslationBodyTsx(content, site) {
  const title = content.translatedTitle || content.sourceTitle || 'Untitled';
  const props = {
    title,
    content: content.translatedContent || '',
  };
  const metaTitle = title;
  const metaDescription = content.translatedMetaDescription || content.sourceMetaDescription || '';
  const lines = [
    'import type { Metadata } from "next";',
    'import GeneratedTranslation from "@/components/GeneratedTranslation";',
    '',
    `export const translation = ${JSON.stringify(props, null, 2)};`,
    '',
    'export const metadata: Metadata = {',
    `  title: ${JSON.stringify(metaTitle)},`,
    `  description: ${JSON.stringify(metaDescription)},`,
    '};',
    '',
    'export default function Page() {',
    '  return <GeneratedTranslation {...translation} />;',
    '}',
    '',
  ];
  return lines.join('\n');
}

// Only a tiny, deliberately narrow parse of the two fields this codebase's
// own real compliance-page templates set — not a general YAML parser.
// Overwriting an already-linked page (frontend.js's COMPLIANCE_ACTION_TYPES
// existingFile branch) without preserving these would silently orphan it:
// no `layout` means no site chrome/styling wraps the new content, and no
// `permalink` means Eleventy falls back to a filename-derived URL instead
// of the real one (e.g. zunkireelabs.com's /privacy/ actually lives at
// src/pages/privacy-policy-zunkiree-labs.njk with an explicit
// `permalink: /privacy/` — losing that would move the live page to
// /privacy-policy-zunkiree-labs/ and 404 the real URL).
export function extractPreservedFrontMatter(rawContent) {
  if (!rawContent) return {};
  const match = rawContent.match(/^---\n([\s\S]*?)\n---/);
  if (!match) return {};
  const preserved = {};
  for (const line of match[1].split('\n')) {
    const m = line.match(/^(layout|permalink):\s*"?([^"\n]*)"?\s*$/);
    if (m) preserved[m[1]] = m[2];
  }
  return preserved;
}

// Cookie Policy / Privacy Policy / Terms of Service — same minimal
// front-matter + heading/section shape as renderLandingPageBody, plus the
// generator's disclaimer rendered as a visible callout at the very top of
// the file (not just a `content` field a reviewer could miss), so "this is
// a template, not legal advice, have it reviewed" survives into the real PR
// diff a human reviews before merging. `preserved` (from
// extractPreservedFrontMatter, existing-file overwrites only) is written
// first so a real layout/permalink always wins over nothing.
//
// Body is wrapped in this SITE's own real typography markup — the same
// per-tenant componentTemplates mechanism marker-merge.js already uses for
// faq/expandContent/internalLinks/qaContent (design-drift.js's
// COMPONENT_TEMPLATE_KEY['content-wrapper'] = 'contentWrapper'), derived by
// the Design Agent from the site's own real repo, never a class list
// hardcoded here for one tenant. Without a real base layout applying its
// own typography to `{{ content | safe }}`, an unconfigured site ships bare,
// unstyled `<h1>/<h2>/<p>` (confirmed live on zunkireelabs-web's own
// /terms/, /privacy/, /cookies/ before contentWrapper was captured for it —
// see fix/legal-page-prose-styling) — that plain-markdown output is this
// function's deliberate, safe default for any site with no contentWrapper
// configured yet, same as every other net-new-content renderer above.
function fillContentWrapper(wrapper, body) {
  // Blank line right after the opening tag and right before the closing tag
  // keeps them as their own markdown-it HTML blocks, so everything between
  // is still parsed as normal markdown instead of being swallowed verbatim.
  const [open, close] = wrapper.split('{{BODY}}');
  return `${open.trimEnd()}\n\n${body}\n\n${close.trimStart()}`;
}

// Applies this site's own real prose wrapper to a rendered markdown body, for
// EVERY net-new whole-page type (frontend.js's FRONTEND_ACTION_TYPES), not
// just the compliance trio it was originally written for — landing pages,
// blog posts, direct-answer pages and translations are the same shape and
// were shipping without it, i.e. bare unstyled headings and paragraphs into a
// real PR. Unchanged fallback: a site with no contentWrapper configured gets
// the plain markdown body exactly as before, so nothing regresses for a site
// that hasn't been through the Design Agent yet.
// Whether a net-new body is an ARTICLE (a blog post, a legal page): decided once, here, so the renderer below and the quality gate's bare-markup guard can never
// disagree about what an article's markdown headings mean (an article keeps its "## Subheading": the site's layout or its own markdown pipeline styles it).
export function rendersAsInlineArticle(site, actionType = null, permalink = null) {
  let inline = false;
  // Role is resolved from evidence first (action type, tenant config, the
  // site's own captured pages) and only then from the URL regex, so a post
  // under /recursos/ or /articulos/ — which classifyPageType calls 'other' —
  // still gets article-scale headings. Resolved once here, the single place
  // this path decides, so the splice path and this one cannot disagree.
  let regexInline = false;
  let regexKnown = false;
  if (permalink) {
    try {
      const href = new URL(permalink, 'https://placeholder.invalid').href;
      regexInline = isInlineContentPage(href);
      regexKnown = classifyPageType(href, { propertyType: site?.property_type }) !== 'other';
    } catch { /* both stay false */ }
  }
  // Compatibility floor: with no permalink there is nothing to place, so
  // behaviour is exactly what it was. And where the regex positively
  // recognises the URL as a non-article page type (a service or landing
  // path), the action type does not override it — the fix targets the
  // case the regex is blind to ('other'), not the ones it already knows.
  if (permalink) {
    const role = resolvePageRole(site, { permalink, actionType });
    const actionTypeOverRecognised = role.source === 'action-type' && regexKnown;
    inline = role.role !== 'unknown' && !actionTypeOverRecognised ? isInlineRole(role.role) : regexInline;
  } else if (actionType === 'blog-outline') {
    // A blog post is an article by definition, whether or not this site's config names a URL pattern for it. A site whose blog target has only a
    // `dir` (zunkireelabs.com, chayceproperties.com) renders the post with permalink=null, so `inline` stayed false: the post got the LANDING page's
    // classes (text-[18px] sm:text-[20px], max-w-[560px], text-center, ... / v2-h2, body-copy) and ignored `siteRoot.inlineProse: 'layout'`, so the
    // render gate measured 20px/56 characters against the site's own 18px/82 (2026-11-25, held 3 Zunkiree drafts). The tenant's own pageRole config
    // still wins; only an explicit non-article role turns this off. Other action types keep the permalink-less behaviour above.
    const role = resolvePageRole(site, { actionType });
    inline = isInlineRole(role.role);
  }
  return inline;
}

function wrapInSiteProse(body, site, permalink = null, { actionType = null, bodyStyle = null } = {}) {
  // Any real markdown table in the generated body goes through the same
  // projectTable() call content-integrity-repair.js already uses to rebuild
  // a broken/raw-text table on an EXISTING page — one table pipeline for
  // both repair and net-new generation, not a generic markdown-table render
  // here and a tenant-aware one there. Runs before the prose wrapper below
  // so the projected <table> lands inside it, same as any other block.
  const tableProjected = projectMarkdownTablesInBody(body, site?.url_file_map?.siteRoot?.designProfile);

  // Then the prose itself. The wrapper below positions a body; it does not
  // style the headings and paragraphs inside it, and on a utility-class site
  // nothing else will either — see markdown-prose-render.js for why an
  // unstyled <h2>/<p> inside a correctly-padded container is precisely the
  // "generated pages look flat next to the real ones" symptom. Runs after the
  // table pass so already-projected table markup is left alone.
  //
  // `inline` (same classifier marker-merge.js's splice path already uses):
  // a blog post's or legal page's own "## Subheading" is an in-article
  // subheading, not a real page section — confirmed live (2026-09-24), a
  // generated blog post's own body headings rendered at hero/section scale
  // (text-3xl md:text-4xl lg:text-5xl), visibly larger than the site's own
  // human-written reference post's item-scale (text-2xl) headings for the
  // exact same markdown. Without a real permalink (some callers, e.g. a
  // translation of an unclassifiable page) this is simply false, same as
  // today's behavior.
  // `permalink` here is a bare path ("/blog/some-post/"), not a full URL —
  // classifyPageType (via isInlineContentPage) needs one to parse a
  // pathname from, so a placeholder origin stands in; only the path is ever
  // read. Malformed/absent permalinks fall through to inline=false, same as
  // today's behavior for a caller with no permalink at all.
  const inline = rendersAsInlineArticle(site, actionType, permalink);
  // Per-site opt-out for article pages: `siteRoot.inlineProse: 'layout'` means
  // this site's blog/legal LAYOUT already styles article prose (site 1's
  // blog-post.njk wraps the body in Tailwind Typography's `.prose`, which is
  // why its human-written posts are bare markdown). Projecting the design
  // profile's page-builder classes onto an article's headings and paragraphs
  // then OVERRIDES that layout: confirmed live on site 1 (2026-10-02), generated
  // posts rendered at 30-48px headings and 20px body next to the 28px/18px of
  // every hand-written post, because `typography.body` is the landing-page body
  // class (`text-lg md:text-xl max-w-2xl`) and `heading.item` carries
  // `md:text-3xl`. Opt-in only, so every other tenant's output is unchanged.
  // A BLOG POST FOLLOWS THE SITE'S OWN POSTS. When the posts already in the blog folder could be read (bodyStyle, from generators/lib/body-style.js), their body
  // decides: no classes on the text unless most of them carry classes, and the wrapper they share (or none). The design profile describes the landing pages, so it is
  // used only when nothing was learned from the posts.
  const siblingsDecide = actionType === 'blog-outline' && bodyStyle && bodyStyle.samples >= 3;
  // The site's own explicit setting (inlineProse: 'layout') is kept as the final word: it was set because the layout styles article text.
  const layoutStylesProse = (inline && site?.url_file_map?.siteRoot?.inlineProse === 'layout') || (siblingsDecide && !bodyStyle.classedProse);
  const proseProjected = layoutStylesProse
    ? tableProjected
    : projectMarkdownProseInBody(tableProjected, site?.url_file_map?.siteRoot?.designProfile, { inline });

  // Configured template first, then a projection from the site's design
  // profile, then bare markdown. That middle step is the change: net-new
  // pages were the last renderers still shipping unstyled headings and
  // paragraphs into a real PR whenever a contentWrapper happened not to be
  // configured, even on a site whose design language was already known.
  // DEFAULT behaviour (bare body) now only applies to a site with no design
  // knowledge at all.
  // stripFixedHeightClass: a captured wrapper can carry an incidental fixed
  // height from whatever instance the Design Agent captured it from (see
  // marker-merge.js's sanitizeCapturedTemplate for the 2026-09-09 case this
  // guards against) — catastrophic here specifically, since this wrapper
  // holds an ENTIRE net-new page body, not one section.
  if (siblingsDecide) return bodyStyle.wrapper ? `<div class="${bodyStyle.wrapper}">\n\n${proseProjected}\n\n</div>` : proseProjected;
  const configured = stripFixedHeightClass(site?.url_file_map?.siteRoot?.componentTemplates?.contentWrapper?.wrapper);
  const wrapper = configured?.includes('{{BODY}}')
    ? configured
    : projectPageWrapper(site?.url_file_map?.siteRoot?.designProfile);
  return wrapper?.includes('{{BODY}}') ? fillContentWrapper(wrapper, proseProjected) : proseProjected;
}

function designProfileOf(site) {
  return site?.url_file_map?.siteRoot?.designProfile || null;
}

// A landing page's call to action. Rendered as a real button in the site's
// own styling when it has a button convention; otherwise the plain markdown
// link this always emitted.
function renderCta(cta, site) {
  if (!cta) return null;
  const projected = projectCta(designProfileOf(site), { label: cta });
  return projected ? `\n${projected}\n` : `[${cta}](#)`;
}

// A content section, in the site's card convention when it has one. Falls
// back to the plain "## heading + body" markdown these renderers always
// produced, so a site with no card pattern is byte-for-byte unchanged.
function renderSection(section, site, headingLevel = 2) {
  if (!section?.heading) return null;
  const projected = projectCard(designProfileOf(site), {
    heading: section.heading, body: section.body || '', headingLevel,
  });
  return projected || `${'#'.repeat(headingLevel)} ${section.heading}\n\n${section.body || ''}`;
}

export function renderCompliancePageBody(content, preserved = {}, site, { permalink = null, layout = null } = {}) {
  const front = frontMatter([
    // An existing page's own layout always wins, same reasoning as permalink
    // below — overwriting a real page must not restyle it.
    ['layout', preserved.layout || layout],
    // An existing page's own permalink always wins — overwriting a real,
    // already-linked page must never move its live URL (see
    // extractPreservedFrontMatter below). The resolved one only applies to
    // the genuinely-new-file case, where there is no existing URL to keep.
    ['permalink', preserved.permalink || permalink],
    ['title', content.metaTitle || content.headline],
    ['description', content.metaDescription],
  ], site);
  const parts = [`# ${content.headline}`];
  if (content.disclaimer) parts.push(`> **${content.disclaimer}**`);
  for (const s of content.sections || []) {
    if (s?.heading) parts.push(`## ${s.heading}\n\n${s.body || ''}`);
  }
  return `${front}\n${wrapInSiteProse(parts.join('\n\n'), site, preserved.permalink || permalink)}\n`;
}
