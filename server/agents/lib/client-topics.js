// STRICT IS PER SITE, NEVER GLOBAL. Only a site whose blog config says so (url_file_map.newContentTargets['blog-outline'].topicsOnly = true) is held
// to its documents' subjects (MOBILISE: the client gave a topic list and wants nothing else until they send a new one). Every other client is
// unaffected even if it uploads a document: its blogs stay "around what the business is and does" (the relevance check in blog-cycle/relevance.js),
// and its documents only ground the writer as before.
//
// What a client puts in the dashboard (Project settings > Brand & topics) steers what we write for it, with nobody telling the agents each time.
// This is a daily step inside the keyword schedule (keyword-schedule.js), so it runs on the Claude worker's own working day, for EVERY project.
//
//   1. READ     every brand document of the project. One model call per NEW or CHANGED document asks: does this document list subjects the
//               company wants blog posts about? If yes, it returns each subject (a headline and its angle); a voice guide, a facts sheet or
//               a writing-rules document returns none and is left to ground the writer as before. Nothing depends on the document's name or
//               layout, and a project with no such document is untouched (per tenant, never global).
//   2. QUEUE    each subject becomes a requested topic (keyword_gaps source 'user_request'), which the schedule already writes on the next
//               blog day. The row's reason carries a tag "[doc <id>:<hash>]", which is also how we know the document was already read: an
//               unchanged document is never read twice, an edited one is read again, and no new table is needed.
//   3. KEEP IT  AROUND THEM. Once a project has subjects, one model call judges each other blog headed our way (research and Search Console
//               ideas, open recommendations, drafts): is it AROUND those subjects (the same subject, a close angle or a sub-question of it)?
//               Not around = set aside. Nothing is deleted: a rejected idea, a dismissed recommendation and an abandoned draft can each be
//               brought back from the dashboard. If the judge is unavailable nothing is set aside (it never mass-holds on a failure).
//
// Blogs already merged are never touched here: removing a published page is a pull request a person approves (offTopicMergedBlogs lists them).

export const MAX_TOPIC_CHARS = 200;
export const MAX_DOC_CHARS_READ = 12_000;
export const MAX_TOPICS_PER_DOC = 40;
const TAG = /^\[doc (\d+):([0-9a-f]{8})\]/;

