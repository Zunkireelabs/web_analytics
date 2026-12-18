import 'dotenv/config';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import { CachedSessionStore } from './lib/cached-session-store.js';
import { logInternal } from './lib/errors.js';
import loginRouter from './routes/login.js';
import metricsRouter from './routes/metrics.js';
import agentsRouter from './routes/agents.js';
import actionCenterRouter from './routes/action-center.js';
import reportsRouter from './routes/reports.js';
import commandCenterRouter from './routes/command-center.js';
import aiVisibilityRouter from './routes/ai-visibility.js';
import copilotRouter from './routes/copilot.js';
import assistantRouter from './routes/assistant.js';
import integrationsRouter from './routes/integrations.js';
import notificationsRouter from './routes/notifications.js';
import watchlistRouter from './routes/watchlist.js';
import clientsRouter from './routes/clients.js';
import dataAnalystRouter, { clientAnalystRouter } from './routes/dataAnalyst.js';
import clientAnalystExtrasRouter from './routes/client-analyst.js';
import keywordsRouter, { clientKeywordsRouter } from './routes/keywords.js';
import growthReportRouter from './routes/growth-report.js';
import siteAuditRouter from './routes/site-audit.js';
import freeAuditRouter from './routes/free-audit.js';
import accessRouter, { accessGate } from './routes/access.js';
import onboardingRouter from './routes/onboarding.js';
import signupRecoveryRouter from './routes/signup-recovery.js';
import commoncrawlBacklinksRouter, { clientBacklinksRouter } from './routes/commoncrawl-backlinks.js';
import mcpTokensRouter from './routes/mcp-tokens.js';
import aiCrawlersRouter, { crawlerDashboardRouter } from './routes/ai-crawlers.js';
import { apiBridgeRouter, rootBridgeRouter } from './routes/mcp-bridge.js';
import webhooksRouter from './routes/webhooks.js';
import crmWebhookRouter from './routes/crm-webhook.js';
import claudeWorkerRouter from './routes/claude-worker.js';
import trialSignupRouter from './routes/trial-signup.js';
import oauthConsentRouter from './routes/oauth-consent.js';
import usersRouter from './routes/users.js';
import workspacesRouter from './routes/workspaces.js';
import projectsRouter, { posthogOauthClientDocument } from './routes/projects.js';
import platformRouter from './routes/platform.js';
import userInvitationsRouter from './routes/user-invitations.js';
import mcpAdminRouter from './routes/mcp-admin.js';
import systemHealthRouter from './routes/system-health.js';
import auditLogRouter from './routes/audit-log.js';
import learningAdminRouter from './routes/learning-admin.js';
import opsCenterRouter from './routes/ops-center.js';
import dataAgentRouter from './routes/data-agent.js';
import demandRouter from './routes/demand.js';
import { startCron } from './cron.js';
import { runStartupChecks } from './lib/startup-checks.js';
import { runStartupCatchup, reconcileBlockedRecommendationsOnStartup } from './job.js';
import { reapStaleAuditRuns, countAuditRunsByTrigger } from './store/audit-runs.js';
import { startFullSiteAudit } from './agents/lib/bulk-audit.js';
import { pool } from './db.js';
import { healthHandler } from './lib/health.js';
import { serveDist } from './lib/static-assets.js';

const here = dirname(fileURLToPath(import.meta.url));
const app = express();

// `verify` stashes the exact raw bytes on req.rawBody as a side effect of
// parsing — needed by routes/webhooks.js, which must HMAC-verify GitHub's
// signature against the untouched body, not a re-serialized JSON.stringify
// of the parsed object (key order/whitespace differences would break the
// signature). Cheap enough to do unconditionally for every request rather
// than special-casing just the webhook route's body parsing.
// A brand document is uploaded as the file's own bytes (Word, PDF or text), so this one path reads a raw body up to 11 MB BEFORE the JSON parser below, which would refuse anything over 100 KB.
// The route itself (routes/projects.js) checks the person's role before reading a byte of it.
app.use('/api/projects/:siteId/brand/documents/upload', express.raw({ type: () => true, limit: '11mb' }));
app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));
app.set('trust proxy', 1); // behind Traefik

