// Pure comparison of an inserted block (and the page around it) against the TEMPLATE BASELINE. No browser, no network, no database.
//
// Principles:
//  - The yardstick is the template's own captured baseline at the same viewport, never an absolute and never another client's values.
//  - The numeric tolerances are the SAME ones the existing render gate uses (body-measure.js TOLERANCES): this layer adds checks the old one lacked
//    (family, colour, weight, container width, radius, foreign classes, outside-unchanged, heading hierarchy); it does not loosen the ones it had.
//  - Every deviation says what was expected and what was found, so a person (and the repair step) can act on it.
import { TOLERANCES } from '../../design-agent/live-analysis/body-measure.js';

const off = (a, b, tol) => (a > 0 && b > 0 ? Math.abs(b - a) / a > tol : false);
const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, '');

/** Pure. Deviations of the block from the baseline tokens measured at `viewport` ('desktop' | 'mobile'). */
export function compareBlockToBaseline(block, baseline, viewport, tol = TOLERANCES) {
  const out = [];
  if (!block?.found || !baseline) return out;
  const t0 = baseline.tokens?.[viewport];
  if (!t0) return out;
  // A block generated from a VERIFIED native component (component-reference.js) is judged against that component's own typography measured on the live page at this
  // viewport, not against the body prose: a card's 16px grey caption is not a defect next to 18px article text. Every other check (container, radius, classes,
  // contrast, section colour, overflow, outside-unchanged, headings) still applies. Without that evidence the body tokens are the yardstick, exactly as before.
  const own = baseline.nativeOwnStyle?.[viewport];
  // The link colour is the original's own when the original has a link; when it has none, the block is judged against the page's prose link colour exactly as without evidence
  // (a native component with no link of its own cannot supply a link colour, and nothing is exempted from the check).
  const t = own ? { ...t0, p: own.text || t0.p, h2: own.headings?.h2 || t0.h2, h3: own.headings?.h3 || t0.h3, link: own.link ? { color: own.link.color } : t0.link, radii: [...new Set([...(t0.radii || []), ...(own.radii || [])])] } : t0;
  const add = (kind, expected, actual) => out.push({ kind, expected, actual, viewport });

  const bt = block.text; const ref = t.p;
  if (bt && ref) {
    if (ref.family && bt.family && norm(ref.family) !== norm(bt.family)) add('font-family', ref.family, bt.family);
    if (off(ref.fontSize, bt.fontSize, tol.pFontSize)) add('body-size', ref.fontSize, bt.fontSize);
    if (off(ref.lineHeightRatio, bt.lineHeightRatio, tol.lineHeight)) add('line-height', ref.lineHeightRatio, bt.lineHeightRatio);
    if (ref.fontWeight && bt.fontWeight && String(ref.fontWeight) !== String(bt.fontWeight)) add('font-weight', ref.fontWeight, bt.fontWeight);
    if (ref.color && bt.color && norm(ref.color) !== norm(bt.color)) add('text-color', ref.color, bt.color);
  }
  for (const level of ['h2', 'h3']) {
    const bh = block.headings?.[level]; const rh = t[level];
    if (!bh || !rh) continue;
    // The repair step renames heading LEVELS to fit the page's outline (h2 -> h3), so a block heading is judged by the level's own style AND may equal any heading of the verified
    // original (its section heading, its item heading): the original's look is what a native block must keep. A heading matching neither is still flagged.
    const same = (a, b) => a && b && !off(a.fontSize, b.fontSize, tol.h2FontSize) && String(a.fontWeight) === String(b.fontWeight) && norm(a.color) === norm(b.color) && norm(a.family) === norm(b.family);
    if (own?.headingList?.some((o) => same(o, bh))) continue;
    if (off(rh.fontSize, bh.fontSize, tol.h2FontSize)) add('heading-scale', `${level} ${rh.fontSize}`, `${level} ${bh.fontSize}`);
    if (rh.family && bh.family && norm(rh.family) !== norm(bh.family)) add('font-family', `${level} ${rh.family}`, `${level} ${bh.family}`);
    if (rh.color && bh.color && norm(rh.color) !== norm(bh.color)) add('text-color', `${level} ${rh.color}`, `${level} ${bh.color}`);
    if (rh.fontWeight && bh.fontWeight && String(rh.fontWeight) !== String(bh.fontWeight)) add('font-weight', `${level} ${rh.fontWeight}`, `${level} ${bh.fontWeight}`);
  }
  // A FAQ question is judged against the template's OWN question style (its <summary>), never against body prose: a site's questions are legitimately bolder.
  const qs = own?.question || baseline.patterns?.faq?.questionStyle;
  if (block.question && qs) {
    if (qs.family && block.question.family && norm(qs.family) !== norm(block.question.family)) add('faq-question-style', `question font ${qs.family}`, block.question.family);
    if (off(qs.fontSize, block.question.fontSize, tol.pFontSize)) add('faq-question-style', `question size ${qs.fontSize}`, block.question.fontSize);
    if (qs.fontWeight && String(qs.fontWeight) !== String(block.question.fontWeight)) add('faq-question-style', `question weight ${qs.fontWeight}`, block.question.fontWeight);
    if (qs.color && norm(qs.color) !== norm(block.question.color)) add('faq-question-style', `question colour ${qs.color}`, block.question.color);
  }
  if (block.link && t.link?.color && norm(block.link.color) !== norm(t.link.color)) add('link-color', t.link.color, block.link.color);
  // The block must not be wider than the template's own body column (2px slack for rounding).
  if (t.containerWidth && block.maxWidth > t.containerWidth + 2) add('container-width', t.containerWidth, block.maxWidth);
  // Radii the template does not use anywhere in its body: a new rounded card style.
  const known = new Set((t.radii || []).map(Number));
  for (const r of block.radii || []) if (![...known].some((k) => Math.abs(k - r) <= 1)) { add('radius', [...known].join(',') || 'none', r); break; }
  // Classes the template's body never uses: the block extends the design instead of using it. (Vocabulary is the baseline's, per template.)
  if (Array.isArray(baseline.vocabulary) && baseline.vocabulary.length) {
    // The template vocabulary is measured from the prose body region; a component's own classes live in sections outside it. The verified original's classes count as the
    // site's own, so a block made from it is not 'foreign', while a class neither the template nor that original uses still is.
    const vocab = new Set([...baseline.vocabulary, ...(own?.classes || [])]);
    const foreign = (block.classes || []).filter((c) => !vocab.has(c));
    if (foreign.length) add('foreign-classes', 'classes the template already uses', foreign.slice(0, 8).join(' '));
  }
  if (block.table && baseline.patterns?.table?.present && baseline.patterns.table.cellFontSize
    && off(baseline.patterns.table.cellFontSize, block.table.cellFontSize, 0.12)) add('table-text-size', baseline.patterns.table.cellFontSize, block.table.cellFontSize);
  // Text must be readable on the background it really sits on (Orca: navy text on a navy section passed every size/family check).
  // 4.5 is held for every block, native or not. A faithful copy of a client's own low-contrast component (the original itself measured below 4.5) is therefore blocked, on purpose:
  // that is a design decision for a person, not something the gate may excuse. The original's own contrast is recorded (component-reference.js `contrast`) as the evidence.
  if (block.contrast != null && block.contrast < 4.5) add('low-contrast', 'contrast ratio 4.5 or more', block.contrast);
  // Mixed light/dark pages: the block must match the section it lands in. The body baseline is the page's dominant theme, so where the neighbouring
  // section reads differently and the block matches that section, the baseline text-colour difference is not a defect.
  const nb = block.neighbour;
  if (nb && bt && nb.color && bt.color) {
    const matchesSection = norm(nb.color) === norm(bt.color);
    // A self-contained component painting its own section (block.ownSection) is not judged against the unrelated prose beside it: its own text/heading colours are
    // still compared with the verified original (text-color above) and its legibility with the contrast check. Everything else is judged against its neighbour as before.
    // ... and a block whose text is exactly its verified original's own text colour is that component's design, not a mismatch with the prose beside it (legibility on this page's
    // background is still held by the contrast check above).
    const isOwnColour = own?.text?.color && norm(own.text.color) === norm(bt.color);
    if (!matchesSection && !block.ownSection && !isOwnColour) add('section-text-color', nb.color, bt.color);
    else if (matchesSection) for (let i = out.length - 1; i >= 0; i--) if (out[i].kind === 'text-color' && !String(out[i].expected).startsWith('h')) out.splice(i, 1);
  }
  // a layout that collapsed in this column (see tokens.js `squeezed`): colours and sizes can all be right and the block still unreadable
  if (block.squeezed?.length) add('squeezed-text', 'text that reads at a normal line length', block.squeezed[0]);
  if (viewport === 'mobile' && block.overflowing?.length) add('mobile-overflow', 'inside the screen width', block.overflowing.join(', '));
  return out;
}

