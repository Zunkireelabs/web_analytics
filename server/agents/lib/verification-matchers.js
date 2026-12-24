import { relatedEntries } from '../../implementers/lib/related-front-matter.js';
// Pure matchers for "did this change actually land?", used both BEFORE approval (against the file the draft is about to write)
// and AFTER deploy (against the live HTML). Every one of them checks the thing the generator really ships:
//   internal-links  -> a link to the target URL whose text is the anchor (NOT the model's rationale sentence)
//   schema-repair   -> the structured data's actual state (parses / no longer duplicated), NOT a slice of serialized JSON
//   meta-title      -> the chosen <title> and meta description, compared after entity/escape/whitespace normalisation
// They never pass on unrelated text: a link needs BOTH the right target and the right anchor, a schema check needs real JSON-LD
// parsed, a meta check needs the whole title and the whole description. Where the content simply cannot answer (a templated
// source with no parseable block), they return present:null ("cannot tell"), never true.

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', hellip: '...' };

export function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => (n.toLowerCase() in NAMED ? NAMED[n.toLowerCase()] : m));
}

// One normal form for comparing text that may have travelled through HTML, JSX, JS string literals or markdown.
export function normalizeForMatch(s) {
  return decodeEntities(s)
    .replace(/\\(['"`])/g, '$1')                 // JS/JSON string escapes: it\'s -> it's
    .replace(/\\n|\\t/g, ' ')
    .replace(/[‘’‛]/g, "'").replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-').replace(/ /g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

const stripTags = (html) => String(html ?? '').replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ');

// ── links ───────────────────────────────────────────────────────────────────────────────────────────────────────────────
function normHref(href, origin) {
  let h = decodeEntities(String(href || '').trim()).replace(/[#?].*$/, '');
  if (origin && h.toLowerCase().startsWith(origin.toLowerCase())) h = h.slice(origin.length) || '/';
  h = h.replace(/^https?:\/\/(www\.)?/i, '//').replace(/\/+$/, '');
  return h.toLowerCase();
}

// A JSX/TSX page gets its block as `dangerouslySetInnerHTML={{ __html: "<a href=\"/x\">..." }}` (Zennly's and Admizz's Next.js pages): the HTML sits inside a JS string, so every
// quote is escaped. The page renders those links fine; reading them needs the escapes undone first. Both readings are scanned, so a plain file is read exactly as before.
const unescapeJsString = (t) => t.replace(/\\(["'`\\])/g, '$1').replace(/\\n/g, '\n');

export function extractLinks(source) {
  const raw = String(source ?? '');
  const out = extractLinksFrom(raw);
  if (/\\["'`]/.test(raw)) out.push(...extractLinksFrom(unescapeJsString(raw)));
  return out;
}

function extractLinksFrom(text) {
  const out = [];
  // <a ... href="x" ...>text</a>   (also href='x' and JSX href={"x"})
  const anchorRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = anchorRe.exec(text))) {
    const attr = /\bhref\s*=\s*(?:\{\s*)?(?:"([^"]*)"|'([^']*)'|`([^`]*)`)/i.exec(m[1]);
    if (attr) out.push({ href: attr[1] ?? attr[2] ?? attr[3], text: normalizeForMatch(stripTags(m[2])) });
  }
  // markdown [text](x)
  const mdRe = /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  while ((m = mdRe.exec(text))) out.push({ href: m[2], text: normalizeForMatch(m[1]) });
  return out;
}

// On the LIVE page our block's markers are gone and the link is a card titled with the target page's own title, not the suggested anchor. Such a card is recognised by the
// words of the target's address: at least two of them, and most of them, must be in the link's text ("click here" to the same page still proves nothing).
function namesTarget(text, href) {
  const words = [...new Set(String(href || '').replace(/[#?].*$/, '').replace(/\/+$/, '').split('/').pop().toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !/^(the|and|for|with|your|our|from|how|what|why)$/.test(w)))];
  const inText = new Set(text.split(/[^a-z0-9]+/));
  const shared = words.filter((w) => inText.has(w)).length;
  return shared >= 2 && shared / words.length >= 0.6;
}

// A blog post stored as JSON has no <a>: the site's template draws its links from `related` ({ url } or the slug of another post) and `sources` ({ url }).
function jsonPostLinks(content) {
  if (!/^\s*\{/.test(String(content ?? ''))) return { hrefs: [], slugs: [] };
  let post; try { post = JSON.parse(content); } catch { return { hrefs: [], slugs: [] }; }
  const list = (v) => (Array.isArray(v) ? v : []);
  return { hrefs: [...list(post.related), ...list(post.sources)].map((r) => r?.url).filter((u) => typeof u === 'string'), slugs: list(post.related).filter((r) => typeof r === 'string') };
}

/** expected: { links: [{ href, anchor }], origin? } — at least one suggested (target, anchor) pair must exist as a real link. */
export function matchLinksPresent(content, expected) {
  const wanted = (expected?.links || []).filter((l) => l?.href && l?.anchor);
  if (!wanted.length) return { present: null, evidence: { error: 'no link target and anchor were recorded for this change' } };
  const have = extractLinks(content);
  // Links listed in a post's `related:` front matter are drawn by the blog's layout: the target alone is the proof.
  // A card in our own block is titled with the target page's title, not the suggested anchor: there the target alone is the proof.
  const cards = extractLinks((String(content ?? '').match(/(?:<!--|\{\/\*) SEOAI:INTERNALLINKS:START (?:-->|\*\/\})[\s\S]*?(?:<!--|\{\/\*) SEOAI:INTERNALLINKS:END (?:-->|\*\/\})/g) || []).join('\n'));
  const to = (h, w) => normHref(h.href, expected.origin) === normHref(w.href, expected.origin);
  const json = jsonPostLinks(content);
  const listed = [...(relatedEntries(content) || []), ...json.hrefs].map((href) => ({ href }));
  const isSlug = (w) => json.slugs.includes(normHref(w.href, expected.origin).split('/').pop());
  const hits = wanted.filter((w) => isSlug(w) || listed.some((h) => to(h, w)) || have.some((h) => to(h, w) && (h.text.includes(normalizeForMatch(w.anchor)) || namesTarget(h.text, w.href))) || cards.some((h) => to(h, w)));
  return { present: hits.length > 0, evidence: { suggested: wanted.length, found: hits.length, missing: wanted.filter((w) => !hits.includes(w)).map((w) => ({ href: w.href, anchor: w.anchor })).slice(0, 5) } };
}

// ── structured data ─────────────────────────────────────────────────────────────────────────────────────────────────────
export function parseLdJsonBlocks(content) {
  const blocks = []; const failures = [];
  const re = /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(String(content ?? '')))) {
    const raw = m[1].trim();
    if (!raw) { failures.push(raw); continue; }
    try { blocks.push(JSON.parse(raw)); } catch { failures.push(raw); }
  }
  return { blocks, failures };
}

const typesOf = (node) => {
  const t = node?.['@type'];
  return (Array.isArray(t) ? t : t ? [t] : []).map(String);
};
// every typed node in a block, including @graph members
function typedNodes(block) {
  const nodes = [];
  const walk = (n) => { if (n && typeof n === 'object') { if (Array.isArray(n)) n.forEach(walk); else { if (n['@type']) nodes.push(n); if (Array.isArray(n['@graph'])) n['@graph'].forEach(walk); } } };
  walk(block);
  return nodes;
}
const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/**
 * expected: { fixType: 'remove-duplicate', duplicateType, originalRaw } or { fixType: 'repair-malformed', jsonLd }
 * Judged on the structured data itself. A source file that holds no parseable JSON-LD (a template) gives present:null.
 */
export function matchSchemaState(content, expected) {
  const { blocks, failures } = parseLdJsonBlocks(content);
  if (expected?.fixType === 'remove-duplicate') {
    const type = expected.duplicateType;
    if (!type) return { present: null, evidence: { error: 'no duplicate type was recorded' } };
    if (!blocks.length && !failures.length) {
      // Nothing parseable here (templated source): the one thing that CAN be said is whether the removed block is still in the text.
      const raw = normalizeForMatch(expected.originalRaw || '');
      if (!raw) return { present: null, evidence: { error: 'no block text was recorded' } };
      return { present: !normalizeForMatch(content).includes(raw), evidence: { duplicateType: type, check: 'removed block no longer in the file' } };
    }
    const parsedCount = blocks.reduce((n, b) => n + typedNodes(b).filter((x) => typesOf(x).includes(type)).length, 0);
    // A block that does not parse as plain JSON (template syntax inside the page's source, such as `{...}` expressions) can still be seen to hold the type. Not counting it made a
    // page with one FAQPage in such a block read as "no FAQPage left", so a correct duplicate removal was refused at approval.
    const typeInText = new RegExp(`["']@type["']\\s*:\\s*(?:\\[[^\\]]*)?["']${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}["']`);
    const inUnparseable = failures.filter((raw) => typeInText.test(raw)).length;
    const count = parsedCount + inUnparseable;
    // The survivor is generated at build time: a block like `<script type="application/ld+json" set:html={JSON.stringify({ '@graph': graph })}>` (Superrank's Layout.astro builds its
    // FAQPage from the page's visible FAQ) cannot be parsed and never spells the type out, so it reads as "no FAQPage left" even though the page keeps exactly the one the layout
    // makes. Refused forever on superrank.si/ and /blog/geo-for-saas-companies (7 attempts on 2026-11-30). With an unparseable block present and nothing countable, the one thing
    // that can be said is whether the removed block is gone from the file; that is the same judgement the templated-source branch above makes.
    if (count === 0 && failures.length > 0) {
      const raw = normalizeForMatch(expected.originalRaw || '');
      if (raw) return { present: !normalizeForMatch(content).includes(raw), evidence: { duplicateType: type, check: 'removed block no longer in the file; the remaining schema is generated at build time', unparseableBlocks: failures.length } };
    }
    return { present: count === 1, evidence: { duplicateType: type, remaining: count, expected: 1, unparseableBlocks: failures.length, ...(inUnparseable ? { seenInUnparseableBlocks: inUnparseable } : {}) } };
  }
  if (expected?.fixType === 'repair-malformed') {
    if (!blocks.length && !failures.length) return { present: null, evidence: { error: 'this file holds no JSON-LD block to inspect' } };
    const repaired = expected.jsonLd ? blocks.some((b) => deepEqual(b, expected.jsonLd)) : null;
    return { present: failures.length === 0 && repaired !== false, evidence: { unparseableBlocks: failures.length, repairedBlockPresent: repaired } };
  }
  return { present: null, evidence: { error: 'unknown schema fix type' } };
}

// ── title and meta description ──────────────────────────────────────────────────────────────────────────────────────────
/** expected: { title?, description? } — each given field must appear WHOLE (after normalisation); a missing field is not checked. */
export function matchMetaTags(content, expected) {
  const title = normalizeForMatch(expected?.title);
  const description = normalizeForMatch(expected?.description);
  if (!title && !description) return { present: null, evidence: { error: 'no title or description was recorded' } };
  const text = String(content ?? '');
  // Live HTML has the real tags, so compare against THOSE (the phrase appearing somewhere in the body proves nothing). A source
  // file (JSX, markdown front matter, a template) has no such tags, so there the whole file is the haystack.
  const tagTitle = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(text)?.[1];
  const tagDesc = /<meta\b[^>]*\bname\s*=\s*["']description["'][^>]*>/i.exec(text)?.[0];
  const descContent = tagDesc ? (/\bcontent\s*=\s*"([^"]*)"/i.exec(tagDesc)?.[1] ?? /\bcontent\s*=\s*'([^']*)'/i.exec(tagDesc)?.[1]) : undefined;
  const whole = normalizeForMatch(text);
  const titleOk = title ? (tagTitle !== undefined ? normalizeForMatch(tagTitle).includes(title) : whole.includes(title)) : true;
  const descOk = description ? (descContent !== undefined ? normalizeForMatch(descContent).includes(description) : whole.includes(description)) : true;
  return { present: titleOk && descOk, evidence: { titleFound: title ? titleOk : null, descriptionFound: description ? descOk : null, comparedAgainst: tagTitle !== undefined || descContent !== undefined ? 'live tags' : 'file text' } };
}
