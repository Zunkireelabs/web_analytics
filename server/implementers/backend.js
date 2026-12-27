import { enrichSuggestionsWithMeta } from './lib/target-meta.js';
import { liveRelatedGuidesTemplate } from './lib/related-guides-derive.js';
import { relatedTemplatesFor } from './lib/card-styles.js';
import { standardPlacementFor } from './lib/section-order.js';
import { documentQaPlacement, DOCUMENT_QA_TEMPLATE, placeInImportedBody, layoutPrintsBodyBelowFooter } from './lib/expand-placement.js';
import { resolveFile, resolveActionFile, resolveLineKeys, resolveSiteRootFile, resolveMarkers, resolveLinkDataSources, isPageMapped, MARKER_FIELD_BY_ACTION_TYPE } from './lib/url-file-map.js';
import { isTemplatedSitemap } from './lib/sitemap-guard.js';
import { detectBuildGeneratedSitemap, generatedSitemapMessage } from './lib/sitemap-generator-detect.js';
import { guardSiteRootWrite, isTemplatedFile } from './lib/site-root-write-guard.js';
import { indexNowTargetPath } from './lib/indexnow-file.js';
import { keyFileContent } from '../lib/indexnow.js';
import { computeBlogPaginationMerge, pushBlogPaginationBranch, previewLiveBlogPagination } from './lib/blog-pagination-inject.js';
import { pushDraftBranch, openPrForBranch, getOrInitBatchBranch, resolveBatchBranch, baseBranch, batchBranchConflictError } from './lib/github-ops.js';
import { getFileContent, getRepoTree } from '../github/client.js';
import { stripManagedMarkers } from '../lib/managed-markers.js';
import { templateKeyFor } from '../lib/design-protection/template.js';
import { loadVerifiedComponents, loadBaselineTokens } from '../lib/design-protection/store.js';
import { MARKDOWN_NATIVE_TYPES, isMarkdownFile, canUseCapturedTemplateInstead, learnMarkdownConventions, renderMarkdownNative, placeMarkdownMarker, loadSiblingMarkdown, planMarkdownTitleField, hasFrontMatter, expandedContentBelowClosingSection } from './lib/markdown-native.js';
import { searchRepoLocalForStrings } from './lib/repo-local-search.js';
import { planRedirect } from './lib/redirect-writer.js';
import { planSecurityHeaders } from './lib/host-headers-writer.js';
import { HEADER_BY_KEY } from '../generators/security-headers.js';
import { buildMergeValues, newSectionsOnly, isInlineContentPage, spliceMarkers, getMarkerContent, ANALYTICS_PROVIDER_FIELDS, findMarkerCorruption, findUnbalancedBlockHtml } from './lib/marker-merge.js';
import { resolveInsertion, buildUnresolvedInsertionFailure } from './lib/insertion-engine.js';
import { addRelated, relatedEntries } from './lib/related-front-matter.js';
import { validatePageDesignIntegrity } from './lib/page-design-integrity-gate.js';
import { pageDesignIntegrityMode } from '../design-agent/lib/live-design-validation.js';
import { layoutSlotsContent, layoutSourceFor, layoutTitleKeysFor, importedBodyPath } from './lib/layout-slot.js';
import { isJsxFile } from './lib/structural-detect.js';
import { loadExpandStructurePrior } from '../design-agent/lib/expand-structure-loader.js';
import { classifyPageType } from '../design-agent/live-analysis/schema.js';
import { spliceHashBlock, validateNginxBraces, getHashMarkerContent, ensureHashMarker, locationsDroppingServerHeaders } from './lib/hash-marker-merge.js';
import { patchSoftNotFoundFallback } from './lib/soft-404-inject.js';
import { patchRedirectChain } from './lib/redirect-chain-nginx-inject.js';
import { removeUrlsFromSitemap } from './lib/sitemap-removal-inject.js';
import { injectHtmlLang, getHtmlTag } from './lib/html-lang-inject.js';
import { injectTemplateBreadcrumbs, hasTemplateBreadcrumbs } from './lib/template-breadcrumbs.js';
import { setViewportMeta, getViewportMeta } from './lib/viewport-inject.js';
import { rewriteHref, stripLink, getAnchorsForHref, hrefVariants } from './lib/href-rewrite-inject.js';
import { inspectRenderMode, hasExistingFaqSchema, CONFIDENCE_THRESHOLD, INSPECTABLE_ACTION_TYPES } from './lib/render-inspector.js';
import { siteOriginFor } from '../agents/lib/site-domain.js';
import { fetchHtml } from '../agents/lib/page-content.js';
import { decideFaqRenderMode, checkSchemaOnlyFaqMatchesVisible, faqSchemaRequiresVisible } from './lib/faq-render-mode.js';
import { learnHtmlFaqTemplate } from '../generators/lib/html-faq-learn.js';
import { learnSectionSignals } from './lib/section-signals.js';
import { COMPONENT_TEMPLATE_KEY, siteHasUsableDesignProfile, checkDesignIntegrityGate, resolvePageComponentTemplate, lacksDesignBaseline } from './lib/design-drift.js';
import { designGateMode } from '../design-agent/lib/design-completeness.js';
import { gateModeFor } from '../lib/site-policy.js';
import { checkResponsivePreview, describeResponsiveRegressions } from '../generators/lib/responsive-preview-gate.js';
import { checkStyleFidelity, styleFidelityMode, describeStyleIssues, repairStyleIssues } from '../generators/lib/style-fidelity-gate.js';
import { resolveStylePageUrl } from '../generators/lib/stage-page-url.js';
import { measurePageLook } from '../generators/lib/page-look.js';
import { discoverPaginationRoutes, matchPaginationRoute } from './lib/pagination-routes.js';
import { checkSharedTemplateWrite } from './lib/action-scope.js';
import { detectConflictMarkers } from './lib/conflict-marker-check.js';
import { safeMessage } from '../lib/errors.js';
import { hasDangerousReference, hasExternalReferences, findIdScopesInOrder, classifyScopeCountMismatch, applyScopeRenames, planOwnedIdRemoval, SVG_PAINT_DEF_TAGS } from './lib/duplicate-id-inject.js';
import { computeSchemaRepairMerge, pushSchemaRepairBranch, previewLiveSchemaRepair } from './lib/schema-repair-inject.js';
import { computeContentIntegrityMerge, pushContentIntegrityBranch, previewLiveContentIntegrity } from './lib/content-integrity-inject.js';
import { computeAltTextMerge, pushAltTextBranch, previewLiveAltText } from './lib/alt-text-inject.js';
import { computeBlogImageMerge, pushBlogImageBranch, previewLiveBlogImage } from './lib/blog-image-inject.js';
import { computeSitemapExcludeMerge, pushSitemapExcludeBranch, previewLiveSitemapExclude } from './lib/sitemap-frontmatter-exclude-inject.js';
import { findRootObjectBounds, findObjectFieldRange, findArrayFieldRange, findScalarFieldRange, removeArrayItemByField, spliceScalarField, assertValidContent } from './adapters/lib/js-data-splice.js';
import { ownDomains, hostnameOf } from '../agents/lib/site-domain.js';


export const meta = {
  id: 'backend',
  name: 'Backend/SEO Implementer',
  description: 'Applies machine-readable draft content (schema markup, meta tags, FAQ schema, internal links, llms.txt/robots.txt, security headers, html lang, sitemap additions) as a real pull request.',
  handles: ['schema', 'meta-title', 'faq', 'internal-links', 'llms-txt', 'security-headers', 'html-lang', 'viewport', 'robots-fix', 'robots-bootstrap', 'indexnow', 'redirect-fix', 'redirect-add', 'broken-link-fix', 'canonical', 'open-graph', 'expand-content', 'refresh-content', 'qa-content', 'table', 'cta', 'sitemap', 'sitemap-removal', 'sitemap-frontmatter-exclude', 'blog-pagination', 'analytics-install', 'duplicate-id-fix', 'breadcrumbs', 'schema-repair', 'alt-text', 'content-integrity-repair', 'blog-image', 'soft-404-nginx', 'redirect-chain-nginx', 'compression-nginx'],
};

// Every backend.js type with a real merge strategy — see lib/marker-merge.js
// for why (a literal splice between human-placed marker comments, the one
// merge approach that never requires parsing an unknown site's real
// templating syntax). schema is a single self-contained JSON-LD block, same
// shape as faq's; internal-links renders its suggestion list to a
// deterministic <ul> first (see marker-merge.js's renderLinksHtml) — neither
// needs a different mechanism, just its own marker name and value-builder.
// Exported so server/scripts/bootstrap-structural-markers.js (the
// onboarding/migration warm-cache tool) iterates the SAME real set of
// marker-merge action types this implementer actually handles, rather than
// keeping its own independent, driftable copy of the list.
// Visible body blocks that may use an empty page body when the layout slots it (layout-slot.js). FAQ stays out: a layout-driven page declares its own FAQ in front matter.
const BODY_SLOT_ACTION_TYPES = new Set(['expand-content', 'refresh-content', 'qa-content', 'internal-links', 'table', 'cta']);

export const MARKER_MERGE_TYPES = new Set(['meta-title', 'faq', 'schema', 'internal-links', 'canonical', 'open-graph', 'expand-content', 'refresh-content', 'qa-content', 'table', 'cta', 'analytics-install', 'breadcrumbs']);

// MARKER_FIELD_BY_ACTION_TYPE (imported above, from url-file-map.js — the
// same table PLATFORM_DEFAULT_MARKERS now builds its defaults from) is used
// here only to build an accurate, type-specific example in the "no markers
// configured" error below, never hardcoded to one type regardless of which
// draft actually triggered it. analytics-install has no single static field
// — see ANALYTICS_PROVIDER_FIELDS (marker-merge.js): each provider
// (ga4/facebook-pixel) gets its own field/marker so two analytics-install
// drafts for different providers don't clobber each other's marker on apply.
function markerConfigExample(actionType, provider) {
  const field = actionType === 'analytics-install'
    ? (ANALYTICS_PROVIDER_FIELDS[provider] || Object.values(ANALYTICS_PROVIDER_FIELDS).join('" and "'))
    : (MARKER_FIELD_BY_ACTION_TYPE[actionType] || 'field');
  return { field, marker: field.toUpperCase() };
}

// llms-txt is site-level, not per-page — draft.content.llmsTxt/robotsDirectives
// are already full raw file-body strings (server/generators/llms-txt.js), so
// this is a straight file write with zero content transformation needed. The
// only unknown is *where* those files live in this site's repo, which
// site.url_file_map.siteRoot answers explicitly.
async function pushLlmsTxtBranch(site, draft, batchInfo) {
  const llmsPath = resolveSiteRootFile(site, 'llmsTxt');
  if (!llmsPath) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.llmsTxt is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const readFile = (p) => getFileContent(site, p, baseBranch(site));
  // A whole-file overwrite must not drop a template's front matter (its permalink), nor create a second source for a URL that another file
  // already produces: see lib/site-root-write-guard.js.
  const guard = await guardSiteRootWrite({ path: llmsPath, kind: 'llms', readFile });
  if (!guard.ok) return guard;
  const files = [{ path: llmsPath, content: guard.mode === 'keep-front-matter' ? `${guard.frontMatter}${draft.content.llmsTxt}` : draft.content.llmsTxt }];

  const robotsPath = resolveSiteRootFile(site, 'robotsTxt');
  if (robotsPath && draft.content.robotsDirectives) {
    // The robots rewrite is a full overwrite. A robots TEMPLATE (zennly's robots.njk) carries a production-only guard and a permalink that an
    // overwrite would destroy, so a templated or unreadable robots file is left alone and only llms.txt is written.
    const currentRobots = await readFile(robotsPath).catch(() => null);
    if (currentRobots && !isTemplatedFile(currentRobots.content)) {
      files.push({ path: robotsPath, content: draft.content.robotsDirectives });
    }
  }
  return pushDraftBranch(site, draft, files, batchInfo);
}

// sitemap is site-level like llms-txt, and draft.content.sitemapXml is
// already the complete new file body (server/generators/sitemap.js merges
// existing entries + missing URLs itself, additive-only) — a straight file
// write, zero content transformation here, same shape as pushLlmsTxtBranch.
async function pushSitemapBranch(site, draft, batchInfo) {
  const path = resolveSiteRootFile(site, 'sitemap');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.sitemap is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  // Never replace a template that generates the sitemap with a frozen XML list (see lib/sitemap-guard.js).
  const current = await getFileContent(site, path, baseBranch(site));
  if (current && isTemplatedSitemap(current.content)) {
    return { ok: false, reason: 'generated-sitemap', error: `${path} is a template that generates the sitemap, not a static sitemap.xml — writing XML into it would stop new pages from being listed. Fix the page's own sitemap setting instead, or map a static sitemap file.` };
  }
  // ...nor one the site's own build regenerates: the write would be overwritten at the next build (see lib/sitemap-generator-detect.js).
  const generator = await detectBuildGeneratedSitemap((p) => getFileContent(site, p, baseBranch(site)));
  if (generator.generated) return { ok: false, reason: 'generated-sitemap', error: generatedSitemapMessage(path, generator.reason) };
  return pushDraftBranch(site, draft, [{ path, content: draft.content.sitemapXml }], batchInfo);
}

// The removal counterpart to pushSitemapBranch above — unlike that one
// (whose sitemapXml is already the complete new body, computed additively
// by generators/sitemap.js at draft time), this has to re-fetch the LIVE
// sitemap here and remove the exact matching <url> block(s) fresh, since
// the whole point is reacting to whatever the sitemap currently says, not
// whatever it said when the draft was first generated. All-or-nothing
// (implementers/lib/sitemap-removal-inject.js): any requested URL that's no
// longer found as an exact entry refuses the WHOLE draft rather than
// silently removing only some of it.
async function computeSitemapRemovalMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'sitemap');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.sitemap is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const removed = removeUrlsFromSitemap(file.content, draft.content.removeUrls);
  if (!removed.ok) return removed;
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: removed.newContent,
    changedRegions: [{ field: 'removedUrls', before: draft.content.removeUrls.join(', '), after: '(removed)' }],
  };
}

async function pushSitemapRemovalBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeSitemapRemovalMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveSitemapRemoval(site, draft) {
  const path = resolveSiteRootFile(site, 'sitemap');
  if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.sitemap is not configured.' };
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'removedUrls', content: file.content }] };
}

// Real, hash-comment-marker splice for the nginx security-headers block —
// nginx doesn't understand `<!-- -->`, so this can't reuse marker-merge.js's
// BLOCK convention. No auto-insert of a missing marker (see
// hash-marker-merge.js) and a string-level brace-balance guardrail
// (validateNginxBraces) before this ever returns ok, since there's no way to
// run a real `nginx -t` here (pure REST writes, no clone, no nginx binary).
// Shared by preview() and apply(), same "can never diverge" discipline as
// computeMarkerMerge.
// Sites not served by a mapped nginx config (Vercel, Netlify, Cloudflare Pages, Apache, Next.js) go through
// lib/host-headers-writer.js, which edits whichever of those files the repo already has.
async function computeHostSecurityHeadersMerge(site, draft, beforeRef) {
  const c = draft.content || {};
  const headers = Array.isArray(c.headers) && c.headers.length
    ? c.headers
    : (c.headersIncluded || []).map((k) => HEADER_BY_KEY[k]).filter(Boolean);
  let tree;
  try { tree = await getRepoTree(site, beforeRef); } catch (err) {
    const { message } = safeMessage('backend.computeHostSecurityHeadersMerge', err, 'the repository file list is temporarily unavailable');
    return { ok: false, reason: 'repo-tree-unavailable', error: message };
  }
  const plan = await planSecurityHeaders({ files: tree.files, read: async (path) => (await getFileContent(site, path, beforeRef))?.content ?? null, headers });
  if (!plan.ok) return plan;
  const conflict = detectConflictMarkers(plan.oldContent);
  if (conflict) return conflict;
  return {
    ok: true, filePath: plan.filePath, oldContent: plan.oldContent, newContent: plan.newContent,
    changedRegions: [{ field: 'headers', before: '', after: `${plan.added.join(', ')} (${plan.format})` }],
  };
}

