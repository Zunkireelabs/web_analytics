import { getSearchPerformanceRange, getSiteById } from '../store/read.js';
import { analyzePageUrl, requireGroundedContent } from '../agents/lib/page-content.js';
import { ownDomains, filterOwnDomainPages, hostnameOf } from '../agents/lib/site-domain.js';
import { filterByScope, crossSiteLinkTargets, linkTargetAllowed } from '../agents/lib/site-scope.js';
import { callLLMForJson } from '../llm.js';
import { withDesignCorrections } from './lib/design-corrections.js';
import { findLinkSuggestionIssues } from './lib/output-guard.js';
import { isPageMapped } from '../implementers/lib/url-file-map.js';
import { llmFailure } from './lib/llm-error.js';
import { untrustedPageText } from './lib/untrusted-text.js';

export const meta = {
  id: 'internal-links',
  name: 'Internal Links Generator',
  description: 'Suggests internal link opportunities from a page\'s real text to other real ranking pages on the site.',
  recommendationTags: ['Add internal links', 'Missing internal links'],
};

const CANDIDATE_LIMIT = 30;
const MIN_CARDS = 3; // the links are drawn as a row of cards: one alone looks unfinished
const DEFAULT_WINDOW_DAYS = 90;

function defaultRange() {
  const end = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - DEFAULT_WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  return { start, end };
}

/** Real candidate targets only, never the source page itself. */
function linkCandidates(site, page, otherPagesRaw) {
  const candidates = [...filterByScope(filterOwnDomainPages(otherPagesRaw, ownDomains(site)), site)
    .map((p) => p.dim_value), ...crossSiteLinkTargets(site)]
    .filter((url, i, all) => url !== page && all.indexOf(url) === i && targetFits(page, url));
  // Publishing refuses a link the site's page map cannot resolve (an unmapped /de/ home page), so it is never offered. Configured cross-site links are kept.
  const map = site?.url_file_map;
  if (!map || !(Object.keys(map.pages || {}).length || (map.patterns || []).length)) return candidates;
  const external = new Set(crossSiteLinkTargets(site));
  return candidates.filter((url) => external.has(url) || isPageMapped(site, url, 'internal-links'));
}

/** Fills the row of cards with other related pages. Best effort: the links already chosen ship without it. */
async function moreRelatedPages({ siteId, page, bodyText, pages, need }) {
  if (!pages.length) return [];
  try {
    const system = 'You are an SEO editor. Given a page\'s real body text and a list of the site\'s other REAL page URLs, choose the pages a reader of this page would want next. ' +
      'Choose ONLY from the list, and only pages about a closely related subject: fewer, or none, rather than an unrelated one. Best first. Respond with ONLY a JSON array of URLs.';
    const picked = await callLLMForJson(system, `Source page text: ${untrustedPageText(bodyText.slice(0, 1500))}\n\nPages:\n${pages.join('\n')}`, { task: 'content', maxTokens: 300, generatorId: meta.id, siteId, pageUrl: page });
    const urls = [...new Set(Array.isArray(picked) ? picked : [])].filter((url) => pages.includes(url)).slice(0, need);
    const read = await Promise.all(urls.map(async (url) => ({ url, r: await analyzePageUrl(url).catch(() => null) })));
    return read.filter(({ r }) => r?.ok && r.analysis.title).map(({ url, r }) => ({ anchorText: r.analysis.title, targetUrl: url, targetTitle: r.analysis.title, rationale: 'Related reading for this page.' }));
  } catch { return []; }
}

