import { riskTierForGenerator } from './risk-tiers.js';
import { normalizePageKey } from './protected-pages.js';
import { knownDomain, hostnameOf } from './site-domain.js';
import { DEFAULT_SITE_LIMIT } from '../../lib/autonomous-quota.js';
import { isForSearch, linkSourcesFor, linkQueuedRecently, pickLinkSource } from './zero-impression-pages.js';

// Growth work for the days when a project has fewer problems to fix than it may ship. Two kinds of page gain most from a link on a related page:
//   declining   a page losing position, impressions or clicks (decline-detection.js). One signal is too little evidence to rewrite a page, so analyst-fusion.js only watches it;
//               a link is additive and safe, so it is given one before the loss grows.
//   close       a page Google shows at position 11-30: relevant enough to rank, not strong enough for the first page.
// Fills only the room the day's ready fixes leave, up to the same daily number, so it never takes a slot from a real problem.

export const AGENT_ID = 'link-growth';
export const CLOSE_POSITION = { above: 10, upTo: 30 };
export const MIN_IMPRESSIONS = 10; // in WINDOW_DAYS, same floor as growth-opportunities.js
export const WINDOW_DAYS = 28;

const pathOf = (url) => { try { return new URL(url).pathname; } catch { return String(url || ''); } };

/** Pure. declines: Map page -> { reasons, impressionsLost }; close: [{ page, query, impressions, position }]. Declining first (largest loss), then close (most shown). One entry per page. */
export function linkTargets({ declines = new Map(), close = [], domain = null }) {
  const all = [
    ...[...declines].map(([page, d]) => ({ page, kind: 'declining', size: Number(d.impressionsLost) || 0, detail: (d.reasons || []).join('; ') })).sort((a, b) => b.size - a.size),
    ...close.map((c) => ({ page: c.page, kind: 'close', size: Number(c.impressions) || 0, query: c.query, position: Number(c.position) })).sort((a, b) => b.size - a.size),
  ];
  const seen = new Set();
  return all.filter((t) => {
    const key = normalizePageKey(t.page);
    if (!key || seen.has(key) || !isForSearch(t.page) || (domain && hostnameOf(t.page) !== domain)) return false;
    seen.add(key); t.key = key; return true;
  });
}

/** Nightly, per project, after every other producer (job.js). */
export async function syncGrowthLinks(siteId, { site, now = new Date(), limit = DEFAULT_SITE_LIMIT } = {}) {
  const { query } = await import('../../db.js');
  // Blogs and landing pages are spaced out over days, so they do not count as work ready for today.
  const { rows: [{ ready }] } = await query(
    `SELECT count(*)::int AS ready FROM recommendations WHERE site_id = $1 AND status = 'open' AND blocked_reason IS NULL AND risk_tier = 'safe'
        AND recommendation_type NOT IN ('blog-outline', 'landing-page')`, [siteId]);
  const room = limit - ready;
  if (room <= 0) return { created: 0, ready, room: 0 };

  const since = new Date(now.getTime() - WINDOW_DAYS * 86400000).toISOString().slice(0, 10);
  const { loadDeclines } = await import('./decline-detection.js');
  const { insertRecommendation } = await import('../../store/recommendations.js');
  const [{ declines }, { rows: close }, { rows: shown }] = await Promise.all([
    loadDeclines(siteId, { timezone: site?.timezone || 'UTC', now }),
    query(`SELECT DISTINCT ON (page) page, query, impressions, position FROM (
             SELECT page, query, SUM(impressions)::int AS impressions, SUM(position * impressions) / NULLIF(SUM(impressions), 0) AS position
               FROM gsc_query_page WHERE site_id = $1 AND date >= $2 GROUP BY page, query HAVING SUM(impressions) >= $3) q
            WHERE position > $4 AND position <= $5 ORDER BY page, impressions DESC`, [siteId, since, MIN_IMPRESSIONS, CLOSE_POSITION.above, CLOSE_POSITION.upTo]),
    query(`SELECT page, SUM(impressions)::int AS impressions, SUM(clicks)::int AS clicks FROM gsc_query_page WHERE site_id = $1 AND date >= $2 GROUP BY page`, [siteId, since]),
  ]);
  const { sources, busy } = await linkSourcesFor(siteId, shown);
  let created = 0;
  for (const t of linkTargets({ declines, close, domain: knownDomain(site) })) {
    if (created >= room) break;
    if (await linkQueuedRecently(siteId, t.key)) continue;
    const source = pickLinkSource(t.page, sources, busy);
    if (!source) continue;
    busy.add(source);
    const declining = t.kind === 'declining';
    await insertRecommendation(siteId, {
      page: source,
      recommendationType: 'internal-links',
      issue: declining ? `${pathOf(t.page)} is losing ground in search` : `${pathOf(t.page)} ranks just below the first page for "${t.query}"`,
      reason: declining
        ? `${pathOf(t.page)}: ${t.detail}. A link from ${pathOf(source)}, a related page Google already shows, supports it before it falls further.`
        : `${pathOf(t.page)} was shown ${t.size} times at about position ${t.position.toFixed(1)} for "${t.query}" in ${WINDOW_DAYS} days. A link from ${pathOf(source)}, a related page Google already shows, helps it move up.`,
      params: { page: source, mustLinkTo: t.page, measurePage: t.page },
      findingId: `${AGENT_ID}:${t.key}`,
      detectingAgent: AGENT_ID,
      priority: declining ? 'high' : 'low',
      riskTier: riskTierForGenerator('internal-links'),
    });
    created++;
  }
  return { created, ready, room };
}
