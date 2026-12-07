// NATIVE COMPUTED-STYLE CAPTURE. A client's own component normally gets its look from CSS that lives OUTSIDE it (a band's colour, ".prose p" rules, a parent's font).
// Delivered into another template of the same site that context is gone or different, so the copy looks wrong (white text on a light page, a different heading size).
//
//   tagElementsInPage      before the page HTML is read: every body element gets data-cs="<n>", so each surviving element of a candidate can be found again in the live page
//   captureStylesInPage    after detection, at ONE viewport: the computed style of those elements (only what differs from the browser default / the parent for inherited ones)
//   applyStyles (pure)     desktop capture + the mobile difference -> a <style> layer scoped to the component's own elements, and data-cs replaced by data-seoai-c
//   sandboxVerifyInPage    the styled copy is rendered in an EMPTY document (no stylesheet at all) and compared with the original, part by part: proof that it is self-contained
//
// Layout containers keep their own class rules (grid tracks are converted to a column count, never to pixel widths); widths, heights, opacity, transform, transitions and
// side margins are never baked in (they belong to the page the block lands in); properties an accordion/hover state changes are left to the site's own state CSS.
// The layer's selector is [data-seoai-c="x"][data-seoai-c] (specificity 0,2,0): it beats a template's type/descendant rules, and yields to :hover/:focus/state rules written for
// the component. Nothing here copies another client: every value is read from THIS client's own element.
import * as cheerio from 'cheerio';

const INHERITED = new Set(['color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-transform', 'text-align']);
export const MOBILE_MAX = 767; // the breakpoint the mobile difference is emitted at (captured at 390, desktop at 1440; nothing is measured in between)

/* eslint-disable no-undef */
export function tagElementsInPage() {
  let n = 0; document.querySelectorAll('body *').forEach((e) => e.setAttribute('data-cs', String(n++)));
  return n;
}

