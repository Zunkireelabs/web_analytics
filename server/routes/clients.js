import { Router } from 'express';
import { withJobLock, jobKeyFor } from '../lib/job-lock.js';
import bcrypt from 'bcryptjs';
import { requireAuth, requirePlatformRole } from './login.js';

import { query, createClientSite, updateSiteConnection, updateSiteRepoConfig, updateSiteOauthPolicy, updateSiteVisibleFaqCap, updateSiteLearnedRepair, updateSiteVisibleFaqBaseline, updateSiteAuthorProfile, updateSiteAutoRemediation, updateSiteDesignReview, updateSiteAnalyticsIds, updateSiteScope, patchUrlFileMap, suspendSite, reactivateSite, softDeleteSite, hardDeleteSite } from '../db.js';
import {
  getDesignProfile, siteHasUsableDesignProfile, designReviewFingerprint,
  verifyProfileRoles, checkTypographyRole, TYPOGRAPHY_ROLE_SOURCE, observedClassesByRole,
} from '../implementers/lib/design-drift.js';
import { projectAllComponentTemplates } from '../design-agent/lib/design-profile.js';

import { parseRecipients } from '../lib/recipients.js';
import { getSiteById, listSites, getHealthScoreOnOrBefore } from '../store/read.js';
import { ga4Readiness } from '../lib/ga4-readiness.js';
import { query as dbQuery, pool } from '../db.js';
import { applyReplan, rollbackReplan } from '../agents/lib/verification-replan.js';
import { isRepoSwitch, applyRepoSwitchReset } from '../lib/repo-switch.js';
import { resolveFile } from '../implementers/lib/url-file-map.js';
import { getFileContent } from '../github/client.js';
import { baseBranch } from '../implementers/lib/github-ops.js';
import { hasVisibleFaqSignal } from '../implementers/lib/render-inspector.js';
import { PERMISSION_LEVELS } from '../../mcp-server/permissions.js';
import { getUserByEmail, createUser } from '../store/users.js';
import { attachNewClientWorkspace } from '../store/workspaces.js';
import { sendSignupApprovedEmail } from '../report/email.js';
import { appOrigin } from './lib/app-url.js';
import { listPendingSignupRequests, listAwaitingVerification, getSignupRequestById, markSignupRequestReviewed, issueVerificationToken } from '../store/signup-requests.js';
import { getLatestAgentRuns } from '../store/agent-runs.js';
import { getProductGrowthConfig, saveProductGrowthConfig, setProspectDiscoveryEnabled, ensureCrmWebhookToken } from '../store/product-growth-config.js';
import { GOAL_TYPES, createGoal, listGoals, getGoal, updateGoal, setGoalStatus } from '../store/site-goals.js';
import { getProductFunnel } from '../store/product-funnel.js';
import { provisionProductTenant } from '../lib/product-onboarding.js';
import { callLLMForJson } from '../llm.js';
import { setOnboardingBaseline } from '../store/upsert.js';
import { safeMessage } from '../lib/errors.js';
import { startFullSiteAudit } from '../agents/lib/bulk-audit.js';
import { runSiteDiscoveryIfDue, runDailyIngestForSite, runDailyAgentAnalysisForSite, queueDesignAgentDerivationForSite, queueDesignProfileDerivationForOnboarding, runGeoAuditIfDue, runAiRecommendationIfDue } from '../job.js';
import { buildReviewReport } from '../agents/lib/review-report.js';
import { buildBaselineReport } from '../agents/lib/baseline-report.js';
import { buildDesignReviewReport } from '../agents/lib/design-review.js';
import { buildGrowthSummary } from '../agents/lib/growth-summary.js';
import { recordAuditEvent } from '../store/admin/audit-log.js';
import { readSharedDomain, validateSharedDomain, applyToUrlFileMap } from '../lib/shared-domain-settings.js';
import { runDiscovery } from '../discovery/run-discovery.js';
import { auditSite } from '../scripts/audit-url-file-map.js';
import { persistDerivedContentConfig } from '../lib/derive-repo-content-config.js';
import { ensureAnalystClient, assessTenantReadiness } from '../lib/tenant-provisioning.js';

// Client provisioning, exposed as real routes for the first time this
// session — previously only reachable via server/scripts/create-client.js /
// connect-site.js / connect-repo.js (still preserved, still work, used by
// this same underlying db.js functions). Staff-only (requirePlatformRole),
// so gated identically to every other AI Growth Platform route.
const router = Router();
router.use(requireAuth, requirePlatformRole('platform_admin'));

const GSC_PROPERTY_RE = /^(sc-domain:.+|https?:\/\/.+)$/;

// Every site, with onboarding status surfaced plainly (not hidden) so staff
// can see who's connected vs. still awaiting real GSC/GA4 access from the
// client — a real, sometimes-days-long external step, not a bug if it sits
// unconnected for a while. `connected` and `baselined` are deliberately
// separate signals — a site can have real GSC/GA4 properties saved
// (`connected`) while its baseline audit never actually completed
// (`!baselined`, e.g. Google access hadn't propagated yet on first attempt,
// or the site predates this whole flow) — see POST .../retry-baseline below.
// Names test suites insert as throwaway `sites` fixtures (see e.g.
// server/design-agent/worker.test.js). Each of those tests cleans up after
// itself in an `after()` hook, but a hard-killed run (a dev restart or
// aborted CI job) skips that hook and leaves the row behind permanently —
// filtered here so staff-facing client lists don't accumulate that debris.
const TEST_FIXTURE_SITE_NAMES = new Set(['design-agent-worker.test.js fixture']);

router.get('/internal/clients', async (req, res, next) => {
  try {
    const sites = (await listSites()).filter((s) => !TEST_FIXTURE_SITE_NAMES.has(s.name));
    // Latest GA4 install live-check outcome per project (a GA4 row is the one whose expected tracking ID is a G- measurement ID;
    // the finding id says 'analytics', not 'ga4', so it cannot be used to tell GA4 from Pixel), so the list can say where GA4 really is. Best effort: without it the
    // state is simply "installation pending", never a false "verified".
    const installByGa4Site = new Map();
    try {
      const { rows } = await dbQuery(
        `SELECT DISTINCT ON (site_id) site_id, outcome FROM fix_verifications WHERE generator_id = 'analytics-install' AND expected->>'trackingId' LIKE 'G-%' ORDER BY site_id, created_at DESC`,
      );
      for (const r of rows) installByGa4Site.set(r.site_id, r.outcome);
    } catch { /* readiness falls back to the stored ids alone */ }
    res.json(sites.map((s) => ({
      id: s.id, name: s.name, websiteDomain: s.website_domain, timezone: s.timezone,
      propertyType: s.property_type,
      workspaceId: s.workspace_id ?? null,
      connected: !!(s.gsc_property && s.ga4_property_id),
      baselined: !!s.onboarded_at,
      repoConnected: !!(s.repo_owner && s.repo_name),
      repoOwner: s.repo_owner,
      repoName: s.repo_name,
      githubPatEnvVar: s.github_pat_env_var,
      githubAppInstallationId: s.github_app_installation_id,
      onboardedAt: s.onboarded_at, createdAt: s.created_at,
      oauthMaxPermissionLevel: s.oauth_max_permission_level,
      visibleFaqCap: s.visible_faq_cap,
      visibleFaqBaseline: s.visible_faq_baseline,
      authorName: s.author_name,
      authorRole: s.author_role,
      authorUrl: s.author_url,
      requireVisibleByline: s.require_visible_byline,
      autoRemediationEnabled: s.auto_remediation_enabled,
      autoRemediationDailyLimit: s.auto_remediation_daily_limit,
      ga4MeasurementId: s.ga4_measurement_id,
      ga4Readiness: ga4Readiness(s, installByGa4Site.get(s.id) ?? null),
      facebookPixelId: s.facebook_pixel_id,
      status: s.status,
      deactivatedAt: s.deactivated_at,
      deletedAt: s.deleted_at,
    })));
  } catch (e) { next(e); }
});

// "All Clients" toggle on the Milestones page (web/src/pages/GrowthReport.jsx,
// staff-only) — every onboarded site's AI-projected growth trajectory in one
// request. Sites with no real baseline are skipped rather than shown broken,
// same honesty rule buildGrowthReport itself applies for a single site.
// Deliberately uses the lighter buildGrowthSummary (3 queries/site), not
// buildGrowthReport (9-10 queries/site) — this view doesn't need full
// historical series, just the current-vs-projected numbers.
router.get('/internal/clients/growth-summary', async (req, res, next) => {
  try {
    const sites = await listSites();
    // A removed (soft-deleted) project keeps its rows but is no longer a client; only that status is excluded.
    const onboarded = sites.filter((s) => s.onboarded_at && s.status !== 'soft_deleted');
    const summaries = await Promise.all(onboarded.map(buildGrowthSummary));
    res.json(summaries);
  } catch (e) { next(e); }
});

// Step 1 — create the site + its first login. GSC/GA4 intentionally left
// unconnected (same as createClientSite always has) — this is a real,
// separate step (below) since it depends on the client granting access,
// which doesn't happen at the same moment as deciding to onboard them.
// A brand-new client gets its own workspace (the site becomes its first project,
// the new login its owner). Never fails client creation: until the workspace
// exists the login still works through the legacy home-site rule in
// decideSiteAccess; it just will not appear in the workspace switcher.
async function giveNewClientWorkspace(site, user) {
  try {
    await attachNewClientWorkspace({ site, userId: user.id });
  } catch (err) {
    console.error(`[clients] workspace for site #${site.id} could not be created:`, err.message);
  }
}

