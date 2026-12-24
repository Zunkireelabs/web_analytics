import { getFileContent } from '../github/client.js';
import { fetchHtml } from '../agents/lib/page-content.js';
import { baseBranch } from '../implementers/lib/github-ops.js';
import { findFrontMatterTarget, referenceFields, shapeProblem, fieldSections } from '../implementers/lib/front-matter-page.js';
import { callLLMForJson } from '../llm.js';
import { getSiteById } from '../store/read.js';
import { pageStructureGuidance } from './lib/design-aware-composer.js';
import { loadProductFactsFor } from './lib/product-facts.js';
import { searchImage, buildImageQueries, configured as imagesConfigured } from './lib/pexels-client.js';
import { usedPhotoIds } from './lib/blog-image-usage.js';
import { imageQueryContextFor, IMAGE_CANDIDATE_POOL } from './lib/blog-image-query.js';
import { llmFailure } from './lib/llm-error.js';

export const meta = {
  id: 'landing-page',
  name: 'Landing Page Generator',
  description: 'Drafts a landing page structure for a growing market/city or topic — a creative draft, not based on an existing page.',
  recommendationTags: [], // sourced from country-intelligence's growingMarkets/growingCities, not a deterministic gap tag
};

// params: { market?: string, city?: string, topic?: string, context?: string (real supporting data, e.g. session growth) }
export async function generate({ siteId, params }) {
  const { market, city, topic, context, designCorrections } = params;
  const target = city ? `${city}${market ? `, ${market}` : ''}` : (market || topic);
  if (!target) throw Object.assign(new Error('market, city, or topic is required'), { status: 400 });

  const system = 'You are a conversion copywriter. Draft a NEW landing page structure targeting the given market/' +
    'city/topic — this is a fresh, creative draft, not based on an existing page or verified facts about the ' +
    'business beyond what\'s given in context. Do not invent specific claims (pricing, awards, client counts) not ' +
    'present in the given context. Respond with ONLY a JSON object: {"headline": "...", "subheadline": "...", ' +
    '"sections": [{"heading": "...", "body": "..."}], "cta": "...", "metaTitle": "...", "metaDescription": "..."}';
  // DESIGN CONTEXT REACHES GENERATION HERE, not just rendering. Before this,
  // newpage-render.js's projectCta/projectCard/projectPageWrapper already
  // restyled whatever generic shape the LLM invented into the site's real
  // button/card classes — but the STRUCTURE (section count, ordering, which
  // text roles appear) was invented from nothing, identical for every site.
  // pageStructureGuidance (lib/design-aware-composer.js) is the shared
  // composer: it turns this site's own real, live-observed page-type
  // patterns into grounded structural guidance, falling back to 'service'
  // then 'homepage' patterns for a target-type never seen before (a
  // genuinely NEW page type on this site still gets guided by the closest
  // real precedent rather than inventing a structure unrelated to the rest
  // of the site). Null (no profile yet, or this site has shown no page even
  // remotely like this) leaves the prompt exactly as it was before this
  // existed — never a fabricated fallback.
  let site = null;
  try {
    site = siteId != null ? await getSiteById(siteId) : null;
  } catch {
    site = null;
  }
  const guidance = pageStructureGuidance(site, 'landing', { fallbackPageTypes: ['service', 'homepage'] });
  // A "converted" static site (url_file_map.newContentTargets['landing-page'].mode = 'clone-sibling', MOBILISE): the page is one of the site's approved layouts
  // (implementers/lib/converted-landing-page.js), so the model returns that layout's fields instead of the free-form shape below.
  const landingTarget = site?.url_file_map?.newContentTargets?.['landing-page'];
  const feed = site ? await findFrontMatterTarget(site, { readFile: getFileContent, fetchPage: fetchHtml, ref: baseBranch(site), topic: target, place: city || market || null }).catch(() => null) : null;
  if (feed) return generateFrontMatterLanding({ site, siteId, landingTarget: feed, target, context, designCorrections });
  if (landingTarget?.mode === 'clone-sibling') {
    return generateConvertedLanding({ site, siteId, target, context, designCorrections });
  }
  // Owner, 2026-12-23: a landing page uses a page template the website already has, with only the content fed in. With none to copy, a free-form
  // page would bring its own design, and landing pages now publish without approval, so none is written.
  if (site?.url_file_map?.newContentTargets) {
    throw Object.assign(new Error(`No existing page template on this website fits a landing page for "${target}", so none was written.`), { refusal: true, unsupported: true, userFacing: true, status: 422, reason: 'no-page-template' });
  }
  // Verified product knowledge (product sites only; '' for every website
  // tenant, whose prompt is unchanged). Gives the model the product's real
  // features / flow / pricing / proof to write from, so it has nothing to invent.
  const productFacts = await loadProductFactsFor(site, { includeWebsites: true });
  // designCorrections is appended last so it is the most recent instruction
  // the model reads — a previous attempt at THIS draft was checked against
  // the site's own design and something didn't match. See
  // generators/lib/design-repair-feedback.js and generateDraft's repair loop.
  const user = `Target: ${target}${context ? `\nSupporting data: ${context}` : ''}`
    + (productFacts
      ? `\n\nVERIFIED PRODUCT FACTS — describe the product ONLY with these; never invent a feature, step, price, or proof point not listed:\n${productFacts}`
      : '')
    + `${guidance ? `\n\n${guidance}` : ''}`
    + (designCorrections ? `\n\n${designCorrections}` : '');
  let parsed;
  try {
    parsed = await callLLMForJson(system, user, { task: 'content', maxTokens: 900, generatorId: meta.id, siteId });
  } catch (err) {
    throw llmFailure(err, 'Landing page generation failed: model did not return valid JSON', { status: 400 });
  }

  // Best-effort, same reasoning as blog-outline.js's own image search: a
  // failed/disabled/no-result search must never block an otherwise complete
  // landing-page draft. newpage-render.js's renderLandingPageBody only ever
  // WRITES this into front matter when the target directory's real sibling
  // pages already have a featured-image field of their own (fieldNames from
  // newcontent-contract.js) — so on a directory with no such convention,
  // this fetch simply goes unused rather than inventing a look the site's
  // own landing pages don't have.
  const excludePhotoIds = imagesConfigured() ? await usedPhotoIds(site) : undefined;
  const { fallback } = await imageQueryContextFor(site);
  const featuredImage = await searchImage(
    buildImageQueries({ title: target, topic: target, fallback }),
    { excludePhotoIds, perPage: IMAGE_CANDIDATE_POOL },
  );

  const content = {
    target,
    headline: parsed.headline || '',
    subheadline: parsed.subheadline || '',
    sections: Array.isArray(parsed.sections) ? parsed.sections : [],
    cta: parsed.cta || '',
    metaTitle: parsed.metaTitle || '',
    metaDescription: parsed.metaDescription || '',
    ...(featuredImage ? { featuredImage } : {}),
    // The exact real supporting data this draft was grounded in — same
    // convention as compliance-draft.js's `content.factsUsed` — so
    // claim-grounding-guard.js (quality-gate.js) can check "is this claim
    // actually backed by something real" without re-deriving or guessing
    // at what the model was given.
    groundingContext: [context, productFacts].filter(Boolean).join('\n\n'),
  };
  return { content, summary: `Landing page draft for "${target}"` };
}


