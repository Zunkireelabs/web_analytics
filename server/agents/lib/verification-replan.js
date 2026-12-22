import crypto from 'node:crypto';
import { operatorDetail } from '../../lib/errors.js';
import { VERIFICATION_METHOD, verificationMethodFor } from '../../store/fix-verifications.js';
import { newPostUrlFor } from '../../implementers/lib/url-file-map.js';
import { siteOriginFor } from './site-domain.js';
import { checkContentAgainstExpectation } from './fix-verification.js';

// Re-plans merged blog posts whose verification was recorded 'unverifiable' ("no public URL") at a time the site had no urlPattern. Once the pattern is configured the URL is
// known, so the row is turned back into a real page-content check and the normal worker (runDueVerifications) does the checking. This module never decides an outcome.
//
//   plan      read-only. Which rows qualify, and for every row: the file, the folder it must be in, the public URL, the needle, and whether the live page really has it today.
//   dry run   the real transaction (lock, re-check, UPDATE, count) and then ROLLBACK, so it proves the guards without writing.
//   apply     the same transaction, COMMIT. All rows or none: any drift (a row no longer unverifiable, a count mismatch) rolls the whole run back.
//   rollback  puts the snapshot kept ON THE ROW (evidence.replan.previous) back, only for rows the worker has not touched (still 'pending').
//   idempotent: a second apply finds no 'unverifiable' rows left and writes nothing; a second rollback finds no marked rows left.
//
// Enforced HERE, not by the operator: at most DEFAULT_MAX_ROWS rows per call (maxRows can only lower it), one site per call (the site id is the URL), and no apply while ANY site
// still has re-planned rows the worker has not checked yet (a second apply would start a second batch before the first one's side effects were looked at).
//
// A row is only ever UPDATED in place (never inserted), so a draft cannot end up with two verification rows. Nothing outside fix_verifications is written here.

export const REPLAN_GENERATORS = new Set(['blog-outline']);
export const DEFAULT_MAX_ROWS = 50; // one worker pass (getDueVerifications' limit); run again for the rest
const LOCK_KEY = 7_203_017; // pg_advisory_xact_lock: serialises every apply and dry run
const cap = (n) => (Number.isInteger(n) && n > 0 ? Math.min(n, DEFAULT_MAX_ROWS) : DEFAULT_MAX_ROWS);

const SNAPSHOT_COLUMNS = ['method', 'page_url', 'expected', 'outcome', 'evidence', 'verify_after', 'checked_at', 'attempts'];

// Default live probe: the page answers 200 and carries the needle. Anything else is HELD, never re-planned: a page that is not live yet would be recorded as a failed fix.
export async function liveProbe(url, expected, { fetchImpl = fetch, timeoutMs = 20000 } = {}) {
  try {
    const res = await fetchImpl(url, { redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'SuperRank-verification-replan' } });
    if (!res.ok) return { ok: false, reason: `page answers HTTP ${res.status}` };
    const check = checkContentAgainstExpectation(VERIFICATION_METHOD.PAGE_CONTENT, expected, await res.text(), url);
    return check.present ? { ok: true } : { ok: false, reason: 'page is live but does not contain the post title' };
  } catch (err) {
    return { ok: false, reason: `page could not be fetched: ${operatorDetail(err)}` };
  }
}

const dirOf = (site) => String(site?.url_file_map?.newContentTargets?.['blog-outline']?.dir || '').replace(/\/+$/, '');

