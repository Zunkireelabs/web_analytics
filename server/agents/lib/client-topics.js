// A client who hands us a TOPICS document wants blogs about those topics and nothing else. This is the daily step that makes that true
// without anyone running a script: it runs inside the keyword schedule (keyword-schedule.js), so it happens on the Claude worker's own working day.
//
//   1. READ    the project's brand documents; one whose name contains "topic" is the client's topic list. No such document = this whole
//              module does nothing for the project, so a client who never gave a list is untouched (per tenant, never global).
//   2. QUEUE   every topic becomes a requested topic (keyword_gaps source 'user_request'), which the schedule already ships on the next blog
//              day. Idempotent: a topic already queued, approved, or shipped is not queued again.
//   3. HOLD    anything else headed for a blog is set aside: pending keyword ideas from research / Search Console are rejected, open blog
//              recommendations about other subjects are dismissed, and blog drafts about other subjects are abandoned. Nothing is deleted:
//              each of those states can be reversed from the dashboard. Blogs already merged are NOT touched here: removing a published
//              page is a pull request a person approves (see offTopicMergedBlogs, which only lists them).
//
// Document format: the first line is a title, then an optional "Context" label, then PAIRS of lines: a topic heading, then a paragraph that
// explains the angle. The paragraph travels with the topic as the reason, so the writer is given the angle and not just the headline.

export const TOPICS_DOC_NAME = /topic/i;
export const MAX_TOPIC_CHARS = 200; // keyword_gaps / the topics route limit
const LABELS = new Set(['context', 'topics', 'topic', 'proposed topics', 'proposed topic']);