/** Runs IN THE PAGE. ids -> { tag, p: { cssProp: value } } for the given data-cs ids at the current viewport. */
export function captureStylesInPage(ids) {
  const INH = ['color', 'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'text-transform', 'text-align'];
  const SIDES = ['top', 'right', 'bottom', 'left']; const CORN = ['top-left', 'top-right', 'bottom-right', 'bottom-left'];
  const NON = ['background-color', 'box-shadow', 'text-decoration-line', 'display', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'row-gap', 'column-gap', 'opacity', 'list-style-type', 'object-fit',
    ...SIDES.flatMap((s) => [`border-${s}-width`, `border-${s}-style`, `border-${s}-color`, `padding-${s}`]), ...CORN.map((c) => `border-${c}-radius`), 'margin-top', 'margin-bottom'];
  const LEAK = /^(border-(top|right|bottom|left)-width|border-(top|bottom)-(left|right)-radius|box-shadow|background-color)$/;
  const ifr = document.createElement('iframe'); ifr.style.cssText = 'position:absolute;left:-9999px;width:800px;height:100px;visibility:hidden'; document.body.appendChild(ifr);
  const udoc = ifr.contentDocument; const ua = {};
  const uaOf = (tag) => { if (!ua[tag]) { const e = udoc.createElement(tag); if (tag === 'a') e.setAttribute('href', '#'); udoc.body.appendChild(e); ua[tag] = udoc.defaultView.getComputedStyle(e); } return ua[tag]; };
  const out = {}; const set = new Set(ids.map(String)); const anchors = new Set();
  try {
    for (const id of set) {
      const el = document.querySelector(`[data-cs="${id}"]`); if (!el) continue;
      const cs = getComputedStyle(el); const tag = el.tagName.toLowerCase(); const d = uaOf(['svg', 'path'].includes(tag) ? 'span' : tag); const p = {};
      const uaTouched = /^(h[1-6]|a|b|strong|em|i|th|small|code|pre|button|input|select|textarea|table|summary|label|legend|caption|sub|sup|mark|dt|address)$/.test(tag);
      const par = el.parentElement; const pcs = par ? getComputedStyle(par) : null; const root = !par || !set.has(par.getAttribute('data-cs'));
      for (const k of INH) { const v = cs.getPropertyValue(k); if (v && (root || !pcs || v !== pcs.getPropertyValue(k) || uaTouched || k === 'color')) p[k] = v; } // elements the browser itself styles (headings, links, th, buttons...) always state their text properties (and every element states its colour: a destination template's own `p {color}` rule would otherwise beat inheritance, e.g. dark text on a teal band): the UA value is not the parent's
      for (const k of NON) {
        // A value the browser would give anyway is normally left out, but these are the ones a DESTINATION template's own rules reach ("section { border-radius: 12px }",
        // ".prose div { box-shadow }"): left unstated, the copy inherits the destination's value instead of the original's none. They are always stated.
        let v = cs.getPropertyValue(k); if (!v || (v === d.getPropertyValue(k) && !LEAK.test(k))) continue;
        if (k === 'display' && v === 'none') continue;
        if (k === 'opacity' && (parseFloat(v) <= 0.05 || parseFloat(v) >= 1)) continue; // 0 is a reveal/hidden state, never a design; a muted 0.7 is
        if (k === 'opacity' && (el.closest('[data-reveal], [data-reveal-stagger]') || el.getAnimations?.().some((a) => a.playState === 'running'))) continue; // a running transition/animation is the signal whatever starts it; the attribute covers a reveal not yet started // captured mid-fade (0.08 on Zunkiree's FAQ heading), so any value there is animation state
        if (/^border-.*-(style|color)$/.test(k) && parseFloat(cs.getPropertyValue(k.replace(/-(style|color)$/, '-width'))) === 0) continue;
        p[k] = v;
      }
      // Stacking: a decorative backdrop (absolute, fills its parent) and the positioned content that sits above it. Without this the backdrop collapses to 0px and its colour
      // (e.g. a teal band behind white text) never paints. Emitted as inset:0, never as widths/heights.
      if (cs.position === 'absolute' && par && cs.backgroundColor !== 'rgba(0, 0, 0, 0)') {
        const r = el.getBoundingClientRect(); const q = par.getBoundingClientRect();
        if (q.width && Math.abs(r.width - q.width) <= 1 && Math.abs(r.height - q.height) <= 1) { p.position = 'absolute'; p.inset = '0'; anchors.add(par.getAttribute('data-cs')); }
      } else if (cs.position === 'relative' && cs.zIndex !== 'auto') p.position = 'relative';
      if (p.position && cs.zIndex !== 'auto') p['z-index'] = cs.zIndex;
      const bi = cs.backgroundImage; if (bi !== 'none' && /^(linear|radial)-gradient\(/.test(bi) && !/url\(/.test(bi)) p['background-image'] = bi;
      if (cs.maxWidth !== 'none' && !/%$/.test(cs.maxWidth)) p['max-width'] = cs.maxWidth;
      if (/grid/.test(cs.display)) {
        // Equal tracks are kept as a track WIDTH, not a count: the copy then shows as many columns as fit the destination's column, never the original's wider-section count squeezed
        // into a narrower article column (4 cards of 93px text). The original's own width gives the original's count; a narrower column gives fewer, down to one.
        const tracks = cs.gridTemplateColumns.split(/\s+/).filter((x) => /px|fr|%/.test(x)); const n = tracks.length; const ws = tracks.map(parseFloat);
        if (n > 1 && tracks.every((x) => /px$/.test(x)) && ws.every((w) => Math.abs(w - ws[0]) <= ws[0] * 0.05 + 1) && ws[0] >= 120) p['grid-template-columns'] = `repeat(auto-fill,minmax(min(100%,${Math.floor(ws[0]) - 1}px),1fr))`;
        else if (n) p['grid-template-columns'] = `repeat(${n},minmax(0,1fr))`;
      }
      if (/^(img|svg|video|picture)$/.test(tag)) { p['max-width'] = '100%'; if (tag === 'img') p.height = 'auto'; }
      out[id] = { tag, p };
    }
  } finally { ifr.remove(); }
  for (const a of anchors) if (out[a] && !out[a].p.position) out[a].p.position = 'relative'; // the backdrop's containing block
  return out;
}

/** Runs IN THE PAGE. Which (id, prop) an accordion's OPEN state changes, so the style layer leaves those to the site's own state CSS. */
export function styleSnapshotInPage(rootSel) {
  const props = ['color', 'background-color', 'border-top-color', 'border-bottom-color', 'box-shadow', 'font-weight', 'font-size', 'opacity', 'padding-top', 'padding-bottom', 'display', 'text-decoration-line'];
  const r = document.querySelector(rootSel); if (!r) return null;
  const o = {}; for (const e of [r, ...r.querySelectorAll('*')]) { const cs = getComputedStyle(e); o[e.getAttribute('data-cs')] = Object.fromEntries(props.map((k) => [k, cs.getPropertyValue(k)])); }
  return o;
}
/* eslint-enable no-undef */

const FORBID = /^(width|height|min-height|transform|transition|animation|overflow)$/;

/** Pure. { id: [prop,...] } where two snapshots differ. */
export function stateProps(before, after) {
  const out = {}; if (!before || !after) return out;
  for (const id of Object.keys(before)) for (const k of Object.keys(before[id])) if (after[id] && before[id][k] !== after[id][k]) (out[id] ||= []).push(k);
  return out;
}

const idsOf = (html) => [...String(html || '').matchAll(/data-cs="(\d+)"/g)].map((m) => m[1]);
const strip = (html) => (html == null ? html : String(html).replace(/ data-cs="\d+"/g, ''));

/**
 * Pure. The candidate with its computed styles applied. `styles` = { desktop, mobile } captures (captureStylesInPage); `state` = stateProps (never baked).
 * Returns { styled, plain }: both free of data-cs. `plain` is today's candidate; `styled` carries the style layer (null when nothing was captured).
 */
export function applyStyles(cand, kind, styles, state = {}) {
  const plain = { ...cand, wrapper: strip(cand.wrapper), row: strip(cand.row), ...(cand.cells ? { cells: { head: cand.cells.head.map(strip), body: cand.cells.body.map(strip) } } : {}) };
  const d = styles?.desktop; if (!d || !Object.keys(d).length) return { styled: null, plain };
  const m = styles.mobile || {};
  const rules = [];
  const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map((c) => `border-${c}-radius`);
  const css = (obj) => {
    const o = { ...obj };
    if (CORNERS.every((k) => k in o && o[k] === o[CORNERS[0]])) { o['border-radius'] = o[CORNERS[0]]; CORNERS.forEach((k) => delete o[k]); } // four equal corners are one declaration
    return Object.entries(o).filter(([k]) => !FORBID.test(k)).map(([k, v]) => `${k}:${String(v).replace(/[;{}<>"]/g, '')}`).join(';');
  };
  const ruleFor = (id) => {
    const dd = d[id]; if (!dd) return null;
    const skip = new Set(state[id] || []);
    const base = Object.fromEntries(Object.entries(dd.p).filter(([k]) => !skip.has(k)));
    const mm = m[id] && m[id].tag === dd.tag ? m[id].p : null;
    const delta = mm ? Object.fromEntries(Object.entries(mm).filter(([k, v]) => !skip.has(k) && base[k] !== v)) : {};
    // The capture leaves out an inherited text property that equals its parent's. A property stated on desktop but absent at mobile therefore means "the parent's value at mobile":
    // without this the desktop value (a 17px question that is 16px on a phone) would stay on the phone.
    if (mm) for (const k of Object.keys(base)) if (INHERITED.has(k) && !(k in mm) && !skip.has(k)) delta[k] = 'inherit';
    const sel = `[data-seoai-c="${kind}-${id}"][data-seoai-c]`;
    if (css(base)) rules.push(`${sel}{${css(base)}}`);
    if (css(delta)) rules.push(`@media(max-width:${MOBILE_MAX}px){${sel}{${css(delta)}}}`);
    return true;
  };
  const mark = (html) => {
    if (html == null) return html;
    const $ = cheerio.load(String(html), { _useHtmlParser2: true }, false);
    $('[data-cs]').each((_, el) => { const id = $(el).attr('data-cs'); $(el).removeAttr('data-cs'); if (ruleFor(id)) $(el).attr('data-seoai-c', `${kind}-${id}`); });
    return $.html().replace(/<\/(img|br|hr|input|source|meta|link|col|area|base|wbr|embed|track|param)>/gi, '');
  };
  const seen = new Set();
  const wrapper = mark(cand.wrapper); const row = mark(cand.row);
  const cells = cand.cells ? { head: cand.cells.head.map(mark), body: cand.cells.body.map(mark) } : null;
  const uniq = rules.filter((r) => !seen.has(r) && seen.add(r));
  if (!uniq.length) return { styled: null, plain };
  return { styled: { ...cand, wrapper: `${wrapper}<style>${uniq.join('')}</style>`, row, ...(cells ? { cells } : {}), styleLayer: true, openState: state }, plain };
}

export const candidateIds = (cand) => [...new Set([cand.wrapper, cand.row, ...(cand.cells ? [...cand.cells.head, ...cand.cells.body] : [])].flatMap(idsOf))];

/** Runs IN THE PAGE. Renders `a.html` in an EMPTY document at the page's width and compares each role part with the original: the styled copy must look the same with no stylesheet. */
export async function sandboxVerifyInPage([a]) {
  const q = (s) => { try { return document.querySelector(s); } catch { return null; } };
  // The stored positional path is trusted only while the element it finds is STILL this component (its own tag + classes, and its own original text). Hydration that runs earlier or later
  // (a busy machine, a slow CDN) shifts child indexes, and the same path then lands on another section of the page: a different padding, a different heading, a flaky "mismatch".
  const fits = (e) => e && (!a.hostFallback || e.matches(a.hostFallback)) && (!a.key || (e.textContent || '').replace(/\s+/g, ' ').includes(a.key));
  const byPath = q(a.host);
  const host = fits(byPath) ? byPath : ((a.hostFallback ? [...document.querySelectorAll(a.hostFallback)].find(fits) : null) || byPath || (a.hostFallback && q(a.hostFallback)));
  const moved = host !== byPath;
  if (!host) return { ok: false, error: 'host-missing' };
  host.scrollIntoView({ block: 'center' }); await new Promise((r) => setTimeout(r, 700)); // measured while on screen: a scroll-reveal page hides sections that have left the viewport
  const rel = (path) => (a.host && path.startsWith(a.host) ? (() => { const rest = path.slice(a.host.length).replace(/^\s*>\s*/, ''); try { return rest ? host.querySelector(`:scope > ${rest}`) : host; } catch { return null; } })() : null);
  const orig = (path) => (moved ? rel(path) : null) || q(path) || rel(path);
  const ifr = document.createElement('iframe'); ifr.style.cssText = `position:absolute;left:0;top:0;border:0;width:${innerWidth}px;height:400px;visibility:hidden`; document.body.appendChild(ifr);
  try {
    const doc = ifr.contentDocument; doc.open(); doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>'); doc.close();
    const w = doc.createElement('div'); w.style.width = `${Math.round(host.getBoundingClientRect().width)}px`; doc.body.appendChild(w); w.innerHTML = a.html;
    const diffs = [];
    for (const [name, r] of Object.entries(a.roles)) {
      const o = orig(r.orig); const c = w.querySelector(`[data-vrole="${name}"]`); if (!o || !c) continue;
      const walk = (x, y, deep) => {
        const sx = getComputedStyle(x); const sy = ifr.contentWindow.getComputedStyle(y);
        const kebab = (p) => p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`); const st = (a.state || {})[x.getAttribute('data-cs')] || [];
        for (const p of a.props) if (sx[p] !== sy[p] && !(p === 'opacity' && sx[p] === '0') && diffs.length < 40 && !st.includes(kebab(p)) && !(/^border(Top|Bottom)(Style|Color)$/.test(p) && parseFloat(sx[p.replace(/(Style|Color)$/, 'Width')]) === 0)) diffs.push({ part: name, prop: p, expected: sx[p], actual: sy[p], tag: x.tagName.toLowerCase(), id: x.getAttribute('data-cs') });
        if (!deep) return; const kx = [...x.children]; const ky = [...y.children]; if (kx.length !== ky.length) return; kx.forEach((k, i) => walk(k, ky[i], true));
      };
      walk(o, c, r.deep);
    }
    return { ok: !diffs.length, diffCount: diffs.length, diffs: diffs.slice(0, 8) };
  } finally { ifr.remove(); }
}
