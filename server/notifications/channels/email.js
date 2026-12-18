import { createHash } from 'node:crypto';
import { trackedSend } from '../../store/email-deliveries.js';
import { getSiteById } from '../../store/read.js';
import { sendNotificationEmail } from '../../report/email.js';

export const id = 'email';

// `canEmail` is decided ONCE by deliverToAllChannels, before any channel
// (including in-app, which writes the very row that decision would
// otherwise read) does anything for this batch — see that module's comment
// on why the check can't safely live in here. Defaults to true so a direct
// call (a test, or any future caller that doesn't pass it) keeps today's
// behavior instead of silently going mute.
export async function deliver(siteId, events, { canEmail = true } = {}) {
  if (!canEmail) {
    console.log(`[notifications] site ${siteId}: already sent a notification email today — skipping (in-app still recorded).`);
    return;
  }
  const site = await getSiteById(siteId);
  if (!site) return;
  // Recorded in email_deliveries so a FAILED send is retried by the hourly catch-up (the in-app twin of this alert exists either way, which is
  // why a failed email used to count as "sent today"). One batch per project per day: the key is the day plus the batch's own titles.
  const key = `alert:${new Date().toISOString().slice(0, 10)}:${createHash('sha1').update(events.map((e) => `${e.type}|${e.title}`).join('\n')).digest('hex').slice(0, 10)}`;
  await trackedSend({ siteId, kind: 'alert', key, payload: { events }, send: () => sendNotificationEmail(site, events) }).catch((err) =>
    console.error(`[notifications] email delivery failed for site ${siteId}:`, err.message)
  );
}