async function computeSecurityHeadersMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) return computeHostSecurityHeadersMerge(site, draft, beforeRef);
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const placed = ensureHashMarker(file.content, 'SECURITY-HEADERS');
  if (!placed.ok) return placed;
  if (placed.inserted) {
    // nginx drops server-level add_header inside any location that sets its own; a block placed at server level would deploy and never reach those pages.
    const dropped = locationsDroppingServerHeaders(file.content);
    if (dropped.length) {
      return { ok: false, reason: 'headers-not-inherited', error: `nginx does not inherit server-level headers inside a location that sets its own add_header (${dropped.slice(0, 4).join(', ')}), so a headers block added here would not reach those pages. The headers have to be repeated in those locations by hand.` };
    }
  }
  const spliced = spliceHashBlock(placed.content, 'SECURITY-HEADERS', draft.content.nginxBlock);
  if (!spliced.ok) return spliced;
  const validated = validateNginxBraces(spliced.newContent);
  if (!validated.ok) return validated;
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: spliced.newContent,
    changedRegions: [{ field: 'nginxBlock', markerName: 'SECURITY-HEADERS', before: spliced.changedRegion.before, after: spliced.changedRegion.after }],
  };
}

async function pushSecurityHeadersBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeSecurityHeadersMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveSecurityHeaders(site, draft) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) {
    const merged = await computeHostSecurityHeadersMerge(site, draft, baseBranch(site));
    return merged.ok ? { ok: true, filePath: merged.filePath, live: false, changedRegions: merged.changedRegions } : merged;
  }
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  const content = getHashMarkerContent(file.content, 'SECURITY-HEADERS');
  if (content === null) {
    return { ok: false, reason: 'no-insertion-marker', error: `No SEOAI:SECURITY-HEADERS marker found in ${path} — it may have been removed or overwritten since this draft was implemented.` };
  }
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'nginxBlock', markerName: 'SECURITY-HEADERS', content }] };
}

// Real, hash-comment-marker splice for the nginx response-compression block
// — same mechanism as computeSecurityHeadersMerge just above (its own
// `# SEOAI:COMPRESSION:START/END` marker pair, splices draft.content.nginxBlock
// verbatim, same brace-balance guardrail since there's still no way to run a
// real `nginx -t` here). Kept as its own dedicated marker rather than reusing
// SECURITY-HEADERS: compression and security headers are independent
// concerns a site could onboard one without the other, and splicing two
// unrelated features through one shared marker region would make either
// draft silently clobber whatever the other last wrote there.
async function computeCompressionMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.nginxConfig is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const placed = ensureHashMarker(file.content, 'COMPRESSION');
  if (!placed.ok) return placed;
  const spliced = spliceHashBlock(placed.content, 'COMPRESSION', draft.content.nginxBlock);
  if (!spliced.ok) return spliced;
  const validated = validateNginxBraces(spliced.newContent);
  if (!validated.ok) return validated;
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: spliced.newContent,
    changedRegions: [{ field: 'nginxBlock', markerName: 'COMPRESSION', before: spliced.changedRegion.before, after: spliced.changedRegion.after }],
  };
}

async function pushCompressionBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeCompressionMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveCompression(site, draft) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.nginxConfig is not configured.' };
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  const content = getHashMarkerContent(file.content, 'COMPRESSION');
  if (content === null) {
    return { ok: false, reason: 'no-insertion-marker', error: `No SEOAI:COMPRESSION marker found in ${path} — it may have been removed or overwritten since this draft was implemented.` };
  }
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'nginxBlock', markerName: 'COMPRESSION', content }] };
}

// Not marker-based (no human ever places a marker for this — it's a single
// existing line, not a region to insert into) — an exact-text splice that
// refuses rather than guesses if the live file doesn't contain precisely the
// line this fix knows how to rewrite (see lib/soft-404-inject.js). Same
// brace-balance guardrail as the marker-based nginx merge above, for the
// same reason (no real `nginx -t` available here).
async function computeSoft404NginxMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.nginxConfig is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const patched = patchSoftNotFoundFallback(file.content);
  if (!patched.ok) return patched;
  const validated = validateNginxBraces(patched.newContent);
  if (!validated.ok) return validated;
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: patched.newContent,
    changedRegions: [{ field: 'tryFiles', before: patched.before, after: patched.after }],
  };
}

async function pushSoft404NginxBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeSoft404NginxMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveSoft404Nginx(site, draft) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.nginxConfig is not configured.' };
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'tryFiles', content: file.content }] };
}

// Same exact-match-or-refuse, no-marker splice as soft-404-nginx above, one
// level more conservative: it also refuses if the live rule's CURRENT
// target has drifted from what the real redirect walk observed
// (draft.content.currentHopTarget) — a config change since detection means
// this isn't confidently the same rule any more, not just "not found."
async function computeRedirectChainNginxMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.nginxConfig is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;

  let sourcePath;
  try { sourcePath = new URL(draft.content.page).pathname; } catch { return { ok: false, reason: 'invalid-page', error: `"${draft.content.page}" is not a valid URL.` }; }

  const patched = patchRedirectChain(file.content, sourcePath, draft.content.currentHopTarget, draft.content.finalTarget);
  if (!patched.ok) return patched;
  const validated = validateNginxBraces(patched.newContent);
  if (!validated.ok) return validated;
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: patched.newContent,
    changedRegions: [{ field: 'redirectTarget', before: patched.before, after: patched.after }],
  };
}

async function pushRedirectChainNginxBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeRedirectChainNginxMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveRedirectChainNginx(site, draft) {
  const path = resolveSiteRootFile(site, 'nginxConfig');
  if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.nginxConfig is not configured.' };
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'redirectTarget', content: file.content }] };
}

// The IndexNow key file: one brand-new file, <siteRoot.indexnowDir>/<key>.txt, containing the key (generators/indexnow.js). The path is rebuilt
// here from the site's configured folder and the draft's key (validated to letters, digits and dashes), never taken from the draft as given.
const INDEXNOW_NOT_CONFIGURED = 'site.url_file_map.siteRoot.indexnowDir (the repo folder the site serves at its root) is not configured, or the draft has no valid IndexNow key.';
async function pushIndexNowBranch(site, draft, batchInfo) {
  const path = indexNowTargetPath(site, draft.content?.key);
  if (!path) return { ok: false, reason: 'no-file-mapping', error: INDEXNOW_NOT_CONFIGURED };
  const guard = await guardSiteRootWrite({ path, kind: 'indexnow', readFile: (p) => getFileContent(site, p, baseBranch(site)) });
  if (!guard.ok) return guard;
  return pushDraftBranch(site, draft, [{ path, content: keyFileContent(draft.content.key) }], batchInfo);
}

// robots-bootstrap is site-level like llms-txt/sitemap, and
// draft.content.robotsTxt is already the complete new file body
// (server/generators/robots-bootstrap.js) — a straight file write, zero
// content transformation, same shape as pushSitemapBranch. Deliberately NOT
// a hash-marker splice like robots-fix.js below: this generator's whole job
// is creating the file for a site that has none, so there is nothing
// existing to splice into (an existing file is robots-fix.js's job, not
// this one's — technical-seo.js only ever recommends robots-bootstrap when
// robotsTxtFound is false, so this never risks overwriting a real file).
async function pushRobotsBootstrapBranch(site, draft, batchInfo) {
  const path = resolveSiteRootFile(site, 'robotsTxt');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.robotsTxt is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  // Bootstrap only ever CREATES a robots.txt. If the mapped file already exists (zennly's robots.njk) the live site is missing robots.txt for a
  // build or deploy reason, and overwriting the file would only lose its settings: lib/site-root-write-guard.js.
  const guard = await guardSiteRootWrite({ path, kind: 'robots-bootstrap', readFile: (p) => getFileContent(site, p, baseBranch(site)) });
  if (!guard.ok) return guard;
  return pushDraftBranch(site, draft, [{ path, content: draft.content.robotsTxt }], batchInfo);
}

// Real, hash-comment-marker splice for a robots.txt Allow-override — third
// dedicated hash-marker special case alongside security-headers, reusing
// the same hash-marker-merge.js (robots.txt uses `#` comments, same as
// nginx) and the same site-root robotsTxt key llms-txt already uses.
// Deliberately NOT the llms-txt full-overwrite path: that path already
// carries acknowledged full-overwrite risk for this exact file, and
// extending it here would let a future llms-txt draft silently clobber
// this bounded marker region. No brace-balance check (robots.txt has no
// braces) — spliceHashBlock's own single-marker-uniqueness check is the
// guardrail.
async function computeRobotsFixMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'robotsTxt');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.robotsTxt is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const spliced = spliceHashBlock(file.content, 'ROBOTS-FIX', draft.content.robotsBlock);
  if (!spliced.ok) return spliced;
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: spliced.newContent,
    changedRegions: [{ field: 'robotsBlock', markerName: 'ROBOTS-FIX', before: spliced.changedRegion.before, after: spliced.changedRegion.after }],
  };
}

async function pushRobotsFixBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeRobotsFixMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveRobotsFix(site, draft) {
  const path = resolveSiteRootFile(site, 'robotsTxt');
  if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.robotsTxt is not configured.' };
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  const content = getHashMarkerContent(file.content, 'ROBOTS-FIX');
  if (content === null) {
    return { ok: false, reason: 'no-insertion-marker', error: `No SEOAI:ROBOTS-FIX marker found in ${path} — it may have been removed or overwritten since this draft was implemented.` };
  }
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'robotsBlock', markerName: 'ROBOTS-FIX', content }] };
}

// Direct attribute injection for the shared layout's <html> tag — no marker
// convention needed (see html-lang-inject.js). `lang-already-present` is
// remapped to a benign `already-applied` (nothing to do, not an error the
// reviewer needs to act on); `no-html-tag` means the wrong file is mapped,
// same shape as any other `no-file-mapping` failure.
async function computeHtmlLangMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'layoutTemplate');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.layoutTemplate is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const injected = injectHtmlLang(file.content, draft.content.lang);
  if (!injected.ok) {
    if (injected.reason === 'lang-already-present') return { ok: false, reason: 'already-applied', error: injected.error };
    if (injected.reason === 'no-html-tag') return { ok: false, reason: 'no-file-mapping', error: injected.error };
    return injected;
  }
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: injected.newContent,
    changedRegions: [{ field: 'lang', before: injected.changedRegion.before, after: injected.changedRegion.after }],
  };
}

async function pushHtmlLangBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeHtmlLangMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveHtmlLang(site, draft) {
  const path = resolveSiteRootFile(site, 'layoutTemplate');
  if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.layoutTemplate is not configured.' };
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  const tag = getHtmlTag(file.content);
  if (tag === null) {
    return { ok: false, reason: 'no-insertion-marker', error: `No <html> tag found in ${path} — it may have moved since this draft was implemented.` };
  }
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'lang', content: tag }] };
}


// BREADCRUMBS ON A SHARED NEXT.JS TEMPLATE: the draft carries content.templateEdit (not jsonLd). One edit to the shared route file
// builds each page's trail from its own route parameter and heading (see implementers/lib/template-breadcrumbs.js). `already-applied`
// (the batch branch already has it, because another page of the same template was drafted first) is benign, the same as html-lang.
const isTemplateBreadcrumbs = (draft) => draft.action_type === 'breadcrumbs' && Boolean(draft.content?.templateEdit);

async function computeTemplateBreadcrumbsMerge(site, draft, beforeRef) {
  const { file: path, origin, pagePath } = draft.content.templateEdit;
  const file = await getFileContent(site, path, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const injected = injectTemplateBreadcrumbs(file.content, { filePath: path, origin, pagePath });
  if (!injected.ok) {
    if (injected.reason === 'already-applied') return { ok: false, reason: 'already-applied', error: injected.error };
    return { ok: false, reason: injected.reason, needsInput: injected.reason.startsWith('needs-input'), error: injected.error };
  }
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: injected.newContent,
    changedRegions: [{ field: 'templateBreadcrumbs', before: injected.changedRegion.before, after: injected.changedRegion.after }],
  };
}

async function pushTemplateBreadcrumbsBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeTemplateBreadcrumbsMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveTemplateBreadcrumbs(site, draft) {
  const path = draft.content.templateEdit.file;
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'templateBreadcrumbs', content: hasTemplateBreadcrumbs(file.content) ? 'The template already emits a breadcrumb trail.' : 'The template does not emit a breadcrumb trail yet.' }] };
}

