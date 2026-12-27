// Where on an EXISTING page a newly created expand-content marker goes.
//
// The insertion engine puts a body marker at the end of the page's detected
// content container. For a page that closes with an FAQ and a call-to-action,
// that is AFTER them — the expanded content lands below the CTA, which no
// well-structured site does. The structure reference (design-agent/lib/
// expand-structure-spec.js) carries the rule: after the last content section,
// before the FAQ/CTA that follow it. This module applies that rule to a marker
// the engine has already created at the container's end, by moving it up
// above the trailing run of FAQ/CTA sections.
//
// Pure string work, no repo or database. It never invents a position: when it
// cannot positively identify a trailing FAQ/CTA run it leaves the marker
// exactly where the engine put it, and it only ever moves a marker that holds
// nothing yet: published content is never moved.

// Heading/attribute signals per role. Deliberately specific: a false positive
// moves content above something that was not an FAQ or CTA.
const SIGNALS = {
  faq: /\bfaqs?\b|frequently[\s-]*asked|common[\s-]*questions|questions?[\s-]*(and|&)[\s-]*answers?/i,
  cta: /\bcta\b|call[\s-]*to[\s-]*action|get[\s-]*started|get[\s-]*in[\s-]*touch|contact[\s-]*us|book[\s-]*(a|your)\b|request[\s-]*(a|your)\b|ready[\s-]*to\b|free[\s-]*(trial|consultation|quote)/i,
};

// `learned` is the site's own vocabulary ({ faq: RegExp|null, cta: RegExp|null } from section-signals.js): what THIS site calls those sections, used in addition to the generic words.
export function classifyBlock(text, roles, learned = null) {
  for (const role of roles) if (SIGNALS[role]?.test(text) || learned?.[role]?.test(text)) return role;
  return null;
}

const markerPattern = (name) => ({
  jsx: new RegExp(`\\{/\\*\\s*SEOAI:${name}:START\\s*\\*/\\}[\\s\\S]*?\\{/\\*\\s*SEOAI:${name}:END\\s*\\*/\\}`),
  html: new RegExp(`<!--\\s*SEOAI:${name}:START\\s*-->[\\s\\S]*?<!--\\s*SEOAI:${name}:END\\s*-->`),
});

// Where an element opened at `start` closes, or Infinity when it never does
// before the end of the text (it encloses whatever follows). Self-closing tags
// close immediately.
function closeOffset(text, start, tag) {
  const openEnd = text.indexOf('>', start);
  if (openEnd === -1) return Infinity;
  if (text[openEnd - 1] === '/') return openEnd + 1;
  const re = new RegExp(`<(/?)${tag}\\b[^>]*?(/?)>`, 'g');
  re.lastIndex = start;
  let depth = 0; let m;
  while ((m = re.exec(text))) {
    if (m[2] === '/' ) continue; // a nested self-closing tag of the same name
    depth += m[1] ? -1 : 1;
    if (depth === 0) return m.index + m[0].length;
  }
  return Infinity;
}

const headingNear = (text, from) => {
  const m = text.slice(from, from + 700).match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i);
  return m ? m[1].replace(/<[^>]+>/g, ' ') : '';
};

// Section-like blocks in markup (HTML / templates / JSX), each classified by
// its own attributes and first heading. <section> always counts as a block;
// a div/aside/component counts only when it positively matches a role, so
// ordinary wrappers never become fake boundaries.
export function markupBlocks(text, roles, learned = null) {
  const out = [];
  const re = /<(section|aside|div|[A-Z][A-Za-z0-9]*)\b([^>]*)>/g;
  let m;
  while ((m = re.exec(text))) {
    const tag = m[1]; const attrs = m[2] || '';
    const role = classifyBlock(`${tag} ${attrs}`, roles, learned) || (tag === 'section' || /^[A-Z]/.test(tag) ? classifyBlock(headingNear(text, m.index), roles, learned) : null);
    if (tag !== 'section' && !role) continue;
    out.push({ start: m.index, tag, role: role || null, close: closeOffset(text, m.index, tag) });
  }
  return out;
}

