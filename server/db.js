import { recoverFromReadOnly } from './lib/read-only-recovery.js';
import { parseRecipients } from './lib/recipients.js';
import pg from 'pg';
import { dbSslOption } from './lib/db-ssl.js';
import { isValidTimezone } from './util/timezone.js';
import 'dotenv/config';
import { scopeOf } from './agents/lib/site-scope.js';
import { findSiteIdentityConflict, siteIdentityConflictMessage } from './lib/site-identity.js';

// Neon serverless Postgres: DATABASE_URL must be the POOLED (PgBouncer,
// "-pooler" hostname) connection string, never the direct one — the direct
// endpoint's connection ceiling is low enough that Command Center's ~15-20
// queries per page load can exhaust a pool of any size under light
// concurrency (two tabs, a reload racing an in-flight request). Once
// genuinely pooled, `max: 10` is safely within Neon's pooler limits.
const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.');
}

// Under node's own test runner (NODE_TEST_CONTEXT is set automatically by
// `node --test`, whether that's `npm test` or a single file run by hand),
// refuse to connect to anything but a local database. Real incident,
// 2026-09-03: several *.test.js files write real fixture rows on every run
// and either had no DATABASE_URL guard at all, or a
// `DATABASE_URL ||= 'postgres://...localhost.../test'` fallback that ESM's
// import-hoisting made a no-op whenever the same file also imports this
// module — the `import 'dotenv/config'` above already ran and set
// DATABASE_URL from .env before the fallback line's own text position ever
// executed, so the fallback silently never fired. Dozens of
// `status='active'` test-fixture sites accumulated in the real staging
// database over time as a result, and a daily cron job choking on one of
// them (a hung, untimed-out GitHub call — see github/client.js) is what
// surfaced this while diagnosing that hang. Enforced here, the one
// chokepoint every DB access — test or not — actually goes through, so no
// individual test file's guard (present, absent, or silently shadowed)
// matters.
//
// package.json's `test` script sets a local DATABASE_URL for the run, and
// that is not redundant with this check — the two solve opposite halves.
// This throw is the BACKSTOP (no test run may ever touch a real database);
// the script is the ERGONOMICS. Without the script, the guard fires for
// every developer who has a working .env, which is all of them: `npm test`
// reported over a hundred failing files, one per file, each aborting at
// import with the message below buried in TAP comment lines — long enough
// to read as "this repo's test suite is broken" rather than "point it at a
// local database". It was read exactly that way on 2026-09-08. Do not remove
// the env var from the test script to "clean it up"; do not remove this
// throw because the script makes it look unnecessary.
if (process.env.NODE_TEST_CONTEXT) {
  const dbHost = new URL(process.env.DATABASE_URL).hostname;
  if (!/^(localhost|127\.0\.0\.1|::1)$/i.test(dbHost)) {
    throw new Error(
      `Refusing to run tests against a non-local DATABASE_URL (host: ${dbHost}). ` +
      'Tests must run against a local database. `npm test` sets one itself, so seeing this means the suite ' +
      'was started some other way (a bare `node --test`, or an IDE runner) — run `npm test`, or set ' +
      'DATABASE_URL=postgres://test:test@localhost:5432/test for the command yourself.'
    );
  }
}

// DB_POOL_MAX defaults to 10, unchanged from before this was configurable —
// the standalone MCP process (mcp-server/index.js) overrides it smaller
// (read-heavy, short queries) since it holds its own independent Pool
// against this same DATABASE_URL, and two processes' pools now share
// whatever connection ceiling Neon's pooler enforces.
export const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: Number(process.env.DB_POOL_MAX || 10),
  // Was a fixed 10s. pg_stat_statements (2026-08-21..10-01) showed
  // pgbouncer.get_auth executed 220,664 times — roughly one fresh TLS+auth
  // handshake per burst of work, because a pool that idles out after 10s has
  // nothing left to reuse between cron ticks and UI requests. 30s keeps the
  // connection warm across those gaps; the pool's own `max` is unchanged, so
  // this never raises the connection ceiling, only how long an idle one lives.
  idleTimeoutMillis: Number(process.env.DB_POOL_IDLE_MS || 30_000),
  connectionTimeoutMillis: 10_000,
  // DB_SSL=off is for a throwaway local Postgres, which has no TLS. Anything else keeps TLS on.
  ssl: dbSslOption(),
});

