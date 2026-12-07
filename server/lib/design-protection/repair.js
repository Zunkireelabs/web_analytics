// BOUNDED REPAIR of a change that failed design protection. A false failure must not permanently block a valid fix, and a real one must never ship, so a
// failing change gets a few honest attempts to use the site's OWN design (never an invented one) and is then re-checked by the same check that failed it.
// If it still fails it is quarantined by the caller with its content kept: this module never ships anything and never changes a threshold.
//
// What it can repair (all of them make the block MORE like the template, none adds design):
//   adoptSiteClasses   give each element the classes the template's own elements of that kind carry (or none, when the template's are plain), and
//                      remove classes the template never uses
//   fixHeadingLevels   demote a stray H1 and close skipped levels
//   wrapWideElements   put a table or <pre> in a horizontally scrolling box so it cannot push the page sideways on a phone
import * as cheerio from 'cheerio';
import { REPAIRABLE_KINDS } from './decide.js';

const KIND_TAGS = { h2: 'h2', h3: 'h3', p: 'p', ul: 'ul', ol: 'ol', table: 'table', blockquote: 'blockquote', a: 'a', details: 'details', summary: 'summary' };

/** Pure. Rewrites element classes to the baseline's observed ones. An element kind the baseline never observed is left exactly as it is. */
export function adoptSiteClasses(html, baseline) {
  const ec = baseline?.patterns?.elementClasses || baseline?.elementClasses;
  const vocab = new Set(baseline?.vocabulary || []);
  if (!ec && !vocab.size) return html;
  const $ = cheerio.load(`<div id="dp-root">${html}</div>`, null, false);
  $('#dp-root *').each((_, el) => {
    const tag = el.tagName?.toLowerCase();
    if (KIND_TAGS[tag] && ec && ec[tag] !== undefined) { const c = String(ec[tag] || '').trim(); if (c) $(el).attr('class', c); else $(el).removeAttr('class'); return; }
    const cls = String($(el).attr('class') || '').split(/\s+/).filter(Boolean);
    if (cls.length && vocab.size) { const keep = cls.filter((c) => vocab.has(c)); if (keep.length) $(el).attr('class', keep.join(' ')); else $(el).removeAttr('class'); }
  });
  // The site's own FAQ wrapper: the outer element that holds the question/answer items takes the classes the template's FAQ wrapper carries.
  const faq = baseline?.patterns?.faq;
  if (faq?.present && Array.isArray(faq.classes) && faq.classes.length) {
    $('#dp-root > section, #dp-root > div').filter((_, el) => $(el).find('details').length > 0).each((_, el) => { $(el).attr('class', faq.classes.join(' ')); });
  }
  // Inline styling is design the site did not choose: a block must use the template's classes, not its own look.
  $('#dp-root [style]').each((_, el) => { const s = String($(el).attr('style') || ''); if (/(font-|color|background|margin|padding|width|border)/i.test(s)) $(el).removeAttr('style'); });
  return $('#dp-root').html();
}

/** Pure. The heading context that satisfies EVERY viewport: a sidebar beside the article on desktop stacks into the reading flow on a phone, so take the lowest prev and highest next. */
export function mergeHeadingContext(viewports = {}) {
  const cs = Object.values(viewports).map((v) => v?.headingContext).filter(Boolean);
  if (!cs.length) return null;
  const prevs = cs.map((c) => c.prev).filter((x) => x != null); const nexts = cs.map((c) => c.next).filter((x) => x != null);
  return { prev: prevs.length ? Math.min(...prevs) : null, next: nexts.length ? Math.max(...nexts) : null };
}

/**
 * Pure. One H1 per page (the page already has it): any H1 in the block becomes an H2; a downward jump of more than one level is closed.
 * `ctx` = { prev, next }: the heading levels directly before and after where the block lands. The block's first heading may be at most prev+1, and its last must be at
 * least next-1, so the change introduces no skipped level on either side (a level-2 block landing before an existing h4 becomes level 3). The whole block shifts together.
 */