/** Pure. "What your price is saying" -> comparable form: lower case, no punctuation or quote style, single spaces. */
export function normalizeTopic(s) {
  return String(s ?? '').toLowerCase().replace(/[’‘`´]/g, "'").replace(/[^a-z0-9']+/g, ' ').replace(/\s+/g, ' ').trim();
}

/** Pure. [{ topic, angle }] from a topics document's text. Empty for anything that is not in the pairs format. */
export function parseTopicsDoc(content) {
  const lines = String(content ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) return [];
  let rest = lines.slice(1); // the title
  if (LABELS.has(normalizeTopic(rest[0]))) rest = rest.slice(1);
  const out = [];
  const seen = new Set();
  for (let i = 0; i + 1 < rest.length; i += 2) {
    const topic = rest[i];
    const angle = rest[i + 1];
    const key = normalizeTopic(topic);
    if (!key || topic.length > MAX_TOPIC_CHARS || seen.has(key)) continue;
    seen.add(key);
    out.push({ topic, angle });
  }
  return out;
}

/** Pure. Is this subject one of the client's topics? Exact on the normalised headline. */
export function isClientTopic(subject, topics) {
  const key = normalizeTopic(subject);
  return Boolean(key) && topics.some((t) => normalizeTopic(t.topic) === key);
}

const db = () => import('../../db.js').then((m) => m.query);

/** The project's topic list from its brand documents (newest "topic" document wins), or [] when it has none. */
export async function clientTopicsFor(siteId, { query = null } = {}) {
  const q = query || await db();
  const { rows } = await q(`SELECT name, content FROM brand_documents WHERE site_id = $1 ORDER BY created_at DESC`, [siteId]);
  const doc = rows.find((r) => TOPICS_DOC_NAME.test(String(r.name || '')));
  return doc ? parseTopicsDoc(doc.content) : [];
}

/**
 * Queues every topic that is not already in the project's keyword queue (any status), so a topic that was shipped or rejected is never
 * silently re-queued. Returns the topics added.
 */
export async function syncClientTopics(siteId, topics, { query = null, deps = {} } = {}) {
  const q = query || await db();
  const create = deps.createUserKeywordGap || (await import('../../store/data-analyst.js')).createUserKeywordGap;
  const { rows } = await q(`SELECT topic FROM keyword_gaps WHERE site_id = $1`, [siteId]);
  const have = new Set(rows.map((r) => normalizeTopic(r.topic)));
  const added = [];
  for (const t of topics) {
    if (have.has(normalizeTopic(t.topic))) continue;
    await create(siteId, t.topic, `From the client's topics document. Angle: ${t.angle}`.slice(0, 1000));
    added.push(t.topic);
  }
  return added;
}

/**
 * Sets aside everything headed for a blog that is not one of the client's topics. Reversible by design (rejected / dismissed / abandoned,
 * never deleted). Requested topics ('user_request') are the client's and are kept even if one was typed in by hand.
 */
export async function holdOffTopicBlogs(siteId, topics, { query = null, deps = {}, now = new Date() } = {}) {
  const q = query || await db();
  const abandon = deps.markDraftAbandoned || (await import('../../store/drafts.js')).markDraftAbandoned;
  const reason = "Not about the topics this client asked for (their topics document). Reverse it from the dashboard if it was wanted.";
  const out = { gapsRejected: 0, recommendationsDismissed: 0, draftsAbandoned: 0 };
  // The client's list plus anything a person requested by hand: both are wanted, so neither a recommendation nor a draft made from them is held.
  const { rows: requested } = await q(`SELECT topic FROM keyword_gaps WHERE site_id = $1 AND source = 'user_request'`, [siteId]);
  const wanted = [...topics, ...requested.map((r) => ({ topic: r.topic }))];

  const { rows: gaps } = await q(`SELECT id, topic, source FROM keyword_gaps WHERE site_id = $1 AND status = 'pending_review' AND source <> 'user_request'`, [siteId]);
  for (const g of gaps) {
    if (isClientTopic(g.topic, topics)) continue;
    await q(`UPDATE keyword_gaps SET status = 'dismissed', followup_note = $3 WHERE site_id = $1 AND id = $2`, [siteId, g.id, reason]);
    out.gapsRejected++;
  }

  const { rows: recs } = await q(`SELECT id, params FROM recommendations WHERE site_id = $1 AND recommendation_type = 'blog-outline' AND status = 'open'`, [siteId]);
  for (const r of recs) {
    if (isClientTopic(r.params?.topic, wanted)) continue;
    await q(`UPDATE recommendations SET status = 'dismissed', updated_at = now() WHERE id = $1 AND site_id = $2`, [r.id, siteId]);
    out.recommendationsDismissed++;
  }

  const { rows: drafts } = await q(`SELECT id, input FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status = 'draft'`, [siteId]);
  for (const d of drafts) {
    if (isClientTopic(d.input?.topic, wanted)) continue;
    if (await abandon(siteId, d.id, reason, null)) out.draftsAbandoned++;
  }
  return out;
}

/** Blogs already merged whose subject is not a client topic: the list a person approves a removal PR from. Read-only. */
export async function offTopicMergedBlogs(siteId, topics, { query = null } = {}) {
  const q = query || await db();
  const { rows } = await q(`SELECT id, input, target_file_path FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status = 'implemented'`, [siteId]);
  return rows.filter((d) => !isClientTopic(d.input?.topic, topics)).map((d) => ({ id: d.id, topic: d.input?.topic || null, file: d.target_file_path || null }));
}

/** The daily step. A project with no topics document returns { enforced: false } and nothing is read or written beyond that one lookup. */
export async function enforceClientTopicsForSite(siteId, { query = null, deps = {}, dryRun = false } = {}) {
  const topics = await clientTopicsFor(siteId, { query });
  if (!topics.length) return { enforced: false };
  if (dryRun) return { enforced: true, topics: topics.length, dryRun: true };
  const added = await syncClientTopics(siteId, topics, { query, deps });
  const held = await holdOffTopicBlogs(siteId, topics, { query, deps });
  return { enforced: true, topics: topics.length, queued: added.length, ...held };
}
