import { query } from '../db.js';

// ai_tracked_prompts / ai_prompt_runs (migration 036). Same append-only,
// site_id-scoped conventions as every other agent's store module.

export async function listActivePrompts(siteId) {
  const { rows } = await query(
    `SELECT * FROM ai_tracked_prompts WHERE site_id = $1 AND active = true ORDER BY created_at ASC`,
    [siteId]
  );
  return rows;
}

// Idempotent — a prompt already tracked (same real text) is left alone
// rather than duplicated; only genuinely new prompts derived this run are
// inserted. `source` is not updated on conflict since the original
// derivation reason is the more meaningful one to keep. `growthQueryId`
// (optional) links this prompt back to a tracked_growth_queries row
// (migration 077) so server/agents/growth-queries.js can read this agent's
// own already-probed ai_prompt_runs for its Phase 5 AI-mention check,
// without a second, duplicate probing implementation — every pre-existing
// caller that omits it behaves identically to before.
export async function upsertTrackedPrompt(siteId, promptText, source, growthQueryId = null) {
  const { rows } = await query(
    `INSERT INTO ai_tracked_prompts (site_id, prompt_text, source, growth_query_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (site_id, prompt_text) DO UPDATE SET active = true, growth_query_id = COALESCE(ai_tracked_prompts.growth_query_id, EXCLUDED.growth_query_id)
     RETURNING *`,
    [siteId, promptText, source, growthQueryId]
  );
  return rows[0];
}

// Last real check date per prompt id — feeds lib/rotation.js's
// sortByRotation the same way agent_page_rotation does for page-level
// agents, so prompts never-yet-checked go first, then least-recently-
// checked, instead of re-probing the same handful every run.
export async function getCheckedAtForPrompts(siteId, promptIds) {
  if (!promptIds.length) return new Map();
  const { rows } = await query(
    `SELECT prompt_id, MAX(created_at) AS checked_at
       FROM ai_prompt_runs
      WHERE site_id = $1 AND prompt_id = ANY($2)
      GROUP BY prompt_id`,
    [siteId, promptIds]
  );
  return new Map(rows.map((r) => [r.prompt_id, r.checked_at]));
}

// `provider` defaults to 'openai' (matching the column's own DEFAULT,
// migration 075) so any caller written before multi-provider support still
// behaves identically without passing it explicitly.
export async function saveAiPromptRun(siteId, {
  promptId, provider = 'openai', model, runDate, rawResponse, mentioned, approximatePosition, competitorsMentioned, sentiment, recommendationStrength,
  citedDomains = null,
}) {
  // cited_domains (migration 075): the real sources the answer cited, only from a probe that can cite (web search,
  // Perplexity, DataForSEO). null for a memory-only probe, never an invented empty list.
  const { rows } = await query(
    `INSERT INTO ai_prompt_runs (
       site_id, prompt_id, provider, model, run_date, raw_response, mentioned,
       approximate_position, competitors_mentioned, sentiment, recommendation_strength, cited_domains
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
     RETURNING *`,
    [
      siteId, promptId, provider, model, runDate, rawResponse, mentioned,
      approximatePosition ?? null, JSON.stringify(competitorsMentioned ?? []), sentiment ?? null, recommendationStrength ?? null,
      Array.isArray(citedDomains) ? JSON.stringify(citedDomains) : null,
    ]
  );
  return rows[0];
}

// Most recent real run per currently-active prompt — the read path for
// "AI Visibility %" trend/top-prompts/missed-prompts (one row per prompt,
// its latest check only, not full history).
export async function getLatestPromptRuns(siteId) {
  const { rows } = await query(
    `SELECT DISTINCT ON (r.prompt_id) r.*, p.prompt_text, p.source
       FROM ai_prompt_runs r
       JOIN ai_tracked_prompts p ON p.id = r.prompt_id
      WHERE r.site_id = $1 AND p.active = true
      ORDER BY r.prompt_id, r.created_at DESC`,
    [siteId]
  );
  return rows;
}

// A mention counts only when the extractor did not grade it 'none' (a name-drop nobody recommends).
// NULL strength (providers that cannot judge tone) still counts.
const COUNTED_MENTION = "mentioned AND recommendation_strength IS DISTINCT FROM 'none'";

// Real historical mention-rate trend (one point per real run_date this site
// has ever been checked) — feeds the dashboard sparkline, computed from
// actual persisted runs, never interpolated/estimated.
export async function getMentionRateHistory(siteId, limit = 12) {
  const { rows } = await query(
    `SELECT run_date,
            COUNT(*) FILTER (WHERE ${COUNTED_MENTION}) AS mentioned_count,
            COUNT(*) AS total_count
       FROM ai_prompt_runs
      WHERE site_id = $1
      GROUP BY run_date
      ORDER BY run_date DESC
      LIMIT $2`,
    [siteId, limit]
  );
  return rows.reverse();
}

