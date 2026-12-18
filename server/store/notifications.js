import { query } from '../db.js';
import { isNotificationSuppressed } from '../lib/notification-suppression.js';

export async function saveNotification(siteId, { type, severity, title, body, findingIds = [] }) {
  if (isNotificationSuppressed(siteId)) return; // e.g. MOBILISE: no in-app notification either
  await query(
    `INSERT INTO notifications (site_id, type, severity, title, body, finding_ids)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [siteId, type, severity, title, body, findingIds]
  );
}

// draft_id: the most recent real draft already generated for any of this
// notification's finding_ids, if one exists — lets the frontend send a
// click straight to "where the agent decided how to fix it" (Action
// Center, that draft opened) instead of just highlighting the finding.
// Not every finding has a draft (some are structural-only, no generator),
// so this is null for those — the frontend falls back to today's
// highlight-on-Command-Center behavior in that case.
export async function listNotifications(siteId, limit = 30) {
  const { rows } = await query(
    `SELECT n.id, n.type, n.severity, n.title, n.body, n.finding_ids, n.read_at, n.created_at,
            d.id AS draft_id
       FROM notifications n
       LEFT JOIN LATERAL (
         SELECT id FROM drafts
          WHERE site_id = n.site_id AND finding_id = ANY(n.finding_ids)
          ORDER BY created_at DESC
          LIMIT 1
       ) d ON true
      WHERE n.site_id = $1
      ORDER BY n.created_at DESC LIMIT $2`,
    [siteId, limit]
  );
  return rows;
}

export async function unreadCount(siteId) {
  const { rows } = await query(
    'SELECT COUNT(*)::int AS count FROM notifications WHERE site_id = $1 AND read_at IS NULL',
    [siteId]
  );
  return rows[0]?.count ?? 0;
}

export async function markRead(siteId, id) {
  await query('UPDATE notifications SET read_at = now() WHERE site_id = $1 AND id = $2 AND read_at IS NULL', [siteId, id]);
}

export async function markAllRead(siteId) {
  await query('UPDATE notifications SET read_at = now() WHERE site_id = $1 AND read_at IS NULL', [siteId]);
}

// Cooldown check for event types that can otherwise fire near-daily for the
// same underlying condition (e.g. health-drop) — a real notification of this
// type within the window means "already told them," not "tell them again."
export async function hasRecentNotification(siteId, type, sinceDays) {
  const { rows } = await query(
    `SELECT 1 FROM notifications WHERE site_id = $1 AND type = $2 AND created_at >= now() - ($3 || ' days')::interval LIMIT 1`,
    [siteId, type, sinceDays]
  );
  return rows.length > 0;
}

// The email-spam guard: runDailyAgentAnalysisForSite (job.js) is reachable
// from three places in a single day — the main daily chain, the
// product-vertical chain, and a manual HTTP-triggered re-analysis — and
// each one independently calls detectNotificationEvents/deliverToAllChannels.
// Most event types there (critical-issue, opportunity, competitor-change)
// carry no cooldown at all, and the "new finding" detection just diffs the
// two most recent agent runs — so a second run later the SAME day, diffing
// against the first run's own findings, freely re-emails for whatever
// changed between just those two runs. This is the one gate that gets
// checked BEFORE the email channel fires (not before in-app — the dashboard
// bell should still show every real event; only the inbox shouldn't get hit
// twice), so at most one notification email goes out per site per day
// regardless of how many times the detection pipeline itself runs.
// Same day-scoping idiom as store/drafts.js's countDraftsBySourceToday.
// Bell-only nudges that must never count as "an email notification already went out today" — otherwise a 10:00 approval reminder in the
// bell would silence the day's real alert email.
export const IN_APP_ONLY_TYPES = ['approval-reminder', 'config-audit', 'revert-review'];

export async function hasNotificationToday(siteId, timezone = 'UTC') {
  const { rows } = await query(
    `SELECT 1 FROM notifications
      WHERE site_id = $1
        AND (created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date
        AND NOT (type = ANY($3))
      LIMIT 1`,
    [siteId, timezone, IN_APP_ONLY_TYPES]
  );
  return rows.length > 0;
}

// What the last 24h of failed autonomous-fix attempts said, grouped by reason
// (first 140 chars), most common first. Feeds the staff ship-stall email so it
// names the cause instead of just "0 of 60".
export async function recentFailureCauses(siteId, limit = 5) {
  const { rows } = await query(
    `SELECT left(abandoned_reason, 140) AS reason, count(*)::int AS n
       FROM drafts
      WHERE site_id = $1 AND abandoned_reason IS NOT NULL
        AND abandoned_at >= now() - interval '24 hours'
      GROUP BY 1 ORDER BY n DESC LIMIT $2`,
    [siteId, limit]
  );
  return rows;
}