// Postgres-backed session store (reuses the existing pool from db.js) —
// express-session's default MemoryStore would lose every logged-in client's
// session on every restart/deploy, which is a bigger problem now that one
// process serves multiple clients at once. Self-provisions its own "session"
// table on first run.
const PgSession = connectPgSimple(session);
app.use(
  session({
    store: new CachedSessionStore(new PgSession({ pool, createTableIfMissing: true })),
    secret: process.env.SESSION_SECRET || (() => { throw new Error('SESSION_SECRET is not set'); })(),
    resave: false,
    saveUninitialized: false,
    // The public site (superrank.si) reaches this app at superrank.si/api, and the product lives on
    // app.superrank.si. A sign-in made on the first must still count on the second, and Google's return trip lands
    // on the second, so on that setup the cookie is shared across the whole domain: SESSION_COOKIE_DOMAIN=.superrank.si.
    // It gets its own name so an old address-only cookie of the same name can never shadow it. Unset (a laptop, a
    // single-address deploy) changes nothing.
    ...(process.env.SESSION_COOKIE_DOMAIN ? { name: 'superrank.sid' } : {}),
    cookie: {
      ...(process.env.SESSION_COOKIE_DOMAIN ? { domain: process.env.SESSION_COOKIE_DOMAIN } : {}),
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 1000 * 60 * 60 * 24 * 14, // 14 days
    },
  })
);