// Only blocks not nested inside an earlier one: a FAQ accordion inside the
// content section is part of that section, not a trailing section of its own.
function topLevel(blocks) {
  const kept = []; let until = -1;
  for (const b of blocks) {
    if (b.start < until) continue;
    kept.push(b);
    until = b.close;
  }
  return kept;
}

function markdownBlocks(text, roles, learned = null) {
  const out = [];
  const re = /^#{2,3}[ \t]+(.+)$/gm;
  let m;
  while ((m = re.exec(text))) out.push({ start: m.index, role: classifyBlock(m[1], roles, learned), close: m.index });
  return out;
}

// A closing call to action, recognised by what it IS when no word names it: the LAST section before the marker, short, with a heading and a link or a button ("Your next step",
// a closing banner, a contact strip). Used only when no trailing FAQ/CTA was recognised by name, only for the very last section, and only when it closes (never one that
// encloses the marker), so a long content section or a section with nothing to click is never taken for one.
const CLOSING_CTA_MAX_TEXT = 400;
export function lastSectionIsClosingCta(text, blocks, markerOffset) {
  const last = blocks[blocks.length - 1];
  if (!last || last.tag !== 'section' || !Number.isFinite(last.close) || last.close > markerOffset) return null;
  const inner = text.slice(last.start, last.close);
  const visible = inner.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  if (!visible || visible.length > CLOSING_CTA_MAX_TEXT) return null;
  if (!/<h[1-4]\b/i.test(inner) || !/<(a|button)\b/i.test(inner)) return null;
  return last.start > 0 ? last.start : null;
}