router.post('/internal/clients', async (req, res, next) => {
  try {
    const {
      name, websiteDomain, timezone, email, password, propertyType,
      // Product-mode fields, all optional. Passing none keeps this route's
      // behaviour exactly as it was; passing any means the tenant is
      // provisioned in the same request instead of through three separate
      // admin routes nobody is reminded to visit.
      industry, markets, icpSignals, conversionEvent, goals, capabilities,
    } = req.body || {};
    if (!name || !String(name).trim()) return res.status(400).json({ error: 'name is required.' });
    if (!email || !password) return res.status(400).json({ error: 'email and password are required for the client\'s first login.' });
    if (String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    if (propertyType !== undefined && propertyType !== 'website' && propertyType !== 'product') {
      return res.status(400).json({ error: 'propertyType must be "website" or "product".' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await getUserByEmail(normalizedEmail);
    if (existing) return res.status(409).json({ error: `A user with email "${normalizedEmail}" already exists.` });

    const site = await createClientSite({ name: String(name).trim(), websiteDomain, timezone, propertyType });
    try {
      const passwordHash = await bcrypt.hash(password, 10);
      const created = await createUser({ siteId: site.id, email: normalizedEmail, passwordHash });
      await giveNewClientWorkspace(site, created);
    } catch (err) {
      // Site is left in place (harmless — nothing ingests against it until
      // connected below) — same recovery shape create-client.js documents.
      const { message } = safeMessage('clients.createClient', err, 'the login could not be created');
      return res.status(500).json({ error: `Site #${site.id} was created, but ${message} — finish it via \`npm run create-client -- <email> <password> --site-id ${site.id}\`.`, siteId: site.id });
    }

    // Provision the product side in the same request. Everything here is
    // independently optional and every step reports its own outcome, so a
    // partially-known tenant is provisioned as far as it can be rather than
    // created and then left inert — which was the previous behaviour, and
    // the reason a product tenant could log in fine and ship nothing.
    //
    // Never fails the creation: the site and the login already exist and are
    // the irreversible part. `provisioning` is returned so the console can
    // show exactly what landed and what still needs a human.
    let provisioning = null;
    if (site.property_type === 'product') {
      provisioning = await provisionProductTenant(site, {
        industry: typeof industry === 'string' ? industry : null,
        markets: Array.isArray(markets) ? markets : null,
        icpSignals: Array.isArray(icpSignals) ? icpSignals : null,
        conversionEvent: typeof conversionEvent === 'string' ? conversionEvent : null,
        goals: Array.isArray(goals) ? goals : [],
        capabilities: Array.isArray(capabilities) ? capabilities : [],
      }).catch((err) => {
        const { message } = safeMessage('clients.provisionProductTenant', err, 'product provisioning could not run');
        return { ok: false, steps: [], failed: [{ step: 'provisioning', ok: false, error: message }] };
      });
    }

    await recordAuditEvent(req, {
      action: 'tenant.created',
      targetType: 'site',
      targetId: String(site.id),
      tenantSiteId: site.id,
      tenantName: site.name,
      metadata: {
        name: site.name, websiteDomain: site.website_domain, email: normalizedEmail,
        ...(provisioning ? { provisioned: provisioning.ok, provisioningFailed: provisioning.failed.map((s) => s.step) } : {}),
      },
      success: true,
    });

    res.status(201).json({
      id: site.id, clientNumber: site.client_number, name: site.name, websiteDomain: site.website_domain,
      timezone: site.timezone, propertyType: site.property_type, connected: false,
      ...(provisioning ? { provisioning } : {}),
    });
  } catch (e) { next(e); }
});

// Real, pending prospective-client submissions from the public
// POST /signup-requests route (server/routes/login.js) — never a real
// account until approved below.
router.get('/internal/signup-requests', async (req, res, next) => {
  try {
    const requests = await listPendingSignupRequests();
    res.json(requests.map((r) => ({
      id: r.id, companyName: r.company_name, websiteDomain: r.website_domain,
      contactEmail: r.contact_email, message: r.message, createdAt: r.created_at,
      fullName: r.full_name, role: r.role, heardFrom: r.heard_from,
    })));
  } catch (e) { next(e); }
});

// Approve — turns a stored sign-up request into a LOGIN, nothing more. It no
// longer creates a site or workspace: the person signs in to an empty account
// and creates their own workspace and projects, connecting Google and GitHub
// themselves. Uses the request's already-real bcrypt hash directly (never
// re-hashed, never re-typed by staff) since the prospective client set their
// own password at request time. Re-checks email uniqueness since a request can
// sit pending long enough for the email to be taken another way in the
// meantime.
router.post('/internal/signup-requests/:id/approve', async (req, res, next) => {
  try {
    const requestId = Number(req.params.id);
    const request = await getSignupRequestById(requestId);
    if (!request) return res.status(404).json({ error: `No signup request found with id ${requestId}.` });

    const existing = await getUserByEmail(request.contact_email);
    if (existing) return res.status(409).json({ error: `A user with email "${request.contact_email}" already exists.` });

    // Atomic claim BEFORE creating anything — closes the real race where two
    // staff approving the same request within milliseconds of each other
    // could otherwise both pass a read-only status check and each create a
    // full duplicate site (see markSignupRequestReviewed's guard).
    const claimed = await markSignupRequestReviewed(requestId, 'approved');
    if (!claimed) {
      const current = await getSignupRequestById(requestId);
      return res.status(409).json({ error: `This request was already ${current?.status}.` });
    }

    // Approval creates NOTHING yet. It marks the request approved and emails a one-time link to the
    // address that signed up; the login is created when that link is used (see
    // consumeVerificationToken), so an account can only ever exist for an inbox someone has
    // actually read. They then sign in to an empty account and create their own workspace and
    // projects (migration 198 makes users.site_id optional for exactly this).
    const sent = await sendConfirmation(req, claimed);
    await recordAuditEvent(req, {
      action: 'signup_request.approved',
      targetType: 'signup_request',
      targetId: String(requestId),
      metadata: { signupRequestId: requestId, companyName: request.company_name, contactEmail: request.contact_email, awaitingEmailConfirmation: true },
      success: true,
    });

    res.status(201).json({ awaitingVerification: true, requestId, email: request.contact_email, companyName: request.company_name, ...sent });
  } catch (e) { next(e); }
});

// Mints a fresh one-time link for an approved request and emails it. A failed send must not undo the
// approval, so it is reported back instead of thrown and staff can resend. When mail is not configured
// on a NON-production server (a laptop), the link is returned so the flow can be tried without email;
// in production it is never returned, only emailed.
async function sendConfirmation(req, request) {
  const token = await issueVerificationToken(request.id);
  if (!token) return { emailSent: false };
  const signInUrl = `${appOrigin(req)}/login?token=${encodeURIComponent(token)}`;
  let emailSent = false;
  try {
    emailSent = await sendSignupApprovedEmail({ companyName: request.company_name, contactEmail: request.contact_email, signInUrl });
  } catch (err) {
    console.error(`[clients] confirmation email for signup request ${request.id} failed:`, err.message);
  }
  return { emailSent, ...(!emailSent && process.env.NODE_ENV !== 'production' ? { devConfirmUrl: signInUrl } : {}) };
}

// Approved, but the person has not confirmed their email yet. Lets staff resend the link (a new
// link replaces the old one, so a stale email stops working).
router.get('/internal/signup-requests/awaiting', async (req, res, next) => {
  try {
    const rows = await listAwaitingVerification();
    res.json(rows.map((r) => ({ id: r.id, companyName: r.company_name, contactEmail: r.contact_email, approvedAt: r.reviewed_at, expired: r.verify_expires_at ? new Date(r.verify_expires_at) <= new Date() : false })));
  } catch (e) { next(e); }
});

router.post('/internal/signup-requests/:id/resend', async (req, res, next) => {
  try {
    const request = await getSignupRequestById(Number(req.params.id));
    if (!request || request.status !== 'approved' || request.verified_at) return res.status(404).json({ error: 'There is nothing to resend for that request.' });
    const sent = await sendConfirmation(req, request);
    await recordAuditEvent(req, {
      action: 'signup_request.confirmation_resent', targetType: 'signup_request', targetId: String(request.id),
      metadata: { signupRequestId: request.id, contactEmail: request.contact_email }, success: true,
    });
    res.json({ email: request.contact_email, ...sent });
  } catch (e) { next(e); }
});

router.post('/internal/signup-requests/:id/reject', async (req, res, next) => {
  try {
    const requestId = Number(req.params.id);
    const request = await getSignupRequestById(requestId);
    if (!request) return res.status(404).json({ error: `No signup request found with id ${requestId}.` });

    const reviewed = await markSignupRequestReviewed(requestId, 'rejected');
    if (!reviewed) {
      const current = await getSignupRequestById(requestId);
      return res.status(409).json({ error: `This request was already ${current?.status}.` });
    }

    await recordAuditEvent(req, {
      action: 'signup_request.rejected',
      targetType: 'signup_request',
      targetId: String(requestId),
      tenantName: request.company_name,
      metadata: { signupRequestId: requestId, companyName: request.company_name, contactEmail: request.contact_email },
      success: true,
    });

    res.json({ ok: true });
  } catch (e) { next(e); }
});

// Shared by /connect and /retry-baseline below — real site discovery + real
// data ingestion + one real baseline agent analysis, then stamps
// onboarded_at/baseline_run_id from that real run. Every number returned
// here is real — a sparse brand-new property will honestly show low/
// insufficient-data findings, never a placeholder while something is
// secretly still pending. Returns `{error, discovery}` (no throw) on a real
// ingestion failure so the caller can decide the HTTP status.
// Exported for the self-serve project flow (routes/projects.js), which runs the
// SAME sequence rather than a second copy of it — a divergence here would mean a
// client-run baseline quietly doing less than a staff-run one.
export async function runBaselineSequence(siteId, site) {
  // One baseline per project at a time, across processes and browsers: it re-runs every
  // analysis agent and costs real money, and a reopened popup or a refresh used to start a
  // second copy while the first was still going. A second caller gets { running: true }.
  const locked = await withJobLock(baselineLockKey(siteId), () => runBaselineSequenceUnlocked(siteId, site));
  if (!locked.ran) return { running: true, error: 'A baseline is already running for this project.' };
  return locked.result;
}

export const baselineLockKey = (siteId) => jobKeyFor('baseline', siteId);

async function runBaselineSequenceUnlocked(siteId, site) {
  // Design-integrity-gate proposal, change 01: the design read LEADS
  // onboarding, queued before anything else, so the browser capture runs
  // while discovery/ingestion/the site audit below are still working — by
  // the time the rest of this sequence finishes, the profile is usually
  // ready for staff to review. Fire-and-forget like startFullSiteAudit
  // further down: a queue-insert failure must never fail onboarding itself,
  // and needs only a reachable live URL — no repo, no auto-remediation
  // grant (queueDesignProfileDerivationForOnboarding is deliberately
  // repo-independent; see its own comment in job.js for why gating it on
  // either would deadlock the whole design-review gate on itself).
  queueDesignProfileDerivationForOnboarding(site).catch((err) => {
    console.error(`[clients] site ${siteId} onboarding design-profile derivation failed to queue:`, err.message);
  });

  // Register the Data Analyst side of this tenant before anything reads it.
  // The Python nightly pipeline (ingest -> stats -> anomalies -> forecasts ->
  // insights -> forecast_risk recommendations) iterates `clients` rows keyed
  // by this same site id, and nothing in the Node onboarding path ever
  // created that row — so every tenant onboarded through this flow silently
  // had no forecasting at all. Best-effort like every other step here: a
  // failure must not fail onboarding, but it is logged loudly rather than
  // swallowed, and assessTenantReadiness reports it as a blocking gap.
  const analyst = await ensureAnalystClient(site);
  if (!analyst.ok) {
    console.error(`[clients] site ${siteId} Data Analyst client not provisioned (${analyst.reason}) — this tenant will have no forecasts or anomaly detection until it is.`);
  }

  // Real site structure first — independent of GSC/GA4 having any data
  // yet, works off the live site itself (sitemap + crawl).
  const discovery = await runSiteDiscoveryIfDue(site).catch((err) => {
    console.error(`[clients] site ${siteId} baseline discovery failed:`, err.message);
    return null;
  });

  // What this client actually sells, read from their own site and PROPOSED for review. Everything downstream of it —
  // market research, gap relevance, competitor footprints — is grounded in this list, and until now it was typed in by
  // hand, so a client onboarded quickly simply had none and paid research refused to run for them. Best-effort and
  // never fatal: a vague homepage or a model outage means no proposals, not a failed onboarding. Skipped entirely when
  // any capability already exists, so re-running a baseline never adds to a list a person has curated.
  const proposedCaps = await import('../lib/capability-discovery.js')
    .then((m) => m.discoverCapabilitiesIfNone(site))
    .catch((err) => {
      console.error(`[clients] site ${siteId} capability discovery failed:`, err.message);
      return null;
    });

  // A new client otherwise has no business profile until someone presses Refresh. Only when there is none, so a reviewed one is never touched.
  await import('../lib/business-profile.js')
    .then(async (bp) => {
      if (await bp.getCurrentBusinessProfile(siteId)) return null;
      return (await import('../lib/business-intelligence.js')).refreshBusinessProfile(siteId, { reason: 'onboarding' });
    })
    .catch((err) => console.error(`[clients] site ${siteId} business profile read failed:`, err.message));
  if (proposedCaps?.proposed) console.log(`[clients] site ${siteId}: proposed ${proposedCaps.proposed} capability(ies) for review.`);

  // Real historical GSC/GA4 data — if the platform's Google account
  // hasn't actually been granted access yet, this fails honestly here
  // rather than silently proceeding to a baseline with no real data.
  let ingestion;
  try {
    ingestion = await runDailyIngestForSite(site);
  } catch (err) {
    const { message } = safeMessage('clients.runBaselineSequence', err, 'GSC/GA4 data could not be fetched right now');
    return {
      error: `Couldn't fetch real GSC/GA4 data — ${message}. Confirm the platform's Google account has been granted access to this exact property, then retry — nothing was fabricated in place of this.`,
      discovery,
    };
  }

  // Does the client's repository have a stage branch? If so, record it so the routing rule (light edits to main; new pages, blogs and
  // site-wide fixes to stage) works for this client without anyone configuring it. Never overwrites a person's setting.
  await import('../lib/stage-branch.js')
    .then((m) => m.detectStageBranch(site))
    .catch((err) => console.error(`[clients] site ${siteId} stage-branch detection failed:`, err.message));

  // Which industry is this project in? Decided here, from the data just ingested, with nobody clicking anything: applied only
  // when two signals agree (server/lib/industry-detect.js). The agents below and the baseline report read the result.
  const industry = await import('../lib/industry-detect.js').then((m) => m.runIndustryDetection(site));

  const analysis = await runDailyAgentAnalysisForSite(site);
  const [execRun] = await getLatestAgentRuns(siteId, ['executive-report']);
  if (execRun) await setOnboardingBaseline(siteId, execRun.id);

  // AI-visibility score for the baseline report's "How AI Search Engines
  // See You" page — must run AFTER ingestion above (it reads this site's
  // real GSC page performance, getSearchPerformanceRange) and BEFORE
  // buildBaselineReport below (which reads this run back via
  // getLatestAgentRuns). Otherwise every newly onboarded site's day-0
  // report would show "not yet measured" for that page until the next
  // Monday's weekly geo-audit cron caught up — the exact page this report
  // exists to make a strong first impression with. Awaited, not fire-and-
  // forget: it scores at most 20 already-fetched top pages (geo-audit.js's
  // MAX_PAGES), not a full-site crawl, so it's the same order of latency as
  // the ingestion/analysis steps already awaited above. Best-effort — same
  // "must never fail onboarding itself" discipline as every step here.
  await runGeoAuditIfDue(site).catch((err) => {
    console.error(`[clients] site ${siteId} onboarding GEO audit failed:`, err.message);
  });

  // The first AI-answer check, so a new client starts with a real "do AI assistants name you?" reading instead of waiting for the
  // monthly run. runAiRecommendationIfDue skips a site that already has a recent check, and does nothing unless the server has the
  // AI_RECOMMENDATION_ENABLED switch and a provider key (the agent says "insufficient data" then). Awaited so the Industry page and
  // the baseline report see it; best-effort like every step here.
  await runAiRecommendationIfDue(site).catch((err) => {
    console.error(`[clients] site ${siteId} onboarding AI-answer check failed:`, err.message);
  });

  // The client-facing "day 0" document (server/migrations/150_baseline_reports.sql) —
  // a single LLM call, not a slow crawl, so this is awaited like
  // ingestion/analysis above rather than fire-and-forget like the full site
  // audit below. A failure here must never fail onboarding itself; staff can
  // retry via the "Generate Now" route or generate-baseline-report.js.
  const baselineReport = await buildBaselineReport(siteId).catch((err) => {
    console.error(`[clients] site ${siteId} baseline report generation failed:`, err.message);
    return null;
  });

  // Phase 1 project memory: write this project's first memory versions now that the baseline report exists, so it
  // starts life with a recorded starting point instead of waiting for the next job to notice it. Best-effort like every
  // step here: it only reads existing tables and a failure must never fail onboarding. Sections that are not ready yet
  // (the design capture above is queued, not finished) are simply skipped and picked up by a later snapshot.
  await import('../lib/project-memory.js')
    .then((m) => m.snapshotProjectMemory(siteId, { reason: 'onboarding' }))
    .catch((err) => { console.error(`[clients] site ${siteId} project-memory init failed:`, err.message); });

  // Real "where you stand today" findings for Milestones — fire-and-forget
  // like the manual /site-audit trigger: resolves once the audit_runs row
  // exists, the actual crawl+audit keeps running well past this request's
  // response. Best-effort — a failed audit start shouldn't fail onboarding
  // itself, same as the discovery step above.
  startFullSiteAudit(siteId, { triggeredBy: 'onboarding' }).catch((err) => {
    console.error(`[clients] site ${siteId} onboarding site audit failed to start:`, err.message);
  });

  const today = new Date().toISOString().slice(0, 10);
  const healthScore = await getHealthScoreOnOrBefore(siteId, today);
  const finalSite = await getSiteById(siteId);

  return {
    site: { id: finalSite.id, name: finalSite.name, onboardedAt: finalSite.onboarded_at, baselineRunId: finalSite.baseline_run_id },
    discovery, ingestion, industry, analysis, healthScore, baselineReport, analyst,
    // What this tenant still needs before it runs end to end, in the same
    // response that reports onboarding "succeeded" — so a half-provisioned
    // tenant is visible at the moment it is created, not weeks later when
    // nothing has shipped.
    readiness: await assessTenantReadiness(finalSite).catch(() => null),
  };
}

// Step 2 — connect real GSC/GA4 properties, then immediately (not "next
// week's cron") run the real baseline sequence above.
router.post('/internal/clients/:id/connect', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const { gscProperty: rawGscProperty, ga4PropertyId: rawGa4PropertyId, reportEmailTo } = req.body || {};
    const gscProperty = String(rawGscProperty || '').trim();
    const ga4PropertyId = String(rawGa4PropertyId || '').trim();

    if (!gscProperty || !GSC_PROPERTY_RE.test(gscProperty)) {
      return res.status(400).json({ error: 'gscProperty must be the exact string from Search Console → Settings → Property (e.g. "sc-domain:example.com" or a full URL).' });
    }
    if (!ga4PropertyId || !/^\d+$/.test(ga4PropertyId)) {
      return res.status(400).json({ error: 'ga4PropertyId must be the numeric GA4 property ID (GA4 Admin → Property Settings).' });
    }

    const recipients = parseRecipients(reportEmailTo);
    if (!recipients.ok) return res.status(400).json({ error: `reportEmailTo: ${recipients.error}` });

    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    let site;
    try {
      site = await updateSiteConnection({ siteId, gscProperty, ga4PropertyId, reportEmailTo: reportEmailTo === undefined ? undefined : recipients.value });
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'Another site is already connected to this exact GSC + GA4 property pair.' });
      }
      throw err;
    }

    await recordAuditEvent(req, {
      action: 'tenant.connected',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { gscProperty, ga4PropertyId, reportEmailTo: reportEmailTo || null },
      success: true,
    });

    const result = await runBaselineSequence(siteId, site);
    if (result.error) return res.status(422).json({ ...result, site });
    res.json(result);
  } catch (e) { next(e); }
});

