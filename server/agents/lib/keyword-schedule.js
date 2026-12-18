import { growthStageFor, ACCELERATION_DAYS } from '../../lib/growth-stage.js';
import { topicsOnlyFor, topicsAsLandingFor } from './client-topics.js';
import { blogGapDaysFor } from '../../lib/site-policy.js';

// THE KEYWORD SCHEDULE (owner's plan, revised 2026-11-26). One queue and one calendar per project, run by the daily cron
// (job.js runKeywordScheduleForAllSites). A FIXED WEEKLY CALENDAR (owner, 2026-11-27): Saturday the Claude worker gathers keywords and
// blog topics for every client; Sunday the best are put on the site (every second Sunday per project, the first Sunday it has any);
// the 14 days after are tracking; the next ship Sunday evaluates and ships the keywords gathered the day before:
//
//   ship Sunday SHIP the best qualified keywords now (at most KEYWORD_CYCLE_MAX, default 10). A keyword an existing page covers is
//               added to that page; one that needs a page becomes a blog, given a day 3 apart (the project's blog gap).
//   days 1-14   TRACK: each shipped keyword's impressions, clicks and average position are counted from Search Console over the
//               14 days after it went live. Nothing is estimated: no Search Console data in the window = not evaluated yet.
//   day 15      EVALUATE and SHIP: successful keywords are kept (retain); weak ones get a fix (improve: a link from a page that
//               already earns clicks); one that is still weak after its fix is replaced (replace), and the same day's ship step
//               brings in freshly researched keywords. Then the same every 15 days.
//
// Keywords added by hand, and trend-radar topics, join the same queue and take the project's next free blog day.
// Everything here is a recommendation in Action Center; auto-remediation drafts and opens the PR on or after its day, and a
// person still merges it. Strict client isolation: every query below is scoped by site_id.

export const CYCLE_DAYS = 15; // a ship Sunday is at least CYCLE_DAYS - 1 = 14 days after the last one
export const SHIP_WEEKDAY = 0; // Sunday
export const cycleAnchor = (env = process.env) => (/^\d{4}-\d{2}-\d{2}$/.test(env.KEYWORD_CYCLE_ANCHOR || '') ? env.KEYWORD_CYCLE_ANCHOR : '2026-11-29'); // the first ship Sunday; every second Sunday after it is one too
export const GATHER_WEEKDAY = 6; // Saturday: the worker gathers the keywords (and topics) the day before they go on the site
export const weekdayIn = (tz, now = new Date()) => ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })[new Intl.DateTimeFormat('en-US', { timeZone: safeZone(tz), weekday: 'short' }).format(now)];
export const BLOG_GAP_DEFAULT_DAYS = 3;
export const LOW_IMPRESSIONS = 10; // fewer than this in the 14 days after shipping = not (yet) a success
export const GOOD_POSITION = 20;  // average position at or above this (1 is best) counts as ranking, even before clicks arrive
export const CYCLE_MAX_DEFAULT = 10; // new keywords one project ships per cycle; the rest wait for the next one
export const TRACK_DAYS = 14;

const MS_DAY = 86400000;
const dayOnly = (d) => new Date(d).toISOString().slice(0, 10);
const addDays = (iso, n) => dayOnly(new Date(`${iso}T00:00:00Z`).getTime() + n * MS_DAY);

/**
 * Pure. What today is for this project.
 *   ship    no cycle has run yet, or the last one was CYCLE_DAYS or more ago
 *   wait    between cycles (the 14 days of tracking)
 */