// Direct insert-or-replace for the shared layout's <meta name="viewport">
// tag — no marker convention needed (see viewport-inject.js). Unlike
// html-lang, this also handles the "present but wrong" case by replacing
// the whole content attribute, not just inserting when absent.
// `viewport-already-correct` is remapped to a benign `already-applied`;
// `no-head-tag` means the wrong file is mapped, same shape as `no-file-mapping`.
async function computeViewportMerge(site, draft, beforeRef) {
  const path = resolveSiteRootFile(site, 'layoutTemplate');
  if (!path) {
    return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.layoutTemplate is not configured — set it via `npm run connect-repo` before this can be applied.' };
  }
  const file = await getFileContent(site, path, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const set = setViewportMeta(file.content, draft.content.viewportContent);
  if (!set.ok) {
    if (set.reason === 'viewport-already-correct') return { ok: false, reason: 'already-applied', error: set.error };
    if (set.reason === 'no-head-tag') return { ok: false, reason: 'no-file-mapping', error: set.error };
    return set;
  }
  return {
    ok: true, filePath: path, oldContent: file.content, newContent: set.newContent,
    changedRegions: [{ field: 'viewportContent', before: set.changedRegion.before, after: set.changedRegion.after }],
  };
}

async function pushViewportBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeViewportMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveViewport(site, draft) {
  const path = resolveSiteRootFile(site, 'layoutTemplate');
  if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.layoutTemplate is not configured.' };
  const file = await getFileContent(site, path, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${path} does not exist on branch "${baseBranch(site)}".` };
  const tag = getViewportMeta(file.content);
  if (tag === null) {
    return { ok: false, reason: 'no-insertion-marker', error: `No <meta name="viewport"> tag found in ${path} — it may have moved since this draft was implemented.` };
  }
  return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'viewportContent', content: tag }] };
}

// Targeted anchor rewrite/removal for a specific href on a specific page —
// per-page like the marker-merge types below (resolveFile, not
// resolveSiteRootFile), but not marker-based: there's no bounded region an
// arbitrary <a> tag lives in, so this searches the whole file for an exact
// href match instead (see href-rewrite-inject.js). `no-match` is an honest
// failure (link already fixed/removed since detection, or lives in a
// shared partial outside this page's own template file) — never guessed.
export async function computeRedirectFixMerge(site, draft, beforeRef) {
  const filePath = resolveFile(site, draft.content.page);
  if (!filePath) {
    return { ok: false, reason: 'no-file-mapping', error: `No url_file_map entry matches "${draft.content.page}" — add one via \`npm run connect-repo\` before this can be applied.` };
  }
  const file = await getFileContent(site, filePath, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;
  const rewritten = rewriteHref(file.content, draft.content.oldHref, draft.content.newHref);
  if (!rewritten.ok) return rewritten;
  return {
    ok: true, filePath, oldContent: file.content, newContent: rewritten.newContent,
    changedRegions: [{ field: 'href', before: draft.content.oldHref, after: draft.content.newHref }],
  };
}

async function pushRedirectFixBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeRedirectFixMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

// redirect-add: adds a 301 for a dead indexed URL to the redirect mechanism
// the repo already has (see lib/redirect-writer.js — it refuses any layout it
// does not positively recognise, which leaves the recommendation open for a
// human rather than shipping a guessed config).
async function computeRedirectAddMerge(site, draft, beforeRef) {
  const { from, to } = draft.content || {};
  if (!from || !to) return { ok: false, reason: 'draft-not-ready', error: 'This draft has no from/to URL.' };
  let tree;
  try { tree = await getRepoTree(site, beforeRef); } catch (err) {
    const { message } = safeMessage('backend.computeRedirectAddMerge', err, 'the repository file list is temporarily unavailable');
    return { ok: false, reason: 'repo-tree-unavailable', error: message };
  }
  const plan = await planRedirect({
    files: tree.files,
    read: async (path) => (await getFileContent(site, path, beforeRef))?.content ?? null,
    from, to,
  });
  if (!plan.ok) return plan;
  const conflict = detectConflictMarkers(plan.oldContent);
  if (conflict) return conflict;
  return {
    ok: true, filePath: plan.filePath, oldContent: plan.oldContent, newContent: plan.newContent,
    changedRegions: [{ field: 'redirect', before: plan.from, after: `${plan.to} (301, ${plan.format})` }],
  };
}

async function pushRedirectAddBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeRedirectAddMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveRedirectAdd(site, draft) {
  const merged = await computeRedirectAddMerge(site, draft, baseBranch(site));
  if (!merged.ok) return merged;
  return { ok: true, filePath: merged.filePath, live: false, changedRegions: merged.changedRegions };
}

async function previewLiveRedirectFix(site, draft) {
  const filePath = resolveFile(site, draft.content.page);
  if (!filePath) return { ok: false, reason: 'no-file-mapping', error: `No url_file_map entry matches "${draft.content.page}".` };
  const file = await getFileContent(site, filePath, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${baseBranch(site)}".` };
  const anchors = getAnchorsForHref(file.content, draft.content.newHref);
  if (!anchors.length) {
    return { ok: false, reason: 'no-insertion-marker', error: `No <a href="${draft.content.newHref}"> found in ${filePath} — it may have changed since this draft was implemented.` };
  }
  return { ok: true, filePath, live: true, changedRegions: anchors.map((content) => ({ field: 'href', content })) };
}

// duplicate-id-fix.js's own generator deliberately stays advisory for the
// general case — no implementer used to be registered for it at all (see
// that file's header comment). This auto-applies only the one shape that's
// provably safe: a duplicate id on an SVG paint-def tag
// (linearGradient/radialGradient/clipPath/mask) that's referenced solely by
// `url(#id)` inside its own <svg> block — see lib/duplicate-id-inject.js.
// Every other duplicate id (referenced by CSS, JS, or an anchor link,
// anywhere in the repo) refuses rather than guesses, all-or-nothing per
// draft: if any one occurrence in the plan isn't safe, none of them are
// applied, so a reviewer never has to reason about a half-renamed page.

// The second provably-safe shape (lib/duplicate-id-inject.js planOwnedIdRemoval): the id is repeated by the PAGE's own file from a shared component. Reads every OTHER
// file that mentions the id (searched by specific needles, never the bare word, which would match half the repo) and lets the pure planner decide.
async function planOwnedIdRemovalForPage(site, entry, occurrenceCount, filePath, content, ref) {
  let search;
  try { search = await searchRepoLocalForStrings(site, ref, [`id="${entry.id}"`, `id='${entry.id}'`, `#${entry.id}`]); } catch { return { ok: false, reason: 'not-provably-safe', error: 'the repo could not be searched for other uses of the id.' }; }
  const paths = (search.matches || []).filter((path) => path !== filePath);
  if (paths.length > 12) return { ok: false, reason: 'not-provably-safe', error: `the id appears in ${paths.length} other files, too many to check.` };
  const otherFiles = [];
  for (const path of paths) {
    const f = await getFileContent(site, path, ref);
    if (!f) return { ok: false, reason: 'not-provably-safe', error: `${path} could not be read.` };
    otherFiles.push({ path, content: f.content });
  }
  return planOwnedIdRemoval({ id: entry.id, occurrenceCount, ownFilePath: filePath, ownContent: content, otherFiles });
}

export async function computeDuplicateIdFixMerge(site, draft, beforeRef) {
  const page = draft.content?.page;
  const filePath = resolveFile(site, page);
  if (!filePath) {
    return { ok: false, reason: 'no-file-mapping', error: `No url_file_map entry matches "${page || '(no page)'}" — add one via \`npm run connect-repo\` before this can be applied.` };
  }
  const file = await getFileContent(site, filePath, beforeRef);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${beforeRef}" — confirm the path in url_file_map is correct.` };
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;

  const entries = draft.content?.fixPlan || [];
  if (!entries.length) {
    return { ok: false, reason: 'draft-not-ready', error: 'This draft has no renameable occurrences.' };
  }

  const unsafe = [];
  // Entries where the live file now has exactly ONE occurrence of an id that
  // was drafted as a duplicate (2+) — not an ambiguous "file changed since
  // scanned" case like every other mismatch below: one occurrence means
  // there is no duplicate left to rename, full stop. Kept separate from
  // `unsafe` so a plan that's ENTIRELY made of these (see below) is reported
  // as already fixed rather than as a defect needing a human to re-verify
  // something that's already true. Real incident, site 1 (2026-09-09 to
  // 2026-09-11): id="service-icon-gradient" repeated this identically for
  // days because another draft (or a direct edit) had already deduplicated
  // it, and this function had no way to say so.
  const alreadyResolved = [];
  const edits = [];
  const changedRegions = [];
  let ownedContent = file.content; // the file as the page-owned-id removals leave it (see planOwnedIdRemovalForPage)
  let ownedRemovals = 0;
  for (const entry of entries) {
    const occurrences = entry.occurrences || [];
    const renamable = occurrences.filter((occ) => !occ.keep);
    if (!renamable.length) continue;

    const nonGradientTag = occurrences.find((occ) => !SVG_PAINT_DEF_TAGS.has(String(occ.tag).toLowerCase()));
    if (nonGradientTag) {
      // Not an SVG paint def. The one other shape that can be proven safe from the repo: the page's own file repeats an id of a shared component.
      const owned = await planOwnedIdRemovalForPage(site, entry, occurrences.length, filePath, ownedContent, beforeRef);
      if (owned.ok) {
        ownedContent = owned.newContent;
        ownedRemovals += 1;
        changedRegions.push({ field: 'id', markerName: entry.id, before: owned.region.before, after: owned.region.after });
        if (owned.behaviourNote) changedRegions.push({ field: 'note', markerName: 'behaviour', before: '', after: owned.behaviourNote });
        continue;
      }
      unsafe.push(`id="${entry.id}" is on a <${nonGradientTag.tag}> element, not a gradient/clipPath/mask def, and it could not be proven safe to remove from this page's file: ${owned.error}`);
      continue;
    }
    if (hasDangerousReference(file.content, entry.id)) {
      unsafe.push(`id="${entry.id}" is referenced by something other than a plain url(#...) fill in ${filePath} (a CSS selector, getElementById/querySelector call, or #anchor) — refusing to rename it automatically.`);
      continue;
    }
    if (await hasExternalReferences(site, entry.id, filePath, beforeRef, searchRepoLocalForStrings)) {
      unsafe.push(`id="${entry.id}" also appears in another file in this repo — can't confirm it's safe to rename without a human checking that reference.`);
      continue;
    }

    // Positional, not snippet-text, matching — see findIdScopesInOrder's
    // comment: when occurrences are byte-identical duplicated components, a
    // substring search can't tell "the second one" from "the first one",
    // only document order can. scopes.length must equal occurrences.length
    // exactly, or the live file no longer matches what was scanned.
    const scopes = findIdScopesInOrder(file.content, entry.id);
    if (!scopes || scopes.length !== occurrences.length) {
      if (classifyScopeCountMismatch(scopes, occurrences.length) === 'resolved') {
        alreadyResolved.push(`id="${entry.id}" now has only 1 occurrence in ${filePath} (was ${occurrences.length}) — already deduplicated.`);
      } else {
        unsafe.push(`id="${entry.id}" now has ${scopes ? scopes.length : 'a different number of'} occurrence(s) in <svg> blocks in ${filePath}, not the ${occurrences.length} this plan was drafted from — the file has changed since it was scanned.`);
      }
      continue;
    }

    occurrences.forEach((occ, i) => {
      if (occ.keep) return;
      const scope = scopes[i];
      edits.push({ start: scope.start, end: scope.end, oldId: entry.id, newId: occ.suggestedId });
      changedRegions.push({ field: 'id', markerName: entry.id, before: `id="${entry.id}"`, after: `id="${occ.suggestedId}"` });
    });
  }

  if (unsafe.length) {
    return { ok: false, reason: 'not-provably-safe', error: `Can't safely auto-apply this duplicate-id fix: ${unsafe.join(' ')} Apply the fix plan by hand instead.` };
  }
  if (ownedRemovals && edits.length) {
    return { ok: false, reason: 'not-provably-safe', error: 'This plan mixes a page-owned id removal with SVG renames; they are applied one kind at a time, so apply this plan by hand.' };
  }
  if (ownedRemovals) {
    return { ok: true, filePath, oldContent: file.content, newContent: ownedContent, changedRegions };
  }
  if (!edits.length && alreadyResolved.length) {
    return { ok: false, reason: 'already-resolved', error: `Nothing left to apply: ${alreadyResolved.join(' ')}` };
  }
  if (!edits.length) {
    return { ok: false, reason: 'draft-not-ready', error: 'This draft has no renameable occurrences.' };
  }

  const newContent = applyScopeRenames(file.content, edits);
  return { ok: true, filePath, oldContent: file.content, newContent, changedRegions };
}

async function pushDuplicateIdFixBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeDuplicateIdFixMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  return pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent }], batchInfo);
}

async function previewLiveDuplicateIdFix(site, draft) {
  const page = draft.content?.page;
  const filePath = resolveFile(site, page);
  if (!filePath) return { ok: false, reason: 'no-file-mapping', error: `No url_file_map entry matches "${page || '(no page)'}".` };
  const file = await getFileContent(site, filePath, baseBranch(site));
  if (!file) return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${baseBranch(site)}".` };

  const toRename = (draft.content?.fixPlan || []).flatMap((entry) =>
    (entry.occurrences || []).filter((occ) => !occ.keep).map((occ) => ({ ...occ, id: entry.id }))
  );
  const changedRegions = toRename
    .map((occ) => {
      const idAttr = `id="${occ.suggestedId}"`;
      const idx = file.content.indexOf(idAttr);
      return idx === -1 ? null : { field: 'id', markerName: occ.id, content: file.content.slice(idx, idx + 160) };
    })
    .filter(Boolean);

  if (!changedRegions.length) {
    return { ok: false, reason: 'no-insertion-marker', error: `None of this draft's renamed ids were found in ${filePath} — it may have changed since this draft was implemented.` };
  }
  return { ok: true, filePath, live: true, changedRegions };
}

const CODE_SEARCH_MAX_CANDIDATES = 5; // small N — bounds worst-case file-content fetches from the repo-local search fallback

// One readable sentence summarizing every attempt across both layers, for
// the single `error` string surfaced to a human — full per-attempt detail
// still lives in `attempted` for anyone (UI, logs, MCP) that wants it.
//
// `coverageIncomplete` distinguishes two very different kinds of "not
// found" that used to produce the identical sentence (and so classified
// identically — see LINK_TARGET_UNRESOLVABLE_FRAGMENT in
// lib/attempt-classification.js): before the repo-local search fallback
// read the whole repo as one tarball (2026-09-08), "no candidates" genuinely
// meant "not found in the small bounded sample we could afford to check",
// so telling a human to add a url_file_map entry for a shared header/footer
// was the right guess. Coverage is now complete by construction whenever
// `!coverageIncomplete` — so when the search ALSO found zero candidate
// files at all, that is no longer a coverage gap, it is a confirmed fact:
// this href is not hardcoded in any real candidate file in the repo. A
// url_file_map entry cannot fix that; the finding itself is stale (the
// href was removed since detection, or it renders from something other
// than static template/markup text) and needs a fresh crawl, not a mapping.
function summarizeBrokenLinkAttempts(sourcePages, href, attempted, coverageIncomplete) {
  const sourceAttempts = attempted.filter((a) => a.matchedVia === 'source-page');
  const noMapping = sourceAttempts.filter((a) => a.reason === 'no-file-mapping').length;
  const noAnchor = sourceAttempts.length - noMapping;
  const dataSourceAttempts = attempted.filter((a) => a.matchedVia === 'link-data-source');
  const globalAttempts = attempted.filter((a) => a.matchedVia === 'global-link-data-file');
  const searchAttempts = attempted.filter((a) => a.matchedVia === 'repo-local-search');
  const searchError = searchAttempts.find((a) => a.reason === 'repo-local-search-error');

  const sourceSummary = `${sourcePages.length} known source page(s) (${noMapping} have no url_file_map entry; ${noAnchor} mapped file(s) don't contain this link)`;
  const dataSourceSummary = dataSourceAttempts.length
    ? `; also checked ${dataSourceAttempts.length} configured data-array source(s), none matched`
    : '';
  const globalSummary = globalAttempts.length
    ? `; also checked the site-wide link config file, ${globalAttempts[0].reason === 'file-not-found' ? 'which could not be read' : 'no match'}`
    : '';
  const confirmedAbsent = !coverageIncomplete && !searchError && searchAttempts.length === 0;
  const searchSummary = searchError
    ? `repository-local search fallback failed: ${searchError.error}`
    : searchAttempts.length
      ? `also checked ${searchAttempts.length} repository-local search candidate(s), none matched`
      : confirmedAbsent
        ? 'a full repository search (not a bounded sample) found this href hardcoded nowhere in it'
        : 'repository-local search fallback found no candidates';

  const trailer = confirmedAbsent
    ? ' This link is confirmed absent from every real candidate file in the repo — the finding is likely stale rather than missing a mapping.'
    : '';

  return `No file could be found or safely stripped for href="${href}" across ${sourceSummary}${dataSourceSummary}${globalSummary} — ${searchSummary}.${trailer}`;
}

// The id to match within a linkDataSources dataFile is the page URL's own
// last path segment — same convention adapters/data-array-content.js's
// idFromPageUrl already establishes for "one entry per page, keyed by its
// own URL slug" data files (productsDetails.json, servicesDetails.json).
function lastPathSegment(pageUrl) {
  let path;
  try { path = new URL(pageUrl).pathname; } catch { return null; }
  const segments = path.replace(/\/+$/, '').split('/').filter(Boolean);
  return segments.length ? segments[segments.length - 1] : null;
}

// Pure content -> content edit for one linkDataSources config against
// already-fetched file content — split out from the fetch/dedupe loop below
// so multiple matches within the SAME dataFile (e.g. two different pages'
// dead links both living in productsDetails.json) chain onto each other's
// already-edited content instead of each starting fresh from beforeRef and
// clobbering the other's edit.
export function applyLinkDataSourceEdit(content, page, href, source) {
  const id = lastPathSegment(page);
  if (!id) return { ok: false, reason: 'no-file-mapping', error: `Could not derive an id from "${page}".` };

  const format = source.format || 'json-array';
  const rootBounds = findRootObjectBounds(content);
  if (!rootBounds) return { ok: false, reason: 'no-match', error: `Could not find a root object in ${source.dataFile}.` };
  const entryRange = findObjectFieldRange(content, rootBounds, id, format);
  if (!entryRange) return { ok: false, reason: 'no-match', error: `No "${id}" entry found in ${source.dataFile}.` };

  const urlField = source.urlField || 'url';

  // Two real shapes seen on zunkireelabs-web: a "Resources" LIST of link
  // objects living under itemsField (below — the original case this config
  // was built for), and a single scalar link field directly on the entry
  // itself (productsDetails.json's per-product "loginUrl" — one dead
  // product/login URL, never a list item). Config with no itemsField means
  // the latter: clear the field's value in place (matching the same
  // "template already treats an empty/falsy value as no link" contract a
  // stripped <a href> relies on) rather than trying to remove a whole array
  // entry that doesn't exist here.
  if (!source.itemsField) {
    const scalarRange = findScalarFieldRange(content, entryRange, urlField, format);
    if (!scalarRange) return { ok: false, reason: 'no-match', error: `"${id}" has no "${urlField}" field in ${source.dataFile}.` };
    const currentValue = content.slice(scalarRange.valueStart + 1, scalarRange.valueEnd - 1);
    if (!hrefVariants(href).includes(currentValue)) {
      return { ok: false, reason: 'no-match', error: `"${id}"'s "${urlField}" in ${source.dataFile} is "${currentValue}", not "${href}".` };
    }
    const newContent = spliceScalarField(content, entryRange, urlField, '', format);
    if (!newContent) return { ok: false, reason: 'no-match', error: `Could not clear "${urlField}" on "${id}" in ${source.dataFile}.` };
    const check = assertValidContent(newContent, format);
    if (!check.ok) return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${source.dataFile}'s syntax (${check.error}) — refused to apply.` };
    return { ok: true, newContent };
  }

  const arrayRange = findArrayFieldRange(content, entryRange, source.itemsField, format);
  if (!arrayRange) return { ok: false, reason: 'no-match', error: `"${id}" has no "${source.itemsField}" array in ${source.dataFile}.` };

  const newContent = removeArrayItemByField(content, arrayRange, urlField, hrefVariants(href), format);
  if (!newContent) return { ok: false, reason: 'no-match', error: `No "${urlField}" matching "${href}" found in ${source.dataFile}'s "${id}" entry.` };

  const check = assertValidContent(newContent, format);
  if (!check.ok) return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${source.dataFile}'s syntax (${check.error}) — refused to apply.` };

  return { ok: true, newContent };
}

