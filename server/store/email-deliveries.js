import { query } from '../db.js';
import { operatorDetail } from '../lib/errors.js';
import { isNotificationSuppressed } from '../lib/notification-suppression.js';

// The record of every report/alert email (migration 286). It exists for two reasons:
//   1. a send that FAILED is retried with a growing delay instead of being forgotten (a failed alert email used to be a console.error and,
//      because its in-app twin existed, still counted as "sent today");
//   2. a send that SUCCEEDED is never repeated (the unique key is (project, kind, period)).
// Until the migration is applied the table does not exist: tracking is then skipped (logged once) and the email is sent as it always was.

export const MAX_ATTEMPTS = 5;
const BACKOFF_MINUTES = [15, 60, 240, 720]; // after the 1st, 2nd, 3rd, 4th failure; the 5th abandons

export function nextRetryAt(attempts, now = Date.now()) {
  if (attempts >= MAX_ATTEMPTS) return null; // abandoned
  return new Date(now + BACKOFF_MINUTES[Math.min(attempts, BACKOFF_MINUTES.length) - 1] * 60000);
}

let warned = false;
const missingTable = (err) => {
  if (err?.code !== '42P01') return false;
  if (!warned) { warned = true; console.warn('[email] email_deliveries does not exist yet (migration 286) — sends are not tracked or retried.'); }
  return true;
};

// Runs `send()` and records the outcome. `send` returns true (sent), false (nothing was sent: no recipient, SMTP off) or throws.
// Returns { status: 'sent' | 'skipped' | 'already-sent' | 'untracked', ... }; a throw is recorded as failed and re-thrown.
export async function trackedSend({ siteId, kind, key, payload = null, send, run = query }) {
  if (isNotificationSuppressed(siteId)) {
    await record(run, siteId, kind, key, 'skipped', { skip_reason: 'site-disabled' }).catch(() => {});
    return { status: 'skipped', reason: 'site-disabled' };
  }
  let existing;
  try {
    const { rows } = await run(
      `INSERT INTO email_deliveries (site_id, kind, dedupe_key, status, payload)
       VALUES ($1, $2, $3, 'pending', $4::jsonb)
       ON CONFLICT (COALESCE(site_id, -1), kind, dedupe_key) DO UPDATE SET updated_at = now()
       RETURNING id, status, attempts`,
      [siteId, kind, key, payload ? JSON.stringify(payload) : null]
    );
    existing = rows[0];
  } catch (err) {
    if (missingTable(err)) return { status: 'untracked', sent: await send() };
    throw err;
  }
  if (existing.status === 'sent') return { status: 'already-sent' };
  // Abandoned (MAX_ATTEMPTS failures) is final: without this the daily flow, which asks again every hour, kept re-sending it for ever.
  if (existing.status === 'abandoned') return { status: 'abandoned' };
  try {
    const sent = await send();
    if (sent) { await run(`UPDATE email_deliveries SET status = 'sent', sent_at = now(), updated_at = now(), next_retry_at = NULL, last_error = NULL WHERE id = $1`, [existing.id]); return { status: 'sent' }; }
    await run(`UPDATE email_deliveries SET status = 'skipped', skip_reason = 'not-sent', updated_at = now() WHERE id = $1`, [existing.id]);
    return { status: 'skipped', reason: 'not-sent' };
  } catch (err) {
    const attempts = (existing.attempts || 0) + 1;
    const when = nextRetryAt(attempts);
    await run(
      `UPDATE email_deliveries SET status = $2, attempts = $3, next_retry_at = $4, last_error = $5, updated_at = now() WHERE id = $1`,
      [existing.id, when ? 'failed' : 'abandoned', attempts, when, operatorDetail(err, 500)]
    ).catch(() => {});
    throw err;
  }
}

async function record(run, siteId, kind, key, status, { skip_reason = null } = {}) {
  try {
    await run(
      `INSERT INTO email_deliveries (site_id, kind, dedupe_key, status, skip_reason) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (COALESCE(site_id, -1), kind, dedupe_key) DO UPDATE
         SET status = EXCLUDED.status, skip_reason = EXCLUDED.skip_reason, next_retry_at = NULL, updated_at = now()
         WHERE email_deliveries.status IN ('pending', 'failed')`, // a failed row of a project that is suppressed later must not stay due every hour
      [siteId, kind, key, status, skip_reason]
    );
  } catch (err) { if (!missingTable(err)) throw err; }
}

// Failed sends whose retry time has come. Abandoned and sent rows never come back.
export async function listDueRetries({ now = new Date(), limit = 50, run = query } = {}) {
  try {
    const { rows } = await run(
      `SELECT id, site_id, kind, dedupe_key, attempts, payload FROM email_deliveries
        WHERE status = 'failed' AND next_retry_at <= $1 ORDER BY next_retry_at LIMIT $2`,
      [now, limit]
    );
    return rows;
  } catch (err) { if (missingTable(err)) return []; throw err; }
}
