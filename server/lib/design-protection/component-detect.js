// DETECT a project's own components on a RENDERED page (page.content() after prepareForBaselineInPage), as templates with named slots. Pure: cheerio only.
//
// Nothing is invented. A repeated group (cards, related links) is read by comparing its siblings: a text/link/image that DIFFERS between siblings is a content slot,
// one that is IDENTICAL in every sibling is the site's own static part and is kept. An item with a content field we cannot fill (a tag, a date, a price) is
// 'unsupported' with that reason, never filled with the original's text. Every candidate also carries `roles`: where the original element is on the page, and which
// element of the template plays it (data-vrole, stripped from real output), so the browser can compare clone with original part by part (component-verify.js).
//
// Candidate: { status:'candidate', kind, wrapper, row?, cells?, roles:{name:{orig:cssPath, deep:bool}}, sample:{...} } | { status:'unsupported', kind, reason }
import * as cheerio from 'cheerio';
import { CHROME } from '../../implementers/lib/native-faq-exemplar.js';

const SKIP_TAG = /^(script|style|noscript|svg|template|link|meta)$/;
const HEADING = /^h[1-6]$/;
// paragraphs, headings and inline runs are text, never cards
const TEXT_BLOCK = /^(p|h[1-6]|span|strong|em|b|i|small|br|td|th|label|blockquote)$/;
const MOTION = /swiper|slick|carousel|slider|marquee/i;
const RELATED_HEADING = /related|more|guides?|read|also|resources?|explore|articles?|posts?|learn|links?/i;
const clean = (s) => String(s).replace(/\s+/g, ' ').trim();
const unsupported = (kind, reason) => ({ status: 'unsupported', kind, reason });

const elKids = ($, el) => $(el).children().toArray().filter((c) => c.type === 'tag');
export const pathOf = ($, el) => { const p = []; for (let e = el; e && e.type === 'tag' && e.name !== 'html'; e = e.parent) p.unshift(`${e.name}:nth-child(${$(e).index() + 1})`); return `html > ${p.join(' > ')}`; };
const relIndexes = ($, root, el) => { const p = []; for (let e = el; e && e !== root; e = e.parent) p.unshift($(e).index()); return p; };
const at = ($, root, rel) => rel.reduce((e, i) => (e ? $(e).children().eq(i)[0] : null), root);
const inChrome = ($, el) => $(el).closest(CHROME).length > 0;
// Several examples of one component can exist on a page (a nav strip, a footer list, the real related-guides block): the best one is chosen by evidence, never the first found.
// Equal scores keep document order. The score only picks among candidates that already passed every detection rule.
const inMain = ($, el) => $(el).closest('main, article, [role="main"]').length > 0;
const better = (score, best) => !best || score > best.score;

/** Text nodes of an element with their relative position: { rel:'0.1', ti, text, tag }. Script/style/svg are never content. */
function leaves($, root) {
  const out = [];
  const walk = (el, rel) => {
    $(el).contents().each((i, n) => {
      if (n.type === 'text') { const t = clean(n.data); if (t) out.push({ rel: rel.join('.'), ti: i, text: t, tag: el.name }); }
      else if (n.type === 'tag' && !SKIP_TAG.test(n.name)) walk(n, [...rel, $(n).index()]);
    });
  };
  walk(root, []);
  return out;
}

/** A container that is empty ONLY because the strip removed its text goes too (an empty shell is what the output guard refuses); containers that were empty to begin with are left alone. */
export function pruneDecorOnly($, root, keep = []) {
  const meaningful = 'img, svg, picture, video, iframe, input, canvas, [role="img"], table';
  // only containers that lost their text to the strip and now hold nothing but aria-hidden decoration
  $(root).find('*').toArray().reverse().forEach((el) => {
    if (!el.parent || el === root || keep.some((k) => k === el || $(el).closest(k).length || $(k).closest(el).length)) return;
    if ($(el).attr('aria-hidden') === 'true') return;
    if (/\{\{[A-Z]+\}\}/.test($(el).text()) || $(el).text().trim()) return;
    if ($(el).find(meaningful).toArray().some((m) => !$(m).closest('[aria-hidden="true"]').length)) return;
    const kids = elKids($, el); if (!kids.length) return;
    if (kids.every((k) => $(k).attr('aria-hidden') === 'true')) $(el).remove();
  });
}