// A dead link that lives in neither the page's own template nor a per-page
// data source (Layers 1/1.5 above) but in one small site-wide config object
// instead — e.g. zunkireelabs-web's src/_data/site.json `social.{twitter,
// github,linkedin}`, rendered into every page's Organization schema via the
// shared base layout. Configured once per site (siteRoot.globalLinkDataFile,
// see resolveGlobalLinkDataFile below), never guessed at: only a file the
// tenant's own repo setup named is ever touched here.
//
// A full JSON.parse/JSON.stringify round-trip, deliberately unlike the
// surgical text-splicing js-data-splice.js uses elsewhere: those exist to
// preserve a JS file's exact formatting/comments around the one field being
// touched, which plain JSON has none of. Re-serializing at a fixed 2-space
// indent is the one formatting cost, applied to a small, purely-data file.
//
// Only ever removes the field when the href appears EXACTLY ONCE in the
// whole document — a href appearing under two different keys (unlikely, but
// not impossible in a hand-edited config file) is refused rather than
// guessed at, the same "not provably safe" stance every other Layer here
// already takes.
export function stripGlobalJsonLink(content, href) {
  let data;
  try {
    data = JSON.parse(content);
  } catch {
    return null;
  }
  const matches = [];
  const walk = (node, path) => {
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      if (typeof value === 'string' && value === href) matches.push([...path, key]);
      else if (value && typeof value === 'object') walk(value, [...path, key]);
    }
  };
  walk(data, []);
  if (matches.length !== 1) return null;

  let parent = data;
  const path = matches[0];
  for (let i = 0; i < path.length - 1; i++) parent = parent[path[i]];
  delete parent[path[path.length - 1]];
  return `${JSON.stringify(data, null, 2)}\n`;
}

// Real incident, confirmed 2026-09-22 (Zunkiree Labs, draft 3011): a
// sourcePages entry can point at the site's OWN staging/dev subdomain
// (dev-web.zunkireelabs.com) rather than its real production domain — the
// crawler-side version of this was already fixed (crawlSite scoping to
// ownDomains(site), per project history), but a draft carrying a stale/
// foreign sourcePages entry could still reach this far. Layer 1 in
// computeBrokenLinkFixMerge correctly finds no file mapping for a host
// nothing in url_file_map.hosts covers, but previously that just meant
// EVERY sourcePages entry (staging included) fell through to Layer 2's
// repo-wide search, which has no host awareness of its own — searching the
// real production repo's tree for a staging page's dead link is never
// going to find anything, and in this same incident that search hung
// rather than failing fast. Filtered here, before Layer 1 even runs, so a
// staging-only draft never reaches either layer.
//
// A pure, separately-exported function (rather than inlined) specifically
// so it's directly unit-testable: computeBrokenLinkFixMerge's own test
// coverage is blocked by the same node:test module-mocking limitation
// job.js's own comments document (backend.js's import graph reaches
// openai's formdata-node dependency, which fails to load under
// --experimental-test-module-mocks) — this stays testable with zero
// mocking regardless.
export function partitionSourcePagesByOwnDomain(site, sourcePages) {
  const domains = ownDomains(site);
  if (!domains) return { ownPages: sourcePages, foreignPages: [] }; // no website_domain configured yet — same "pass through unfiltered" convention ownDomains/filterOwnDomainPages already use
  const ownPages = [];
  const foreignPages = [];
  for (const page of sourcePages) {
    (domains.includes(hostnameOf(page)) ? ownPages : foreignPages).push(page);
  }
  return { ownPages, foreignPages };
}

export async function computeBrokenLinkFixMerge(site, draft, beforeRef) {
  const { href, replacement } = draft.content;
  // A link that is only wrong in its capital letters is corrected; any other dead link is removed.
  const fixLink = (text) => { const r = replacement ? rewriteHref(text, href, replacement) : null; return r?.ok ? { ...r, after: replacement } : { ...stripLink(text, href), after: null }; };
  // Back-compat: a draft persisted before this change has no sourcePages
  // key at all — fall back to the single `page` field, same effective
  // behavior as today for those drafts.
  const rawSourcePages = [...new Set(
    Array.isArray(draft.content.sourcePages) && draft.content.sourcePages.length
      ? draft.content.sourcePages
      : [draft.content.page].filter(Boolean)
  )];

  const { ownPages: sourcePages, foreignPages } = partitionSourcePagesByOwnDomain(site, rawSourcePages);

  const files = [];
  const attempted = foreignPages.map((page) => ({ page, matchedVia: 'source-page', reason: 'foreign-host-not-own-domain' }));
  const seenPaths = new Set();
  // dataFile -> { oldContent, content, matchedFrom } — accumulates edits
  // across sourcePages so two matches in the SAME shared data file compose
  // instead of the second overwriting the first's work.
  const dataFileEdits = new Map();

  // Layer 1: every known source page's mapped file, not just the first —
  // and every one that genuinely matches, not just the first success. The
  // same dead href is often hardcoded on more than one page's own file.
  for (const page of sourcePages) {
    const filePath = resolveFile(site, page);
    if (!filePath) {
      attempted.push({ page, matchedVia: 'source-page', reason: 'no-file-mapping' });
    } else if (!seenPaths.has(filePath)) {
      seenPaths.add(filePath);
      const file = await getFileContent(site, filePath, beforeRef);
      if (!file) {
        attempted.push({ page, filePath, matchedVia: 'source-page', reason: 'file-not-found' });
      } else {
        const conflict = detectConflictMarkers(file.content);
        if (conflict) {
          attempted.push({ page, filePath, matchedVia: 'source-page', reason: conflict.reason, error: conflict.error });
        } else {
          const stripped = fixLink(file.content);
          if (!stripped.ok) {
            attempted.push({ page, filePath, matchedVia: 'source-page', reason: stripped.reason, error: stripped.error });
          } else {
            files.push({
              filePath, oldContent: file.content, newContent: stripped.newContent,
              changedRegions: [{ field: 'href', before: href, after: stripped.after }],
              matchedVia: 'source-page', matchedFrom: page,
            });
          }
        }
      }
    }

    // Layer 1.5: shared data-array sources configured for this page (e.g. a
    // product page's "Resources" links, rendered by a shared layout from
    // productsDetails.json — not hardcoded in the page's own template file
    // at all, so Layer 1 above can never find them there; see
    // resolveLinkDataSources's doc comment for how this was discovered).
    for (const source of resolveLinkDataSources(site, page)) {
      let working = dataFileEdits.get(source.dataFile);
      if (!working) {
        const file = await getFileContent(site, source.dataFile, beforeRef);
        if (!file) { attempted.push({ page, filePath: source.dataFile, matchedVia: 'link-data-source', reason: 'file-not-found' }); continue; }
        const conflict = detectConflictMarkers(file.content);
        if (conflict) { attempted.push({ page, filePath: source.dataFile, matchedVia: 'link-data-source', reason: conflict.reason, error: conflict.error }); continue; }
        working = { oldContent: file.content, content: file.content, matchedFrom: page };
        dataFileEdits.set(source.dataFile, working);
      }

      const result = applyLinkDataSourceEdit(working.content, page, href, source);
      if (!result.ok) { attempted.push({ page, filePath: source.dataFile, matchedVia: 'link-data-source', reason: result.reason, error: result.error }); continue; }
      working.content = result.newContent;
      working.matchedFrom = page;
    }
  }

  for (const [filePath, working] of dataFileEdits) {
    if (working.content === working.oldContent) continue; // configured but no entry actually matched this href
    files.push({
      filePath, oldContent: working.oldContent, newContent: working.content,
      changedRegions: [{ field: 'href', before: href, after: null }],
      matchedVia: 'link-data-source', matchedFrom: working.matchedFrom,
    });
  }

  // Layer 1.6: one site-wide config file (see stripGlobalJsonLink above) —
  // checked once per draft, not per source page, since it isn't scoped to
  // any one page. Only reached when nothing page-specific matched, same
  // "last resort before the bounded search" position as Layer 2.
  const globalLinkDataFile = site.url_file_map?.siteRoot?.globalLinkDataFile;
  if (!files.length && globalLinkDataFile && !seenPaths.has(globalLinkDataFile)) {
    seenPaths.add(globalLinkDataFile);
    const file = await getFileContent(site, globalLinkDataFile, beforeRef);
    if (!file) {
      attempted.push({ filePath: globalLinkDataFile, matchedVia: 'global-link-data-file', reason: 'file-not-found' });
    } else {
      const newContent = stripGlobalJsonLink(file.content, href);
      if (!newContent) {
        attempted.push({ filePath: globalLinkDataFile, matchedVia: 'global-link-data-file', reason: 'no-match' });
      } else {
        files.push({
          filePath: globalLinkDataFile, oldContent: file.content, newContent,
          changedRegions: [{ field: 'href', before: href, after: null }],
          matchedVia: 'global-link-data-file',
        });
      }
    }
  }

  if (files.length) return { ok: true, files, attempted };

  // Every source page for this recommendation was foreign to this site's
  // own real domain(s) (staging/dev, or an unrelated subdomain) — the
  // finding itself has nothing to do with this site's actual production
  // content, so there is nothing real for Layer 2's repo-wide search to be
  // searching FOR. Terminal, not a "try again later": this is what closed
  // draft 3011's indefinite hang (a staging-only sourcePages list still
  // fell through to a full-repo tarball search below with no host
  // awareness of its own).
  if (rawSourcePages.length && !sourcePages.length) {
    return { ok: false, reason: 'foreign-host-not-own-domain', error: `Every source page for this link is on a host outside this site's own domain(s) (${rawSourcePages.map(hostnameOf).join(', ')}) — not a real production page, nothing to fix here.`, attempted };
  }

  // Layer 2: only when Layer 1 found ZERO matches anywhere — last resort,
  // never speculative.
  //
  // Repository-local search (Git Trees + Contents API), not GitHub's
  // /search/code: every site here authenticates as a GitHub App
  // installation, and App tokens silently return empty results from
  // /search/code on private repos — a real GitHub platform limitation
  // (github.com/orgs/community/discussions/113651), not something fixable
  // by using the App "correctly". A separate classic PAT could work around
  // it, but that would mean provisioning and trusting a second, differently
  // -scoped credential just for this one fallback; the Trees/Contents APIs
  // this app already relies on everywhere else are fully App-compatible, so
  // this searches those instead, bounded to real candidate files (see
  // repo-local-search.js) rather than a raw repo-wide grep.
  //
  // Every href variant is searched in the SAME pass (one tree fetch, one
  // bounded set of file fetches) — literal-text matching, so searching only
  // the absolute href would never surface a file that hardcodes the same
  // link site-relative (the exact form stripLink's own hrefVariants already
  // knows how to match once a file IS fetched).
  let candidates = new Set();
  let coverageIncomplete = false;
  try {
    const priorityDirs = [...new Set(
      attempted.filter((a) => a.filePath).map((a) => a.filePath.slice(0, a.filePath.lastIndexOf('/') + 1)).filter(Boolean)
    )];
    const result = await searchRepoLocalForStrings(site, beforeRef, hrefVariants(href), { priorityDirs });
    candidates = new Set(result.matches.slice(0, CODE_SEARCH_MAX_CANDIDATES));
    coverageIncomplete = result.truncatedCoverage;

    // Exactly one narrower, targeted retry before this escalates to
    // NEEDS_HUMAN (attempt-classification.js's "bounded local search"
    // case) — a repo with more real candidate files than
    // MAX_LOCAL_SEARCH_FILES may have pushed the actual match out of the
    // first pass's slice; the finding's own source-page directories
    // (priorityDirs) are the one subset already known relevant, so a
    // second search scoped to ONLY that subset can still find it within
    // the same bound. Preserves the bound itself (repo-local-search.js's
    // MAX_LOCAL_SEARCH_FILES is unchanged) and makes no second download —
    // same cached checkout, just a different file selection. Only ever one
    // retry: if this also finds nothing, coverageIncomplete stands and the
    // finding genuinely escalates.
    if (coverageIncomplete && candidates.size === 0 && priorityDirs.length) {
      const narrower = await searchRepoLocalForStrings(site, beforeRef, hrefVariants(href), {
        priorityDirs, restrictToPriorityDirs: true,
      });
      if (narrower.matches.length) {
        candidates = new Set(narrower.matches.slice(0, CODE_SEARCH_MAX_CANDIDATES));
        coverageIncomplete = narrower.truncatedCoverage;
      }
    }
  } catch (err) {
    // A missing credential (client.js's authHeaders) is a permanent
    // site-wide config gap, not a transient outage — using a generic
    // "temporarily unavailable" fallback for both used to make every
    // broken-link-fix needing this fallback retry forever under a message
    // that looked like it would resolve on its own, and fall through
    // attempt-classification.js's unrecognized-text default (ITEM_DEFECT)
    // instead of the NEEDS_HUMAN this genuinely is.
    const fallback = err.reason === 'missing-credential' ? err.message : 'the repository-local search fallback is temporarily unavailable';
    const { message } = safeMessage('backend.computeBrokenLinkFixMerge', err, fallback);
    attempted.push({ matchedVia: 'repo-local-search', reason: 'repo-local-search-error', error: message });
  }

  for (const filePath of candidates) {
    if (seenPaths.has(filePath)) continue;
    seenPaths.add(filePath);
    const file = await getFileContent(site, filePath, beforeRef);
    if (!file) { attempted.push({ filePath, matchedVia: 'repo-local-search', reason: 'file-not-found' }); continue; }
    const conflict = detectConflictMarkers(file.content);
    if (conflict) { attempted.push({ filePath, matchedVia: 'repo-local-search', reason: conflict.reason, error: conflict.error }); continue; }
    const stripped = fixLink(file.content);
    if (!stripped.ok) { attempted.push({ filePath, matchedVia: 'repo-local-search', reason: stripped.reason, error: stripped.error }); continue; }
    files.push({
      filePath, oldContent: file.content, newContent: stripped.newContent,
      changedRegions: [{ field: 'href', before: href, after: stripped.after }],
      matchedVia: 'repo-local-search',
    });
  }

  if (files.length) return { ok: true, files, attempted };

  // coverageIncomplete: the bounded local search could not scan every real
  // candidate file (GitHub's own tree truncation, or this search's own file
  // cap) and found nothing in what it did scan. That is NOT the same claim
  // as "this href is hardcoded nowhere in the repo" — reported as its own
  // reason so it classifies as an external/coverage limitation rather than
  // a confident per-item defect (attempt-classification.js).
  //
  // confirmedAbsent (same condition summarizeBrokenLinkAttempts computes
  // internally for its own trailer sentence, duplicated here because THIS
  // caller needs the boolean itself, not just prose): a full, unbounded
  // repo search found the href hardcoded nowhere at all. That is proof the
  // recommendation's own premise (a link on this page still points here)
  // is stale, not evidence of an unresolvable defect — same "the generator
  // discovered live evidence the premise is gone" shape schema.js already
  // uses `stale: true` for. Without this, auto-remediation.js's refusal
  // counter only ever sees the generic 'no-match' reason code (never the
  // descriptive sentence this flag is derived from) and can't tell "this
  // citation is genuinely gone, close it" apart from "found candidate
  // files but couldn't safely strip any of them, still stuck" — so a
  // confirmed-resolved finding sat re-refusing itself forever instead of
  // closing. Kept as a DISTINCT reason code (not the same 'no-match') so
  // it stays gone from a link that's simply currently unresolvable.
  const searchAttempts = attempted.filter((a) => a.matchedVia === 'repo-local-search');
  const searchError = searchAttempts.find((a) => a.reason === 'repo-local-search-error');
  const confirmedAbsent = !coverageIncomplete && !searchError && searchAttempts.length === 0;
  return {
    ok: false,
    reason: attempted.length && attempted.every((a) => a.reason === 'no-file-mapping')
      ? 'no-file-mapping'
      : coverageIncomplete ? 'search-coverage-incomplete' : confirmedAbsent ? 'confirmed-absent' : 'no-match',
    stale: confirmedAbsent,
    error: coverageIncomplete
      ? `${summarizeBrokenLinkAttempts(sourcePages, href, attempted, coverageIncomplete)} The repository has more real candidate files than a bounded search can safely scan in one pass, and none of the scanned files matched — this could not be fully verified as absent from the repo.`
      : summarizeBrokenLinkAttempts(sourcePages, href, attempted, coverageIncomplete),
    attempted,
  };
}