// Real mention-rate rolled up to calendar month, for a given date range —
// the read path for external monthly-cadence consumers (Data Analyst Agent
// MCP tool). Distinct from getMentionRateHistory above (per real run_date,
// most-recent-N) since a monthly series needs one point per month, not one
// per check.
export async function getMonthlyMentionRate(siteId, start, end) {
  const { rows } = await query(
    `SELECT to_char(date_trunc('month', run_date), 'YYYY-MM-DD') AS month,
            COUNT(*) FILTER (WHERE ${COUNTED_MENTION})::int AS mentioned_count,
            COUNT(*)::int AS total_count,
            ROUND((COUNT(*) FILTER (WHERE ${COUNTED_MENTION}) * 100.0 / COUNT(*))::numeric, 2)::float8 AS visibility_pct
       FROM ai_prompt_runs
      WHERE site_id = $1 AND run_date BETWEEN $2 AND $3
      GROUP BY date_trunc('month', run_date)
      ORDER BY 1 ASC`,
    [siteId, start, end]
  );
  return rows;
}

// Real mention-rate rolled up to calendar week (Monday-start, to match the
// bucketing every other weekly-cadence metric in this codebase already uses),
// for a given date range — the weekly-cadence equivalent of
// getMonthlyMentionRate above. Added because the underlying ai_prompt_runs
// data was never actually monthly-only: this site has real runs on 18
// distinct dates across less than a month (see the MCP tool's docstring),
// which is enough dates to bucket by week; getMonthlyMentionRate simply never
// offered anything finer than a month. Both functions now coexist — nothing
// that already depends on the monthly rollup changes.
export async function getWeeklyMentionRate(siteId, start, end) {
  const { rows } = await query(
    `SELECT to_char(date_trunc('week', run_date), 'YYYY-MM-DD') AS week,
            COUNT(*) FILTER (WHERE ${COUNTED_MENTION})::int AS mentioned_count,
            COUNT(*)::int AS total_count,
            ROUND((COUNT(*) FILTER (WHERE ${COUNTED_MENTION}) * 100.0 / COUNT(*))::numeric, 2)::float8 AS visibility_pct
       FROM ai_prompt_runs
      WHERE site_id = $1 AND run_date BETWEEN $2 AND $3
      GROUP BY date_trunc('week', run_date)
      ORDER BY 1 ASC`,
    [siteId, start, end]
  );
  return rows;
}

// Real competitor mention counts aggregated across all runs in a given
// real date window — used to compare "this run" vs "last real check" so a
// finding like "Competitor X now appears more often" is a genuine
// before/after comparison, not a single-run snapshot presented as a trend.
// Also returns `ourMentions`/`totalProbes` from the SAME window/query — the
// denominator "Share of AI Voice"/"Competitor Citation Gap" (facts in
// ai-recommendation.js) need, so the caller never has to run a second query
// against the same table to get its own side of the comparison.
export async function getCompetitorMentionCounts(siteId, sinceDate, beforeDate) {
  const { rows } = await query(
    `SELECT mentioned, competitors_mentioned
       FROM ai_prompt_runs
      WHERE site_id = $1 AND run_date >= $2 AND run_date < $3`,
    [siteId, sinceDate, beforeDate]
  );
  const competitorCounts = new Map();
  let ourMentions = 0;
  for (const row of rows) {
    if (row.mentioned) ourMentions++;
    for (const name of (row.competitors_mentioned || [])) {
      competitorCounts.set(name, (competitorCounts.get(name) || 0) + 1);
    }
  }
  return { ourMentions, totalProbes: rows.length, competitorCounts };
}

// ── AI visibility page (migration 205) ──────────────────────────────────────

// Every active prompt with its most recent runs (all providers), for the page's
// seen / missing lists. Two queries rather than a lateral join so the run cap is
// applied in JS where the "last N distinct check dates" rule lives (see
// agents/lib/ai-visibility-board.js).
export async function listPromptsWithRuns(siteId, { sinceDays = 200 } = {}) {
  const prompts = await listActivePrompts(siteId);
  if (!prompts.length) return { prompts, runs: [] };
  const { rows: runs } = await query(
    `SELECT prompt_id, provider, mentioned, approximate_position, competitors_mentioned, run_date, created_at
       FROM ai_prompt_runs
      WHERE site_id = $1 AND prompt_id = ANY($2) AND run_date >= (now() - ($3 || ' days')::interval)::date
      ORDER BY run_date DESC, created_at DESC`,
    [siteId, prompts.map((p) => p.id), String(sinceDays)]
  );
  return { prompts, runs };
}

// Marks prompts as "ship this". Only active prompts of this site that have not already
// got a draft; returns the rows that were actually marked.
export async function requestPromptShip(siteId, promptIds) {
  if (!promptIds.length) return [];
  const { rows } = await query(
    `UPDATE ai_tracked_prompts
        SET ship_requested_at = COALESCE(ship_requested_at, now()), ship_error = NULL
      WHERE site_id = $1 AND id = ANY($2) AND active = true AND ship_draft_id IS NULL
      RETURNING *`,
    [siteId, promptIds]
  );
  return rows;
}