// params: { page: string, start?: string, end?: string, mustLinkTo?: string }
export async function generate({ siteId, params }) {
  const { page, mustLinkTo } = params;
  if (!page) throw Object.assign(new Error('page is required'), { status: 400 });
  const { start, end } = params.start && params.end ? params : defaultRange();

  const [fetched, site, otherPagesRaw] = await Promise.all([
    analyzePageUrl(page),
    getSiteById(siteId),
    getSearchPerformanceRange(siteId, start, end, 'page', CANDIDATE_LIMIT),
  ]);
  if (!fetched.ok) throw Object.assign(new Error(`Could not fetch page: ${fetched.error}`), { status: 400 });
  requireGroundedContent(fetched.analysis, { generatorId: meta.id });

  const domain = ownDomains(site);

  let candidates;
  if (mustLinkTo) {
    // Query-cannibalization resolution (query-intelligence.js's
    // pickCannibalizationWinner): the target is already decided by real
    // GSC-evidence scoring, not left for the model to pick — restricting the
    // candidate list to exactly that one URL routes it through the SAME
    // grounded-anchor-text/hallucination-safety pipeline as every other
    // internal-links draft (no bespoke content-injection path), while making
    // it structurally impossible for the model to link anywhere else.
    if (domain && !domain.includes(hostnameOf(mustLinkTo))) {
      throw Object.assign(new Error(`"${mustLinkTo}" is not on this site's own domain (${domain.join(', ')}) — refusing to link to a page we can't confirm is real.`), { status: 400 });
    }
    if (!linkTargetAllowed(site, mustLinkTo)) {
      throw Object.assign(new Error(`"${mustLinkTo}" is outside this site's path scope and is not a configured cross-site link, so it will not be linked to.`), { status: 400 });
    }
    candidates = [mustLinkTo];
  } else {
    candidates = linkCandidates(site, page, otherPagesRaw);
  }
  // Targets the page ALREADY links to are never candidates: asking for them wastes a model call and ends as a draft that ships nothing ("already links to every suggested target").
  const linkedPaths = alreadyLinkedPaths(fetched.analysis?.internalLinks);
  const before = candidates.length;
  candidates = candidates.filter((url) => !linkedPaths.has(pathKey(url)));
  if (before && !candidates.length) {
    return { content: { page, suggestions: [], note: 'This page already links to every candidate target, so there is nothing to add.' }, summary: 'Page already links to every candidate.' };
  }
  const candidateSet = new Set(candidates);

  if (!candidates.length) {
    return { content: { page, suggestions: [], note: 'No other ranking pages found in the recent window to link to.' }, summary: 'No internal link candidates found.' };
  }

  const system = 'You are an SEO editor. Given a page\'s real body text and a list of the site\'s other REAL ' +
    'ranking page URLs, suggest 3-5 internal link opportunities: a short anchor-text phrase drawn from or ' +
    'naturally insertable into the given page text, a targetUrl chosen ONLY from the candidate list given (never ' +
    'invent a URL not in that list) that is about a subject related to the given page (suggest fewer, or none, rather than link an unrelated page), and a one-sentence rationale. Respond with ONLY a JSON array: ' +
    '[{"anchorText": "...", "targetUrl": "...", "rationale": "..."}]';
  const user = withDesignCorrections(`Source page text: ${untrustedPageText(fetched.analysis.bodyText.slice(0, 2500))}\n\nCandidate target URLs:\n${candidates.join('\n')}`, params);
  let suggestions;
  try {
    suggestions = await callLLMForJson(system, user, { task: 'content', maxTokens: 600, generatorId: meta.id, siteId, pageUrl: page });
    if (!Array.isArray(suggestions)) throw new Error('not an array');
  } catch (err) {
    throw llmFailure(err, 'Internal links generation failed: model did not return valid JSON', { status: 400 });
  }

  // Deterministic safety check — never trust the model's URL alone: drop
  // any suggestion whose targetUrl isn't literally one of the real
  // candidates given, rather than let a hallucinated link through.
  const valid = suggestions.filter((s) => s && typeof s.anchorText === 'string' && candidateSet.has(s.targetUrl));
  const real = valid.slice(0, 5); // the cap is not a drop

  // Anchor guard (lib/output-guard.js): an anchor must describe the page it
  // links to. The target's real title is fetched once per distinct URL, so
  // "strong English proficiency" can't point at an AI guide. Best effort: a
  // page that can't be fetched is judged on its URL slug alone.
  const titles = new Map(await Promise.all([...new Set(real.map((s) => s.targetUrl))].map(async (url) => {
    const t = await analyzePageUrl(url).then((r) => (r.ok ? r.analysis.title : '')).catch(() => '');
    return [url, t || ''];
  })));
  const withTitles = real.map((s) => (titles.get(s.targetUrl) ? { ...s, targetTitle: titles.get(s.targetUrl) } : s));
  const badIdx = new Set(findLinkSuggestionIssues(withTitles).map((i) => Number(/^suggestions\[(\d+)\]/.exec(i.path)?.[1])));
  let clean = withTitles.filter((_, i) => !badIdx.has(i));
  // One more try with the reason, not a refusal: every anchor failed because it did not describe its target. Each target's real title is
  // now known, so the model is asked once to rewrite the anchors from those titles. The same guard judges the rewrite.
  if (!clean.length && withTitles.length) {
    try {
      const retrySystem = 'You are an SEO editor. Each item below is an internal link whose anchor text does not describe its target page. ' +
        'Rewrite the anchor text so it is a short phrase (2-6 words) built from the target page\'s real title, and that still reads naturally in the source page. ' +
        'Keep each targetUrl exactly as given. Respond with ONLY a JSON array: [{"anchorText": "...", "targetUrl": "...", "rationale": "..."}]';
      const retryUser = `Source page text: ${untrustedPageText(fetched.analysis.bodyText.slice(0, 1500))}\n\nLinks to fix:\n` +
        withTitles.map((s) => `- targetUrl: ${s.targetUrl}\n  targetTitle: ${s.targetTitle || '(not available: use the URL slug)'}\n  rejected anchor: ${s.anchorText}`).join('\n');
      const retried = await callLLMForJson(retrySystem, retryUser, { task: 'content', maxTokens: 600, generatorId: meta.id, siteId, pageUrl: page });
      const rewrites = (Array.isArray(retried) ? retried : [])
        .filter((s) => s && typeof s.anchorText === 'string' && candidateSet.has(s.targetUrl))
        .map((s) => (titles.get(s.targetUrl) ? { ...s, targetTitle: titles.get(s.targetUrl) } : s));
      const stillBad = new Set(findLinkSuggestionIssues(rewrites).map((i) => Number(/^suggestions\[(\d+)\]/.exec(i.path)?.[1])));
      clean = rewrites.filter((_, i) => !stillBad.has(i));
    } catch (err) {
      // A provider outage must keep its own failure so it is retried later, not turned into "the anchors were bad".
      if (err?.workerUnavailable || err?.llmProvider) throw err;
    }
  }
  const dropped = (suggestions.length - valid.length) + (real.length - clean.length);
  if (!clean.length && real.length) {
    throw Object.assign(
      new Error('Every suggested internal link had an anchor that does not describe its target page, so none was drafted.'),
      { status: 400, userFacing: true, refusal: true, reason: 'output-guard-failed' },
    );
  }

  if (!clean.length && !dropped) {
    return { content: { page, suggestions: [], note: 'None of the candidate pages is related closely enough to link to, so there is nothing to add.' }, summary: 'No related page to link to.' };
  }

  if (clean.length < MIN_CARDS) {
    clean = [...clean, ...await moreRelatedPages({ siteId, page, bodyText: fetched.analysis.bodyText, need: MIN_CARDS - clean.length,
      pages: linkCandidates(site, page, otherPagesRaw).filter((url) => !linkedPaths.has(pathKey(url)) && !real.some((s) => s.targetUrl === url)) })];
  }

  const content = { page, suggestions: clean, droppedHallucinated: dropped };
  return { content, summary: `${clean.length} internal link suggestion(s)` + (dropped ? ` (${dropped} dropped — not a real candidate URL)` : '') };
}

