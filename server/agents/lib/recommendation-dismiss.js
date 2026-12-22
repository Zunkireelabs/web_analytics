import { getRecommendationById, dismissRecommendation } from '../../store/recommendations.js';

// A person's decision that one open recommendation of THEIR project is not worth acting on (e.g. a sign-in or search page that is not content).
// Looked up by (site, id), so another project's recommendation is a 404. Only an open one changes; anything else is reported as it is.
const fail = (status, message) => Object.assign(new Error(message), { status });

export async function dismissOwnRecommendation(siteId, recommendationId, deps = {}) {
  const d = { getRecommendationById, dismissRecommendation, ...deps };
  const rec = await d.getRecommendationById(siteId, recommendationId);
  if (!rec) throw fail(404, 'Recommendation not found');
  if (rec.status !== 'open') return { status: rec.status, changed: false };
  await d.dismissRecommendation(rec.id);
  return { status: 'dismissed', changed: true };
}