async function pushBrokenLinkFixBranch(site, draft, batchInfo, beforeRef) {
  const merged = await computeBrokenLinkFixMerge(site, draft, beforeRef);
  if (!merged.ok) return merged;
  const pushed = await pushDraftBranch(
    site, draft,
    merged.files.map((f) => ({ path: f.filePath, content: f.newContent })),
    batchInfo,
  );
  if (!pushed.ok) return pushed;
  return {
    ...pushed,
    appliedFiles: merged.files.map((f) => ({ filePath: f.filePath, matchedVia: f.matchedVia, matchedFrom: f.matchedFrom || null })),
  };
}

async function previewLiveBrokenLinkFix(site, draft) {
  const href = draft.content.href;
  // A draft implemented before this change has no appliedFiles recorded —
  // fall back to today's single-file re-resolution for those.
  const appliedFiles = draft.content.appliedFiles;
  const filePaths = appliedFiles?.length
    ? appliedFiles.map((f) => f.filePath)
    : [resolveFile(site, draft.content.page)].filter(Boolean);

  if (!filePaths.length) return { ok: false, reason: 'no-file-mapping', error: `No url_file_map entry matches "${draft.content.page}".` };

  const files = [];
  for (const filePath of filePaths) {
    const file = await getFileContent(site, filePath, baseBranch(site));
    // Implemented means the anchor was already stripped — its live absence
    // (getAnchorsForHref finds none left) IS the confirmation, not a failure.
    const anchors = file ? getAnchorsForHref(file.content, href) : [];
    files.push({
      filePath,
      changedRegions: [{ field: 'href', content: file ? (anchors.length ? anchors.join('\n') : '(link removed)') : '(file not found)' }],
    });
  }
  return { ok: true, live: true, files };
}