// A pooled connection that the database drops while it sits idle (a failover, a pooler restart, an administrator terminating the backend) makes `pg` emit
// 'error' on the POOL. With no listener Node treats that as fatal and the whole process exits, taking its in-memory state (the worker session, a pass in progress)
// with it. Measured on 2026-11-25 against a local Postgres: terminate the idle backend and the process dies with "Unhandled 'error' event". The pool already
// discards the broken client and opens a fresh one for the next query, so the right response is to say so and carry on. Queries that were running on that
// connection still reject on their own and are handled by their callers.
pool.on('error', (err) => {
  console.error(`[db] an idle database connection was dropped (${err.code || 'no code'}: ${String(err.message).slice(0, 120)}); the pool will open a new one on the next query`);
});

recoverFromReadOnly(pool);

export const query = (text, params) => pool.query(text, params);

// Fetch the configured site row, creating it from env on first run if absent.
export async function getOrCreateSite() {
  const gsc = process.env.GSC_PROPERTY;
  const ga4 = process.env.GA4_PROPERTY_ID;
  if (!gsc || !ga4) {
    throw new Error('GSC_PROPERTY and GA4_PROPERTY_ID must be set in .env.');
  }
  const found = await query(
    'SELECT * FROM sites WHERE gsc_property = $1 AND ga4_property_id = $2',
    [gsc, ga4]
  );
  if (found.rows.length) return found.rows[0];

  // Lookup missed — but "no row for this exact pair" is not the same as "this
  // site doesn't exist yet". Editing either identifier in `.env` also misses,
  // and falling through to the INSERT below would fork the site: a second row
  // for the same real website, with a new id and none of the history. See
  // lib/site-identity.js for why that fails silently and why
  // updateSiteConnection() is the right tool for an intended change.
  const candidates = await query(
    'SELECT * FROM sites WHERE gsc_property = $1 OR ga4_property_id = $2',
    [gsc, ga4]
  );
  const conflict = findSiteIdentityConflict({
    gscProperty: gsc,
    ga4PropertyId: ga4,
    rows: candidates.rows,
  });
  if (conflict) {
    throw new Error(siteIdentityConflictMessage(conflict, { gscProperty: gsc, ga4PropertyId: ga4 }));
  }

  const inserted = await query(
    `INSERT INTO sites (name, gsc_property, ga4_property_id, timezone, client_number)
     VALUES ($1, $2, $3, $4, nextval('sites_client_number_seq')) RETURNING *`,
    [process.env.SITE_NAME || 'My Website', gsc, ga4, process.env.TZ || 'Asia/Kolkata']
  );
  return inserted.rows[0];
}

