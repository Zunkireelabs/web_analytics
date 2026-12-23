import { getFileContent } from '../../github/client.js';
import { pushDraftBranch, getOrInitBatchBranch, baseBranch, batchBranchConflictError } from '../lib/github-ops.js';
import { resolveAdapter } from '../lib/url-file-map.js';
import { jsonPostConfigFor } from '../lib/json-post-target.js';
import { openPrWithSnapshot, rollbackFromSnapshot } from './lib/data-file-writer.js';
import { checkJsonPost } from '../lib/json-post.js';
import { looksLikeMarketplace, plainSection } from '../lib/marketplace-post.js';
import { renderHtmlBody, stripMd } from '../lib/njk-post.js';

// Edits ONE EXISTING blog post stored as a JSON file (Zennly: src/content/business-blog/<slug>.json), found from the site's own blog settings
// (lib/json-post-target.js), so no url_file_map entry per page is needed. json-post.js creates posts; this changes only these fields of a post that exists:
//   meta-title -> title, description      faq -> faq (new questions appended)      expand-content / qa-content -> body (new sections appended)
//   internal-links -> related (new links appended)
// Two post shapes: business posts (body is HTML) and customer posts (marketplace-post.js: plain-text `sections`, `faq` {q,a}, `sources`, `related` = post slugs).
// Everything else in the file is proven unchanged, the whole file is re-checked against the site's own post rules before it is returned, and nothing
// is ever created: a post file that is not there is refused. The template (design, schema.org, listing) is never touched.
export const meta = {
  id: 'json-post-edit',
  description: 'Edits an existing JSON blog post (title, description, FAQ, body sections, related links), proven to change nothing else in the file.',
};
export { JSON_EDIT_ACTIONS as SUPPORTED_ACTIONS } from '../lib/json-post-target.js';

const norm = (t) => String(t || '').replace(/<[^>]+>/g, ' ').replace(/[?？]\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase();

/** Pure: where each top-level field's value sits in the file text, or null when the text is not one plain JSON object with unique fields. */
function fieldSpans(raw) {
  const spans = new Map(); let depth = 0; let key = null; let start = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') {
      let j = i + 1; while (j < raw.length && raw[j] !== '"') j += raw[j] === '\\' ? 2 : 1;
      if (depth === 1 && key === null) key = JSON.parse(raw.slice(i, j + 1));
      i = j;
    } else if (ch === ':' && depth === 1 && start < 0) start = i + 1;
    else if ((ch === ',' || ch === '}') && depth === 1) {
      if (key !== null) { if (spans.has(key)) return null; spans.set(key, [start, i]); }
      key = null; start = -1; if (ch === '}') return spans;
    } else if (ch === '{' || ch === '[') depth++;
    else if (ch === '}' || ch === ']') depth--;
  }
  return null;
}

/** Pure: the file text with only the given fields' values replaced. Every other byte stays, whatever layout the file uses (the site's posts use several). */
export function writeFields(raw, next, fields) {
  const spans = fieldSpans(raw); if (!spans) return null;
  const nl = raw.includes('\r\n') ? '\r\n' : '\n';
  const unit = /^\s*\{\r?\n([ \t]+)"/.exec(raw)?.[1] || '';
  let out = raw;
  for (const f of fields.filter((k) => spans.has(k)).sort((a, b) => spans.get(b)[0] - spans.get(a)[0])) {
    const [from, to] = spans.get(f); const old = raw.slice(from, to);
    const text = JSON.stringify(next[f], null, unit).replace(/\n/g, `${nl}${unit}`);
    out = `${out.slice(0, from)}${/^\s*/.exec(old)[0]}${text}${/\s*$/.exec(old)[0]}${out.slice(to)}`;
  }
  return out;
}
const bad = (reason, error) => ({ ok: false, reason, error });
const SECTION_HEADING = /<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi;

export async function identifyTarget(site, page, config, fetchFile = getFileContent, ref = baseBranch(site)) {
  if (config?.id !== meta.id || !config.filePath) return bad('no-file-mapping', `No JSON blog post resolves for "${page || '(no page)'}".`);
  const file = await fetchFile(site, config.filePath, ref);
  if (!file) return bad('target-not-identified', `No ${config.filePath} on "${ref}": the address is not a known post, so nothing is created for it.`);
  let post; try { post = JSON.parse(file.content); } catch { return bad('invalid-edit', `${config.filePath} is not valid JSON, so it is not edited.`); }
  if (!post || typeof post !== 'object' || Array.isArray(post) || !(looksLikeMarketplace(post) || typeof post.body === 'string')) return bad('no-insertion-marker', `${config.filePath} is not a blog post in a shape this editor knows, so it is not edited.`);
  if (!fieldSpans(file.content)) return bad('no-insertion-marker', `${config.filePath} names a field twice, so one field cannot be changed safely. Not edited.`);
  return { ok: true, file, post, filePath: config.filePath };
}

export async function isDataReady(site, page, config, fetchFile = getFileContent, ref = baseBranch(site)) {
  return (await identifyTarget(site, page, config, fetchFile, ref)).ok;
}

const headingsOf = (body) => new Set([...String(body).matchAll(SECTION_HEADING)].map((m) => norm(m[1])));

// "- [Title](https://...) - note" lines of a References draft, as the post's own { label, url } sources.
const sourcesIn = (sections) => (sections || []).flatMap((s) => [...String(s?.body || '').matchAll(/\[([^\]]+)\]\((https:\/\/[^)\s]+)\)/g)].map((m) => ({ label: stripMd(m[1]), url: m[2] })));