export function fixHeadingLevels(html, ctx = null) {
  const $ = cheerio.load(`<div id="dp-root">${html}</div>`, null, false);
  const retag = (el, to) => { const $el = $(el); const inner = $el.html(); const attrs = el.attribs || {}; const n = $(`<${to}></${to}>`).attr(attrs).html(inner); $el.replaceWith(n); };
  $('#dp-root h1').each((_, el) => retag(el, 'h2'));
  let prev = ctx?.prev || 1; // the heading above the block (the page's own H1 when nothing better is known)
  $('#dp-root h2, #dp-root h3, #dp-root h4, #dp-root h5, #dp-root h6').each((_, el) => {
    const level = Number(el.tagName[1]);
    if (level > prev + 1) { retag(el, `h${prev + 1}`); prev += 1; } else prev = level;
  });
  if (ctx?.next) {
    const hs = $('#dp-root h2, #dp-root h3, #dp-root h4, #dp-root h5, #dp-root h6').toArray();
    if (hs.length) {
      const first = Number(hs[0].tagName[1]); const lastL = Number(hs[hs.length - 1].tagName[1]);
      const shift = Math.min(Math.max(0, ctx.next - 1 - lastL), Math.max(0, (ctx.prev || 1) + 1 - first), 6 - Math.max(first, lastL));
      if (shift > 0) hs.forEach((el) => retag(el, `h${Number(el.tagName[1]) + shift}`));
    }
  }
  return $('#dp-root').html();
}

/** Pure. A table or <pre> not already inside a scrolling box gets one, so it scrolls on a phone instead of widening the page. */
export function wrapWideElements(html) {
  const $ = cheerio.load(`<div id="dp-root">${html}</div>`, null, false);
  $('#dp-root table, #dp-root pre').each((_, el) => {
    const parent = $(el).parent();
    if (parent.attr('data-dp-scroll') !== undefined) return;
    $(el).wrap('<div data-dp-scroll style="overflow-x:auto;max-width:100%"></div>');
  });
  return $('#dp-root').html();
}

/** Pure. Table cells (and the table) that carry the browser's default line height take the TEMPLATE'S OWN body line height. Only that value, never one invented. */
export function matchBodyLineHeight(html, baseline) {
  const ratio = baseline?.tokens?.desktop?.p?.lineHeightRatio;
  if (!(ratio > 0)) return html;
  const $ = cheerio.load(`<div id="dp-root">${html}</div>`, null, false);
  $('#dp-root table, #dp-root td, #dp-root th').each((_, el) => {
    const st = String($(el).attr('style') || '');
    if (/line-height/i.test(st)) return;
    $(el).attr('style', `${st}${st && !st.trim().endsWith(';') ? ';' : ''}line-height:${ratio}`);
  });
  return $('#dp-root').html();
}

