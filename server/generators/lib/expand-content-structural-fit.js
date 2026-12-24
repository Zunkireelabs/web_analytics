import { getFileContent, defaultBranchName } from '../../github/client.js';
import { resolveFile, resolveAdapter } from '../../implementers/lib/url-file-map.js';
import { detectInsertionPoint } from '../../implementers/lib/structural-detect.js';
import { layoutSlotsContent } from '../../implementers/lib/layout-slot.js';

// Real production incident, confirmed 2026-09-22 (Admizz Education, site
// 8862): 116 abandoned expand-content drafts, none matching any existing
// attempt-classification.js RULE, all sharing one real structural cause —
// these pages (country/city landing pages built on CountryPageTemplate /
// NepalVariantTemplate) are entirely data-object-driven: page.tsx builds one
// local `const nepalData = {...}` and returns a single self-closing
// `<CountryPageTemplate data={nepalData} .../>` with no free-form JSX body
// region at all. structural-detect.js's detectInsertionPoint already knows
// this correctly ('self-closing-root-no-body' / 'no-jsx-return-found') —
// but only implementers/lib finds out AFTER a full LLM generation has
// already run and a draft has already been created and abandoned. Every one
// of those 116 abandons paid a real LLM call for content that could never
// be inserted.
//
// This is the SAME check, run once at generation time instead of apply
// time: real cost is saved (no LLM call for a page this can never write
// to), and the caller gets an honest, immediate, specific refusal instead
// of a draft that silently fails hours or days later. A page-data-object-
// shaped page genuinely has no free-prose region — expand-content cannot
// apply there without a template change (a design/product decision, not a
// content-generation one, and out of scope for this generator to make
// unilaterally per CLAUDE.md's design-preservation rule).
//
// Return contract, same shape as generators/lib/faq-data-source.js's
// findRealFaqDataSource (an established convention in this codebase):
//   { ok: true }                       — safe to proceed, structurally compatible
//   { ok: false, reason, detail }      — genuinely incompatible, refuse with this message
//   null                                — couldn't check (no repo, no mapping, fetch failed) —
//                                          a capability gap, not evidence either way; caller
//                                          proceeds unchanged rather than blocking on an
//                                          inability to verify
/**
 * Pure. A layout-driven page (Eleventy/Jekyll `layout:` + hero/intro/points front matter) whose body is empty or only template tags. Such a page has a body region
 * only if its layout outputs `{{ content }}` (layout-slot.js); that is decided from the layout file, not from the page.
 */
export function isDataDrivenTemplatePage(content) {
  const src = String(content || '');
  const fm = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(src);
  if (!fm || !/^layout\s*:/m.test(fm[0])) return false;
  const body = src.slice(fm[0].length).replace(/{#[\s\S]*?#}|{%[\s\S]*?%}|{{[\s\S]*?}}|<!--[\s\S]*?-->|<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  return body.length < 120;
}

// A page whose front matter already declares `faqs:`/`faq:` has its layout render that as a visible FAQ and as FAQPage JSON-LD. A second FAQ block in the body would duplicate both.
const declaresFrontMatterFaq = (content) => { const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(String(content || '')); return !!fm && /^faqs?\s*:/m.test(fm[1]); };

// A page that is one self-closing template call has no JSX body, but its data object may hold the content the template renders in the site's own style: expanded
// sections and internal links go there (adapters/page-data-object.js). True when that route is configured for the page, or is the evident one (a `sections` array).
async function dataObjectRoute(site, pageUrl, actionType) {
  if (actionType !== 'expand-content' && actionType !== 'internal-links') return false;
  if (resolveAdapter(site, pageUrl, actionType)?.id === 'page-data-object') return true;
  const { canHandleInternalLinks, canHandleExpandContent } = await import('../../implementers/adapters/page-data-object.js');
  return (actionType === 'expand-content' ? canHandleExpandContent : canHandleInternalLinks)(site, pageUrl);
}

export async function checkExpandContentStructuralFit(site, pageUrl, { actionType = 'expand-content', fetchLayout = layoutSlotsContent, dataObject = dataObjectRoute } = {}) {
  if (!site?.repo_owner || !site?.repo_name) return null;
  // A post kept as its own JSON file is edited there (json-post-edit), not in the page file: judging the route file refused every such post (it matched the site's catch-all route).
  if (resolveAdapter(site, pageUrl, actionType)?.id === 'json-post-edit') return { ok: true };
  const filePath = resolveFile(site, pageUrl);
  if (!filePath) return null;

  const file = await getFileContent(site, filePath, defaultBranchName(site)).catch(() => null);
  if (!file) return null;

  const result = detectInsertionPoint(file.content, filePath);
  if (result.ok) return { ok: true };

  if ((result.reason === 'no-confident-html-container' || result.reason === 'no-fragment-body') && isDataDrivenTemplatePage(file.content)) {
    // The body is empty or tiny. Whether that is a dead end depends on the layout, not on the page: if the layout outputs `{{ content }}`, the body is an existing slot
    // of the design and writing into it is a content edit, not a template change.
    const slots = await fetchLayout(site, file.content, filePath).catch(() => null);
    if (slots === true) {
      if (actionType === 'faq' && declaresFrontMatterFaq(file.content)) {
        return {
          ok: false,
          reason: 'front-matter-faq-already-rendered',
          detail: `${filePath} already declares its FAQ in front matter, which its layout renders as a visible FAQ and as FAQPage schema. A second FAQ block would duplicate both.`,
        };
      }
      return detectInsertionPoint(file.content, filePath, { layoutSlotsContent: true }).ok ? { ok: true } : null;
    }
    if (slots === null) return null; // the layout could not be read: nothing proven either way, so do not block on it
    return {
      ok: false,
      reason: 'data-driven-template-page',
      detail: `${filePath} has no free-form body region to expand: its content is front-matter data and its layout does not output the page body (no {{ content }}). ` +
        `Writing prose would need a new slot in that layout, a template change that has to be proposed and approved separately.`,
    };
  }

  if (result.reason !== 'self-closing-root-no-body' && result.reason !== 'no-jsx-return-found') {
    // A different structural problem (e.g. genuinely unsupported file type)
    // — not this check's concern; let the existing apply-time path surface
    // it as it always has, rather than this generator guessing at a reason
    // it isn't specifically about.
    return { ok: true };
  }

  if (await Promise.resolve(dataObject(site, pageUrl, actionType)).catch(() => false)) return { ok: true };

  return {
    ok: false,
    reason: result.reason,
    detail: `${filePath} has no free-form body region to expand — its content is entirely defined by a data object ` +
      `passed to a shared template component (${result.error}). Expanding this page's content would require adding ` +
      `a new field to that template, which is a design/template change, not a content edit — expand-content cannot ` +
      `safely apply here until that ships.`,
  };
}