// Retry — for a site whose GSC/GA4 properties are already saved but the
// baseline never actually completed: `connected: true, baselined: false` in
// the client list above. Real, observed causes: the client's Google access
// hadn't propagated yet on the first /connect attempt (a real 422 above), or
// the site was provisioned via the old CLI scripts before this flow existed.
// Re-runs the exact same real sequence, using the already-saved properties —
// no re-validation/re-save of GSC/GA4 needed.
router.post('/internal/clients/:id/retry-baseline', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const site = await getSiteById(siteId);
    if (!site) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    if (!site.gsc_property || !site.ga4_property_id) {
      return res.status(400).json({ error: 'This site has no GSC/GA4 properties connected yet — use Connect first, not Retry.' });
    }

    const result = await runBaselineSequence(siteId, site);

    await recordAuditEvent(req, {
      action: 'tenant.baseline_retried',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { baselineSucceeded: !result.error },
      success: true,
    });

    if (result.error) return res.status(422).json({ ...result, site });
    res.json(result);
  } catch (e) { next(e); }
});

// Optional step 3 — GitHub repo config for the Action Center's PR-apply
// flow. Genuinely optional (many clients won't need it on day one) —
// separate from the required GSC/GA4 connect step above. On a genuinely
// first-time connection, this is also the single moment a tenant enters full
// autonomy: see the auto_remediation_enabled block below.
router.post('/internal/clients/:id/connect-repo', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { repoOwner, repoName, repoUrl, repoDefaultBranch, techStack, githubPatEnvVar, githubAppInstallationId, urlFileMap } = req.body || {};
    if (!repoOwner || !repoName) return res.status(400).json({ error: 'repoOwner and repoName are required.' });

    // Mirrors connect-repo.js's own validation: an integer id, or null/'none'
    // to move the site back onto its PAT. Left undefined, the existing value
    // (often auto-populated by the GitHub App installation webhook, see
    // webhooks.js) is untouched.
    let parsedGithubAppInstallationId;
    if (githubAppInstallationId === undefined) {
      parsedGithubAppInstallationId = undefined;
    } else if (githubAppInstallationId === null || githubAppInstallationId === '' || githubAppInstallationId === 'none') {
      parsedGithubAppInstallationId = null;
    } else {
      parsedGithubAppInstallationId = Number(githubAppInstallationId);
      if (!Number.isInteger(parsedGithubAppInstallationId)) {
        return res.status(400).json({ error: 'githubAppInstallationId must be an integer (or null/"none" to clear it).' });
      }
    }

    // A real HTTP surface (not a trusted local CLI operator) — validate the
    // hand-authored mapping actually parses before it's saved, same
    // "never silently accept something malformed" discipline as the
    // GSC/GA4 format checks above. Accepts either an already-parsed object
    // (the UI's own JSON.parse) or a raw string, so this route is safe to
    // call either way.
    let parsedUrlFileMap;
    if (urlFileMap === undefined || urlFileMap === null || urlFileMap === '') {
      parsedUrlFileMap = undefined;
    } else if (typeof urlFileMap === 'object') {
      parsedUrlFileMap = urlFileMap;
    } else {
      try {
        parsedUrlFileMap = JSON.parse(urlFileMap);
      } catch {
        return res.status(400).json({ error: 'urlFileMap is not valid JSON — check for a trailing comma or unmatched bracket.' });
      }
    }

    let site = await updateSiteRepoConfig({ siteId, repoOwner, repoName, repoUrl, repoDefaultBranch, techStack, githubPatEnvVar, githubAppInstallationId: parsedGithubAppInstallationId, urlFileMap: parsedUrlFileMap });

    // A move to a DIFFERENT repository (unless the staff member supplied the new map in this same request, which they then own): the old map, design
    // profile and templates no longer describe this repo. Keep them under _previousRepo and clear them so the design is re-read and the map rebuilt.
    if (isRepoSwitch(existing, site) && parsedUrlFileMap === undefined) {
      try {
        await applyRepoSwitchReset(siteId, { from: `${existing.repo_owner}/${existing.repo_name}`, to: `${site.repo_owner}/${site.repo_name}` }, { patch: patchUrlFileMap });
        site = (await getSiteById(siteId)) || site;
        await recordAuditEvent(req, {
          action: 'tenant.repo_switched', targetType: 'site', targetId: String(siteId), tenantSiteId: siteId, tenantName: site.name,
          metadata: { from: `${existing.repo_owner}/${existing.repo_name}`, to: `${site.repo_owner}/${site.repo_name}`, mapKeptUnder: '_previousRepo' }, success: true,
        });
      } catch (err) {
        console.error(`[clients] repo switch cleanup failed for site ${siteId}:`, err.message);
      }
    }

    // Full onboarding autonomy: a genuinely first-time repo connection
    // automatically grants the same consent the platform_admin-only
    // /auto-remediation route below exists to collect by hand — no separate
    // manual click, no per-tenant setup, so every newly onboarded client
    // enters the self-healing/auto-remediation pipeline the moment its repo
    // is connected. See shouldAutoEnableOnConnect's own comment for why this
    // is scoped to first connections only.
    if (shouldAutoEnableOnConnect({ existing, site })) {
      site = await updateSiteAutoRemediation({ siteId, enabled: true, dailyLimit: site.auto_remediation_daily_limit });
      await recordAuditEvent(req, {
        action: 'tenant.auto_remediation_enabled',
        targetType: 'site',
        targetId: String(siteId),
        tenantSiteId: siteId,
        tenantName: site.name,
        metadata: { enabled: true, dailyLimit: site.auto_remediation_daily_limit, autoEnabledAtOnboarding: true },
        success: true,
      });
    }

    // Best-effort: a repo connect must succeed even if this queue-insert
    // fails, since the 06:00 daily sweep (job.js) picks up any site still
    // missing a profile as a fallback. This just removes the wait for sites
    // connected mid-day.
    queueDesignAgentDerivationForSite(site).catch((err) =>
      console.error(`[clients] could not queue design-profile derivation for site ${site.id}:`, err.message)
    );

    // Automatic repo discovery (mirrors connect-repo.js's CLI path — see its
    // own comment): inspects the connected repo, detects its real framework
    // and routing structure, and writes only what it can prove by reading
    // the result back through the production resolvers. Runs whether or not
    // this request supplied a hand-authored urlFileMap, so a UI-driven
    // connect gets the same automatic mapping the CLI does — no separate
    // manual step. Best-effort: must not fail the connect-repo request.
    let lastDiscovery = null;
    try {
      lastDiscovery = await runDiscovery(site);
      if (lastDiscovery.ok) site = (await getSiteById(siteId)) || site;
    } catch (err) {
      console.error(`[clients] repo discovery failed for site ${site.id}:`, err.message);
    }

    // renderCapabilities + newContentTargets, derived from that same
    // discovery result — same as connect-repo.js's CLI path (see its own
    // comment). Previously only reachable by hand-authoring urlFileMap, which
    // is the single largest source of blocked autonomous work in production
    // (missing newContentTargets entries for landing-page/blog/legal pages).
    // Best-effort: must not fail the connect-repo request.
    if (lastDiscovery?.ok) {
      try {
        const content = await persistDerivedContentConfig(site, lastDiscovery);
        if (content.applied) site = content.site || site;
      } catch (err) {
        console.error(`[clients] render-capability/new-content-target derivation failed for site ${site.id}:`, err.message);
      }
    }

    // Same config-completeness check connect-repo.js's CLI already ran
    // automatically — this HTTP route never had it, so a UI-driven connect
    // could look "done" while still missing every generator's target.
    try {
      await auditSite(siteId);
    } catch (err) {
      console.error(`[clients] config-completeness check failed for site ${site.id}:`, err.message);
    }

    await recordAuditEvent(req, {
      action: 'tenant.repo_connected',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { repoOwner, repoName, repoDefaultBranch: repoDefaultBranch || null, techStack: techStack || null, githubAppInstallationId: site.github_app_installation_id },
      success: true,
    });

    res.json({
      id: site.id, repoOwner: site.repo_owner, repoName: site.repo_name,
      githubAppInstallationId: site.github_app_installation_id,
      autoRemediationEnabled: site.auto_remediation_enabled,
      autoRemediationDailyLimit: site.auto_remediation_daily_limit,
      readiness: await assessTenantReadiness(site).catch(() => null),
    });
  } catch (e) { next(e); }
});

