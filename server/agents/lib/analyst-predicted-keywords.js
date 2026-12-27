// Keywords the Analyst predicts can grow join the fix queue by themselves (owner, 2026-12-21), instead of waiting for "Write for it".
// Only a recommendation is created: drafting and publishing still go through the queue, so daily limits and blog pacing apply.
import { callDataAnalystAgent } from '../../lib/data-analyst-client.js';
import { query } from '../../db.js';
import { insertRecommendation, findOpenRecommendation } from '../../store/recommendations.js';
import { findDraftByTopic } from '../../store/ai-recommendation.js';
import { recommendationPageKey } from './recommendation-coordinator.js';
import { createRecommendationGates } from './recommendation-gates.js';
import { claimForItem } from './work-claims.js';
import { riskTierForGenerator } from './risk-tiers.js';
import { impactFromPriority } from './findings.js';
import { topicsAsLandingFor } from './client-topics.js';
import { mayInsertContentBlock } from './content-placement-policy.js';

// The Analyst marks a keyword actionable only when its backtest beats the naive guesses and this site's own scored record has not failed
// (data-analyst-agent/app/predict/keywords.py). The "Write for it" button stays a person's choice and ignores this.
// shortcut: a fixed number per night; raise it once the live record is long enough to trust.
export const PREDICTED_KEYWORDS_PER_RUN = 3;

const defaults = {
  outlook: (siteId) => callDataAnalystAgent(`/clients/${siteId}/outlook`),
  // Any earlier item counts, open or closed: a dismissed keyword is not raised again.
  alreadyRaised: async (siteId, findingId) => (await query('SELECT 1 FROM recommendations WHERE site_id = $1 AND $2 = ANY(finding_ids) LIMIT 1', [siteId, findingId])).rows.length > 0,
  judge: async (siteId, topics) => (await import('../../lib/blog-cycle/relevance.js')).judgeRelevance(siteId, topics),
  gates: createRecommendationGates,
  draft: async (siteId, req) => (await import('../../routes/action-center.js')).generateDraft(siteId, req), // lazy: action-center.js drags in most of the app
  // The page already showing for this search, if any (last 28 days).
  rankingPage: async (siteId, keyword) => (await query('SELECT page FROM gsc_query_page WHERE site_id = $1 AND lower(query) = lower($2) AND date >= current_date - 28 GROUP BY page ORDER BY SUM(impressions) DESC LIMIT 1', [siteId, keyword])).rows[0]?.page || null,
  findOpen: findOpenRecommendation, findDraft: findDraftByTopic, claim: claimForItem, insert: insertRecommendation,
};

export async function queuePredictedKeywords(site, deps = {}) {
  const d = { ...defaults, ...deps };
  const py = await d.outlook(site.id);
  const keywords = py?.status === 'ok' ? (py.keywords || []).filter((k) => k.actionable === true) : [];
  if (!keywords.length) return { created: 0 };
  const verdicts = await d.judge(site.id, keywords.map((k) => k.keyword));
  const gates = d.gates(site.id, site);
  // A landing-page site (MOBILISE) writes no blogs: the keyword becomes a landing page (owner, 2026-12-21).
  const landing = topicsAsLandingFor(site);
  let created = 0;
  for (const k of keywords) {
    if (created >= PREDICTED_KEYWORDS_PER_RUN) break;
    // Unlike the button, nobody is looking: only a keyword positively judged relevant goes in (an unjudged one is retried next night).
    const verdict = verdicts.get(k.keyword)?.verdict;
    if (!verdict || verdict === 'reject' || verdict === 'unknown') continue;
    // A page already shows for it: add the keyword to THAT page (automatic), never a second page competing with it. A designed page that
    // may not take a new text block gets its title and description rewritten instead. Only with no page at all is a new one made.
    const existing = await d.rankingPage(site.id, k.keyword);
    const generatorId = existing
      ? (mayInsertContentBlock('expand-content', existing).allowed ? 'expand-content' : 'meta-title')
      : landing ? 'landing-page' : 'blog-outline';
    const why = `A keyword the Analyst predicts can reach page 1 (now position ${k.position}, about ${k.gainClicks} extra clicks a month if it does).`;
    const params = existing ? { page: existing, query: k.keyword } : {
      topic: k.keyword,
      context: why + (generatorId === 'landing-page' ? ` Use the phrase "${k.keyword}" naturally in the headline, meta title, meta description and body.` : ''),
    };
    const findingId = `analyst-outlook:keyword:${String(k.keyword).toLowerCase()}`;
    const page = recommendationPageKey({ generatorId, params });
    if (await d.alreadyRaised(site.id, findingId) || await d.findOpen(site.id, page, generatorId) || (!existing && await d.findDraft(site.id, k.keyword))) continue;
    const gate = await gates.evaluate(generatorId, params);
    if (gate.drop) continue;
    if (!(await d.claim(site.id, { generatorId, params }, 'keyword-gap')).ok) continue;
    await d.insert(site.id, {
      page, recommendationType: generatorId, issue: `Predicted growth: ${k.keyword}`, reason: why, params, findingId,
      detectingAgent: 'analyst-outlook', priority: 'medium',
      riskTier: gate.blockedReason ? 'manual' : riskTierForGenerator(generatorId), blockedReason: gate.blockedReason,
      expectedImpact: { label: impactFromPriority('medium'), basis: 'estimate', value: null },
    });
    created++;
    // Landing pages are never drafted by the daily run (they need a person's OK), so draft it now: it waits in Action Center, ready to approve.
    if (generatorId === 'landing-page' && !gate.blockedReason) {
      await d.draft(site.id, { generatorId, params, source: 'analyst-keyword-gap', findingId })
        .catch((err) => console.warn(`[predicted-keywords] site ${site.id}: landing page for "${k.keyword}" not drafted: ${err.message}`));
    }
  }
  return { created };
}
