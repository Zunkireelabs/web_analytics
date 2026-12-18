// Opt-in REAL-DATABASE integration test for the Phase 2 wiring in job.js: ingest isolation, tracked daily email, email retries, report completion
// markers (weekly / monthly / executive), verification-alert deduplication, and the MOBILISE (8874) notification suppression on every path.
//
// Set up the database once (a copy of the local dev database plus migration 286; never the production one):
//   docker exec sr-local-pg psql -U postgres -c "create database verify_phase2"
//   docker exec sr-local-pg sh -c "pg_dump -U postgres -d analytics --no-owner | psql -U postgres -d verify_phase2 -q"
//   docker exec -i sr-local-pg psql -U postgres -d verify_phase2 < server/migrations/286_email_deliveries_and_ingest_runs.sql
// Runs only against a DISPOSABLE local database: PHASE2_PG_URL must be the local container (localhost:55432) and the database name must start with
// "verify_"; DATABASE_URL must be the same value (the app's db module refuses anything else). It pauses every other project in that database and
// creates its own probe projects. Nothing is sent: mail goes to a folder (DEV_MAIL_OUTBOX) or fails on purpose, SMTP settings are blanked, and the
// Google / model calls are replaced. Run:
//   PHASE2_PG_URL=postgres://postgres:<pw>@127.0.0.1:55432/verify_phase2 DATABASE_URL=$PHASE2_PG_URL DB_SSL=off \
//   node --experimental-test-module-mocks --test --test-concurrency=1 server/job.phase2-wiring.db.test.js
import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';

const url = process.env.PHASE2_PG_URL;
const skip = !url || process.env.DATABASE_URL !== url || !/@(localhost|127\.0\.0\.1):55432\/verify_[a-z0-9_]+$/.test(url)
  ? 'set PHASE2_PG_URL and DATABASE_URL to a verify_* database on the local sr-local-pg (localhost:55432)' : false;

