// BROWSER SIDE of the component reference. Two functions run IN THE PAGE (page.evaluate); the rest is pure.
//   captureAccordionInPage  observes how a JS-driven FAQ accordion really changes state (classes, aria-expanded, inline height) by clicking the site's own component.
//   verifyBlockInPage       puts a rendered block next to its original, compares them PART BY PART (computed style of every element, not geometry), checks the slots took
//                           the new text and none of the original's, checks mobile overflow, and for accordions opens/closes both and compares the open state.
// Both leave the page as they found it for anything but the accordion click state (each viewport is a fresh navigation).
import * as cheerio from 'cheerio';
import { pruneEmptied, pruneDecorOnly, markDecorative } from './component-detect.js';

export const STYLE_PROPS = ['fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'letterSpacing', 'color', 'backgroundColor', 'borderTopWidth', 'borderTopStyle', 'borderTopColor', 'borderBottomWidth', 'borderBottomColor', 'borderTopLeftRadius', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft', 'display', 'textAlign', 'textTransform', 'textDecorationLine', 'boxShadow', 'opacity', 'flexDirection', 'justifyContent', 'alignItems', 'gap'];

/* eslint-disable no-undef */
export async function captureAccordionInPage() {
  const CHROME_SEL = 'header, nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]';
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const pathOf = (el) => { const p = []; for (let e = el; e && e.nodeType === 1 && e.tagName !== 'HTML'; e = e.parentElement) p.unshift(`${e.tagName.toLowerCase()}:nth-child(${[...e.parentElement.children].indexOf(e) + 1})`); return `html > ${p.join(' > ')}`; };
  const trig = [...document.querySelectorAll('[aria-expanded]')].filter((b) => !b.closest(CHROME_SEL) && b.tagName !== 'DETAILS' && /\?\s*$/.test(b.textContent.trim()));
  if (trig.length < 2) return { found: false };
  const holds = (c) => c.matches('[aria-expanded]') || c.querySelector('[aria-expanded]');
  let item = trig[0];
  while (item.parentElement && [...item.parentElement.children].filter(holds).length < 2) item = item.parentElement;
  const container = item.parentElement; if (!container) return { found: false };
  const items = [...container.children].filter(holds);
  const state = (it) => (it.matches('[aria-expanded]') ? it : it.querySelector('[aria-expanded]')).getAttribute('aria-expanded');
  const closed = items.find((it) => state(it) === 'false'); if (!closed) return { found: false };
  const els = (r) => [r, ...r.querySelectorAll('*')];
  const snap = (r) => els(r).map((e) => ({ c: [...e.classList], a: e.getAttribute('aria-expanded'), s: e.getAttribute('style') || '', t: Object.fromEntries([...e.attributes].filter((x) => !/^(class|style|aria-expanded|data-cap)/.test(x.name) && !/^[@:]/.test(x.name)).map((x) => [x.name, x.value])) }));
  const closedHtml = closed.outerHTML; const before = snap(closed);
  // which (element, property) the OPEN state changes: the computed-style layer must leave those to the site's own state CSS
  const SP = ['color', 'background-color', 'border-top-color', 'border-bottom-color', 'box-shadow', 'font-weight', 'font-size', 'opacity', 'padding-top', 'padding-bottom', 'display', 'text-decoration-line'];
  const shot = () => Object.fromEntries(els(closed).map((e) => { const cs = getComputedStyle(e); return [e.getAttribute('data-cs'), Object.fromEntries(SP.map((k) => [k, cs.getPropertyValue(k)]))]; }));
  const sBefore = shot();
  const btn = closed.matches('[aria-expanded]') ? closed : closed.querySelector('[aria-expanded]');
  btn.click(); await wait(700);
  const after = snap(closed); const sAfter = shot();
  const openState = {}; for (const id of Object.keys(sBefore)) for (const k of SP) if (sAfter[id] && sBefore[id][k] !== sAfter[id][k]) (openState[id] ||= []).push(k);
  const d = [];
  before.forEach((b, i) => {
    const a = after[i]; const add = a.c.filter((x) => !b.c.includes(x)); const rem = b.c.filter((x) => !a.c.includes(x));
    const rec = { i, a: add, r: rem };
    if (b.a !== a.a && b.a != null) rec.x = 1;
    if (b.s !== a.s) { const hz = /^height:\s*0(px)?;?$/.test(b.s.trim()); const ho = /^height:\s*[\d.]+px;?$/.test(a.s.trim()); if (hz && ho) rec.h = 1; else rec.s = [b.s, a.s]; }
    const names = new Set([...Object.keys(b.t), ...Object.keys(a.t)]); const t = {}; names.forEach((n) => { if (b.t[n] !== a.t[n]) t[n] = [b.t[n] ?? null, a.t[n] ?? null]; }); if (Object.keys(t).length) rec.t = t;
    if (add.length || rem.length || rec.x || rec.h || rec.s || rec.t) d.push(rec);
  });
  const opened = state(closed) === 'true';
  btn.click(); await wait(700);
  // single-open? open one item, then another; did the first close?
  let single = false;
  const second = items.find((it) => it !== closed && state(it) === 'false');
  if (second) {
    const b2 = second.matches('[aria-expanded]') ? second : second.querySelector('[aria-expanded]');
    btn.click(); await wait(500); b2.click(); await wait(700);
    single = state(closed) === 'false';
    if (state(closed) === 'true') btn.click(); if (state(second) === 'true') b2.click(); await wait(600);
  }
  const section = closed.closest('section') || container.parentElement || container;
  items.forEach((it) => it.setAttribute('data-cap-item', '')); container.setAttribute('data-cap-container', ''); closed.setAttribute('data-cap-closed', '');
  return { found: true, opened, single, diff: d, closedHtml, sectionHtml: section.outerHTML, rowPath: pathOf(closed), sectionPath: pathOf(section), itemCount: items.length, openState };
}

