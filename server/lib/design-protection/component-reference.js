// COMPONENT REFERENCE: a project's own components, taken from its live pages, VERIFIED in a real browser before anything may be generated from them.
//
//   candidate (pure, from the rendered page)  ->  verify in the page at 1440 + 390 (in-page)  ->  record { status, reason, markup, evidence }  ->  generators use only 'verified' + fresh
//
// Never guessed: a component that cannot be cloned safely is recorded as 'unsupported' with the reason; one whose clone does not behave or look like the original is
// 'failed-verification'. The reader (usableComponent) treats stale (age, or the site's design fingerprint changed since capture) as not usable, so a redesign never
// serves old markup. FAQ accordions (static <details>) are the first kind; other kinds add a candidate builder and a verifier here and nothing else.
import * as cheerio from 'cheerio';
import { nativeFaqTemplate, CHROME } from '../../implementers/lib/native-faq-exemplar.js';
import { detectGroups, detectTable, detectSections, sanitizeHtml } from './component-detect.js';
import { renderComponent, verificationContent } from './component-render.js';
import { findMergeValueIssues, describeIssues } from '../../generators/lib/output-guard.js';
import { measureInsertedBlockInPage } from './tokens.js';
import { measurePixelContrast } from './pixel-contrast.js';
import { sandboxVerifyInPage } from './component-style.js';
import { captureAccordionInPage, verifyBlockInPage, accordionCandidate, STYLE_PROPS } from './component-verify.js';

export const COMPONENT_KINDS = ['faq', 'cards', 'related-links', 'table', 'cta', 'content-section'];
const REQUIRED = { faq: ['row', 'root'], cards: ['row', 'root'], 'related-links': ['row', 'root'], table: ['table', 'tr', 'cell0', 'cell1', 'head0', 'head1'], cta: ['root', 'heading', 'text', 'link'], 'content-section': ['root', 'heading', 'para'] };

export const COMPONENT_MAX_AGE_DAYS = () => Number(process.env.DESIGN_BASELINE_MAX_AGE_DAYS) || 30;
export const VERIFY_SAMPLE = { question: 'Verification question for the design check?', answer: 'Verification answer text that is long enough to wrap onto a second line so size, colour and spacing can be compared.' };

/** Pure. A selector for the component's own root (tag + id, or tag + its first classes): the fallback locator when the stored positional path does not exist at another width. */
export function hostFallbackSelector(wrapper) {
  try {
    const $ = cheerio.load(String(wrapper || ''), null, false); const el = $.root().children().first(); if (!el.length) return null;
    const id = el.attr('id'); if (id && /^[A-Za-z][\w-]*$/.test(id)) return `${el[0].name}#${id}`;
    const cls = (el.attr('class') || '').split(/\s+/).filter((c) => /^[A-Za-z_][\w-]*$/.test(c)).slice(0, 3);
    return cls.length ? `${el[0].name}.${cls.join('.')}` : null;
  } catch { return null; }
}

/** Pure. { status:'candidate', kind, source, wrapper, row } or { status:'unsupported', reason } for the page's FAQ accordion. Never throws. */
export function buildFaqCandidate(pageHtml) {
  const t = nativeFaqTemplate(pageHtml);
  if (t) return { status: 'candidate', kind: 'faq', source: t.source, wrapper: t.wrapper, row: t.row };
  let $;
  try { $ = cheerio.load(String(pageHtml || '').replace(/<!--\s*SEOAI:[A-Z0-9_]+:START\s*-->[\s\S]*?<!--\s*SEOAI:[A-Z0-9_]+:END\s*-->/g, ''), null, false); } catch { return { status: 'unsupported', reason: 'page-unreadable' }; }
  const jsDriven = $('[aria-expanded]').filter((_, el) => !$(el).closest(CHROME).length && /\?\s*$/.test($(el).text().trim())).length;
  if (jsDriven) return { status: 'unsupported', reason: 'js-driven-accordion' };
  return { status: 'unsupported', reason: 'no-faq-accordion-on-page' };
}

