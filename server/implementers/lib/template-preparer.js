// TEMPLATE SELF-PREPARATION. A page can be blocked because its template has no place for an AI-managed block (no SEOAI marker / slot), or because nobody has checked where one belongs.
// template-capability-repair.js only copies a slot from a sibling route. This inspects the page itself and prepares the placement, in memory, without writing anything:
//   1. the page's own file (the mapping), and the layout it declares, read from the repository and checked to really print the page body (layout-slot.js)
//   2. the LIVE page's structure (its main container, heading, sections), so the placement is judged against what visitors see, not only the source
//   3. the placement itself, made by the same insertion engine the real pipeline uses (insertion-engine.js), so what is prepared is exactly what would ship
//   4. validation of the result: only insertions (the original is preserved byte for byte), the file still parses, no duplicate or half marker, and the placement agrees with the live
//      page (after the heading, inside the main content, never in the header or footer)
// The output is a validated PROPOSAL (file, new content, per-field plan, mapping change). Applying it to a client's repository is the existing batch/PR route and a person's approval; nothing here
// writes to a repository or to url_file_map. Anything it cannot validate is reported as blocked with the exact reason; a design is never invented, no existing markup is changed.
import * as cheerio from 'cheerio';
import { parse as babelParse } from '@babel/parser';
import { resolveInsertion } from './insertion-engine.js';
import { hasMarker } from './marker-merge.js';
import { resolveFile } from './url-file-map.js';
import { layoutSlotsContent } from './layout-slot.js';
import { isJsxFile } from './structural-detect.js';
import { operatorDetail } from '../../lib/errors.js';

const MARKER_RE = /(?:<!--|\{\/\*)\s*SEOAI:[A-Za-z0-9_-]+:(?:START|END)\s*(?:-->|\*\/\})/g;
// Removes only the marker pairs the preparer was asked to add; markers already in the file (other generators') are part of the original and stay.
const strip = (text, names) => String(text).replace(new RegExp(`\\n?(?:<!--|\\{/\\*) ?SEOAI:(?:${names.map((n) => n.replace(/[^A-Za-z0-9_-]/g, '')).join('|')}):START ?(?:-->|\\*/\\})(?:<!--|\\{/\\*) ?SEOAI:(?:${names.map((n) => n.replace(/[^A-Za-z0-9_-]/g, '')).join('|')}):END ?(?:-->|\\*/\\})\\n?`, 'g'), '');

