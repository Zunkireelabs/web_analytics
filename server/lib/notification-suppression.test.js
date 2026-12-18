import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const resolve = (p) => fileURLToPath(new URL(p, import.meta.url));

const queries = [];
mock.module(resolve('../db.js'), { namedExports: { query: async (...a) => { queries.push(a); return { rows: [] }; }, pool: {} } });

const { isNotificationSuppressed, suppressedSiteIds } = await import('./notification-suppression.js');
const { saveNotification } = await import('../store/notifications.js');
const { sendDailyEmail, sendNotificationEmail } = await import('../report/email.js');

beforeEach(() => { queries.length = 0; delete process.env.NOTIFICATIONS_SUPPRESSED_SITE_IDS; });

describe('isNotificationSuppressed', () => {
  test('MOBILISE (8874) is suppressed by default, by id or by row; others are not', () => {
    assert.equal(isNotificationSuppressed(8874), true);
    assert.equal(isNotificationSuppressed({ id: 8874 }), true);
    assert.equal(isNotificationSuppressed('8874'), true);
    for (const id of [1, 8862, 8864, 8871, 8872, null, undefined]) assert.equal(isNotificationSuppressed(id), false, String(id));
  });
  test('the env list replaces the default; an empty value lifts it', () => {
    assert.deepEqual([...suppressedSiteIds({ NOTIFICATIONS_SUPPRESSED_SITE_IDS: '8874, 8871' })], [8874, 8871]);
    assert.equal(isNotificationSuppressed(8874, { NOTIFICATIONS_SUPPRESSED_SITE_IDS: '' }), false);
    assert.equal(isNotificationSuppressed(8874, { NOTIFICATIONS_SUPPRESSED_SITE_IDS: 'abc' }), false);
  });
});

describe('delivery surfaces for a suppressed project', () => {
  const n = { type: 't', severity: 'high', title: 'x', body: 'y', findingIds: [] };
  test('no in-app notification row is written for 8874, and one is for another project', async () => {
    await saveNotification(8874, n);
    assert.equal(queries.length, 0);
    await saveNotification(8862, n);
    assert.equal(queries.length, 1);
  });
  test('no client email (daily or alert) for 8874 even when a recipient is set', async () => {
    process.env.REPORT_EMAIL_TO = 'ops@example.test';
    assert.equal(await sendDailyEmail({ id: 8874, name: 'M', report_email_to: 'a@example.test' }, '2026-12-14', {}, 'n'), false);
    assert.equal(await sendNotificationEmail({ id: 8874, name: 'M', report_email_to: 'a@example.test' }, [n]), false);
  });
});