export async function planReplan(siteId, { db, getSite, probe = liveProbe, excludeIds = [], maxRows } = {}) {
  const site = await getSite(siteId);
  if (!site) throw new Error(`No site ${siteId}.`);
  const target = site.url_file_map?.newContentTargets?.['blog-outline'];
  if (!target?.urlPattern) throw new Error(`Site ${siteId} has no newContentTargets["blog-outline"].urlPattern: configure it first; without it no URL can be derived.`);
  const origin = siteOriginFor(site);
  if (!origin) throw new Error(`Site ${siteId} has no website domain, so a public URL cannot be built.`);

  const { rows } = await db.query(
    `SELECT v.id, v.site_id, v.draft_id, v.generator_id, v.outcome, v.method, v.page_url, v.expected, v.deployment_id, v.memory_ref_id,
            d.status AS draft_status, d.action_type, d.target_file_path, d.content, d.input, d.finding_id, d.finding_origin, d.source
       FROM fix_verifications v JOIN drafts d ON d.id = v.draft_id AND d.site_id = v.site_id
      WHERE v.site_id = $1 AND ((v.outcome = 'unverifiable' AND v.method = 'unverifiable') OR (v.outcome = 'still-present' AND v.method = 'page-content'))
        AND v.generator_id = ANY($2) AND d.status = 'implemented'
      ORDER BY v.id`,
    [siteId, [...REPLAN_GENERATORS]],
  );

  const eligible = []; const held = [];
  for (const r of rows) {
    const file = r.target_file_path || r.content?.appliedFiles?.[0]?.filePath || null;
    const hold = (reason) => held.push({ id: r.id, draftId: r.draft_id, file, reason });
    if (excludeIds.includes(r.id)) { hold('excluded by the operator'); continue; }
    const path = newPostUrlFor(site, r);
    if (!path) { hold(file ? `file is not inside the configured folder "${dirOf(site)}/" (or is not a post file): no public URL` : 'no file recorded and no title to derive a URL from'); continue; }
    const plan = verificationMethodFor(r, { siteOrigin: origin, newPageUrl: path });
    if (plan.method !== VERIFICATION_METHOD.PAGE_CONTENT) { hold(`would not become a page-content check (${plan.method})`); continue; }
    if (r.outcome === 'still-present' && r.expected?.needle === plan.expected.needle) { hold('the live page was already checked for this exact title and did not have it'); continue; }
    const live = await probe(plan.target, plan.expected);
    if (!live.ok) { hold(live.reason); continue; }
    eligible.push({ id: r.id, siteId, draftId: r.draft_id, file, dir: dirOf(site), url: plan.target, needle: plan.expected.needle, deploymentId: r.deployment_id, memoryRefId: r.memory_ref_id, outcome: r.outcome, method: r.method });
  }
  return { siteId, candidates: rows.length, eligible: eligible.slice(0, cap(maxRows)), deferredByBatchLimit: Math.max(0, eligible.length - cap(maxRows)), held };
}