// OAuth ceiling for this client's "Connect" flow (server/routes/oauth.js,
// server/routes/oauth-consent.js) — the one and only place this value is
// ever written. Deliberately excludes 'admin' from the accepted values (the
// DB CHECK constraint from migration 061 would reject it anyway, but
// failing here gives a clearer error than a raw constraint-violation would).
// See mcp-server/oauth-provider.js's computeEffectivePermissionLevel for how
// this is actually applied to an OAuth grant.
const OAUTH_POLICY_LEVELS = PERMISSION_LEVELS.filter((level) => level !== 'admin');

router.post('/internal/clients/:id/oauth-policy', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { oauthMaxPermissionLevel } = req.body || {};
    if (!OAUTH_POLICY_LEVELS.includes(oauthMaxPermissionLevel)) {
      return res.status(400).json({ error: `oauthMaxPermissionLevel must be one of: ${OAUTH_POLICY_LEVELS.join(', ')}.` });
    }

    const site = await updateSiteOauthPolicy({ siteId, oauthMaxPermissionLevel });

    await recordAuditEvent(req, {
      action: 'tenant.oauth_policy_updated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { oauthMaxPermissionLevel },
      success: true,
    });

    res.json({ id: site.id, oauthMaxPermissionLevel: site.oauth_max_permission_level });
  } catch (e) { next(e); }
});