export async function verifyBlockInPage([a]) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => { try { return document.querySelector(s); } catch { return null; } };
  // the stored positional path can shift between widths (a mobile-only element changes a child index): fall back to the component's own tag + classes, and read the role paths relative to it
  // The stored positional path is trusted only while the element it finds is STILL this component (its own tag + classes, and its own original text). Hydration that runs earlier or later
  // (a busy machine, a slow CDN) shifts child indexes, and the same path then lands on another section of the page: a different padding, a different heading, a flaky "mismatch".
  const fits = (e) => e && (!a.hostFallback || e.matches(a.hostFallback)) && (!a.key || (e.textContent || '').replace(/\s+/g, ' ').includes(a.key));
  const byPath = q(a.host);
  const host = fits(byPath) ? byPath : ((a.hostFallback ? [...document.querySelectorAll(a.hostFallback)].find(fits) : null) || byPath || (a.hostFallback && q(a.hostFallback)));
  const moved = host !== byPath;
  const rel = (path) => { if (host && a.host && path.startsWith(a.host)) { const rest = path.slice(a.host.length).replace(/^\s*>\s*/, ''); try { return rest ? host.querySelector(`:scope > ${rest}`) : host; } catch { return null; } } return null; };
  const orig = (path) => (moved ? rel(path) : null) || q(path) || rel(path); // a host found by signature has its parts read relative to it, never by the stale absolute path
  if (!host) return { ok: false, error: 'the original component is not on the page' };
  // a scroll-reveal page shows (and hides again) its sections as they enter and leave the viewport: the original is measured while it is ON screen, as a visitor sees it
  host.scrollIntoView({ block: 'center' }); await wait(700);
  const PROPS = a.props;
  const walk = (o, c, name, out, deep) => {
    const so = getComputedStyle(o); const sc = getComputedStyle(c);
    for (const p of PROPS) if (so[p] !== sc[p] && out.length < 40) out.push({ part: name, prop: p, expected: so[p], actual: sc[p], tag: o.tagName.toLowerCase() });
    if (!deep) return;
    const ko = [...o.children]; const kc = [...c.children];
    if (ko.length !== kc.length) { out.push({ part: name, prop: 'structure', expected: ko.length, actual: kc.length }); return; }
    ko.forEach((k, i) => walk(k, kc[i], name, out, true));
  };
  const overflowBefore = document.documentElement.scrollWidth > innerWidth + 1;
  const wrap = document.createElement('div'); wrap.setAttribute('data-verify-block', '');
  host.insertAdjacentElement('afterend', wrap); wrap.innerHTML = a.html;
    try {
    const diffs = []; const missing = [];
    for (const [name, r] of Object.entries(a.roles)) {
      const o = orig(r.orig); const c = wrap.querySelector(`[data-vrole="${name}"]`);
      if (!c) { if (a.required.includes(name)) missing.push(name); continue; }
      if (!o) { missing.push(`original:${name}`); continue; }
      walk(o, c, name, diffs, r.deep);
    }
    const text = wrap.textContent;
    const absent = a.samples.filter((s) => !text.includes(s));
    const leaked = a.leaked.filter((s) => s.length >= 4 && text.includes(s));
    const overflow = !overflowBefore && document.documentElement.scrollWidth > innerWidth + 1;
    const out = { diffs: diffs.slice(0, 8), diffCount: diffs.length, missing, absentSamples: absent, leakedOriginal: leaked, overflow };
    if (a.accordion) {
      const origItem = q(a.roles.row.orig); const items = [...wrap.querySelectorAll('[data-seoai-acc-item]')]; const cloneItem = items[0];
      const trig = (it) => (it.matches('[aria-expanded]') ? it : it.querySelector('[aria-expanded]'));
      const h = (e) => e.getBoundingClientRect().height;
      const closedH = h(cloneItem); const oClosedH = h(origItem);
      trig(origItem).click(); trig(cloneItem).click(); await wait(800);
      const openDiffs = []; walk(origItem, cloneItem, 'row-open', openDiffs, true);
      out.opens = trig(cloneItem).getAttribute('aria-expanded') === 'true' && h(cloneItem) > closedH + 8 && h(origItem) > oClosedH + 8;
      out.openDiffs = openDiffs.slice(0, 8);
      trig(cloneItem).click(); await wait(800);
      out.closes = trig(cloneItem).getAttribute('aria-expanded') === 'false' && Math.abs(h(cloneItem) - closedH) <= 2;
      if (a.single && items.length > 1) { trig(items[0]).click(); await wait(400); trig(items[1]).click(); await wait(800); out.singleOpen = trig(items[0]).getAttribute('aria-expanded') === 'false'; }
      // leave the SITE'S OWN item as it was found: it was opened above, and a later comparison on this same page (the styled copy) would otherwise be made against an item that is still open
      if (trig(origItem).getAttribute('aria-expanded') === 'true') { trig(origItem).click(); await wait(800); }
      out.ok = !diffs.length && !openDiffs.length && !missing.length && !absent.length && !leaked.length && !overflow && out.opens && out.closes && (a.single ? out.singleOpen !== false : true);
    } else out.ok = !diffs.length && !missing.length && !absent.length && !leaked.length && !overflow;
    return out;
  } finally { wrap.remove(); }
}
/* eslint-enable no-undef */

