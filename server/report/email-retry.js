import { listDueRetries, trackedSend } from '../store/email-deliveries.js';

// Re-sends emails whose earlier attempt failed (store/email-deliveries.js decides when). Called from the hourly catch-up. One failing email never
// stops the others, and a project that no longer exists, or is notification-suppressed, is skipped by trackedSend / the lookup.
// `resend` is injected so the test needs no mail server: { daily(site, date), alert(site, events) } each returning true when sent.
export async function retryDueEmails({ resend, getSite, now = new Date(), listDue = listDueRetries, track = trackedSend } = {}) {
  const due = await listDue({ now });
  const out = { tried: 0, sent: 0, failed: 0 };
  for (const row of due) {
    out.tried++;
    try {
      const site = await getSite(row.site_id);
      if (!site) continue;
      const send = row.kind === 'daily' ? () => resend.daily(site, row.dedupe_key.replace(/^daily:/, ''))
        : row.kind === 'alert' ? () => resend.alert(site, row.payload?.events || [])
        : null;
      if (!send) continue;
      const r = await track({ siteId: row.site_id, kind: row.kind, key: row.dedupe_key, send });
      if (r.status === 'sent') out.sent++;
    } catch (err) {
      out.failed++;
      console.error(`[email-retry] ${row.kind} ${row.dedupe_key} for site ${row.site_id} failed again: ${err.message}`);
    }
  }
  return out;
}