// Sitewide ceiling on how many pages may get a visible on-page FAQ block
// (migration 071) — read by render-inspector.js's inspectRenderMode via
// countVisibleFaqPages (tool-injected count + visible_faq_baseline below) to
// keep visible FAQs selective across a site rather than appearing on every
// eligible page.
router.post('/internal/clients/:id/visible-faq-cap', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { visibleFaqCap } = req.body || {};
    if (!Number.isInteger(visibleFaqCap) || visibleFaqCap < 0) {
      return res.status(400).json({ error: 'visibleFaqCap must be a non-negative integer.' });
    }

    const site = await updateSiteVisibleFaqCap({ siteId, visibleFaqCap });

    await recordAuditEvent(req, {
      action: 'tenant.visible_faq_cap_updated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { visibleFaqCap },
      success: true,
    });

    res.json({ id: site.id, visibleFaqCap: site.visible_faq_cap });
  } catch (e) { next(e); }
});

// Re-plans merged blog posts that were recorded 'unverifiable' because the site had no urlPattern when they merged (agents/lib/verification-replan.js).
// DRY RUN unless the body says {"apply": true}; platform_admin only (router-level gate) and every call is written to the audit log. The worker, not this route, does the checking.
router.post('/internal/clients/:id/verification-replan', async (req, res, next) => {
  const siteId = Number(req.params.id);
  const apply = req.body?.apply === true;
  try {
    if (!Number.isInteger(siteId) || siteId < 1) return res.status(400).json({ error: 'The site id in the URL must be a whole number.' });
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    const excludeIds = Array.isArray(req.body?.excludeIds) ? req.body.excludeIds.filter(Number.isInteger) : [];
    const maxRows = Number.isInteger(req.body?.maxRows) && req.body.maxRows > 0 ? Math.min(req.body.maxRows, 50) : undefined;
    const by = req.userId ? `user:${req.userId}` : 'platform_admin';
    const report = await applyReplan(siteId, { db: pool, getSite: getSiteById, excludeIds, maxRows, dryRun: !apply, by });
    await recordAuditEvent(req, {
      action: apply ? 'verification.replan_applied' : 'verification.replan_dry_run',
      targetType: 'site', targetId: String(siteId), tenantSiteId: siteId, tenantName: existing.name,
      metadata: { runId: report.runId, written: report.written, wouldWrite: report.wouldWrite ?? null, rowIds: report.eligible.map((e) => e.id), held: report.held.length, excludeIds },
      success: true,
    });
    res.json(report);
  } catch (e) {
    await recordAuditEvent(req, { action: apply ? 'verification.replan_applied' : 'verification.replan_dry_run', targetType: 'site', targetId: String(siteId), tenantSiteId: siteId, success: false, errorMessage: e.message });
    if (/urlPattern|website domain|drift|not updated exactly once|in flight/.test(e.message)) return res.status(409).json({ error: e.message });
    next(e);
  }
});

router.post('/internal/clients/:id/verification-replan/:runId/rollback', async (req, res, next) => {
  const siteId = Number(req.params.id);
  const apply = req.body?.apply === true;
  try {
    if (!Number.isInteger(siteId) || siteId < 1) return res.status(400).json({ error: 'The site id in the URL must be a whole number.' });
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    const report = await rollbackReplan(siteId, String(req.params.runId), { db: pool, dryRun: !apply });
    await recordAuditEvent(req, {
      action: apply ? 'verification.replan_rolled_back' : 'verification.replan_rollback_dry_run',
      targetType: 'site', targetId: String(siteId), tenantSiteId: siteId, tenantName: existing.name,
      metadata: { runId: report.runId, restored: report.restored, notRestored: report.notRestored.map((n) => n.id) },
      success: true,
    });
    res.json(report);
  } catch (e) { next(e); }
});

// Universal Product Growth mode config (167_product_growth_config.sql) —
// only meaningful for a 'product' site, but readable/writable regardless
// (a 'website' site just never has anything read it). Generic across any
// product tenant: conversionEvent is free text (not hardcoded to
// booked_demo), markets/industries/icpSignals are arrays the site owner
// configures, crmConfig is opaque JSON for whichever external CRM is wired
// up. GET returns null fields when no row exists yet — same "absence means
// nothing configured, not an error" convention as site_seo_policy.
router.get('/internal/clients/:id/product-growth-config', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const config = await getProductGrowthConfig(siteId);
    res.json(config || {
      conversionEvent: null, markets: [], industries: [], icpSignals: [], crmConfig: {}, outreachEnabled: false,
    });
  } catch (e) { next(e); }
});

router.post('/internal/clients/:id/product-growth-config', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { conversionEvent, markets, industries, icpSignals, crmConfig, outreachEnabled } = req.body || {};
    await saveProductGrowthConfig(siteId, { conversionEvent, markets, industries, icpSignals, crmConfig, outreachEnabled });

    await recordAuditEvent(req, {
      action: 'tenant.product_growth_config_updated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: existing.name,
      metadata: { conversionEvent, outreachEnabled: !!outreachEnabled },
      success: true,
    });

    res.json(await getProductGrowthConfig(siteId));
  } catch (e) { next(e); }
});

// Own opt-in flag for prospect-discovery.js (Phase 3) — deliberately a
// separate route from the general config save above so it's never bundled
// into the same form submit as free-text fields, same "explicit opt-in,
// never inferred" discipline the Product Growth spec requires.
router.post('/internal/clients/:id/prospect-discovery', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { enabled } = req.body || {};
    await setProspectDiscoveryEnabled(siteId, !!enabled);

    await recordAuditEvent(req, {
      action: 'tenant.prospect_discovery_toggled',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: existing.name,
      metadata: { enabled: !!enabled },
      success: true,
    });

    res.json(await getProductGrowthConfig(siteId));
  } catch (e) { next(e); }
});

// Business Goals API (Stage 1 of the goal-driven-prioritization plan — see
// server/agents/lib/goal-alignment.js). Stage 2, the settings-drawer "Goals"
// tab (web/src/components/ClientDrawer.jsx), calls this CRUD surface, which
// follows the exact same shape as product-growth-config above (existence
// check -> validate -> store call -> audit event) and the same per-site
// scoping every store/site-goals.js function already enforces.
router.get('/internal/clients/:id/goals', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    res.json(await listGoals(siteId));
  } catch (e) { next(e); }
});

// Progress for a PRODUCT site's goals: the funnel counts (demos booked,
// trial signups, converted) read from prospects / trial_signups, with the
// headline picked from product_growth_config.conversion_event. 404 for a
// website tenant — it has no product funnel, and this must never invent one.
router.get('/internal/clients/:id/goals/progress', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    if (existing.property_type !== 'product') {
      return res.status(404).json({ error: 'Goal progress from the product funnel is only available for product sites.' });
    }
    const funnel = await getProductFunnel(siteId, { days: req.query.days });
    res.json({ goals: await listGoals(siteId), funnel });
  } catch (e) { next(e); }
});

router.post('/internal/clients/:id/goals', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { goalType, objective, targetBusinessArea, targetPagePatterns, primaryMetric, description, importance } = req.body || {};
    if (!GOAL_TYPES.includes(goalType)) return res.status(400).json({ error: `goalType must be one of: ${GOAL_TYPES.join(', ')}` });
    if (!objective || !String(objective).trim()) return res.status(400).json({ error: 'objective is required.' });

    const goal = await createGoal(siteId, { goalType, objective, targetBusinessArea, targetPagePatterns, primaryMetric, description, importance });

    await recordAuditEvent(req, {
      action: 'tenant.goal_created',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: existing.name,
      metadata: { goalId: goal.id, goalType, objective: goal.objective },
      success: true,
    });

    res.status(201).json(goal);
  } catch (e) { next(e); }
});

router.patch('/internal/clients/:id/goals/:goalId', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const goalId = Number(req.params.goalId);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    const existingGoal = await getGoal(siteId, goalId);
    if (!existingGoal) return res.status(404).json({ error: `No goal ${goalId} found for site ${siteId}.` });

    const { goalType, objective, targetBusinessArea, targetPagePatterns, primaryMetric, description, importance } = req.body || {};
    if (goalType !== undefined && !GOAL_TYPES.includes(goalType)) return res.status(400).json({ error: `goalType must be one of: ${GOAL_TYPES.join(', ')}` });
    if (objective !== undefined && !String(objective).trim()) return res.status(400).json({ error: 'objective cannot be blank.' });

    const goal = await updateGoal(siteId, goalId, { goalType, objective, targetBusinessArea, targetPagePatterns, primaryMetric, description, importance });

    await recordAuditEvent(req, {
      action: 'tenant.goal_updated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: existing.name,
      metadata: { goalId },
      success: true,
    });

    res.json(goal);
  } catch (e) { next(e); }
});