app.get('/api/health', healthHandler(pool)); // ?deep=1 also pings the database
// Public: PostHog's servers fetch this with no session to learn who SuperRank is. It must sit before every router with a
// blanket requireAuth below, or it answers 401 and "Connect with PostHog" fails (routes/projects.js explains).
app.get('/api/posthog/oauth-client', posthogOauthClientDocument);
// Mount order matters here and isn't just cosmetic: every router below gates
// itself with an unscoped `router.use(requireAuth, ...)` (no path prefix),
// so once Express hands a request to a mounted router, that router's blanket
// middleware runs before Express ever checks whether a route inside it
// actually matches the URL — a non-matching path still gets rejected there
// instead of falling through to the router that actually owns it. Any
// router gated by requirePlatformRole must therefore be mounted AFTER every
// client-facing router, or it silently 404s legitimate client requests for
// routes it has nothing to do with (confirmed live: an authenticated client
// hitting /api/growth-report was rejected by copilot.js's blanket internal
// gate before ever reaching growth-report.js, despite growth-report.js
// itself being correctly client-scoped).
// A project waiting for approval (or whose demo ended) can only reach a short list of routes; see routes/access.js.
app.use('/api', accessGate);
app.use('/api', loginRouter);
// Fully public (no session): the landing page's free website audit. Must precede every
// blanket-requireAuth router below.
app.use('/api', freeAuditRouter);
// Public too: reads a visitor's site to pre-fill the get-started brand profile.
app.use('/api', onboardingRouter);
// Per-route staff guards plus the public unsubscribe link, so it sits with the other get-started routes.
app.use('/api', signupRecoveryRouter);
// Fully public (no requireAuth at all, not even per-route) — parallel to
// loginRouter's own public /signup-requests. Must be mounted before any
// router with a blanket `router.use(requireAuth)` below (mcpTokensRouter,
// the internal-only block), for the same reason apiBridgeRouter must be —
// an invitation-accept request carries no session cookie, so a blanket
// requireAuth encountered first would 401 it before this router's own
// route is ever checked.
app.use('/api', userInvitationsRouter);
// POST /api/mcp and the OAuth 2.1 surface (/oauth/*, /.well-known/*) now
// live on their own standalone process (mcp-server/index.js), on their own
// subdomain (MCP_DOMAIN) — see the plan: "Split the MCP server onto its own
// subdomain." apiBridgeRouter/rootBridgeRouter (server/routes/mcp-bridge.js)
// are a temporary compatibility bridge: anything still hitting the old
// paths on this app gets a 307 redirect to the new domain instead of a
// 404/401. Same mount-order hazard as everything else on this app's root
// still applies — a bridged request carries no session cookie either, so it
// must precede every requireAuth-scoped router below, or requireAuth
// intercepts it and rejects with "Not authenticated." before the bridge
// ever runs. Remove both mounts (and the file) once nothing hits them
// anymore — see server/routes/mcp-bridge.js.
app.use('/api', apiBridgeRouter);
// Public, GitHub-signature-authenticated (no session cookie, no bearer
// token) — same mount-order hazard as apiBridgeRouter above: must precede
// every blanket-requireAuth router below, or requireAuth 401s the webhook
// before this router's own route is ever checked.
app.use('/api', webhooksRouter);
// Public, per-site-bearer-token-authenticated (Universal Product Growth
// mode's CRM boundary) — same mount-order hazard as webhooksRouter above.
app.use('/api', crmWebhookRouter);
// Same token/boundary shape, for "see it live" trial-signup reporting.
app.use('/api', trialSignupRouter);
// Public, per-project-bearer-token-authenticated (the hourly access-log shipping script, deploy/ai-crawler-shipper/). The project
// comes from the token only. Same mount-order hazard as crmWebhookRouter above.
app.use('/api', aiCrawlersRouter);
// Public, one-bearer-token-authenticated (LLM_WORKER_TOKEN): the Claude Code worker on a laptop claims AI writing requests and returns the text. 404 until a
// token is configured. Same mount-order hazard as the routers above.
app.use('/api', claudeWorkerRouter);
app.use(rootBridgeRouter);
// Reverse-proxies data-analyst-agent/ under this app's own domain — /data-agent
// is a root path, not under /api (see routes/data-agent.js), and must be
// mounted before the production static/catch-all block below or that
// catch-all's `app.get('*', ...)` would swallow every /data-agent/* request
// first and serve index.html instead of proxying it.
app.use(dataAgentRouter);
app.use('/api', metricsRouter);
app.use('/api', demandRouter);
app.use('/api', agentsRouter);
app.use('/api', actionCenterRouter);
app.use('/api', reportsRouter);
app.use('/api', commandCenterRouter);
app.use('/api', aiVisibilityRouter);
app.use('/api', crawlerDashboardRouter);
app.use('/api', growthReportRouter);
// Client-facing mirrors of three staff-only routers (keywords, the Analyst,
// backlinks): the same handlers, always against the session's own site. Their
// requireAuth is path-prefixed (/keywords, /analyst, /backlinks), but they still
// belong here, ahead of the staff-only block below, like growthReportRouter.
app.use('/api', clientKeywordsRouter);
app.use('/api', clientAnalystRouter);
app.use('/api', clientAnalystExtrasRouter);
app.use('/api', clientBacklinksRouter);
app.use('/api', siteAuditRouter);
app.use('/api', mcpTokensRouter);
// Every route in usersRouter applies requireAuth per-route, not as a
// router-wide blanket (deliberately — it mixes /internal/users, staff-only,
// with /users, tenant-scoped, and a blanket at the top would gate both
// identically) — so unlike mcpTokensRouter above, its mount position here
// is for logical grouping only, not a mount-order hazard to avoid.
app.use('/api', usersRouter);
// Per-route requireAuth + requireWorkspaceRole (no router-wide blanket), same
// as usersRouter above, so its position is logical grouping only.
app.use('/api', workspacesRouter);
app.use('/api', projectsRouter);
app.use('/api', accessRouter);
app.use('/api', platformRouter);
// requireAuth-gated (session cookie) — backs the OAuth consent screen
// (web/src/pages/OAuthAuthorize.jsx). Same tier as mcpTokensRouter above;
// must still precede the internal-only block below.
app.use('/api', oauthConsentRouter);
// Internal-only (requirePlatformRole-gated) — must stay last, see above.
app.use('/api', copilotRouter);
app.use('/api', assistantRouter);
app.use('/api', integrationsRouter);
app.use('/api', notificationsRouter);
app.use('/api', watchlistRouter);
app.use('/api', clientsRouter);
app.use('/api', dataAnalystRouter);
app.use('/api', keywordsRouter);
app.use('/api', commoncrawlBacklinksRouter);
app.use('/api', mcpAdminRouter);
app.use('/api', systemHealthRouter);
app.use('/api', auditLogRouter);
app.use('/api', learningAdminRouter);
app.use('/api', opsCenterRouter);