export function pruneEmptied($, el, root) {
  while (el && el !== root && el.type === 'tag' && !$(el).contents().toArray().some((n) => n.type === 'tag' || (n.type === 'text' && n.data.trim()))) { const up = el.parent; $(el).remove(); el = up; }
}

/** Removes every piece of the wrapper's own text and script except inside `keep` elements, so no client sentence (eyebrow, intro, link) is carried into new content. */
function stripText($, root, keep) {
  $(root).find('script, style, noscript').remove();
  const inKeep = (n) => keep.some((k) => k === n || $(n).closest(k).length > 0);
  $(root).find('*').toArray().reverse().forEach((el) => {
    if (!el.parent || inKeep(el) || SKIP_TAG.test(el.name)) return;
    const own = $(el).contents().toArray().filter((n) => n.type === 'text' && clean(n.data) && !/\{\{[A-Z]+\}\}/.test(n.data));
    if (!own.length) return;
    // a leaf element whose text is all being stripped goes (whitespace nodes included); an element that also holds a slot placeholder only loses the other text
    const holdsSlot = $(el).contents().toArray().some((n) => n.type === 'text' && /\{\{[A-Z]+\}\}/.test(n.data));
    if (!elKids($, el).length && !holdsSlot) { const up = el.parent; $(el).remove(); pruneEmptied($, up, root); } else own.forEach((n) => $(n).remove());
  });
  pruneDecorOnly($, root, keep);
}

const placeholderHeading = ($, el, ph) => { if (!clean($(el).text())) return false; $(el).empty().append(ph); return true; }; // the WHOLE heading is the slot: inline accents/spans are the client's words too
const placeholderText = ($, el, ph) => {
  const t = $(el).contents().toArray().filter((n) => n.type === 'text' && clean(n.data));
  if (!t.length) return false;
  $(t[0]).replaceWith(ph); t.slice(1).forEach((n) => $(n).remove());
  return true;
};

/** An element that is EMPTY in the original (a CSS-drawn layer, a photo panel with a background-image) is decoration: it is emitted aria-hidden, which is what it is for
 *  assistive tech and what the output guard (isDecorative) already treats as intentional, instead of looking like a blank wrapper. Run BEFORE the strip, so only
 *  elements that were empty to begin with are marked, never ones the strip empties. */
