import { launchBrowser, DESKTOP_VIEWPORT } from '../../design-agent/live-analysis/capture.js';
import { moveMarkerIntoArticleInPage } from '../../implementers/lib/expand-placement.js';

// STYLE FIDELITY: does a content block the agent is about to publish LOOK like part of the page it lands on?
//
// WHY THIS EXISTS. Every other check on a draft looks at markup or at layout mechanics. The responsive gate (responsive-preview-gate.js) renders the block in the
// real page but only asks whether it overflows, clips or has tiny tap targets. A bare `<dl><dt>Q</dt><dd>A</dd></dl>` does none of those, so unstyled FAQs reached
// MOBILISE and Superrank (2026-11-23): plain text, questions indistinguishable from answers, no spacing. This asks the question people actually asked: put the block in
// the real page, in a real browser, and measure whether it belongs there.
//
// HOW IT JUDGES. Never from class names or markup: from the browser's computed styles, compared with the page the block lands in. The page is its own reference, so
// nothing here is a per-site setting and it works for every client.
//   font-mismatch          the block's text is set in a different font family from the page's own paragraphs.
//   off-scale-size         a font size the page's own text never uses (a type scale is a design decision; a stray 13.5px is not part of it).
//   off-palette-colour     a text colour the page's own text never uses (a hard-coded colour instead of the site's).
//   off-palette-background a background colour no element of the page has.
//   no-hierarchy           (question/answer blocks) the questions look exactly like the answers: the signature of unstyled <dt>/<dd> and bare <details>.
//   crammed                the block's items run together with no air, where the page's own paragraphs have air between them; or (sections) every heading sits on the text above it.
//   stacked-headings       (every kind: added sections, and questions written as page-size headings) more than one full-size heading in the block, on a page whose own sections have one each.
//   butted                 (not for a full-width page band) the block touches the content above it, where the page's own paragraphs are separated (judged only where the page's own marker fixes the
//                          position: a guessed position says nothing about where the block will really sit).
//   out-of-container       the block sticks out of the page's own text column (the column the page's paragraphs sit in).
//   alignment-mismatch     the block's text is aligned differently from the page's own paragraphs (centered answers in a left-aligned article).
//   low-contrast           the block's text can hardly be told from the solid background it sits on (dark headings on a dark section).
//   mobile-overflow        at a phone width the block is wider than the screen.
//   mobile-tiny-text       at a phone width the block's text is below a readable size.
//
// WHERE THE BLOCK GOES. Into the page's own SEOAI marker when the live page has it. A first insertion has no marker yet, and the responsive gate skips that case
// entirely; here the block goes at the end of the page's main text container instead, which is where the platform places these blocks, so a first insertion is judged too.
//
// WHAT IT IS NOT. It does not judge taste. It cannot tell a pleasing design from a plain one that follows the page's own rules, and a block that follows the page's
// font, type scale, colours, spacing and column will pass. It catches a block that does not.
//
// STYLE_FIDELITY_GATE (env): enforce (default) refuses the draft; log records and lets it through; off skips the check. A check that could not run (the page is
// unreachable, no browser slot is free) is NOT a pass: in enforce mode the draft is held and retried, the same as the responsive gate. A page with nowhere to put the
// block is skipped: there is nothing to judge.
export const styleFidelityMode = (env = process.env) => (['enforce', 'log', 'off'].includes(String(env.STYLE_FIDELITY_GATE || 'enforce').toLowerCase()) ? String(env.STYLE_FIDELITY_GATE || 'enforce').toLowerCase() : 'enforce');

// The markers whose blocks are judged, and whether they carry question/answer pairs.
export const STYLE_CHECKED_MARKERS = Object.freeze({ FAQ: 'qa', QACONTENT: 'qa', EXPANDEDCONTENT: 'prose', INTERNALLINKS: 'prose', DIRECTANSWER: 'prose' });

const NAV_TIMEOUT_MS = Number(process.env.STYLE_FIDELITY_NAV_TIMEOUT_MS) || 20_000;
export const MOBILE_VIEWPORT = Object.freeze({ width: 390, height: 844 });

// Tolerances. Each is the smallest value that does not flag a design the platform's own live clients already ship (checked against their live pages).
const COLOUR_TOLERANCE = 28;   // RGB distance: opacity and hover variants of the same colour are the same colour
const SIZE_TOLERANCE_PX = 2;   // one page shows only some of the site's sizes; 18px beside 20px is the same scale, 11px beside 18px is not
const CONTAINER_SLACK_PX = 2;  // mobile overflow
const COLUMN_SLACK_PX = 24;    // a card or indent may sit a little inside or outside the text column; a different width is a different design
const MIN_MOBILE_TEXT_PX = 11;
const CRAMMED_GAP_PX = 6;
const RHYTHM_MIN_PX = 10;      // only call a block crammed/butted where the page's own paragraphs have at least this much air

