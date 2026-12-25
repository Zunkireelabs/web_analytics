import { getFileContent, getRepoTree } from '../../github/client.js';
import { loadSiblingMarkdown, isMarkdownFile } from './markdown-native.js';
import { publicFetch } from '../../lib/public-fetch.js';
import { checkEditDesignIntegrity, pageDesignIntegrityMode, capturedClasses, pathKey } from '../../design-agent/lib/live-design-validation.js';
// Deliberately NOT importing design-drift.js: github-ops.js imports this gate, and design-drift's
// import graph (stores, db) must not be pulled into every module that pushes a branch.
const getDesignProfile = (site) => site?.url_file_map?.siteRoot?.designProfile || null;

// FINAL DESIGN-INTEGRITY GATE — the last check before ANY edit to an existing page becomes
// a commit. Placed in pushDraftBranch, beside the rendering gate and the section-
// preservation gate, because every implementer funnels through that one function: no
// generator or merge strategy can skip it and no future one has to opt in.
//
// What it checks. Only what the edit ADDS to a markup file, compared with the design that
// file already has: the file's own classes (from the base branch), the site's captured design
// vocabulary, its verified component templates and this page's captured sections. A class
// none of those contain, an inline colour/font/spacing style, or a new <style>/<script> means
// the edit extends the design instead of preserving it.
//
// What it deliberately does NOT do (documented gap, not an oversight):
//   * net-new files — there is no before-state; new pages are governed by the frontend
//     design gates (completeness + render comparison) and the structured-content renderer;
//   * non-markup files (robots, sitemap, nginx, llms.txt…);
//   * fail closed on its own plumbing: an unreadable base is "we learned nothing", same
//     contract as the section-preservation gate, never a block.
//
// PAGE_DESIGN_INTEGRITY: 'enforce' (default) blocks, 'log' records and ships, 'off' skips.
// Every decision, passes included, is recorded as evidence in log AND enforce mode so false
// positives can be measured (design-review-store.js).
const MARKUP_FILE = /\.(html?|jsx|tsx|astro|njk|liquid|md|mdx|vue|svelte|php|ejs|hbs|handlebars)$/i;
// Edits whose job IS to add a script (structured data, analytics) — the script rule is waived for them.
// Edits that add a visible content BLOCK; one that arrives with no classes is refused (checkEditDesignIntegrity's unstyled-block rule).
const BLOCK_ACTION_TYPES = new Set(['faq', 'qa-content', 'expand-content', 'internal-links', 'direct-answer', 'refresh-content']);
const SCRIPT_PERMITTED_ACTION_TYPES = new Set(['schema', 'schema-repair', 'analytics-install']);

