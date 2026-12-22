import { getFileContent } from '../../github/client.js';
import { pushDraftBranch, getOrInitBatchBranch, baseBranch, batchBranchConflictError } from '../lib/github-ops.js';
import { resolveAdapter } from '../lib/url-file-map.js';
import { openPrWithSnapshot, rollbackFromSnapshot } from './lib/data-file-writer.js';
import { checkJsonPost } from '../lib/json-post.js';
import { looksLikeMarketplace } from '../lib/marketplace-post.js';
import { renderHtmlBody, stripMd } from '../lib/njk-post.js';

// Edits ONE EXISTING blog post stored as a JSON file (Zennly: src/content/business-blog/<slug>.json), found from the site's own blog settings
// (lib/json-post-target.js), so no url_file_map entry per page is needed. json-post.js creates posts; this changes only these fields of a post that exists:
//   meta-title -> title, description      faq -> faq (new questions appended)      expand-content / qa-content -> body (new sections appended)
//   internal-links -> related (new links appended)
// Everything else in the file is proven unchanged, the whole file is re-checked against the site's own post rules before it is returned, and nothing
// is ever created: a post file that is not there is refused. The template (design, schema.org, listing) is never touched.
export const meta = {
  id: 'json-post-edit',
  description: 'Edits an existing JSON blog post (title, description, FAQ, body sections, related links), proven to change nothing else in the file.',
};
export { JSON_EDIT_ACTIONS as SUPPORTED_ACTIONS } from '../lib/json-post-target.js';

const norm = (t) => String(t || '').replace(/<[^>]+>/g, ' ').replace(/[?？]\s*$/, '').replace(/\s+/g, ' ').trim().toLowerCase();
const canonical = (data) => `${JSON.stringify(data, null, 2)}\n`;
const bad = (reason, error) => ({ ok: false, reason, error });
const SECTION_HEADING = /<h[23][^>]*>([\s\S]*?)<\/h[23]>/gi;

export async function identifyTarget(site, page, config, fetchFile = getFileContent, ref = baseBranch(site)) {
  if (config?.id !== meta.id || !config.filePath) return bad('no-file-mapping', `No JSON blog post resolves for "${page || '(no page)'}".`);
  const file = await fetchFile(site, config.filePath, ref);
  if (!file) return bad('target-not-identified', `No ${config.filePath} on "${ref}": the address is not a known post, so nothing is created for it.`);
  let post; try { post = JSON.parse(file.content); } catch { return bad('invalid-edit', `${config.filePath} is not valid JSON, so it is not edited.`); }
  if (!post || typeof post !== 'object' || Array.isArray(post) || looksLikeMarketplace(post)) return bad('no-insertion-marker', `${config.filePath} is not a business-blog post in the shape this editor knows, so it is not edited.`);
  // Written back as the same JSON layout, so the diff is only the edited fields. A file laid out any other way would be reformatted: refused instead.
  if (file.content !== canonical(post)) return bad('no-insertion-marker', `${config.filePath} is not in the standard JSON layout, so writing it back would change more than the edit. Not edited.`);
  return { ok: true, file, post, filePath: config.filePath };
}

export async function isDataReady(site, page, config, fetchFile = getFileContent, ref = baseBranch(site)) {
  return (await identifyTarget(site, page, config, fetchFile, ref)).ok;
}

const headingsOf = (body) => new Set([...String(body).matchAll(SECTION_HEADING)].map((m) => norm(m[1])));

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
  const edited = editPost({ ...post, __path: urlPath }, draft, today);
  if (!edited.ok) return edited;
  const { __path, ...next } = edited.next;
  const newContent = canonical(next);
  const proof = verifyEdit(file.content, newContent, edited.changed);
  if (!proof.ok) return bad('invalid-edit', `Edit to ${filePath} failed the safety proof (${proof.error}), so it was refused.`);
  const checked = checkJsonPost(newContent);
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