/** Pure. Differences in what is OUTSIDE the changed zone, before vs after. Same length and same signature per element is "unchanged". */
export function compareOutside(before, after, { max = 5 } = {}) {
  if (!before || !after) return [];
  const diffs = [];
  if (before.count !== after.count) diffs.push({ kind: 'outside-changed', detail: `${before.count} elements outside the change before, ${after.count} after` });
  const n = Math.min(before.sig.length, after.sig.length);
  for (let i = 0; i < n && diffs.length < max; i++) {
    if (before.sig[i] !== after.sig[i]) diffs.push({ kind: 'outside-changed', detail: `element #${i}: ${before.sig[i].split('|').slice(0, 3).join(' ')} changed` });
  }
  return diffs;
}

/** Pure. Heading problems the change introduced (a pre-existing one is not blamed on it). */
export function headingIssues(beforeLevels = [], afterLevels = [], block = null) {
  const out = [];
  const count = (a, l) => a.filter((x) => x === l).length;
  if (count(afterLevels, 1) > count(beforeLevels, 1) || (block?.h1Count || 0) > 0) out.push({ kind: 'second-h1', detail: 'the change adds an H1; a page has one' });
  const jumps = (a) => { let n = 0; for (let i = 1; i < a.length; i++) if (a[i] > a[i - 1] + 1) n++; return n; };
  if (jumps(afterLevels) > jumps(beforeLevels)) out.push({ kind: 'skipped-heading-level', detail: 'the change skips a heading level (for example H2 straight to H4)' });
  return out;
}

/** Pure. A mobile overflow the change caused (the page was fine before). */
export function overflowRegression(beforeOverflow, afterOverflow) {
  return afterOverflow && !beforeOverflow ? [{ kind: 'mobile-overflow', detail: 'the page scrolls sideways after the change and did not before' }] : [];
}

/** One readable sentence for a deviation list, for the draft's error and the person reading it. */
export function describeDeviations(devs = []) {
  return devs.slice(0, 6).map((d) => (d.detail ? `${d.kind}: ${d.detail}` : `${d.kind} ${d.expected} → ${d.actual} (${d.viewport})`)).join('; ');
}