// Create a brand-new client site with no GSC/GA4 connected yet. Distinct
// from getOrCreateSite(), which is env-driven and used only by the
// cron/job/ingest pipeline for the one site configured in this instance's
// .env — this is for provisioning additional clients (see
// server/scripts/create-client.js).
// propertyType: 'website' (default) or 'product' — see
// 167_product_growth_config.sql and the Universal Product Growth mode plan.
// A 'product' site is schedulable by job.js's listConnectedSites() without
// GSC/GA4; per-agent eligibility is still enforced by runner.js's
// requiresCapabilities gate regardless of which property_type this is.
// workspaceId (optional): the workspace this site is a project of. Omitted for
// a brand-new client, whose workspace is created together with its first login
// (store/workspaces.js attachNewClientWorkspace).
export async function createClientSite({ name, websiteDomain, timezone, propertyType, workspaceId, scopeIncludePaths = [], scopeExcludePaths = [] }) {
  const scope = scopeOf({ scope_include_paths: scopeIncludePaths, scope_exclude_paths: scopeExcludePaths });
  const inserted = await query(
    // surge_mode_until: First-30-Day Surge Mode (lib/surge-mode.js, migration 242). Every NEW project, whether the platform
    // admin onboarded it or the client created it (both come through here), starts with 30 days of raised daily capacity;
    // it lapses by itself. Projects that already exist are never touched: their column stays NULL.
    `INSERT INTO sites (name, gsc_property, ga4_property_id, timezone, website_domain, client_number, property_type, workspace_id, surge_mode_until, scope_include_paths, scope_exclude_paths)
     VALUES ($1, NULL, NULL, $2, $3, nextval('sites_client_number_seq'), $4, $5, now() + interval '30 days', $6, $7) RETURNING *`,
    [name, isValidTimezone(timezone) ? timezone : 'Asia/Kolkata', websiteDomain || null, propertyType === 'product' ? 'product' : 'website', workspaceId ?? null, scope.include, scope.exclude]
  );
  // The Agent Factory (lib/agent-factory.js) records that this project's Growth Agent instance has been requested. No network and no
  // side effects; written here, the one place every project is created, and never allowed to fail the creation (the table only
  // exists once migration 243 is applied).
  await query(`INSERT INTO agent_instances (site_id, lifecycle_state) VALUES ($1, 'requested') ON CONFLICT (site_id) DO NOTHING`, [inserted.rows[0].id])
    .catch((err) => { if (err.code !== '42P01') console.warn(`[db] could not record the instance for site ${inserted.rows[0].id}: ${err.message}`); });
  return inserted.rows[0];
}