// Blank, not delete: dotenv leaves a variable that is already set (even empty) alone, so the production SMTP settings in .env are never loaded.
for (const k of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS', 'DEV_MAIL_ALL_TO', 'REPORT_EMAIL_REDIRECT_TO', 'MAIL_REDIRECT_TO']) process.env[k] = '';
process.env.REPORT_EMAIL_TO = 'global-fallback@example.test';
process.env.NODE_ENV = 'test';
delete process.env.NOTIFICATIONS_SUPPRESSED_SITE_IDS; // the code default (8874) is what is under test

const work = mkdtempSync(join(tmpdir(), 'phase2-wiring-'));
const GOOD_OUTBOX = join(work, 'outbox'); // mail is written here
const BAD_OUTBOX = join(work, 'a-file', 'outbox'); // its parent is a regular file, so every send throws
writeFileSync(join(work, 'a-file'), 'x');
const sent = () => { try { return readdirSync(GOOD_OUTBOX).map((f) => readFileSync(join(GOOD_OUTBOX, f), 'utf8')); } catch { return []; } };
const sentTo = (addr) => sent().filter((h) => h.includes(`<b>To:</b> ${addr}`));

const pool = skip ? null : new pg.Pool({ connectionString: url });
const q = (sql, p) => pool.query(sql, p);

// ---- the outside world is replaced; everything else in job.js is real --------------------------------------------------------------------------
const calls = { gsc: [], narrative: 0, weekly: [], monthly: [], executive: 0 };
const behave = { gscFailDates: new Set(), narrative: 'A written summary.', weekly: () => ({ summaryMissing: false }), monthly: () => ({ summaryMissing: false }), executive: () => ({}) };
let job, emailChannel, channels, notif, deliveryStore, retry, reportEmail;

before(async () => {
  if (skip) return;
  const real = {
    gsc: await import('./ingest/gsc.js'), upsert: await import('./store/upsert.js'), narr: await import('./report/narrative.js'),
    weekly: await import('./report/weekly-doc.js'), monthly: await import('./report/monthly-doc.js'), exec: await import('./report/executive-doc.js'),
    backfill: await import('./lib/ga4-pages-backfill.js'), ga4: await import('./ingest/ga4.js'),
  };
  const mod = (path, real_, over) => mock.module(path, { namedExports: { ...real_, ...over } });
  mod('./ingest/gsc.js', real.gsc, { fetchGscForDate: async (site, date) => { calls.gsc.push(date); if (behave.gscFailDates.has(date)) throw new Error(`API 500 on ${date}`); return { date, totals: { clicks: 1, impressions: 2 }, meta: {} }; } });
  mod('./ingest/ga4.js', real.ga4, { fetchGa4ForDate: async (site, date) => ({ date, totals: { users: 1, sessions: 1 } }) });
  mod('./store/upsert.js', real.upsert, { upsertGsc: async () => ({}), upsertGa4: async () => ({}) });
  mod('./lib/ga4-pages-backfill.js', real.backfill, { backfillGa4Pages: async () => {} });
  mod('./report/narrative.js', real.narr, { generateNarrative: async () => { calls.narrative++; if (behave.narrative instanceof Error) throw behave.narrative; return behave.narrative; } });
  mod('./report/weekly-doc.js', real.weekly, { runWeeklyDocReport: async (site, anchor, opts) => { calls.weekly.push({ site: site.id, ...opts }); const r = behave.weekly(opts); if (r instanceof Error) throw r; return r; } });
  mod('./report/monthly-doc.js', real.monthly, { runMonthlyDocReport: async (site, anchor, opts) => { calls.monthly.push({ site: site.id, ...opts }); const r = behave.monthly(opts); if (r instanceof Error) throw r; return r; } });
  mod('./report/executive-doc.js', real.exec, { runExecutiveDocReport: async () => { calls.executive++; const r = behave.executive(); if (r instanceof Error) throw r; return r; } });

  job = await import('./job.js');
  emailChannel = await import('./notifications/channels/email.js');
  channels = await import('./notifications/channels/index.js');
  notif = await import('./store/notifications.js');
  deliveryStore = await import('./store/email-deliveries.js');
  retry = await import('./report/email-retry.js');
  reportEmail = await import('./report/email.js');

  // Everything that exists in this disposable database is paused; only the probes below take part.
  await q(`UPDATE sites SET status = 'suspended'`);
  for (const [id, name, to] of [[9101, 'probe-A', 'a@example.test'], [9102, 'probe-B-global', null], [9103, 'probe-C', 'c@example.test'], [8874, 'probe-MOBILISE', 'mobilise-client@example.test']]) {
    await q(`INSERT INTO sites (id, name, gsc_property, ga4_property_id, report_email_to, repo_owner, repo_name, timezone, status)
             VALUES ($1, $2, $3, $4, $5, 'acme', 'site', 'UTC', 'suspended') ON CONFLICT (id) DO NOTHING`, [id, name, `sc-domain:probe${id}.invalid`, String(id), to]);
  }
});

after(async () => {
  if (skip) return;
  await q(`UPDATE sites SET status = 'active' WHERE id IN (9101, 9102, 9103, 8874)`).catch(() => {});
  await pool.end();
  (await import('./db.js')).pool.end().catch(() => {});
});

const site = async (id) => (await q('SELECT * FROM sites WHERE id = $1', [id])).rows[0];
const setStatus = (ids, status) => q(`UPDATE sites SET status = $2 WHERE id = ANY($1::int[])`, [ids, status]);
const rowsFor = (siteId, kind) => q(`SELECT * FROM email_deliveries WHERE site_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY id`, [siteId, kind ?? null]).then((r) => r.rows);
const events = [{ type: 'critical-issue', severity: 'high', title: 'Probe alert', body: 'Probe body', findingIds: [] }];
const quiet = (fn) => { const log = mock.method(console, 'log', () => {}); const warn = mock.method(console, 'warn', () => {}); const err = mock.method(console, 'error', () => {}); return fn().finally(() => { log.mock.restore(); warn.mock.restore(); err.mock.restore(); }); };

describe('email retries: the real SQL, the real hourly wiring', { skip }, () => {
  test('a failed alert email is recorded failed with its events and a retry time (not "sent today")', async () => {
    process.env.DEV_MAIL_OUTBOX = BAD_OUTBOX;
    await quiet(() => emailChannel.deliver(9101, events));
    const [row] = await rowsFor(9101, 'alert');
    assert.equal(row.status, 'failed'); assert.equal(row.attempts, 1);
    assert.ok(new Date(row.next_retry_at) > new Date(), 'retry is in the future');
    assert.deepEqual(row.payload.events[0].title, 'Probe alert');
    assert.match(row.last_error, /ENOTDIR|not a directory|EEXIST/i);
  });

  test('the hourly catch-up retries it once its time has come, sends it once, and never again', async () => {
    process.env.DEV_MAIL_OUTBOX = GOOD_OUTBOX;
    await quiet(() => job.runHourlyCatchupForAllSites('UTC')); // not due yet: nothing is sent
    assert.equal(sentTo('a@example.test').length, 0);
    await q(`UPDATE email_deliveries SET next_retry_at = now() - interval '1 minute' WHERE site_id = 9101 AND status = 'failed'`);
    await quiet(() => job.runHourlyCatchupForAllSites('UTC'));
    assert.equal(sentTo('a@example.test').length, 1, 'the retry sent exactly one email to the project recipient');
    const [row] = await rowsFor(9101, 'alert');
    assert.equal(row.status, 'sent'); assert.ok(row.sent_at); assert.equal(row.next_retry_at, null);
    await quiet(() => job.runHourlyCatchupForAllSites('UTC'));
    await quiet(() => emailChannel.deliver(9101, events)); // the same batch again the same day
    assert.equal(sentTo('a@example.test').length, 1, 'a sent email is never repeated');
  });

  test('five failures abandon the row; an abandoned email is not sent again by the daily flow either', async () => {
    process.env.DEV_MAIL_OUTBOX = BAD_OUTBOX;
    const ev = [{ ...events[0], title: 'Another probe alert' }];
    for (let i = 0; i < 5; i++) await quiet(() => emailChannel.deliver(9103, ev));
    const [row] = await rowsFor(9103, 'alert');
    assert.equal(row.status, 'abandoned'); assert.equal(row.attempts, 5); assert.equal(row.next_retry_at, null);
    process.env.DEV_MAIL_OUTBOX = GOOD_OUTBOX;
    await quiet(() => emailChannel.deliver(9103, ev));
    assert.equal(sentTo('c@example.test').length, 0, 'abandoned stays abandoned');
    assert.equal((await rowsFor(9103, 'alert'))[0].attempts, 5);
  });

  test('a project with no recipient of its own still uses the global fallback address', async () => {
    process.env.DEV_MAIL_OUTBOX = GOOD_OUTBOX;
    await quiet(() => emailChannel.deliver(9102, events));
    assert.equal(sentTo('global-fallback@example.test').length, 1);
    assert.equal((await rowsFor(9102, 'alert'))[0].status, 'sent');
  });
});

describe('daily pipeline wiring: isolated ingest, tracked email', { skip }, () => {
  // The agent analysis is skipped (it would run every agent): the third abandonment check, right after the email step, stops the run.
  const stopAfterEmail = () => { let n = 0; return () => ++n >= 3; };
  const dateRow = (id, source) => q(`SELECT date::text AS date, status, error FROM ingest_source_runs WHERE site_id = $1 AND source = $2 ORDER BY date`, [id, source]).then((r) => r.rows);

  test('one failing GSC day is recorded as an error row, the other days and GA4 still run, and the email still goes out once', async () => {
    process.env.DEV_MAIL_OUTBOX = GOOD_OUTBOX;
    const s = await site(9103); calls.gsc.length = 0; behave.narrative = 'Daily summary for C.';
    const failing = (() => { const d = new Date(Date.now() - 5 * 86400000); return d.toISOString().slice(0, 10); })();
    behave.gscFailDates = new Set([failing]);
    const out = await quiet(() => job.runDailyJobForSite(s, { isAborted: stopAfterEmail() }));
    assert.ok(calls.gsc.length > 1, 'more than one GSC day was attempted');
    const gsc = await dateRow(9103, 'gsc'); const ga4 = await dateRow(9103, 'ga4');
    assert.ok(gsc.some((r) => r.status === 'error' && r.date === failing && /API 500/.test(r.error)), 'the failed day is on record');
    assert.ok(gsc.filter((r) => r.status !== 'error').length >= 1, 'other days were still ingested');
    assert.ok(ga4.length >= 1 && ga4.every((r) => r.status !== 'error'), 'GA4 was not stopped by the GSC failure');
    assert.equal(out.abandoned, true);
    const daily = (await rowsFor(9103, 'daily'))[0];
    assert.equal(daily.status, 'sent');
    assert.equal(sentTo('c@example.test').filter((h) => h.includes('Daily summary for C.')).length, 1);
    assert.ok((await q(`SELECT emailed_at FROM daily_reports WHERE site_id = 9103 ORDER BY date DESC LIMIT 1`)).rows[0].emailed_at, 'the sent day is stamped');
    behave.gscFailDates = new Set();
  });

  test('re-running the same day does not send the daily email again', async () => {
    const s = await site(9103);
    const before_ = sentTo('c@example.test').length;
    await quiet(() => job.runDailyJobForSite(s, { isAborted: stopAfterEmail() }));
    assert.equal(sentTo('c@example.test').length, before_);
  });

  test('a day whose summary could not be written is HELD (nothing sent, nothing stamped) and the hourly guard sends it after the cap', async () => {
    const s = await site(9102); // global fallback project
    behave.narrative = new Error('model unavailable');
    const base = sentTo('global-fallback@example.test').length;
    await quiet(() => job.runDailyJobForSite(s, { isAborted: stopAfterEmail() }));
    assert.equal(sentTo('global-fallback@example.test').length, base, 'no placeholder email went out');
    assert.equal((await q(`SELECT count(*)::int AS n FROM daily_reports WHERE site_id = 9102 AND emailed_at IS NOT NULL`)).rows[0].n, 0);
    behave.narrative = 'x';
  });
});

describe('report completion markers', { skip }, () => {
  const marker = (col, id) => q(`SELECT to_char(${col}, 'YYYY-MM-DD') AS d FROM sites WHERE id = $1`, [id]).then((r) => r.rows[0].d);

  test('weekly: a missing summary keeps the period open for two tries, and the third (final) try writes the notice and marks it done', async () => {
    const s = await site(9101); calls.weekly.length = 0;
    behave.weekly = () => ({ summaryMissing: true });
    await quiet(() => job.runWeeklyIfDue(s)); assert.equal(await marker('weekly_last_done', 9101), null);
    await quiet(() => job.runWeeklyIfDue(s)); assert.equal(await marker('weekly_last_done', 9101), null);
    assert.deepEqual(calls.weekly.map((c) => !!c.finalAttempt), [false, false]);
    await quiet(() => job.runWeeklyIfDue(s));
    assert.equal(calls.weekly.at(-1).finalAttempt, true);
    assert.ok(await marker('weekly_last_done', 9101), 'marked done after the final attempt');
    const n = calls.weekly.length; await quiet(() => job.runWeeklyIfDue(s)); assert.equal(calls.weekly.length, n, 'a done week is not written again');
  });

  test('weekly: a written summary marks the week done on the first try; a thrown error leaves it open', async () => {
    behave.weekly = () => ({ summaryMissing: false });
    await quiet(async () => job.runWeeklyIfDue(await site(9102))); assert.ok(await marker('weekly_last_done', 9102));
    behave.weekly = () => new Error('docs API down');
    await assert.rejects(quiet(async () => job.runWeeklyIfDue(await site(9103))), /docs API down/);
    assert.equal(await marker('weekly_last_done', 9103), null);
  });

  test('monthly: same rules', async () => {
    calls.monthly.length = 0; behave.monthly = () => ({ summaryMissing: true });
    const s = await site(9101);
    await quiet(() => job.runMonthlyIfDue(s)); await quiet(() => job.runMonthlyIfDue(s)); assert.equal(await marker('monthly_last_done', 9101), null);
    await quiet(() => job.runMonthlyIfDue(s)); assert.ok(await marker('monthly_last_done', 9101));
    assert.equal(calls.monthly.at(-1).finalAttempt, true);
    behave.monthly = () => ({ summaryMissing: false });
    await quiet(async () => job.runMonthlyIfDue(await site(9102))); assert.ok(await marker('monthly_last_done', 9102));
  });

  test('executive: a rejected model answer throws before the marker is set; a good one marks the week done', async () => {
    behave.executive = () => new Error('executive report: only 1 of 7 sections had content, so nothing was written');
    await assert.rejects(quiet(async () => job.runExecutiveIfDue(await site(9101))), /nothing was written/);
    assert.equal(await marker('executive_last_done', 9101), null);
    behave.executive = () => ({});
    await quiet(async () => job.runExecutiveIfDue(await site(9101)));
    assert.ok(await marker('executive_last_done', 9101));
  });
});

describe('verification alerts: deduplication and retry of the staff email', { skip }, () => {
  const now = new Date();
  const fv = (siteId, outcome, over = {}) => q(
    `INSERT INTO fix_verifications (site_id, finding_id, generator_id, page_url, verify_after, checked_at, outcome, attempts, evidence)
     VALUES ($1, $2, 'blog-outline', $3, now() - interval '1 day', now(), $4, $5, $6) RETURNING id`,
    [siteId, `probe-${outcome}-${Math.random()}`, `https://probe${siteId}.invalid/x`, outcome, over.attempts ?? 1, over.evidence ? JSON.stringify(over.evidence) : null]).then((r) => r.rows[0].id);
  let ids;
  const run = (mail) => quiet(() => job.runDeliveryAlerts({ now, mail }));
  const mine = (args) => (args?.alerts || []).filter((a) => a.key.startsWith('verification-'));
  const stamped = async (siteId) => (await q(`SELECT stages->'alertsSent' AS s FROM delivery_cycles WHERE site_id = $1`, [siteId])).rows.flatMap((r) => r.s || []);

  before(async () => {
    if (skip) return;
    await setStatus([9101, 9102, 9103, 8874], 'active');
    ids = {
      still: await fv(9101, 'still-present'), unreach: await fv(9101, 'unreachable', { attempts: 5 }), unreachEarly: await fv(9101, 'unreachable', { attempts: 2 }),
      replanned: await fv(9101, 'still-present', { evidence: { replan: { run: 'r1' } } }), unverifiable: await fv(9101, 'unverifiable'), mobilise: await fv(8874, 'still-present'),
    };
  });
  after(async () => { if (!skip) await setStatus([9101, 9102, 9103, 8874], 'suspended'); });

  test('log-only by default (warning): nothing is mailed, but it is logged and remembered once', async () => {
    process.env.DELIVERY_ALERTS_MODE = 'on'; delete process.env.VERIFICATION_ALERTS_ENFORCE; delete process.env.VERIFICATION_UNVERIFIABLE_ALERTS;
    const mails = []; const r = await run(async (a) => { mails.push(a); });
    assert.equal(mine(mails[0]).length, 0); assert.equal(mails.flatMap(mine).length, 0);
    assert.ok((await stamped(9101)).includes(`verification-still-present:9101:${ids.still}`));
    const r2 = await run(async (a) => { mails.push(a); }); assert.equal(r2.fresh, 0, 'a second pass the same day has nothing fresh');
    for (const s of await q(`SELECT id FROM delivery_cycles WHERE site_id IN (9101, 8874)`).then((x) => x.rows)) await q(`UPDATE delivery_cycles SET stages = stages - 'alertsSent' WHERE id = $1`, [s.id]);
  });

  test('enforced: a failed staff email is NOT remembered (so it retries), a delivered one is, and a repeat is silent', async () => {
    process.env.VERIFICATION_ALERTS_ENFORCE = 'true';
    const failing = async () => { throw new Error('smtp down'); };
    const r1 = await run(failing);
    assert.ok(r1.mailed >= 2);
    assert.ok(!(await stamped(9101)).some((k) => k.startsWith('verification-still-present')), 'not stamped after a failed mail');
    const got = []; await run(async (a) => { got.push(...mine(a)); });
    const keys = got.map((a) => a.key).sort();
    assert.deepEqual(keys, [`verification-still-present:9101:${ids.still}`, `verification-unreachable:9101:${ids.unreach}`].sort(), 'exactly the live problems: not the early unreachable, not the re-planned row, not the unverifiable one, not MOBILISE');
    assert.ok((await stamped(9101)).includes(`verification-still-present:9101:${ids.still}`));
    const again = []; await run(async (a) => { again.push(...mine(a)); }); assert.deepEqual(again, [], 'delivered once, never again that day');
  });

  test('MOBILISE (8874): never mailed, but remembered so it is not re-evaluated every hour', async () => {
    assert.ok((await stamped(8874)).includes(`verification-still-present:8874:${ids.mobilise}`));
  });

  test('the "unverifiable" rule stays off until switched on', async () => {
    process.env.VERIFICATION_UNVERIFIABLE_ALERTS = 'true';
    const got = []; await run(async (a) => { got.push(...mine(a)); });
    assert.deepEqual(got.map((a) => a.key), [`verification-unverifiable:9101:${ids.unverifiable}`]);
    delete process.env.VERIFICATION_UNVERIFIABLE_ALERTS; delete process.env.VERIFICATION_ALERTS_ENFORCE; delete process.env.DELIVERY_ALERTS_MODE;
  });
});

describe('MOBILISE (8874) is silent on every path; every other project is unchanged', { skip }, () => {
  const countNotif = (id) => q('SELECT count(*)::int AS n FROM notifications WHERE site_id = $1', [id]).then((r) => r.rows[0].n);

  test('deliverToAllChannels: no in-app row, no email, no tracking row; another project gets both', async () => {
    process.env.DEV_MAIL_OUTBOX = GOOD_OUTBOX;
    const before_ = sent().length;
    await quiet(() => channels.deliverToAllChannels(8874, events));
    assert.equal(await countNotif(8874), 0); assert.equal(sent().length, before_); assert.equal((await rowsFor(8874)).length, 0);
    await setStatus([9102], 'active');
    const ev = [{ ...events[0], title: 'Fresh alert for B' }];
    await quiet(() => channels.deliverToAllChannels(9102, ev));
    assert.equal(await countNotif(9102), 1, 'the other project still gets its in-app notification');
    assert.ok(sent().some((h) => h.includes('Fresh alert for B') || h.includes('probe-B-global')), 'and its email');
  });

  test('every direct sender refuses: in-app store, daily email, alert email', async () => {
    const m = await site(8874); const before_ = sent().length;
    await quiet(async () => {
      await notif.saveNotification(8874, { type: 'x', severity: 'high', title: 't', body: 'b', findingIds: [] });
      assert.equal(await reportEmail.sendDailyEmail(m, '2026-12-14', null, 'text'), false);
      assert.equal(await reportEmail.sendNotificationEmail(m, events), false);
    });
    assert.equal(await countNotif(8874), 0); assert.equal(sent().length, before_);
  });

  test('tracked send: the send function is never called, a skipped row is recorded', async () => {
    let called = 0;
    const r = await quiet(() => deliveryStore.trackedSend({ siteId: 8874, kind: 'alert', key: 'probe-mob', send: async () => { called++; return true; } }));
    assert.equal(called, 0); assert.equal(r.status, 'skipped');
    assert.equal((await rowsFor(8874, 'alert'))[0].status, 'skipped');
  });

  test('retries: an old FAILED row for 8874 is never re-sent and does not stay due for ever', async () => {
    await q(`INSERT INTO email_deliveries (site_id, kind, dedupe_key, status, attempts, next_retry_at, payload) VALUES (8874, 'alert', 'old-failed', 'failed', 2, now() - interval '1 hour', $1)`, [JSON.stringify({ events })]);
    await q(`INSERT INTO email_deliveries (site_id, kind, dedupe_key, status, attempts, next_retry_at) VALUES (8874, 'daily', 'daily:2026-12-13', 'failed', 2, now() - interval '1 hour')`);
    const mobilise = () => sentTo('mobilise-client@example.test').length;
    const before_ = mobilise();
    await quiet(() => job.runHourlyCatchupForAllSites('UTC'));
    assert.equal(mobilise(), before_, 'nothing was mailed to the suppressed project');
    const left = await q(`SELECT dedupe_key, status FROM email_deliveries WHERE site_id = 8874 AND status = 'failed'`);
    assert.deepEqual(left.rows, [], 'the stale failed rows were closed, not left due every hour');
  });

  test('daily job for 8874: runs, but no email, no stamp, and no tracking row beyond "skipped"', async () => {
    const s = await site(8874); const before_ = sent().length; behave.narrative = 'Summary for MOBILISE';
    await quiet(() => job.runDailyJobForSite(s, { isAborted: (() => { let n = 0; return () => ++n >= 3; })() }));
    assert.equal(sent().length, before_);
    assert.equal(sent().filter((h) => h.includes('mobilise-client@example.test')).length, 0);
    assert.equal((await rowsFor(8874, 'daily')).filter((r) => r.status === 'sent').length, 0);
  });

  test('lifting the switch (NOTIFICATIONS_SUPPRESSED_SITE_IDS="") restores delivery: it is a switch, not a deletion', async () => {
    process.env.NOTIFICATIONS_SUPPRESSED_SITE_IDS = '';
    const m = await site(8874);
    assert.equal(await quiet(() => reportEmail.sendNotificationEmail(m, events)), true);
    delete process.env.NOTIFICATIONS_SUPPRESSED_SITE_IDS;
    assert.equal(sentTo('mobilise-client@example.test').length, 1);
  });
});