/** All components of a rendered page as candidates (or unsupported with the reason). `page` is needed only to observe a JS-driven accordion. Never throws. */
export async function discoverComponents(html, page = null) {
  const out = {};
  out.faq = buildFaqCandidate(html);
  if (out.faq.status !== 'candidate' && out.faq.reason === 'js-driven-accordion' && page) out.faq = accordionCandidate(await page.evaluate(captureAccordionInPage).catch(() => null));
  const g = detectGroups(html); const s = detectSections(html);
  for (const k of ['cards', 'related-links']) out[k] = g.found[k] || { status: 'unsupported', kind: k, reason: g.reasons[k] || 'none-on-page' };
  out.table = detectTable(html);
  for (const k of ['cta', 'content-section']) out[k] = s.found[k] || { status: 'unsupported', kind: k, reason: s.reasons[k] || 'none-on-page' };
  for (const c of Object.values(out)) if (c.status === 'candidate' && c.source !== 'page-native-details') { c.wrapper = sanitizeHtml(c.wrapper); c.row = sanitizeHtml(c.row); if (c.cells) c.cells = { head: c.cells.head.map(sanitizeHtml), body: c.cells.body.map(sanitizeHtml) }; }
  return out;
}

const textsOf = (kind, content, rec) => {
  const t = [];
  const add = (v) => { if (typeof v === 'string' && v) t.push(v); };
  if (rec.wrapper.includes('{{HEADING}}')) add(content.heading);
  for (const i of content.items || []) { add(i.title); if ((rec.row || '').includes('{{TEXT}}')) add(i.text); add(i.question); add(i.answer); }
  (content.headers || []).forEach(add); (content.rows || []).flat().forEach(add);
  add(content.text); if (rec.wrapper.includes('{{LINK_TEXT}}')) add(content.linkText); (content.paragraphs || []).forEach(add);
  return t;
};

/** Runs IN THE PAGE. Scrolls the whole page once so scroll-reveal animations finish: a component captured mid-reveal would carry opacity 0 / an offset transform as if it were its design. */
export async function settlePageInPage() {
  for (let y = 0; y < document.body.scrollHeight; y += 500) { window.scrollTo(0, y); await new Promise((r) => setTimeout(r, 100)); } // eslint-disable-line no-undef
  window.scrollTo(0, 0); await new Promise((r) => setTimeout(r, 600)); // eslint-disable-line no-undef
}

