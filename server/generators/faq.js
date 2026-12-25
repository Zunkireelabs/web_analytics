import { analyzePageUrl, hasSufficientGroundingContent } from '../agents/lib/page-content.js';
import { callLLMForJson } from '../llm.js';
import { getSiteById } from '../store/read.js';
import { findRealFaqDataSource } from './lib/faq-data-source.js';
import { pageStructureGuidance } from './lib/design-aware-composer.js';
import { withDesignCorrections } from './lib/design-corrections.js';
import { tenantContextTextFor } from '../lib/tenant-context.js';
import { llmFailure } from './lib/llm-error.js';
import { groundingTextOf } from './lib/claim-grounding-guard.js';
import { untrustedPageText } from './lib/untrusted-text.js';
import { refuseEndedEvent, todayNote } from './lib/ended-event.js';

export const meta = {
  id: 'faq',
  name: 'FAQ Generator',
  description: 'Drafts an FAQ section (and matching FAQPage schema) grounded in the real page content and target query/topic.',
  recommendationTags: ['Add FAQ', 'Missing FAQ'],
};

// Page types whose FAQ should be about the PAGE'S OWN PURPOSE rather than
// the site's top-ranking query for that URL — a utility page (contact,
// about) often ranks for a generic branded query that has nothing to do
// with what a visitor to that specific page actually wants to ask. Every
// other schemaType (Article, Product, Organization, FAQPage, ...) keeps the
// existing query-grounded behavior, which fits regular content pages fine.
export const PAGE_PURPOSE_GUIDANCE = {
  ContactPage: 'This is a Contact page. Write FAQs a visitor trying to reach the company would realistically ' +
    'ask — e.g. how to get in touch, response times, support channels, office location, how to schedule a call. ' +
    'Do NOT write generic company/product FAQs (what products/services exist, what industries are served, etc.) ' +
    '— that content belongs on other pages, not here.',
  AboutPage: 'This is an About page. Write FAQs about the company itself — its history, founding, mission, team, ' +
    'locations. Do NOT write product/pricing/support FAQs — that content belongs on other pages, not here.',
  // The homepage (page-content.js's inferSchemaType returns 'Organization'
  // for a bare root path when no more specific schema exists) has the same
  // branded-query mismatch as Contact/About: its top GSC query is usually
  // the company name itself, which isn't a real FAQ subject on its own.
  Organization: 'This is the site\'s homepage. Write FAQs a first-time visitor would ask before deciding to ' +
    'explore further — what the company/product actually does, who it\'s for, how to get started, pricing/plans ' +
    'at a high level (only if the page text supports it). Do NOT write deep product-specific or support FAQs ' +
    '— that content belongs on other pages, not here.',
};

// The real-evidence-grounded LLM draft itself — factored out of generate()
// below so content-integrity-repair.js's 'faq-topic-mismatch' fix (correcting
// an EXISTING visible FAQ whose questions don't match its own page) can reuse
// the exact same grounding/prompt this generator uses for a net-new FAQ,
// rather than a second, driftable copy of the same prompt. Deliberately
// excludes findRealFaqDataSource's organic-FAQ refusal gate below — that gate
// exists to stop THIS generator from drafting a second, competing FAQ over a
// page's real existing one; a repair fix is the opposite case (the existing
// one IS the thing being corrected), so it calls this directly instead of
// going through generate().
//
// `expectedCount`, when given, asks the model for that exact number of pairs
// (a repair caller doing an exact 1:1 in-place text swap needs the count to
// match; net-new drafting leaves it unset and keeps the original 4-6 range).
//
// `tenantContext` is the caller's already-loaded tenant facts (see
// lib/tenant-context.js). It is passed in rather than loaded here so the
// repair caller and this generator share one prompt, and so this function
// stays free of a database read.
export async function generateFaqItemsFromEvidence({ siteId, subject, bodyExcerpt, pageGuidance, structureGuidance, tenantContext = '', expectedCount, designCorrections = '' } = {}) {
  const countInstruction = expectedCount
    ? `Write EXACTLY ${expectedCount} FAQ question/answer pairs — not more, not fewer. `
    : 'draft 4-6 FAQ question/answer pairs a reader would realistically ask. ';
  const system = 'You are a content strategist. Given a real target query/topic and (if available) the page\'s ' +
    `real body text, ${countInstruction}` +
    // The grounding rule has to name BOTH allowed sources explicitly. Saying
    // "ONLY the page content" while handing the model a block of verified
    // facts is a contradiction, and a model resolving a contradiction by
    // itself is exactly how fabrication gets in.
    `Ground every answer ONLY in the page content${tenantContext ? ' and the verified business facts' : ''} given ` +
    '— never invent a feature, price, policy, or fact not ' +
    'present in the excerpt; if the page text doesn\'t support a specific answer, write a general, non-committal ' +
    'answer instead. If no page content is given, write general informational answers about the topic only. ' +
    (pageGuidance ? `${pageGuidance} ` : '') +
    'Respond with ONLY a JSON array: [{"question": "...", "answer": "..."}, ...]';
  const user = withDesignCorrections(`${todayNote()}\nSubject: ${subject}\n${bodyExcerpt ? `Page text: ${untrustedPageText(bodyExcerpt)}` : 'No existing page — new content.'}` +
    (tenantContext ? `\n\n${tenantContext}` : '') +
    (structureGuidance ? `\n\n${structureGuidance}` : ''), { designCorrections });
  let items;
  try {
    items = await callLLMForJson(system, user, { task: 'content', maxTokens: 900, generatorId: meta.id, siteId });
    if (!Array.isArray(items)) throw new Error('not an array');
  } catch (err) {
    throw llmFailure(err, 'FAQ generation failed: model did not return valid JSON', { status: 400 });
  }
  return items.filter((i) => i && typeof i.question === 'string' && typeof i.answer === 'string').slice(0, expectedCount || 8);
}

