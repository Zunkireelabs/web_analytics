// TOPICS FROM WHAT THE CLIENT DOES (owner, 2026-12-07: "claude worker generates a blog on the basis of what they do"). Search Console only knows a client that already has
// traffic: a young or quiet project gave research 1 to 4 candidates, all rejected, so its blog pool stayed empty and it shipped nothing on a blog day. When the pool is
// short, the Claude worker is asked, once, for blog topics that fit THIS client's verified business profile (what it sells, who its customers are, what they ask),
// and those topics then go through the SAME gate as every other candidate (research.js): business relevance, not a duplicate of any page, draft or PR, not already
// covered, no cannibalisation. Only the "needs a real search signal" rule is satisfied differently: the business profile itself is the evidence (kind
// 'business-profile', evidence-gate.js), because there is no search history to cite. Nothing here writes anything; research.js proposes what the gate accepts.
//
// Never for a topics-only site (MOBILISE): its client listed its subjects and wants nothing else (client-topics.js).
// Never from a guess: with no verified business profile the answer is an empty list and the reason, not an invented industry.
import { topicKey } from '../content-index/normalize.js';
import { operatorDetail } from '../errors.js';

export const MAX_TOPIC_CHARS = 200;
export const MAX_PROFILE_TOPICS = 12;
const MAX_AVOID = 60;
const MAX_DOCS_CHARS = 4000;

/** off | on. TOPIC_PROFILE_FALLBACK, default on: it only ever runs when TOPIC_RESEARCH=on AND the pool is short. */
export const profileFallbackMode = (env = process.env) => (String(env.TOPIC_PROFILE_FALLBACK || 'on').toLowerCase() === 'off' ? 'off' : 'on');

export const SYSTEM = `You propose blog topics for ONE company's website. You are given what the company does, who its customers are and what it sells. Propose blog topics that a real customer or prospect of THIS company would search for or want answered, and that the company can answer with authority from its own business.
Rules: every topic must clearly belong to this company's own products, services, customers or industry problems; no generic marketing, no news, no topics about other industries; no topic that repeats or only rewords one in the avoid list; each is a specific headline (max 200 characters), not a category. If the profile does not say enough to know what the company does, return an empty list.
Reply with ONLY JSON: {"topics": [{"topic": "<headline>", "angle": "<one sentence: who it helps and why this company is the right voice>"}]}`;

/** Pure. Reads the worker's answer into [{ topic, angle }]: malformed entries are ignored, duplicates and anything in `avoid` are dropped, never guessed at. */
export function readProfileTopics(raw, { avoid = [], limit = MAX_PROFILE_TOPICS } = {}) {
  if (!Array.isArray(raw?.topics)) return [];
  const seen = new Set(avoid.map((t) => topicKey(t)).filter(Boolean));
  const out = [];
  for (const t of raw.topics) {
    const topic = String(t?.topic || '').trim();
    const key = topicKey(topic);
    if (!key || topic.length > MAX_TOPIC_CHARS || seen.has(key)) continue;
    seen.add(key);
    out.push({ topic, angle: String(t?.angle || '').trim().slice(0, 400) });
    if (out.length >= limit) break;
  }
  return out;
}

/** Pure. The prompt's business section, or null when the profile is not usable (then nothing is asked and nothing is invented). */
export function describeBusiness(ctx) {
  if (!ctx || ctx.usable !== true) return null;
  const parts = [];
  if (ctx.description) parts.push(`What the company does: ${ctx.description}`);
  if (ctx.ownIndustry) parts.push(`Industry: ${ctx.ownIndustry}`);
  if (ctx.slice && Object.keys(ctx.slice).length) parts.push(`Profile details: ${JSON.stringify(ctx.slice).slice(0, 3000)}`);
  if (ctx.documentsText) parts.push(`What the client wrote about its brand:\n${String(ctx.documentsText).slice(0, MAX_DOCS_CHARS)}`);
  return parts.length ? parts.join('\n\n') : null;
}

/**
 * Asks the Claude worker for up to `want` topics for this client. Returns { candidates, skipped }. Candidates have the shape research.js evaluates
 * (the same as signals.mergeCandidates), with signals.profile = true. Never throws: a worker or profile problem is { candidates: [], skipped: reason }.
 * `ask` and `loadContext` are injectable for tests.
 */
export async function proposeProfileTopics(siteId, { want = 5, avoid = [], ask = null, loadContext = null } = {}) {
  try {
    const ctx = await (loadContext || (async (id) => (await import('../tenant-context.js')).loadBusinessContext(id, { agent: 'content' })))(siteId);
    const business = describeBusiness(ctx);
    if (!business) return { candidates: [], skipped: 'no-verified-business-profile' };
    const n = Math.min(MAX_PROFILE_TOPICS, Math.max(1, Math.ceil(want * 2))); // ask for extra: the gate turns some away
    const avoidList = [...new Set(avoid.map((t) => String(t || '').trim()).filter(Boolean))].slice(0, MAX_AVOID);
    const run = ask || (async (system, user) => (await import('../../llm.js')).callLLMForJson(system, user, { siteId, generatorId: 'topic-research', maxTokens: 3000, tier: 'daily' }));
    const raw = await run(SYSTEM, `${business}\n\nPropose up to ${n} blog topics.\n\nAvoid (already written, queued or considered):\n${avoidList.length ? avoidList.map((t) => `- ${t}`).join('\n') : '(none)'}`);
    const topics = readProfileTopics(raw, { avoid: avoidList, limit: n });
    return {
      skipped: topics.length ? null : 'worker-returned-no-usable-topics',
      candidates: topics.map((t) => ({
        topic: t.topic, topicKey: topicKey(t.topic), origins: ['business-profile'], demand: null, projection: null, recentImpressions: null,
        signals: { competitor: false, trend: false, detectors: [], profile: true },
        notes: [`Proposed from what this client does (its business profile)${t.angle ? `: ${t.angle}` : ''}. No search history behind it, so the business profile is the evidence.`],
      })),
    };
  } catch (err) {
    return { candidates: [], skipped: `could-not-ask: ${operatorDetail(err, 120)}` };
  }
}
