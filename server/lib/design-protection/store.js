// Database side of design protection (migration 272). Every function takes an optional `query` so tests run it without a database.
import { query as defaultQuery } from '../../db.js';

/** The site-wide component library lives in an ordinary baseline row under this key (no schema change): components discovered across the client's templates, not one sampled page. */
export const SITE_LIBRARY_KEY = 'site:library';
export const BASELINE_MAX_AGE_DAYS = () => Number(process.env.DESIGN_BASELINE_MAX_AGE_DAYS) || 30;
/** A capture request older than this was missed by the queue (it runs 07:00-16:30 only, on the server, and not at all when DESIGN_PROTECTION_MODE=off), so a whole window has passed. */
export const BASELINE_OVERDUE_HOURS = () => Number(process.env.DESIGN_BASELINE_OVERDUE_HOURS) || 24;

/** The baseline row for this project + template (never another project's, never another template's), or null. */
export async function getBaseline(siteId, templateKey, { query = defaultQuery } = {}) {
  const { rows } = await query(`SELECT * FROM design_baselines WHERE site_id = $1 AND template_key = $2`, [siteId, templateKey]);
  return rows[0] || null;
}

/** Pure. Is a stored row usable as a baseline right now? A reason is always given when it is not. */
export function baselineUsability(row, { now = new Date(), maxAgeDays = BASELINE_MAX_AGE_DAYS() } = {}) {
  if (!row) return { usable: false, reason: 'missing' };
  if (row.status === 'requested') {
    // the reason string stays 'capture-requested' (protect.js keys on it); the age says whether anything is working the queue, so a stalled request is never mistaken for a normal wait
    const hours = row.requested_at ? Math.round((now.getTime() - new Date(row.requested_at).getTime()) / 3_600_000) : null;
    return { usable: false, reason: 'capture-requested', detail: hours == null ? null : { requestedHoursAgo: hours, overdue: hours >= BASELINE_OVERDUE_HOURS() } };
  }
  if (row.status === 'failed') return { usable: false, reason: 'capture-failed', detail: row.capture_error || null };
  if (row.status === 'unstable') return { usable: false, reason: 'unstable', detail: row.disagreements || null };
  if (row.status !== 'ready' || !row.tokens) return { usable: false, reason: 'not-ready' };
  const age = (now.getTime() - new Date(row.captured_at).getTime()) / 86_400_000;
  if (!(age <= maxAgeDays)) return { usable: false, reason: 'stale', detail: { ageDays: Math.round(age), maxAgeDays } };
  return { usable: true, reason: 'ready' };
}

/** Asks for a capture. Idempotent: an existing row that is already requested, or ready and fresh, is left alone. A failed/unstable/stale one is re-requested. */
export async function requestBaseline(siteId, templateKey, { query = defaultQuery } = {}) {
  const { rows } = await query(
    `INSERT INTO design_baselines (site_id, template_key, status) VALUES ($1, $2, 'requested')
     ON CONFLICT (site_id, template_key) DO UPDATE SET
       status = CASE WHEN design_baselines.status = 'ready' AND design_baselines.captured_at > now() - ($3::int * interval '1 day') THEN 'ready' ELSE 'requested' END,
       requested_at = CASE WHEN design_baselines.status = 'requested' THEN design_baselines.requested_at ELSE now() END,
       updated_at = now()
     RETURNING *`, [siteId, templateKey, BASELINE_MAX_AGE_DAYS()]);
  return rows[0];
}

export async function saveBaseline(siteId, templateKey, { status, tokens = null, patterns = null, vocabulary = null, sampleUrls = null, confidence = null, disagreements = null, error = null }, { query = defaultQuery } = {}) {
  const { rows } = await query(
    `INSERT INTO design_baselines (site_id, template_key, status, tokens, patterns, vocabulary, sample_urls, confidence, disagreements, capture_error, captured_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9::jsonb, $10, CASE WHEN $3 IN ('ready', 'unstable') THEN now() ELSE NULL END)
     ON CONFLICT (site_id, template_key) DO UPDATE SET status = EXCLUDED.status, tokens = EXCLUDED.tokens, patterns = EXCLUDED.patterns, vocabulary = EXCLUDED.vocabulary,
       sample_urls = EXCLUDED.sample_urls, confidence = EXCLUDED.confidence, disagreements = EXCLUDED.disagreements, capture_error = EXCLUDED.capture_error,
       captured_at = CASE WHEN EXCLUDED.status IN ('ready', 'unstable') THEN now() ELSE design_baselines.captured_at END, updated_at = now()
     RETURNING *`,
    [siteId, templateKey, status, tokens && JSON.stringify(tokens), patterns && JSON.stringify(patterns), vocabulary && JSON.stringify(vocabulary), sampleUrls && JSON.stringify(sampleUrls), confidence, disagreements && JSON.stringify(disagreements), error]);
  return rows[0];
}

/**
 * Every ready baseline of THIS project that shows `kind` (faq, table, related-links, breadcrumbs), newest first. Never another project's.
 * The caller picks among them (template.js pickSitePattern): a site often has one FAQ style on its blog and another on its pages.
 */
export async function findSitePatterns(siteId, kind, { query = defaultQuery } = {}) {
  const { rows } = await query(
    `SELECT template_key, patterns, vocabulary, sample_urls FROM design_baselines
      WHERE site_id = $1 AND status = 'ready' AND patterns -> $2::text ->> 'present' = 'true' ORDER BY captured_at DESC NULLS LAST LIMIT 25`, [siteId, kind]);
  return rows.map((r) => ({ templateKey: r.template_key, patterns: r.patterns, vocabulary: r.vocabulary || [], sampleUrls: r.sample_urls || [] }));
}

