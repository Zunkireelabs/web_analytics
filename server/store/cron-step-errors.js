import { query } from '../db.js';
import { failureShape } from '../lib/attempt-classification.js';

// One row per scheduled step and error shape (migration 282): how a crashed step becomes visible to the self-repair step.
// Best-effort by design: recording a crash must never become a second crash.

export async function recordStepFailure(step, err, { run = query } = {}) {
  try {
    const message = String(err?.message || err || 'unknown error').slice(0, 500);
    await run(
      `INSERT INTO cron_step_errors (step, shape, message) VALUES ($1, $2, $3)
       ON CONFLICT (step, shape) DO UPDATE SET count = cron_step_errors.count + 1, message = EXCLUDED.message, last_seen = now()`,
      [String(step).slice(0, 120), failureShape(message) || 'unknown', message],
    );
  } catch { /* the log line is already written; a table that is not there yet is not a crash */ }
}

/** Steps that crashed in the last `days` days, most recent first. */
export async function recentStepFailures({ days = 2, run = query } = {}) {
  const { rows } = await run(`SELECT step, message, count, first_seen AS "firstSeen", last_seen AS "lastSeen" FROM cron_step_errors WHERE last_seen > now() - make_interval(days => $1) ORDER BY last_seen DESC LIMIT 50`, [days]);
  return rows;
}