export function markDecorative($, root) {
  $(root).find('*').addBack().each((_, el) => {
    if (el.type !== 'tag' || SKIP_TAG.test(el.name) || /^(img|br|hr|input|source|path|use|picture|video|iframe|canvas|table|tbody|thead|tr|td|th)$/.test(el.name)) return;
    if ($(el).contents().length === 0 && $(el).attr('aria-hidden') == null && !/\{\{/.test($(el).attr('href') || '')) $(el).attr('aria-hidden', 'true');
  });
}

/** A layout driven by script (Alpine x-*, Vue v-*, @click, ARIA tabs) carries behaviour a markup copy cannot reproduce: said so, never cloned as if it were static. */
export function jsDrivenLayout($, root) {
  let hit = null;
  $(root).find('*').addBack().each((_, el) => {
    if (hit) return;
    const a = Object.keys(el.attribs || {}).find((k) => /^(x-|@|v-|ng-|wire:)/.test(k));
    if (a) hit = a; else if (/^(tab|tablist|tabpanel)$/.test(el.attribs?.role || '')) hit = `role=${el.attribs.role}`;
  });
  return hit;
}

/** Groups of >= 2 siblings with the same tag and class: the raw evidence for cards, link lists and rows. */
function repeatedGroups($) {
  const out = [];
  $('body *').each((_, p) => {
    if (SKIP_TAG.test(p.name) || inChrome($, p) || /^(table|thead|tbody|tr|ul|ol|dl|select|form)$/.test(p.name) && p.name !== 'ul' && p.name !== 'ol') return;
    const by = new Map();
    for (const k of elKids($, p)) { if (SKIP_TAG.test(k.name) || TEXT_BLOCK.test(k.name)) continue; const key = `${k.name}|${$(k).attr('class') || ''}`; (by.get(key) || by.set(key, []).get(key)).push(k); }
    for (const items of by.values()) if (items.length >= 2) out.push({ parent: p, items });
  });
  return out;
}

/** Fields that differ between the siblings: text leaves, link targets, image sources. Items must share one structure (same text-leaf positions). */
function itemFields($, items) {
  const maps = items.map((it) => { const m = new Map(); for (const l of leaves($, it)) m.set(`${l.rel}#${l.ti}`, l); return m; });
  const keys0 = [...maps[0].keys()];
  const same = maps.filter((m) => m.size === keys0.length && keys0.every((k) => m.has(k)));
  if (same.length < 2 || same.length < items.length * 0.8) return { error: 'inconsistent-items' };
  const content = keys0.filter((k) => new Set(same.map((m) => m.get(k).text)).size > 1).map((k) => maps[0].get(k));
  const attrDiffers = (sel, attr) => items.some((it, i) => i > 0 && [it, ...$(it).find(sel).toArray()].filter((e) => $(e).is(sel)).map((e) => $(e).attr(attr)).join('|') !== [items[0], ...$(items[0]).find(sel).toArray()].filter((e) => $(e).is(sel)).map((e) => $(e).attr(attr)).join('|'));
  return { content, hasUrl: attrDiffers('a[href]', 'href'), hasImage: attrDiffers('img[src]', 'src'), count: same.length };
}

/** Marks an element in the clone so the browser can pair it with its original (data-vrole is stripped from real output). */
const mark = ($, el, name) => { if (el) $(el).attr('data-vrole', name); };

function buildRow($, item0, fields, kind) {
  const row = $(item0).clone(); const rowEl = row[0]; markDecorative($, rowEl);
  const [title, text] = fields.content;
  const slot = (l, ph) => { const e = l.rel ? at($, rowEl, l.rel.split('.').map(Number)) : rowEl; const nodes = $(e).contents().toArray(); const n = nodes[l.ti]; if (n && n.type === 'text') { $(n).replaceWith(ph); return true; } return false; };
  if (!slot(title, '{{TITLE}}') || (text && !slot(text, '{{TEXT}}'))) return null;
  const anchors = [rowEl, ...$(rowEl).find('a[href]').toArray()].filter((e) => $(e).is('a[href]'));
  const origAnchors = [item0, ...$(item0).find('a[href]').toArray()].filter((e) => $(e).is('a[href]'));
  anchors.forEach((a, i) => { if (origAnchors[i]) $(a).attr('href', '{{URL}}'); });
  $(rowEl).find('img').toArray().forEach((img) => { $(img).attr('src', '{{IMAGE}}').attr('alt', '{{TITLE}}').removeAttr('srcset').removeAttr('sizes'); $(img).parent('picture').find('source').remove(); });
  if ($(rowEl).is('img')) $(rowEl).attr('src', '{{IMAGE}}').attr('alt', '{{TITLE}}').removeAttr('srcset');
  mark($, rowEl, 'row');
  return row;
}

function groupCandidate($, group) {
  const { parent, items } = group;
  const kidsTags = items.map((i) => i.name);
  if (items.some((it) => $(it).is('details, tr, dt, dd, option') || $(it).find('details, [aria-expanded], form, input, table').length)) return null;
  if ($(parent).closest('[class]').toArray().some((e) => MOTION.test($(e).attr('class') || '')) || MOTION.test($(parent).attr('class') || '')) return unsupported('cards', 'js-driven-carousel');
  const f = itemFields($, items);
  if (f.error) return unsupported('cards', f.error);
  if (!f.content.length) return null;
  if (f.content.length > 2) return unsupported('cards', `unfillable-field: ${f.content[2].text.slice(0, 40)}`);
  // ROLES, not document order: the item's TITLE is the text inside its heading. A card that opens with a date or a label ("March 06, 2025" above the h3) would otherwise take the
  // generated title in that small label and the description in the big heading. The other field is the description, and a short one (a date, a tag) is something a generated item
  // cannot supply, so it is said, never filled with the wrong kind of text.
  if (f.content.length === 2) {
    const inHeading = (l) => { const e = l.rel ? at($, items[0], l.rel.split('.').map(Number)) : items[0]; return Boolean(e && $(e).closest('h1,h2,h3,h4,h5,h6').length); };
    if (!inHeading(f.content[0]) && inHeading(f.content[1])) f.content = [f.content[1], f.content[0]];
    if (inHeading(f.content[0]) && f.content[1].text.length < 20 && !inHeading(f.content[1])) return unsupported('cards', `unfillable-field: ${f.content[1].text.slice(0, 40)}`);
  }
  const kind = f.content.length === 1 ? 'related-links' : 'cards';
  if (kind === 'related-links' && (!f.hasUrl || f.hasImage || f.content[0].text.length > 140 || kidsTags.some((t) => !/^(li|a)$/.test(t)))) return null;
  if (kind === 'cards' && (f.content[0].text.length > 140 || f.content[1].text.length < 20)) return null;
  const section = $(parent).closest('section')[0];
  // No <section>: the block is often a plain <div class="related"><h2>..</h2><ul>..</ul></div>. The nearest wrapper (within 3 levels) that carries its heading is its root;
  // never the article/main itself, and never one that holds the article's own prose.
  const wrapper = section ? null : $(parent).parentsUntil('main, article, [role="main"], body').toArray().slice(0, 3).find((a) => $(a).find('h1,h2,h3,h4,h5,h6').length && $(a).find('p').length <= 2);
  const rootEl = section && section !== parent ? section : (wrapper || parent);
  if ($(rootEl).find('h1').length) return null;
  const driven = jsDrivenLayout($, rootEl); if (driven) return unsupported(kind, `js-driven-layout (${driven})`);
  const rowClone = buildRow($, items[0], f, kind);
  if (!rowClone) return unsupported(kind, 'slot-not-found');
  const rowHtml = $.html(rowClone);
  const w = $(rootEl).clone(); const wEl = w[0]; markDecorative($, wEl);
  const parentRel = relIndexes($, rootEl, parent);
  const wParent = parentRel.length ? at($, wEl, parentRel) : wEl;
  const itemRels = items.map((it) => relIndexes($, parent, it)[0]);
  const kids = $(wParent).children().toArray();
  itemRels.forEach((ix, n) => { const k = kids[ix]; if (!k) return; if (n === 0) $(k).replaceWith('{{ROWS}}'); else $(k).remove(); });
  // checked BEFORE the text is stripped (a button that is only text would otherwise be pruned away and the widget go unseen)
  if ($(wEl).find('button, input, textarea, select, form, iframe, canvas, video, [role="tab"], [role="tablist"], [data-chat]').length) return unsupported(kind, 'interactive-widget-in-section');
  const headingEl = $(wEl).find('h1,h2,h3,h4,h5,h6').toArray().find((h) => $(h).text().trim()); const origHeading = headingEl ? $(rootEl).find('h1,h2,h3,h4,h5,h6').toArray().find((h) => $(h).text().trim()) : null;
  if (kind === 'related-links' && !(origHeading && RELATED_HEADING.test($(origHeading).text()))) return null;
  if (headingEl) { mark($, headingEl, 'heading'); placeholderHeading($, headingEl, '{{HEADING}}'); }
  stripText($, wEl, headingEl ? [headingEl] : []);
  // Outside its rows a cards / related-links section is a heading and a grid. A section that also holds a working widget (a chat demo, tabs, a form, a player: SuperRank's home
  // "AI workflow" block) is not that component: its text is stripped but its controls remain, so the copy renders as a hollow widget. Said so, never cloned.
  // Whatever picture-links remain outside the rows are the ORIGINAL page's own content (a section whose other cards sit beside the group that became the rows: Admizz's blog
  // grid around its tag pills): shipped, they put another page's images and links into a new block. Said so, never cloned.
  if ($(wEl).find('a[href]').toArray().some((a) => $(a).find('img[src], picture').length && !/^#/.test($(a).attr('href') || '#'))) return unsupported(kind, 'original-content-in-section');
  // a link whose text was all stripped (a "view all" link) would ship empty: an unlabelled link is not left behind
  $(wEl).find('a[href]').toArray().forEach((a) => { if (!$(a).text().trim() && !$(a).attr('aria-label') && !$(a).find('img[alt]').length) $(a).remove(); });
  mark($, wEl, 'root');
  const roles = { root: { orig: pathOf($, rootEl), deep: false }, row: { orig: pathOf($, items[0]), deep: true } };
  if (origHeading) roles.heading = { orig: pathOf($, origHeading), deep: false };
  const sample = { title: f.content[0].text, text: f.content[1]?.text || null, image: f.hasImage ? ($(items[0]).find('img').attr('src') || $(items[0]).attr('src') || null) : null, url: '/', originalTexts: f.content.map((c) => c.text) };
  return { status: 'candidate', kind, wrapper: $.html(w), row: rowHtml, roles, host: pathOf($, rootEl), sample, needs: { url: f.hasUrl, image: f.hasImage, heading: Boolean(headingEl) }, siblings: f.count };
}

/** Candidates from repeated groups, best first by document order: { cards?, 'related-links'? } plus the unsupported reasons seen. */
export function detectGroups(html) {
  const out = {}; const reasons = {}; const best = {};
  let $; try { $ = cheerio.load(html); } catch { return { found: out, reasons: { cards: 'page-unreadable' } }; }
  for (const g of repeatedGroups($)) {
    let c; try { c = groupCandidate($, g); } catch { c = null; }
    if (!c) continue;
    if (c.status === 'candidate') {
      // heading + body placement + image/description richness + enough siblings: what a real related-guides / card block looks like
      const score = (c.needs?.heading ? 2 : 0) + (inMain($, g.parent) ? 2 : 0) + (c.row.includes('{{TEXT}}') ? 1 : 0) + (c.needs?.image ? 1 : 0) + (c.siblings >= 3 ? 1 : 0);
      if (better(score, best[c.kind])) { best[c.kind] = { score }; out[c.kind] = { ...c, score }; }
    } else reasons[c.kind] = reasons[c.kind] || c.reason;
  }
  return { found: out, reasons };
}

const tableOf = ($, t) => {
  const rows = $(t).find('tr').toArray().filter((r) => $(r).closest('table')[0] === t);
  if (rows.length < 3) return null;
  const cells = (r) => $(r).children('th, td').toArray();
  const head = rows[0]; const body = rows.slice(1);
  if ($(t).find('[colspan], [rowspan]').length) return { error: 'complex-table' };
  if (cells(head).length < 2 || body.some((r) => cells(r).length !== cells(head).length)) return { error: 'ragged-table' };
  return { head, body, cells };
};

/** The page's first plain data table as a template: head cells, row and cell templates. */
export function detectTable(html) {
  let $; try { $ = cheerio.load(html); } catch { return unsupported('table', 'page-unreadable'); }
  let reason = 'no-table-on-page'; let best = null;
  for (const t of $('table').toArray()) {
    if (inChrome($, t) || $(t).closest('form').length) continue;
    const info = tableOf($, t);
    if (!info) continue;
    if (info.error) { reason = info.error; continue; }
    const { head, body, cells } = info;
    const hc = cells(head); const bc = cells(body[0]);
    const cellTpl = (c, ph) => { const k = $(c).clone(); const e = k[0]; const ls = leaves($, e); if (ls.length > 1) return null; if (ls.length) { const l = ls[0]; const el = l.rel ? at($, e, l.rel.split('.').map(Number)) : e; $(el).contents().toArray()[l.ti] && $($(el).contents().toArray()[l.ti]).replaceWith(ph); } else $(e).append(ph); return $.html(k); };
    const hTpl = [cellTpl(hc[0], '{{CELL}}'), cellTpl(hc[1], '{{CELL}}')]; const bTpl = [cellTpl(bc[0], '{{CELL}}'), cellTpl(bc[1], '{{CELL}}')];
    if ([...hTpl, ...bTpl].some((x) => !x)) { reason = 'complex-cell'; continue; }
    const parent = $(t).parent()[0]; const scroll = parent && parent.name === 'div' && elKids($, parent).length === 1 && !$(parent).is('section, main, article, body');
    const rootEl = scroll ? parent : t;
    const w = $(rootEl).clone(); const wEl = w[0]; const wt = $(wEl).is('table') ? wEl : $(wEl).find('table')[0];
    const wRows = $(wt).find('tr').toArray().filter((r) => $(r).closest('table')[0] === wt);
    $(wRows[0]).empty().append('{{HEAD}}'); mark($, wRows[0], 'headrow');
    wRows.slice(1).forEach((r, i) => { if (i === 0) $(r).replaceWith('{{ROWS}}'); else $(r).remove(); });
    $(wt).find('caption').remove(); mark($, wt, 'table');
    const rowTpl = $(body[0]).clone(); rowTpl.empty().append('{{CELLS}}'); mark($, rowTpl[0], 'tr');
    const roles = { table: { orig: pathOf($, t), deep: false }, headrow: { orig: pathOf($, head), deep: false }, tr: { orig: pathOf($, body[0]), deep: false }, head0: { orig: pathOf($, hc[0]), deep: true }, head1: { orig: pathOf($, hc[1]), deep: true }, cell0: { orig: pathOf($, bc[0]), deep: true }, cell1: { orig: pathOf($, bc[1]), deep: true } };
    const markCell = (s, n) => s.replace(/^<(\w+)/, `<$1 data-vrole="${n}"`);
    const score = (inMain($, t) ? 2 : 0) + ($(head).find('th').length ? 1 : 0) + ($(t).find('thead').length ? 1 : 0) + Math.min(body.length, 6) / 6;
    if (!better(score, best)) continue;
    best = { score, rec: { score, status: 'candidate', kind: 'table', wrapper: $.html(w), row: $.html(rowTpl), cells: { head: hTpl.map((s, i) => markCell(s, `head${i}`)), body: bTpl.map((s, i) => markCell(s, `cell${i}`)) }, roles, host: pathOf($, rootEl), sample: { originalTexts: [...hc, ...bc].map((c) => clean($(c).text())).filter(Boolean) }, columns: hc.length } };
  }
  return best ? best.rec : unsupported('table', reason);
};

/** CTA (heading + short text + a link) and content section (heading + prose) from the page's own sections. */
export function detectSections(html) {
  let $; try { $ = cheerio.load(html); } catch { return { found: {}, reasons: { cta: 'page-unreadable' } }; }
  const found = {}; const reasons = {}; const best = {};
  const sections = $('section').toArray();
  for (const s of sections) {
    if (inChrome($, s) || $(s).find('h1, details, [aria-expanded], table, form, iframe, input, ul, ol').length || $(s).parents('section').length) continue;
    if (repeatedGroups($).some((g) => $(s).has(g.parent).length && itemFields($, g.items).content?.length)) continue;
    const heads = $(s).find('h2,h3,h4').toArray().filter((h) => $(h).text().trim());
    const ps = $(s).find('p').toArray().filter((p) => clean($(p).text()).length > 0);
    const links = $(s).find('a[href]').toArray().filter((a) => clean($(a).text()));
    const total = clean($(s).text()).length;
    if (heads.length !== 1 || !ps.length) continue;
    const isCta = ps.length <= 2 && links.length >= 1 && links.length <= 2 && total < 350;
    // A prose section is a heading and paragraphs. A link or button standing on its own (outside a paragraph) is a call to action's control, and a copy would ship it with its label
    // stripped (SuperRank's home CTA block had exactly that: an empty arrow link), so such a section is not one.
    const loose = links.filter((a) => !$(a).closest('p, li').length);
    const isSection = !isCta && /^h2$/.test(heads[0].name) && ps.length >= 2 && total >= 300 && links.length <= 3 && !loose.length && !$(s).find('img').length;
    const kind = isCta ? 'cta' : isSection ? 'content-section' : null;
    if (!kind) continue;
    // CTA: its own class says so, short link text, and a closing position on the page. Prose section: inside main, a substantial but not enormous body.
    const score = kind === 'cta'
      ? (/cta|call-to-action|contact|get-started/i.test(`${$(s).attr('class') || ''} ${$(s).attr('id') || ''}`) ? 2 : 0) + (clean($(links[0]).text()).length <= 40 ? 1 : 0) + (sections.indexOf(s) >= sections.length / 2 ? 1 : 0)
      : (inMain($, s) ? 1 : 0) + (total <= 1500 ? 1 : 0) + (ps.length >= 3 ? 1 : 0);
    if (!better(score, best[kind])) continue;
    const w = $(s).clone(); const wEl = w[0]; markDecorative($, wEl);
    const wh = $(wEl).find('h2,h3,h4').toArray().find((h) => $(h).text().trim());
    const wps = $(wEl).find('p').toArray().filter((p) => clean($(p).text()));
    mark($, wEl, 'root'); mark($, wh, 'heading'); placeholderHeading($, wh, '{{HEADING}}');
    const roles = { root: { orig: pathOf($, s), deep: false }, heading: { orig: pathOf($, heads[0]), deep: false } };
    if (kind === 'cta') {
      const wl = $(wEl).find('a[href]').toArray().filter((a) => clean($(a).text()));
      mark($, wps[0], 'text'); $(wps[0]).empty().append('{{TEXT}}'); wps.slice(1).forEach((p) => $(p).remove());
      mark($, wl[0], 'link'); $(wl[0]).attr('href', '{{LINK_URL}}');
      // The CTA's title can BE its link (<a><h2>..</h2></a>): the heading slot is then the link text, and there is no separate link text to fill.
      const headingIsLink = $(wl[0]).find(wh).length > 0 || wl[0] === wh;
      if (!headingIsLink && !placeholderText($, $(wl[0]).find('*').toArray().find((e) => !elKids($, e).length && clean($(e).text())) || wl[0], '{{LINK_TEXT}}')) { reasons.cta = 'link-text-not-found'; continue; }
      stripText($, wEl, [wh, wps[0], ...wl]);
      roles.text = { orig: pathOf($, ps[0]), deep: false }; roles.link = { orig: pathOf($, links[0]), deep: !headingIsLink }; // a link that wraps the heading is compared on its own: the heading is its own role
    } else {
      mark($, wps[0], 'para'); const tpl = $.html($(wps[0]).clone().empty().append('{{TEXT}}'));
      $(wps[0]).replaceWith('{{BODY}}'); wps.slice(1).forEach((p) => $(p).remove());
      stripText($, wEl, [wh]);
      found.paraTpl = tpl;
      roles.para = { orig: pathOf($, ps[0]), deep: false };
    }
    const rec = { score, status: 'candidate', kind, wrapper: $.html(w), roles, host: pathOf($, s), sample: { originalTexts: kind === 'cta' ? [clean($(heads[0]).text()), clean($(ps[0]).text()), clean($(links[0]).text())] : [clean($(heads[0]).text()), ...ps.map((p) => clean($(p).text()))] } };
    if (kind === 'content-section') { rec.row = found.paraTpl; delete found.paraTpl; }
    best[kind] = { score }; found[kind] = rec;
  }
  if (!found.cta) reasons.cta = reasons.cta || 'no-cta-section-on-page';
  if (!found['content-section']) reasons['content-section'] = 'no-prose-section-on-page';
  return { found, reasons };
}

const ATTR_JUNK = /^(@|:|x-|v-|ng-|wire:|hx-|data-v-|data-aos|data-gsap|data-scroll|data-reveal)/; // data-reveal*: Zunkiree hides [data-reveal-stagger]:not(.revealed)>* at opacity 0; a copy placed after load is never revealed
const STYLE_JUNK = /^(opacity|transform|translate|rotate|scale|will-change)$/i;
/** Pure. Runtime leftovers are not part of a design: framework directives (@click, :class, x-*), and inline animation state captured mid-reveal (opacity, transform...). */
export function sanitizeHtml(html) {
  if (!html) return html;
  // htmlparser2, not the HTML5 fragment parser: that one DROPS a bare <tr>/<th>/<td>, which is exactly what table templates are.
  const $ = cheerio.load(html, { _useHtmlParser2: true }, false);
  // developer comments are the client's internal notes, never part of a design and never to be copied into generated output
  $.root().find('*').addBack().contents().filter((_, n) => n.type === 'comment').remove();
  $('*').each((_, el) => {
    for (const a of Object.keys(el.attribs || {})) if (ATTR_JUNK.test(a)) $(el).removeAttr(a);
    const st = el.attribs?.style;
    if (st) { const kept = st.split(';').map((d) => d.trim()).filter(Boolean).filter((d) => !STYLE_JUNK.test(d.split(':')[0].trim())); if (kept.length) $(el).attr('style', kept.join('; ')); else $(el).removeAttr('style'); }
  });
  return $.html().replace(/<\/(img|br|hr|input|source|meta|link|col|area|base|wbr|embed|track|param)>/gi, ''); // void elements take no closing tag
}