// Real, marker-based merge for meta-title/faq (see lib/marker-merge.js) —
// shared by preview() (stops here, no GitHub write) and apply() below, so a
// reviewer's preview and the real PR's diff can never diverge; they're
// always the output of this exact same function.
//
// Render mode is no longer static config — it's decided fresh here, every
// call, by inspecting the actual live file (lib/render-inspector.js,
// deterministic-first, LLM only when genuinely ambiguous). `renderModeOverride`
// is the one way a human's already-confirmed choice re-enters this — passed
// through from routes/action-center.js after a prior 'render-mode-uncertain'
// stop, never persisted as site config.
async function computeMarkerMerge(site, draft, renderModeOverride, beforeRef = baseBranch(site), { discoverRoutes = discoverPaginationRoutes } = {}) {
  const page = draft.content?.page || draft.input?.page;

  // analytics-install installs a tracking script SITEWIDE (GA4/Meta Pixel) —
  // it's not per-page content the way canonical/open-graph genuinely are.
  // Routing it through resolveFile(page) like those types would mean the
  // script only ever fires on whichever one page's file got edited, which
  // defeats the entire point of an "install." It targets the site's one
  // shared layout template instead — the same siteRoot.layoutTemplate
  // html-lang/security-headers already use for other sitewide concerns —
  // so its marker is configured ONCE, via
  // url_file_map.defaults.placements['analytics-install'] (resolveMarkers
  // already falls back to this site-level default when no page/pattern
  // entry exists), not duplicated across every individual page.
  const isSitewideInstall = draft.action_type === 'analytics-install';
  // resolveActionFile is resolveFile unless the project's mapping names another file for THIS action type (a per-page head include for
  // open-graph/canonical), so a project with no such setting resolves exactly as it always did.
  let filePath = isSitewideInstall ? resolveSiteRootFile(site, 'layoutTemplate') : resolveActionFile(site, page, draft.action_type);
  if (!filePath) {
    return isSitewideInstall
      ? { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.layoutTemplate is not configured — set it via `npm run connect-repo` before this can be applied.' }
      : { ok: false, reason: 'no-file-mapping', error: `No url_file_map entry matches "${page || '(no page)'}" — add one via \`npm run connect-repo\` before this can be applied.` };
  }

  // SHARED-TEMPLATE SAFETY BACKSTOP.
  //
  // filePath above came from resolveFile — an explicit url_file_map entry, an
  // exact page or a regex pattern. That config can be stale, copy-pasted from
  // another URL, or simply predate the site's route families being
  // understood; page-resolution.js's resolver already rejects a mapping like
  // this at the RECOMMENDATION stage when it can prove the target is a
  // discovered pagination route's own generator template. This is the same
  // check at the APPLY stage — the backstop that makes a mis-mapped
  // `pages[]`/`patterns[]` entry non-fatal to the SITE rather than fatal to
  // every other page that shares the file it points at. isSitewideInstall's
  // siteRoot.layoutTemplate target is exempt by construction (its shared
  // target IS the design), so it never even asks the question.
  //
  // The decision itself lives in action-scope.js's checkSharedTemplateWrite,
  // not here — backend.js's own import graph cannot be exercised under
  // node:test's module mocking (see backend.test.js's header comment), so the
  // actual logic needs to live somewhere unit-testable.
  if (!isSitewideInstall) {
    const refusal = await checkSharedTemplateWrite(site, page, draft.action_type, filePath, {
      discoverRoutes, matchRoute: matchPaginationRoute,
    });
    if (refusal) return { ok: false, ...refusal };
  }

  const markerMap = resolveMarkers(site, page, draft.action_type);
  // For analytics-install specifically, markerMap can be non-null (another
  // provider is configured) while THIS draft's own provider field is still
  // missing — spliceMarkers silently no-ops on a field it was never told
  // about (it only visits markerMap's own keys), which would otherwise look
  // like a successful apply that wrote nothing. Checked explicitly so a
  // second provider's missing config surfaces the same honest error a
  // wholly-unconfigured type gets, not a silent no-op PR.
  const providerField = isSitewideInstall ? ANALYTICS_PROVIDER_FIELDS[draft.content?.provider] : null;
  const markersUsable = markerMap && (!isSitewideInstall || (providerField && providerField in markerMap));
  if (!markersUsable) {
    const { field, marker } = markerConfigExample(draft.action_type, draft.content?.provider);
    const configHint = isSitewideInstall
      ? `add e.g. {"${field}":"${marker}"} to url_file_map.defaults.placements["analytics-install"].markers (once, sitewide)`
      : `add e.g. {"${field}":"${marker}"} to url_file_map.pages[...].placements or .markers`;
    return {
      ok: false, reason: 'no-insertion-marker',
      error: `No markers configured for "${page || '(sitewide)'}" — ${configHint}, and a matching marker in ${filePath}: either <!-- SEOAI:${marker}:START -->...<!-- SEOAI:${marker}:END --> around HTML content, or a trailing # SEOAI:${marker} comment on a single quoted-value line (e.g. front matter).`,
    };
  }

  const branch = beforeRef;
  let file = await getFileContent(site, filePath, branch);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${branch}" — confirm the path in url_file_map is correct.` };
  }
  // Added sections on a main page: above its FAQ and in its own look. An article (blog post, legal page) keeps its own rules.
  const addsSections = ['expand-content', 'refresh-content'].includes(draft.action_type);
  const isArticle = ['blog-article', 'legal'].includes(classifyPageType(page, { propertyType: site?.property_type }));
  // A page that prints its whole body from another file (SuperRank's product pages) has its FAQ in THAT file, so the sections are written there. Content already published here stays here.
  let importedBody = null;
  if (addsSections && !isArticle && markerMap.expandedContent && standardPlacementFor(site, draft.action_type, 'expandedContent') && !getMarkerContent(file.content, markerMap.expandedContent)?.trim()) {
    const bodyPath = importedBodyPath(file.content, filePath);
    const body = bodyPath ? await getFileContent(site, bodyPath, branch) : null;
    importedBody = body ? placeInImportedBody(body.content, markerMap.expandedContent, { signals: learnSectionSignals(site.url_file_map?.siteRoot?.designProfile) }) : null;
    if (importedBody) { file = body; filePath = bodyPath; }
  }
  const conflict = detectConflictMarkers(file.content);
  if (conflict) return conflict;

  let mode, inspection;
  if (renderModeOverride) {
    mode = renderModeOverride;
  } else {
    // 'faq' and 'qa-content' additionally check whether the OTHER FAQ
    // writer mechanism (the data-array-content adapter, or each other —
    // both render the same kind of visible accordion block and share one
    // sitewide cap/dedup, see render-inspector.js's INSPECTABLE_ACTION_TYPES)
    // already published a visible FAQ for this exact page — see
    // lib/faq-render-mode.js. Every other marker-merge type keeps calling
    // inspectRenderMode directly, which short-circuits to
    // 'visible'/100/deterministic for anything outside
    // INSPECTABLE_ACTION_TYPES anyway.
    inspection = INSPECTABLE_ACTION_TYPES.includes(draft.action_type)
      ? await decideFaqRenderMode(site, page, file.content, draft.action_type)
      : await inspectRenderMode(file.content, draft.action_type, {});
    if (!inspection.mode || inspection.confidence < CONFIDENCE_THRESHOLD) {
      return {
        ok: false, reason: 'render-mode-uncertain', error: inspection.reason,
        confidence: inspection.confidence, suggestedMode: inspection.mode,
      };
    }
    mode = inspection.mode;
  }

  // A schema-only FAQ / Q&A draft publishes FAQPage JSON-LD and nothing a
  // visitor can read, so it is only valid when every question in it is already
  // shown on the page. The render-mode decision above says "this page already
  // has a visible FAQ"; it does not say the draft's questions ARE that FAQ, and
  // when they differ the page ends up with schema for questions it does not
  // show (a visible 6 plus a schema-only 11 published 5 hidden ones). Refuse
  // that rather than publish it. See faq-render-mode.js.
  if (mode === 'schema-only' && INSPECTABLE_ACTION_TYPES.includes(draft.action_type) && faqSchemaRequiresVisible()) {
    const visibility = await checkSchemaOnlyFaqMatchesVisible(page, draft.content?.items);
    if (!visibility.ok) return { ok: false, reason: visibility.code, error: visibility.error };
  }

  // An added section whose heading the page already has in its own text is never written a second time (zunkireelabs-web #189, "When Headless Is the Right Choice" twice).
  if (draft.action_type === 'expand-content' && Array.isArray(draft.content?.sections)) {
    const sections = newSectionsOnly(file.content, draft.content.sections);
    if (!sections.length) return { ok: false, reason: 'already-covered', error: 'This page already has every section in this draft, so nothing was added.' };
    if (sections.length !== draft.content.sections.length) draft = { ...draft, content: { ...draft.content, sections } };
  }

  // A link the page ALREADY has (in its own content, not inside one of our markers) is never added a second time —
  // e.g. a "Related guides" list that already points at the target. Only links still missing are written.
  if (draft.action_type === 'internal-links' && Array.isArray(draft.content?.suggestions)) {
    const organic = stripManagedMarkers(file.content || '');
    const pathOf = (u) => { try { return new URL(u, 'https://x.invalid').pathname.replace(/\/+$/, ''); } catch { return null; } };
    const alreadyLinked = (u) => {
      const p = pathOf(u);
      if (!p) return false;
      const esc = p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?:href=["'{]|\\]\\()(?:https?://[^/"')]+)?${esc}/?(?:[#?"')]|$)`, 'i').test(organic);
    };
    const missing = draft.content.suggestions.filter((sg) => sg?.targetUrl && !alreadyLinked(sg.targetUrl));
    if (!missing.length) {
      return { ok: false, reason: 'already-linked', error: 'This page already links to every suggested target, so nothing was added.' };
    }
    if (missing.length !== draft.content.suggestions.length) draft = { ...draft, content: { ...draft.content, suggestions: missing } };
  }

  // A blog that lists related posts in front matter gets the links there, where its layout draws them as its own cards; never a second related block.
  if (draft.action_type === 'internal-links' && isMarkdownFile(filePath) && draft.content?.suggestions?.length) {
    const usesRelated = relatedEntries(file.content) !== null
      || ((await loadSiblingMarkdown(site, filePath, { getRepoTree, getFileContent, ref: branch }).catch(() => null)) || []).some((s) => relatedEntries(s) !== null);
    const added = usesRelated ? addRelated(file.content, draft.content.suggestions.map((s) => s.targetUrl)) : null;
    if (added && added !== file.content) return { ok: true, filePath, oldContent: file.content, newContent: added, changedRegions: [{ field: 'related', markerName: 'front matter', before: (relatedEntries(file.content) || []).join(', '), after: relatedEntries(added).join(', ') }] };
  }

  // A Markdown/MDX page is written in the site's own Markdown, learned from its sibling pages (markdown-native.js),
  // never as HTML from a component template: the site's renderer then gives it the site's real design. Holds — never
  // guesses — when no sibling shows the component. Everything template-related below is skipped for this path.
  let markdownNative = null;
  // The FAQ block this collection's OWN posts carry as HTML (a site with a card FAQ at the end of every post): when no sibling writes its FAQ in Markdown, this is the site's real form, and
  // it is used instead of the one site-wide template (captured from a page, so centred where the blog is left-aligned: Zunkiree, 2026-11-26).
  let siblingFaqTemplate = null;
  if (mode === 'visible' && isMarkdownFile(filePath) && MARKDOWN_NATIVE_TYPES.has(draft.action_type) && draft.action_type !== 'internal-links') {
    const siblings = await loadSiblingMarkdown(site, filePath, { getRepoTree, getFileContent, ref: branch }).catch(() => null);
    if (!siblings) {
      return { ok: false, reason: 'markdown-conventions-unavailable', error: 'Could not read the other pages in this collection to learn how the site writes this section; retrying later rather than guessing.' };
    }
    const conventions = learnMarkdownConventions(siblings);
    const rendered = renderMarkdownNative(draft.action_type, draft.content, conventions, { fileBody: file.content });
    const htmlFaq = (draft.action_type === 'faq' || draft.action_type === 'qa-content') ? learnHtmlFaqTemplate(siblings) : null;
    // No sibling in THIS folder shows a FAQ (a translated /de/ or /de-ch/ folder): copy the site's BLOG FAQ standard, learned from its other blog posts, instead of the
    // page-style FAQ template captured from a non-blog page (which is centred and sized for a section, so every such FAQ failed the style check and was abandoned).
    const blogFaq = (!htmlFaq && !rendered.ok && rendered.reason === 'no-markdown-faq-convention' && (draft.action_type === 'faq' || draft.action_type === 'qa-content'))
      ? await (await import('../generators/lib/site-faq-learn.js')).learnBlogFaqTemplate(site).catch(() => null) : null;
    if (!rendered.ok && rendered.reason === 'no-markdown-faq-convention' && (htmlFaq || blogFaq)) {
      const f = htmlFaq || blogFaq;
      siblingFaqTemplate = { wrapper: f.wrapper, row: f.row, referenceUrl: f.referenceUrl || null };
    } else if (!rendered.ok) {
      // No sibling post shows how this site writes a FAQ / related-links list, but the site HAS a component template captured from its
      // own real page (verified against the live page by the checks below, held if stale). That is a real design source, so use it
      // through the template path instead of refusing (2026-11-25: nine site-1 drafts refused for this, retried three times each).
      // Only these two "no convention" refusals fall through; every other refusal (own FAQ already there, empty draft, tables) still holds.
      const capturedTemplate = COMPONENT_TEMPLATE_KEY[draft.action_type]
        && site.url_file_map?.siteRoot?.componentTemplates?.[COMPONENT_TEMPLATE_KEY[draft.action_type]];
      if (!canUseCapturedTemplateInstead(rendered.reason, Boolean(capturedTemplate))) return { ok: false, reason: rendered.reason, error: rendered.error };
    } else {
      markdownNative = { conventions, rendered };
    }
  }

  // A plain document page (one article of unclassed h2/p sections, like a terms page) takes its Q&A as sections of that document, inside the article (expand-placement.js).
  const documentQa = mode === 'visible' && !isMarkdownFile(filePath) && ['faq', 'qa-content'].includes(draft.action_type)
    ? documentQaPlacement(file.content, markerMap[MARKER_FIELD_BY_ACTION_TYPE[draft.action_type]]) : null;
  if (documentQa) siblingFaqTemplate = DOCUMENT_QA_TEMPLATE;
  const intoArticle = Boolean(documentQa?.moved);

  // Checked only when this action type has SOME real design claim to verify
  // — a configured site-level componentTemplates entry, a previously
  // page-captured one, or a usable design profile buildMergeValues would
  // otherwise project from unchecked (the zero-config DEFAULT_* fallback in
  // marker-merge.js makes no claim to match the site's real design, so
  // there's nothing to go stale) — and only in 'visible' mode (schema-only
  // publishes no styled markup at all).
  //
  // resolvePageComponentTemplate (design-drift.js) is what actually decides
  // WHICH template — site-level, page-type, or this exact page's own —
  // verifies against the REAL target page, and autonomously derives/persists
  // a fresh page-specific one when none of the existing tiers do (see that
  // function's own header for the chayceproperties.com incident this
  // replaces: a homepage-captured template's classes genuinely not existing
  // on /faq/, /news/, etc., which used to abandon every such draft to human
  // review instead of recognizing "this page just has its own real design").
  // Only when that derivation itself genuinely fails (page unreachable, or
  // no real styled structure to derive from) does this still refuse — the
  // same honest, recoverable failure the old flat check always had, just no
  // longer conflated with "this page has a different (but perfectly valid)
  // design than the one page a template happened to be captured from".
  const componentKey = COMPONENT_TEMPLATE_KEY[draft.action_type];
  const siteLevelTemplate = componentKey && site.url_file_map?.siteRoot?.componentTemplates?.[componentKey];
  const hasPageCaptures = componentKey && site.url_file_map?.siteRoot?.pageComponentTemplates?.[componentKey];
  let componentTemplatesForMerge = site.url_file_map?.siteRoot?.componentTemplates;
  // Nothing of this site's REAL design for this component to ground the markup in: hold, never ship generic or
  // projected markup onto a real client page. A general design profile (colours, spacing, type) no longer counts as a
  // baseline for a COMPONENT: building a FAQ/table/links block from it is how an unstyled <dl class="section"> FAQ
  // reached a live blog post (2026-11-23). Only a template captured from the site's own component may render it.
  const holdForComponentCapture = async (detail) => {
    await (await import('../store/design-gate-decisions.js')).recordGateDecision(site.id, {
      draftId: draft.id ?? null, actionType: draft.action_type, gate: 'completeness', mode: 'enforce', blocked: true,
      reason: 'no-component-template', detail: { componentKey, repairable: true, ...detail },
    }).catch(() => {});
    // Ask the Design Agent to capture THIS component from the site (deduped: one pending job per site + component).
    await (async () => {
      const jobs = await import('../store/execution-jobs.js');
      if (await jobs.getQueuedComponentTemplateJob(site.id, draft.action_type)) return;
      await jobs.createComponentTemplateJob(site.id, [draft.action_type], { pageUrl: page });
    })().catch(() => {});
    await (await import('../store/design-knowledge.js')).recordDesignFailure(site.id, {
      patternId: 'design-incomplete', pageUrl: page, detail: `no captured ${componentKey} component for this page`,
      draftId: draft.id ?? null, validation: { passed: false, gate: 'baseline', mode: 'enforce' },
    }).catch(() => {});
    return {
      ok: false, reason: 'design-incomplete',
      error: `This site has no captured "${componentKey}" component that matches this page, so this was held instead of `
        + 'shipping markup the site never uses. The Design Agent has been asked to capture it; this retries once it has.',
      componentKey, actionType: draft.action_type,
    };
  };
  // Read before any hold below: a site that shows no such section still has a look, and the sections are built from it (page-look.js). null = the page could not be read or is
  // itself a run of headings; only then does a missing captured design hold the draft.
  const pageLook = mode === 'visible' && !markdownNative && page && addsSections && !isInlineContentPage(page) && draft.content?.sections?.length
    ? await measurePageLook((await resolveStylePageUrl(site, page).catch(() => ({ url: null }))).url || new URL(page, `${siteOriginFor(site)}/`).href) : null;
  if (siblingFaqTemplate && mode === 'visible') {
    componentTemplatesForMerge = { ...site.url_file_map?.siteRoot?.componentTemplates, faq: siblingFaqTemplate, qaContent: siblingFaqTemplate };
  }
  if (!markdownNative && !siblingFaqTemplate && !pageLook && lacksDesignBaseline(site, { componentKey, mode, gateMode: gateModeFor(site, 'designGate', designGateMode()) })) {
    // Same self-heal as before (the profile repair) plus a capture of this specific component.
    await (await import('../design-agent/lib/design-block-repair.js')).requeueProfileForRepeatedBlocks(site).catch(() => {});
    return holdForComponentCapture({ resolution: 'no-captured-template' });
  }
  if (!markdownNative && !siblingFaqTemplate && mode === 'visible' && componentKey && (siteLevelTemplate || hasPageCaptures || siteHasUsableDesignProfile(site))) {
    const resolved = await resolvePageComponentTemplate(site, draft.action_type, page);
    if (!resolved.ok && pageLook) componentTemplatesForMerge = { ...componentTemplatesForMerge, [componentKey]: undefined }; // the captured one does not fit this page: built from the page instead
    else if (!resolved.ok) {
      return {
        ok: false, reason: 'template-stale',
        error: `This page's live site no longer defines the CSS classes this template expects, and an automatic `
          + `attempt to derive a fresh "${componentKey}" template from ${page}'s own real design also failed: ${resolved.error}`,
        componentKey, actionType: draft.action_type,
      };
    }
    // Only override buildMergeValues' own componentTemplates lookup when
    // resolution actually picked something OTHER than the site-level entry
    // it would already read — a page-type/page-specific template, or a
    // freshly page-captured one. Passing the untouched map through the rest
    // of the time keeps this byte-for-byte identical to the old behavior for
    // every shared-design-system site, where the site tier is (correctly)
    // what always wins.
    if (resolved.tier && resolved.tier !== 'site' && resolved.template) {
      componentTemplatesForMerge = { ...site.url_file_map?.siteRoot?.componentTemplates, [componentKey]: resolved.template };
    }
    // Resolution can succeed with NO template (e.g. no page URL: the empty site tier). buildMergeValues would then
    // project one from the design profile or use its built-in default — never the site's own component.
    if (!pageLook && gateModeFor(site, 'designGate', designGateMode()) === 'enforce' && !componentTemplatesForMerge?.[componentKey]?.wrapper) {
      return holdForComponentCapture({ resolution: resolved.reason || resolved.source || 'no-template' });
    }
  }

  // A table is built, never held. The precedence is the site's own captured table (componentTemplates.table), then one projected from its own typography and colours, then ONE
  // standard table (marker-merge.js DEFAULT_TABLE_STYLE: full width, inline styles, colourless, a horizontal-scroll wrapper) that never borrows another site's look. A draft with a table
  // used to be held until a table was captured (2026-11-23); the owner decided on 2026-11-26 that a standard table is built instead, so no draft waits for a capture.

  // The design-integrity gate (design-integrity-gate proposal, change 04) —
  // last, because it's the most drastic refusal and every cheaper check
  // above should get a chance to give a more specific reason first.
  //
  // This action type's styled markup either comes from a REAL configured
  // componentTemplates entry (already checked for staleness above) OR —
  // when none is configured — from an ON-THE-FLY projection straight off
  // site.url_file_map.siteRoot.designProfile (buildMergeValues' own
  // templateFor fallback: `configured || projectComponentTemplate(...) ||
  // fallback`, marker-merge.js). BOTH paths trace back to the same captured
  // profile, so this gates on "does a usable profile exist and does it pass
  // automated role verification" — not on whether a componentTemplates entry
  // happens to be configured, and no longer on human sign-off (see
  // checkDesignIntegrityGate's own comment: verifyProfileRoles catches the
  // real incident class — a confirmed role-mismatch — automatically, and a
  // failure here quarantines only THIS draft, never the whole site).
  // Sections built from the page itself use nothing of the profile this judges.
  const builtFromPage = pageLook && (draft.content.sections.length > 1 || !componentTemplatesForMerge?.expandContent?.wrapper);
  if (!markdownNative && !siblingFaqTemplate && !builtFromPage && mode === 'visible' && siteHasUsableDesignProfile(site)) {
    const gate = await checkDesignIntegrityGate(site, { actionType: draft.action_type, findingId: draft.finding_id });
    if (!gate.ok) {
      return {
        ok: false, reason: 'design-integrity-failed',
        error: gate.error || `${gate.field} uses classes this site only ever uses for its ${gate.observedAs}.`,
      };
    }
  }

  // 'faq' and 'qa-content' each independently carry their own FAQPage
  // JSON-LD and land in DIFFERENT marker fields (see marker-merge.js), so
  // mode alone (decided above) isn't enough to prevent two separate FAQPage
  // schemas landing on the same page — the mode check downgrades this slot
  // to schema-only when the OTHER slot already went visible, but each slot
  // still emits its OWN schema regardless of mode. Re-scanning the same
  // file.content already fetched above (known engineering issue: validate a
  // schema type doesn't already exist before inserting one).
  const suppressSchema = INSPECTABLE_ACTION_TYPES.includes(draft.action_type) && hasExistingFaqSchema(file.content);
  const hasLinkMap = Boolean(site.url_file_map && (Object.keys(site.url_file_map.pages || {}).length || (site.url_file_map.patterns || []).length));
  // A related-guides CARD (the site's own, or the platform standard built from its measured look) needs each target page's real title, description and
  // image. Looked up only when the site has such a card, so every other site keeps exactly the plain list and makes no extra requests.
  let contentForBuild = draft.content;
  // Internal links are cards on every client: one with nothing saved yet gets its card read from its live pages now.
  if (draft.action_type === 'internal-links' && !markdownNative && !componentTemplatesForMerge?.relatedGuidesCard && !componentTemplatesForMerge?.relatedGuidesStandard) {
    const live = await liveRelatedGuidesTemplate(site, page);
    if (live) componentTemplatesForMerge = { ...componentTemplatesForMerge, ...live };
  }
  if (draft.action_type === 'internal-links' && !markdownNative && page && componentTemplatesForMerge?.relatedGuidesCard) {
    const url = (await resolveStylePageUrl(site, page).catch(() => ({ url: null }))).url || page;
    const fit = await relatedTemplatesFor(new URL(url, `${siteOriginFor(site)}/`).href, componentTemplatesForMerge);
    if (!fit.ok) return fit;
    componentTemplatesForMerge = fit.templates;
  }
  if (draft.action_type === 'internal-links' && (componentTemplatesForMerge?.relatedGuidesCard || componentTemplatesForMerge?.relatedGuidesStandard) && Array.isArray(draft.content?.suggestions)) {
    // A card whose article could not be read has no picture, summary or real title (Admizz PR #170: one bare card), so it is left out; with none left the draft waits.
    const readable = (await enrichSuggestionsWithMeta(site, draft.content.suggestions)).filter((s) => s.meta?.title);
    if (!readable.length && draft.content.suggestions.length) return { ok: false, reason: 'target-page-unreadable', error: 'The related articles could not be read just now, so their cards would have no picture or summary. Nothing was written. Try again in a moment.' };
    contentForBuild = { ...draft.content, suggestions: readable };
  }
  // The LIVE page is the design evidence for grounding the block (page-design-match.js); best effort, the page file is the fallback.
  let pageHtml = null;
  if (!markdownNative && page) {
    try { const r = await fetchHtml(new URL(page, `${siteOriginFor(site)}/`).href); pageHtml = r.ok ? r.html : null; } catch { pageHtml = null; }
  }
  // The template's verified FAQ exemplar (only when verified, fresh, and the site's design fingerprint is unchanged); null otherwise, which keeps today's behaviour.
  let storedComponents = null; let designTokens = null;
  const KINDS_FOR = { faq: ['faq'], 'internal-links': ['cards', 'related-links'], 'expand-content': ['content-section', 'table'], 'refresh-content': ['content-section', 'table'], table: ['table'], cta: ['cta'] };
  // A FAQ learned from the sibling posts IS this page's design: a component saved from another kind of page must not replace it.
  if (KINDS_FOR[draft.action_type] && !markdownNative && !siblingFaqTemplate && page) {
    try {
      // With the page's own type, as design protection asks it (protect.js): without it every page the survey did not capture (all of Admizz's posts) had no template.
      const key = templateKeyFor(site.url_file_map?.siteRoot?.designProfile, page, { pageType: classifyPageType(page, { propertyType: site?.property_type }) })?.key;
      if (key) {
        storedComponents = await loadVerifiedComponents(site.id, key, KINDS_FOR[draft.action_type], { siteFingerprint: site.design_fingerprint || null });
        // only to style the STANDARD component of a kind this site does not show itself; the site's own verified one always wins (standard-component.js)
        if (KINDS_FOR[draft.action_type].some((k) => !storedComponents[k])) designTokens = await loadBaselineTokens(site.id, key);
      }
    } catch { storedComponents = null; designTokens = null; }
  }
  const buildWith = (components) => buildMergeValues(draft.action_type, contentForBuild, mode, componentTemplatesForMerge, site.url_file_map?.siteRoot?.designProfile, {
    suppressSchema, page, fileContent: file.content, pageHtml, storedComponents: components, designTokens, pageLook, siteId: site.id, cardsOnly: true,
    // A link target must resolve in this site's url_file_map; a site with no
    // page map at all is not judged on it (nothing to resolve against).
    resolveLinkTarget: hasLinkMap ? (url) => isPageMapped(site, url, 'internal-links') : null,
  });
  const built = markdownNative ? { ok: true, values: { [MARKER_FIELD_BY_ACTION_TYPE[draft.action_type]]: markdownNative.rendered.value } } : buildWith(storedComponents);
  if (!built.ok) return { ok: false, reason: 'draft-not-ready', error: built.error };

  // Responsive preview (generators/lib/responsive-preview-gate.js) — every
  // check above is structural/static; this is the one that actually renders
  // the exact content about to publish, in a real browser, at mobile/tablet/
  // desktop widths, and diffs against the live page's own baseline so a
  // pre-existing site defect is never blamed on this draft. Scoped the same
  // as the freshness check above (design-sensitive types, visible mode only)
  // — a schema-only/meta-title splice has nothing rendered to check.
  //
  // Enforced by default (RESPONSIVE_GATE_ENFORCE=false opts back out). This
  // used to be informational-only, the same rollout posture
  // checkDesignIntegrityGate used before it started refusing drafts — but
  // "informational" on its own is exactly what CLAUDE.md's design-preservation
  // rule forbids: a real, measured layout regression must never ship
  // silently. What makes turning this into a real gate safe now is that it
  // is no longer a dead end when it fires — routes/action-center.js's
  // approveAndPublishDraft calls preview() (which reaches this same check)
  // inside a bounded repair-and-recheck loop before a human ever sees a
  // failure, so a real regression gets an automatic chance to self-correct
  // first, same as every other gate in this pipeline.
  let responsivePreview = null;
  const componentField = MARKER_FIELD_BY_ACTION_TYPE[draft.action_type];
  const marker = componentField && markerMap[componentField];
  if (!markdownNative && mode === 'visible' && componentKey && marker && built.values[componentField]) {
    // Judged where the change will land, exactly like the style check below: a client with a stage site (MOBILISE) carries design on stage that the live page
    // does not have yet, so rendering the block into the LIVE page measured "layout breaks" the stage page does not have.
    const layoutPage = await resolveStylePageUrl(site, page).catch(() => ({ url: page, source: 'live' }));
    responsivePreview = await checkResponsivePreview({
      pageUrl: layoutPage.url, marker, newContentHtml: built.values[componentField], intoArticle,
    }).catch((err) => ({ ok: false, reason: 'unreachable', error: err.message }));

    // The live page could not be reached to render it: the layout check did
    // NOT pass, it did not run. Hold this item (transient, retried — see
    // attempt-classification) rather than ship unchecked; the run moves on to
    // other clients and comes back to this one at the end.
    if (!responsivePreview.ok && responsivePreview.reason === 'check-crashed' && process.env.RESPONSIVE_GATE_ENFORCE !== 'false') {
      console.error(`[responsive-preview] check crashed on ${page} (${marker}): ${responsivePreview.error}`);
      return { ok: false, reason: 'check-crashed', error: 'The layout check failed on this page, so this was held, not shipped.' };
    }
    if (!responsivePreview.ok && (responsivePreview.reason === 'unreachable' || responsivePreview.reason === 'browser-unavailable') && process.env.RESPONSIVE_GATE_ENFORCE !== 'false') {
      return { ok: false, reason: 'unreachable', error: 'The layout check could not run (the live page was unreachable, or no browser was available), so this was held, not shipped.' };
    }
    if (responsivePreview.ok && responsivePreview.broken && process.env.RESPONSIVE_GATE_ENFORCE !== 'false') {
      return {
        ok: false, reason: 'responsive-regression',
        error: `This content breaks the page's layout at a real device width: ${describeResponsiveRegressions(responsivePreview.regressions)}.`,
        regressions: responsivePreview.regressions,
        // The exact markup that was rendered, so the repair step can tell a hazard in the draft's own content
        // (inline sizing, an unbreakable string) from something outside it (design-repair.js).
        draftHtml: built.values[componentField],
        pageUrl: page,
        marker,
      };
    }
  }

  const stylesOf = (html) => [...String(html || '').matchAll(/\sstyle\s*=\s*"([^"]*)"/g)].map((m) => m[1]);
  const unrepairedStyles = new Set(stylesOf(built.values[componentField]));

  // Style fidelity (generators/lib/style-fidelity-gate.js) — the responsive check above asks whether the block overflows or clips; this one asks whether it LOOKS
  // like the page it lands on. Same live-page render, but it also covers a first insertion (no marker on the live page yet) and Markdown sites, which the
  // responsive check skips. A bare <dl> FAQ passes every other check and renders as plain text (MOBILISE and Superrank, 2026-11-23); here it is refused.
  // STYLE_FIDELITY_GATE=log records without refusing, =off skips. A check that could not run (page unreachable, no browser) is never a verdict.
  const styleMode = styleFidelityMode();
  const builtForSite = built.componentOrigin === 'standard' || built.builtFromSite === true;
  let looksLikePage = false; // true only when the rendered check really ran and passed
  if (styleMode !== 'off' && mode === 'visible' && componentField && marker && built.values[componentField]) {
    // Judged where the change will land: the stage site when the client has one (its stage design may not be live yet), the live page otherwise.
    const stylePage = await resolveStylePageUrl(site, page).catch(() => ({ url: page, source: 'live' }));
    // A design taken from another page of this website is judged against that page's sizes and colours too: they are the website's own.
    const copied = built.nativeKind ? storedComponents?.[built.nativeKind] : null;
    const referenceUrls = [siblingFaqTemplate?.referenceUrl || (copied?.fromLibrary ? copied.sourceUrl : null)].filter(Boolean);
    const style = await checkStyleFidelity({ pageUrl: stylePage.url, marker, newContentHtml: built.values[componentField], intoArticle, ownContainer: builtForSite, referenceUrls })
      .catch((err) => ({ ok: false, reason: 'unreachable', error: err.message }));
    // The check did not run (the live page was unreachable, or no browser slot was free): that is NOT a pass. Held and retried, exactly as the responsive check
    // above holds the same situation, rather than shipped unlooked-at. (Production's last 3 days: 3 browser-based runs skipped because every slot was busy.)
    if (!style.ok && style.reason === 'check-crashed' && styleMode === 'enforce') {
      console.error(`[style-fidelity] check crashed on ${page} (${marker}): ${style.error}`);
      return { ok: false, reason: 'check-crashed', error: 'The style check failed on this page, so this was held, not shipped.' };
    }
    if (!style.ok && ['unreachable', 'browser-unavailable'].includes(style.reason) && styleMode === 'enforce') {
      return { ok: false, reason: 'unreachable', error: 'The style check could not run (the live page was unreachable, or no browser was available), so this was held, not shipped.' };
    }
    // A style failure is something to FIX: when every issue is one a mechanical repair can act on (alignment, a font size or colour the page does use), the block is moved toward the
    // page's own measured values and put through the SAME check again, up to twice. Only a block that then passes is used; otherwise it is refused with the original evidence.
    let styleResult = style; let styleRepaired = null;
    for (let attempt = 0; attempt < 2 && styleResult.ok && !styleResult.skip && !styleResult.passed && styleMode === 'enforce'; attempt++) {
      const fix = repairStyleIssues(built.values[componentField], styleResult.issues, styleResult.measured);
      if (!fix?.changed) break;
      const again = await checkStyleFidelity({ pageUrl: stylePage.url, marker, newContentHtml: fix.html, intoArticle, ownContainer: builtForSite, referenceUrls }).catch(() => null);
      if (!again?.ok) break;
      styleRepaired = { html: fix.html, applied: [...(styleRepaired?.applied || []), ...fix.applied] };
      styleResult = again;
      if (again.passed) { built.values[componentField] = fix.html; console.log(`[style-fidelity] repaired ${page} (${marker}): ${styleRepaired.applied.join('; ')}`); }
    }
    if (styleResult !== style && styleResult.ok && !styleResult.passed) styleResult = style; // the repair did not pass: report the ORIGINAL failure, not the repaired one
    // The component copied from elsewhere on the site does not suit THIS page: rewriting the words cannot change that (3 wasted rewrites a page, 2026-12-25), so the block is rebuilt
    // in the site's plain section design and put through the same look and layout checks. Used only when it passes both, and never over a section the page already has.
    const own = file.content.split(`SEOAI:${marker}:START`)[1]?.split(`SEOAI:${marker}:END`)[0] || '';
    const firstInsertion = !/<[a-z]/i.test(own);
    if (styleMode === 'enforce' && firstInsertion && built.nativeKind && styleResult.ok && !styleResult.skip && !styleResult.passed) {
      const plain = buildWith(null);
      const html = plain.ok ? plain.values[componentField] : null;
      if (html && html !== built.values[componentField]) {
        const ownContainer = plain.componentOrigin === 'standard' || plain.builtFromSite === true;
        const look = await checkStyleFidelity({ pageUrl: stylePage.url, marker, newContentHtml: html, intoArticle, ownContainer }).catch(() => null);
        const layout = look?.ok && !look.skip && look.passed ? await checkResponsivePreview({ pageUrl: stylePage.url, marker, newContentHtml: html, intoArticle }).catch(() => null) : null;
        if (layout?.ok && !layout.broken) {
          Object.assign(built, { nativeKind: undefined, componentOrigin: undefined, builtFromSite: undefined }, plain);
          styleResult = look; responsivePreview = layout;
          console.log(`[style-fidelity] ${page} (${marker}): the copied component did not suit this page, so the site's plain design was used.`);
        }
      }
    }
    // Still refused: the worker is told which element is wrong, where and by how much, and its style changes go through the same checks (design-worker-repair.js).
    // Passed: the worker looks at real screenshots of it, and what it sees wrong goes through the same repair.
    if (styleMode === 'enforce' && firstInsertion && styleResult.ok && !styleResult.skip) {
      const { repairDesignWithWorker, inspectBlock, lookAtBlock, shootBlock } = await import('../generators/lib/design-worker-repair.js');
      const at = { pageUrl: stylePage.url, marker, intoArticle };
      const ownContainer = built.componentOrigin === 'standard' || built.builtFromSite === true;
      const measure = (html) => checkStyleFidelity({ ...at, newContentHtml: html, ownContainer, referenceUrls });
      const look = (html) => lookAtBlock({ html, siteId: site.id, pageUrl: stylePage.url, shoot: (h) => shootBlock({ ...at, html: h, ownContainer }) });
      const repair = async (issues, check) => {
        const fixed = await repairDesignWithWorker({ html: built.values[componentField], issues, siteId: site.id, check, inspect: (html) => inspectBlock({ ...at, html, ownContainer, referenceUrl: referenceUrls[0] }) });
        const layout = fixed ? await checkResponsivePreview({ ...at, newContentHtml: fixed.html }).catch(() => null) : null;
        if (!layout?.ok || layout.broken) return false;
        built.values[componentField] = fixed.html; styleResult = fixed.result; responsivePreview = layout;
        console.log(`[style-fidelity] worker repaired ${page} (${marker}): ${fixed.applied.join(' | ')}`);
        return true;
      };
      if (!styleResult.passed) await repair(styleResult.issues, measure);
      const seen = styleResult.passed ? await look(built.values[componentField]) : null;
      if (seen?.length) {
        const both = async (html) => { const m = await measure(html); if (!m.ok || m.skip || !m.passed) return m; const l = await look(html); return l ? { ...m, passed: !l.length, issues: l } : { ok: false }; };
        if (!await repair(seen, both)) styleResult = { ...styleResult, passed: false, issues: seen };
      }
    }
    looksLikePage = Boolean(styleResult.ok && !styleResult.skip && styleResult.passed);
    if (styleResult.ok && !styleResult.skip && !styleResult.passed) {
      const summary = describeStyleIssues(styleResult.issues);
      if (styleMode === 'enforce') {
        return {
          ok: false, reason: 'style-fidelity-failed',
          error: `This block would not look like the rest of the page: ${summary}`,
          issues: styleResult.issues, draftHtml: built.values[componentField], pageUrl: page, marker, repairTried: styleRepaired ? styleRepaired.applied : [],
        };
      }
      console.warn(`[style-fidelity] log mode — ${page} (${marker}): ${summary}`);
    }
  }

  // STRICT DESIGN PROTECTION (lib/design-protection, Phase 3): the one gate every VISIBLE change passes, judged against this page's own template baseline at 1440 and
  // 390 px. DESIGN_PROTECTION_MODE=log (the default) only records what it would hold; 'enforce' waits (no baseline / could not check), refuses a measured break and
  // ships the repaired markup when a bounded repair passed the same check. The checks above keep enforcing meanwhile.
  if (mode === 'visible' && componentField && marker && built.values[componentField]) {
    const { protectMarkerSplice, toPendingError } = await import('../lib/design-protection/hooks.js');
    const protection = await protectMarkerSplice({ site, draft, page, marker, intoArticle, html: built.values[componentField], componentOrigin: built.componentOrigin || null, nativeComponent: built.nativeKind && storedComponents?.[built.nativeKind]?.ownStyle ? { kind: built.nativeKind, ownStyle: storedComponents[built.nativeKind].ownStyle } : null })
      .catch((err) => ({ ok: true, verdict: 'error', error: err.message, html: built.values[componentField], reasons: [] })); // protection's own failure never ships or blocks by itself
    if (!protection.ok) {
      if (protection.pending) throw await toPendingError(protection, page);
      return { ok: false, reason: `design-protection-${protection.verdict}`, error: protection.error, draftHtml: built.values[componentField], pageUrl: page, marker };
    }
    if (protection.repaired && protection.html) built.values[componentField] = protection.html;
  }

  // Inline values only the two measured repairs above added. The design-integrity gate refused them, so every such block was rewritten three times and dropped (2026-12-25).
  // A block the site has no example of is built from its measured look, or copied from its own card, and carries that look inline. Once the rendered check above has passed it,
  // all of its inline values are the site's own: refusing them sent back every block the site had no design for (owner, 2026-12-25: build it, do not send it back).
  const measuredBlock = looksLikePage && (built.componentOrigin === 'standard' || built.builtFromSite === true);
  const measuredStyles = stylesOf(built.values[componentField]).filter((st) => measuredBlock || !unrepairedStyles.has(st));

  // Resolves any marker in markerMap that isn't already in the live file —
  // the universal insertion engine (insertion-engine.js's resolveInsertion):
  // learned-strategy-first (strategy-registry.js), then real structural
  // detection, creating whatever's missing inline. `oldContent` below stays
  // the true original fetch, so the diff a reviewer sees includes any
  // marker's own creation alongside the content splice, not just the
  // content — nothing here skips review (this is still the same daily batch
  // PR every other draft goes through), it only removes the separate manual
  // "push an empty marker first" step that used to have to happen before a
  // draft could even reach preview, and the separate stand-alone bootstrap
  // PR that used to have to be merged first.
  // Opt-in expand-content placement (siteRoot.expandStructureRef): a newly
  // created marker goes above the page's trailing FAQ/CTA, not below them.
  // null for every other action type and every tenant that has not opted in.
  const expandPrior = draft.action_type === 'expand-content'
    ? await loadExpandStructurePrior(site, { actionType: 'expand-content', pageType: classifyPageType(page, { propertyType: site?.property_type }) })
    : null;
  // The standard page order (lib/section-order.js) is the site's own opt-in and does not depend on a learned reference. When the site has
  // not opted in, the learned-reference rule above is used exactly as before.
  const placement = standardPlacementFor(site, draft.action_type, componentField, { article: isArticle })
    || (expandPrior && componentField ? { field: componentField, beforeRoles: expandPrior.placement.before } : null);
  let placedContent = markdownNative
    ? placeMarkdownMarker(file.content, markerMap[MARKER_FIELD_BY_ACTION_TYPE[draft.action_type]], markdownNative.rendered).content
    : importedBody ?? documentQa?.content ?? file.content;
  let lineKeysForInsert = resolveLineKeys(site, page, draft.action_type);
  // A title fix on a front-matter page goes to the site's SEO-title field, never the visible headline (markdown-native.js). Any front-matter page, not only .md:
  // Chayce's .njk pages had their `title:` (headline AND <title>, base.njk) overwritten unchecked (SRANK-49). The layout says which key <title> prints.
  if (draft.action_type === 'meta-title' && (isMarkdownFile(filePath) || hasFrontMatter(placedContent))) {
    const siblings = await loadSiblingMarkdown(site, filePath, { getRepoTree, getFileContent, ref: branch }).catch(() => []);
    const layoutKeys = await layoutTitleKeysFor(site, placedContent, filePath, { fetchFile: getFileContent, ref: branch }).catch(() => null);
    const plan = planMarkdownTitleField(placedContent, siblings, lineKeysForInsert, { layoutKeys });
    if (!plan.ok) return { ok: false, reason: plan.reason, error: plan.error };
    placedContent = plan.content;
    lineKeysForInsert = plan.lineKeys;
  }
  // What this site calls its own FAQ and call-to-action sections, learned from its captured pages, in addition to the generic words (section-signals.js).
  // A page that is only front-matter data (empty body) still has a real body slot when its layout outputs `{{ content }}` (layout-slot.js). Proven here from the layout file
  // for the visible body fields only; false/null leave the engine exactly as it was.
  const layoutSlots = BODY_SLOT_ACTION_TYPES.has(draft.action_type) && !isMarkdownFile(filePath) && !isJsxFile(filePath)
    ? (await layoutSlotsContent(site, placedContent, filePath, { ref: branch }).catch(() => null)) === true
    : false;
  const { content: ensuredContent, unresolved } = await resolveInsertion(site, placedContent, filePath, markerMap, { layoutSlotsContent: layoutSlots, placement, lineKeys: lineKeysForInsert, signals: placement ? learnSectionSignals(site.url_file_map?.siteRoot?.designProfile) : null });

  // Body sections go above the page's FAQ and Related guides, never below them. Placement moves an empty slot; a slot that could not be
  // moved (it already holds content, or its heading was not found) is refused here rather than shipped under the FAQ.
  if (markdownNative && (draft.action_type === 'expand-content' || draft.action_type === 'refresh-content')) {
    const below = expandedContentBelowClosingSection(ensuredContent, markerMap[MARKER_FIELD_BY_ACTION_TYPE[draft.action_type]]);
    if (below) return { ok: false, reason: 'expanded-content-below-faq', error: below };
  }

  // The layout prints the page's body under its footer (Zennly's feature pages): held, never published below the end of the page.
  if (addsSections && !isArticle && placement && !markdownNative && layoutSlots && layoutPrintsBodyBelowFooter(await layoutSourceFor(site, file.content, filePath, { ref: branch }))) {
    return { ok: false, reason: 'layout-body-below-footer', error: `The layout of ${filePath} prints the page body below its footer, so added sections have no place on this page.` };
  }

  // Never splice into a page whose markers are already broken (two START, one END, ...): the splice would nest or repeat blocks and break the page's design (Chayce downsizing page, 2026-12-18). Held for a person to repair.
  const corrupted = findMarkerCorruption(ensuredContent, filePath);
  if (corrupted.length) return { ok: false, reason: 'target-file-markers-corrupted', error: `${filePath} already has broken SuperRank markers (${corrupted.join(', ')}); not applied so the page is not made worse. Repair the file, then retry.` };
  // Same for the new block itself: an unbalanced <div>/<section> would break every section after it.
  for (const [field, value] of Object.entries(built.values || {})) {
    const unbalanced = typeof value === 'string' ? findUnbalancedBlockHtml(value) : [];
    if (unbalanced.length) return { ok: false, reason: 'block-html-unbalanced', error: `The ${field} content has unbalanced HTML (${unbalanced.join('; ')}); not applied so the page design is not broken.` };
  }

  const spliced = spliceMarkers(ensuredContent, markerMap, built.values);
  // Per this platform's daily-batch contract: a field that couldn't be
  // safely resolved must never be spliced with real content and must never
  // reach a PR — reported honestly, by name, with its real reason, rather
  // than a generic "add this marker manually" message. This draft alone is
  // unresolved; nothing here prevents any OTHER draft in the same batch from
  // applying and reaching the PR normally. See insertion-engine.js's
  // buildUnresolvedInsertionFailure for the (independently unit-tested)
  // contract this enforces.
  const failure = buildUnresolvedInsertionFailure(filePath, spliced, unresolved);
  if (failure) return failure;

  // A block built from the platform's STANDARD fallback (no component of the site's own) is made of inline styles, and the final design-integrity gate (github-ops.js
  // pushDraftBranch) refuses inline styles and unknown classes on a page whose design lives in its classes. Found only at push time, that refusal could not be repaired and the
  // same draft was refused again every day (zunkireelabs.com and another client, 2026-12-07: ~17 drafts). Judged here with the SAME gate, it becomes what a missing component
  // already is: held, the site's own component queued for capture, retried once it exists, and handed to a person after MAX_DEFERRALS rounds. Nothing that would have shipped is held.
  if (built.componentOrigin === 'standard' && mode === 'visible' && componentKey && pageDesignIntegrityMode() === 'enforce') {
    const integrity = await validatePageDesignIntegrity(site, draft, [{ path: filePath, content: spliced.newContent, measuredStyles, measuredBlock }], { fetchFile: async () => ({ content: file.content }), mode: 'enforce' })
      .catch(() => ({ ok: true })); // a check that could not run is never a verdict (same contract as the gate itself)
    if (!integrity.ok) return holdForComponentCapture({ resolution: 'standard-block-conflicts-with-page-design', integrity: String(integrity.error || '').slice(0, 300) });
  }

  return {
    ok: true, filePath, oldContent: file.content, newContent: spliced.newContent, changedRegions: spliced.changedRegions, ...(built.notes?.length ? { notes: built.notes } : {}),
    renderMode: mode, renderModeConfidence: inspection?.confidence ?? null, renderModeReason: inspection?.reason ?? null,
    measuredStyles, measuredBlock,
    // Carried through even when not enforced (RESPONSIVE_GATE_ENFORCE unset)
    // so a caller/log can see what the check WOULD have refused, during the
    // watch-before-block rollout window — never silently discarded.
    responsivePreview,
  };
}

