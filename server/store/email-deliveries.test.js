import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { trackedSend, nextRetryAt, listDueRetries, MAX_ATTEMPTS } from './email-deliveries.js';
import { retryDueEmails } from '../report/email-retry.js';

// An in-memory email_deliveries that understands only the statements trackedSend issues.
function fakeDb() {
  const rows = []; let id = 0;
  const run = async (sql, p) => {
    const s = String(sql);
    if (s.includes('INSERT INTO email_deliveries') && s.includes("'pending'")) {
      let r = rows.find((x) => x.site_id === p[0] && x.kind === p[1] && x.dedupe_key === p[2]);
      if (!r) { r = { id: ++id, site_id: p[0], kind: p[1], dedupe_key: p[2], status: 'pending', attempts: 0, payload: p[3] ? JSON.parse(p[3]) : null }; rows.push(r); }
      return { rows: [{ id: r.id, status: r.status, attempts: r.attempts }] };
    }
    if (s.includes('INSERT INTO email_deliveries')) { rows.push({ id: ++id, site_id: p[0], kind: p[1], dedupe_key: p[2], status: p[3], skip_reason: p[4], attempts: 0 }); return { rows: [] }; }
    if (s.includes("SET status = 'sent'")) { Object.assign(rows.find((x) => x.id === p[0]), { status: 'sent' }); return { rows: [] }; }
    if (s.includes("SET status = 'skipped'")) { Object.assign(rows.find((x) => x.id === p[0]), { status: 'skipped' }); return { rows: [] }; }
    if (s.includes('SET status = $2')) { Object.assign(rows.find((x) => x.id === p[0]), { status: p[1], attempts: p[2], next_retry_at: p[3], last_error: p[4] }); return { rows: [] }; }
    if (s.includes("WHERE status = 'failed'")) return { rows: rows.filter((x) => x.status === 'failed' && x.next_retry_at <= p[0]) };
    throw new Error(`unexpected sql: ${s.slice(0, 60)}`);
  };
  return { rows, run };
}

describe('nextRetryAt', () => {
  test('grows with each failure and gives up at the cap', () => {
    const t = 1_000_000;
    assert.equal(nextRetryAt(1, t).getTime() - t, 15 * 60000);
    assert.equal(nextRetryAt(2, t).getTime() - t, 60 * 60000);
    assert.equal(nextRetryAt(4, t).getTime() - t, 720 * 60000);
    assert.equal(nextRetryAt(MAX_ATTEMPTS, t), null);
  });
});

describe('trackedSend', () => {
  test('a failed send is recorded failed with a retry time, and re-thrown', async () => {
    const db = fakeDb();
    await assert.rejects(trackedSend({ siteId: 1, kind: 'daily', key: 'daily:d', run: db.run, send: async () => { throw new Error('smtp down'); } }), /smtp down/);
    assert.equal(db.rows[0].status, 'failed'); assert.equal(db.rows[0].attempts, 1); assert.ok(db.rows[0].next_retry_at > new Date());
  });
  test('a failed send never counts as sent; the retry sends it and a sent one is never repeated', async () => {
    const db = fakeDb(); let calls = 0;
    await trackedSend({ siteId: 1, kind: 'daily', key: 'k', run: db.run, send: async () => { calls++; throw new Error('x'); } }).catch(() => {});
    assert.equal((await trackedSend({ siteId: 1, kind: 'daily', key: 'k', run: db.run, send: async () => { calls++; return true; } })).status, 'sent');
    assert.equal((await trackedSend({ siteId: 1, kind: 'daily', key: 'k', run: db.run, send: async () => { calls++; return true; } })).status, 'already-sent');
    assert.equal(calls, 2);
  });
  test('five failures abandon the email', async () => {
    const db = fakeDb();
    for (let i = 0; i < MAX_ATTEMPTS; i++) await trackedSend({ siteId: 1, kind: 'alert', key: 'k', run: db.run, send: async () => { throw new Error('x'); } }).catch(() => {});
    assert.equal(db.rows[0].status, 'abandoned');
  });
  test('an abandoned email is final: asking again (the daily flow does, hourly) never sends it', async () => {
    const db = fakeDb(); let calls = 0;
    for (let i = 0; i < MAX_ATTEMPTS; i++) await trackedSend({ siteId: 1, kind: 'alert', key: 'k', run: db.run, send: async () => { calls++; throw new Error('x'); } }).catch(() => {});
    const r = await trackedSend({ siteId: 1, kind: 'alert', key: 'k', run: db.run, send: async () => { calls++; return true; } });
    assert.equal(r.status, 'abandoned'); assert.equal(calls, MAX_ATTEMPTS);
  });
  test('nothing sent (no recipient) is skipped, not failed', async () => {
    const db = fakeDb();
    assert.equal((await trackedSend({ siteId: 1, kind: 'daily', key: 'k', run: db.run, send: async () => false })).status, 'skipped');
  });
  test('a suppressed project is skipped without ever calling send', async () => {
    const db = fakeDb(); let called = false;
    const r = await trackedSend({ siteId: 8874, kind: 'daily', key: 'k', run: db.run, send: async () => { called = true; return true; } });
    assert.equal(r.status, 'skipped'); assert.equal(r.reason, 'site-disabled'); assert.equal(called, false);
  });
  test('before the migration (no table) it still sends, untracked', async () => {
    const run = async () => { throw Object.assign(new Error('no table'), { code: '42P01' }); };
    const r = await trackedSend({ siteId: 1, kind: 'daily', key: 'k', run, send: async () => true });
    assert.deepEqual(r, { status: 'untracked', sent: true });
    assert.deepEqual(await listDueRetries({ run }), []);
  });
});

describe('retryDueEmails', () => {
  test('re-sends a due alert from its stored payload, and one failure does not stop the next', async () => {
    const sent = [];
    const due = [
      { site_id: 1, kind: 'alert', dedupe_key: 'a', payload: { events: [{ title: 'x' }] } },
      { site_id: 2, kind: 'daily', dedupe_key: 'daily:2026-12-10' },
      { site_id: 3, kind: 'daily', dedupe_key: 'daily:2026-12-11' },
    ];
    const r = await retryDueEmails({
      listDue: async () => due,
      getSite: async (id) => ({ id }),
      track: async ({ send }) => ({ status: (await send()) ? 'sent' : 'skipped' }),
      resend: {
        alert: async (site, ev) => { sent.push(['alert', site.id, ev.length]); return true; },
        daily: async (site, date) => { if (site.id === 2) throw new Error('boom'); sent.push(['daily', site.id, date]); return true; },
      },
    });
    assert.deepEqual(sent, [['alert', 1, 1], ['daily', 3, '2026-12-11']]);
    assert.deepEqual(r, { tried: 3, sent: 2, failed: 1 });
  });
});