// A page file holds only part of its page's design: layouts and components draw the rest (superrank.si's `cta__copy`), and a Markdown blog's FAQ box lives in its OTHER posts.
// All of it is the page's own design, so before a FAQ is refused they are read too: the classes on the live page, and in the FAQ blocks of the sibling posts.
async function markdownVocabulary(site, draft, path, { fetchFile, listTree, fetchPage, ref }) {
  const classesIn = (html) => [...String(html || '').matchAll(/\bclass="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean);
  const siblings = isMarkdownFile(path) ? await loadSiblingMarkdown(site, path, { getRepoTree: listTree, getFileContent: fetchFile, ref }).catch(() => []) : [];
  const blocks = siblings.flatMap((s) => s.match(/<!-- SEOAI:FAQ:START -->[\s\S]*?<!-- SEOAI:FAQ:END -->/g) || []);
  const page = draft?.input?.page || draft?.content?.page;
  const live = page ? await fetchPage(page).catch(() => '') : '';
  return [...new Set([...blocks.flatMap(classesIn), ...classesIn(live)])];
}
// The builder copies the component it SAVED from this site (design_baselines); the check must know that copy too, or it refuses the site's own design.
async function savedComponentMarkup(siteId) {
  const [{ query }, { usableComponent }] = await Promise.all([import('../../db.js'), import('../../lib/design-protection/component-reference.js')]);
  const { rows } = await query('SELECT components FROM design_baselines WHERE site_id = $1 AND components IS NOT NULL', [siteId]);
  return rows.flatMap((r) => Object.values(r.components || {}))
    .filter((c) => usableComponent(c).usable)
    .map((c) => [c.wrapper, c.row, ...(c.cells?.head || []), ...(c.cells?.body || [])].join('\n'));
}
// Lazy import: related-guides-derive pulls stores this module must not load (see the note on design-drift above).
const savedOrLiveCards = async (site, page) => (await import('./related-guides-derive.js')).liveRelatedGuidesTemplate(site, page);
const STYLE_BLOCK = /<style\b[^>]*>[\s\S]*?<\/style>/gi;

const liveHtml = async (url) => { const r = await publicFetch(url, { signal: AbortSignal.timeout(15000) }); return r.ok ? r.text() : ''; };

export async function validatePageDesignIntegrity(site, draft, files, {
  listTree = getRepoTree, fetchPage = liveHtml, fetchFile = getFileContent, ref = null, mode = pageDesignIntegrityMode(), record = null, savedMarkup = savedComponentMarkup, liveCards = savedOrLiveCards,
} = {}) {
  if (mode === 'off') return { ok: true, skipped: 'off' };
  const baseRef = ref || site?.repo_default_branch || 'main';
  const profile = getDesignProfile(site);
  const templates = site?.url_file_map?.siteRoot?.componentTemplates;

  const own = (await Promise.resolve().then(() => savedMarkup(site?.id)).catch(() => [])).join('\n'); // unreadable: nothing extra is trusted
  const ownClasses = [...own.matchAll(/\bclass="([^"]*)"/g)].flatMap((m) => m[1].split(/\s+/)).filter(Boolean);
  // A saved component's own <style>, unchanged to the character, is not new design; any other <style> still is.
  const withoutOwnStyles = (src) => (own.match(STYLE_BLOCK) || []).reduce((s, block) => s.split(block).join(''), src);

  for (const file of files) {
    if (!MARKUP_FILE.test(file.path || '')) continue;
    const existing = await fetchFile(site, file.path, baseRef).catch(() => ({ unreadable: true }));
    if (existing?.unreadable) continue; // plumbing failure: we learned nothing (fail open, as the section gate does)
    if (!existing?.content) {
      // NET-NEW page file. There is no before-state, so the vocabulary is the SITE's: its captured
      // design, verified templates and every captured page's own classes. Starts in log mode
      // (PAGE_DESIGN_INTEGRITY_NEW_FILES=log|enforce|off) so false positives are measured before it blocks;
      // the rendered check for new pages is the frontend render gate (enforced in production).
      const newMode = String(process.env.PAGE_DESIGN_INTEGRITY_NEW_FILES ?? 'log').toLowerCase();
      if (newMode === 'off') continue;
      const siteVocab = new Set();
      for (const pg of profile?.pages || []) for (const c of capturedClasses(pg.sections)) siteVocab.add(c);
      const v = checkEditDesignIntegrity({ before: '', after: file.content, profile, componentTemplates: templates, extraVocabulary: [...siteVocab], allowScripts: SCRIPT_PERMITTED_ACTION_TYPES.has(draft?.action_type) });
      if (record) {
        await Promise.resolve(record(site.id, { kind: 'integrity-new-file', actionType: draft?.action_type, draftId: draft?.id ?? null, path: file.path, mode: newMode, ok: v.ok, issues: v.issues.map((i) => ({ type: i.type, classes: (i.classes || []).slice(0, 12) })) })).catch(() => {});
      }
      if (!v.ok && newMode === 'enforce') {
        return { ok: false, reason: 'page-design-integrity-failed', path: file.path, issues: v.issues, error: `This new page would introduce design the site does not have: ${v.issues.map((i) => i.detail).join(' ')}` };
      }
      continue;
    }

    // This page's captured classes, if the capture recorded it.
    const pagePath = draft?.input?.page || draft?.content?.page || null;
    const captured = (profile?.pages || []).find((p) => pagePath && pathKey(p.url) === pathKey(pagePath));
    const after = withoutOwnStyles(file.content);
    let verdict = checkEditDesignIntegrity({
      before: withoutOwnStyles(existing.content), after, profile, componentTemplates: templates,
      extraVocabulary: [...ownClasses, ...(captured ? capturedClasses(captured.sections) : [])],
      allowScripts: SCRIPT_PERMITTED_ACTION_TYPES.has(draft?.action_type),
      blockEdit: BLOCK_ACTION_TYPES.has(draft?.action_type),
      measuredStyles: file.measuredStyles, measuredBlock: file.measuredBlock,
    });
    // expand-content too: its block is copied from the page's own live section (extractPageSectionTemplate), whose classes a layout may draw (Chayce, 2026-12-24).
    if (!verdict.ok && ['faq', 'qa-content', 'expand-content'].includes(draft?.action_type)) {
      const vocabulary = await markdownVocabulary(site, draft, file.path, { fetchFile, listTree, fetchPage, ref: baseRef });
      verdict = checkEditDesignIntegrity({ before: withoutOwnStyles(existing.content), after, profile, componentTemplates: templates, extraVocabulary: [...ownClasses, ...vocabulary, ...(captured ? capturedClasses(captured.sections) : [])], blockEdit: true, measuredStyles: file.measuredStyles, measuredBlock: file.measuredBlock });
    }
    // Link cards copy a card read from the site's live pages, which is not always saved on the site yet: that card is the site's design too.
    if (!verdict.ok && draft?.action_type === 'internal-links') {
      const live = await Promise.resolve().then(() => liveCards(site, pagePath)).catch(() => null);
      if (live) verdict = checkEditDesignIntegrity({ before: withoutOwnStyles(existing.content), after, profile, componentTemplates: { ...templates, ...live }, extraVocabulary: [...ownClasses, ...(captured ? capturedClasses(captured.sections) : [])], blockEdit: true, measuredStyles: file.measuredStyles, measuredBlock: file.measuredBlock });
    }
    if (record) {
      await Promise.resolve(record(site.id, {
        kind: 'integrity', actionType: draft?.action_type, draftId: draft?.id ?? null, path: file.path, mode,
        ok: verdict.ok, issues: verdict.issues.map((i) => ({ type: i.type, classes: (i.classes || []).slice(0, 12) })),
      })).catch(() => {});
    }
    if (!verdict.ok) {
      const summary = verdict.issues.map((i) => i.detail).join(' ');
      console.warn(`[page-design-integrity] ${mode} — ${file.path}: ${summary}`);
      if (mode === 'enforce') {
        return {
          ok: false, reason: 'page-design-integrity-failed', path: file.path, issues: verdict.issues,
          error: `This edit would extend this page's design instead of preserving it: ${summary}`,
        };
      }
    }
  }
  return { ok: true };
}