// For an already-implemented draft, "preview" means something different:
// there's no pending change to review, just the real content that's
// actually live right now. No recomputation, no render-mode re-inspection —
// the marker already holds whatever was genuinely applied at merge time, so
// this just reads it, verbatim. Kept deliberately separate from
// computeMarkerMerge rather than reusing it with a flag, since recomputing
// a "diff" against content that's already merged would be comparing the
// live file to itself and could even produce a misleading result if
// something (like render mode) would resolve differently today than it did
// at merge time.
async function previewLiveMarkerContent(site, draft) {
  const page = draft.content?.page || draft.input?.page;
  const filePath = resolveActionFile(site, page, draft.action_type);
  if (!filePath) {
    return { ok: false, reason: 'no-file-mapping', error: `No url_file_map entry matches "${page || '(no page)'}".` };
  }

  const markerMap = resolveMarkers(site, page, draft.action_type);
  if (!markerMap) {
    const { field, marker } = markerConfigExample(draft.action_type);
    return { ok: false, reason: 'no-insertion-marker', error: `No markers configured for "${page}" — add e.g. {"${field}":"${marker}"} to url_file_map.pages[...].placements or .markers.` };
  }

  const branch = baseBranch(site);
  const file = await getFileContent(site, filePath, branch);
  if (!file) {
    return { ok: false, reason: 'file-not-found', error: `${filePath} does not exist on branch "${branch}".` };
  }

  const changedRegions = Object.entries(markerMap)
    .map(([field, markerName]) => ({ field, markerName, content: getMarkerContent(file.content, markerName) }))
    .filter((r) => r.content !== null);

  if (!changedRegions.length) {
    return { ok: false, reason: 'no-insertion-marker', error: `No SEOAI markers found in ${filePath} for this draft's fields — it may have been removed or overwritten since this draft was implemented.` };
  }

  return { ok: true, filePath, live: true, changedRegions };
}