// dryRun=true runs every statement of the real transaction and ROLLBACKs.
export async function applyReplan(siteId, { db, getSite, probe, excludeIds, maxRows, dryRun = true, by = 'unknown', runId = crypto.randomUUID() } = {}) {
  const plan = await planReplan(siteId, { db, getSite, probe, excludeIds, maxRows });
  const report = { runId, siteId, dryRun, ...plan, written: 0 };
  if (!plan.eligible.length) return report;

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    const { rows: inFlight } = await client.query(
      `SELECT id, site_id FROM fix_verifications WHERE outcome = 'pending' AND method = 'page-content' AND evidence->'replan'->>'runId' IS NOT NULL ORDER BY id LIMIT 5`);
    report.inFlight = inFlight;
    if (inFlight.length && !dryRun) throw new Error(`in flight: ${inFlight.length}+ re-planned rows (site ${inFlight[0].site_id}, row ${inFlight[0].id}) are still waiting for the worker; wait for one pass or roll that run back first; nothing written`);
    const ids = plan.eligible.map((e) => e.id);
    const { rows: locked } = await client.query(
      `SELECT * FROM fix_verifications WHERE id = ANY($1) AND site_id = $2 AND outcome IN ('unverifiable', 'still-present') ORDER BY id FOR UPDATE`,
      [ids, siteId],
    );
    if (locked.length !== ids.length) throw new Error(`drift: ${ids.length} rows planned but ${locked.length} can still be re-planned; nothing written`);
    const byId = new Map(locked.map((r) => [r.id, r]));
    const at = new Date().toISOString();
    for (const e of plan.eligible) {
      const prev = byId.get(e.id);
      if (prev.draft_id !== e.draftId) throw new Error(`drift: row ${e.id} now belongs to another draft; nothing written`);
      const previous = Object.fromEntries(SNAPSHOT_COLUMNS.map((c) => [c, prev[c] ?? null]));
      const evidence = { replan: { runId, at, by, reason: 're-planned as a title check on the public URL', previous } };
      const res = await client.query(
        `UPDATE fix_verifications
            SET method = 'page-content', page_url = $2, expected = $3::jsonb, outcome = 'pending', evidence = $4::jsonb, verify_after = now()
          WHERE id = $1 AND site_id = $5 AND draft_id = $6 AND outcome = $7 AND method = $8`,
        [e.id, e.url, JSON.stringify({ needle: e.needle }), JSON.stringify(evidence), siteId, e.draftId, e.outcome, e.method],
      );
      if (res.rowCount !== 1) throw new Error(`row ${e.id} was not updated exactly once (${res.rowCount}); nothing written`);
      report.written += 1;
    }
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    if (dryRun) { report.wouldWrite = report.written; report.written = 0; }
    return report;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// The worker's own pass: no person, no route. Stops after the first site that writes, because applyReplan allows one unchecked batch at a time.
// shortcut: held rows are fetched again on every pass; add a retry-after stamp if the held list grows past a few dozen.
export async function autoReplan({ db, getSite, probe, apply = applyReplan } = {}) {
  const { rows } = await db.query(
    `SELECT DISTINCT v.site_id FROM fix_verifications v JOIN sites s ON s.id = v.site_id
      WHERE v.generator_id = ANY($1) AND v.outcome IN ('unverifiable', 'still-present')
        AND s.url_file_map->'newContentTargets'->'blog-outline'->>'urlPattern' IS NOT NULL
      ORDER BY v.site_id`,
    [[...REPLAN_GENERATORS]],
  );
  for (const { site_id: siteId } of rows) {
    try {
      const report = await apply(siteId, { db, getSite, probe, dryRun: false, by: 'worker' });
      if (report.written) return { siteId, written: report.written, runId: report.runId };
    } catch (err) {
      if (/^in flight/.test(err.message)) return null;
      console.error(`[verification-replan] site ${siteId}: ${err.message}`);
    }
  }
  return null;
}

export async function rollbackReplan(siteId, runId, { db, dryRun = true } = {}) {
  const client = await db.connect();
  const report = { runId, siteId, dryRun, restored: [], notRestored: [] };
  try {
    await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT * FROM fix_verifications WHERE site_id = $1 AND evidence->'replan'->>'runId' = $2 ORDER BY id FOR UPDATE`,
      [siteId, runId],
    );
    for (const r of rows) {
      const prev = r.evidence?.replan?.previous;
      if (r.outcome !== 'pending' || r.method !== 'page-content' || !prev) {
        report.notRestored.push({ id: r.id, outcome: r.outcome, reason: 'already checked by the worker: its side effects are not reversed by this operation' });
        continue;
      }
      const res = await client.query(
        `UPDATE fix_verifications SET method = $2, page_url = $3, expected = $4::jsonb, outcome = $5, evidence = $6::jsonb, verify_after = $7, checked_at = $8, attempts = $9
          WHERE id = $1 AND site_id = $10 AND outcome = 'pending' AND evidence->'replan'->>'runId' = $11`,
        [r.id, prev.method, prev.page_url, JSON.stringify(prev.expected), prev.outcome, JSON.stringify(prev.evidence), prev.verify_after, prev.checked_at, prev.attempts, siteId, runId],
      );
      if (res.rowCount === 1) report.restored.push(r.id); else report.notRestored.push({ id: r.id, outcome: r.outcome, reason: 'changed while rolling back' });
    }
    await client.query(dryRun ? 'ROLLBACK' : 'COMMIT');
    return report;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
