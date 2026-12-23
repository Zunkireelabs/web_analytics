// THE BATCH GATE for the shipping loop. Called by agents/lib/auto-remediation.js on the eligible list BEFORE pacing, so the blog day's ceiling is
// filled from topics that already passed the evidence gate (a rejected topic never takes one of the five slots).
//
// Modes (BLOG_EVIDENCE_GATE): 'off' does nothing. 'log' (default) evaluates and RECORDS every decision but returns the list unchanged, so deploying
// this changes nothing by itself and the log shows what enforcing would do. 'enforce' removes rejected and deferred topics and orders the accepted ones
// by priority (relevance first, volume only as a tiebreak among relevant topics). In enforce mode an error holds the blogs (fail closed) and lets every
// other generator through; in log mode an error is swallowed (fail open), exactly like the other observability hooks.
//
// CONTENT FIT applies in 'log' mode too (BLOG_FIT_GATE=off disables it): a topic the profile judge clearly rejected, a news-event topic on a project
// without news switched on, and a second near-identical topic in the same batch are removed. Held or unjudged topics are not. A person's own request
// is never touched, and a topics-only project's list (the client's own topics) is only de-duplicated.
import { evaluateTopic } from './evidence-gate.js';
import { newsHookReason } from '../../agents/lib/topic-relevance.js';
import { topicsOnlyFor } from '../../agents/lib/client-topics.js';
import { topicTokens, topicMatch } from '../content-index/normalize.js';
import { blogCycleCeiling, blogGateMode } from './ceiling.js';
import { operatorDetail } from '../errors.js';
import { audiencesFor } from '../site-policy.js';
import { resolveAudience, evidenceOfRec, stampOf, audienceGateMode, destinationIssue } from '../audience-fit.js';

const BLOG = 'blog-outline';
const topicOf = (rec) => String(rec?.params?.topic || rec?.params?.keyword || rec?.issue || '').trim();

async function defaultDeps() {
  const [ci, rel, gather, log, ne] = await Promise.all([
    import('../content-index/store.js'), import('./relevance.js'), import('./gather.js'), import('../topic-research/decision-log.js'), import('../content-index/check.js'),
  ]);
  return {
    getIndex: (siteId) => ci.getFreshContentIndex(siteId),
    judge: (siteId, topics) => rel.judgeRelevance(siteId, topics),
    gather: (siteId, rec, topic) => gather.gatherTopicEvidence(siteId, rec, topic),
    checkIndex: ne.checkTopicAgainstIndex,
    record: (siteId, d, opts) => log.recordTopicDecision(siteId, d, opts),
    recentRelevance: (siteId, keys) => log.recentRelevanceVerdicts(siteId, keys),
    judgeAudience: async (site, topic) => (await (await import('../../llm.js')).callLLMForJson(
      'Decide which ONE of these readers a blog topic is written for. Respond with ONLY JSON: {"id": "<one of the ids>"}, or {"id": null} if it is not clearly for one of them.',
      `Readers:\n${audiencesFor(site).map((a) => `- ${a.id}: ${[...(a.terms || []), ...(a.ctas || [])].join(', ')}`).join('\n')}\n\nTopic: ${topic}`, { maxTokens: 100, siteId: site.id }))?.id || null,
    newsEnabled: async (siteId) => !!(await (await import('../../store/site-news-config.js')).getNewsConfig(siteId))?.enabled,
  };
}

/** Pure. Why each blog is unfit, as Map<rec, reason>. `evaluated` is in the caller's order; the first of two near-identical topics is the one kept. */
function fitProblems(evaluated, { site, newsOn }) {
  const out = new Map(); const seen = [];
  for (const { rec, topic, result } of evaluated) {
    if (!topic || rec.params?.clientRequested === true) continue;
    const rel = result.relevance;
    let why = null;
    if (!topicsOnlyFor(site)) {
      if (rel?.verdict === 'reject' && !['deterministic', 'noise'].includes(rel.source)) why = `service-fit: ${(rel.reasons || []).join('; ') || 'not relevant to this business'}`;
      else if (!newsOn && newsHookReason(topic)) why = `news-hook: ${newsHookReason(topic)}`;
    }
    const tokens = topicTokens(topic);
    const twin = why ? null : seen.find((s) => topicMatch(tokens, s.tokens).match);
    if (twin) why = `duplicate-in-batch: near-identical to "${twin.topic}", already in this batch`;
    if (why) out.set(rec, why); else seen.push({ topic, tokens });
  }
  return out;
}