const clean = (s) => String(s).replace(/\s+/g, ' ').trim();
const FAQ_HEADING = /faq|frequently asked|questions/i;

/** Pure. The FAQ candidate for a JS-driven accordion, from what captureAccordionInPage observed. Unsupported (with the reason) when the item cannot be filled. */
export function accordionCandidate(cap) {
  const bad = (reason) => ({ status: 'unsupported', kind: 'faq', reason });
  if (!cap?.found) return bad('accordion-not-observable');
  if (!cap.opened) return bad('accordion-did-not-open-on-click');
  const $ = cheerio.load(`<body>${cap.closedHtml}</body>`); const row = $('body').children().first();
  const trig = row.is('[aria-expanded]') ? row : row.find('[aria-expanded]').first();
  const text = (root) => { const out = []; const walk = (el) => $(el).contents().each((_, n) => { if (n.type === 'text') { if (clean(n.data)) out.push(n); } else if (n.type === 'tag' && !/^(script|style|svg)$/.test(n.name)) walk(n); }); walk(root); return out; };
  // a glyph with no letter or digit (+, −, ×, ›, ▾) is the site's icon, static in every item: never the question
  const content = (nodes) => nodes.filter((n) => /[\p{L}\p{N}]/u.test(n.data));
  const qNodes = content(text(trig)); const all = content(text(row));
  const aNodes = all.filter((n) => !qNodes.includes(n));
  if (qNodes.length !== 1) return bad(`unfillable-question: ${qNodes.length} text parts in the trigger`);
  if (aNodes.length !== 1) return bad(`unfillable-answer: ${aNodes.length} text parts in the panel`);
  const originalTexts = [clean(qNodes[0].data), clean(aNodes[0].data)];
  $(qNodes[0]).replaceWith('{{QUESTION}}'); $(aNodes[0]).replaceWith('{{ANSWER}}');
  const ids = {}; [row, ...row.find('[id]').toArray().map((e) => $(e))].forEach((e) => { const el = e[0] || e; const id = $(el).attr('id'); if (id) { ids[id] = `${id}-{{N}}`; $(el).attr('id', ids[id]); } });
  row.find('[aria-controls], [aria-labelledby]').addBack().each((_, el) => { for (const k of ['aria-controls', 'aria-labelledby']) { const v = $(el).attr(k); if (v && ids[v]) $(el).attr(k, ids[v]); } });
  trig.attr('aria-expanded', 'false'); row.attr('data-seoai-acc-item', ''); row.attr('data-vrole', 'row');
  const rowHtml = $.html(row);

  const $w = cheerio.load(`<body>${cap.sectionHtml}</body>`); const root = $w('body').children().first();
  $w('script, style, noscript').remove(); markDecorative($w, root[0]);
  const items = root.find('[data-cap-item]'); const container = root.is('[data-cap-container]') ? root : root.find('[data-cap-container]').first(); // the items may sit directly in the section: the root is then the container
  items.each((i, el) => { if (i === 0) $w(el).replaceWith('{{ROWS}}'); else $w(el).remove(); });
  if (!container.length) return bad('container-not-found');
  container.attr('data-seoai-acc', '{{ACC}}'); container.attr('onclick', '{{ONCLICK}}'); root.attr('data-vrole', 'root');
  root.find('*').toArray().reverse().forEach((el) => { // other client text goes; a FAQ-ish heading stays (as in the static FAQ exemplar)
    if (!el.parent) return; const own = $w(el).contents().toArray().filter((n) => n.type === 'text' && clean(n.data)); if (!own.length) return;
    if (/^h[1-6]$/.test(el.name) && FAQ_HEADING.test($w(el).text())) return;
    const mine = own.filter((n) => !/\{\{[A-Z]+\}\}/.test(n.data)); if (!mine.length) return;
    const holdsSlot = $w(el).contents().toArray().some((n) => n.type === 'text' && /\{\{[A-Z]+\}\}/.test(n.data));
    if (!$w(el).children().length && !holdsSlot) { const up = el.parent; $w(el).remove(); pruneEmptied($w, up, root[0]); } else mine.forEach((n) => $w(n).remove());
  });
  pruneDecorOnly($w, root[0], []);
  const wrapper = $w.html(root).replace(/ data-cap-[a-z]+(=""|(?= |>))/g, '');
  const roles = { root: { orig: cap.sectionPath, deep: false }, row: { orig: cap.rowPath, deep: true } };
  return {
    status: 'candidate', kind: 'faq', source: 'js-accordion', wrapper, row: rowHtml, roles, host: cap.sectionPath,
    behaviour: { d: cap.diff, single: Boolean(cap.single) }, sample: { originalTexts }, siblings: cap.itemCount, state: cap.openState || {},
  };
}
