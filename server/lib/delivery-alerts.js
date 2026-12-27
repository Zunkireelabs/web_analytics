// ALERTS for the autonomous delivery system: the things that used to fail silently and are now said out loud (and written down).
// Pure decision (evaluateAlerts) so every rule is tested; the database snapshot and the delivery are thin wrappers (runDeliveryAlerts in job.js).
//
// Rules, each from something that really happened or must never happen:
//   missing-record     after the day's close, an active project has NO closed day record (a project must never disappear from a day)
//   preserved          work is safe but its pull request is not open: a person must act if the retry does not succeed
//   unreached          the day closed before this project was reached
//   hung-lock          a job holds its lock for hours (2026-11-25: the startup daily job held its lock 5+ hours and the hourly guard only printed "skipped")
//   merged-by-bot      a pull request was merged by an app account: this system never merges. Critical.
//   merged-unverified  a person merged it days ago and the live page still does not show the change
//   worker-offline     inside the window, the laptop worker was not connected for a long run of ticks
//   in-flight-at-close a project was still shipping when the last close ran (its record says so)
// Every alert has a stable key so it is stated once per day, not every hour.
import { minuteOfDay, SESSION_START_MINUTE, SESSION_CUTOFF_MINUTE, CLOSE_FORCE_AFTER_MIN } from './worker-session.js';

export const SEVERITY = Object.freeze({ CRITICAL: 'critical', HIGH: 'high', WARNING: 'warning' });
export const HUNG_LOCK_HOURS = 3;
export const WORKER_OFFLINE_MIN = 30;

/**
 * @param {object} s  { now, timezone, sites:[{id,name}], cycles:[delivery_cycles rows for today], locks:[{job_key, acquired_at, heartbeat_at, expires_at}],
 *                      mergedByBot:[drafts], mergedUnverified:[drafts], skippedTicks:[{why,count,firstAt,lastAt}] }
 * @returns {{key:string, severity:string, siteId:number|null, message:string}[]}
 */
export function evaluateAlerts({ now = new Date(), timezone = 'Asia/Kathmandu', sites = [], cycles = [], locks = [], mergedByBot = [], mergedUnverified = [], skippedTicks = [], capabilityFindings = [] } = {}) {
  const out = []; const nowMs = new Date(now).getTime(); const minute = minuteOfDay(timezone, now);
  const afterClose = minute >= SESSION_CUTOFF_MINUTE + CLOSE_FORCE_AFTER_MIN;
  const byId = new Map(cycles.map((c) => [c.site_id, c]));
  const name = (id) => sites.find((s) => s.id === id)?.name || `site ${id}`;

  if (afterClose) {
    for (const s of sites) {
      const c = byId.get(s.id);
      if (!c || !c.closed_at) out.push({ key: `missing-record:${s.id}`, severity: SEVERITY.CRITICAL, siteId: s.id, message: `${name(s.id)} has no closed day record after the deadline. A project must never disappear from a day.` });
    }
  }
  for (const c of cycles) {
    if (c.status === 'preserved') out.push({ key: `preserved:${c.site_id}`, severity: SEVERITY.HIGH, siteId: c.site_id, message: `${name(c.site_id)}: the work is safe but its pull request is not open. ${c.blocker || ''} ${c.recovery || ''}`.trim() });
    if (c.status === 'unreached') out.push({ key: `unreached:${c.site_id}`, severity: SEVERITY.WARNING, siteId: c.site_id, message: `${name(c.site_id)} was not reached today. ${c.blocker || ''}`.trim() });
    if (c.stages?.closed?.forced) out.push({ key: `in-flight-at-close:${c.site_id}`, severity: SEVERITY.WARNING, siteId: c.site_id, message: `${name(c.site_id)} was still shipping when the day was closed; check its pull request.` });
  }
  for (const l of locks) {
    const heldMs = nowMs - new Date(l.acquired_at).getTime();
    const expired = l.expires_at && new Date(l.expires_at).getTime() < nowMs;
    if (!expired && heldMs > HUNG_LOCK_HOURS * 3_600_000) out.push({ key: `hung-lock:${l.job_key}`, severity: SEVERITY.WARNING, siteId: null, message: `Job "${l.job_key}" has held its lock for ${Math.round(heldMs / 3_600_000 * 10) / 10} hours.` });
  }
  for (const d of mergedByBot) out.push({ key: `merged-by-bot:${d.site_id}:${d.pr_number}`, severity: SEVERITY.CRITICAL, siteId: d.site_id, message: `${name(d.site_id)} PR #${d.pr_number} was merged by "${d.merged_by}" (${d.merged_by_type}), not a person. This system never merges; find out who or what did.` });
  for (const d of mergedUnverified) out.push({ key: `merged-unverified:${d.site_id}:${d.pr_number}`, severity: SEVERITY.WARNING, siteId: d.site_id, message: `${name(d.site_id)} PR #${d.pr_number} was merged by ${d.merged_by || 'a person'} but the change is not confirmed on the live page.` });
  const inWindow = minute >= SESSION_START_MINUTE && minute < SESSION_CUTOFF_MINUTE;
  const off = skippedTicks.filter((t) => t.why === 'worker-offline').reduce((m, t) => Math.max(m, (new Date(t.lastAt).getTime() - new Date(t.firstAt).getTime()) / 60_000), 0);
  if (inWindow && off >= WORKER_OFFLINE_MIN) out.push({ key: 'worker-offline', severity: SEVERITY.HIGH, siteId: null, message: `The laptop worker has not been connected for ${Math.round(off)} minutes of the working window; no fixes are being written. Open the laptop, and check that Claude Code is signed in (run "claude", then /login).` });
  // Something a project needs is missing (blog target, blog template, front-matter default, discovery input) and has been for at least a day: said out loud,
  // with the repair that is proposed or the thing only a person can decide. Once a day per finding, like every alert here.
  for (const f of capabilityFindings) {
    if (f.severity !== SEVERITY.HIGH && f.severity !== SEVERITY.CRITICAL) continue;
    const ageMs = nowMs - new Date(f.first_seen || f.firstSeen || nowMs).getTime();
    if (ageMs < 86_400_000) continue;
    const siteId = f.site_id ?? f.siteId;
    out.push({ key: `capability:${siteId}:${f.kind}:${f.subject || ''}`, severity: SEVERITY.HIGH, siteId, message: `${f.summary} ${f.blocker ? `Needs a person: ${f.blocker}` : `Proposed repair: ${f.proposal?.action || 'see the finding'}.`}`.trim() });
  }
  return out;
}