// Runs IN the page (serialised by page.evaluate): puts `html` where the marker is (or at the end of the main text container), tags what it inserted, then reads the
// typography, colours and spacing of the insertion and of the page around it.
/* eslint-disable no-undef */
export function measureBlockStyle([marker, html, ownContainer = false]) {
  const out = { injected: false, fullBleed: false, refFamily: null, blockFamily: null, headingFamilies: [], refFamilies: [], pageFamilies: [], refAlign: null, blockAlign: null, pairs: [], headingGaps: [], bigHeadings: [], pageStacksHeadings: false, textElements: 0, pageSizes: [], pageColours: [], pageBackgrounds: [], blockSizes: [], blockColours: [], blockBackgrounds: [], rhythm: null, gapAbove: null, outside: null };

  const wrapper = document.createElement('div');
  wrapper.innerHTML = html;
  const nodes = [...wrapper.childNodes];

  // 1. the marker the live page already has
  const startLabel = `SEOAI:${marker}:START`;
  const endLabel = `SEOAI:${marker}:END`;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
  let startNode = null; let endNode = null; let c = walker.nextNode();
  while (c) {
    const t = c.data.trim();
    if (!startNode && t === startLabel) startNode = c; else if (startNode && !endNode && t === endLabel) { endNode = c; break; }
    c = walker.nextNode();
  }
  let container = null;
  // Segments the live block already has, carried over unchanged beside the new one, are the page's own design: only what is new is judged.
  const same = (n) => n.outerHTML.replace(/\s+/g, ' ').trim();
  const carried = new Set();
  if (startNode && endNode) {
    for (let n = startNode.nextSibling; n && n !== endNode; n = n.nextSibling) {
      if (n.nodeType !== 1) continue;
      // Without what a page's animation script writes (zunkireelabs.com Orca: motion styles, never a font, a colour or a size), and at any depth: it also wraps the segments.
      const still = n.cloneNode(true);
      for (const e of [still, ...still.querySelectorAll('[style]')]) if ([...(e.style || [])].every((prop) => /^(opacity|transform|z-index|visibility|will-change|transition.*)$/.test(prop))) e.removeAttribute('style');
      for (const e of [n, still, ...still.querySelectorAll('*')]) carried.add(same(e));
    }
    // A Range, not a sibling walk: a block that left a wrapper open puts START and END in different parents (every zunkireelabs.com post, 2026-12-24).
    const range = document.createRange();
    range.setStartAfter(startNode); range.setEndBefore(endNode); range.deleteContents();
    startNode.after(...nodes);
    container = startNode.parentElement;
    out.injected = 'marker';
  } else {
    // 2. a first insertion: the end of the page's main text column. That is the element whose own paragraphs hold the most text, found among every element
    // rather than a list of class names, so a page built from <section>/<div> blocks (not <article>/<main>) is judged too.
    let best = null; let bestLen = 0;
    for (const el of document.body.querySelectorAll('*')) {
      if (['SCRIPT', 'STYLE', 'NAV', 'HEADER', 'FOOTER', 'ASIDE', 'FORM'].includes(el.tagName) || el.closest('nav, header, footer, aside')) continue;
      let len = 0; let paras = 0;
      for (const ch of el.children) if (ch.tagName === 'P' || ch.tagName === 'UL' || ch.tagName === 'OL') { len += (ch.textContent || '').trim().length; if (ch.tagName === 'P') paras += 1; }
      if (paras >= 2 && len > bestLen) { best = el; bestLen = len; }
    }
    // A page with hardly any running text (a home page of cards) has no text column: a block that brings its own container is judged at the end of <main>, where it will go.
    if ((!best || bestLen < 200) && ownContainer) best = document.querySelector('main');
    if (!best || (bestLen < 200 && !ownContainer)) return out;
    for (const n of nodes) best.appendChild(n);
    container = best;
    out.injected = 'fallback';
  }

  const added = nodes.filter((n) => n.nodeType === 1 && !carried.has(same(n)));
  const els = [];
  for (const n of added) { n.setAttribute('data-sf-block', '1'); els.push(n); els.push(...n.querySelectorAll('*')); }
  const inBlock = (el) => el.closest('[data-sf-block]') !== null;
  const family = (el) => getComputedStyle(el).fontFamily.split(',')[0].replace(/["']/g, '').trim().toLowerCase();
  const mode = (arr) => { const m = new Map(); for (const v of arr) m.set(v, (m.get(v) || 0) + 1); return [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null; };
  const hasOwnText = (el) => [...el.childNodes].some((x) => x.nodeType === 3 && x.textContent.trim().length > 1);
  const visible = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const style = (el) => { const cs = getComputedStyle(el); return { weight: Number(cs.fontWeight) || 400, size: parseFloat(cs.fontSize) || 0, color: cs.color, italic: cs.fontStyle, upper: cs.textTransform }; };
  const rgb = (s) => { const m = /rgba?\(([^)]+)\)/.exec(s || ''); if (!m) return null; const p = m[1].split(',').map((x) => parseFloat(x)); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const key = (c) => `${Math.round(c.r)},${Math.round(c.g)},${Math.round(c.b)}`;

  // the page's own typography: text elements outside the block (one pass, capped so a huge page stays fast)
  const pageSizes = new Set(); const pageColours = new Set(); const pageBgs = new Set();
  const refParas = [];
  let seen = 0;
  for (const el of document.body.querySelectorAll('p, a, li, h1, h2, h3, h4, h5, h6, span, dt, dd, small, label, button, summary, blockquote, td, th, div')) {
    if (seen > 2500) break;
    if (inBlock(el) || !hasOwnText(el) || !visible(el)) continue;
    seen += 1;
    const cs = getComputedStyle(el);
    pageSizes.add(Math.round(parseFloat(cs.fontSize)));
    const col = rgb(cs.color); if (col) pageColours.add(key(col));
    if (el.tagName === 'P' && (el.textContent || '').trim().length > 40) refParas.push(el);
  }
  let bgSeen = 0;
  for (const el of document.body.querySelectorAll('*')) {
    if (bgSeen > 3000) break; bgSeen += 1;
    if (inBlock(el)) continue;
    const b = rgb(getComputedStyle(el).backgroundColor); if (b && b.a > 0.05) pageBgs.add(key(b));
  }
  const html0 = rgb(getComputedStyle(document.documentElement).backgroundColor); if (html0 && html0.a > 0.05) pageBgs.add(key(html0));
  const body0 = rgb(getComputedStyle(document.body).backgroundColor); if (body0 && body0.a > 0.05) pageBgs.add(key(body0));
  pageBgs.add('255,255,255'); // an unpainted page is white
  const h1 = document.querySelector('h1'); out.titleSize = h1 ? Math.round(parseFloat(getComputedStyle(h1).fontSize)) : null;
  out.pageSizes = [...pageSizes]; out.pageColours = [...pageColours]; out.pageBackgrounds = [...pageBgs];
  const refFams = refParas.filter((p) => p.getBoundingClientRect().height > 0).map(family);
  out.refFamily = mode(refFams);
  // a page can set its body text in more than one family (Admizz: 22 paragraphs in Rubik, 13 in Montserrat); every family a fair share of its paragraphs use is the page's
  const famCount = new Map(); for (const f of refFams) famCount.set(f, (famCount.get(f) || 0) + 1);
  out.refFamilies = [...famCount.entries()].filter(([, n]) => n / Math.max(1, refFams.length) >= 0.2).map(([f]) => f);

  const textEls = els.filter((e) => hasOwnText(e) && visible(e));
  out.textElements = textEls.length;
  // Body text is compared with the page's body text; headings are only asked to use a family the page uses somewhere (a display font for headings is a design).
  const isHeading = (e) => /^(H[1-6]|DT|SUMMARY)$/.test(e.tagName);
  const bodyEls = textEls.filter((e) => !isHeading(e));
  out.blockFamily = mode((bodyEls.length ? bodyEls : textEls).map(family));
  out.headingFamilies = [...new Set(textEls.filter(isHeading).map(family))];
  const famSet = new Set();
  let famSeen = 0;
  for (const el of document.body.querySelectorAll('p, a, li, h1, h2, h3, h4, h5, h6, span, dt, dd, button, label, summary')) {
    if (famSeen > 1500) break;
    if (inBlock(el) || !hasOwnText(el) || !visible(el)) continue;
    famSeen += 1; famSet.add(family(el));
  }
  out.pageFamilies = [...famSet];
  const alignOf = (e) => { const a = getComputedStyle(e).textAlign; return a === 'start' ? 'left' : a === 'end' ? 'right' : a; };
  // The text the block sits in, folded-away paragraphs included: an article that folds its sections shows only one-line summaries, and those are not how its text is set.
  const around = [...container.querySelectorAll('p')].filter((p) => !inBlock(p) && (p.textContent || '').trim().length > 40);
  out.refAlign = mode((around.length >= 3 ? around : refParas).map(alignOf));
  // paragraph-like text only: a link or button label is centred by design and says nothing about how the block's prose is set
  out.blockAlign = mode(bodyEls.filter((e) => ['P', 'DD', 'BLOCKQUOTE', 'LI'].includes(e.tagName) && (e.textContent || '').trim().length > 40 && [...e.childNodes].some((x) => x.nodeType === 3 && x.textContent.trim().length > 40)).map(alignOf));
  out.blockSizes = [...new Set(textEls.map((e) => Math.round(parseFloat(getComputedStyle(e).fontSize))))];
  out.blockColours = [...new Set(textEls.map((e) => rgb(getComputedStyle(e).color)).filter(Boolean).map(key))];
  // Which tags carry which measured size and colour, so a repair can reach a value the block's HTML never writes (it comes from the site's own css for that tag).
  out.blockTextEls = [...new Map(textEls.slice(0, 400).map((e) => { const cs = getComputedStyle(e); const c = rgb(cs.color); const row = { tag: e.tagName.toLowerCase(), size: Math.round(parseFloat(cs.fontSize)), colour: c ? key(c) : null }; return [`${row.tag}|${row.size}|${row.colour}`, row]; })).values()].slice(0, 60);
  // Text against the solid colour behind it. A picture or gradient behind the text has no single colour, so it is not judged.
  const lum = (c) => { const f = (v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b); };
  const behind = (e) => { for (let n = e; n; n = n.parentElement) { const cs = getComputedStyle(n); if (cs.backgroundImage !== 'none') return null; const b = rgb(cs.backgroundColor); if (b && b.a > 0.9) return b; if (b && b.a > 0.05) return null; } return { r: 255, g: 255, b: 255 }; };
  out.lowContrast = textEls.slice(0, 400).map((e) => { const t = rgb(getComputedStyle(e).color); const b = behind(e); if (!t || !b || t.a < 0.9) return null; const [hi, lo] = [lum(t), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); }).filter((r) => r != null && r < 2).length;
  const bgs = new Set();
  for (const e of els) { const b = rgb(getComputedStyle(e).backgroundColor); if (b && b.a > 0.05 && visible(e)) bgs.add(key(b)); }
  out.blockBackgrounds = [...bgs];

  // the page's own vertical rhythm: the gap between two paragraphs that sit directly one after the other (a heading between them would measure the heading's
  // spacing, not the paragraphs'). Needs a few such pairs to be a rhythm at all.
  const gaps = [];
  for (const p of refParas) {
    const next = p.nextElementSibling;
    if (next && next.tagName === 'P' && !inBlock(next) && visible(next) && gaps.length < 40) {
      const g = next.getBoundingClientRect().top - p.getBoundingClientRect().bottom;
      if (g >= 0 && g < 120) gaps.push(g);
    }
  }
  gaps.sort((x, y) => x - y);
  out.rhythm = gaps.length >= 3 ? Math.round(gaps[Math.floor(gaps.length / 2)]) : null;

  // a page BAND (a <section>, or anything spanning the viewport) is spaced by its own padding and is as wide as the page by design: it is not "in" the text column
  const firstRendered = added.find((n) => n.getBoundingClientRect().width > 0 && n.getBoundingClientRect().height > 0);
  out.fullBleed = Boolean(firstRendered) && (firstRendered.tagName === 'SECTION' || (firstRendered.getBoundingClientRect().width >= window.innerWidth * 0.9 && firstRendered.getBoundingClientRect().width <= window.innerWidth + 2));

  // A real band keeps its text in an inner column. Text that itself runs edge to edge on a desktop screen has no container at all (superrank.si/terms, 2026-12-25: 24px from the
  // screen edge, the article at 516px), so it is held to the text column like any other block.
  if (window.innerWidth >= 1024 && els.some((e) => hasOwnText(e) && e.getBoundingClientRect().width >= window.innerWidth * 0.9)) out.fullBleed = false;

  // the block against what is above it, and against the column it sits in
  const first = added[0];
  if (first) {
    const r = first.getBoundingClientRect();
    let prev = first.previousElementSibling;
    while (prev && !visible(prev)) prev = prev.previousElementSibling;
    if (prev) out.gapAbove = Math.round(r.top - prev.getBoundingClientRect().bottom);
    // the column the page's own text sits in: the paragraphs that share the most common left edge (within a few px). A page built from sections of different
    // widths has no single text column to hold a block to, so it is not judged on column at all.
    const lefts = new Map();
    for (const rp of refParas) { const l = Math.round(rp.getBoundingClientRect().left / 4) * 4; lefts.set(l, (lefts.get(l) || 0) + 1); }
    const [domKey, domCount] = [...lefts.entries()].sort((a, b) => b[1] - a[1])[0] || [null, 0];
    const colLeftKey = domCount >= 3 && domCount / Math.max(1, refParas.length) >= 0.5 ? domKey : null;
    if (colLeftKey != null) {
      const colParas = refParas.filter((rp) => Math.round(rp.getBoundingClientRect().left / 4) * 4 === colLeftKey);
      const colLeft = Math.min(...colParas.map((rp) => rp.getBoundingClientRect().left)); const colRight = Math.max(...colParas.map((rp) => rp.getBoundingClientRect().right));
      // rendered elements only: a <script> (the FAQ's structured data) or any display:none node has a zero-size box at the page's origin
      // where the block's CONTENT sits (its text and images), not its layout boxes: a wrapper with margins or padding that reuses the page's own column classes
      // is wider than the text inside it and still lines up with the page's text exactly
      let rects = els.filter((e) => (hasOwnText(e) || ['IMG', 'SVG', 'VIDEO', 'TABLE'].includes(e.tagName))).map((e) => e.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
      if (!rects.length) rects = added.map((n) => n.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
      if (rects.length) {
        const blockLeft = Math.min(...rects.map((r) => r.left));
        const blockRight = Math.max(...rects.map((r) => r.right));
        out.outside = { left: Math.round(colLeft - blockLeft), right: Math.round(blockRight - colRight) };
      }
    }
  }

  // question / answer pairs, in document order
  const isQ = (e) => /^(DT|SUMMARY|H[1-6])$/.test(e.tagName) && (e.textContent || '').trim();
  const isA = (e) => /^(DD|P)$/.test(e.tagName) && !e.closest('summary') && (e.textContent || '').trim();
  const questions = els.filter(isQ);
  const answers = els.filter(isA);
  const textRect = (el, end) => { const r = document.createRange(); r.selectNodeContents(el); const b = r.getBoundingClientRect(); return end ? b.bottom : b.top; };
  questions.forEach((q, i) => {
    const next = questions[i + 1] || null;
    const a = answers.find((x) => (q.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_FOLLOWING) && (!next || (next.compareDocumentPosition(x) & Node.DOCUMENT_POSITION_PRECEDING)));
    if (!a) return;
    // an answer inside a closed <details> has no real position (its box is collapsed, and a range over it measures nonsense)
    const rendered = a.getBoundingClientRect().height > 0 && !a.closest('details:not([open])');
    let gap = null;
    if (rendered && next) { const g = Math.round(textRect(next, false) - textRect(a, true)); gap = g >= -2 ? g : null; }
    out.pairs.push({ q: style(q), a: style(a), gap });
  });

  // The air between a section's text and the next heading below it, padding included. Text beside a heading, or a short label above one, is not this.
  // the question of a closed accordion row is seen, its answer is not
  const shown = (e) => visible(e) && (e.closest('summary') || !e.closest('details:not([open])'));
  // Full-size headings one after another inside the block, and whether the page's own sections (or its article) do the same.
  const bodySize = parseFloat(mode(refParas.map((p) => getComputedStyle(p).fontSize))) || 16;
  const big = (e) => { const s = parseFloat(getComputedStyle(e).fontSize); return s >= 28 && s >= bodySize * 1.5; };
  out.bigHeadings = els.filter((e) => /^H[2-6]$/.test(e.tagName) && shown(e) && big(e)).map((e) => Math.round(parseFloat(getComputedStyle(e).fontSize)));
  const perSection = new Map();
  for (const h of document.body.querySelectorAll('h2, h3, h4')) {
    if (inBlock(h) || !visible(h) || !big(h)) continue;
    const at = h.closest('section, article') || document.body; perSection.set(at, (perSection.get(at) || 0) + 1);
  }
  out.pageStacksHeadings = [...perSection.values()].some((n) => n > 1);
  let above = null;
  for (const e of els) {
    if (/^H[2-6]$/.test(e.tagName) && shown(e)) {
      if (above) {
        const g = Math.round(e.getBoundingClientRect().top + parseFloat(getComputedStyle(e).paddingTop) - above.getBoundingClientRect().bottom + parseFloat(getComputedStyle(above).paddingBottom));
        if (g >= -2) out.headingGaps.push(g);
      }
      above = null;
    } else if (/^(P|LI)$/.test(e.tagName) && shown(e) && (e.textContent || '').trim().length > 40) above = e;
  }
  return out;
}

// What the block does at a phone width. Runs after measureBlockStyle, on the same page, once the viewport has been narrowed.
// An element inside a horizontally scrolling or clipping wrapper (a wide table in an overflow-x:auto box) is the correct responsive design, not an overflow:
// only the part of an element an ancestor lets through counts.
export function measureBlockMobile() {
  const blocks = [...document.querySelectorAll('[data-sf-block]')];
  const out = { blocks: blocks.length, overflowPx: 0, minText: null, pageAlreadyWide: 0 };
  // A page that already overflows a phone screen without the block (its own layout) is not this block's fault: measure the page with the block hidden and
  // blame the block only for what it adds beyond that.
  const prev = blocks.map((b) => b.style.display);
  blocks.forEach((b) => { b.style.display = 'none'; });
  const baseline = Math.max(document.documentElement.clientWidth, document.documentElement.scrollWidth);
  blocks.forEach((b, i) => { b.style.display = prev[i]; });
  out.pageAlreadyWide = Math.max(0, baseline - document.documentElement.clientWidth);
  const vw = baseline;
  const visibleRight = (el, right) => {
    for (let a = el.parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(a).overflowX)) right = Math.min(right, a.getBoundingClientRect().right);
    }
    return right;
  };
  for (const b of blocks) {
    for (const el of [b, ...b.querySelectorAll('*')]) {
      const r = el.getBoundingClientRect();
      if (r.width > 0) out.overflowPx = Math.max(out.overflowPx, Math.round(visibleRight(el, r.right) - vw));
      if ([...el.childNodes].some((x) => x.nodeType === 3 && x.textContent.trim().length > 1) && r.height > 0) {
        const s = parseFloat(getComputedStyle(el).fontSize);
        out.minText = out.minText == null ? s : Math.min(out.minText, s);
      }
    }
  }
  return out;
}
/* eslint-enable no-undef */

// The sizes, text colours and backgrounds the site really uses on a page that already carries this component (browser side, runs on the reference page).
/* eslint-disable no-undef */
export function measureReferenceScale() {
  const num = (c) => { const m = /rgba?\(([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+))?\)/.exec(c); return m ? { r: +m[1], g: +m[2], b: +m[3], a: m[4] == null ? 1 : +m[4] } : null; };
  const key = (c) => `${c.r},${c.g},${c.b}`;
  const sizes = new Set(); const colours = new Set(); const bgs = new Set(); let seen = 0;
  for (const el of document.body.querySelectorAll('*')) {
    if (seen++ > 3000) break;
    const cs = getComputedStyle(el); const b = num(cs.backgroundColor); if (b && b.a > 0.05) bgs.add(key(b));
    if (![...el.childNodes].some((x) => x.nodeType === 3 && x.textContent.trim().length > 1) || el.getBoundingClientRect().height <= 0) continue;
    sizes.add(Math.round(parseFloat(cs.fontSize))); const c = num(cs.color); if (c) colours.add(key(c));
  }
  return { sizes: [...sizes], colours: [...colours], backgrounds: [...bgs] };
}
/* eslint-enable no-undef */

/** Pure. Adds what a reference page (one that already carries this component) uses to what the target page uses, for the size and colour checks only. */
export function mergeReferenceScale(facts, ref) {
  if (!facts || !ref) return facts;
  const u = (a, b) => [...new Set([...(a || []), ...(b || [])])];
  return { ...facts, pageSizes: u(facts.pageSizes, ref.sizes), pageColours: u(facts.pageColours, ref.colours), pageBackgrounds: u(facts.pageBackgrounds, ref.backgrounds) };
}

const sameStyle = (a, b) => a.weight === b.weight && Math.abs(a.size - b.size) < 0.5 && a.color === b.color && a.italic === b.italic && a.upper === b.upper;
const parseKey = (k) => { const [r, g, b] = String(k).split(',').map(Number); return { r, g, b }; };
const colourDistance = (a, b) => Math.sqrt((a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2);
const inPalette = (key, palette) => palette.some((p) => colourDistance(parseKey(key), parseKey(p)) <= COLOUR_TOLERANCE);
const hex = (k) => { const { r, g, b } = parseKey(k); return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`; };

/**
 * Pure: turn what the browser measured into a verdict. `kind` is 'qa' (question/answer pairs) or 'prose'. `mobile` is measureBlockMobile's result, or null.
 * @returns {{ status: 'passed'|'failed'|'skipped', issues: Array<{type, detail}>, warnings: Array<{type, detail}>, reason?: string }}
 */
export function judgeStyleFidelity(facts, { kind = 'qa', mobile = null } = {}) {
  if (!facts || !facts.injected) return { status: 'skipped', reason: 'no-insertion-point', issues: [], warnings: [] };
  const issues = []; const warnings = [];

  const allowedBody = facts.refFamilies?.length ? facts.refFamilies : (facts.refFamily ? [facts.refFamily] : []);
  if (allowedBody.length && facts.blockFamily && !allowedBody.includes(facts.blockFamily)) {
    issues.push({ type: 'font-mismatch', detail: `The block's text is set in "${facts.blockFamily}" but this page's own text is set in "${facts.refFamily}".` });
  }
  if (facts.pageFamilies?.length) {
    const stray = (facts.headingFamilies || []).filter((f) => !facts.pageFamilies.includes(f));
    if (stray.length) issues.push({ type: 'font-mismatch', detail: `The block's headings are set in "${stray[0]}", a font nothing else on this page uses.` });
  }
  if (facts.refAlign && facts.blockAlign && facts.refAlign !== facts.blockAlign) {
    issues.push({ type: 'alignment-mismatch', detail: `The block's text is ${facts.blockAlign}-aligned but this page's own paragraphs are ${facts.refAlign}-aligned.` });
  }

  // type scale: a size the page's own text never uses
  if (facts.pageSizes?.length >= 3) {
    const off = (facts.blockSizes || []).filter((s) => !facts.pageSizes.some((p) => Math.abs(p - s) <= SIZE_TOLERANCE_PX));
    if (off.length) issues.push({ type: 'off-scale-size', detail: `The block uses font size ${off.map((s) => `${s}px`).join(', ')}, which no text on this page uses.` });
  }

  // palette: colours the page never uses
  if (facts.pageColours?.length >= 2) {
    const off = (facts.blockColours || []).filter((c) => !inPalette(c, facts.pageColours));
    if (off.length) issues.push({ type: 'off-palette-colour', detail: `The block's text uses ${off.slice(0, 3).map(hex).join(', ')}, which no text on this page uses.` });
  }
  if (facts.lowContrast > 0) issues.push({ type: 'low-contrast', detail: 'The block\'s text is almost the same colour as the background it sits on, so it cannot be read.' });
  if (facts.pageBackgrounds?.length >= 1) {
    const off = (facts.blockBackgrounds || []).filter((c) => !inPalette(c, facts.pageBackgrounds));
    if (off.length) issues.push({ type: 'off-palette-background', detail: `The block has a ${off.slice(0, 3).map(hex).join(', ')} background, which no part of this page has.` });
  }

  // hierarchy and spacing inside the block
  if (kind === 'qa' && facts.pairs.length >= 2) {
    if (facts.pairs.every((p) => sameStyle(p.q, p.a))) {
      issues.push({ type: 'no-hierarchy', detail: `All ${facts.pairs.length} questions look exactly like their answers (same weight, size and colour), so the block would show as plain unstyled text.` });
    }
    const gaps = facts.pairs.map((p) => p.gap).filter((g) => g != null);
    if (gaps.length >= 2 && gaps.every((g) => g < CRAMMED_GAP_PX)) {
      const rhythmOk = facts.rhythm != null && facts.rhythm >= RHYTHM_MIN_PX;
      (rhythmOk ? issues : warnings).push({ type: 'crammed', detail: `Each answer runs straight into the next question (${Math.max(...gaps)}px apart)${rhythmOk ? `, where this page's own paragraphs are ${facts.rhythm}px apart` : ''}.` });
    }
  }

  if (facts.bigHeadings?.length > 1 && !facts.pageStacksHeadings) {
    issues.push({ type: 'stacked-headings', detail: `The block has ${facts.bigHeadings.length} full-size headings (${facts.bigHeadings.join(', ')}px) one after another, where each of this page's own sections has one. Keep the first and set the others to the page's small heading size.` });
  }
  // A full-width band too: its padding is around the block, never between its sections (superrank.si home page, 2026-12-27: three sections 0px apart passed every check).
  if (kind === 'prose' && facts.headingGaps?.length && facts.headingGaps.every((g) => g < CRAMMED_GAP_PX)) {
    issues.push({ type: 'crammed', detail: `Each section heading in the block sits directly on the text above it (${Math.max(...facts.headingGaps)}px apart). Put clear space above every heading after the first, and between each heading and its own text.` });
  }

  // the block against what is above it, and against its column
  if (!facts.fullBleed && facts.injected === 'marker' && facts.gapAbove != null && facts.gapAbove < 2 && facts.rhythm != null && facts.rhythm >= RHYTHM_MIN_PX) {
    issues.push({ type: 'butted', detail: `The block touches the content above it, where this page's own paragraphs are ${facts.rhythm}px apart.` });
  }
  if (!facts.fullBleed && facts.outside && (facts.outside.right > COLUMN_SLACK_PX || facts.outside.left > COLUMN_SLACK_PX)) {
    issues.push({ type: 'out-of-container', detail: `The block sticks out of this page's text column by ${Math.max(facts.outside.left, facts.outside.right)}px.` });
  }

  // at a phone width
  if (mobile?.blocks) {
    if (mobile.overflowPx > CONTAINER_SLACK_PX) issues.push({ type: 'mobile-overflow', detail: `At a phone width the block is ${mobile.overflowPx}px wider than the screen.` });
    if (mobile.minText != null && mobile.minText < MIN_MOBILE_TEXT_PX) issues.push({ type: 'mobile-tiny-text', detail: `At a phone width the block's text is ${mobile.minText}px, below a readable size.` });
  }
  return { status: issues.length ? 'failed' : 'passed', issues, warnings };
}

/**
 * Render `newContentHtml` into the live page and judge it.
 * @returns {Promise<{ ok: boolean, skip?: boolean, passed?: boolean, issues?, warnings?, injected?: string, reason?: string, error?: string }>}
 *   ok false = the check could not run (page unreachable, no browser): the caller HOLDS the draft, it is never a pass.
 */
// referenceUrls: pages where the site itself already shows this component (set only when the block IS the site's own learned template). A page type's design is what the
// site does across that type, not only what this one page happens to show: a translated post with no FAQ yet has no FAQ-sized text to compare against.
export async function checkStyleFidelity({ pageUrl, marker, newContentHtml, intoArticle = false, ownContainer = false, referenceUrls = [], launchBrowserFn = launchBrowser } = {}) {
  const kind = STYLE_CHECKED_MARKERS[marker];
  if (!kind) return { ok: true, skip: true, reason: 'marker-not-judged' };
  if (!pageUrl || newContentHtml == null || !String(newContentHtml).trim()) return { ok: false, reason: 'missing-input', error: 'pageUrl and newContentHtml are required.' };

  let browser;
  try { browser = await launchBrowserFn(); } catch (err) { return { ok: false, reason: 'browser-unavailable', error: err.message }; }
  try {
    const context = await browser.newContext({ viewport: { width: DESKTOP_VIEWPORT.width, height: DESKTOP_VIEWPORT.height } });
    const page = await context.newPage();
    try { await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS }); } catch (err) { return { ok: false, reason: 'unreachable', error: err.message }; }
    // fonts and the site's stylesheet decide the computed styles; give them a moment, never forever
    await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
    if (intoArticle) await page.evaluate(moveMarkerIntoArticleInPage, marker);
    let facts = await page.evaluate(measureBlockStyle, [marker, String(newContentHtml), ownContainer]);
    for (const refUrl of (referenceUrls || []).filter(Boolean).slice(0, 1)) {
      try {
        const rp = await context.newPage();
        await rp.goto(refUrl, { waitUntil: 'domcontentloaded', timeout: NAV_TIMEOUT_MS });
        await rp.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
        facts = mergeReferenceScale(facts, await rp.evaluate(measureReferenceScale));
        await rp.close();
      } catch { /* an unreachable reference only means the page is judged on its own, as before */ }
    }
    let mobile = null;
    if (facts.injected) {
      await page.setViewportSize({ width: MOBILE_VIEWPORT.width, height: MOBILE_VIEWPORT.height });
      mobile = await page.evaluate(measureBlockMobile);
    }
    const verdict = judgeStyleFidelity(facts, { kind, mobile });
    if (verdict.status === 'skipped') return { ok: true, skip: true, reason: verdict.reason };
    // What the repair needs (repairStyleIssues): the page's own measured sizes, alignment and colours, and what the block used.
    const measured = { pageSizes: facts.pageSizes || [], titleSize: facts.titleSize || null, blockSizes: facts.blockSizes || [], refAlign: facts.refAlign || null, blockAlign: facts.blockAlign || null, pageColours: facts.pageColours || [], blockColours: facts.blockColours || [], blockTextEls: facts.blockTextEls || [] };
    return { ok: true, passed: verdict.status === 'passed', issues: verdict.issues, warnings: verdict.warnings, injected: facts.injected, measured };
  } catch (err) {
    // The page did open: this is a fault of the check on this one page, never "the site is down" (that reason stops the whole client's run).
    return { ok: false, reason: 'check-crashed', error: err.message };
  } finally {
    await browser.close().catch(() => {});
  }
}

// One honest sentence for a failed verdict, for the draft's error and the person reading it.
export function describeStyleIssues(issues) {
  return (issues || []).map((i) => i.detail).join(' ');
}

// ---- REPAIR: a style failure is something to fix, not the end of the item -------------------------------------------------------------------------------------------------
// The gate says WHAT differs from the page the block lands on; for three of its issue kinds the fix is a mechanical one that only moves the block TOWARD the page's own
// measured values: its alignment, a font size the page does use, a colour the page does use. Nothing is invented, nothing about the page changes, and the repaired block is
// put through the SAME gate again (the caller), so a repair that did not work is still a failure with the same evidence.
export const STYLE_REPAIRABLE = new Set(['alignment-mismatch', 'off-scale-size', 'off-palette-colour', 'mobile-overflow']);
const TAILWIND_PX = { xs: 12, sm: 14, base: 16, lg: 18, xl: 20, '2xl': 24, '3xl': 30, '4xl': 36, '5xl': 48, '6xl': 60 };
// The class for a size: the named Tailwind class when the size is one of the default scale (text-4xl, not text-[36px]). The page-design check refuses a class the page and
// site never use, and an arbitrary-value class is exactly that, while the default scale names are what the site's own blocks are built from.
const sizeClassName = (px) => Object.keys(TAILWIND_PX).find((n) => TAILWIND_PX[n] === px) || null;
const sizeClass = (bp, px) => { const n = sizeClassName(px); return n ? `${bp}text-${n}` : `${bp}text-[${px}px]`; };
const nearest = (v, list) => list.reduce((best, x) => (best == null || Math.abs(x - v) < Math.abs(best - v) ? x : best), null);
const hexToRgb = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(h); return m ? [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16)) : null; };
const rgbKeyToHex = (k) => { const { r, g, b } = parseKey(k); return `#${[r, g, b].map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`; };


// An inline override on every opening tag of `tags`: how a size or colour that comes from the site's own css for that tag (the block's html never writes it) is moved to a
// value the page does use. An existing inline value for the same property is replaced, never duplicated. Pure.
export function addInlineStyle(html, tags, prop, value) {
  let out = String(html);
  for (const tag of [...new Set(tags || [])].filter((t) => /^[a-z][a-z0-9]*$/.test(t))) {
    out = out.replace(new RegExp(`<${tag}(\\s[^>]*)?>`, 'gi'), (m, attrs = '') => {
      const style = /\sstyle\s*=\s*"([^"]*)"/i.exec(attrs);
      if (style) {
        const kept = style[1].split(';').map((x) => x.trim()).filter((x) => x && !new RegExp(`^${prop}\\s*:`, 'i').test(x));
        return `<${tag}${attrs.replace(style[0], ` style="${[...kept, `${prop}:${value}`].join(';')}"`)}>`;
      }
      return `<${tag}${attrs} style="${prop}:${value}">`;
    });
  }
  return out;
}