// Safety net: a request under /api that no router above matched should
// 404 immediately, not fall through into the SPA catch-all (which would
// serve index.html for an API path) or, worse, into Vite's dev middleware
// below — see vite.config.js's VITE_EMBEDDED note for the self-proxy hang
// that fell through to previously with no /api-scoped catch-all here.
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

const port = Number(process.env.API_PORT || 3002);
const httpServer = createHttpServer(app);

// Production: serve the built dashboard (web/dist) from the same server.
// Dev: mount Vite's own dev middleware (transform + HMR) on this same
// httpServer instead, so the whole app — API + frontend, with hot-reload —
// runs as one process on one port rather than a separate `vite` process
// proxying to this one. Vite auto-discovers the project's vite.config.js
// (root vite.config.js sets `root: 'web'`) from process.cwd().
// Page Fixer is a public static page (web/public/page-fixer), open to people who are not clients. Neither express.static
// (index:false) nor Vite serves a folder's index.html for a clean URL, so without this /page-fixer would fall through
// to the dashboard shell and its login. Production serves the built copy; dev serves the source copy.
const pageFixerHtml = join(here, '..', 'web', process.env.NODE_ENV === 'production' ? 'dist' : 'public', 'page-fixer', 'index.html');
app.get(['/page-fixer', '/page-fixer/'], (req, res, next) => {
  if (!existsSync(pageFixerHtml)) return next();
  res.set('Cache-Control', 'no-cache');
  res.sendFile(pageFixerHtml);
});

// The free audit (web/public/free-audit) is public in the same way. Without this, /free-audit/ fell through to the dashboard:
// a signed-in account with no workspace saw "Name your workspace" there instead of the audit. Its report page
// has its own route just below.
const freeAuditHtml = join(here, '..', 'web', process.env.NODE_ENV === 'production' ? 'dist' : 'public', 'free-audit', 'index.html');
app.get(['/free-audit', '/free-audit/'], (req, res, next) => {
  if (!existsSync(freeAuditHtml)) return next();
  res.set('Cache-Control', 'no-cache');
  res.sendFile(freeAuditHtml);
});
// The saved report a person opens from the audit or its email is /free-audit/report?id=...
const freeAuditReportHtml = join(here, '..', 'web', process.env.NODE_ENV === 'production' ? 'dist' : 'public', 'free-audit', 'report', 'index.html');
app.get(['/free-audit/report', '/free-audit/report/'], (req, res, next) => {
  if (!existsSync(freeAuditReportHtml)) return next();
  res.set('Cache-Control', 'no-cache');
  res.sendFile(freeAuditReportHtml);
});

// The AI visibility audit (web/public/ai-visibility) is public in the same way, so it gets the same clean URL.
const aiVisibilityHtml = join(here, '..', 'web', process.env.NODE_ENV === 'production' ? 'dist' : 'public', 'ai-visibility', 'index.html');
app.get(['/ai-visibility', '/ai-visibility/'], (req, res, next) => {
  if (!existsSync(aiVisibilityHtml)) return next();
  res.set('Cache-Control', 'no-cache');
  res.sendFile(aiVisibilityHtml);
});