/**
 * Alerts for fixes whose re-check found a problem. Pure. `rows` are fix_verifications rows { id, site_id, outcome, attempts, page_url, checked_at, replanned }.
 *   still-present   the change shipped and the live page still shows the problem
 *   unreachable     the page could not be reached after every allowed attempt (a silent final state until now)
 *   unverifiable    nothing checkable was recorded (alerted only when `includeUnverifiable`, which stays off until Phase 1's re-plan has settled:
 *                   the re-planned rows will flip to verified on their own and would only be noise; the few genuine "not live" ones are the point)
 * A row the Phase 1 re-plan touched (`replanned`) is never alerted. Only recent results (7 days). Once a day per row, like every alert here (the key
 * is stamped per day by the caller). Severity is WARNING (logged, not emailed) unless `enforce`, so a new rule runs log-only first.
 */
export function evaluateVerificationAlerts({ rows = [], sites = [], now = new Date(), enforce = false, includeUnverifiable = false, maxUnreachableAttempts = 5 } = {}) {
  const name = (id) => sites.find((s) => s.id === id)?.name || `site ${id}`;
  const severity = enforce ? SEVERITY.HIGH : SEVERITY.WARNING;
  const nowMs = new Date(now).getTime();
  const out = [];
  for (const r of rows) {
    if (r.replanned) continue;
    if (r.checked_at && nowMs - new Date(r.checked_at).getTime() > 7 * 86_400_000) continue;
    const base = { severity, siteId: r.site_id };
    if (r.outcome === 'still-present') out.push({ ...base, key: `verification-still-present:${r.site_id}:${r.id}`, message: `${name(r.site_id)}: a shipped fix is not showing on ${r.page_url} — the re-check still finds the problem.` });
    else if (r.outcome === 'unreachable' && (r.attempts || 0) >= maxUnreachableAttempts) out.push({ ...base, key: `verification-unreachable:${r.site_id}:${r.id}`, message: `${name(r.site_id)}: ${r.page_url} could not be reached after ${r.attempts} re-checks, so the fix is unconfirmed.` });
    else if (r.outcome === 'unverifiable' && includeUnverifiable) out.push({ ...base, key: `verification-unverifiable:${r.site_id}:${r.id}`, message: `${name(r.site_id)}: the fix for ${r.page_url} has nothing checkable, so it cannot be confirmed.` });
  }
  return out;
}

/** Pure. Alerts not yet stated today (`alreadySent` is the set of keys already sent for this day). */
export const newAlerts = (alerts, alreadySent = new Set()) => alerts.filter((a) => !alreadySent.has(a.key));