/**
 * Audience (lib/audience-fit.js): on a site whose policy declares audiences, every blog topic is classified by the site's own sections BEFORE it can be
 * picked. The audience is stamped on the recommendation (params.audience) so generation, validation and the shipping decision all carry it; a topic whose
 * audience cannot be established is held (a person's own request is left for the generator, which refuses it). Other sites: no-op, params untouched.
 */
async function audienceProblems(evaluated, { site, mode, judge }) {
  const out = new Map();
  if (mode === 'off') return out;
  for (const { rec, topic } of evaluated) {
    if (!topic) continue;
    let r = resolveAudience(site, evidenceOfRec(rec));
    if (r.status === 'none') continue;
    // The site's words settle nothing: the worker picks one of the site's OWN declared readers, or none, and none is still held (owner, 2026-12-23).
    if (r.status === 'unresolved' && mode === 'enforce') {
      const id = await Promise.resolve().then(() => judge(site, topic)).catch(() => null);
      const picked = audiencesFor(site).find((a) => a.id === id);
      if (picked) r = { status: 'resolved', audience: picked, source: 'worker' };
    }
    if (r.status === 'resolved') {
      rec.params = { ...(rec.params || {}), audience: r.audience.id, audienceSource: r.source };
      // Where the post would really be published must be this reader's section; otherwise it is held before anything is written.
      const wrongPlace = rec.params?.clientRequested !== true ? destinationIssue(site, r.audience) : null;
      if (wrongPlace) out.set(rec, `audience: ${wrongPlace.detail}`);
      continue;
    }
    if (rec.params?.clientRequested !== true && mode === 'enforce') out.set(rec, `audience: ${r.reason}`);
  }
  return out;
}

/**
 * @returns {Promise<{ kept: Array, decisions: Array, notes: string[] }>} `kept` is the list the caller should continue with.
 */