if (process.env.NODE_ENV === 'production') {
  const dist = join(here, '..', 'web', 'dist');
  if (existsSync(dist)) {
    const site = serveDist(dist);
    app.use(site.assets);
    app.use(site.rest);
    app.get('*', site.page);
  }
} else {
  // See vite.config.js: this marks the embedded (middleware-mode) case so
  // that config skips its "/api" proxy rule, which only makes sense for the
  // standalone `vite` dev server on :5173 — this process already IS the
  // Express server /api requests need to reach.
  process.env.VITE_EMBEDDED = 'true';
  const { createServer: createViteServer } = await import('vite');
  const vite = await createViteServer({
    server: { middlewareMode: true, hmr: { server: httpServer } },
    appType: 'spa',
  });
  app.use(vite.middlewares);
}

// Default-safe: only a deliberately-thrown UserFacingError (see
// server/lib/errors.js) reaches the client with its own message. Every
// other error — a raw exception from Postgres, an external API client, or
// anywhere else uncaught — is logged in full here and replaced with a
// generic message plus a correlation id, so a developer can find the real
// error in the logs without a customer (or an admin route's response body)
// ever seeing infrastructure detail. This is the last line of defense; most
// call sites should already be using UserFacingError/safeMessage before an
// error gets this far.
app.use((err, req, res, _next) => {
  if (err.userFacing) {
    res.status(err.status || 400).json({ error: err.message });
    return;
  }
  const id = logInternal(`api:${req.method} ${req.path}`, err);
  res.status(err.status || 500).json({ error: 'Something went wrong on our end. Our team has been notified.', errorId: id });
});

// One stray rejected promise (a background job, a dropped DB connection) must
// be logged, not take the whole server — and every client's session — down.
process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandled rejection:', reason instanceof Error ? reason.stack || reason.message : reason);
});

httpServer.listen(port, () => {
  console.log(`[server] listening on :${port}`);
  // Reports (never hides) anything the growth and learning system needs that is missing or switched off, with the fix.
  runStartupChecks().catch((err) => console.error('[startup] checks could not run:', err.message));
  if (process.env.DISABLE_CRON !== 'true') startCron();
  // Failure rules the system learned earlier (lib/failure-triage.js) apply from the first request after a restart, not only after the worker's next triage.
  import('./lib/failure-triage.js').then((m) => m.loadLearnedRules()).catch((err) => console.error('[failure-triage] could not load learned rules:', err.message));
  // Catch up on anything missed while the machine was off/asleep (non-blocking).
  runStartupCatchup().catch((err) => console.error('[catchup] startup catch-up failed:', err.message));
  // Independent of the DISABLE_CATCHUP-gated call above (staging sets that
  // flag permanently) — re-evaluates blocked_reason on every restart so a
  // config fix that just deployed clears the same moment it goes live
  // instead of waiting for tomorrow's cron. See job.js's own comment.
  reconcileBlockedRecommendationsOnStartup();
  // Reap any audit_runs left stuck 'running' by a previous process that
  // died/restarted mid-audit (non-blocking). An onboarding-triggered audit
  // reaped this way gets auto-retried (capped) so a deploy landing mid-crawl
  // doesn't strand a new client's Milestones baseline on "audit not
  // available" forever — see baseline-report.js's onboarding top-up.
  const MAX_ONBOARDING_AUDIT_ATTEMPTS = 3;
  reapStaleAuditRuns()
    .then(async (reaped) => {
      if (reaped.length) console.log(`[server] reaped ${reaped.length} stale audit run(s)`);
      for (const run of reaped) {
        if (run.triggered_by !== 'onboarding') continue;
        const attempts = await countAuditRunsByTrigger(run.site_id, 'onboarding');
        if (attempts >= MAX_ONBOARDING_AUDIT_ATTEMPTS) {
          console.warn(`[server] site ${run.site_id} onboarding audit has failed ${attempts} times — not auto-retrying further`);
          continue;
        }
        console.log(`[server] retrying reaped onboarding audit for site ${run.site_id} (attempt ${attempts + 1})`);
        startFullSiteAudit(run.site_id, { triggeredBy: 'onboarding' })
          .catch((err) => console.error(`[server] retry of onboarding audit for site ${run.site_id} failed to start:`, err.message));
      }
    })
    .catch((err) => console.error('[server] reapStaleAuditRuns failed:', err.message));
});