// The start of a section, moved in front of whatever belongs to it: its label comment, the condition that shows it, and our own marker region around it (a block
// written inside another block's region is lost when that one is rewritten). null when it is one branch of an expression, where nothing can be put beside it.
function beforeSection(text, start) {
  let at = start;
  for (;;) {
    const head = text.slice(0, at);
    const region = [...head.matchAll(/(?:<!--|\{\/\*)\s*SEOAI:\w+:(START|END)\s*(?:-->|\*\/\})/g)].pop();
    if (region?.[1] === 'START') { at = region.index; continue; }
    const own = /(?:<!--(?:(?!-->|SEOAI:)[\s\S])*-->|\{#(?:(?!#\})[\s\S])*#\}|\{\/\*(?:(?!\*\/|SEOAI:)[\s\S])*\*\/\}|\{%-?\s*(?:if|for)\b[^%]*%\}|\{[^{}\n]*(?:&&|\?)\s*\(?)\s*$/.exec(head);
    if (!own) return at > 0 && !/(?:\{%-?\s*(?:else|elif|elseif)\b[^%]*%\}|[(:]|=>)\s*$/.test(head) ? at : null;
    at = own.index;
  }
}

/**
 * The offset at which the marker should sit, or null to leave it where it is.
 * `text` is the file WITHOUT the marker; `markerOffset` is where it was.
 * `aboveFaq`: above the page's FAQ even when other sections follow it (testimonials, an unnamed closing banner). Without it only a FAQ that ends the page counts.
 */
export function placementOffset(text, markerOffset, { roles, markdown = false, signals = null, aboveFaq = false }) {
  if (!roles?.length) return null;
  const all = (markdown ? markdownBlocks(text, roles, signals) : topLevel(markupBlocks(text, roles, signals)))
    .filter((b) => b.start < markerOffset);
  // A block still open at the marker's position ENCLOSES it. Placing relative
  // to something we are inside of would be a guess.
  if (all.some((b) => b.close > markerOffset)) {
    if (!markdown) return null;
  }
  if (aboveFaq && !markdown) {
    let i = all.map((b) => b.role).lastIndexOf('faq');
    while (i > 0 && all[i - 1].role === 'faq') i--;
    if (i > 0) return beforeSection(text, all[i].start); // i === 0: the page opens with questions, it IS a FAQ page
  }
  let first = null;
  for (let i = all.length - 1; i >= 0 && all[i].role; i--) first = all[i];
  if (first) return markdown ? first.start || null : beforeSection(text, first.start);
  return markdown ? null : lastSectionIsClosingCta(text, all, markerOffset);
}

/**
 * Move a marker created in THIS call above the trailing FAQ/CTA run.
 * Returns { content, moved, reason }.
 */
export function refineMarkerPlacement(content, filePath, markerName, roles, { markerWasPresent = false, signals = null, aboveFaq = false } = {}) {
  const pats = markerPattern(markerName);
  const found = pats.jsx.exec(content) || pats.html.exec(content);
  if (!found) return { content, moved: false, reason: 'marker-not-found' };

  const block = found[0];
  // Published content stays where it is. An EMPTY slot is only a place set up in advance, often at the very bottom, so new content still goes above the FAQ (superrank.si, 2026-12-27).
  if (markerWasPresent && block.replace(/<!--[\s\S]*?-->|\{\/\*[\s\S]*?\*\/\}/g, '').trim()) return { content, moved: false, reason: 'marker-already-on-page' };
  let cutStart = found.index;
  // Take the newline the engine added in front of it, so removal and
  // reinsertion are symmetric and no blank-line drift accumulates.
  if (content[cutStart - 1] === '\n') cutStart -= 1;
  const without = content.slice(0, cutStart) + content.slice(found.index + block.length).replace(/^\n/, '');

  const markdown = /\.mdx?$/i.test(filePath || '');
  const at = placementOffset(without, cutStart, { roles, markdown, signals, aboveFaq });
  if (at == null) return { content, moved: false, reason: 'no-trailing-faq-or-cta' };

  return { content: `${without.slice(0, at)}\n${block}\n${without.slice(at)}`, moved: true, reason: 'before-trailing-sections', offset: at };
}

/** Pure. A page body kept in its own HTML file, with this marker above its FAQ (or closing call to action). null when the file shows neither, so there is no known place in it. */
export function placeInImportedBody(html, markerName, { signals = null } = {}) {
  if (markerPattern(markerName).html.test(html)) return html;
  const r = refineMarkerPlacement(`${html}\n<!-- SEOAI:${markerName}:START --><!-- SEOAI:${markerName}:END -->\n`, 'body.html', markerName, ['faq', 'cta'], { signals, aboveFaq: true });
  return r.moved ? r.content : null;
}

/** Pure. True when a layout prints the page body below its footer, where added sections would sit under the end of the page. A slot below the FAQ but above the footer is fine: the layout is the client's and stays as it is (owner, 2026-12-27). */
export function layoutPrintsBodyBelowFooter(layoutSource) {
  const src = String(layoutSource || '').replace(/{#[\s\S]*?#}|<!--[\s\S]*?-->/g, '');
  const slot = src.search(/\{\{\{?-?\s*(?:content|layoutContent)\s*(?:\||-?\}\})/);
  return slot > 0 && /<footer\b|\{%-?\s*include\s+["'][^"']*footer[^"']*["']/i.test(src.slice(0, slot));
}

/**
 * Where RELATED GUIDES go: after the FAQ and before the final call to action.
 *  - trailing run has a CTA            -> just before the CTA (so after any FAQ in front of it)
 *  - trailing run is only an FAQ       -> just after that FAQ
 *  - no trailing FAQ or CTA            -> null (leave where the engine put it)
 * `text` is the file WITHOUT the marker; `markerOffset` is where it was. Never invents a position, and gives up when the marker sits inside a block.
 */
export function relatedGuidesOffset(text, markerOffset, { markdown = false, signals = null } = {}) {
  if (markdown) return null; // a markdown page has no sections to order against; leave the marker where it is
  const roles = ['faq', 'cta'];
  const all = topLevel(markupBlocks(text, roles, signals)).filter((b) => b.start < markerOffset);
  if (all.some((b) => b.close > markerOffset)) return null; // inside a block: placing relative to it would be a guess
  const run = [];
  for (let i = all.length - 1; i >= 0 && all[i].role; i--) run.unshift(all[i]);
  if (!run.length) return lastSectionIsClosingCta(text, all, markerOffset);
  const cta = run.find((b) => b.role === 'cta');
  if (cta) return cta.start > 0 ? cta.start : null;
  const faq = run[run.length - 1]; // only FAQ blocks in the run: go after the last one
  return Number.isFinite(faq.close) && faq.close > 0 && faq.close <= markerOffset ? faq.close : null;
}

/** Move a related-guides marker created in THIS call to its place in the standard order. Same safety rules as refineMarkerPlacement. */
export function refineRelatedGuidesPlacement(content, filePath, markerName, { markerWasPresent = false, signals = null } = {}) {
  if (markerWasPresent) return { content, moved: false, reason: 'marker-already-on-page' };
  const pats = markerPattern(markerName);
  const found = pats.jsx.exec(content) || pats.html.exec(content);
  if (!found) return { content, moved: false, reason: 'marker-not-found' };
  const block = found[0];
  let cutStart = found.index;
  if (content[cutStart - 1] === '\n') cutStart -= 1;
  const without = content.slice(0, cutStart) + content.slice(found.index + block.length).replace(/^\n/, '');
  const at = relatedGuidesOffset(without, cutStart, { markdown: /\.mdx?$/i.test(filePath || ''), signals });
  if (at == null) return { content, moved: false, reason: 'no-trailing-faq-or-cta' };
  return { content: `${without.slice(0, at)}\n${block}\n${without.slice(at)}`, moved: true, reason: 'after-faq-before-cta', offset: at };
}

// A plain document page (terms, privacy): ONE article holding the page's h1 and its own unclassed h2 / p sections. Its Q&A is written like any other section of that document.
const PLAIN_H2 = /<h2(?:\s+id="[^"]*")?\s*>/gi;
const PLAIN_P = /<p>/gi;
export const DOCUMENT_QA_TEMPLATE = Object.freeze({ wrapper: '{{ROWS}}', row: '<h2>{{QUESTION}}</h2>\n<p>{{ANSWER}}</p>' });

/**
 * Pure. On a plain document page, the file with this marker inside the article: an EMPTY one below it is moved to the article's end (superrank.si/terms, 2026-12-25: a Q&A outside the
 * article ran edge to edge). null when the page is not such a document, or the marker is missing, holds published content, or sits anywhere else.
 * @returns {{ content:string, moved:boolean } | null}
 */
export function documentQaPlacement(content, markerName) {
  const text = String(content || '');
  const open = [...text.matchAll(/<article\b[^>]*>/gi)]; const close = [...text.matchAll(/<\/article>/gi)];
  if (open.length !== 1 || close.length !== 1 || close[0].index < open[0].index) return null;
  const article = text.slice(open[0].index, close[0].index);
  if (!/<h1\b/i.test(article) || (article.match(PLAIN_H2) || []).length < 3 || (article.match(PLAIN_P) || []).length < 3) return null;
  const pats = markerPattern(markerName);
  const found = pats.jsx.exec(text) || pats.html.exec(text);
  if (!found) return null;
  if (found.index > open[0].index && found.index < close[0].index) return { content: text, moved: false };
  const empty = !found[0].replace(/<!--[\s\S]*?-->|\{\/\*[\s\S]*?\*\/\}/g, '').trim();
  if (!empty || found.index < close[0].index) return null;
  const without = text.slice(0, found.index) + text.slice(found.index + found[0].length).replace(/^\n\n?/, '');
  const lineStart = without.lastIndexOf('\n', close[0].index - 1) + 1;
  const indent = without.slice(lineStart, close[0].index);
  if (indent.trim()) return { content: `${without.slice(0, close[0].index)}${found[0]}${without.slice(close[0].index)}`, moved: true };
  return { content: `${without.slice(0, lineStart)}${indent}  ${found[0]}\n${without.slice(lineStart)}`, moved: true };
}

/** Runs IN THE PAGE: the same move on the live page, so the render checks judge the block where it will land. The live page keeps the old position until the change is merged. */
/* eslint-disable no-undef */
export function moveMarkerIntoArticleInPage(marker) {
  const articles = document.querySelectorAll('article');
  if (articles.length !== 1) return false;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
  let start = null; let end = null;
  for (let n = walker.nextNode(); n && !end; n = walker.nextNode()) {
    const t = n.data.trim();
    if (!start && t === `SEOAI:${marker}:START`) start = n; else if (start && t === `SEOAI:${marker}:END`) end = n;
  }
  if (!start || !end || start.nextSibling !== end || articles[0].contains(start)) return false;
  articles[0].append(start, end);
  return true;
}
/* eslint-enable no-undef */