// Own dedicated toggle, same "explicit, single-purpose action" shape as
// prospect-discovery above — a settings UI can pause/reactivate a goal
// without resending its full form.
router.post('/internal/clients/:id/goals/:goalId/status', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const goalId = Number(req.params.goalId);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    const existingGoal = await getGoal(siteId, goalId);
    if (!existingGoal) return res.status(404).json({ error: `No goal ${goalId} found for site ${siteId}.` });

    const { status } = req.body || {};
    if (status !== 'active' && status !== 'paused') return res.status(400).json({ error: "status must be 'active' or 'paused'." });

    const goal = await setGoalStatus(siteId, goalId, status);

    await recordAuditEvent(req, {
      action: 'tenant.goal_status_changed',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: existing.name,
      metadata: { goalId, status },
      success: true,
    });

    res.json(goal);
  } catch (e) { next(e); }
});

// Stage 2b of the Business Goals plan: the custom-goal AI structure preview.
// Free text in, a proposed structure out — deliberately NEVER writes to
// site_goals. The brief is explicit an AI-structured goal must go through an
// explicit user Confirm step (the real POST /goals above, with
// goalType: 'custom') before it's saved; this endpoint only proposes.
const GOAL_STRUCTURE_SYSTEM = 'You turn a business owner\'s free-text description of a goal into a structured SEO/growth ' +
  'goal a recommendation-prioritization system can match findings against. Respond with ONLY a JSON object: ' +
  '{"objective": string, "targetBusinessArea": string|null, "targetPagePatterns": string[], "primaryMetric": string|null}. ' +
  '"objective" is a specific, one-sentence restatement of the goal (not the raw input verbatim). "targetBusinessArea" is a ' +
  'short label for the part of the business this serves (e.g. "Booking software product line"), or null if the text gives ' +
  'no real signal for one — never invent one. "targetPagePatterns" is 0-5 URL path patterns (bare paths like "/pricing" or ' +
  'prefix globs like "/blog/*") ONLY if the text names or clearly implies specific pages or a site section — an empty array ' +
  'is correct and expected when it does not, never guess a pattern. "primaryMetric" is a short label for what "success" ' +
  'looks like (e.g. "Organic bookings"), or null if unclear.';

export function validGoalStructureProposal(p) {
  return !!p && typeof p.objective === 'string' && p.objective.trim().length > 0
    && (p.targetBusinessArea === null || typeof p.targetBusinessArea === 'string')
    && Array.isArray(p.targetPagePatterns) && p.targetPagePatterns.every((s) => typeof s === 'string')
    && (p.primaryMetric === null || typeof p.primaryMetric === 'string');
}

router.post('/internal/clients/:id/goals/structure-preview', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { description } = req.body || {};
    if (!description || !String(description).trim()) return res.status(400).json({ error: 'description is required.' });

    const proposal = await callLLMForJson(GOAL_STRUCTURE_SYSTEM, String(description).trim(), {
      maxTokens: 300, generatorId: 'goal-structure-preview', siteId, validate: validGoalStructureProposal,
    });

    res.json({
      objective: proposal.objective.trim(),
      targetBusinessArea: proposal.targetBusinessArea?.trim() || null,
      targetPagePatterns: proposal.targetPagePatterns.map((s) => s.trim()).filter(Boolean),
      primaryMetric: proposal.primaryMetric?.trim() || null,
    });
  } catch (e) { next(e); }
});

// Generates (or returns the existing) per-site bearer token an external CRM
// presents to server/routes/crm-webhook.js — platform_admin only, inherited
// from this router's own requirePlatformRole gate, since this is a real
// secret with real access to this tenant's prospect data.
router.post('/internal/clients/:id/crm-webhook-token', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const token = await ensureCrmWebhookToken(siteId);

    await recordAuditEvent(req, {
      action: 'tenant.crm_webhook_token_issued',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: existing.name,
      success: true,
    });

    res.json({ crmWebhookToken: token });
  } catch (e) { next(e); }
});

// Consent for cross-client learned repair (migration 099): may this site be
// fixed automatically using a repair whose evidence comes from a DIFFERENT
// client's site.
//
// platform_admin only, inherited from this router's own
// requirePlatformRole('platform_admin') — not re-declared, same as every
// route in this file. That gate is the point here rather than an
// implementation detail: the blast radius is a real pull request against this
// client's repository, justified by something that happened on someone
// else's.
//
// Enabling is refused unless auto_remediation_enabled is already on. The two
// are separate consents and interceptWithLearnedRepairs requires both, so
// allowing this one alone would produce a setting that reads as enabled and
// can never do anything — the silent-inert failure this feature is most prone
// to. Disabling is always allowed.
router.post('/internal/clients/:id/learned-repair', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { enabled } = req.body || {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false.' });
    if (enabled && !existing.auto_remediation_enabled) {
      return res.status(400).json({
        error: 'Autonomous fixes are off for this site, so learned cross-client repairs could never run. Enable autonomous fixes first.',
      });
    }

    const site = await updateSiteLearnedRepair({ siteId, enabled });

    await recordAuditEvent(req, {
      action: enabled ? 'tenant.learned_repair_enabled' : 'tenant.learned_repair_disabled',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { enabled },
      success: true,
    });

    res.json({ id: site.id, learnedRepairEnabled: site.learned_repair_enabled });
  } catch (e) { next(e); }
});

// The switch for the unattended auto-remediation loop
// (agents/lib/auto-remediation.js): draft -> approve -> push branch -> open
// PR, every morning, with no human in the loop until the PR review itself.
//
// platform_admin only — inherited from this router's own
// requirePlatformRole('platform_admin') at the top of the file, not
// re-declared here, same as every other route in this file. That is
// deliberate for this one: the blast radius is real pull requests against a
// customer's own repository, so it is not a tenant-level self-service
// setting.
//
// Enabling is REFUSED when the site has no repo wired. Without that guard
// the switch would appear to work and then do nothing every morning —
// auto-remediation would run, reach approveAndPublishDraft, and fail per
// item with a GitHub error, burning the daily budget on a misconfiguration
// rather than saying so once, here, at the moment someone asks for it.
// (Live at the time of writing: 3 of 4 real client sites had no
// repo_owner/repo_name at all.)
// Exported and pure so the rules that decide whether a site may run
// unattended are unit-testable without an HTTP layer (this repo has no
// supertest convention). Returns null when the request is acceptable, or the
// customer-facing reason it isn't.
// Whether a connect-repo request (routes/clients.js's own /connect-repo
// route, above) should ALSO auto-grant the same auto_remediation_enabled
// consent the admin-only route just below normally collects by hand. Pure
// and exported, same reasoning as validateAutoRemediationRequest's own
// comment (no supertest convention in this repo — decision logic has to be
// testable on its own).
//
// `existing` is the site row from BEFORE this connect-repo request ran;
// `site` is the row AFTER updateSiteRepoConfig already saved the new repo
// config. Scoped to a genuinely FIRST connection (existing had no
// repo_owner/repo_name at all) — re-saving an already-connected site's repo
// config (a different owner/name, a refreshed url_file_map) must never
// silently re-flip this back on. There is no separate "an admin explicitly
// disabled this" flag in the schema, so this is the only way to avoid
// overwriting that decision: a site that already had a repo could only have
// auto_remediation_enabled=false because either nobody has enabled it yet
// (correct to grant now, but that already happened on ITS first connection)
// or a human turned it off on purpose (must never be silently reversed by a
// routine config edit). Reuses validateAutoRemediationRequest itself rather
// than duplicating its rules, so the two paths can never drift apart.
export function shouldAutoEnableOnConnect({ existing, site }) {
  const isFirstRepoConnection = !existing?.repo_owner && !existing?.repo_name;
  if (!isFirstRepoConnection || site?.auto_remediation_enabled) return false;
  const invalid = validateAutoRemediationRequest({
    enabled: true, dailyLimit: site?.auto_remediation_daily_limit, site,
  });
  return !invalid;
}

// The design-review-approve mirror of shouldAutoEnableOnConnect above.
// validateAutoRemediationRequest no longer requires a design review at all
// (see its own comment — that gate is now automated per-draft at ship time,
// not a whole-site precondition), so shouldAutoEnableOnConnect above already
// auto-grants on a first repo connection in the common case. This stays as a
// second, harmless auto-grant path for a site that connected its repo before
// a passing check existed, or was manually left disabled, and then has its
// design reviewed by a human choosing to use the optional review screen.
//
// `existing` is the site row from BEFORE this approval saved (`site` is the
// row after updateSiteDesignReview saved it) — scoped to a genuinely FIRST
// design-review approval for this site (existing.design_review_at was null)
// for the identical reason shouldAutoEnableOnConnect scopes to a first repo
// connection: a RE-approval (after a stale rescan) must never silently
// re-flip a switch a human may have deliberately turned off in between.
export function shouldAutoEnableOnDesignReviewApproval({ existing, site }) {
  const isFirstApproval = !existing?.design_review_at;
  if (!isFirstApproval || site?.auto_remediation_enabled) return false;
  const invalid = validateAutoRemediationRequest({
    enabled: true, dailyLimit: site?.auto_remediation_daily_limit, site,
  });
  return !invalid;
}