/** Pure: the same edits for a customer post. `brand` is added to titles by the site's template, so it is never written into one. */
export function editMarketplacePost(post, draft, { brand = null, today = new Date() } = {}) {
  const c = draft.content || {}; const next = { ...post }; const changed = []; const skipped = [];
  const append = (field, items, keyOf, none) => {
    const have = new Set((post[field] || []).map(keyOf)); const add = [];
    for (const it of items) { if (have.has(keyOf(it))) skipped.push(keyOf(it)); else { have.add(keyOf(it)); add.push(it); } }
    if (!add.length) return bad(items.length ? 'already-satisfied' : 'draft-not-ready', items.length ? `Everything proposed is already in the post's ${field}.` : none);
    next[field] = [...(post[field] || []), ...add]; changed.push(field); return null;
  };
  let refused = null;
  switch (draft.action_type) {
    case 'meta-title': {
      let title = stripMd(c.selectedTitle);
      if (!title) return bad('draft-not-ready', 'No title has been selected for this draft yet — pick one of the title proposals first.');
      const suffix = /\s*\|\s*([^|]+)$/.exec(title); if (brand && suffix && norm(suffix[1]) === norm(brand)) title = title.slice(0, suffix.index);
      if (title !== post.title) { next.title = title; changed.push('title'); }
      const d = stripMd(c.metaDescription);
      if (d && d.length >= 120 && d.length <= 160 && d !== post.description) { next.description = d; changed.push('description'); }
      if (!changed.length) return bad('already-satisfied', 'The post already has this title and description.');
      break;
    }
    case 'faq':
      refused = append('faq', (c.items || []).map((it) => ({ q: stripMd(it?.question), a: stripMd(it?.answer) })).filter((f) => f.q && f.a), (f) => norm(f.q), 'The draft has no FAQ items to add.');
      break;
    case 'expand-content': case 'qa-content': {
      if (c.focus === 'external-citations') { refused = append('sources', sourcesIn(c.sections), (s) => String(s.url).replace(/\/+$/, '').toLowerCase(), 'The draft has no https sources to add.'); break; }
      const isQa = draft.action_type === 'qa-content'; const sections = [];
      for (const s of (isQa ? (c.items || []).map((i) => ({ heading: i?.question, body: i?.answer })) : c.sections || [])) {
        if (!s?.heading) continue;
        const r = plainSection(s.heading, s.body); if (r.error) return bad('draft-not-ready', `${r.error}. Nothing was written.`);
        if (!r.body.length && !r.bullets?.length) return bad('draft-not-ready', `"${s.heading}" has no text. Nothing was written.`);
        if (Array.isArray(s.table) && s.table.length) { const head = Object.keys(s.table[0]); r.table = { head, rows: s.table.map((row) => head.map((h) => String(row[h] ?? ''))) }; }
        sections.push(r);
      }
      refused = append('sections', sections, (s) => norm(s.h2), 'The draft has no sections to add.');
      break;
    }
    case 'internal-links':
      refused = append('related', c.relatedSlugs || [], (s) => s, 'This post lists other customer blog posts only, and none of the suggested links is one, so nothing was added.');
      break;
    default: return bad('unsupported-action', `${meta.id} does not write "${draft.action_type}" drafts.`);
  }
  if (refused) return refused;
  if ('updated' in post) next.updated = new Date(today).toISOString().slice(0, 10);
  return { ok: true, next, changed, skipped };
}