/** Pure. Lower case, no punctuation or quote style, single spaces: how two headlines are compared. */
export function normalizeTopic(s) {
  return String(s ?? '').toLowerCase().replace(/[’‘`´]/g, "'").replace(/[^a-z0-9']+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Pure. A short fingerprint of a document's text, so an edited document is read again and an unchanged one is not. */
export async function docHash(content) {
  const { createHash } = await import('node:crypto');
  return createHash('sha1').update(String(content ?? '')).digest('hex').slice(0, 8);
}

export const docTag = (id, hash) => `[doc ${id}:${hash}]`;
export const parseDocTag = (reason) => { const m = TAG.exec(String(reason || '')); return m ? { docId: Number(m[1]), hash: m[2] } : null; };

/** Pure. Exact headline match, used only to recognise a topic that is already one of ours before spending a model call on it. */
export function isListedTopic(subject, topics) {
  const key = normalizeTopic(subject);
  return Boolean(key) && topics.some((t) => normalizeTopic(t.topic) === key);
}

const EXTRACT_SYSTEM = `You read one document a company uploaded about its brand. Decide whether it LISTS SUBJECTS THE COMPANY WANTS BLOG POSTS ABOUT (a topic list, content themes, editorial angles, questions to explore). If it does, return each subject as a headline plus a one-sentence angle, copying the document's own wording. If it is anything else (voice and tone, facts about the company, writing rules, a style guide, policies), return none.
Never invent subjects the document does not contain. Never turn a rule or a fact into a subject.
Reply with ONLY JSON: {"listsTopics": true|false, "topics": [{"topic": "<headline, max 200 characters>", "angle": "<one sentence>"}]}`;

/** Pure. Reads the model's answer into [{ topic, angle }]; anything malformed is ignored, never guessed at. */
export function readExtraction(raw) {
  if (!raw || raw.listsTopics !== true || !Array.isArray(raw.topics)) return [];
  const seen = new Set();
  const out = [];
  for (const t of raw.topics) {
    const topic = String(t?.topic || '').trim();
    const key = normalizeTopic(topic);
    if (!key || topic.length > MAX_TOPIC_CHARS || seen.has(key)) continue;
    seen.add(key);
    out.push({ topic, angle: String(t?.angle || '').trim().slice(0, 600) });
    if (out.length >= MAX_TOPICS_PER_DOC) break;
  }
  return out;
}

const JUDGE_SYSTEM = `A company asked for blog posts around specific subjects. Below are those subjects, then candidate blog headlines. For each candidate decide whether it is AROUND the company's subjects: the same subject, a close angle on it, or a sub-question of it. A candidate that is merely in the same industry, or only shares a few words, is NOT around them. Be strict: the company wants these subjects and not general content marketing.
Reply with ONLY JSON: {"results": [{"index": <number>, "around": true|false}]} with one entry per candidate.`;

/** Pure. Reads the judge's answer into Map(index -> boolean). null when it is not usable (then nothing is held). */
export function readJudgement(raw, count) {
  if (!Array.isArray(raw?.results)) return null;
  const out = new Map();
  for (const r of raw.results) if (Number.isInteger(r?.index) && r.index >= 0 && r.index < count && typeof r.around === 'boolean') out.set(r.index, r.around);
  return out.size === count ? out : null;
}

const db = () => import('../../db.js').then((m) => m.query);
const askJson = async (system, user, opts) => (await import('../../llm.js')).callLLMForJson(system, user, opts);

// Documents whose read found no subjects, remembered for the life of the process so a voice guide is not re-read every day.
const readNoSubjects = new Set();

/** Reads every new or changed document and queues the subjects it lists. Returns { docsRead, queued }. */
export async function syncDocumentTopics(siteId, { query = null, ask = null, deps = {} } = {}) {
  const q = query || await db();
  const create = deps.createUserKeywordGap || (await import('../../store/data-analyst.js')).createUserKeywordGap;
  const read = ask || ((system, user) => askJson(system, user, { siteId, generatorId: 'client-topics', maxTokens: 3500, tier: 'daily' }));
  const { rows: docs } = await q(`SELECT id, name, content FROM brand_documents WHERE site_id = $1 ORDER BY created_at DESC`, [siteId]);
  if (!docs.length) return { docsRead: 0, queued: 0 };
  const { rows: gaps } = await q(`SELECT topic, reason FROM keyword_gaps WHERE site_id = $1`, [siteId]);
  const tagged = new Set(gaps.map((g) => parseDocTag(g.reason)).filter(Boolean).map((t) => `${t.docId}:${t.hash}`));
  const have = new Set(gaps.map((g) => normalizeTopic(g.topic)));
  let docsRead = 0; let queued = 0;
  for (const d of docs) {
    const hash = await docHash(d.content);
    const key = `${siteId}:${d.id}:${hash}`;
    if (tagged.has(`${d.id}:${hash}`) || readNoSubjects.has(key)) continue;
    let topics;
    try {
      topics = readExtraction(await read(EXTRACT_SYSTEM, `Document name: ${d.name}\n\n${String(d.content).slice(0, MAX_DOC_CHARS_READ)}`));
    } catch (err) { console.error(`[client-topics] site ${siteId} document ${d.id} could not be read (${err.message}); tried again on the next run`); continue; }
    docsRead++;
    if (!topics.length) { readNoSubjects.add(key); continue; }
    for (const t of topics) {
      if (have.has(normalizeTopic(t.topic))) continue; // already in the queue (any status): never queue a topic twice
      await create(siteId, t.topic, `${docTag(d.id, hash)} Angle: ${t.angle}`.slice(0, 1000));
      have.add(normalizeTopic(t.topic));
      queued++;
    }
  }
  return { docsRead, queued };
}

/** The subjects the project's CURRENT documents list: the queued topics whose tag matches a document as it is now. */
export async function currentSubjects(siteId, { query = null } = {}) {
  const q = query || await db();
  const { rows: docs } = await q(`SELECT id, content FROM brand_documents WHERE site_id = $1`, [siteId]);
  if (!docs.length) return [];
  const live = new Set();
  for (const d of docs) live.add(`${d.id}:${await docHash(d.content)}`);
  const { rows } = await q(`SELECT topic, reason FROM keyword_gaps WHERE site_id = $1 AND reason LIKE '[doc %'`, [siteId]);
  return rows.filter((r) => { const t = parseDocTag(r.reason); return t && live.has(`${t.docId}:${t.hash}`); }).map((r) => ({ topic: r.topic }));
}

/** One batch call: which candidate subjects are AROUND the client's subjects. Map(candidate -> boolean), or null when the judge is unavailable. */
export async function judgeAround(siteId, subjects, candidates, { ask = null } = {}) {
  const list = [...new Set(candidates.map((c) => String(c || '').trim()).filter(Boolean))];
  if (!list.length) return new Map();
  const judge = ask || ((system, user) => askJson(system, user, { siteId, generatorId: 'client-topics', maxTokens: 2500, tier: 'daily' }));
  try {
    const raw = await judge(JUDGE_SYSTEM, `The company's subjects:\n${subjects.map((s, i) => `${i + 1}. ${s.topic}`).join('\n')}\n\nCandidates:\n${list.map((c, i) => `${i}. ${c}`).join('\n')}`);
    const verdicts = readJudgement(raw, list.length);
    return verdicts ? new Map(list.map((c, i) => [c, verdicts.get(i)])) : null;
  } catch (err) { console.error(`[client-topics] site ${siteId}: could not judge (${err.message}); nothing is set aside`); return null; }
}

/** Sets aside every blog headed our way that is not around the client's subjects. Reversible by design (rejected / dismissed / abandoned). */
export async function holdOffTopicBlogs(siteId, subjects, { query = null, deps = {}, ask = null } = {}) {
  const q = query || await db();
  const abandon = deps.markDraftAbandoned || (await import('../../store/drafts.js')).markDraftAbandoned;
  const reason = 'Not around the subjects this client asked for in its documents. Bring it back from the dashboard if it was wanted.';
  const out = { gapsRejected: 0, recommendationsDismissed: 0, draftsAbandoned: 0, judged: true };
  const { rows: requested } = await q(`SELECT topic FROM keyword_gaps WHERE site_id = $1 AND source = 'user_request'`, [siteId]);
  const wanted = [...subjects, ...requested.map((r) => ({ topic: r.topic }))]; // the list plus anything a person asked for by hand

  const { rows: gaps } = await q(`SELECT id, topic FROM keyword_gaps WHERE site_id = $1 AND status = 'pending_review' AND source <> 'user_request'`, [siteId]);
  const { rows: recs } = await q(`SELECT id, params FROM recommendations WHERE site_id = $1 AND recommendation_type = 'blog-outline' AND status = 'open'`, [siteId]);
  const { rows: drafts } = await q(`SELECT id, input FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status = 'draft'`, [siteId]);
  const subjectOf = { gap: (g) => g.topic, rec: (r) => r.params?.topic, draft: (d) => d.input?.topic };
  const candidates = [...gaps.map(subjectOf.gap), ...recs.map(subjectOf.rec), ...drafts.map(subjectOf.draft)].filter((c) => c && !isListedTopic(c, wanted));
  const verdicts = await judgeAround(siteId, subjects, candidates, { ask });
  if (!verdicts) return { ...out, judged: false }; // not cleared: the schedule writes nothing new for this site until a run does clear (keyword-schedule.js)
  const off = (subject) => Boolean(subject) && !isListedTopic(subject, wanted) && verdicts.get(String(subject).trim()) === false;

  for (const g of gaps) if (off(g.topic)) { await q(`UPDATE keyword_gaps SET status = 'dismissed', followup_note = $3 WHERE site_id = $1 AND id = $2`, [siteId, g.id, reason]); out.gapsRejected++; }
  for (const r of recs) if (off(r.params?.topic)) { await q(`UPDATE recommendations SET status = 'dismissed', updated_at = now() WHERE id = $1 AND site_id = $2`, [r.id, siteId]); out.recommendationsDismissed++; }
  for (const d of drafts) if (off(d.input?.topic) && await abandon(siteId, d.id, reason, null)) out.draftsAbandoned++;
  return out;
}

/** Blogs already merged that are not around the client's subjects: the list a person approves a removal PR from. Read-only. */
export async function offTopicMergedBlogs(siteId, { query = null, ask = null } = {}) {
  const q = query || await db();
  const subjects = await currentSubjects(siteId, { query: q });
  if (!subjects.length) return [];
  const { rows } = await q(`SELECT id, input, target_file_path FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status = 'implemented'`, [siteId]);
  const verdicts = await judgeAround(siteId, subjects, rows.map((d) => d.input?.topic).filter((t) => t && !isListedTopic(t, subjects)), { ask });
  if (!verdicts) return [];
  return rows.filter((d) => d.input?.topic && !isListedTopic(d.input.topic, subjects) && verdicts.get(String(d.input.topic).trim()) === false)
    .map((d) => ({ id: d.id, topic: d.input.topic, file: d.target_file_path || null }));
}

/**
 * Once a blog around the client's subjects has been merged (so the client has seen what it asked for), opens ONE pull request into the stage branch that
 * removes the stage blogs not around those subjects and gives the remaining ones the gradient cover (implementers/lib/blog-topic-cleanup.js). A person
 * merges it. Nothing happens before a topic blog is merged, on a failed judge, or when there is nothing to change. A failure never stops the daily step.
 */
export async function cleanupStageBlogs(siteId, site, subjects, { query = null, deps = {}, ask = null } = {}) {
  try {
    const q = query || await db();
    const { rows } = await q(`SELECT input FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status = 'implemented'`, [siteId]);
    if (!rows.some((d) => d.input?.topic && isListedTopic(d.input.topic, subjects))) return { opened: false, reason: 'no-topic-blog-merged-yet' };
    const open = deps.openTopicCleanupPr || (await import('../../implementers/lib/blog-topic-cleanup.js')).openTopicCleanupPr;
    const r = await open(site, { subjects, judge: (subj, titles) => judgeAround(siteId, subj.map((s) => ({ topic: s.topic })), titles, { ask }), deps: deps.cleanupDeps || {} });
    return { opened: r.opened, reason: r.reason || null, prUrl: r.prUrl || null };
  } catch (err) { console.error(`[client-topics] site ${siteId} stage cleanup skipped: ${err.message}`); return null; }
}

/** Pure. Does this site turn its client's topics into landing pages (clone-sibling landing target with topicsAsLandingPages)? Then blogs stop for it. */
export function topicsAsLandingFor(site) {
  const lp = site?.url_file_map?.newContentTargets?.['landing-page'];
  return lp?.mode === 'clone-sibling' && lp?.topicsAsLandingPages === true;
}

/**
 * For a site whose client topics are landing pages: every blog still headed our way is stopped (open recommendations dismissed, drafts abandoned, never deleted), and each
 * client-requested topic that was waiting as a BLOG goes back to the queue, where the schedule now creates a landing page for it. This is how the blog drafts already written
 * for the client's topics are "converted": the topic carries on as a landing page, the blog draft is set aside. Reversible by design (dismissed / abandoned).
 */
export async function retireBlogsForLanding(siteId, { query = null, deps = {} } = {}) {
  const q = query || await db();
  const abandon = deps.markDraftAbandoned || (await import('../../store/drafts.js')).markDraftAbandoned;
  const reason = 'This client\'s topics are landing pages now, not blogs. Bring it back from the dashboard if it was wanted.';
  const out = { blogRecsDismissed: 0, blogDraftsAbandoned: 0, topicsRequeued: 0 };
  const { rows: recs } = await q(`SELECT id FROM recommendations WHERE site_id = $1 AND recommendation_type = 'blog-outline' AND status = 'open'`, [siteId]);
  for (const r of recs) { await q(`UPDATE recommendations SET status = 'dismissed', updated_at = now() WHERE id = $1 AND site_id = $2`, [r.id, siteId]); out.blogRecsDismissed++; }
  // Every client-requested topic that is approved but sits behind a BLOG recommendation (open, drafted or already merged to stage) or behind nothing yet goes back to the queue,
  // where the schedule creates a landing page for it. A topic that already has a landing-page recommendation is not touched, so this is safe to run every day. Keywords the
  // system found are included: they become landing pages too (owner, 2026-12-24).
  const { rowCount } = await q(`UPDATE keyword_gaps SET status = 'pending_review', recommendation_id = NULL, schedule_batch = NULL, scheduled_for = NULL, ship_mode = NULL, target_page = NULL
    WHERE site_id = $1 AND status = 'accepted'
      AND (recommendation_id IS NULL OR recommendation_id IN (SELECT id FROM recommendations WHERE site_id = $1 AND recommendation_type = 'blog-outline'))`, [siteId]);
  out.topicsRequeued = rowCount || 0;
  const { rows: drafts } = await q(`SELECT id FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status = 'draft'`, [siteId]);
  for (const d of drafts) if (await abandon(siteId, d.id, reason, null)) out.blogDraftsAbandoned++;
  return out;
}

/**
 * Once a landing page has been merged to stage (the client has seen what it asked for), opens ONE pull request into the stage branch that removes every blog the system wrote
 * (everything on stage that is not on the default branch), through the same removal planner as the topic cleanup. A person merges it. Nothing happens before a landing page is merged.
 */
export async function cleanupStageBlogsForLanding(siteId, site, { query = null, deps = {} } = {}) {
  try {
    const q = query || await db();
    const { rows } = await q(`SELECT 1 FROM drafts WHERE site_id = $1 AND action_type = 'landing-page' AND status = 'implemented' LIMIT 1`, [siteId]);
    if (!rows.length) return { opened: false, reason: 'no-landing-page-merged-yet' };
    const open = deps.openTopicCleanupPr || (await import('../../implementers/lib/blog-topic-cleanup.js')).openTopicCleanupPr;
    const everyBlogGoes = async (_subjects, titles) => new Map(titles.map((t) => [t, false]));
    const r = await open(site, { subjects: [], judge: everyBlogGoes, deps: deps.cleanupDeps || {} });
    return { opened: r.opened, reason: r.reason || null, prUrl: r.prUrl || null };
  } catch (err) { console.error(`[client-topics] site ${siteId} stage blog removal skipped: ${err.message}`); return null; }
}

/** Pure. Is this site held to its documents' subjects? Only when its own blog config opts in. */
export function topicsOnlyFor(site) {
  return site?.url_file_map?.newContentTargets?.['blog-outline']?.topicsOnly === true;
}

/** The daily step. A site that has not opted in, or whose documents list no subjects, returns { enforced: false }: nothing is queued or set aside. */
export async function enforceClientTopicsForSite(siteId, { site = null, query = null, ask = null, deps = {} } = {}) {
  const asLanding = topicsAsLandingFor(site);
  if (!topicsOnlyFor(site) && !asLanding) return { enforced: false, reason: 'not-topics-only' };
  const synced = await syncDocumentTopics(siteId, { query, ask: ask?.read, deps });
  const subjects = await currentSubjects(siteId, { query });
  if (!subjects.length) return { enforced: false, ...synced };
  if (asLanding) {
    // A topic from the client's document is the client's, whatever source its row says: ten of MOBILISE's fourteen were found marked as our own research (2026-12-24), so no
    // landing page was ever made for them. The tag in the reason is written only by syncDocumentTopics.
    await (query || await db())(`UPDATE keyword_gaps SET source = 'user_request' WHERE site_id = $1 AND reason LIKE '[doc %' AND source <> 'user_request'`, [siteId]);
    // Landing-page topics: no blog judge is involved. Every blog stops, the topics carry on as landing pages, and the stage blogs are removed in one PR once a landing page is merged.
    const retired = await retireBlogsForLanding(siteId, { query, deps });
    const cleanup = await cleanupStageBlogsForLanding(siteId, site, { query, deps });
    return { enforced: true, asLanding: true, subjects: subjects.length, ...synced, ...retired, ...(cleanup ? { cleanup } : {}) };
  }
  const held = await holdOffTopicBlogs(siteId, subjects, { query, deps, ask: ask?.judge });
  const cleanup = await cleanupStageBlogs(siteId, site, subjects, { query, deps, ask: ask?.judge });
  return { enforced: true, subjects: subjects.length, ...synced, ...held, ...(cleanup ? { cleanup } : {}) };
}