/** Pure. @returns {{ html:string, changed:boolean, applied:string[] } | null} null when any issue is not one a repair can act on. */
// width:0 + min-width:100% keeps the table's own width from stretching the boxes around it.
const TABLE_SCROLL_STYLE = 'overflow-x:auto;width:0;min-width:100%';
export function repairStyleIssues(html, issues, measured) {
  const kinds = new Set((issues || []).map((i) => i.type));
  if (!kinds.size || [...kinds].some((k) => !STYLE_REPAIRABLE.has(k)) || !measured) return null;
  // Only a table, not yet boxed, can be the cause a repair knows how to fix.
  if (kinds.has('mobile-overflow') && (!/<table\b/i.test(html) || String(html).includes(TABLE_SCROLL_STYLE))) return null;
  let out = String(html); const applied = [];
  // A wide table must scroll inside its own box. Its wrapper's class does nothing on a site whose css does not define it (Chayce has no overflow-x-auto, 2026-12-25), so the box is written inline.
  if (kinds.has('mobile-overflow')) {
    out = out.replace(/<table\b[\s\S]*?<\/table>/gi, (t) => `<div style="${TABLE_SCROLL_STYLE}">${t}</div>`);
    applied.push('table scrolls inside its own box');
  }
  if (kinds.has('alignment-mismatch') && measured.refAlign) {
    const to = ({ start: 'left', end: 'right' })[measured.refAlign] || measured.refAlign;
    const before = out;
    out = out.replace(/(^|[\s"'])((?:(?:sm|md|lg|xl):)?)text-(center|right|left|justify)(?=[\s"'])/g, (m, pre, bp) => `${pre}${bp}text-${to}`)
      .replace(/text-align\s*:\s*(center|right|left|justify)/gi, `text-align:${to}`);
    if (out !== before) applied.push(`alignment -> ${to}`);
  }
  if (kinds.has('off-scale-size') && measured.pageSizes?.length) {
    const off = (measured.blockSizes || []).filter((sz) => !measured.pageSizes.some((p) => Math.abs(p - sz) <= 1));
    // Never the page title's size: a 40px question on superrank.si/terms was "repaired" up to that page's 48px h1, where its sections are 20px (2026-12-25).
    const below = measured.titleSize ? measured.pageSizes.filter((p) => p < measured.titleSize) : [];
    for (const sz of off) {
      const to = nearest(sz, below.length ? below : measured.pageSizes); if (to == null) continue;
      const before = out;
      out = out.replace(new RegExp(`((?:(?:sm|md|lg|xl):)?)text-\\[${sz}(?:\\.\\d+)?px\\]`, 'g'), (m, bp) => sizeClass(bp, to))
        .replace(/((?:(?:sm|md|lg|xl):)?)text-(xs|sm|base|lg|xl|[2-6]xl)(?=[\s"'])/g, (m, bp, name) => (Math.abs(TAILWIND_PX[name] - sz) <= 1 ? sizeClass(bp, to) : m))
        .replace(new RegExp(`font-size\\s*:\\s*${sz}(?:\\.\\d+)?px`, 'gi'), `font-size:${to}px`);
      if (out !== before) applied.push(`${sz}px -> ${to}px`);
      else {
        // The html never writes this size: it comes from the site's own css for the tag. Move those tags to the page's nearest size inline.
        const tags = (measured.blockTextEls || []).filter((e) => Math.abs(e.size - sz) <= 1).map((e) => e.tag);
        const moved = addInlineStyle(out, tags, 'font-size', `${to}px`);
        if (moved !== out) { out = moved; applied.push(`${sz}px -> ${to}px (inline, on ${[...new Set(tags)].join(', ')})`); }
      }
    }
  }
  if (kinds.has('off-palette-colour') && measured.pageColours?.length) {
    const page = measured.pageColours.map((k) => ({ k, rgb: [parseKey(k).r, parseKey(k).g, parseKey(k).b] }));
    for (const key of measured.blockColours || []) {
      if (inPalette(key, measured.pageColours)) continue;
      const hex = rgbKeyToHex(key); const rgb = [parseKey(key).r, parseKey(key).g, parseKey(key).b];
      const near = page.reduce((b, c) => { const d = Math.hypot(c.rgb[0] - rgb[0], c.rgb[1] - rgb[1], c.rgb[2] - rgb[2]); return !b || d < b.d ? { d, hex: rgbKeyToHex(c.k) } : b; }, null);
      if (!near) continue;
      const before = out;
      out = out.replace(new RegExp(`text-\\[${hex}\\]`, 'gi'), `text-[${near.hex}]`).replace(new RegExp(`(color\\s*:\\s*)${hex}`, 'gi'), `$1${near.hex}`);
      if (out !== before) applied.push(`${hex} -> ${near.hex}`);
      else {
        const tags = (measured.blockTextEls || []).filter((e) => e.colour === key).map((e) => e.tag);
        const moved = addInlineStyle(out, tags, 'color', near.hex);
        if (moved !== out) { out = moved; applied.push(`${hex} -> ${near.hex} (inline, on ${[...new Set(tags)].join(', ')})`); }
      }
    }
  }
  return { html: out, changed: out !== String(html), applied };
}