// Attach GSC/GA4 (and optionally email recipient / logo) to a site created
// via createClientSite() — only the fields actually passed are updated.
// Once both gsc_property and ga4_property_id are set, job.js's
// listConnectedSites() picks the site up automatically on the next cron tick.
export async function updateSiteConnection({ siteId, gscProperty, ga4PropertyId, reportEmailTo, logoDataUrl }) {
  const fields = [];
  const values = [];
  let i = 1;
  const set = (column, value) => { fields.push(`${column} = $${i++}`); values.push(value); };

  if (gscProperty !== undefined) set('gsc_property', gscProperty);
  if (ga4PropertyId !== undefined) set('ga4_property_id', ga4PropertyId);
  if (reportEmailTo !== undefined) {
    const r = parseRecipients(reportEmailTo); // the connect-site script comes through here too
    if (!r.ok) throw new Error(`updateSiteConnection: reportEmailTo: ${r.error}`);
    set('report_email_to', r.value);
  }
  if (logoDataUrl !== undefined) set('logo_data_url', logoDataUrl);

  if (!fields.length) throw new Error('updateSiteConnection: nothing to update.');

  values.push(siteId);
  const { rows } = await query(
    `UPDATE sites SET ${fields.join(', ')} WHERE id = $${i} RETURNING *`,
    values
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// ── url_file_map concurrency (migration 249) ────────────────────────────────

export class UrlFileMapConflictError extends Error {
  constructor(message, { siteId, conflicts = [] } = {}) {
    super(message);
    this.name = 'UrlFileMapConflictError';
    this.siteId = siteId;
    this.conflicts = conflicts;
  }
}

export const isStaleUrlFileMapError = (err) => err?.code === '40001' && /stale url_file_map write/.test(err?.message || '');

async function recoverStaleUrlFileMapWrite(siteId, ours, fields, values) {
  const { merge3 } = await import('./lib/json-merge3.js');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query('SELECT url_file_map FROM sites WHERE id = $1 FOR UPDATE', [siteId])).rows[0];
    if (!cur) throw new Error(`No site found with id ${siteId}.`);
    const baseRev = ours?._rev;
    const base = baseRev == null ? null
      : (await client.query('SELECT data FROM url_file_map_versions WHERE site_id = $1 AND rev = $2', [siteId, baseRev])).rows[0]?.data;
    if (!base) {
      throw new UrlFileMapConflictError(`url_file_map for site ${siteId} changed since it was read and the version it was read from (${baseRev ?? 'unknown'}) is no longer retained; the write was refused rather than overwrite newer data.`, { siteId });
    }
    const { merged, conflicts } = merge3(base, cur.url_file_map, ours);
    if (conflicts.length) {
      throw new UrlFileMapConflictError(`url_file_map for site ${siteId} was changed by another writer at the same place(s): ${conflicts.slice(0, 8).join(', ')}. Refused rather than overwrite it.`, { siteId, conflicts });
    }
    // Re-run the same UPDATE with the merged map in place of the caller's.
    const idx = fields.findIndex((f) => f.startsWith('url_file_map ='));
    const vals = [...values];
    vals[idx] = JSON.stringify(merged);
    const { rows } = await client.query(`UPDATE sites SET ${fields.join(', ')} WHERE id = $${vals.length} RETURNING *`, vals);
    await client.query('COMMIT');
    return rows[0];
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Row-locked read-modify-write of sites.url_file_map: `mutator` receives the CURRENT map (a copy)
 * and returns the new one (or null for no change). Nothing written between the read and the write
 * can be lost, because both happen under the row lock on the fresh row. Prefer this to building a
 * map from an earlier snapshot.
 */
export async function patchUrlFileMap(siteId, mutator, { actor = null, reason = null } = {}) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Who and why, for the version row the guard trigger writes (migration 287). Transaction-local, so it can never leak to another write.
    if (actor || reason) await client.query("SELECT set_config('superrank.ufm_actor', $1, true), set_config('superrank.ufm_reason', $2, true)", [String(actor ?? ''), String(reason ?? '').slice(0, 500)]);
    const cur = (await client.query('SELECT url_file_map FROM sites WHERE id = $1 FOR UPDATE', [siteId])).rows[0];
    if (!cur) throw new Error(`No site found with id ${siteId}.`);
    const current = cur.url_file_map || {};
    const next = await mutator(JSON.parse(JSON.stringify(current)));
    if (next == null) { await client.query('COMMIT'); return { changed: false, urlFileMap: current }; }
    if (current._rev !== undefined) next._rev = current._rev;
    const { rows } = await client.query('UPDATE sites SET url_file_map = $2 WHERE id = $1 RETURNING url_file_map', [siteId, JSON.stringify(next)]);
    await client.query('COMMIT');
    return { changed: true, urlFileMap: rows[0].url_file_map };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The audited way to change url_file_map: a row-locked patch that must say who is writing and why (kept with the replaced revision, see migration 287). */
export function writeUrlFileMapAudited(siteId, mutator, { actor, reason } = {}) {
  if (!actor || !reason) throw new Error('writeUrlFileMapAudited needs both an actor and a reason.');
  return patchUrlFileMap(siteId, mutator, { actor, reason });
}

// Google Business Profile answer from the New project flow (see parseBusinessProfile). Callers pass an
// already-validated { status, url }.
export async function setSiteBusinessProfile(siteId, { status, url }) {
  const { rows } = await query(
    'UPDATE sites SET gbp_status = $1, gbp_url = $2, gbp_updated_at = now() WHERE id = $3 RETURNING *',
    [status, url, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// The saved Business Profile answer. Read on its own (not added to getProject's column list) so a database
// that has not run migration 212 yet answers "not answered" instead of failing every project route.
export async function getSiteBusinessProfile(siteId) {
  try {
    const { rows } = await query('SELECT gbp_status, gbp_url FROM sites WHERE id = $1', [siteId]);
    return { gbp_status: rows[0]?.gbp_status || null, gbp_url: rows[0]?.gbp_url || null };
  } catch (e) {
    if (e?.code === '42703') return { gbp_status: null, gbp_url: null }; // undefined_column: migration 212 not applied
    throw e;
  }
}

// Attach a GitHub repo (and optionally tech stack / url_file_map) to a site
// for the Action Center's "apply approved draft as a PR" flow (see
// server/scripts/connect-repo.js, migration 028). Same partial-update shape
// as updateSiteConnection above — only fields actually passed are touched.
export async function updateSiteRepoConfig({ siteId, repoOwner, repoName, repoUrl, repoDefaultBranch, prTargetBranch, techStack, githubPatEnvVar, githubAppInstallationId, githubAppId, githubAppPrivateKeyEnvVar, urlFileMap }) {
  const fields = [];
  const values = [];
  let i = 1;
  const set = (column, value) => { fields.push(`${column} = $${i++}`); values.push(value); };

  if (repoOwner !== undefined) set('repo_owner', repoOwner);
  if (repoName !== undefined) set('repo_name', repoName);
  if (repoUrl !== undefined) set('repo_url', repoUrl);
  if (repoDefaultBranch !== undefined) set('repo_default_branch', repoDefaultBranch);
  // null = open the batch PR into repo_default_branch (the default behaviour).
  if (prTargetBranch !== undefined) set('pr_target_branch', prTargetBranch);
  if (techStack !== undefined) set('tech_stack', techStack);
  if (githubPatEnvVar !== undefined) set('github_pat_env_var', githubPatEnvVar);
  // null is meaningful here — it moves a site back off the App onto its PAT.
  if (githubAppInstallationId !== undefined) set('github_app_installation_id', githubAppInstallationId);
  // A tenant's own registered App (migration 154), distinct from the
  // installation id above — null moves the site back onto the shared default
  // App while leaving its installation id (still on that tenant's own repo)
  // untouched.
  if (githubAppId !== undefined) set('github_app_id', githubAppId);
  if (githubAppPrivateKeyEnvVar !== undefined) set('github_app_private_key_env_var', githubAppPrivateKeyEnvVar);
  // An area VIEW (implementers/lib/site-areas.js) is one area's settings laid over the shared ones. Saving it would overwrite the site's real
  // map with a single area and drop every other area, so it is refused here, in the one place every map write passes through.
  if (urlFileMap && urlFileMap[Symbol.for('superrank.areaView')]) {
    throw new Error('Refusing to save a per-area view of url_file_map: it holds one area only. Save the site\'s full map instead.');
  }
  if (urlFileMap !== undefined) set('url_file_map', JSON.stringify(urlFileMap));

  if (!fields.length) throw new Error('updateSiteRepoConfig: nothing to update.');

  values.push(siteId);
  let rows;
  try {
    ({ rows } = await query(
      `UPDATE sites SET ${fields.join(', ')} WHERE id = $${i} RETURNING *`,
      values
    ));
  } catch (err) {
    // Migration 249 refuses a url_file_map write made from an out-of-date read (another writer
    // changed the row in between). Recover by a three-way merge so NEITHER change is lost; a
    // genuine conflict on the same value fails loudly instead of silently overwriting.
    if (urlFileMap !== undefined && isStaleUrlFileMapError(err)) {
      return recoverStaleUrlFileMapWrite(siteId, urlFileMap, fields, values);
    }
    throw err;
  }
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// Uninstall-time cleanup for the GitHub App installation webhook
// (server/routes/webhooks.js) — moves every site still pointing at a
// deleted installation id back onto its PAT, without needing the payload's
// `repositories` list (absent for "all repositories" installs; see the
// webhook handler's own comment). Matches by installation id rather than
// by repo, so it's correct even if repo_owner/repo_name were renamed after
// the App was installed.
export async function clearGithubAppInstallation(installationId) {
  const { rows } = await query(
    'UPDATE sites SET github_app_installation_id = NULL WHERE github_app_installation_id = $1 RETURNING *',
    [installationId]
  );
  return rows;
}

// Persists the outcome of an audit-url-file-map.js run (migration 088), so
// "has this site's Action Center config actually been verified clean" is a
// queryable fact — read by integrations/github.js's Integration Health check
// to nudge when a repo is connected but was never audited, or was audited
// with gaps still open.
export async function recordActionCenterConfigCheck(siteId, gapCount) {
  const { rows } = await query(
    `UPDATE sites SET action_center_config_checked_at = now(), action_center_config_gap_count = $2
     WHERE id = $1 RETURNING *`,
    [siteId, gapCount]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// Tenant lifecycle (PLATFORM-ADMIN-DESIGN.md §D, §K Phase 3). Each function
// bakes its required source status into the UPDATE's WHERE clause and
// returns null when the row didn't match — the same atomic-claim shape
// signup_requests approval already uses for its race guard — so a route
// handler never needs a separate read-then-write check for "is this
// transition even legal from the current state." Hard delete is Phase 3.5,
// not here.
//
// deactivated_at/deleted_at are treated as *current-state* markers, not raw
// history (the richer, actor-attributed history lives in audit_log):
// non-null deactivated_at means "currently suspended since this time,"
// non-null deleted_at means "currently soft-deleted since this time." Both
// clear back to NULL on reactivate, whichever state it reactivated from.

export async function suspendSite(siteId) {
  const { rows } = await query(
    `UPDATE sites SET status = 'suspended', deactivated_at = now()
     WHERE id = $1 AND status = 'active' RETURNING *`,
    [siteId]
  );
  return rows[0] || null;
}

export async function reactivateSite(siteId) {
  const { rows } = await query(
    `UPDATE sites SET status = 'active', deactivated_at = NULL, deleted_at = NULL
     WHERE id = $1 AND status IN ('suspended', 'soft_deleted') RETURNING *`,
    [siteId]
  );
  return rows[0] || null;
}

// Only reachable from 'suspended', not directly from 'active' — matches the
// state machine in §D's diagram (ACTIVE -> SUSPENDED -> SOFT-DELETED), a
// deliberate two-step path rather than a shortcut straight to soft-deleted.
export async function softDeleteSite(siteId) {
  const { rows } = await query(
    `UPDATE sites SET status = 'soft_deleted', deleted_at = now()
     WHERE id = $1 AND status = 'suspended' RETURNING *`,
    [siteId]
  );
  return rows[0] || null;
}

// Phase 3.5 — irreversible. Only reachable from 'soft_deleted' (§D's
// diagram: SUSPENDED -> SOFT-DELETED -> hard-delete -> GONE), same atomic
// guard-in-the-WHERE-clause shape as the three functions above: if the
// status changed out from under the caller between its own read and this
// statement (e.g. a Platform Admin reactivated it in the meantime), this
// returns null instead of deleting a row nobody meant to delete anymore.
// Relies entirely on migration 064's FK corrections (growth_targets/
// integration_health -> CASCADE, signup_requests -> SET NULL) — without
// those, this DELETE fails on any tenant with rows in those three tables.
export async function hardDeleteSite(siteId) {
  const { rows } = await query(
    `DELETE FROM sites WHERE id = $1 AND status = 'soft_deleted' RETURNING id, name`,
    [siteId]
  );
  return rows[0] || null;
}

// Sets the trusted ceiling on what an OAuth-issued MCP token can ever reach
// for this site (migration 061) — staff-only, never reachable from a
// client-facing route. See server/routes/oauth-consent.js and
// mcp-server/oauth-provider.js, which read this value to compute an OAuth
// grant's effective permission_level; a client's requested scope can only
// narrow it, never raise it.
export async function updateSiteOauthPolicy({ siteId, oauthMaxPermissionLevel }) {
  const { rows } = await query(
    `UPDATE sites SET oauth_max_permission_level = $1 WHERE id = $2 RETURNING *`,
    [oauthMaxPermissionLevel, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// Sitewide ceiling on how many pages may get a visible on-page FAQ block
// (migration 071) — read by render-inspector.js's inspectRenderMode via
// countVisibleFaqDrafts (server/store/drafts.js) to keep visible FAQs
// selective rather than appearing on every eligible page.
// Per-site consent for cross-client learned repair (migration 099): may this
// site be fixed using a repair whose only evidence comes from ANOTHER
// client's site. Deliberately distinct from auto_remediation_enabled (089),
// which only covers acting unattended on this site's own findings — a client
// can reasonably agree to one and not the other, and
// interceptWithLearnedRepairs requires both.
export async function updateSiteLearnedRepair({ siteId, enabled }) {
  const { rows } = await query(
    `UPDATE sites SET learned_repair_enabled = $1 WHERE id = $2 RETURNING *`,
    [enabled, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// The site's own real GA4 Measurement ID / Meta (Facebook) Pixel ID
// (migrations 130/135) — read live at draft time by
// generators/analytics-install.js so a client can add/correct either ID at
// any point and have the very next draft use it, no re-detection needed.
// Until this existed there was no route/UI that ever set these two columns
// at all (only a raw SQL UPDATE could) — the same class of gap
// design_agent_enabled had, for the same reason: nothing wired the DB
// column to anything a person could actually use.
// Either field is nullable — passing null clears that one ID without
// touching the other; passing undefined leaves it unchanged (Field()'s
// unfilled-input contract, same as every other optional PATCH here).
export async function updateSiteAnalyticsIds({ siteId, ga4MeasurementId, facebookPixelId }) {
  const fields = [];
  const values = [];
  let i = 1;
  const set = (column, value) => { fields.push(`${column} = $${i++}`); values.push(value); };
  if (ga4MeasurementId !== undefined) set('ga4_measurement_id', ga4MeasurementId || null);
  if (facebookPixelId !== undefined) set('facebook_pixel_id', facebookPixelId || null);
  if (!fields.length) throw new Error('updateSiteAnalyticsIds: nothing to update.');
  values.push(siteId);
  const { rows } = await query(
    `UPDATE sites SET ${fields.join(', ')} WHERE id = $${i} RETURNING *`,
    values
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// Path scope (migration 261). Both lists are written together so the trigger-maintained scope_key (262) never sees half a change.
// A unique violation (another project on the same domain/GA4/GSC already has this exact scope) surfaces as err.code '23505'.
export async function updateSiteScope({ siteId, include, exclude }) {
  const { rows } = await query(
    'UPDATE sites SET scope_include_paths = $1, scope_exclude_paths = $2 WHERE id = $3 RETURNING *',
    [include, exclude, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

export async function updateSiteVisibleFaqCap({ siteId, visibleFaqCap }) {
  const { rows } = await query(
    `UPDATE sites SET visible_faq_cap = $1 WHERE id = $2 RETURNING *`,
    [visibleFaqCap, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// The unattended auto-remediation loop's per-site switch and daily ceiling
// (migrations 089 and 101), read by agents/lib/auto-remediation.js.
//
// Until this existed, `auto_remediation_enabled` was read in exactly one
// place and written in NONE — no route, no UI, no script — so the only way
// to turn the autonomous loop on was a hand-written SQL UPDATE against
// production. That is why the loop had never run for any site: not because
// anyone decided against it, but because nothing could flip the switch.
//
// Both fields update together and are validated by the caller
// (routes/clients.js, platform_admin only): enabling a site and setting its
// ceiling are one decision, and splitting them would allow the intermediate
// state nobody wants — enabled with a stale limit somebody else set.
export async function updateSiteAutoRemediation({ siteId, enabled, dailyLimit }) {
  const { rows } = await query(
    `UPDATE sites SET auto_remediation_enabled = $1, auto_remediation_daily_limit = $2 WHERE id = $3 RETURNING *`,
    [enabled, dailyLimit, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// Time-boxed pause (migration 167): disables the site same as
// updateSiteAutoRemediation({enabled: false}) above, but also records when
// it should come back on by itself, via resumeDueAutoRemediationPauses
// below. `resumeAt` is a Date/ISO timestamp; pass null for an indefinite
// pause with no auto-resume (equivalent to the plain disable).
export async function pauseSiteAutoRemediation(siteId, resumeAt) {
  const { rows } = await query(
    `UPDATE sites SET auto_remediation_enabled = false, auto_remediation_resume_at = $1 WHERE id = $2 RETURNING *`,
    [resumeAt, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// Re-enables every site whose time-boxed pause has come due. Called once at
// the top of each auto-remediation run (job.js) — that pass is itself the
// server's own reliable, always-on trigger (see runAutoRemediationCatchupFor
// AllSites's comment on cron alone not being trustworthy on a machine that
// sleeps), so this needs no scheduling of its own to be dependable. Clears
// resume_at back to NULL on resume so a stale timestamp can never re-fire.
export async function resumeDueAutoRemediationPauses() {
  const { rows } = await query(
    `UPDATE sites SET auto_remediation_enabled = true, auto_remediation_resume_at = NULL
     WHERE auto_remediation_enabled = false AND auto_remediation_resume_at IS NOT NULL AND auto_remediation_resume_at <= now()
     RETURNING id, name`
  );
  return rows;
}

// Records staff sign-off on a site's design profile (migration 132) — pinned
// to `fingerprint` (design-integrity-gate's designReviewFingerprint), so a
// later re-derivation that actually changes what will ship can be told apart
// from one that doesn't (designReviewState reads this same column pair).
// `reviewedBy` is the staff user's id (req.userId after requireAuth) — never
// null on a real approval; the column itself stays nullable only because
// ON DELETE SET NULL must remain possible for a since-deleted staff account,
// not because an anonymous approval is a real case this route ever takes.
export async function updateSiteDesignReview({ siteId, reviewedBy, fingerprint }) {
  const { rows } = await query(
    `UPDATE sites SET design_review_at = now(), design_review_by = $1, design_review_fingerprint = $2 WHERE id = $3 RETURNING *`,
    [reviewedBy, fingerprint, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// The site's real author/byline identity (migration 090) — read by
// generators/schema.js (populates Article/BlogPosting/NewsArticle's
// `author` field) and generators/expand-content.js (drafts a real, on-page
// byline for the `author-byline` GEO-signal focus instead of a
// "[Author Name]" placeholder) whenever author_name is set. Passing null for
// a field clears it — same semantics as updateSiteRepoConfig.
export async function updateSiteAuthorProfile({ siteId, authorName, authorRole, authorUrl, requireVisibleByline }) {
  const { rows } = await query(
    `UPDATE sites SET author_name = $1, author_role = $2, author_url = $3, require_visible_byline = $4 WHERE id = $5 RETURNING *`,
    [authorName || null, authorRole || null, authorUrl || null, !!requireVisibleByline, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}

// Count of pages that already had a visible, organic FAQ before this tool
// ever ran (migration 074) — combined with countVisibleFaqDrafts to make
// visible_faq_cap a true sitewide ceiling. Set only via the staff-triggered
// "Recalculate FAQ baseline" action (routes/clients.js), never inferred.
export async function updateSiteVisibleFaqBaseline({ siteId, visibleFaqBaseline }) {
  const { rows } = await query(
    `UPDATE sites SET visible_faq_baseline = $1 WHERE id = $2 RETURNING *`,
    [visibleFaqBaseline, siteId]
  );
  if (!rows.length) throw new Error(`No site found with id ${siteId}.`);
  return rows[0];
}