export function validateAutoRemediationRequest({ enabled, dailyLimit, site }) {
  if (typeof enabled !== 'boolean') return 'enabled must be true or false.';
  // Matches migration 101's own CHECK (>= 0) rather than inventing a second,
  // stricter bound the DB wouldn't enforce.
  if (!Number.isInteger(dailyLimit) || dailyLimit < 0) return 'dailyLimit must be a non-negative integer.';
  // Only blocks ENABLING. Disabling a site that somehow lost its repo config
  // must always be allowed — refusing to turn autonomy off would be the
  // wrong way round.
  if (enabled && !(site?.repo_owner && site?.repo_name)) {
    return 'This site has no GitHub repository connected, so autonomous fixes would have nowhere to open a pull request. Connect a repo first, then enable autonomy.';
  }
  // Human design sign-off is no longer a prerequisite here — a confirmed
  // role-mismatch (design-drift.js's verifyProfileRoles, the same check that
  // catches the zunkireelabs.com incident class) is now validated
  // automatically, per draft, at ship time (checkDesignIntegrityGate in
  // backend.js/frontend.js), not as a whole-site precondition to enabling
  // autonomy at all. A staff review screen still exists (design-review.js) for
  // a human who wants to look, but approving it is optional, not required.
  return null;
}

router.post('/internal/clients/:id/auto-remediation', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { enabled, dailyLimit } = req.body || {};
    const invalid = validateAutoRemediationRequest({ enabled, dailyLimit, site: existing });
    if (invalid) return res.status(400).json({ error: invalid });

    const site = await updateSiteAutoRemediation({ siteId, enabled, dailyLimit });

    await recordAuditEvent(req, {
      action: enabled ? 'tenant.auto_remediation_enabled' : 'tenant.auto_remediation_disabled',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { enabled, dailyLimit, repo: `${site.repo_owner}/${site.repo_name}` },
      success: true,
    });

    res.json({
      id: site.id,
      autoRemediationEnabled: site.auto_remediation_enabled,
      autoRemediationDailyLimit: site.auto_remediation_daily_limit,
    });

  } catch (e) { next(e); }
});

// The site's real author/byline identity (migration 090) — a human,
// staff-confirmed fact, never inferred. Once set, schema.js and
// expand-content.js's author-byline focus draft the real thing instead of a
// "[Author Name]" placeholder, which is what lets geo-signals.js's "missing
// author signal" finding (already routed to expand-content, already
// 'safe'-tier) get fully auto-remediated instead of staying a permanent
// recommendation nothing could ever act on.
router.post('/internal/clients/:id/author-profile', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { authorName, authorRole, authorUrl, requireVisibleByline } = req.body || {};
    if (authorUrl) {
      try { new URL(authorUrl); } catch { return res.status(400).json({ error: 'authorUrl must be a valid URL.' }); }
    }

    const site = await updateSiteAuthorProfile({ siteId, authorName, authorRole, authorUrl, requireVisibleByline });

    await recordAuditEvent(req, {
      action: 'tenant.author_profile_updated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { authorName: site.author_name, authorRole: site.author_role, requireVisibleByline: site.require_visible_byline },
      success: true,
    });

    res.json({
      id: site.id, authorName: site.author_name, authorRole: site.author_role,
      authorUrl: site.author_url, requireVisibleByline: site.require_visible_byline,
    });
  } catch (e) { next(e); }
});

// The site's own real GA4 Measurement ID / Meta (Facebook) Pixel ID
// (migrations 130/135) — read live at draft time by
// generators/analytics-install.js. Until this route existed, nothing in the
// product could set either column (same gap design_agent_enabled had — a DB
// column with no route/UI ever wired to it), so a tenant's Action Center
// could never actually install analytics even once these were configured,
// because they were never configured through anything but a hand-written
// SQL UPDATE.
const GA4_MEASUREMENT_ID_PATTERN = /^G-[A-Z0-9]+$/i;
const FACEBOOK_PIXEL_ID_PATTERN = /^\d{10,20}$/;

// Exported (same pattern as validateAutoRemediationRequest above) so the
// shape rules are unit-testable without an Express request. Same
// idPattern/idHint generators/analytics-install.js itself validates against
// at draft time — a value rejected here would only ever have shipped a
// tracking script that silently collects nothing, so it's worth refusing at
// the door instead of at the far end of a PR.
export function validateAnalyticsIdsRequest({ ga4MeasurementId, facebookPixelId }) {
  if (ga4MeasurementId && !GA4_MEASUREMENT_ID_PATTERN.test(ga4MeasurementId.trim())) {
    return 'ga4MeasurementId must look like a GA4 Measurement ID, e.g. "G-XXXXXXXXXX".';
  }
  if (facebookPixelId && !FACEBOOK_PIXEL_ID_PATTERN.test(facebookPixelId.trim())) {
    return 'facebookPixelId must be a numeric Meta Pixel ID, e.g. "123456789012345".';
  }
  return null;
}

router.post('/internal/clients/:id/analytics-ids', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const { ga4MeasurementId, facebookPixelId } = req.body || {};
    // Empty string clears the field (routed through as null by
    // updateSiteAnalyticsIds) — only a genuinely non-empty value is shape-
    // checked, same "don't validate what you're not keeping" rule the rest
    // of this route file already follows.
    const invalid = validateAnalyticsIdsRequest({ ga4MeasurementId, facebookPixelId });
    if (invalid) return res.status(400).json({ error: invalid });

    const site = await updateSiteAnalyticsIds({
      siteId,
      ga4MeasurementId: ga4MeasurementId !== undefined ? (ga4MeasurementId ? ga4MeasurementId.trim() : null) : undefined,
      facebookPixelId: facebookPixelId !== undefined ? (facebookPixelId ? facebookPixelId.trim() : null) : undefined,
    });

    await recordAuditEvent(req, {
      action: 'tenant.analytics_ids_updated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { ga4MeasurementIdSet: !!site.ga4_measurement_id, facebookPixelIdSet: !!site.facebook_pixel_id },
      success: true,
    });

    res.json({ id: site.id, ga4MeasurementId: site.ga4_measurement_id, facebookPixelId: site.facebook_pixel_id });
  } catch (e) { next(e); }
});

// Shared-domain settings: the path scope, repo write scope, allowed links to the other section, and the markers-only setup switch.
// For a domain that hosts two projects (a marketplace at / and a business site under /business). Staff only, like everything here,
// because a wrong value points an agent at the wrong pages or files. Every change is audited.
router.get('/internal/clients/:id/shared-domain', async (req, res, next) => {
  try {
    const site = await getSiteById(Number(req.params.id));
    if (!site) return res.status(404).json({ error: 'No site found with that id.' });
    const { rows } = await query(
      `SELECT id, name FROM sites WHERE workspace_id IS NOT DISTINCT FROM $1 AND website_domain = $2 AND id <> $3 AND status IS DISTINCT FROM 'soft_deleted' ORDER BY name`,
      [site.workspace_id, site.website_domain, site.id]);
    res.json({ domain: site.website_domain, repoConnected: !!(site.repo_owner && site.repo_name), ...readSharedDomain(site), siblings: rows.map((r) => ({ id: r.id, name: r.name })) });
  } catch (e) { next(e); }
});

router.post('/internal/clients/:id/shared-domain', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    const checked = validateSharedDomain(req.body, existing);
    if (!checked.ok) return res.status(400).json({ error: checked.errors.join(' '), errors: checked.errors });
    const { changes } = checked;

    let site = existing;
    if (changes.scopeIncludePaths !== undefined || changes.scopeExcludePaths !== undefined) {
      const cur = readSharedDomain(existing);
      try {
        site = await updateSiteScope({
          siteId,
          include: changes.scopeIncludePaths ?? cur.scopeIncludePaths,
          exclude: changes.scopeExcludePaths ?? cur.scopeExcludePaths,
        });
      } catch (err) {
        if (err?.code === '23505') return res.status(409).json({ error: 'Another project on this domain already has exactly this scope. Give each project its own paths.' });
        throw err;
      }
    }
    if (['writeAllow', 'writeDeny', 'crossSiteLinks', 'markerSetupEnabled'].some((k) => changes[k] !== undefined)) {
      const { urlFileMap } = await patchUrlFileMap(siteId, (map) => applyToUrlFileMap(map, changes));
      site = { ...site, url_file_map: urlFileMap };
    }

    await recordAuditEvent(req, {
      action: 'tenant.shared_domain_updated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { changed: Object.keys(changes), ...(changes.markerSetupEnabled !== undefined ? { markerSetupEnabled: changes.markerSetupEnabled } : {}) },
      success: true,
    });
    res.json({ domain: site.website_domain, repoConnected: !!(site.repo_owner && site.repo_name), ...readSharedDomain(site) });
  } catch (e) { next(e); }
});

// Scans every page the site has a concrete file mapping for (url_file_map.
// pages — patterns[] template routes aren't enumerable, so aren't included)
// and counts how many already have a genuinely visible, organic FAQ block
// (hasVisibleFaqSignal, render-inspector.js) — i.e. ones this tool never
// touched. Stored as sites.visible_faq_baseline (migration 074) so the
// visible-FAQ cap (above) is checked against the site's TRUE total, not just
// FAQs the tool itself injected. Deliberately staff-triggered, not run on
// every apply — a site's real pages only change outside this tool
// occasionally, so a one-time/on-demand scan here is the right cost/
// freshness tradeoff (see migration 074's comment).
router.post('/internal/clients/:id/recalculate-faq-baseline', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const site = await getSiteById(siteId);
    if (!site) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    if (!site.repo_owner || !site.repo_name) {
      return res.status(400).json({ error: 'This site has no repo connected yet — connect it via `npm run connect-repo` before recalculating the FAQ baseline.' });
    }

    const pageUrls = Object.keys(site.url_file_map?.pages || {});
    const branch = baseBranch(site);
    const seenFiles = new Set();
    const pagesWithFaq = [];
    let pagesScanned = 0;

    for (const pageUrl of pageUrls) {
      const filePath = resolveFile(site, pageUrl);
      if (!filePath || seenFiles.has(filePath)) continue;
      seenFiles.add(filePath);
      const file = await getFileContent(site, filePath, branch);
      if (!file) continue;
      pagesScanned++;
      if (hasVisibleFaqSignal(file.content)) pagesWithFaq.push(pageUrl);
    }

    const updated = await updateSiteVisibleFaqBaseline({ siteId, visibleFaqBaseline: pagesWithFaq.length });

    await recordAuditEvent(req, {
      action: 'tenant.visible_faq_baseline_recalculated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { pagesScanned, visibleFaqBaseline: pagesWithFaq.length, pagesWithFaq },
      success: true,
    });

    res.json({ id: updated.id, visibleFaqBaseline: updated.visible_faq_baseline, pagesScanned, pagesWithFaq });
  } catch (e) { next(e); }
});