// Two things can be re-checked before a draft is written: whether the page still links nowhere (the technical-seo dead-end finding), and whether
// it already links to every page it could be given, whatever the premise (74 items in the six days to 2026-12-27 were drafted only to find that out). The live page is read following redirects: a page that has moved is not judged here
// (verifyRecommendation reports that as page-moved before this runs).
export async function verifyCurrentState(rec, { site } = {}) {
  const page = rec.params?.page || rec.page;
  const deadEndPremise = (rec.finding_ids || []).some((f) => String(f).startsWith('technical-seo:no-outgoing-links:')) && !rec.params?.mustLinkTo;
  if (!page || !(deadEndPremise || site)) return { decision: 'still_valid', reason: 'premise-not-rechecked', evidence: null };
  const fetched = await analyzePageUrl(page);
  if (!fetched.ok) return { decision: 'still_valid', reason: 'unreachable', evidence: { page, error: fetched.error } };
  if (site) {
    const { start, end } = defaultRange();
    const targets = rec.params?.mustLinkTo ? [rec.params.mustLinkTo] : linkCandidates(site, page, await getSearchPerformanceRange(site.id, start, end, 'page', CANDIDATE_LIMIT));
    const linked = alreadyLinkedPaths(fetched.analysis.internalLinks);
    if (targets.length && targets.every((url) => linked.has(pathKey(url)))) return { decision: 'already_resolved', reason: 'already-linked', evidence: { page, targets: targets.length } };
  }
  if (!deadEndPremise) return { decision: 'still_valid', reason: 'premise-not-rechecked', evidence: null };
  const self = String(page).replace(/\/+$/, '').toLowerCase();
  const out = new Set((fetched.analysis.internalLinks || []).map((l) => (typeof l === 'string' ? l : l?.href || '')).filter((h) => h && !h.startsWith('#') && h.replace(/\/+$/, '').toLowerCase() !== self));
  if (out.size > 0) return { decision: 'already_resolved', reason: 'page-has-outgoing-internal-links', evidence: { page, outgoingInternalLinks: out.size, wasRedirected: !!fetched.analysis.wasRedirected } };
  return { decision: 'still_valid', reason: 'page-still-a-dead-end', evidence: { page } };
}

/** A related-link target is an article or page in the source page's own language, never a listing (/blog/, /blog/articles/, tag and category pages). */
export function targetFits(source, url) {
  const lang = (u) => /^\/([a-z]{2}(-[a-z]{2})?)(\/|$)/.exec(pathKey(u) || '')?.[1] || '';
  const listing = /\/(blog|blogs|articles|news|guides|insights)(\/articles)?$|\/(category|categories|tag|tags)(\/|$)/;
  return lang(source) === lang(url) && !listing.test(pathKey(url) || '');
}

/** A URL reduced to host-less path, no trailing slash, lower case: how two spellings of one link are compared. */
export function pathKey(u) {
  try { return new URL(u, 'https://x.invalid').pathname.replace(/\/+$/, '').toLowerCase() || '/'; } catch { return null; }
}
/** The set of paths a page already links to, from the page analysis's internalLinks (strings or { href }). */
export function alreadyLinkedPaths(links) {
  return new Set((links || []).map((l) => pathKey(typeof l === 'string' ? l : l?.href || '')).filter(Boolean));
}