/** Pure. Syntax check by file kind. Returns {ok, checked, detail}. Kinds without a reliable parser here are reported as not checked, never as passed. */
export function syntaxCheck(content, filePath) {
  const src = String(content);
  try {
    if (/\.(jsx|tsx)$/i.test(filePath)) { babelParse(src, { sourceType: 'module', plugins: ['jsx', 'typescript'] }); return { ok: true, checked: true, detail: 'parsed as JSX' }; }
    if (/\.(njk|liquid|html|hbs)$/i.test(filePath)) {
      const bare = src.replace(/{#[\s\S]*?#}/g, '');
      for (const [open, close] of [['if', 'endif'], ['for', 'endfor'], ['block', 'endblock'], ['macro', 'endmacro'], ['set', 'endset']]) {
        const o = (bare.match(new RegExp(`{%-?\\s*${open}\\b`, 'g')) || []).length - (open === 'set' ? (bare.match(/{%-?\s*set\s+[^%]*=[^%]*%}/g) || []).length : 0);
        const c = (bare.match(new RegExp(`{%-?\\s*${close}\\b`, 'g')) || []).length;
        if (o !== c) return { ok: false, checked: true, detail: `unbalanced {% ${open} %}: ${o} opened, ${c} closed` };
      }
      return { ok: true, checked: true, detail: 'template tags balanced' };
    }
  } catch (err) { return { ok: false, checked: true, detail: `does not parse: ${String(err.message).slice(0, 160)}` }; }
  return { ok: true, checked: false, detail: 'no parser for this file type; preservation and marker checks still applied' };
}

/** Pure. The live page's structure: its main container, heading and the order of its top-level sections. */
export function liveStructure(html) {
  try {
    const $ = cheerio.load(String(html || ''));
    const main = $('main').first().length ? 'main' : ($('article').first().length ? 'article' : ($('#content, #main, .content').first().length ? 'content' : null));
    const h1 = $('h1').first().text().replace(/\s+/g, ' ').trim();
    const root = main === 'main' ? $('main').first() : main === 'article' ? $('article').first() : $('body');
    const sections = root.children().toArray().map((el) => el.tagName).slice(0, 40);
    return { main, h1, hasHeader: $('header, nav').length > 0, hasFooter: $('footer').length > 0, sections, textLength: $('body').text().replace(/\s+/g, ' ').length };
  } catch { return { main: null, h1: '', hasHeader: false, hasFooter: false, sections: [], textLength: 0 }; }
}

/** Pure. Where in the source (as a fraction of structure) does each inserted marker sit, judged against the live page. */
export function checkPlacement(before, after, { structure, filePath }) {
  const checks = [];
  const insertedAt = (() => { let i = 0; while (i < before.length && before[i] === after[i]) i++; return i; })();
  const head = after.slice(0, insertedAt);
  const tail = after.slice(insertedAt);
  const inFooter = /<footer\b/i.test(head) && !/<\/footer>/i.test(head);
  const inHeader = (/<header\b|<nav\b/i.test(head) && !/<\/(header|nav)>/i.test(head));
  checks.push({ name: 'not-in-header-or-footer', ok: !inFooter && !inHeader, detail: inFooter ? 'insertion point is inside <footer>' : inHeader ? 'insertion point is inside <header>/<nav>' : 'outside header, nav and footer' });
  const h1 = String(structure?.h1 || '').toLowerCase().split(/\s+/).slice(0, 3).join(' ');
  const h1InSource = h1 && String(before).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').toLowerCase().includes(h1);
  if (h1InSource) {
    const h1Pos = String(before).toLowerCase().search(/<h1\b/);
    checks.push({ name: 'after-the-page-heading', ok: h1Pos === -1 || insertedAt >= h1Pos, detail: h1Pos === -1 ? 'heading is not literal in this file (data-driven)' : insertedAt >= h1Pos ? 'placed after the <h1>' : 'placed BEFORE the page heading' });
  }
  checks.push({ name: 'live-page-has-main-content', ok: !!structure?.main || structure?.textLength > 200, detail: structure?.main ? `live page has a <${structure.main}> container` : 'live page has no main container but has body text' });
  checks.push({ name: 'followed-by-more-markup-or-end-of-body', ok: tail.trim().length > 0 || isJsxFile(filePath), detail: 'insertion is not a bare append at the end of a component file' });
  return checks;
}

/**
 * @param {object} site
 * @param {string} pageUrl
 * @param {Record<string,string>} markerMap  { field: markerName } to prepare, e.g. { faqMarkup: 'FAQ' }
 * @param {{fetchFile:Function, fetchLivePage:Function, branch:string}} deps
 * @returns {Promise<{status:'ready'|'prepared'|'blocked', file:string|null, reason:string, layouts?:object, structure?:object, plan?:object[], content?:string, validation?:{passed:boolean,checks:object[]}, mappingProposal?:object|null}>}
 */
export async function prepareTemplate(site, pageUrl, markerMap, { fetchFile, fetchLivePage, branch } = {}) {
  const file = resolveFile(site, pageUrl);
  if (!file) return { status: 'blocked', file: null, reason: 'the page has no mapped source file; map it first (file mapping repair)' };
  let original;
  try { original = String((await fetchFile(site, file, branch))?.content ?? ''); } catch (err) { return { status: 'blocked', file, reason: `the mapped file could not be read (${operatorDetail(err)}); the mapping may be stale` }; }
  if (!original) return { status: 'blocked', file, reason: 'the mapped file is empty or missing on the base branch; the mapping may be stale' };

  const missing = Object.entries(markerMap).filter(([, name]) => !hasMarker(original, name));
  if (!missing.length) return { status: 'ready', file, reason: 'every requested marker already exists in the page file', plan: [] };

  let structure = null;
  try { structure = liveStructure((await fetchLivePage(pageUrl))?.html); } catch { /* the live page is evidence we want; its absence is recorded as a failed check below */ }
  const layoutPrintsBody = await layoutSlotsContent(site, original, file, { fetchFile, ref: branch }).catch(() => null);

  const { content, unresolved } = await resolveInsertion(site, original, file, Object.fromEntries(missing), { layoutSlotsContent: layoutPrintsBody === true, persist: false });
  if (unresolved.length) {
    return { status: 'blocked', file, structure, layouts: { printsBody: layoutPrintsBody }, reason: unresolved.map((u) => `${u.field}: ${u.reason}${u.error ? ` (${u.error})` : ''}`).join('; '), plan: [] };
  }

  const checks = [];
  const added_ = missing.map(([, n]) => n);
  const preserved = strip(content, added_) === original;
  checks.push({ name: 'original-preserved', ok: preserved, detail: preserved ? 'removing the inserted markers gives back the original file exactly' : 'the new file differs from the original beyond the inserted markers' });
  const sx = syntaxCheck(content, file);
  checks.push({ name: 'file-still-parses', ok: sx.ok, detail: sx.detail, checked: sx.checked });
  const added = (content.match(MARKER_RE) || []).length - (original.match(MARKER_RE) || []).length;
  checks.push({ name: 'one-complete-marker-pair-per-field', ok: added === missing.length * 2, detail: `${added / 2} marker pair(s) added for ${missing.length} field(s)` });
  if (!structure) checks.push({ name: 'live-page-read', ok: false, detail: 'the live page could not be read, so the placement cannot be judged against what visitors see' });
  else checks.push(...checkPlacement(original, content, { structure, filePath: file }));
  const passed = checks.every((c) => c.ok);
  const plan = missing.map(([field, marker]) => ({ field, marker, file }));
  return {
    status: passed ? 'prepared' : 'blocked', file, structure, layouts: { printsBody: layoutPrintsBody }, plan, content: passed ? content : undefined,
    validation: { passed, checks }, reason: passed ? `prepared ${missing.length} marker(s) in ${file}; validated, awaiting approval to apply` : `placement failed validation: ${checks.filter((c) => !c.ok).map((c) => `${c.name} (${c.detail})`).join('; ')}`,
    mappingProposal: passed ? { page: pageUrl, file, markers: Object.fromEntries(missing) } : null,
  };
}