// Pushes a real branch (forked from the site's default branch) with the
// real change — not merged yet (see mergeToStage below). Staff reviews the
// real diff (Draft Preview panel, unchanged — same computeMarkerMerge
// output) before deciding to merge the PR. `opts.renderModeOverride` is
// ignored by llms-txt (no mode concept) and simply unused for anything but
// marker-merge types.
export async function apply(site, draft, opts = {}) {
  const { batchInfo, failure: batchFailure } = await resolveBatchBranch(site);
  if (batchFailure) return batchFailure;
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  const beforeRef = batchInfo.exists ? batchInfo.branchName : baseBranch(site);
  if (draft.action_type === 'llms-txt') return pushLlmsTxtBranch(site, draft, batchInfo);
  if (draft.action_type === 'sitemap') return pushSitemapBranch(site, draft, batchInfo);
  if (draft.action_type === 'sitemap-removal') return pushSitemapRemovalBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'security-headers') return pushSecurityHeadersBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'compression-nginx') return pushCompressionBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'soft-404-nginx') return pushSoft404NginxBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'redirect-chain-nginx') return pushRedirectChainNginxBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'robots-fix') return pushRobotsFixBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'robots-bootstrap') return pushRobotsBootstrapBranch(site, draft, batchInfo);
  if (draft.action_type === 'indexnow') return pushIndexNowBranch(site, draft, batchInfo);
  if (draft.action_type === 'redirect-fix') return pushRedirectFixBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'redirect-add') return pushRedirectAddBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'broken-link-fix') return pushBrokenLinkFixBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'duplicate-id-fix') return pushDuplicateIdFixBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'schema-repair') return pushSchemaRepairBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'content-integrity-repair') return pushContentIntegrityBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'sitemap-frontmatter-exclude') return pushSitemapExcludeBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'alt-text') return pushAltTextBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'blog-image') return pushBlogImageBranch(site, draft, batchInfo, beforeRef);
  if (isTemplateBreadcrumbs(draft)) return pushTemplateBreadcrumbsBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'html-lang') return pushHtmlLangBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'viewport') return pushViewportBranch(site, draft, batchInfo, beforeRef);
  if (draft.action_type === 'blog-pagination') return pushBlogPaginationBranch(site, draft, batchInfo, beforeRef);
  if (MARKER_MERGE_TYPES.has(draft.action_type)) {
    const merged = await computeMarkerMerge(site, draft, opts.renderModeOverride, beforeRef);
    if (!merged.ok) return merged;
    const pushed = await pushDraftBranch(site, draft, [{ path: merged.filePath, content: merged.newContent, measuredStyles: merged.measuredStyles, measuredBlock: merged.measuredBlock }], batchInfo);
    return pushed.ok ? { ...pushed, renderMode: merged.renderMode } : pushed;
  }
  return { ok: false, reason: 'merge-strategy-not-implemented', error: `No merge strategy for action type "${draft.action_type}".` };
}

// branch_pushed -> PR opened into the site's default branch (human merges
// on GitHub). Despite the name — kept as-is because implementers/registry.js
// checks for this exact export name at load time (see
// server/implementers/registry.js) — this doesn't merge into stage at all,
// it opens a PR. draft.branch_name is already real (persisted by
// markDraftBranchPushed after apply() above succeeded) — this step only
// opens the PR, no new file writes.
export async function mergeToStage(site, draft) {
  if (!draft.branch_name) return { ok: false, reason: 'no-branch', error: 'No branch has been pushed for this draft yet.' };
  return openPrForBranch(site, draft, draft.branch_name);
}

// Zero-write dry run — the real diff a reviewer sees before approving,
// computed by the exact same merge function apply() uses. llms-txt has no
// "merge" step (its draft content already IS the full file body), so its
// preview is just that raw content shown as the "after" — still real, still
// a genuine before/after via a live fetch of the current file.
export async function preview(site, draft, opts = {}) {
  if (draft.status === 'implemented') {
    if (draft.action_type === 'llms-txt') {
      const llmsPath = resolveSiteRootFile(site, 'llmsTxt');
      if (!llmsPath) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.llmsTxt is not configured.' };
      const file = await getFileContent(site, llmsPath, baseBranch(site));
      return { ok: true, filePath: llmsPath, live: true, changedRegions: [{ field: 'llmsTxt', content: file?.content || '' }] };
    }
    if (draft.action_type === 'sitemap') {
      const path = resolveSiteRootFile(site, 'sitemap');
      if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.sitemap is not configured.' };
      const file = await getFileContent(site, path, baseBranch(site));
      return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'sitemapXml', content: file?.content || '' }] };
    }
    if (draft.action_type === 'security-headers') return previewLiveSecurityHeaders(site, draft);
    if (draft.action_type === 'compression-nginx') return previewLiveCompression(site, draft);
    if (draft.action_type === 'sitemap-removal') return previewLiveSitemapRemoval(site, draft);
    if (draft.action_type === 'soft-404-nginx') return previewLiveSoft404Nginx(site, draft);
    if (draft.action_type === 'redirect-chain-nginx') return previewLiveRedirectChainNginx(site, draft);
    if (draft.action_type === 'robots-fix') return previewLiveRobotsFix(site, draft);
    if (draft.action_type === 'robots-bootstrap') {
      const path = resolveSiteRootFile(site, 'robotsTxt');
      if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.robotsTxt is not configured.' };
      const file = await getFileContent(site, path, baseBranch(site));
      return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'robotsTxt', content: file?.content || '' }] };
    }
    if (draft.action_type === 'indexnow') {
      const path = indexNowTargetPath(site, draft.content?.key);
      if (!path) return { ok: false, reason: 'no-file-mapping', error: INDEXNOW_NOT_CONFIGURED };
      const file = await getFileContent(site, path, baseBranch(site));
      return { ok: true, filePath: path, live: true, changedRegions: [{ field: 'indexnowKeyFile', content: file?.content || '' }] };
    }
    if (draft.action_type === 'redirect-fix') return previewLiveRedirectFix(site, draft);
    if (draft.action_type === 'redirect-add') return previewLiveRedirectAdd(site, draft);
    if (draft.action_type === 'broken-link-fix') return previewLiveBrokenLinkFix(site, draft);
    if (draft.action_type === 'duplicate-id-fix') return previewLiveDuplicateIdFix(site, draft);
    if (draft.action_type === 'schema-repair') return previewLiveSchemaRepair(site, draft);
    if (draft.action_type === 'content-integrity-repair') return previewLiveContentIntegrity(site, draft);
    if (draft.action_type === 'sitemap-frontmatter-exclude') return previewLiveSitemapExclude(site, draft);
    if (draft.action_type === 'alt-text') return previewLiveAltText(site, draft);
    if (draft.action_type === 'blog-image') return previewLiveBlogImage(site, draft);
    if (isTemplateBreadcrumbs(draft)) return previewLiveTemplateBreadcrumbs(site, draft);
    if (draft.action_type === 'html-lang') return previewLiveHtmlLang(site, draft);
    if (draft.action_type === 'viewport') return previewLiveViewport(site, draft);
    if (draft.action_type === 'blog-pagination') return previewLiveBlogPagination(site, draft);
    if (MARKER_MERGE_TYPES.has(draft.action_type)) return previewLiveMarkerContent(site, draft);
    return { ok: false, reason: 'merge-strategy-not-implemented', error: `No live view available for "${draft.action_type}" yet.` };
  }

  const { batchInfo, failure: batchFailure } = await resolveBatchBranch(site);
  if (batchFailure) return batchFailure;
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  const beforeRef = batchInfo.exists ? batchInfo.branchName : baseBranch(site);

  if (draft.action_type === 'llms-txt') {
    const llmsPath = resolveSiteRootFile(site, 'llmsTxt');
    if (!llmsPath) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.llmsTxt is not configured.' };
    const file = await getFileContent(site, llmsPath, beforeRef);
    return { ok: true, filePath: llmsPath, oldContent: file?.content || '', newContent: draft.content.llmsTxt };
  }
  if (draft.action_type === 'sitemap') {
    const path = resolveSiteRootFile(site, 'sitemap');
    if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.sitemap is not configured.' };
    const file = await getFileContent(site, path, beforeRef);
    return { ok: true, filePath: path, oldContent: file?.content || '', newContent: draft.content.sitemapXml };
  }
  if (draft.action_type === 'security-headers') return computeSecurityHeadersMerge(site, draft, beforeRef);
  if (draft.action_type === 'compression-nginx') return computeCompressionMerge(site, draft, beforeRef);
  if (draft.action_type === 'sitemap-removal') return computeSitemapRemovalMerge(site, draft, beforeRef);
  if (draft.action_type === 'soft-404-nginx') return computeSoft404NginxMerge(site, draft, beforeRef);
  if (draft.action_type === 'redirect-chain-nginx') return computeRedirectChainNginxMerge(site, draft, beforeRef);
  if (draft.action_type === 'robots-fix') return computeRobotsFixMerge(site, draft, beforeRef);
  if (draft.action_type === 'robots-bootstrap') {
    const path = resolveSiteRootFile(site, 'robotsTxt');
    if (!path) return { ok: false, reason: 'no-file-mapping', error: 'site.url_file_map.siteRoot.robotsTxt is not configured.' };
    const file = await getFileContent(site, path, beforeRef);
    return { ok: true, filePath: path, oldContent: file?.content || '', newContent: draft.content.robotsTxt };
  }
  if (draft.action_type === 'indexnow') {
    const path = indexNowTargetPath(site, draft.content?.key);
    if (!path) return { ok: false, reason: 'no-file-mapping', error: INDEXNOW_NOT_CONFIGURED };
    const file = await getFileContent(site, path, beforeRef);
    return { ok: true, filePath: path, oldContent: file?.content || '', newContent: keyFileContent(draft.content.key) };
  }
  if (draft.action_type === 'redirect-fix') return computeRedirectFixMerge(site, draft, beforeRef);
  if (draft.action_type === 'redirect-add') return computeRedirectAddMerge(site, draft, beforeRef);
  if (draft.action_type === 'broken-link-fix') return computeBrokenLinkFixMerge(site, draft, beforeRef);
  if (draft.action_type === 'duplicate-id-fix') return computeDuplicateIdFixMerge(site, draft, beforeRef);
  if (draft.action_type === 'schema-repair') return computeSchemaRepairMerge(site, draft, beforeRef);
  if (draft.action_type === 'content-integrity-repair') return computeContentIntegrityMerge(site, draft, beforeRef);
  if (draft.action_type === 'sitemap-frontmatter-exclude') return computeSitemapExcludeMerge(site, draft, beforeRef);
  if (draft.action_type === 'alt-text') return computeAltTextMerge(site, draft, beforeRef);
  if (draft.action_type === 'blog-image') return computeBlogImageMerge(site, draft, beforeRef);
  if (isTemplateBreadcrumbs(draft)) return computeTemplateBreadcrumbsMerge(site, draft, beforeRef);
  if (draft.action_type === 'html-lang') return computeHtmlLangMerge(site, draft, beforeRef);
  if (draft.action_type === 'viewport') return computeViewportMerge(site, draft, beforeRef);
  if (draft.action_type === 'blog-pagination') return computeBlogPaginationMerge(site, draft, beforeRef);
  if (MARKER_MERGE_TYPES.has(draft.action_type)) return computeMarkerMerge(site, draft, opts.renderModeOverride, beforeRef);
  return { ok: false, reason: 'merge-strategy-not-implemented', error: `No preview available for "${draft.action_type}" yet.` };
}