// ---- converted-site landing pages --------------------------------------------------------------------------------------------------------------------------
const CONVERTED_SYSTEM = 'You write a landing page for a B2B company website, in one of three fixed layouts. Pick the layout that fits the topic:\n'
  + '- "offer": the topic is something the company DOES for clients (a service or programme). 3 to 5 sections; each has a heading (2-5 words), a one-sentence body, and 3 short bullets.\n'
  + '- "guide": the topic is a problem or concept the reader needs explained. 3 to 5 sections, each a heading (2-5 words) and a body of 1-3 sentences; also 4 "tiles" (label of 1-3 words, text under 8 words) giving the topic at a glance (for an essay-style topic use labels like "The question", "Who feels it", "What to decide", "Talk to us"); also one "pullQuote" (one sentence under 25 words that states the tension of the topic).\n'
  + '- "checklist": the topic is a list of checks, steps or questions. 4 to 8 sections, each a heading phrased as a short question or action and a one-sentence body.\n'
  + 'Use ONLY what the topic and supporting data say. Never invent a statistic, client, award, price, date or claim about the company. Plain, direct sentences; no hype. '
  + 'Also write: "eyebrow" (2-4 words, e.g. "Insights"), "headline" (the page title, under 8 words), "subheadline" (1-2 sentences), "sectionHeading" (guide/checklist: the heading above the sections), '
  + '"faqItems" (3 question/answer pairs a buyer would ask about this topic), "metaTitle" (under 60 characters, without the company name) and "metaDescription" (under 155 characters). '
  + 'Respond with ONLY a JSON object: {"layout","eyebrow","headline","subheadline","sectionHeading","sections":[{"heading","body","bullets"}],"tiles":[{"label","text"}],"pullQuote","faqItems":[{"question","answer"}],"metaTitle","metaDescription"}. '
  + 'Omit "bullets" unless the layout is "offer"; omit "tiles" and "pullQuote" unless it is "guide".';