// The suggested links that are other posts of this same blog (their file exists), as slugs. The site's own test fails on a slug with no post.
async function relatedSlugsFor(site, draft, config, fetchFile, ref) {
  const out = [];
  for (const sg of draft.content?.suggestions || []) {
    const target = jsonPostConfigFor(site, sg?.targetUrl);
    if (target?.dir === config.dir && target.slug !== config.slug && !out.includes(target.slug) && await fetchFile(site, target.filePath, ref)) out.push(target.slug);
  }
  return out;
}

/** Pure: the edited post for one draft, or a refusal. `changed` lists the fields touched. */
export function editPost(post, draft, today = new Date()) {
  const c = draft.content || {};
  const next = { ...post }; const changed = []; const skipped = [];
  switch (draft.action_type) {
    case 'meta-title': {
      const picked = stripMd(c.selectedTitle);
      if (!picked) return bad('draft-not-ready', 'No title has been selected for this draft yet — pick one of the title proposals first.');
      const brand = /\|\s*([^|]+)$/.exec(String(post.title || ''))?.[1]?.trim();
      const title = brand && !new RegExp(`\\|\\s*${brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`).test(picked) ? `${picked} | ${brand}` : picked;
      if (title !== post.title) { next.title = title; changed.push('title'); }
      const d = stripMd(c.metaDescription);
      if (d && d.length <= 160 && d !== post.description) { next.description = d; changed.push('description'); }
      if (!changed.length) return bad('already-satisfied', 'The post already has this title and description.');
      break;
    }
    case 'faq': {
      const have = new Set((post.faq || []).map((f) => norm(f.question)));
      const add = [];
      for (const it of c.items || []) {
        const question = stripMd(it?.question); const answer = stripMd(it?.answer);
        if (!question || !answer) continue;
        if (have.has(norm(question))) { skipped.push(question); continue; }
        have.add(norm(question)); add.push({ question, answer });
      }
      if (!add.length) return bad(c.items?.length ? 'already-satisfied' : 'draft-not-ready', c.items?.length ? 'Every proposed question is already in the post.' : 'The draft has no FAQ items to add.');
      next.faq = [...(post.faq || []), ...add]; changed.push('faq');
      break;
    }
    case 'expand-content': case 'qa-content': {
      const isQa = draft.action_type === 'qa-content';
      const have = headingsOf(post.body);
      const sections = (isQa ? c.items : c.sections || []).map((s) => (isQa ? { heading: s?.question, body: s?.answer } : s)).filter((s) => {
        if (!s?.heading) return false;
        if (have.has(norm(stripMd(s.heading)))) { skipped.push(s.heading); return false; }
        have.add(norm(stripMd(s.heading))); return true;
      });
      if (!sections.length) return bad(skipped.length ? 'already-satisfied' : 'draft-not-ready', skipped.length ? `Every proposed section is already in the post: ${skipped.join('; ')}.` : 'The draft has no sections to add.');
      const html = renderHtmlBody({ sections }); if (!html.ok) return html;
      next.body = `${String(post.body).replace(/\s+$/, '')}\n${html.html}`; changed.push('body');
      break;
    }
    case 'internal-links': {
      const own = String(post.__path || '');
      const have = new Set((post.related || []).map((r) => String(r.url).replace(/\/+$/, '').toLowerCase()));
      const add = [];
      for (const sg of c.suggestions || []) {
        let url; try { const u = new URL(sg?.targetUrl, 'https://x.invalid'); url = u.pathname; } catch { continue; }
        const label = stripMd(sg?.anchorText);
        const key = url.replace(/\/+$/, '').toLowerCase();
        if (!label || !/^\/(?!\/)[a-z0-9/_-]*$/i.test(url) || have.has(key) || key === own) continue;
        have.add(key); add.push({ url, label });
      }
      if (!add.length) return bad('already-satisfied', 'Every suggested link is already in the post\'s related list, or none can be used.');
      next.related = [...(post.related || []), ...add]; changed.push('related');
      break;
    }
    default: return bad('unsupported-action', `${meta.id} does not write "${draft.action_type}" drafts.`);
  }
  if (!changed.every((k) => k in next)) return bad('invalid-edit', 'The edit would add a field the post does not have.');
  if (changed.length && 'updated' in post) next.updated = new Date(today).toISOString().slice(0, 10);
  return { ok: true, next, changed, skipped };
}