// Which CSS properties a measured deviation is about. A repair re-states ONLY these as !important: re-stating everything would also freeze the hover and focus states the
// client's own CSS gives the component. A deviation kind not listed here re-asserts nothing by itself.
export const PROPS_FOR_DEVIATION = {
  'font-family': ['font-family'], 'font-weight': ['font-weight'], 'text-color': ['color'], 'section-text-color': ['color'], 'link-color': ['color'],
  'heading-scale': ['font-size', 'line-height'], 'body-size': ['font-size', 'line-height'], 'line-height': ['line-height'], 'table-text-size': ['font-size'],
  'faq-question-style': ['font-family', 'font-size', 'font-weight', 'color'], radius: ['border-radius', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius'],
  'low-contrast': ['color', 'background-color', 'background-image'],
};
const propsOf = (devs) => (devs && devs.length ? new Set(devs.flatMap((d) => PROPS_FOR_DEVIATION[d.kind] || [])) : null);
const important = (decl) => (/!important\s*$/i.test(decl) ? decl : `${decl.trim()} !important`);
/** Pure. The declarations of one rule body / style attribute, with `!important` on those in `only` (all of them when `only` is null). */
const reassertDecls = (body, only) => body.split(';').filter((d) => d.trim()).map((d) => (!only || only.has(d.slice(0, d.indexOf(':')).trim().toLowerCase()) ? important(d) : d)).join(';');

/**
 * Pure. The native style layer (component-style.js) loses to a destination rule with higher specificity (`.post .card h3`) or one written later with the same weight. When
 * the gate reports a style deviation on a block that carries the layer, the SAME declarations are re-stated as !important. Nothing new is invented: every value is the one
 * captured from the client's own component. With `devs` only the properties those deviations are about are re-stated; hover/focus rules written for the component keep working.
 */
export function reassertNativeStyle(html, devs = null) {
  const only = propsOf(devs);
  if (devs && devs.length && !only.size) return String(html || '');
  return String(html || '').replace(/<style>([\s\S]*?)<\/style>/g, (m, css) => (css.includes('data-seoai-c')
    ? `<style>${css.replace(/\{([^{}]*)\}/g, (_, body) => `{${reassertDecls(body, only)}}`)}</style>` : m));
}

/**
 * Pure. A STANDARD component carries its design as inline styles; a destination stylesheet rule written with !important beats those. The inline declarations the deviations are
 * about are re-stated as !important (values unchanged: they are the client's own measured tokens).
 */
export function reassertInlineStyle(html, devs = null) {
  const only = propsOf(devs);
  if (!only || !only.size) return String(html || '');
  const $ = cheerio.load(`<div id="dp-root">${html}</div>`, null, false);
  $('#dp-root [style]').each((_, el) => { const st = String($(el).attr('style') || ''); const next = reassertDecls(st, only); if (next !== st) $(el).attr('style', next); });
  return $('#dp-root').html();
}
const STYLE_KINDS = ['section-text-color', 'font-family', 'text-color', 'link-color', 'font-weight', 'heading-scale', 'body-size', 'line-height', 'table-text-size', 'faq-question-style', 'radius', 'low-contrast', 'section-colour'];

/**
 * Pure. Which repairs apply to these deviations. `origin` says what made the block: a client's own component ('native') or the standard one built from its tokens ('standard')
 * are never rewritten into the template's classes (that would replace the very design they exist to carry); only their own declarations are re-asserted.
 */
export function repairsFor(deviations = [], { origin = null } = {}) {
  const kinds = new Set(deviations.map((d) => d.kind));
  const r = [];
  const own = origin === 'native' || origin === 'standard';
  if (!own && ['foreign-classes', 'font-family', 'text-color', 'link-color', 'font-weight', 'heading-scale', 'body-size', 'line-height', 'table-text-size', 'faq-question-style', 'radius', 'container-width'].some((k) => kinds.has(k))) r.push('adoptSiteClasses');
  if (STYLE_KINDS.some((k) => kinds.has(k))) r.push(origin === 'standard' ? 'reassertInlineStyle' : 'reassertNativeStyle');
  if (kinds.has('line-height')) r.push('matchBodyLineHeight');
  if (kinds.has('second-h1') || kinds.has('skipped-heading-level')) r.push('fixHeadingLevels');
  if (kinds.has('mobile-overflow') || kinds.has('container-width')) r.push('wrapWideElements');
  return r;
}

export function applyRepairs(html, repairs, baseline, devs = null) {
  let out = html;
  for (const name of repairs) {
    if (name === 'adoptSiteClasses') out = adoptSiteClasses(out, baseline);
    if (name === 'reassertNativeStyle') out = reassertNativeStyle(out, devs);
    if (name === 'reassertInlineStyle') out = reassertInlineStyle(out, devs);
    if (name === 'matchBodyLineHeight') out = matchBodyLineHeight(out, baseline);
    if (name === 'fixHeadingLevels') out = fixHeadingLevels(out, baseline?.headingContext || null);
    if (name === 'wrapWideElements') out = wrapWideElements(out);
  }
  return out;
}

/**
 * Re-checks after each repair with the SAME check that failed it. `check(html)` -> a decideProtection result (with .repairable and .reasons).
 * Stops at the first pass, when nothing is repairable, when a repair changes nothing, or after `maxAttempts`. Never ships; returns what happened.
 * @returns {{html:string, repaired:boolean, attempts:Array, final:object}}
 */
export async function repairLoop({ html, baseline, check, maxAttempts = 2, initial = null, origin = null }) {
  // `initial` is the decision the caller already has for `html`: re-rendering the unrepaired block just to learn what is already known wastes a browser run.
  let current = html; let final = initial || await check(current); const attempts = [];
  for (let i = 0; i < maxAttempts && final.verdict === 'blocked' && final.repairable; i++) {
    const devs = final.reasons.map((r) => ({ kind: r.code }));
    if (!devs.every((d) => REPAIRABLE_KINDS.has(d.kind))) break;
    const repairs = repairsFor(devs, { origin });
    const next = applyRepairs(current, repairs, baseline, devs);
    attempts.push({ attempt: i + 1, repairs, changed: next !== current, before: final.reasons.map((r) => r.code) });
    if (next === current) break;
    current = next; final = await check(current);
    attempts[attempts.length - 1].after = final.verdict === 'pass' ? ['pass'] : final.reasons.map((r) => r.code);
  }
  return { html: current, repaired: final.verdict === 'pass' && attempts.length > 0, attempts, final };
}

/**
 * Pure. WHY each deviation happened and what a repair can do about it, from the evidence the block was made from. Recorded with the decision, so a person reading a held change
 * sees the exact cause and the exact evidence that is missing, not a bare "blocked".
 *   origin   'native' (the client's own component) | 'standard' (built from its tokens) | null (legacy class-based output)
 *   hasOwnStyle  the native component's own measured style was available (the yardstick the deviation was judged against)
 */
export function diagnoseDeviations(deviations = [], { origin = null, hasOwnStyle = false, ownContrast = null } = {}) {
  return deviations.map((d) => {
    const kind = d.kind || d.code;
    // the client's own component is itself below the bar (or its contrast was never measurable): a faithful copy cannot pass, and no repair may change its colours
    if (kind === 'low-contrast' && origin === 'native') return { kind, repairable: false, cause: ownContrast != null ? `the client's own component measures ${ownContrast}:1 on its own page` : "the client's own text-on-background pair is below 4.5:1 and the original's contrast could not be measured (gradient or picture behind the text)", missingEvidence: 'a client-approved accessible variant of this component (the check stays at 4.5:1; a faithful copy of a low-contrast design is held, not excused)' };
    const props = PROPS_FOR_DEVIATION[kind];
    if (props) return { kind, repairable: true, action: origin === 'standard' ? 'reassertInlineStyle' : origin === 'native' ? 'reassertNativeStyle' : 'adoptSiteClasses', properties: props,
      cause: origin ? "the destination template's CSS outranks the component's own style" : 'the block carries a style the template does not use', evidence: origin === 'native' && hasOwnStyle ? "the native component's measured style" : "the template's measured baseline" };
    if (kind === 'second-h1' || kind === 'skipped-heading-level') return { kind, repairable: true, action: 'fixHeadingLevels', cause: 'heading levels do not fit the outline around the placement', evidence: 'the gate-measured heading levels around the block' };
    if (kind === 'mobile-overflow' || kind === 'container-width') return { kind, repairable: true, action: 'wrapWideElements', cause: 'the block is wider than the template column', evidence: "the template's measured container width" };
    if (kind === 'squeezed-text') return { kind, repairable: false, cause: "the layout does not fit the destination's body column", missingEvidence: 'a variant of this component that fits a column this narrow (the client shows none)' };
    if (kind === 'outside-changed' || kind === 'unrelated-pages-changed') return { kind, repairable: false, cause: 'the change reached outside itself', missingEvidence: 'none can be supplied: the change itself must be narrowed' };
    return { kind, repairable: false, cause: 'unclassified deviation', missingEvidence: `no repair is defined for "${kind}"` };
  });
}