/** Pure. The page's own visible FAQ as clean {question, answer} items, or null unless the page has one that was read completely and carries no FAQ schema yet. */
export function visibleFaqItems(analysis) {
  const a = analysis || {};
  if (!a.faqExtractionComplete || a.hasFaqSchema) return null;
  const clean = (t) => String(t ?? '').replace(/\s+/g, ' ').trim();
  const items = (a.faqVisibleItems || []).map((i) => ({ question: clean(i.question), answer: clean(i.answer) })).filter((i) => i.question && i.answer);
  return items.length && items.length === (a.faqVisibleItems || []).length ? items : null;
}

/** New questions for a page that already shows its own FAQ are refused at publish every time (schema must match what is shown), so they are never drafted. */
export function refuseSecondFaq(fetched, page) {
  if (!fetched?.ok || !fetched.analysis?.faqVisibleItems?.length) return;
  throw Object.assign(new Error(`"${page}" already shows its own FAQ, so no second set of questions was written.`), { status: 400, userFacing: true, refusal: true, alreadyResolved: true, reason: 'page-has-own-faq' });
}

// params: { page?: string, query?: string, topic?: string, schemaType?: string, questions?: string[] } (questions: buyer questions this FAQ must answer, prompt-route.js)
export async function generate({ siteId, params }) {
  const { page, query, topic, schemaType } = params;
  const subject = query || topic;
  if (!subject) throw Object.assign(new Error('query or topic is required'), { status: 400 });

  const site = await getSiteById(siteId).catch(() => null);

  // Prefer the page's own REAL, already-existing FAQ data over LLM
  // fabrication whenever one exists — never invent a second, possibly
  // mismatched FAQ for a page that already answers these questions for
  // real (real incident, 2026-08-25: /resources/ ended up with two
  // disagreeing FAQ sources — a real organic accordion and this
  // generator's own fabricated schema — because nothing here ever checked
  // for real data first). When real data can't be confirmed but organic
  // FAQ evidence still exists (a hand-authored accordion with no readable
  // backing data file), refuse outright rather than risk the same
  // mismatch — see faq-data-source.js's return contract.
  if (page) {
    const dataSource = await findRealFaqDataSource(site, page);
    if (dataSource?.ok) {
      const items = dataSource.items;
      const schemaJsonLd = {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: items.map((i) => ({
          '@type': 'Question',
          name: i.question,
          acceptedAnswer: { '@type': 'Answer', text: i.answer },
        })),
      };
      const content = { subject, page, items, schemaJsonLd, groundedInRealData: dataSource.dataFile };
      return { content, summary: `${items.length} real FAQ item(s) grounded in ${dataSource.dataFile}` };
    }
    if (dataSource && !dataSource.ok && dataSource.organicSignal) {
      throw Object.assign(
        new Error(`"${page}" already has real FAQ content that couldn't be confidently read from the repo — drafting another FAQ risks disagreeing with it. Add/update it by hand instead.`),
        { status: 400, userFacing: true, refusal: true },
      );
    }
  }

  let bodyExcerpt = null;
  let pageText = '';
  if (page) {
    const fetched = await analyzePageUrl(page);
    // The page ALREADY shows an FAQ that the repo could not hand over as data (a post whose FAQ is written in its body). The schema must mirror what is shown, so it is built
    // from those very questions and answers, never from newly written ones: new questions were refused every time by the "schema must match the visible FAQ" check
    // (superrank.si, 7 drafts on 2026-12-07). Only when every shown question has a real, confidently read answer, and the page has no FAQ schema yet.
    const shown = fetched.ok ? visibleFaqItems(fetched.analysis) : null;
    if (shown) {
      const schemaJsonLd = {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: shown.map((i) => ({ '@type': 'Question', name: i.question, acceptedAnswer: { '@type': 'Answer', text: i.answer } })),
      };
      return {
        content: { subject, page, items: shown, schemaJsonLd, groundedInRealData: 'visible-on-page' },
        summary: `${shown.length} FAQ item(s) read from the questions the page already shows`,
      };
    }
    refuseSecondFaq(fetched, page);
    refuseEndedEvent(fetched, page);
    // A thin/empty extraction (client-side-rendered content, or a genuinely
    // nav-only page) is treated the same as a failed fetch: fall through to
    // this generator's existing "no page content given" mode rather than
    // grounding the FAQ in whatever boilerplate is left.
    if (fetched.ok && hasSufficientGroundingContent(fetched.analysis)) {
      bodyExcerpt = fetched.analysis.bodyText.slice(0, 3000);
      pageText = groundingTextOf(fetched.analysis.title, fetched.analysis.metaDescription, fetched.analysis.bodyText);
    }
  }

  const asked = (params.questions || []).slice(0, 6);
  const pageGuidance = [schemaType ? PAGE_PURPOSE_GUIDANCE[schemaType] : null,
    asked.length ? `Answer these buyer questions first, reworded only as much as needed to read naturally: ${JSON.stringify(asked)}.` : null].filter(Boolean).join(' ') || null;
  // DESIGN CONTEXT REACHES GENERATION HERE — this site's own real FAQ
  // structure (how many questions it typically shows, what text roles the
  // page uses) informs the generated Q&A set. The actual accordion/list
  // MARKUP still comes from componentTemplates' projectFaq at render time —
  // this only shapes the CONTENT decision, not the styling.
  const structureGuidance = pageStructureGuidance(site, 'faq', { pageUrl: page });
  // 'product' only. An FAQ answer is the one place a verified feature,
  // pricing or flow fact is directly useful; the goals and ICP sections
  // would be prompt weight this generator cannot spend on anything.
  const tenantContext = await tenantContextTextFor(site, { sections: ['product'] });

  const items = await generateFaqItemsFromEvidence({ siteId, subject, bodyExcerpt, pageGuidance, structureGuidance, tenantContext, designCorrections: params?.designCorrections || '' });

  // FAQPage JSON-LD is a deterministic transform of the items, not a
  // separate LLM call — nothing here can drift from what's shown above.
  const schemaJsonLd = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: items.map((i) => ({
      '@type': 'Question',
      name: i.question,
      acceptedAnswer: { '@type': 'Answer', text: i.answer },
    })),
  };

  const content = { subject, page: page || null, items, schemaJsonLd, groundingContext: groundingTextOf(subject, tenantContext, pageText) };
  return { content, summary: `${items.length} FAQ item(s) for "${subject}"` };
}

// Does the page already carry an FAQ that search engines can read AND visitors can see? Both are required: FAQPage schema with no visible
// FAQ is its own defect (the schema must mirror visible content), so it is not "resolved". A fetch failure never closes anything.
export async function verifyCurrentState(rec) {
  const page = rec.params?.page || rec.page;
  if (!page || !/^https?:\/\//i.test(page)) return { decision: 'still_valid', reason: 'missing-params', evidence: null };
  const fetched = await analyzePageUrl(page);
  if (!fetched.ok) return { decision: 'still_valid', reason: 'unreachable', evidence: { page, error: fetched.error } };
  const a = fetched.analysis;
  if (a.hasFaqSchema && a.hasVisibleFaqContent) {
    return { decision: 'already_resolved', reason: 'faq-schema-and-visible-faq-present', evidence: { page, hasFaqSchema: true, hasVisibleFaqContent: true, wasRedirected: !!a.wasRedirected } };
  }
  return { decision: 'still_valid', reason: a.hasFaqSchema ? 'faq-schema-without-visible-faq' : 'faq-absent', evidence: { page, hasFaqSchema: !!a.hasFaqSchema, hasVisibleFaqContent: !!a.hasVisibleFaqContent } };
}