// Staff-facing Review Report — real data only (health-score trend, Watchlist
// progress, Fix Verification outcomes, per-agent run activity) since the
// site's real onboarding anchor, synthesized into one narrative. See
// agents/lib/review-report.js for the honest-fallback handling when
// onboarded_at was never set (sites that predate the connect flow above).
router.get('/internal/clients/:id/review', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const review = await buildReviewReport(siteId);
    res.json(review);
  } catch (e) { next(e); }
});

// The design-integrity gate's review screen (design-integrity-gate
// proposal, change 03): every section the design agent found on this site's
// real pages, every template it would write in the site's style, and the
// role-verification verdict + real example behind each — see
// agents/lib/design-review.js's buildDesignReviewReport for the full
// contract. Read-only; GETs never require anything be reviewed already.
router.get('/internal/clients/:id/design-review', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const site = await getSiteById(siteId);
    if (!site) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    res.json(buildDesignReviewReport(site));
  } catch (e) { next(e); }
});

// Staff sign-off. Pins design_review_fingerprint to the profile AS IT
// EXISTS RIGHT NOW — never a value the client sent — so an approval can only
// ever mean "I looked at what this route is showing me at this moment",
// never "I looked at something, trust me". Refuses when there is no usable
// profile to approve at all (nothing to sign off on) — a site in that state
// stays 'unreviewed', the correct honest default (migration 132).
router.post('/internal/clients/:id/design-review/approve', async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const before = buildDesignReviewReport(existing);
    if (!before.hasProfile || !before.currentFingerprint) {
      return res.status(400).json({ error: 'This site has no design profile yet — nothing to approve. Wait for the design analysis to finish, or trigger a re-derivation first.' });
    }

    let site = await updateSiteDesignReview({ siteId, reviewedBy: req.userId, fingerprint: before.currentFingerprint });

    await recordAuditEvent(req, {
      action: 'tenant.design_review_approved',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { fingerprint: before.currentFingerprint, templateVerdicts: Object.fromEntries(before.templates.map((t) => [t.actionType, t.ok])) },
      success: true,
    });

    // Same "one combined setup action" auto-grant shouldAutoEnableOnConnect
    // already does for a first repo connection — see
    // shouldAutoEnableOnDesignReviewApproval's own comment for why this is
    // the necessary mirror of it, not a duplicate.
    if (shouldAutoEnableOnDesignReviewApproval({ existing, site })) {
      site = await updateSiteAutoRemediation({ siteId, enabled: true, dailyLimit: site.auto_remediation_daily_limit });
      await recordAuditEvent(req, {
        action: 'tenant.auto_remediation_enabled',
        targetType: 'site',
        targetId: String(siteId),
        tenantSiteId: siteId,
        tenantName: site.name,
        metadata: { enabled: true, dailyLimit: site.auto_remediation_daily_limit, autoEnabledAtDesignReview: true },
        success: true,
      });
    }

    res.json(buildDesignReviewReport(site));
  } catch (e) { next(e); }
});

// Tenant lifecycle (PLATFORM-ADMIN-DESIGN.md §D, §G.2, §K Phase 3). Path is
// /internal/tenants/..., not /internal/clients/... like every route above —
// deliberate per the design doc's naming, even though this file still
// "extends clients.js" by living here. Hard-delete is Phase 3.5, not here.
//
// Every route below carries its own inline requirePlatformRole('platform_
// admin') on top of this router's own router-level floor (line 22, same
// value today) — so these specific destructive routes don't silently
// inherit whatever the router-level floor becomes if it's ever loosened
// (§G.1).
const companySiteId = Number(process.env.COMPANY_SITE_ID);

// Unconditional, server-side — not a UI-only restriction. Accidentally
// suspending/deleting the company's own tenant would lock out every
// platform staff member simultaneously, with no in-app path to undo it,
// since the undo action itself requires an active platform session (§D).
function rejectCompanySiteTarget(siteId, res) {
  if (companySiteId && siteId === companySiteId) {
    res.status(400).json({ error: 'The company site cannot be suspended or deleted.' });
    return true;
  }
  return false;
}

router.post('/internal/tenants/:id/suspend', requirePlatformRole('platform_admin'), async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    if (rejectCompanySiteTarget(siteId, res)) return;

    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const site = await suspendSite(siteId);
    if (!site) return res.status(409).json({ error: `Site is not currently active (status: ${existing.status}).` });

    await recordAuditEvent(req, {
      action: 'tenant.suspended',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      success: true,
    });

    res.json({ id: site.id, status: site.status, deactivatedAt: site.deactivated_at });
  } catch (e) { next(e); }
});

router.post('/internal/tenants/:id/reactivate', requirePlatformRole('platform_admin'), async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    if (rejectCompanySiteTarget(siteId, res)) return;

    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const site = await reactivateSite(siteId);
    if (!site) return res.status(409).json({ error: `Site is not currently suspended or soft-deleted (status: ${existing.status}).` });

    await recordAuditEvent(req, {
      action: 'tenant.reactivated',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      metadata: { previousStatus: existing.status },
      success: true,
    });

    res.json({ id: site.id, status: site.status });
  } catch (e) { next(e); }
});

// Requires 'suspended' as the current state (§D's diagram: ACTIVE ->
// SUSPENDED -> SOFT-DELETED) — a deliberate two-step path, not a shortcut
// straight from active. Data is retained; reversible via /reactivate above
// within a retention window whose exact length is an open design decision
// (PLATFORM-ADMIN-DESIGN.md, "Remaining design decisions") — not enforced
// here, since it hasn't been decided yet.
router.post('/internal/tenants/:id/soft-delete', requirePlatformRole('platform_admin'), async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    if (rejectCompanySiteTarget(siteId, res)) return;

    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });

    const site = await softDeleteSite(siteId);
    if (!site) return res.status(409).json({ error: `Site must be suspended before it can be soft-deleted (status: ${existing.status}).` });

    await recordAuditEvent(req, {
      action: 'tenant.soft_deleted',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: site.name,
      success: true,
    });

    res.json({ id: site.id, status: site.status, deletedAt: site.deleted_at });
  } catch (e) { next(e); }
});

// Phase 3.5 — deliberately its own route, its own sign-off (PLATFORM-ADMIN-
// DESIGN.md §D, §K): the single highest-blast-radius action in this whole
// design. Irreversible. Only reachable from 'soft_deleted' — never directly
// from 'active' or 'suspended' — and only ever from platform_admin: the
// router-level floor and this route's own inline check are both hardcoded
// to 'platform_admin', not parameterized, so loosening the floor elsewhere
// can't silently widen this specific route.
//
// v1 confirmation bar, explicitly decided (not left ambiguous): typed
// tenant-name re-entry, matching the GitHub/Vercel destructive-action
// pattern. No mandatory reason field, no second-admin approval in v1 — see
// the design doc's "Remaining design decisions" for why that's a stated
// default, not an oversight.
router.post('/internal/tenants/:id/hard-delete', requirePlatformRole('platform_admin'), async (req, res, next) => {
  try {
    const siteId = Number(req.params.id);
    if (rejectCompanySiteTarget(siteId, res)) return;

    const existing = await getSiteById(siteId);
    if (!existing) return res.status(404).json({ error: `No site found with id ${siteId}.` });
    if (existing.status !== 'soft_deleted') {
      return res.status(409).json({ error: `Site must be soft-deleted before it can be hard-deleted (status: ${existing.status}).` });
    }

    const { confirmName } = req.body || {};
    if (typeof confirmName !== 'string' || confirmName.trim() !== existing.name) {
      return res.status(400).json({ error: `Confirmation name does not match. Type the tenant's exact name ("${existing.name}") to confirm.` });
    }

    // Written BEFORE the irreversible DELETE, per §D — so the attempt is on
    // record even if the DELETE below fails partway through. tenantSiteId
    // still points at a real row here; migration 065's SET NULL FK (never
    // CASCADE) is exactly what lets this specific row survive the DELETE
    // that's about to happen.
    await recordAuditEvent(req, {
      action: 'tenant.hard_delete_attempted',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: siteId,
      tenantName: existing.name,
      success: true,
    });

    const deleted = await hardDeleteSite(siteId);
    if (!deleted) {
      // Status changed out from under this request between the read above
      // and the DELETE itself (e.g. reactivated in the meantime) — fail
      // closed rather than guessing at what happened.
      return res.status(409).json({ error: 'Site status changed before the delete could complete — refresh and try again.' });
    }

    // tenantSiteId is deliberately null here, not siteId — that row no
    // longer exists, so referencing it would violate audit_log's own FK.
    await recordAuditEvent(req, {
      action: 'tenant.hard_delete_completed',
      targetType: 'site',
      targetId: String(siteId),
      tenantSiteId: null,
      tenantName: existing.name,
      success: true,
    });

    res.json({ id: siteId, deleted: true });
  } catch (e) { next(e); }
});

export default router;