/** Pure proof: only the fields in `changed` (plus `updated`) differ between the two files. */
export function verifyEdit(oldRaw, newRaw, changed) {
  let a; let b; try { a = JSON.parse(oldRaw); b = JSON.parse(newRaw); } catch { return { ok: false, error: 'not valid JSON' }; }
  if (JSON.stringify(Object.keys(a)) !== JSON.stringify(Object.keys(b))) return { ok: false, error: 'the set or order of fields changed' };
  for (const k of Object.keys(a)) if (!changed.includes(k) && k !== 'updated' && JSON.stringify(a[k]) !== JSON.stringify(b[k])) return { ok: false, error: `"${k}" changed` };
  return { ok: true };
}

export async function computeChange(site, draft, fetchFile = getFileContent, ref = baseBranch(site), today = new Date()) {
  const page = draft.content?.page || draft.input?.page;
  const config = resolveAdapter(site, page, draft.action_type);
  if (config?.id !== meta.id) return bad('no-file-mapping', `No ${meta.id} config resolves for "${page || '(no page)'}".`);
  const id = await identifyTarget(site, page, config, fetchFile, ref);
  if (!id.ok) return id;
  const { file, post, filePath } = id;
  let urlPath = ''; try { urlPath = new URL(page).pathname.replace(/\/+$/, '').toLowerCase(); } catch { /* page is a path */ }
  const customer = looksLikeMarketplace(post);
  const relatedSlugs = customer && draft.action_type === 'internal-links' ? await relatedSlugsFor(site, draft, config, fetchFile, ref) : [];
  const edited = customer ? editMarketplacePost(post, { ...draft, content: { ...draft.content, relatedSlugs } }, { brand: site?.name, today }) : editPost({ ...post, __path: urlPath }, draft, today);
  if (!edited.ok) return edited;
  const { __path, ...next } = edited.next;
  const newContent = writeFields(file.content, next, [...edited.changed, 'updated']);
  const proof = newContent === null ? { ok: false, error: 'the file could not be split into fields' } : verifyEdit(file.content, newContent, edited.changed);
  if (!proof.ok) return bad('invalid-edit', `Edit to ${filePath} failed the safety proof (${proof.error}), so it was refused.`);
  const checked = checkJsonPost(newContent, { checkDescription: edited.changed.includes('description') });
  if (!checked.ok) return checked;
  return {
    ok: true, filePath, oldContent: file.content, newContent,
    changedRegions: edited.changed.map((f) => ({ field: f, markerName: 'AI-managed', before: JSON.stringify(post[f]).slice(0, 160), after: JSON.stringify(next[f]).slice(0, 160) })),
    skippedExisting: edited.skipped, renderMode: 'visible',
  };
}

export async function preview(site, draft) {
  const batchInfo = await getOrInitBatchBranch(site);
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  return computeChange(site, draft, getFileContent, batchInfo.exists ? batchInfo.branchName : baseBranch(site));
}

export async function apply(site, draft) {
  const batchInfo = await getOrInitBatchBranch(site);
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  const computed = await computeChange(site, draft, getFileContent, batchInfo.exists ? batchInfo.branchName : baseBranch(site));
  if (!computed.ok) return computed;
  return pushDraftBranch(site, draft, [{ path: computed.filePath, content: computed.newContent }], batchInfo);
}

const pathFor = (site, draft) => resolveAdapter(site, draft.content?.page || draft.input?.page, draft.action_type)?.filePath || null;
export async function mergeToStage(site, draft) { return openPrWithSnapshot(site, draft, pathFor(site, draft)); }
export async function rollback(site, draft) { return rollbackFromSnapshot(site, draft, pathFor(site, draft), 'portable-text-body'); }