/** The ORIGINAL component measured with the very function the gate measures a generated block with (tokens.js measureInsertedBlockInPage), at the page's current viewport. */
async function measureOriginal(page, cand) {
  try {
    const marked = await page.evaluate(([host, fb, viaDetails, key]) => {
      // a <details> FAQ is found from its own accordion item, then up to the element shaped like the wrapper root: the root's tag+classes alone can match another section first
      // (Zennly's hero shares the FAQ section's utility classes, so its h1 was being measured as the FAQ's heading)
      const fromDetails = () => { const d = [...document.querySelectorAll('details')].find((x) => /\?/.test(x.textContent) && !x.closest('header, nav, footer, aside')); if (!d) return null; let r = null; if (fb) { try { r = d.closest(fb); } catch { r = null; } } return r || d.closest('section') || d.parentElement; };
      // the stored path is trusted only while it still finds THIS component (its signature and original text); see verifyBlockInPage
      const fits = (e) => e && (!fb || e.matches(fb)) && (!key || (e.textContent || '').replace(/\s+/g, ' ').includes(key));
      const byPath = host ? (() => { try { return document.querySelector(host); } catch { return null; } })() : null;
      const el = (viaDetails && fromDetails()) || (fits(byPath) ? byPath : ((fb ? [...document.querySelectorAll(fb)].find(fits) : null) || byPath || (fb && document.querySelector(fb)))) || fromDetails();
      if (!el) return null; el.setAttribute('data-dp-block', '1'); return [...el.classList];
    }, [cand.host || null, hostFallbackSelector(cand.wrapper), cand.source === 'page-native-details', cand.sample?.originalTexts?.[0] || null]);
    if (!marked) return null;
    // The coloured band (section) the original sits on: the page paints it, not the component, so a clone placed on another page would lose it (white text on a white page).
    // Colour and gradient are taken from the client's own section; an image background or no reliable paint is left out (the gate then judges the result as it is).
    const band = await page.evaluate(() => {
      const el = document.querySelector('[data-dp-block]'); if (!el) return null;
      const rgba = (v) => (String(v).match(/[\d.]+/g) || []).map(Number);
      const paint = (e) => { const cs = getComputedStyle(e); const c = rgba(cs.backgroundColor); return { has: c.length >= 3 && (c.length < 4 || c[3] > 0.5), color: cs.backgroundColor, img: cs.backgroundImage !== 'none' ? cs.backgroundImage : null }; };
      let pageBg = 'rgb(255, 255, 255)'; for (let e = document.body; e; e = e.parentElement) { const p = paint(e); if (p.has) { pageBg = p.color; break; } }
      const pad = (e) => { const cs = getComputedStyle(e); return e === el ? { padTop: 0, padBottom: 0 } : { padTop: parseFloat(cs.paddingTop) || 0, padBottom: parseFloat(cs.paddingBottom) || 0 }; };
      const clean = (c) => String(c || '').split(/\s+/).filter((x) => /^[\w:.\/\[\]%#-]+$/.test(x)).join(' ');
      // The backdrop can also be the PAGE's own (a dark theme set on <body>: MOBILISE's services page, white text on #0d0d0d). Such a component reads only on that backdrop, so
      // it carries it: delivered into a white blog template it would otherwise be white on white (contrast 1). A component that reads on white as well needs nothing.
      const lum = (c) => { const v = rgba(c).slice(0, 3).map((x) => { const y = x / 255; return y <= 0.03928 ? y / 12.92 : ((y + 0.055) / 1.055) ** 2.4; }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
      const ratio = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((m, n) => n - m); return (hi + 0.05) / (lo + 0.05); };
      const pageBackdrop = () => { const t = getComputedStyle(el).color; return ratio(t, 'rgb(255, 255, 255)') < 4.5 && ratio(t, pageBg) >= 4.5 ? { bg: pageBg, image: null, color: getComputedStyle(document.body).color, padTop: 0, padBottom: 0, tag: 'div', cls: '', mids: [], fromPage: true } : null; };
      for (let e = el; e && e !== document.body; e = e.parentElement) {
        const p = paint(e); const cs = getComputedStyle(e);
        // a picture behind the component cannot be carried; when the component's text only reads on it (light text), a copy would be unreadable on a plain page: flagged, never shipped
        if (p.img && !(/^(linear|radial)-gradient\(/.test(p.img) && !/url\(/.test(p.img))) return { unsupported: 'image', needsBackdrop: ratio(getComputedStyle(el).color, 'rgb(255, 255, 255)') < 4.5 };
        if (!p.img && !(p.has && p.color !== pageBg)) { if (p.has) return pageBackdrop(); continue; }
        // the ancestors between the component and its band keep their classes (descendant CSS such as ".band a { color:#fff }" lives on them)
        const mids = []; if (e !== el) for (let m = el.parentElement; m && m !== e; m = m.parentElement) mids.unshift({ tag: m.tagName.toLowerCase(), cls: clean(m.getAttribute('class')) });
        return { bg: p.has ? p.color : null, image: p.img, color: cs.color, ...pad(e), tag: e.tagName.toLowerCase(), cls: e === el ? '' : clean(e.getAttribute('class')), mids };
      }
      return pageBackdrop();
    }).catch(() => null);
    const m = await page.evaluate(measureInsertedBlockInPage);
    // text over a picture or gradient: the original's contrast from rendered pixels too, so it is comparable with the block's
    if (m?.found && m.pixelProbes) { const pc = await measurePixelContrast(page); if (pc != null) m.contrast = m.contrast == null ? pc : Math.min(m.contrast, pc); }
    // measureInsertedBlockInPage lists the radii of the elements BELOW the marked one; a generated block's root is below its wrapper, so the original's own root radius (Zennly's
    // CTA section: 4.4vw, 63px at 1440 and 32px at 390) must be counted too, or the faithful copy is flagged for the very radius the original has.
    if (m?.found) { const rootR = await page.evaluate(() => { const e = document.querySelector('[data-dp-block]'); return e ? Math.round(parseFloat(getComputedStyle(e).borderTopLeftRadius) || 0) : 0; }).catch(() => 0); if (rootR > 0 && !(m.radii || []).includes(rootR)) m.radii = [...(m.radii || []), rootR].sort((a, b) => a - b); }
    // A repeated-item component (cards, related links) is judged on its ITEMS: the clone keeps the original's row but not its eyebrow, intro heading or "view all" link,
    // so the first heading / link / paragraph of the whole original root is not what the clone's first ones are. Measure those from the first item itself.
    if (m?.found && cand.roles?.row?.orig) {
      const rowStyle = await page.evaluate((rowPath) => {
        const row = document.querySelector(rowPath); if (!row) return null;
        const px = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
        const sty = (el) => { const cs = getComputedStyle(el); const fs = px(cs.fontSize); const lh = cs.lineHeight === 'normal' ? fs * 1.2 : px(cs.lineHeight); return { family: String(cs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim().toLowerCase(), fontSize: fs, fontWeight: String(cs.fontWeight), color: cs.color, lineHeightRatio: fs ? Math.round((lh / fs) * 100) / 100 : 0 }; };
        const headings = {}; for (const l of [1, 2, 3, 4, 5, 6]) { const h = row.querySelector(`h${l}`); if (h) headings[`h${l}`] = sty(h); }
        const a = row.matches('a[href]') ? row : row.querySelector('a[href]'); const p = row.querySelector('p, li, dd');
        return { headings, link: a ? sty(a) : null, text: p && (p.textContent || '').trim().length > 1 ? sty(p) : null };
      }, cand.roles.row.orig).catch(() => null);
      if (rowStyle) { m.headingList = [...Object.values(m.headings || {}), ...Object.values(rowStyle.headings || {})]; m.headings = { ...(m.headings || {}), ...rowStyle.headings }; if (rowStyle.link) m.link = rowStyle.link; if (rowStyle.text) m.text = rowStyle.text; }
    }
    // measureInsertedBlockInPage lists the classes BELOW the marked element; the original's own root (section.final-cta ...) is that element, so its classes are added here
    return m?.found ? { text: m.text, question: m.question, headings: m.headings, headingList: m.headingList || Object.values(m.headings || {}), link: m.link, radii: m.radii, contrast: m.contrast, band, classes: [...new Set([...(m.classes || []), ...marked, ...[band?.cls, ...(band?.mids || []).map((x) => x.cls)].filter(Boolean).flatMap((c) => c.split(/\s+/))])] } : null;
  } catch { return null; } finally { await page.evaluate(() => document.querySelectorAll('[data-dp-block]').forEach((e) => e.removeAttribute('data-dp-block'))).catch(() => {}); }
}

/** Renders the candidate with verification content, puts it next to its original in `page` at the page's current viewport and compares part by part. */
export async function verifyCandidateInPage(page, kind, cand) {
  const r = await verifyCore(page, kind, cand);
  if (r?.ok) r.style = await measureOriginal(page, cand);
  // Verified means the COPY holds up where it will be placed, not only next to its original: a component whose text needs a backdrop the copy cannot bring is not portable.
  if (r?.ok && r.style?.band?.needsBackdrop) return { ...r, ok: false, error: 'not portable: its light text reads only on a background image behind it, which a copy cannot carry' };
  return r;
}

/** A styled candidate (component-style.js applyStyles) must verify in the real page AND, with no stylesheet at all, look like the original: that is what makes it self-contained. */
export async function verifyStyledInPage(page, kind, styled) {
  const real = await verifyCandidateInPage(page, kind, styled);
  // a <details> FAQ has no role map: its self-contained proof is the same comparison (item, summary, answer, heading) made against the page's own accordion in an empty document
  if (real?.ok && !styled.roles && styled.source === 'page-native-details') {
    const r = renderComponent('faq', styled, { items: [{ question: VERIFY_SAMPLE.question, answer: VERIFY_SAMPLE.answer }] }, { probe: true });
    if (!r.ok) return { ...real, ok: false, error: `sandbox: ${r.reason}` };
    await page.evaluate(() => { const d = [...document.querySelectorAll('details')].find((x) => /\?/.test(x.textContent) && !x.closest('header, nav, footer, aside')); if (d) d.scrollIntoView({ block: 'center' }); }).catch(() => {}); await page.waitForTimeout(700);
    const sb = await page.evaluate(sandboxFaqDetailsInPage, [r.html, STYLE_PROPS]).catch((err) => ({ ok: false, error: err.message }));
    return sb.ok ? { ...real, sandbox: true } : { ...real, ok: false, sandbox: false, diffs: sb.diffs || [], error: sb.error || `self-contained check: ${sb.diffs?.[0] ? `${sb.diffs[0].part} ${sb.diffs[0].prop} ${sb.diffs[0].expected} -> ${sb.diffs[0].actual}` : 'differs'}` };
  }
  if (!real?.ok || !styled.roles) return real;
  const r = renderComponent(kind, styled, verificationContent(kind, styled), { probe: true });
  if (!r.ok) return { ...real, ok: false, error: `sandbox: ${r.reason}` };
  const sb = await page.evaluate(sandboxVerifyInPage, [{ html: r.html, roles: styled.roles, host: styled.host, hostFallback: hostFallbackSelector(styled.wrapper), key: styled.sample?.originalTexts?.[0] || null, props: STYLE_PROPS, state: styled.openState || {} }]).catch((err) => ({ ok: false, error: err.message }));
  return sb.ok ? { ...real, sandbox: true } : { ...real, ok: false, sandbox: false, diffs: sb.diffs || [], diffCount: sb.diffCount ?? 0, error: sb.error || `self-contained check: ${sb.diffs?.[0] ? `${sb.diffs[0].part} ${sb.diffs[0].prop} ${sb.diffs[0].expected} -> ${sb.diffs[0].actual}` : 'differs'}` };
}

async function verifyCore(page, kind, cand) {
  if (cand.source === 'page-native-details') {
    const r = renderComponent('faq', cand, { items: [{ question: VERIFY_SAMPLE.question, answer: VERIFY_SAMPLE.answer }] });
    const g = findMergeValueIssues({ faq: r.html }); if (g.length) return { ok: false, error: `output guard: ${describeIssues(g)}` };
    return page.evaluate(verifyFaqCloneInPage, [r.html, VERIFY_SAMPLE]).catch((err) => ({ ok: false, error: err.message }));
  }
  const content = verificationContent(kind, cand);
  const r = renderComponent(kind, cand, content, { probe: true });
  if (!r.ok) return { ok: false, error: `cannot render verification content: ${r.reason}` };
  // The EXISTING output guard judges what would really ship (no probe markers); a component the guard would refuse at generation time is not verified.
  const real = renderComponent(kind, cand, content); const g = findMergeValueIssues({ [kind]: real.html }); if (g.length) return { ok: false, error: `output guard: ${describeIssues(g)}` };
  return page.evaluate(verifyBlockInPage, [{ html: r.html, roles: cand.roles, host: cand.host, hostFallback: hostFallbackSelector(cand.wrapper), key: cand.sample?.originalTexts?.[0] || null, samples: textsOf(kind, content, cand), leaked: cand.sample?.originalTexts || [], required: REQUIRED[kind] || [], accordion: Boolean(cand.behaviour), single: Boolean(cand.behaviour?.single), props: STYLE_PROPS }]).catch((err) => ({ ok: false, error: err.message }));
}

/** Runs IN THE PAGE. Does the rendered component hold together in a column as wide as the TEMPLATE's body (not the wide section it was copied from)? The block is put in an off-screen
 *  box of that width, inside this page (its CSS applies), and any text of 40+ characters squeezed to fewer than 12 characters a line is reported: a "title | text" row built for a
 *  full-width section collapses to a 100px sliver in an article column, and every colour and size check still passes. */
export function fitInColumnInPage([html, width]) {
  const host = document.createElement('div'); host.style.cssText = `position:absolute;left:-99999px;top:0;width:${Math.round(width)}px;visibility:hidden`; document.body.appendChild(host);
  try {
    host.innerHTML = html;
    const squeezed = [];
    for (const el of host.querySelectorAll('p, h1, h2, h3, h4, h5, li, summary, td, th')) {
      if ([...el.children].some((c) => /^(P|H[1-6]|LI|DIV|UL|OL|TABLE|SECTION)$/.test(c.tagName))) continue; // leaf text blocks only
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim(); if (text.length < 40) continue;
      const cs = getComputedStyle(el); const fs = parseFloat(cs.fontSize) || 16; const lh = cs.lineHeight === 'normal' ? fs * 1.2 : parseFloat(cs.lineHeight) || fs * 1.2;
      const r = el.getBoundingClientRect(); if (!r.width || !r.height) continue;
      const lines = Math.max(1, Math.round(r.height / lh)); if (text.length / lines < 12) squeezed.push(`${el.tagName.toLowerCase()} ${Math.round(r.width)}px wide, ${text.length} characters on ${lines} lines`);
    }
    return { ok: !squeezed.length, squeezed: squeezed.slice(0, 3) };
  } finally { host.remove(); }
}

/** Runs IN THE PAGE. The styled <details> FAQ rendered in an EMPTY document at the page's width, compared with the page's own accordion item (computed style of every element) and its heading. */
export function sandboxFaqDetailsInPage([blockHtml, props]) {
  const CHROME_SEL = 'header, nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]';
  const orig = [...document.querySelectorAll('details')].find((d) => { const s = d.querySelector(':scope > summary'); return s && /\?/.test(s.textContent) && !d.closest(CHROME_SEL); });
  if (!orig) return { ok: false, error: 'the page has no original accordion item to compare with' };
  const section = orig.closest('section') || orig.parentElement;
  const ifr = document.createElement('iframe'); ifr.style.cssText = `position:absolute;left:0;top:0;border:0;width:${innerWidth}px;height:400px;visibility:hidden`; document.body.appendChild(ifr);
  try {
    const doc = ifr.contentDocument; doc.open(); doc.write('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>'); doc.close();
    const w = doc.createElement('div'); w.style.width = `${Math.round(section.getBoundingClientRect().width)}px`; doc.body.appendChild(w); w.innerHTML = blockHtml;
    const clone = w.querySelector('details'); if (!clone) return { ok: false, error: 'the clone has no accordion item' };
    clone.open = orig.open;
    const diffs = [];
    const walk = (x, y, part, deep) => {
      const sx = getComputedStyle(x); const sy = ifr.contentWindow.getComputedStyle(y);
      for (const p of props) if (sx[p] !== sy[p] && !(p === 'opacity' && sx[p] === '0') && !(/^border(Top|Right|Bottom|Left)(Style|Color)$/.test(p) && parseFloat(sx[p.replace(/(Style|Color)$/, 'Width')]) === 0) && diffs.length < 40 && !/^(width|height|inlineSize|blockSize|perspectiveOrigin|transformOrigin)$/.test(p)) diffs.push({ part, prop: p, expected: sx[p], actual: sy[p], tag: x.tagName.toLowerCase() });
      if (!deep) return; const kx = [...x.children]; const ky = [...y.children]; if (kx.length !== ky.length) return; kx.forEach((k, i) => walk(k, ky[i], part, true));
    };
    walk(orig, clone, 'item', true);
    const oh = section.querySelector('h1, h2, h3'); const ch = [...w.querySelectorAll('h1, h2, h3')].find((h) => !h.closest('details'));
    if (oh && ch && !oh.closest('details')) walk(oh, ch, 'heading', false);
    return { ok: !diffs.length, diffs: diffs.slice(0, 8) };
  } finally { ifr.remove(); }
}

/** Runs IN THE PAGE (page.evaluate). Puts the cloned FAQ after the page's own accordion, compares the clone with the original item, opens it, removes it. */
export function verifyFaqCloneInPage([blockHtml, sample]) {
  const CHROME_SEL = 'header, nav, footer, aside, [role="navigation"], [role="banner"], [role="contentinfo"]';
  const orig = [...document.querySelectorAll('details')].find((d) => { const s = d.querySelector(':scope > summary'); return s && /\?/.test(s.textContent) && !d.closest(CHROME_SEL); });
  if (!orig) return { ok: false, error: 'the page has no original accordion item to compare with' };
  const style = (el) => { const c = getComputedStyle(el); return { family: c.fontFamily, size: c.fontSize, weight: c.fontWeight, color: c.color, bg: c.backgroundColor, radius: c.borderTopLeftRadius, border: `${c.borderTopWidth} ${c.borderTopColor}`, padding: c.padding, display: c.display }; };
  const diff = (a, b, what) => Object.keys(a).filter((k) => a[k] !== b[k]).map((k) => ({ part: what, prop: k, expected: a[k], actual: b[k] }));
  const answerOf = (d) => [...d.children].find((c) => c.tagName !== 'SUMMARY');
  const overflowBefore = document.documentElement.scrollWidth > innerWidth + 1;
  const wrap = document.createElement('div'); wrap.setAttribute('data-verify-faq', '');
  (orig.closest('section') || orig.parentElement).insertAdjacentElement('afterend', wrap); wrap.innerHTML = blockHtml;
  try {
    const clone = wrap.querySelector('details');
    if (!clone) return { ok: false, error: 'the clone has no accordion item' };
    const oSum = orig.querySelector(':scope > summary'); const cSum = clone.querySelector(':scope > summary');
    const diffs = [...diff(style(orig), style(clone), 'item'), ...diff(style(oSum), style(cSum), 'summary'), ...diff(style(answerOf(orig)), style(answerOf(clone)), 'answer')];
    const questionOk = cSum.textContent.includes(sample.question) && !cSum.textContent.includes(oSum.textContent.replace(/[+−×▾▸]/g, '').trim().slice(0, 40));
    const iconsOk = oSum.children.length === cSum.children.length;
    const answerOk = answerOf(clone).textContent.includes(sample.answer);
    cSum.click();
    const opens = clone.open === true && answerOf(clone).getBoundingClientRect().height > 0;
    const overflow = !overflowBefore && document.documentElement.scrollWidth > innerWidth + 1;
    return { ok: !diffs.length && questionOk && iconsOk && answerOk && opens && !overflow, diffs: diffs.slice(0, 8), questionOk, iconsOk, answerOk, opens, overflow };
  } finally { wrap.remove(); }
}

export const why = (v) => v?.error || (v?.diffs?.[0] ? `${v.diffs[0].part} ${v.diffs[0].prop}${v.diffs[0].expected !== undefined ? ` ${v.diffs[0].expected} -> ${v.diffs[0].actual}` : ''}` : v?.openDiffs?.[0] ? `open state ${v.openDiffs[0].prop}` : v?.missing?.length ? `missing ${v.missing[0]}` : v?.absentSamples?.length ? 'content did not reach its slot' : v?.leakedOriginal?.length ? 'original text carried over' : v?.overflow ? 'mobile overflow' : v?.opens === false || v?.closes === false ? 'does not open/close like the original' : 'did not behave like the original');

/** Pure. The record to store, from a candidate and the per-viewport verification results ({desktop, mobile}). A viewport that was not verified is a failure, not a pass. */
export function componentRecord(candidate, verified, { sourceUrl = null, designFingerprint = null, now = new Date() } = {}) {
  if (candidate.status !== 'candidate') return { status: 'unsupported', reason: candidate.reason, sourceUrl, designFingerprint, verifiedAt: null };
  const names = ['desktop', 'mobile'];
  const bad = names.filter((n) => !verified?.[n]?.ok);
  const slim = Object.fromEntries(Object.entries(verified || {}).map(([n, v]) => [n, { ok: Boolean(v?.ok), opens: v?.opens ?? null, diffCount: v?.diffCount ?? v?.diffs?.length ?? 0, ...(v?.ok ? {} : { why: why(v) }) }]));
  const base = { source: candidate.source || 'page-component', sourceUrl, wrapper: candidate.wrapper, row: candidate.row, host: candidate.host || null, band: ((v) => (v && (v.bg || v.image) ? v : null))(verified?.desktop?.style?.band), cells: candidate.cells || null, behaviour: candidate.behaviour || null, needs: candidate.needs || null, columns: candidate.columns || null, verified: slim, ownStyle: Object.fromEntries(names.filter((n) => verified?.[n]?.style).map((n) => [n, verified[n].style])), designFingerprint, verifiedAt: now.toISOString() };
  if (bad.length) return { ...base, status: 'failed-verification', reason: bad.map((n) => `${n}: ${why(verified?.[n])}`).join('; ') };
  return { ...base, status: 'verified', reason: null };
}

/** Pure. { usable, reason }. Only a verified, fresh component whose capture-time design fingerprint still matches the site's current one is usable. */
export function usableComponent(c, { siteFingerprint = null, now = new Date(), maxAgeDays = COMPONENT_MAX_AGE_DAYS() } = {}) {
  if (!c) return { usable: false, reason: 'missing' };
  if (c.status !== 'verified') return { usable: false, reason: c.status, detail: c.reason || null };
  // a component with a {{ROWS}}/{{CELLS}} slot needs its row template; a single-block one (CTA) has none
  if (!c.wrapper || (c.wrapper.includes('{{ROWS}}') && !c.row)) return { usable: false, reason: 'incomplete' };
  if (!((now.getTime() - new Date(c.verifiedAt).getTime()) / 86_400_000 <= maxAgeDays)) return { usable: false, reason: 'stale' };
  if (siteFingerprint && c.designFingerprint && siteFingerprint !== c.designFingerprint) return { usable: false, reason: 'design-changed' };
  return { usable: true, reason: 'verified' };
}
