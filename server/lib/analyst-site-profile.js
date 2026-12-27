import { getSiteProfile } from '../store/data-analyst.js';
import { loadBusinessContext, businessContextPrompt } from './tenant-context.js';

// What the Data Analyst knows about a client: the row it infers from search queries, plus the client's own business profile. `business` is null until that
// profile is one an agent may rely on, and the analyst then works from the queries alone, as before.
export async function getAnalystSiteProfile(siteId, { getProfile = getSiteProfile, loadContext = loadBusinessContext } = {}) {
  const [row, bc] = await Promise.all([getProfile(siteId), loadContext(siteId, { agent: 'keyword' }).catch(() => null)]);
  const f = bc?.status === 'canonical' ? bc.profile?.fields : null;
  if (!f) return row;
  const business = {
    industry: f.ownIndustry?.value?.label ?? null,
    offers: (f.productsServices?.value || []).map((p) => p?.name).filter(Boolean),
    topics: f.coreTopics?.value || [],
    markets: f.geographicMarkets?.value || [],
    about: businessContextPrompt(bc).trim(),
  };
  return { ...(row || { industry: null, main_topics: null, site_type: null, profiled_at: null }), business };
}