export async function applyBlogEvidenceGate(site, eligible, { mode = blogGateMode(), deps = null, now = new Date(), log = console.log } = {}) {
  const blogs = (eligible || []).filter((r) => r?.recommendation_type === BLOG);
  if (mode === 'off' || !blogs.length) return { kept: eligible, decisions: [], notes: [] };
  const notes = [];
  try {
    const d = { ...(await defaultDeps()), ...(deps || {}) };
    const { entries } = await d.getIndex(site.id);
    const topicKeyOf = (await import('../content-index/normalize.js')).topicKey;

    // Verdicts judged recently are reused (a relevance verdict about a topic does not change from one 20-minute pass to the next).
    const topics = blogs.map(topicOf).filter(Boolean);
    const reused = await d.recentRelevance(site.id, topics.map(topicKeyOf)).catch(() => new Map());
    const needJudging = topics.filter((t) => !reused.has(topicKeyOf(t)));
    const judged = needJudging.length ? await d.judge(site.id, needJudging) : new Map();

    const evaluated = [];
    for (const rec of blogs) {
      const topic = topicOf(rec);
      if (!topic) { evaluated.push({ rec, topic: '', result: { decision: 'rejected', gates: [{ gate: 'has-topic', ok: false, detail: 'the recommendation names no topic' }], evidence: [], priority: null, relevance: null, reasons: ['no topic'] } }); continue; }
      const relevance = reused.get(topicKeyOf(topic)) || judged.get(topic) || { verdict: 'unknown', reasons: ['relevance could not be judged'] };
      const index = d.checkIndex({ topic, entries, ignoreDraftIds: [], blogsOnly: true });
      const { gsc, demand, coverage, signals } = await d.gather(site.id, rec, topic).catch((err) => ({ gsc: { unavailable: String(err.message).slice(0, 100), relatedQueries: [], rankingPages: [] }, demand: null, coverage: null, signals: { detectors: rec.detecting_agents || [] } }));
      const result = evaluateTopic({ topic, clientRequested: rec.params?.clientRequested === true, relevance, index, coverage, gsc, demand, signals });
      evaluated.push({ rec, topic, result });
    }

    let unfit = new Map();
    if (process.env.BLOG_FIT_GATE !== 'off') {
      // A failed read of the news switch means off.
      const newsOn = await Promise.resolve().then(() => d.newsEnabled(site.id)).catch(() => false);
      unfit = fitProblems(evaluated, { site, newsOn });
      for (const e of evaluated) {
        const why = unfit.get(e.rec);
        if (why) e.result = { ...e.result, decision: 'rejected', priority: null, reasons: [why, ...e.result.reasons] };
      }
    }

    const aMode = audienceGateMode(site);
    for (const [rec, why] of await audienceProblems(evaluated, { site, mode: aMode, judge: d.judgeAudience })) {
      unfit.set(rec, why);
      const e = evaluated.find((x) => x.rec === rec);
      e.result = { ...e.result, decision: 'rejected', priority: null, reasons: [why, ...e.result.reasons] };
    }

    const accepted = evaluated.filter((e) => e.result.decision === 'accepted').sort((a, b) => b.result.priority - a.result.priority || a.rec.id - b.rec.id);
    const turnedAway = evaluated.filter((e) => e.result.decision !== 'accepted');
    const alternatives = turnedAway.slice(0, 8).map((e) => ({ topic: e.topic, decision: e.result.decision, why: e.result.reasons[0] || null }));
    const ceiling = blogCycleCeiling();
    const decisions = [];
    for (const e of evaluated) {
      const rank = accepted.indexOf(e);
      decisions.push({
        topic: e.topic, decision: e.result.decision, origin: 'gate', gates: e.result.gates, evidence: { items: e.result.evidence, rank: rank >= 0 ? rank + 1 : null, ceiling, withinCeiling: rank >= 0 ? rank < ceiling : null },
        relevance: e.result.relevance, priority: e.result.priority, ...(e.rec.params?.audience ? { audience: e.rec.params.audience } : {}), alternatives: e.result.decision === 'accepted' ? alternatives : [], enforced: mode === 'enforce' || unfit.has(e.rec), recommendationId: e.rec.id,
      });
    }
    for (const dec of decisions) await d.record(site.id, dec, { dedupeToday: true, now, timezone: site.timezone || undefined }).catch(() => null);

    notes.push(`blog evidence gate (${mode}): ${accepted.length} of ${blogs.length} topic(s) accepted${turnedAway.length ? `, ${turnedAway.length} turned away (${[...new Set(turnedAway.map((e) => e.result.reasons[0]?.split(':')[0]))].filter(Boolean).join(', ')})` : ''}; ceiling ${ceiling}.`);
    for (const e of turnedAway.slice(0, 5)) notes.push(`  - "${e.topic}": ${e.result.decision} — ${e.result.reasons[0]}`);

    if (mode !== 'enforce') return { kept: unfit.size ? eligible.filter((r) => !unfit.has(r)) : eligible, decisions, notes };
    // Every non-blog keeps its place; the blog slots are refilled, in order, by the accepted topics best first, so the other generators' priority
    // order is untouched and the blog lane sees its candidates in evidence order.
    const queue = accepted.map((e) => e.rec);
    const kept = [];
    for (const r of eligible) {
      if (r?.recommendation_type !== BLOG) { kept.push(r); continue; }
      if (queue.length) kept.push(queue.shift());
    }
    return { kept, decisions, notes };
  } catch (err) {
    notes.push(`blog evidence gate (${mode}) error: ${operatorDetail(err)}${mode === 'enforce' ? ' — blogs held this pass, other fixes continue' : ' — ignored (log mode)'}`);
    log(`[blog-cycle] site ${site.id}: ${notes.at(-1)}`);
    if (mode === 'enforce') return { kept: eligible.filter((r) => r?.recommendation_type !== BLOG), decisions: [], notes };
    return { kept: eligible, decisions: [], notes };
  }
}