// A timezone string that Intl rejects (a typo in sites.timezone) must not stop the whole schedule run: it is read as UTC.
const safeZone = (tz) => { try { new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC' }); return tz || 'UTC'; } catch { return 'UTC'; } };
export function cyclePhase({ growthStartedAt, lastCycleAt, now = new Date(), timezone: tzIn = 'UTC', anchor = cycleAnchor() }) {
  const timezone = safeZone(tzIn);
  const g = growthStageFor(growthStartedAt, now);
  // ONE calendar for every client (owner, 2026-11-27): Saturday gather, Sunday ship, and the ship Sundays are the SAME dates for all projects: the anchor
  // Sunday and every second Sunday after it. A project that has never shipped may also start on any Sunday (a new project joins the next one); no project
  // ships twice on the same day.
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(now);
  const daysFromAnchor = Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${anchor}T00:00:00Z`)) / MS_DAY);
  const sunday = weekdayIn(timezone, now) === SHIP_WEEKDAY;
  const shippedToday = lastCycleAt && new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(new Date(lastCycleAt)) === today;
  const onCalendar = daysFromAnchor >= 0 && daysFromAnchor % (CYCLE_DAYS - 1) === 0;
  // The 14 days after a ship are its tracking window: a project that joined off the calendar must not ship again on the next calendar Sunday if that is
  // less than 14 days after its last ship, or the evaluation runs on a window that has not closed.
  const lastDay = lastCycleAt ? new Intl.DateTimeFormat('en-CA', { timeZone: timezone || 'UTC' }).format(new Date(lastCycleAt)) : null;
  const isCalendarSunday = (fromAnchor) => fromAnchor >= 0 && fromAnchor % (CYCLE_DAYS - 1) === 0;
  // A ship Sunday that was missed (system down) is made up on the Monday (owner, 2026-12-16). A Monday ship counts as its Sunday, or the next calendar Sunday would be 13 days out and skipped.
  const lastFromAnchor = lastDay ? Math.round((Date.parse(`${lastDay}T00:00:00Z`) - Date.parse(`${anchor}T00:00:00Z`)) / MS_DAY) : null;
  const lastSlot = lastDay && isCalendarSunday(lastFromAnchor - 1) ? addDays(lastDay, -1) : lastDay;
  const daysSinceLast = lastSlot ? Math.round((Date.parse(`${today}T00:00:00Z`) - Date.parse(`${lastSlot}T00:00:00Z`)) / MS_DAY) : null;
  // The anchor Sunday itself is the one exception (owner, 2026-11-27): everyone ships on it, even a project that shipped a few days before, so every client joins the same calendar.
  const windowClosed = daysSinceLast === null || daysSinceLast >= CYCLE_DAYS - 1 || daysFromAnchor === 0;
  if (sunday && !shippedToday && windowClosed && (onCalendar || !lastCycleAt)) return { phase: 'ship', day: g.day };
  const missedYesterday = isCalendarSunday(daysFromAnchor - 1) && lastCycleAt && (daysSinceLast >= CYCLE_DAYS || daysFromAnchor === 1) && lastFromAnchor < daysFromAnchor - 1;
  if (missedYesterday) return { phase: 'ship', day: g.day };
  // Days until the next ship Sunday: the next calendar Sunday that is also at least 14 days after the last ship.
  let toNext = daysFromAnchor < 0 ? -daysFromAnchor : (CYCLE_DAYS - 1) - (daysFromAnchor % (CYCLE_DAYS - 1));
  if (daysSinceLast !== null) while (daysSinceLast + toNext < CYCLE_DAYS - 1) toNext += CYCLE_DAYS - 1;
  return { phase: 'wait', day: g.day, daysToNextShip: toNext };
}

/** Pure. Best first (priority, then search volume), then the first ceil(n/2) ship now and the rest are next cycle's. */
const PRIORITY_RANK = { high: 0, medium: 1, low: 2 };
export function orderKeywords(gaps) {
  return [...gaps].sort((a, b) =>
    (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1) ||
    Number(b.search_volume ?? -1) - Number(a.search_volume ?? -1) ||
    Number(a.id) - Number(b.id));
}
export function splitHalf(gaps) {
  const ordered = orderKeywords(gaps);
  const cut = Math.ceil(ordered.length / 2);
  return { now: ordered.slice(0, cut), later: ordered.slice(cut) };
}
/** Pure. The best `max` keywords ship this cycle; the rest wait for the next. (Replaces the old half-split, which would have queued hundreds at once.) */
export function cycleMax(env = process.env) {
  const n = Number(env.KEYWORD_CYCLE_MAX ?? CYCLE_MAX_DEFAULT);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 50) : CYCLE_MAX_DEFAULT;
}
export function splitCycle(gaps, max = cycleMax()) {
  const ordered = orderKeywords(gaps);
  return { now: ordered.slice(0, max), later: ordered.slice(max) };
}

/**
 * Pure. The next `count` free blog days, GAP days apart. A day is free when no blog was published or already booked
 * within GAP days of it. `lastBlogDay` is the latest published OR booked blog day (any source: keyword, trend, manual).
 */
export function nextBlogDays(count, { today, lastBlogDay = null, gapDays = BLOG_GAP_DEFAULT_DAYS }) {
  const gap = Math.max(1, Number(gapDays) || BLOG_GAP_DEFAULT_DAYS);
  const days = [];
  let day = lastBlogDay ? addDays(lastBlogDay, gap) : today;
  if (day < today) day = today;
  for (let i = 0; i < count; i++) { days.push(day); day = addDays(day, gap); }
  return days;
}

/**
 * Pure. A keyword the schedule may publish: relevant to the business AND the coverage check found it open (an opportunity or a market
 * gap: not already covered, not a duplicate, not uncertain), or chosen by a person / the trend radar. It no longer has to be seen in a
 * second weekly pass: that rule is what made a 30-day wait necessary.
 */
export const CHOSEN_SOURCES = new Set(['user_request', 'trend_radar']);
export const OPEN_COVERAGE = new Set(['opportunity', 'market_gap']);
export function isShippableKeyword(gap) {
  if (CHOSEN_SOURCES.has(gap.source)) return true;
  return ['direct', 'supporting'].includes(gap.product_relevance) && OPEN_COVERAGE.has(gap.coverage_status);
}

/** Pure. Which of the three ways a keyword ships (null = not shippable by the schedule, stays in the queue). */
export function shapeForKeyword(eligibility) {
  if (!eligibility || eligibility.requiresFutureInfrastructure) return null;
  if (eligibility.generatorId === 'blog-outline') return 'new_blog';
  if (eligibility.generatorId === 'faq') return 'faq';
  if (eligibility.generatorId === 'expand-content') return 'existing_page';
  // Only a client's own topic on a landing-page site is scheduled as a landing page (createActionCenterRecommendationForGap); its URL comes from the written page,
  // so target_page stays empty and the day-15 check matches it by query (followUpFor falls back to the top page). shortcut: record the URL at merge if follow-ups need it.
  if (eligibility.generatorId === 'landing-page') return 'landing';
  return null; // every other landing page is a bigger commitment: never scheduled, always a person's call (see qualifyAndShipContentGaps)
}

/** Pure. Did a shipped keyword get enough impressions, and what does the follow-up look like. */
export function followUpFor({ shipMode, impressions, topPage, targetPage }) {
  if (impressions >= LOW_IMPRESSIONS) return { action: 'none', note: null };
  const page = targetPage || topPage;
  if (!page) return { action: 'note', note: `Only ${impressions} impression(s) in ${TRACK_DAYS} days and no page of ours has been shown for it yet: check the page is indexed.` };
  return { action: 'internal-links', page, note: `Only ${impressions} impression(s) in ${TRACK_DAYS} days: queued a link to it from a page that already earns clicks.` };
}

/**
 * Pure. The day-15 verdict, from measured Search Console numbers only.
 *   hasData   false = Search Console has no rows near the end of the window: nothing is decided (never judged on missing data)
 *   retain    enough impressions AND (a click, or an average position of GOOD_POSITION or better)
 *   improve   weak, first evaluation: gets a fix, evaluated again CYCLE_DAYS later
 *   replace   still weak after its fix: dropped, and the cycle's ship step brings in researched replacements
 */
export function evaluateKeyword({ impressions, clicks, position, round = 0, hasData = true }) {
  if (!hasData) return { decision: 'pending', note: 'Search Console has no data for the end of the window yet: not evaluated.' };
  const ranking = Number(clicks) > 0 || (position != null && Number(position) <= GOOD_POSITION);
  if (Number(impressions) >= LOW_IMPRESSIONS && ranking) return { decision: 'retain', note: `Kept: ${impressions} impressions, ${clicks} click(s)${position != null ? `, average position ${Number(position).toFixed(1)}` : ''} in ${TRACK_DAYS} days.` };
  if (round >= 1) return { decision: 'replace', note: `Replaced: still weak after its fix (${impressions} impressions, ${clicks} click(s) in ${TRACK_DAYS} days).` };
  return { decision: 'improve', note: null };
}

// ───────────────────────── database side (loaded on first use, so the pure parts above stay importable anywhere) ─────────────────────────
const db = () => import('../../db.js').then((m) => m.query);

export const MAX_BOOKED_AHEAD = 5; // blog days booked at once (about two weeks at a 3-day gap)
const todayIn = (tz, now) => new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);

async function lastBlogDay(query, siteId, tz) {
  // The last blog actually WRITTEN (a draft that was not abandoned). Booked-but-unwritten days are deliberately not counted: counting them
  // meant one booking far in the future (or a stale one) pushed every later blog behind it and left the days before it empty, so a client
  // whose last blog was 6 days ago still had nothing due today.
  const { rows } = await query(
    `SELECT max((created_at AT TIME ZONE $2)::date)::text AS d FROM drafts WHERE site_id = $1 AND action_type = 'blog-outline' AND status <> 'abandoned' AND (finding_id IS NULL OR finding_id NOT LIKE 'ai-visibility:prompt:%')`, [siteId, tz || 'UTC']);
  return rows[0]?.d || null;
}

/**
 * Pure. Lays the open blogs onto days, one gap apart, starting from the last blog written (never in the past). Re-run daily, it keeps the
 * lane compact: today is used when it is free, and a stray far-future day is pulled forward. Order: anything already overdue first, then
 * hand-added, then trend posts, then the rest; within a group the existing day, then id, so running it again changes nothing.
 * Returns { slots: [{ id, day }] for the first `max` blogs, clear: [ids beyond that which hold a stale day] }.
 */
export function planBlogSlots(open, { today, lastWritten = null, gapDays = BLOG_GAP_DEFAULT_DAYS, max = 5, burst = null }) {
  const group = (r) => (r.params?.scheduledFor && r.params.scheduledFor <= today ? -1 : r.params?.clientRequested ? 0 : r.params?.category === 'Insights' ? 1 : 2);
  const ordered = [...open].sort((a, b) => group(a) - group(b) || String(a.params?.scheduledFor || '9999').localeCompare(String(b.params?.scheduledFor || '9999')) || a.id - b.id);
  const chosen = ordered.slice(0, max);
  let days = nextBlogDays(chosen.length, { today, lastBlogDay: lastWritten, gapDays });
  // A one-off burst ({ day, count } from the site's blog config): on that day only, the first `count` blogs are all due today and the rest
  // keep the normal gap after it. Any other day it does nothing, so it cannot turn into a standing five-a-day.
  const n = burst && burst.day === today ? Math.min(Math.max(0, Math.floor(Number(burst.count) || 0)), chosen.length) : 0;
  if (n > 1) days = [...Array(n).fill(today), ...nextBlogDays(chosen.length - n, { today: addDays(today, gapDays), lastBlogDay: today, gapDays })];
  return {
    slots: chosen.map((r, i) => ({ id: r.id, day: days[i] })),
    clear: ordered.slice(max).filter((r) => r.params?.scheduledFor).map((r) => r.id),
  };
}

/**
 * Gives the open blogs (keyword, trend-radar or hand-added) their days, one gap apart, at most MAX_BOOKED_AHEAD ahead (planBlogSlots).
 * Writes params.scheduledFor; the shipping loop holds a blog until that day (ship-pacing.js). Returns how many blogs got a new day.
 */
export async function assignBlogSlots(siteId, site, { now = new Date() } = {}) {
  if (topicsAsLandingFor(site)) return { booked: 0 }; // writes no blogs (client-topics.js retires any that are left)
  const query = await db();
  const tz = site?.timezone || 'UTC';
  const gapDays = blogGapDaysFor(site, BLOG_GAP_DEFAULT_DAYS);
  const { rows: open } = await query(
    `SELECT id, params FROM recommendations WHERE site_id = $1 AND recommendation_type = 'blog-outline' AND status = 'open'
        AND NOT EXISTS (SELECT 1 FROM unnest(finding_ids) f WHERE f LIKE 'ai-visibility:prompt:%') ORDER BY created_at, id`, [siteId]);
  if (!open.length) return { booked: 0 };
  const today = todayIn(tz, now);
  const { slots, clear } = planBlogSlots(open, { today, lastWritten: await lastBlogDay(query, siteId, tz), gapDays, max: MAX_BOOKED_AHEAD, burst: site?.url_file_map?.newContentTargets?.['blog-outline']?.burst || null });
  const current = new Map(open.map((r) => [r.id, r.params?.scheduledFor || null]));
  const changed = slots.filter((s) => current.get(s.id) !== s.day);
  for (const s of changed) {
    await query(`UPDATE recommendations SET params = params || jsonb_build_object('scheduledFor', $2::text) WHERE id = $1 AND site_id = $3`, [s.id, s.day, siteId]);
    await query(`UPDATE keyword_gaps SET scheduled_for = $2 WHERE site_id = $1 AND recommendation_id = $3`, [siteId, s.day, s.id]);
  }
  for (const id of clear) {
    await query(`UPDATE recommendations SET params = params - 'scheduledFor' WHERE id = $1 AND site_id = $2`, [id, siteId]);
    await query(`UPDATE keyword_gaps SET scheduled_for = NULL WHERE site_id = $1 AND recommendation_id = $2`, [siteId, id]);
  }
  return { booked: changed.length, days: slots.map((s) => s.day) };
}

/**
 * A site that turns its client's topics into landing pages (newContentTargets['landing-page'] is a clone-sibling target with topicsAsLandingPages: true, MOBILISE)
 * gets a landing-page recommendation for every client-requested topic instead of a blog. Every other gap and every other site gets {}: unchanged.
 */
export function landingPlanFor(site, gap) {
  return gap?.source === 'user_request' && topicsAsLandingFor(site) ? { plan: 'landing' } : {};
}

/**
 * One project, one day. Always books blog days; on a ship day also queues this cycle's keywords. Never drafts or opens a PR
 * itself: it creates the Action Center items, and the daily shipping run does the rest on the day each one is due.
 */
export async function runKeywordScheduleForSite(siteId, site, { now = new Date(), dryRun = false, deps = {} } = {}) {
  const query = await db();
  const s = site || (await import('../../store/read.js')).getSiteById && await (await import('../../store/read.js')).getSiteById(siteId);
  const { getKeywordGaps, updateKeywordGapStatus } = await import('../../store/data-analyst.js');
  const { createActionCenterRecommendationForGap } = await import('./analyst-seo-mapping.js');
  const create = deps.createRecommendation || createActionCenterRecommendationForGap;
  const phase = cyclePhase({ growthStartedAt: s.growth_started_at, lastCycleAt: s.keyword_cycle_last_at, now, timezone: s.timezone });
  const out = { siteId, ...phase, queued: 0, carried: 0, deferred: 0, booked: 0, merged: 0 };

  // A client's topics document, when it has one, decides what gets written: queue its topics and set aside everything else headed for
  // a blog (client-topics.js). A project without such a document is untouched. A failure here never stops the rest of the schedule.
  // The topic step is AI work, and with the Claude worker doing the AI that happens ONLY in the worker's window (10:30-17:00) and only through the worker, never at another
  // hour (owner, 2026-12-01). The 00:00 UTC run therefore skips it; the first tick of the worker's day runs the whole schedule again (cron.js scheduleFirst) and does it then.
  const aiAllowedNow = deps.aiAllowedNow || (async () => {
    const ws = await import('../../lib/worker-session.js');
    return !ws.deferToWorker() || ws.sessionWindow(ws.workerSessionTimezone(), now).open;
  });
  if (!dryRun && await aiAllowedNow()) {
    try {
      const enforce = deps.enforceClientTopics || (await import('./client-topics.js')).enforceClientTopicsForSite;
      const r = await enforce(siteId, { site: s });
      if (r?.enforced) { out.topics = r; console.log(`[keyword-schedule] site ${siteId} client topics: ${JSON.stringify(r)}`); }
    } catch (err) { console.error(`[keyword-schedule] site ${siteId} client topics skipped:`, err.message); }
  }

  // A topics-only site writes NOTHING new until the old off-topic work has been cleared first: the topics step above must have run (it only runs inside the worker's
  // window) and its judge must have answered. Otherwise a run at another hour, or a judge outage, would queue and book new blogs beside drafts still waiting to be
  // set aside. The next run that does clear carries on; nothing is lost, only delayed.
  if (!dryRun && topicsOnlyFor(s) && !(out.topics?.enforced && out.topics.judged !== false)) {
    out.held = 'client topics not cleared yet';
    console.log(`[keyword-schedule] site ${siteId}: ${out.held}; nothing queued or booked this run`);
    return out;
  }

  const queueOne = async (g, cycle) => {
    try {
      const updated = await updateKeywordGapStatus(siteId, g.id, 'approved');
      const r = await create(siteId, { ...g, ...(updated || {}), _scheduled: true }, { deferDraft: true, ...landingPlanFor(s, g) });
      if (!r?.recommendationId) {
        // Not shippable by the schedule (a landing page, a comparison, a designed page): back to the queue for a person.
        await updateKeywordGapStatus(siteId, g.id, 'pending_review'); out.deferred++;
        return;
      }
      const { rows: [rec] } = await query(`SELECT recommendation_type, params FROM recommendations WHERE id = $1`, [r.recommendationId]);
      const mode = shapeForKeyword({ generatorId: rec?.recommendation_type });
      await query(`UPDATE keyword_gaps SET schedule_batch = $3, ship_mode = $4, target_page = $5, recommendation_id = $6 WHERE site_id = $1 AND id = $2`,
        [siteId, g.id, cycle, mode, rec?.params?.page || null, r.recommendationId]);
      out.queued++;
    } catch (err) {
      console.error(`[keyword-schedule] site ${siteId} keyword "${g.topic}":`, err.message);
    }
  };

  if (phase.phase === 'ship') {
    const cycle = Number(s.keyword_cycle_count || 0) + 1;
    const gaps = (await getKeywordGaps(siteId, 'pending_review')).filter(isShippableKeyword);
    const { rows: assigned } = await query(`SELECT id, schedule_batch FROM keyword_gaps WHERE site_id = $1 AND status = 'pending_review' AND schedule_batch IS NOT NULL`, [siteId]);
    const batchOf = new Map(assigned.map((r) => [r.id, r.schedule_batch]));
    const carry = gaps.filter((g) => batchOf.has(g.id) && batchOf.get(g.id) <= cycle);
    const fresh = gaps.filter((g) => !batchOf.has(g.id));
    const chosenByPerson = fresh.filter((g) => CHOSEN_SOURCES.has(g.source));
    const { now: firstHalf, later } = splitCycle(fresh.filter((g) => !CHOSEN_SOURCES.has(g.source)));
    const toShip = [...carry, ...chosenByPerson, ...firstHalf];
    out.carried = carry.length; out.deferred = later.length;
    if (!dryRun) {
      for (const g of later) await query(`UPDATE keyword_gaps SET schedule_batch = $3 WHERE site_id = $1 AND id = $2`, [siteId, g.id, cycle + 1]);
      // Keywords Google treats as the SAME search (their top-10 results are almost the same pages) get ONE post, not one each: writing
      // both would put two near-identical pages up against each other. Lazy import, like the rest of this file; never blocks the
      // schedule (any failure queues everything exactly as before). See keyword-serp-merge.js for the rules, KEYWORD_SERP_MERGE=off to skip.
      let queueList = toShip;
      try {
        const { planSerpMerges, serpMergeEnabled } = deps.serpMerge || await import('./keyword-serp-merge.js');
        if (serpMergeEnabled() && toShip.length > 1) {
          const plan = await planSerpMerges({ siteId, site: s, keywords: toShip, chosenSources: CHOSEN_SOURCES });
          for (const m of plan.merges) {
            await updateKeywordGapStatus(siteId, m.keywordId, 'rejected');
            await query(`UPDATE keyword_gaps SET followup_note = $3 WHERE site_id = $1 AND id = $2`, [siteId, m.keywordId, m.note]);
          }
          const gone = new Set(plan.merges.map((m) => m.keywordId));
          queueList = toShip.filter((g) => !gone.has(g.id));
          out.merged = plan.merges.length;
        }
      } catch (err) { console.error(`[keyword-schedule] site ${siteId} SERP merge skipped:`, err.message); }
      for (const g of queueList) await queueOne(g, cycle);
      await query(`UPDATE sites SET keyword_cycle_count = $2, keyword_cycle_last_at = $3 WHERE id = $1`, [siteId, cycle, now]);
    } else out.queued = toShip.length;
  }

  // Keywords a person typed in (or trend-radar topics) never wait for a ship day: any day they are queued, and the blog lane
  // gives each one its day, so one added four days early still ships on the next blog day.
  if (!dryRun && phase.phase !== 'ship') {
    const chosen = (await getKeywordGaps(siteId, 'pending_review')).filter((g) => isShippableKeyword(g) && CHOSEN_SOURCES.has(g.source) && !g.recommendation_id);
    for (const g of chosen) await queueOne(g, Number(s.keyword_cycle_count || 0));
  }

  if (!dryRun) out.booked = (await assignBlogSlots(siteId, s, { now })).booked;
  return out;
}

/**
 * Counts each shipped keyword's impressions, clicks and average position over the TRACK_DAYS after it went live (Search Console rows only),
 * then decides (evaluateKeyword): retain, improve (queue a link to its page) or, after one fix, replace. Nothing here calls a model, and a
 * keyword whose window has no Search Console data near its end is left for the next day rather than judged on nothing.
 * Round 0 is measured from the day it shipped; a keyword that was 'improve'd is measured again from the day of its fix.
 */
export async function measureKeywordImpressions(siteId, { now = new Date() } = {}) {
  const query = await db();
  // When did it go live: the merge of the draft made for its recommendation.
  await query(
    `UPDATE keyword_gaps g SET shipped_at = d.at
       FROM (SELECT r.id AS rid, min(dr.implemented_at) AS at FROM recommendations r
               JOIN drafts dr ON dr.site_id = r.site_id AND dr.finding_id = ANY(r.finding_ids) AND dr.status = 'implemented'
              WHERE r.site_id = $1 GROUP BY r.id) d
      WHERE g.site_id = $1 AND g.recommendation_id = d.rid AND g.shipped_at IS NULL AND d.at IS NOT NULL`, [siteId]);
  const { rows: due } = await query(
    `SELECT id, topic, ship_mode, target_page, shipped_at, evaluation_round, evaluated_at,
            CASE WHEN evaluation_round = 0 THEN shipped_at ELSE evaluated_at END AS window_start
       FROM keyword_gaps
      WHERE site_id = $1 AND shipped_at IS NOT NULL
        AND ((evaluation_round = 0 AND impressions_measured_at IS NULL) OR evaluation = 'improve')
        AND (CASE WHEN evaluation_round = 0 THEN shipped_at ELSE evaluated_at END) <= $2::timestamptz - ($3 || ' days')::interval`,
    [siteId, now, String(TRACK_DAYS)]);
  const out = { measured: 0, weak: 0, followUps: 0, retained: 0, replaced: 0, notReady: 0 };
  if (!due.length) return out;
  const { pickLinkSource } = await import('./zero-impression-pages.js');
  const { insertRecommendation } = await import('../../store/recommendations.js');
  const since = new Date(now.getTime() - 90 * MS_DAY).toISOString().slice(0, 10);
  const { rows: sources } = await query(
    `SELECT page, SUM(clicks)::int AS clicks FROM gsc_query_page WHERE site_id = $1 AND date >= $2 GROUP BY page ORDER BY 2 DESC LIMIT 50`, [siteId, since]);
  const { rows: open } = await query(`SELECT page FROM recommendations WHERE site_id = $1 AND recommendation_type = 'internal-links' AND status = 'open'`, [siteId]);
  const busy = new Set(open.map((r) => r.page));

  for (const g of due) {
    const from = dayOnly(g.window_start); const to = addDays(from, TRACK_DAYS);
    // Search Console reports a couple of days late: only judge a window once rows exist from its last 4 days.
    const { rows: [{ fresh }] } = await query(`SELECT count(*)::int AS fresh FROM gsc_query_page WHERE site_id = $1 AND date BETWEEN $2::date AND $3::date`, [siteId, addDays(to, -4), to]);
    const { rows: pages } = await query(
      `SELECT page, SUM(impressions)::int AS impressions, SUM(clicks)::int AS clicks,
              CASE WHEN SUM(impressions) > 0 THEN SUM(position * impressions) / SUM(impressions) END AS position
         FROM gsc_query_page
        WHERE site_id = $1 AND date BETWEEN $2::date AND $3::date AND lower(query) LIKE '%' || lower($4) || '%'
        GROUP BY page ORDER BY 2 DESC`, [siteId, from, to, g.topic]);
    const impressions = pages.reduce((n, p) => n + Number(p.impressions || 0), 0);
    const clicks = pages.reduce((n, p) => n + Number(p.clicks || 0), 0);
    const position = impressions > 0 ? pages.reduce((n, p) => n + Number(p.position || 0) * Number(p.impressions || 0), 0) / impressions : null;
    const verdict = evaluateKeyword({ impressions, clicks, position, round: Number(g.evaluation_round || 0), hasData: fresh > 0 });
    if (verdict.decision === 'pending') { out.notReady++; continue; }

    let followId = null; let note = verdict.note;
    if (verdict.decision === 'improve') {
      const fu = followUpFor({ shipMode: g.ship_mode, impressions, topPage: pages[0]?.page || null, targetPage: g.target_page });
      note = fu.note;
      if (fu.action === 'internal-links') {
        const source = pickLinkSource(fu.page, sources, busy);
        if (source) {
          busy.add(source);
          const rec = await insertRecommendation(siteId, {
            page: source, recommendationType: 'internal-links',
            issue: `Keyword "${g.topic}" got few impressions after it shipped`,
            reason: fu.note, params: { page: source, mustLinkTo: fu.page, measurePage: fu.page },
            findingId: `keyword-schedule:${g.id}:links`, detectingAgent: 'keyword-schedule', priority: 'medium', riskTier: 'safe',
          }).catch((err) => { console.error('[keyword-schedule] follow-up failed:', err.message); return null; });
          followId = rec?.id ?? null; if (followId) out.followUps++;
        }
      }
    }
    await query(
      `UPDATE keyword_gaps SET impressions_14d = $2, clicks_14d = $3, position_14d = $4, evaluation = $5, evaluation_round = evaluation_round + 1,
              evaluated_at = $6::timestamptz, impressions_measured_at = now(), followup_recommendation_id = COALESCE($7, followup_recommendation_id), followup_note = $8,
              status = CASE WHEN $5 = 'replace' THEN 'dismissed' ELSE status END -- retire it: a dismissed topic is never re-discovered (saveKeywordGaps), so the replacement is a different keyword
        WHERE id = $1 AND site_id = $9`,
      [g.id, impressions, clicks, position == null ? null : Number(position.toFixed(2)), verdict.decision, now, followId, note, siteId]);
    out.measured++;
    if (verdict.decision === 'retain') out.retained++;
    else if (verdict.decision === 'replace') out.replaced++;
    else out.weak++;
  }
  return out;
}