const str = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
/** Pure. The model's JSON as the fields the converted-site builder needs; anything it did not return stays empty so the draft is refused, never filled in. */
export function normalizeConvertedLanding(p) {
  const list = (a) => (Array.isArray(a) ? a : []);
  return {
    layout: ['offer', 'guide', 'checklist'].includes(p?.layout) ? p.layout : '',
    eyebrow: str(p?.eyebrow), headline: str(p?.headline), subheadline: str(p?.subheadline), sectionHeading: str(p?.sectionHeading),
    sections: list(p?.sections).map((s) => ({ heading: str(s?.heading), body: str(s?.body), ...(list(s?.bullets).length ? { bullets: list(s.bullets).map(str).filter(Boolean).slice(0, 4) } : {}) })).filter((s) => s.heading && s.body),
    tiles: list(p?.tiles).map((x) => ({ label: str(x?.label), text: str(x?.text) })).filter((x) => x.label && x.text).slice(0, 4),
    pullQuote: str(p?.pullQuote),
    faqItems: list(p?.faqItems).map((x) => ({ question: str(x?.question), answer: str(x?.answer) })).filter((x) => x.question && x.answer).slice(0, 5),
    metaTitle: str(p?.metaTitle), metaDescription: str(p?.metaDescription),
  };
}

async function generateFrontMatterLanding({ site, siteId, landingTarget, target, context, designCorrections }) {
  const reference = await getFileContent(site, landingTarget.referencePage, baseBranch(site));
  const wanted = reference && referenceFields(reference.content, landingTarget);
  if (!wanted) throw Object.assign(new Error(`Reference page ${landingTarget.referencePage} could not be read.`), { status: 400 });
  const productFacts = await loadProductFactsFor(site, { includeWebsites: true });
  const system = 'You write a new page for a website by rewriting the text of one of its existing pages for a new topic. Return JSON with exactly the same keys, nesting and value types as the JSON given. '
    + 'Lists may be shorter or longer. Keep icon names, image file names, {placeholders} and site-internal links as they are unless a link is about the old topic. Never invent a price, number, review, client or credential: state only facts found in the JSON or the verified facts.';
  const user = `New topic: ${target}${context ? `\nSupporting data: ${context}` : ''}${productFacts ? `\n\nVERIFIED FACTS:\n${productFacts}` : ''}${designCorrections ? `\n\n${designCorrections}` : ''}\n\nEXISTING PAGE TEXT:\n${JSON.stringify(wanted)}`;
  let fields; let problem = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = problem ? `\n\nYOUR LAST ANSWER WAS REJECTED: ${problem} ("page" is the top level). Return every key of the existing page, with the same nesting.` : '';
    try {
      fields = await callLLMForJson(system, user + retry, { task: 'content', maxTokens: 6000, generatorId: meta.id, siteId });
    } catch (err) {
      throw llmFailure(err, 'Landing page generation failed: model did not return valid JSON', { status: 400 });
    }
    problem = shapeProblem(wanted, fields);
    if (!problem) break;
  }
  if (problem) throw Object.assign(new Error(`Landing page generation failed: ${problem}.`), { status: 400 });
  const content = { target, headline: fields.title, metaTitle: fields.title, metaDescription: fields.description, sections: fieldSections(fields), fields, referencePage: landingTarget.referencePage, groundingContext: [context, productFacts, JSON.stringify(wanted)].filter(Boolean).join('\n\n') };
  return { content, summary: `Landing page draft for "${target}" (same template as ${landingTarget.referencePage})` };
}

async function generateConvertedLanding({ site, siteId, target, context, designCorrections }) {
  const productFacts = await loadProductFactsFor(site, { includeWebsites: true });
  const user = `Topic: ${target}${context ? `\nSupporting data: ${context}` : ''}`
    + (productFacts ? `\n\nVERIFIED PRODUCT FACTS — describe the product ONLY with these:\n${productFacts}` : '')
    + (designCorrections ? `\n\n${designCorrections}` : '');
  let parsed;
  try {
    parsed = await callLLMForJson(CONVERTED_SYSTEM, user, { task: 'content', maxTokens: 2200, generatorId: meta.id, siteId });
  } catch (err) {
    throw llmFailure(err, 'Landing page generation failed: model did not return valid JSON', { status: 400 });
  }
  const content = { target, ...normalizeConvertedLanding(parsed), groundingContext: [context, productFacts].filter(Boolean).join('\n\n') };
  return { content, summary: `Landing page draft for "${target}" (${content.layout || 'no layout'})` };
}