/** Writes the component reference onto an EXISTING baseline row of this project + template (it never creates one: a component without its tokens has nothing to be judged against). */
export async function saveComponents(siteId, templateKey, components, { query = defaultQuery } = {}) {
  const { rows } = await query(`UPDATE design_baselines SET components = $3::jsonb, updated_at = now() WHERE site_id = $1 AND template_key = $2 RETURNING id`, [siteId, templateKey, JSON.stringify(components || {})]);
  return rows.length === 1;
}

/** The component of `kind` that THIS project's template shows, only if verified and fresh (component-reference.js usableComponent). Else { component: null, reason }. */
export async function loadVerifiedComponent(siteId, templateKey, kind, { siteFingerprint = null, query = defaultQuery } = {}) {
  const r = await resolveComponents(siteId, templateKey, [kind], { siteFingerprint, query });
  if (r.components[kind]) return { component: r.components[kind], reason: 'usable' };
  return { component: null, reason: r.reasons[kind]?.reason || 'missing', detail: r.reasons[kind]?.detail || null };
}

/**
 * { kind: record } for every kind in `kinds` that is verified and fresh for this project. The template's OWN component wins; when it has none, the client's site-wide library
 * (components discovered across its other templates) supplies it, marked fromLibrary. Never another project's. Kinds that are not usable are absent.
 * `resolveComponents` also says why a kind is absent.
 */
export async function loadVerifiedComponents(siteId, templateKey, kinds, opts = {}) { return (await resolveComponents(siteId, templateKey, kinds, opts)).components; }
export async function resolveComponents(siteId, templateKey, kinds, { siteFingerprint = null, query = defaultQuery } = {}) {
  const { usableComponent } = await import('./component-reference.js');
  const row = await getBaseline(siteId, templateKey, { query });
  const lib = templateKey === SITE_LIBRARY_KEY ? null : await getBaseline(siteId, SITE_LIBRARY_KEY, { query });
  const components = {}; const reasons = {};
  for (const k of kinds) {
    const c = row?.components?.[k]; const u = usableComponent(c, { siteFingerprint });
    if (u.usable) { components[k] = c; continue; }
    const lc = lib?.components?.[k]; const lu = lc ? usableComponent(lc, { siteFingerprint }) : null;
    if (lu?.usable) components[k] = { ...lc, fromLibrary: true }; else reasons[k] = { reason: u.reason, detail: u.detail || null, library: lu ? lu.reason : 'no-library-entry' };
  }
  return { components, reasons };
}

/** { desktop, mobile } measured tokens of this project's template, or null when its baseline is not ready: what the STANDARD components are styled from (standard-component.js). */
export async function loadBaselineTokens(siteId, templateKey, { query = defaultQuery } = {}) {
  const row = await getBaseline(siteId, templateKey, { query });
  return row && baselineUsability(row).usable && row.tokens?.desktop ? { desktop: row.tokens.desktop, mobile: row.tokens.mobile || null } : null;
}

/** A redesign makes every stored baseline and component of the project untrustworthy: they are re-requested (the capture queue refreshes them) and not used until then. */
export async function invalidateSiteBaselines(siteId, { query = defaultQuery } = {}) {
  const { rowCount } = await query(`UPDATE design_baselines SET status = 'requested', requested_at = now(), updated_at = now() WHERE site_id = $1 AND status IN ('ready', 'unstable')`, [siteId]);
  return rowCount;
}

/** Requests nobody has worked for `hours` (default BASELINE_OVERDUE_HOURS): the queue is not running for them. Read only. */
export async function listOverdueRequests({ hours = BASELINE_OVERDUE_HOURS() } = {}, { query = defaultQuery } = {}) {
  const { rows } = await query(`SELECT site_id, template_key, requested_at FROM design_baselines WHERE status = 'requested' AND requested_at < now() - ($1::int * interval '1 hour') ORDER BY requested_at LIMIT 200`, [hours]);
  return rows;
}

export async function listRequestedBaselines({ limit = 10 } = {}, { query = defaultQuery } = {}) {
  const { rows } = await query(`SELECT * FROM design_baselines WHERE status = 'requested' ORDER BY requested_at LIMIT $1`, [limit]);
  return rows;
}

/** Best effort, never throws: a decision that cannot be recorded must not be able to fail a ship (same contract as design_gate_decisions). */
export async function recordProtectionDecision(siteId, d, { query = defaultQuery } = {}) {
  try {
    await query(
      `INSERT INTO design_protection_decisions (site_id, draft_id, action_type, template_key, page_url, visible, verdict, mode, blocked, would_block, repaired, reasons, evidence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb)`,
      [siteId, d.draftId ?? null, d.actionType ?? null, d.templateKey ?? null, d.pageUrl ?? null, Boolean(d.visible), d.verdict, d.mode, Boolean(d.blocked), Boolean(d.wouldBlock), Boolean(d.repaired), JSON.stringify(d.reasons || []), JSON.stringify(d.evidence || {})]);
    return true;
  } catch (err) {
    console.warn(`[design-protection] could not record a decision for site ${siteId}: ${err.message}`);
    return false;
  }
}

/** What enforcing would do, per project, from the log-mode decisions: the read that decides whether it is safe to switch to enforce. */
export async function protectionSummary({ days = 7 } = {}, { query = defaultQuery } = {}) {
  const { rows } = await query(
    `SELECT site_id, verdict, count(*)::int AS n, count(*) FILTER (WHERE would_block)::int AS would_block
       FROM design_protection_decisions WHERE created_at > now() - ($1::int * interval '1 day') GROUP BY site_id, verdict ORDER BY site_id, n DESC`, [days]);
  return rows;
}