// Takes a prompt off the daily queue once it has become an open blog recommendation (the recommendation, not a draft, is what ships it).
export async function clearPromptShipRequest(siteId, promptId) {
  await query('UPDATE ai_tracked_prompts SET ship_requested_at = NULL, ship_error = NULL WHERE site_id = $1 AND id = $2', [siteId, promptId]);
}

// Prompt ids that already have a recommendation (open, shipped, dismissed): never queued a second time. A 'superseded' one was closed unwritten (460 by the topic-key re-check fault), so it may be queued again.
export async function listPromptIdsWithRecommendation(siteId) {
  const { rows } = await query(
    `SELECT DISTINCT substring(f from 'ai-visibility:prompt:([0-9]+)')::int AS id
       FROM recommendations r, unnest(r.finding_ids) AS f
      WHERE r.site_id = $1 AND f LIKE 'ai-visibility:prompt:%' AND r.status <> 'superseded'`, [siteId]);
  return new Set(rows.map((r) => r.id));
}

// Open AI-visibility prompt blogs only: prompts have their own lane and day, so the keyword and trend blogs waiting for a blog day must not hold them back.
export async function countOpenPromptRecommendations(siteId) {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM recommendations r
      WHERE r.site_id = $1 AND r.recommendation_type IN ('blog-outline', 'landing-page') AND r.status = 'open'
        AND EXISTS (SELECT 1 FROM unnest(r.finding_ids) f WHERE f LIKE 'ai-visibility:prompt:%')`, [siteId]);
  return rows[0]?.n || 0;
}

/** Every topic this project has a landing page for, open, drafted or published. */
export async function listLandingTopics(siteId) {
  const { rows } = await query(
    `SELECT params->>'topic' AS t FROM recommendations WHERE site_id = $1 AND recommendation_type = 'landing-page' AND status = 'open'
      UNION SELECT input->>'topic' FROM drafts WHERE site_id = $1 AND action_type = 'landing-page' AND status NOT IN ('abandoned', 'rejected') AND rolled_back_at IS NULL`, [siteId]);
  return rows.map((r) => r.t).filter(Boolean);
}

export async function setPromptDraft(siteId, promptId, draftId) {
  await query(
    `UPDATE ai_tracked_prompts SET ship_draft_id = $3, ship_error = NULL WHERE site_id = $1 AND id = $2`,
    [siteId, promptId, draftId]
  );
}

export async function setPromptShipError(siteId, promptId, message) {
  await query(
    `UPDATE ai_tracked_prompts SET ship_error = $3 WHERE site_id = $1 AND id = $2`,
    [siteId, promptId, String(message || '').slice(0, 300)]
  );
}

// Prompts someone asked to ship that the daily run has not turned into a draft yet.
export async function listPromptsAwaitingShip(siteId, limit = 10) {
  const { rows } = await query(
    `SELECT * FROM ai_tracked_prompts
      WHERE site_id = $1 AND active = true AND ship_requested_at IS NOT NULL AND ship_draft_id IS NULL
      -- A prompt that failed to draft goes behind every fresh one: ten stuck prompts must never take all of a day's slots and stop new ones shipping.
      ORDER BY (ship_error IS NOT NULL) ASC, ship_requested_at ASC LIMIT $2`,
    [siteId, limit]
  );
  return rows;
}

// A blog-outline draft already covering this exact topic (the "Cover this topic" finding
// from the ai-recommendation agent may have made one) — so shipping a prompt by hand
// never produces a second post on the same question.
export async function findDraftByTopic(siteId, topic) {
  const { rows } = await query(
    // Only a draft that is still alive: an abandoned one never shipped (its finding has reopened), and a
    // rolled-back one was taken down, so re-linking to either would hand back something dead.
    `SELECT id FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND lower(input->>'topic') = lower($2)
        AND status <> 'abandoned' AND rolled_back_at IS NULL
      ORDER BY id DESC LIMIT 1`,
    [siteId, topic]
  );
  return rows[0]?.id ?? null;
}

export async function countActiveCustomPrompts(siteId) {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM ai_tracked_prompts WHERE site_id = $1 AND source = 'custom' AND active = true`,
    [siteId]
  );
  return rows[0].n;
}

// Blog drafts a person has not dealt with yet (not shipped, not abandoned). The daily run stops queueing new AI-visibility prompts once this many are waiting,
// so automatic drafting never buries the approval queue.
export async function countOpenBlogDrafts(siteId) {
  const { rows } = await query(
    `SELECT count(*)::int AS n FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status IN ('draft', 'edited', 'approved')`,
    [siteId]
  );
  return rows[0]?.n || 0;
}
