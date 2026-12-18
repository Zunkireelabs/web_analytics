import { Router } from 'express';
import { requireAuth, googleSignInCallback } from './login.js';
import { getUserById, getUserStatus } from '../store/users.js';
import { recordAuditEvent } from '../store/admin/audit-log.js';
import { createApiToken, listApiTokensForSite, revokeApiToken } from '../store/api-tokens.js';
import { healthExtras } from '../store/ingest-runs.js';
import { gscDailyDataAsOf } from '../store/data-freshness.js';
import { getRecentAgentRunFailureCounts } from '../store/admin/system-health.js';
import { PERMISSION_LEVELS, DEFAULT_PERMISSION_LEVEL } from '../../mcp-server/permissions.js';
import { HttpError, grantProjectAccess, PROJECT_ROLES } from './lib/project-access.js';
import {
  GSC_PROPERTY_RE, listGoogleProperties, suggestGoogleProperties, listGithubRepos, connectionState, parseBusinessProfile,
} from './lib/project-connect.js';
import { getSiteById } from '../store/read.js';
import { jobLockInfo, jobKeyFor } from '../lib/job-lock.js';
import { getTargetPlaces, setTargetPlaces } from '../store/target-places.js';
import { listCapabilitiesForReview, reviewProposedCapability, createProductCapability } from '../store/data-analyst.js';
import { getGoogleConnection, saveGoogleConnection, deleteGoogleConnection, clearSiteGoogleProperties } from '../store/project-google.js';
import {
  getPosthogConnection, savePosthogConnection, getPosthogCredentials, recordPosthogStatus, deletePosthogConnection,
  saveOauthSignIn, selectOauthProject, getFreshPosthogAccess, getPosthogRevokeInfo, recordPosthogFailure,
} from '../store/project-posthog.js';
import {
  posthogConnectConfigured, clientIdFor as posthogClientIdFor, redirectUriFor as posthogRedirectUriFor, clientMetadataDocument as posthogClientMetadata,
  resolveHost as resolvePosthogHost, newConnectNonce as newPosthogNonce, newCodeVerifier as newPosthogVerifier, buildConsentUrl as buildPosthogConsentUrl,
  exchangeCode as exchangePosthogCode, listProjects as listPosthogProjects, revokeToken as revokePosthogToken, PosthogConnectError, POSTHOG_ERRORS, validatePosthogHost,
} from '../integrations/posthog-connect.js';
import {
  googleConnectConfigured, redirectUriFor, newConnectNonce, buildConsentUrl, exchangeCode, GoogleConnectError,
} from '../integrations/google-connect.js';
import { encryptSecret, secretBoxConfigured } from '../lib/secret-box.js';
import { getProjectGoogleAuth, forgetProjectGoogleAuth } from '../auth/project-google.js';
import { githubConnectConfigured, newGithubNonce, redirectUriFor as githubRedirectUriFor, buildAuthorizeUrl as buildGithubAuthorizeUrl, exchangeCode as exchangeGithubCode, listUserRepos, GithubConnectError, listRepoBranches, connectAppCredentials, CONNECT_KEY_ENV, describeRepoReadFailure } from '../github/user-auth.js';
import { buildBusinessConsentUrl, exchangeBusinessCode, listBusinessLocations } from '../integrations/gbp-locations.js';
import { updateSiteConnection, updateSiteRepoConfig, updateSiteAutoRemediation, setSiteBusinessProfile, getSiteBusinessProfile, patchUrlFileMap } from '../db.js';
import { isRepoSwitch, applyRepoSwitchReset } from '../lib/repo-switch.js';

// Repo discovery, the config audit and the baseline sequence are loaded only
// when a connect or baseline request actually runs. They pull in the whole
// agent/ingestion graph (job.js and everything under it), and at module scope
// that made simply mounting these routes drag that graph in — which is both a
// slower cold start for every request that never connects anything, and what
// broke this router's own tests, whose store mocks cannot satisfy it. A dynamic
// import costs nothing next to the minutes of real network work that follows.
const heavy = {
  baseline: () => import('./clients.js').then((m) => m.runBaselineSequence),
  autoEnable: () => import('./clients.js').then((m) => m.shouldAutoEnableOnConnect),
  discovery: () => import('../discovery/run-discovery.js').then((m) => m.runDiscovery),
  audit: () => import('../scripts/audit-url-file-map.js').then((m) => m.auditSite),
  contentConfig: () => import('../lib/derive-repo-content-config.js').then((m) => m.persistDerivedContentConfig),
  designProfile: () => import('../job.js').then((m) => m.queueDesignAgentDerivationForSite),
};
import {
  WORKSPACE_ROLE_RANK, roleAtLeast, getAccessContext, decideSiteAccess, siteRoleFromDecision,
  getProject, getWorkspaceById, validateGoal, setProjectGoal, listGoalsForSites, summarizeProjectHealth,
  listProjectActivity, describeActivity, listProjectMembers, listPendingInvitationsForProject,
  getProjectMembershipRole, updateProjectMemberRole, removeProjectMember,
  effectiveWorkspaceRole, getMembershipRole, transferProject, isPlatformAdmin, softDeleteProject, pickLoginSite,
} from '../store/workspaces.js';

// Everything about ONE project, for the people who manage or watch it: its goal,
// health, API tokens and the people who can open it. A project admin manages just
// that project; a workspace admin or the platform admin reaches the same routes
// for any project in their workspace.
//
// The role is worked out per project from the same access decision requireAuth
// uses (workspace membership, project membership, or platform admin). A person
// with no access to the project gets a 404, so a project id they cannot open is
// never confirmed to exist.
const router = Router();

const companySiteId = () => Number(process.env.COMPANY_SITE_ID);

function requireProjectRole(minRole) {
  if (!WORKSPACE_ROLE_RANK[minRole]) throw new Error(`requireProjectRole: unknown role "${minRole}"`);
  return async function (req, res, next) {
    try {
      const siteId = Number(req.params.siteId);
      if (!Number.isInteger(siteId) || siteId <= 0) return res.status(404).json({ error: 'Not found.' });
      const ctx = await getAccessContext(req.userId, siteId);
      const role = ctx && siteRoleFromDecision(decideSiteAccess({ ...ctx, companySiteId: companySiteId() }));
      if (!role) return res.status(404).json({ error: 'Not found.' });
      if (!roleAtLeast(role, minRole)) return res.status(403).json({ error: 'You need to be a project admin to do that.' });
      const project = await getProject(siteId);
      // A deleted project is gone as far as its people are concerned: every page and action under it is a 404.
      if (!project || project.status === 'soft_deleted') return res.status(404).json({ error: 'Not found.' });
      req.projectId = siteId;
      req.projectRole = role;
      req.project = project;
      next();
    } catch (e) { next(e); }
  };
}

const sendError = (res, e, next) => (e instanceof HttpError ? res.status(e.status).json({ error: e.message }) : next(e));

// Same shape as a workspace overview with a single project in it, so the
// Monitoring screen renders either one.
router.get('/projects/:siteId/overview', requireAuth, requireProjectRole('member'), async (req, res, next) => {
  try {
    const siteId = req.projectId;
    const [goals, failures, activity, freshness, extras] = await Promise.all([
      listGoalsForSites([siteId]),
      getRecentAgentRunFailureCounts(24),
      listProjectActivity(siteId),
      gscDailyDataAsOf(siteId).catch((e) => { console.warn(`[freshness] site ${siteId}: ${e.message}`); return { as_of: null, error: true }; }),
      healthExtras(siteId),
    ]);
    const failed = failures.filter((f) => f.site_id === siteId).reduce((n, f) => n + f.failure_count, 0);
    const p = req.project;
    const project = {
      id: p.id, name: p.name, domain: p.website_domain, goal: goals[p.id] || null,
      businessProfile: await getSiteBusinessProfile(siteId).then((r) => ({ status: r.gbp_status, url: r.gbp_url })),
      health: summarizeProjectHealth({ site: p, dataAsOf: freshness?.as_of, agentFailures24h: failed, dataError: Boolean(freshness?.error || extras.error), ga4AsOf: extras.ga4AsOf, gapDays: extras.gapDays }),
    };
    res.json({
      yourRole: req.projectRole, projects: [project], needsAttention: project.health.status === 'attention' ? 1 : 0,
      activity: activity.map(describeActivity).filter(Boolean),
    });
  } catch (e) { next(e); }
});

// The client's Industry page. {available:false} until the baseline (or the weekly re-check) has confirmed the industry from two
// signals; the app then hides the page entirely. Every figure is computed from the project's own data (lib/industry-page.js).
router.get('/projects/:siteId/industry', requireAuth, requireProjectRole('member'), async (req, res, next) => {
  try {
    const { buildIndustryPage } = await import('../lib/industry-page.js');
    res.json(await buildIndustryPage(req.projectId));
  } catch (e) { next(e); }
});

router.put('/projects/:siteId/goal', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const check = validateGoal(req.body);
    if (!check.ok) return res.status(400).json({ error: check.reason });
    const saved = await setProjectGoal({ siteId: req.projectId, ...check.goal, userId: req.userId });
    await recordAuditEvent(req, {
      action: 'project.goal_set', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name,
      metadata: { workspaceId: req.project.workspace_id, goal: check.goal.goal }, success: true,
    });
    res.json(saved);
  } catch (e) { next(e); }
});

// WHO MAY PICK FROM THE SHARED ACCOUNTS. Today both pickers list what SuperRank's
// OWN Google account and GitHub app can see — which is every client's Search
// Console property, Analytics property and repository, not just this project's.
// Offering that list to a project admin would let one client read another's
// property names and ids, attach another client's data to their project, or point
// the agent at another client's repo. So until a client connects with their OWN
// Google and GitHub sign-in (which scopes the list to what they can reach), only
// the platform admin may use them. A client still sees where their project stands.
async function canPickFromSharedAccounts(req) {
  return isPlatformAdmin(await getUserById(req.userId), companySiteId());
}
const sharedAccountsOnlyForStaff = (res) => res.status(403).json({
  error: 'SuperRank connects Google and GitHub for you for now. Your project is on the setup list and will be connected from there.',
  code: 'STAFF_CONNECT',
});

// ───────── connecting a project: Google, GitHub, then the baseline ─────────
//
// The self-serve half of what used to be staff-only (/internal/clients/:id/
// connect and /connect-repo). Same stored columns, same baseline sequence, same
// repo discovery and config audit — the difference is that a project admin can
// run it, and that both pickers LIST what the credential can really see instead
// of asking anyone to type a property string or a repo name.

const GOOGLE_ERRORS = {
  cancelled: 'You closed the Google screen before finishing. Nothing was connected.',
  expired: 'That Google sign-in took too long or did not start here. Please try again.',
  denied: 'Your account cannot connect Google for this project.',
  missing_scopes: 'Search Console and Analytics access both need to be allowed on the Google screen. Please try again and leave both ticked.',
  no_refresh_token: 'Google did not return a long-lived sign-in. Please try again and approve the screen in full.',
  exchange_failed: 'Google did not accept the sign-in. Please try again.',
  not_configured: 'Google sign-in is not set up on this server yet.',
};

// The person's own GitHub sign-in, kept in THEIR server-side session (never the database) for an hour:
// long enough to pick a repository, short enough that a forgotten tab holds nothing. Tied to one
// project, so a sign-in made for one project cannot be used to pick a repository for another.
const GITHUB_SESSION_MS = 60 * 60 * 1000;
function githubSessionFor(req) {
  const g = req.session?.githubUser;
  if (!g || g.siteId !== req.projectId || g.userId !== req.userId || Date.now() - g.at > GITHUB_SESSION_MS) return null;
  return g;
}

const googleLists = (auth) => listGoogleProperties({ auth }).catch((err) => {
  console.error('[projects] Google property list failed:', err.message);
  return { searchConsole: { error: 'Google could not be read right now.' }, analytics: { error: 'Google could not be read right now.' } };
});

// When the connected account has exactly ONE Search Console property and ONE Analytics
// property there is nothing to choose, so they are saved without asking. With several, the
// person is asked (the one matching the website address is pre-selected). Pure, so the
// rule is tested without Google.
export function autoPickProperties(lists) {
  const sc = Array.isArray(lists?.searchConsole) ? lists.searchConsole : [];
  const ga = Array.isArray(lists?.analytics) ? lists.analytics : [];
  return {
    gscProperty: sc.length === 1 ? sc[0].property : null,
    ga4PropertyId: ga.length === 1 ? ga[0].propertyId : null,
  };
}

// Everything the connect steps need in one call: where this project stands, what the
// connected Google account can see, and (for staff) the GitHub repos. A Google outage
// must still let someone connect GitHub, so neither list can fail the request.
//
// WHICH Google properties are listed is the security-critical part. A project with its
// OWN Google connection lists only what THAT account can reach. A project without one
// lists nothing — except for the platform admin, who may opt into the shared SuperRank
// account (?shared=1) for projects set up the old way. A client therefore can never see,
// or attach, another client's property.
router.get('/projects/:siteId/connect', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const staff = await canPickFromSharedAccounts(req);
    const own = await getGoogleConnection(req.projectId);
    const useShared = staff && !own && req.query.shared === '1';

    let google = { searchConsole: [], analytics: [] };
    if (own) google = await googleLists(await getProjectGoogleAuth(req.project));
    else if (useShared) google = await googleLists(null);

    res.json({
      project: { id: req.project.id, name: req.project.name, domain: req.project.website_domain },
      state: connectionState({ ...req.project, ...(await getSiteBusinessProfile(req.projectId)) }),
      githubRestricted: !staff,
      github: { canConnect: githubConnectConfigured(), connected: Boolean(githubSessionFor(req)), account: githubSessionFor(req)?.login || null },
      google: {
        ...google,
        connected: Boolean(own),
        account: own?.google_email || null,
        canConnect: googleConnectConfigured() && secretBoxConfigured(),
        sharedAvailable: staff && !own,
        usingShared: useShared,
        suggested: suggestGoogleProperties(req.project.website_domain, google),
      },
    });
  } catch (e) { next(e); }
});

// GitHub's repositories, fetched on their own when the GitHub step is reached (it calls GitHub once per
// installation, which is slow, and the Google step has no use for it). The list still comes from
// SuperRank's own app, i.e. EVERY client's repos, so it stays staff-only until a client can sign in
// with GitHub and see only their own.
router.get('/projects/:siteId/connect/github', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    if (!(await canPickFromSharedAccounts(req))) return res.json({ restricted: true, repos: [], installations: [] });
    res.json(await listGithubRepos({ fresh: req.query.fresh === '1' }).catch((err) => {
      console.error(`[projects] GitHub repo list failed for site ${req.projectId}:`, err.message);
      return { error: 'GitHub could not be read right now.', repos: [], installations: [] };
    }));
  } catch (e) { next(e); }
});

// "Connect with GitHub" (the person's own account). Same shape as Google's: mint a one-time nonce
// bound to this session, user and project, hand back GitHub's address, and only trust the answer
// that comes back with the same nonce.
router.get('/projects/:siteId/connect/github/start', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    if (!githubConnectConfigured()) return res.status(503).json({ error: 'GitHub sign-in is not set up on this server yet.', code: 'NOT_CONFIGURED' });
    const nonce = newGithubNonce();
    // GITHUB_OAUTH_REDIRECT_URI pins the return address when the browser is not on the API's own port (local dev behind Vite).
    const redirectUri = process.env.GITHUB_OAUTH_REDIRECT_URI || githubRedirectUriFor(`${req.protocol}://${req.get('host')}`);
    req.session.githubConnect = { nonce, siteId: req.projectId, userId: req.userId, redirectUri, at: Date.now() };
    res.json({ url: buildGithubAuthorizeUrl({ redirectUri, state: nonce }) });
  } catch (e) { next(e); }
});

// These callbacks are plain browser redirects with no requireAuth, so the actor lives on the session, not on
// req. Set it on the REAL request (spreading would drop ip/get, which live on the prototype) so the audit row
// keeps the caller's address and user agent.
function asSessionActor(req) {
  req.userId = req.session.userId;
  req.siteId = req.session.siteId ?? null;
  return req;
}

// GitHub and PostHog open in a NEW tab. Their callbacks land on /connected, which hands the outcome to the waiting
// SuperRank tab, or forwards to /workspace with the same parameters when no tab is waiting (web/src/lib/connect-tab.js).
export const connectedTabUrl = (kind, params) => `/connected?${new URLSearchParams({ kind, ...params })}`;

router.get('/github/callback', async (req, res) => {
  const back = (params) => res.redirect(connectedTabUrl('github', params));
  const pending = req.session?.githubConnect;
  if (req.session) delete req.session.githubConnect; // single use, whatever happens next
  try {
    if (!req.session?.userId) return res.redirect('/');
    if (req.query.error) return back({ finish: pending?.siteId ?? '', gherror: 'cancelled' });
    // Coming back from INSTALLING the app (the "Add it on GitHub" link): GitHub sends no state then, only
    // the installation. The person is still signed in to GitHub here from a minute ago, and the list is read
    // with their own token, so the new installation simply appears; nothing from this request is trusted.
    const signedIn = req.session.githubUser;
    const signedInHere = signedIn && signedIn.userId === req.session.userId && Date.now() - signedIn.at < GITHUB_SESSION_MS;
    if (!req.query.state && req.query.installation_id) {
      if (signedInHere) return back({ finish: signedIn.siteId, github: 'connected' });
      // The app WAS installed, but this session has no GitHub sign-in to go with it (never signed in here, or more than
      // an hour ago). Not an error: say it is installed and ask them to sign in. This used to show "took too long or did
      // not start here", which read as a failure (seen live 2026-11-17).
      console.warn(`[projects] GitHub callback: app installed (installation ${String(req.query.installation_id).slice(0, 20)}) with no GitHub sign-in in this session; asking to sign in.`);
      return back({ finish: pending?.siteId ?? signedIn?.siteId ?? '', github: 'installed' });
    }
    const fresh = pending && Date.now() - pending.at < 10 * 60 * 1000;
    if (!fresh || !req.query.state || req.query.state !== pending.nonce || pending.userId !== req.session.userId) {
      // Which check failed, so the next "took too long" can be explained from the log (no secrets: no state or code values).
      const why = !pending ? 'no sign-in started in this session' : !fresh ? 'started more than 10 minutes ago'
        : !req.query.state ? 'GitHub sent no state' : req.query.state !== pending.nonce ? 'state did not match (started again in another tab?)' : 'different user';
      console.warn(`[projects] GitHub callback refused as expired: ${why}.`);
      return back({ finish: pending?.siteId ?? '', gherror: 'expired' });
    }
    if ((await getUserStatus(req.session.userId)) !== 'active') return back({ gherror: 'denied' });
    const ctx = await getAccessContext(req.session.userId, pending.siteId);
    const role = ctx && siteRoleFromDecision(decideSiteAccess({ ...ctx, companySiteId: companySiteId() }));
    if (!role || !roleAtLeast(role, 'admin')) return back({ gherror: 'denied' });
    const project = await getProject(pending.siteId);
    if (!project) return back({ gherror: 'denied' });

    const { token } = await exchangeGithubCode({ code: String(req.query.code || ''), redirectUri: pending.redirectUri });
    const { login } = await listUserRepos(token); // proves the token works before it is kept
    req.session.githubUser = { siteId: project.id, userId: req.session.userId, token, login, at: Date.now() };
    await recordAuditEvent(asSessionActor(req), {
      action: 'project.github_signed_in', targetType: 'site', targetId: String(project.id), tenantSiteId: project.id, tenantName: project.name,
      metadata: { workspaceId: project.workspace_id, githubAccount: login }, success: true,
    });
    return back({ ws: project.workspace_id ?? '', finish: project.id, github: 'connected' });
  } catch (err) {
    const code = err instanceof GithubConnectError ? err.code : 'exchange_failed';
    if (!(err instanceof GithubConnectError)) console.error('[projects] GitHub callback failed:', err.message);
    return back({ finish: pending?.siteId ?? '', gherror: code });
  }
});

// What THIS person may connect: the repositories on their own GitHub account that the SuperRank app is
// installed on, read with their own token. Nothing here depends on the shared app's installations, so a
// client sees only what they allowed and staff see their own account, never another client's.
router.get('/projects/:siteId/connect/github/mine', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    // A server with no GitHub App sign-in settings cannot connect anyone, whatever the person does. Say so, instead of looking like their sign-in failed.
    if (!githubConnectConfigured()) {
      return res.json({ signedIn: false, repos: [], configured: false, error: 'GitHub sign-in is not set up on this server (it needs the GitHub App client ID and secret), so "Connect with GitHub" cannot work here.' });
    }
    const g = githubSessionFor(req);
    if (!g) return res.json({ signedIn: false, repos: [], configured: true });
    try {
      const { login, repos, installations } = await listUserRepos(g.token);
      res.json({ signedIn: true, configured: true, login, repos, installations, installUrl: process.env.GITHUB_APP_SLUG ? `https://github.com/apps/${process.env.GITHUB_APP_SLUG}/installations/new` : null });
    } catch (err) {
      const why = describeRepoReadFailure(err);
      console.warn(`[projects] GitHub repository list failed for site ${req.projectId}: ${err instanceof GithubConnectError ? `${err.code}${err.status ? ` (${err.status})` : ''}` : 'unexpected error'}; ${why.dropSession ? 'sign-in dropped' : 'sign-in kept'}.`);
      if (why.dropSession) delete req.session.githubUser; // only an expired or revoked token: ask them to sign in again
      res.json({ signedIn: false, repos: [], configured: true, error: why.message });
    }
  } catch (e) { next(e); }
});

// The branches of one repository the person picked, for the "which branch" choice. Read with their own token.
router.get('/projects/:siteId/connect/github/branches', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const g = githubSessionFor(req);
    if (!g) return res.status(403).json({ error: 'Connect your GitHub account first.', code: 'GITHUB_NOT_CONNECTED' });
    const owner = String(req.query.owner || '').trim();
    const name = String(req.query.name || '').trim();
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name)) return res.status(400).json({ error: 'Choose a repository from the list.' });
    try {
      const { repos } = await listUserRepos(g.token);
      const repo = repos.find((r) => r.owner.toLowerCase() === owner.toLowerCase() && r.name.toLowerCase() === name.toLowerCase());
      if (!repo) return res.status(404).json({ error: 'That repository is not one you allowed SuperRank on.' });
      res.json({ defaultBranch: repo.defaultBranch, branches: await listRepoBranches(g.token, { owner: repo.owner, name: repo.name, defaultBranch: repo.defaultBranch }) });
    } catch (err) {
      console.error(`[projects] branch list failed for site ${req.projectId}:`, err.message);
      res.json({ defaultBranch: null, branches: [], error: 'The branches could not be read from GitHub right now.' });
    }
  } catch (e) { next(e); }
});

// Step 1 of "Connect with Google": mint a one-time nonce, remember it in THIS session
// (with who and which project), and hand back Google's consent address. Nothing is
// stored yet; the connection only exists once Google sends the person back and the
// nonce matches.
router.get('/projects/:siteId/connect/google/start', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    if (!googleConnectConfigured()) return res.status(503).json({ error: GOOGLE_ERRORS.not_configured, code: 'NOT_CONFIGURED' });
    if (!secretBoxConfigured()) return res.status(503).json({ error: 'Storing a Google sign-in safely is not set up on this server yet.', code: 'NO_ENCRYPTION_KEY' });
    const nonce = newConnectNonce();
    const redirectUri = redirectUriFor(`${req.protocol}://${req.get('host')}`);
    req.session.googleConnect = { nonce, siteId: req.projectId, userId: req.userId, redirectUri, at: Date.now() };
    res.json({ url: buildConsentUrl({ redirectUri, state: nonce }) });
  } catch (e) { next(e); }
});

// Step 2: Google sends the browser back here. This is a plain page navigation, not an
// API call, so every outcome ends in a redirect to the Workspace page (which reopens the
// New project popup on the Google step), never a JSON error the person would stare at.
// ── Where this project works (local places) ────────────────────────────────
// For a LOCAL business: the town it is based in, then the places around it, in priority order. Market research, the
// questions asked of AI assistants, the keywords worth tracking and the guidance given to content generators are all
// built from it. Empty means "no declared places" and changes nothing.
router.get('/projects/:siteId/places', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const places = (await getTargetPlaces(req.projectId)) || [];
    res.json({
      primary: places.find((p) => p.tier === 'primary')?.name || '',
      nearby: places.filter((p) => p.tier !== 'primary').map((p) => p.name),
    });
  } catch (err) { next(err); }
});

router.put('/projects/:siteId/places', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const { primary, nearby } = req.body || {};
    const saved = await setTargetPlaces(req.projectId, { primary, nearby });
    if (!saved) return res.status(404).json({ error: 'Project not found.' });
    res.json({
      primary: saved.find((p) => p.tier === 'primary')?.name || '',
      nearby: saved.filter((p) => p.tier !== 'primary').map((p) => p.name),
    });
  } catch (err) {
    if (/Name the place/.test(err.message)) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// ── Business Intelligence: the canonical business profile ─────────────────────────────────────────────────────────────────
// What the system understands this project's business to be, with the evidence behind each statement, and the review that lets a person
// confirm or correct it. Reading needs member access; confirming, correcting and refreshing need a project admin, the same gate as the
// capability review below. Every query is scoped to req.projectId (the project this person can open), never to a body or query value.
router.get('/projects/:siteId/business-profile', requireAuth, requireProjectRole('member'), async (req, res, next) => {
  try {
    const { getCurrentBusinessProfile } = await import('../store/business-profile.js');
    const { buildView } = await import('../lib/business-profile-service.js');
    res.json({ ...buildView(await getCurrentBusinessProfile(req.projectId)), canReview: req.projectRole !== 'member' });
  } catch (err) { next(err); }
});

router.get('/projects/:siteId/business-profile/versions', requireAuth, requireProjectRole('member'), async (req, res, next) => {
  try {
    const { listBusinessProfileVersions } = await import('../store/business-profile.js');
    res.json({ versions: await listBusinessProfileVersions(req.projectId, { limit: 50 }) });
  } catch (err) { next(err); }
});

router.post('/projects/:siteId/business-profile/review', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const [{ getCurrentBusinessProfile, insertBusinessProfileVersion }, { reviewProfile, buildView }] = await Promise.all([
      import('../store/business-profile.js'), import('../lib/business-profile-service.js'),
    ]);
    const out = await reviewProfile(req.projectId, { edits: req.body?.edits, decisions: req.body?.decisions }, { id: req.userId }, {
      getCurrent: getCurrentBusinessProfile,
      save: (id, body) => insertBusinessProfileVersion(id, body),
      audit: (e) => recordAuditEvent(req, { ...e, tenantSiteId: req.projectId, success: true }),
    });
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    res.json({ ...buildView(await getCurrentBusinessProfile(req.projectId)), canReview: true, applied: out.applied, resolved: out.resolved });
  } catch (err) { next(err); }
});

// Read the website again. A cooldown per project: it is a few page fetches and one model call, but a button that can be held down is a
// button that can be scripted. A confirmed field is never changed by this; a differing finding becomes a pending change to review.
const businessProfileCooldown = new Map();
router.post('/projects/:siteId/business-profile/refresh', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const last = businessProfileCooldown.get(req.projectId) || 0;
    if (Date.now() - last < 60_000) return res.status(429).json({ error: 'Just refreshed. Give it a minute.' });
    businessProfileCooldown.set(req.projectId, Date.now());
    const [{ refreshBusinessProfile }, { refreshProfile, buildView }, { getCurrentBusinessProfile }] = await Promise.all([
      import('../lib/business-intelligence.js'), import('../lib/business-profile-service.js'), import('../store/business-profile.js'),
    ]);
    const out = await refreshProfile(req.projectId, { id: req.userId }, {
      refresh: (id, o) => refreshBusinessProfile(id, o),
      audit: (e) => recordAuditEvent(req, { ...e, tenantSiteId: req.projectId, success: true }),
    });
    res.json({ ...buildView(await getCurrentBusinessProfile(req.projectId)), canReview: true, refresh: { insufficient: Boolean(out?.insufficient), reason: out?.reason ?? null, changed: out?.changed ?? [], pending: (out?.pending || []).length, saved: out?.saved ?? null } });
  } catch (err) { next(err); }
});

// ── What this project offers (capability review) ───────────────────────────
// The list that paid research, gap relevance and competitor work are all grounded in. Discovery PROPOSES from the
// client's own site; nothing proposed steers a single call until a person approves it here. Same admin gate as every
// other connection on this router.
router.get('/projects/:siteId/capabilities', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    res.json(await listCapabilitiesForReview(req.projectId));
  } catch (err) { next(err); }
});

router.post('/projects/:siteId/capabilities/:id/review', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const { decision, name, description } = req.body || {};
    if (!['approve', 'reject'].includes(decision)) return res.status(400).json({ error: 'decision must be "approve" or "reject".' });
    const updated = await reviewProposedCapability(req.projectId, Number(req.params.id), decision === 'approve' ? 'verified' : 'rejected',
      { name: typeof name === 'string' ? name.slice(0, 80) : null, description: typeof description === 'string' ? description.slice(0, 300) : null });
    // Null means it was not a proposal of THIS project (or was already decided): the screen is stale, not the server wrong.
    if (!updated) return res.status(404).json({ error: 'That item is no longer waiting for review.' });
    res.json(updated);
  } catch (err) { next(err); }
});

router.post('/projects/:siteId/capabilities', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (name.length < 3 || name.length > 80) return res.status(400).json({ error: 'Give it a short name, between 3 and 80 characters.' });
    // A person adding their own is verified immediately: it is their statement about their own business.
    res.status(201).json(await createProductCapability(req.projectId, {
      name, category: null, description: String(req.body?.description || '').slice(0, 300) || null, industries: [], kind: 'capability', details: { addedBy: 'project-admin' },
    }));
  } catch (err) { next(err); }
});

// Read the site again. A cooldown per project: it is one page fetch and one model call, cheap, but a button that can be
// held down is a button that can be scripted.
const discoverCooldown = new Map();
router.post('/projects/:siteId/capabilities/discover', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const last = discoverCooldown.get(req.projectId) || 0;
    if (Date.now() - last < 60_000) return res.status(429).json({ error: 'That was just run. Give it a minute.' });
    discoverCooldown.set(req.projectId, Date.now());
    const { discoverCapabilities } = await import('../lib/capability-discovery.js');
    const site = await getSiteById(req.projectId);
    const out = await discoverCapabilities(site);
    res.json({ proposed: out.proposed, skipped: out.skipped || null, found: out.candidates?.length || 0 });
  } catch (err) { next(err); }
});

// ── PostHog (optional) ──────────────────────────────────────────────────────
// A client who uses PostHog can connect it to see where people drop out of a flow — the one thing GA4 cannot show.
// A project that never connects it is complete and correct; nothing here is required, and nothing degrades without it.
//
// Same role gate as every other connection route, and the key is encrypted before it is stored. The key is never
// returned by any of these endpoints, including to the admin who set it.
// What the connection screen may see. Built field by field so a column added to the table later can never leak through.
const publicPosthogConnection = (c) => (c ? {
  status: c.status, status_error: c.status_error, status_at: c.status_at,
  project_id: c.project_id, project_name: c.project_name, host: c.host,
  connected_as: c.connected_email || null, method: c.method,
} : null);

const originOf = (req) => `${req.protocol}://${req.get('host')}`;

router.get('/projects/:siteId/connect/posthog', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const connection = await getPosthogConnection(req.projectId);
    res.json({
      // "connected" means a PostHog project is chosen; signed in but not yet chosen is `pending`, which the screen turns
      // into the project picker.
      connected: !!connection && !connection.pending,
      pending: !!connection?.pending,
      connection: publicPosthogConnection(connection), // no key or token: getPosthogConnection deliberately does not select them
      // Can this server start "Connect with PostHog"? False on localhost / without a public https address / without the
      // encryption key. The screen then offers only the paste-a-key form.
      canConnect: posthogConnectConfigured(originOf(req)) && secretBoxConfigured(),
      guide: posthogGuide(),
    });
  } catch (err) { next(err); }
});

router.post('/projects/:siteId/connect/posthog', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const { projectId, host, apiKey } = req.body || {};
    if (!projectId || !apiKey) {
      return res.status(400).json({ error: 'A PostHog project ID and personal API key are both required.' });
    }
    // The address receives the key, so it gets the same checks as a sign-in's: https only, nothing on this server's own network.
    // Blank means the US cloud, which needs no check.
    let safeHost = null;
    if (String(host || '').trim()) {
      try { safeHost = await validatePosthogHost(host); } catch (e) {
        if (e instanceof PosthogConnectError) return res.status(400).json({ error: e.message, code: 'BAD_HOST' });
        throw e;
      }
    }
    await savePosthogConnection(req.projectId, { projectId, host: safeHost, apiKey, connectedBy: req.userId ?? null });

    // Verified immediately, with the cheapest possible query, so the person who just pasted a key finds out now
    // rather than discovering empty charts in a week. A failure is reported AND, when it is about the key or project
    // themselves, recorded; the connection is kept so they can correct the host or the project ID without re-pasting the
    // key. A momentary PostHog outage is reported but not recorded, so it cannot switch the nightly job off.
    const { verifyConnection } = await import('../ingest/posthog.js');
    const credentials = await getPosthogCredentials(req.projectId);
    const check = await verifyConnection(credentials);
    if (check.ok) await recordPosthogStatus(req.projectId, true, null);
    else await recordPosthogFailure(req.projectId, check.reason, check.detail);

    if (!check.ok) {
      return res.status(400).json({ connected: true, verified: false, reason: check.reason, error: check.detail });
    }
    // History is imported in the background so the card has real data straight away instead of after a week of daily
    // fetches. Not awaited: it is two PostHog queries and the person is watching a button. backfillPosthog never
    // throws, so an unhandled rejection cannot come out of this.
    import('../lib/posthog-backfill.js').then((m) => m.backfillPosthog(req.projectId)).then((r) => {
      console.log(`[posthog] backfill site ${req.projectId}: ${r.ok ? `${r.imported} day(s) imported` : `not imported (${r.reason})`}`);
    });
    res.json({ connected: true, verified: true, backfilling: true, connection: await getPosthogConnection(req.projectId) });
  } catch (err) {
    // savePosthogConnection throws when the server has no encryption key — a real misconfiguration the caller
    // should see as such, not as a generic failure.
    if (/SECRETS_ENCRYPTION_KEY/.test(err.message)) return res.status(503).json({ error: err.message });
    if (/required/.test(err.message)) return res.status(400).json({ error: err.message });
    next(err);
  }
});

router.delete('/projects/:siteId/connect/posthog', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    // Read what revoking needs BEFORE the row goes, then tell PostHog to forget the grant. Best effort: a PostHog that is
    // down must never stop someone disconnecting.
    const revoke = await getPosthogRevokeInfo(req.projectId);
    const removed = await deletePosthogConnection(req.projectId);
    if (removed && revoke) await revokePosthogToken(revoke);
    if (removed) {
      await recordAuditEvent(req, {
        action: 'project.posthog_disconnected', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name,
        metadata: { workspaceId: req.project.workspace_id }, success: true,
      });
    }
    res.json({ removed });
  } catch (err) { next(err); }
});

// ── "Connect with PostHog" (OAuth) ──────────────────────────────────────────
// Same three steps as Google: start (mint a one-time nonce + PKCE verifier, remember them in THIS session, hand back
// PostHog's consent address), callback (PostHog sends the browser back), then — because one PostHog login can own several
// projects — pick which one is this website.

// The document PostHog fetches to learn who we are (Client ID Metadata Document). Public by necessity: PostHog fetches it
// with no session. It holds nothing secret — a name, and the one address people are sent back to.
// Mounted in server/index.js AHEAD of the routers with a blanket requireAuth: registered here, behind them, every
// PostHog fetch got "401 Not authenticated", so PostHog refused the sign-in before it started (seen live 2026-11-17).
export function posthogOauthClientDocument(req, res) {
  res.set('Cache-Control', 'public, max-age=300').json(posthogClientMetadata(originOf(req)));
}

router.get('/projects/:siteId/connect/posthog/start', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const origin = originOf(req);
    if (!posthogConnectConfigured(origin)) return res.status(503).json({ error: POSTHOG_ERRORS.not_configured, code: 'NOT_CONFIGURED' });
    if (!secretBoxConfigured()) return res.status(503).json({ error: 'Storing a PostHog sign-in safely is not set up on this server yet.', code: 'NO_ENCRYPTION_KEY' });
    let host;
    try { host = await resolvePosthogHost({ region: req.query.region, host: req.query.host }); } catch (e) {
      if (e instanceof PosthogConnectError) return res.status(400).json({ error: e.message, code: 'BAD_HOST' });
      throw e;
    }
    const nonce = newPosthogNonce();
    const codeVerifier = newPosthogVerifier();
    const redirectUri = posthogRedirectUriFor(origin);
    const clientId = posthogClientIdFor(origin);
    req.session.posthogConnect = { nonce, siteId: req.projectId, userId: req.userId, redirectUri, clientId, host, codeVerifier, at: Date.now() };
    res.json({ url: buildPosthogConsentUrl({ host, clientId, redirectUri, state: nonce, codeVerifier }) });
  } catch (e) { next(e); }
});

// Verify the chosen project with the cheapest possible query, record the verdict, and import history in the background.
// Shared by the picker and by the automatic pick when the sign-in can only see one project.
async function finishPosthogProject(siteId, { projectId, projectName }) {
  const chosen = await selectOauthProject(siteId, { projectId, projectName });
  if (!chosen) return { ok: false, reason: 'not_signed_in', detail: 'Sign in to PostHog first.' };
  const { verifyConnection } = await import('../ingest/posthog.js');
  const check = await verifyConnection(await getPosthogCredentials(siteId));
  if (check.ok) await recordPosthogStatus(siteId, true, null);
  else await recordPosthogFailure(siteId, check.reason, check.detail); // a momentary outage is reported, not recorded
  if (check.ok) {
    import('../lib/posthog-backfill.js').then((m) => m.backfillPosthog(siteId)).then((r) => {
      console.log(`[posthog] backfill site ${siteId}: ${r.ok ? `${r.imported} day(s) imported` : `not imported (${r.reason})`}`);
    });
  }
  return check.ok ? { ok: true } : { ok: false, reason: check.reason, detail: check.detail };
}

router.get('/posthog/callback', async (req, res) => {
  const back = (params) => res.redirect(connectedTabUrl('posthog', params));
  const pending = req.session?.posthogConnect;
  if (req.session) delete req.session.posthogConnect; // single use, whatever happens next
  try {
    if (!req.session?.userId) return res.redirect('/');
    if (req.query.error) return back({ finish: pending?.siteId ?? '', pherror: 'cancelled' });
    // Minted for this session, this user and this project, and good for ten minutes: a link copied to someone else,
    // replayed, or left open for a day is refused.
    const fresh = pending && Date.now() - pending.at < 10 * 60 * 1000;
    if (!fresh || !req.query.state || req.query.state !== pending.nonce || pending.userId !== req.session.userId) return back({ pherror: 'expired' });

    if ((await getUserStatus(req.session.userId)) !== 'active') return back({ pherror: 'denied' });
    const ctx = await getAccessContext(req.session.userId, pending.siteId);
    const role = ctx && siteRoleFromDecision(decideSiteAccess({ ...ctx, companySiteId: companySiteId() }));
    if (!role || !roleAtLeast(role, 'admin')) return back({ pherror: 'denied' });
    const project = await getProject(pending.siteId);
    if (!project) return back({ pherror: 'denied' });

    const tokens = await exchangePosthogCode({
      code: String(req.query.code || ''), redirectUri: pending.redirectUri, clientId: pending.clientId, host: pending.host, codeVerifier: pending.codeVerifier,
    });
    await saveOauthSignIn(project.id, { host: pending.host, clientId: pending.clientId, tokens, email: tokens.email, connectedBy: req.session.userId });
    await recordAuditEvent(asSessionActor(req), {
      action: 'project.posthog_connected', targetType: 'site', targetId: String(project.id), tenantSiteId: project.id, tenantName: project.name,
      metadata: { workspaceId: project.workspace_id, posthogAccount: tokens.email, host: pending.host }, success: true,
    });

    // Exactly one project on this sign-in: nothing to choose, so connect it now and say so. Otherwise the popup reopens
    // on the project picker.
    let saved = false;
    const listed = await listPosthogProjects({ host: pending.host, accessToken: tokens.accessToken, scopedTeams: tokens.scopedTeams });
    if (listed.ok && listed.projects.length === 1) {
      const done = await finishPosthogProject(project.id, { projectId: listed.projects[0].id, projectName: listed.projects[0].name });
      saved = done.ok;
    }
    return back({ ws: project.workspace_id ?? '', finish: project.id, posthog: saved ? 'saved' : 'connected' });
  } catch (err) {
    const code = err instanceof PosthogConnectError ? err.code : 'exchange_failed';
    if (!(err instanceof PosthogConnectError)) console.error('[projects] PostHog callback failed:', err.message);
    return back({ finish: pending?.siteId ?? '', pherror: code });
  }
});

// The PostHog projects this sign-in can read, for the picker.
router.get('/projects/:siteId/connect/posthog/projects', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const access = await getFreshPosthogAccess(req.projectId);
    if (!access.ok) {
      const signedOut = access.reason === 'not_connected';
      return res.status(signedOut ? 409 : 502).json({ error: signedOut ? 'Sign in to PostHog first.' : access.detail, code: signedOut ? 'NOT_SIGNED_IN' : 'POSTHOG_UNAVAILABLE' });
    }
    const listed = await listPosthogProjects({ host: access.host, accessToken: access.accessToken });
    if (!listed.ok) return res.status(502).json({ error: listed.detail || 'PostHog could not be reached.', code: 'POSTHOG_UNAVAILABLE' });
    res.json({ projects: listed.projects, selected: access.projectId ?? null });
  } catch (err) { next(err); }
});

router.post('/projects/:siteId/connect/posthog/select', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const projectId = String(req.body?.projectId ?? '').trim();
    if (!projectId) return res.status(400).json({ error: 'Choose which PostHog project is this website.' });
    const access = await getFreshPosthogAccess(req.projectId);
    if (!access.ok) return res.status(access.reason === 'not_connected' ? 409 : 502).json({ error: access.reason === 'not_connected' ? 'Sign in to PostHog first.' : access.detail });
    // Only a project this sign-in can actually read: the list is PostHog's own answer, not something the browser supplies.
    const listed = await listPosthogProjects({ host: access.host, accessToken: access.accessToken });
    if (!listed.ok) return res.status(502).json({ error: listed.detail || 'PostHog could not be reached.' });
    const chosen = listed.projects.find((p) => p.id === projectId);
    if (!chosen) return res.status(400).json({ error: 'That PostHog project is not available to this sign-in.' });

    const done = await finishPosthogProject(req.projectId, { projectId: chosen.id, projectName: chosen.name });
    if (!done.ok) return res.status(400).json({ connected: true, verified: false, reason: done.reason, error: done.detail });
    res.json({ connected: true, verified: true, backfilling: true, connection: publicPosthogConnection(await getPosthogConnection(req.projectId)) });
  } catch (err) { next(err); }
});

// Written here rather than in the UI so the steps stay correct for self-hosted and EU clients too, and so the same
// words are available to the API, the app and a support reply.
function posthogGuide() {
  return {
    optional: true,
    whyBother: 'PostHog shows where people drop out of a flow, what an individual visitor did, and whether they came back. Google Analytics can tell you how many people arrived and from where, but not those things.',
    needed: ['A PostHog account with a project already receiving events', 'That project\'s numeric project ID', 'A personal API key with read access to the project'],
    steps: [
      'In PostHog, open Settings, then Project, and copy the Project ID (a number).',
      'Open your own avatar menu, then Personal API keys, and create a key. Give it read access to the project — it never needs write access.',
      'If your PostHog is on the EU cloud or self-hosted, note its address (for example https://eu.posthog.com, or your own domain). Leave the host as-is for the US cloud.',
      'Paste the project ID and the key here. We check them straight away and tell you if either is wrong.',
    ],
    notes: [
      'The key is encrypted before it is stored and is never shown again, not even to you.',
      'We only ever read from PostHog. Nothing is written to your project.',
      'You can disconnect at any time, and nothing else about your reports changes.',
    ],
    ifYouDoNotHaveIt: 'Skip this. Everything else works exactly the same, and you can connect it later if you ever start using PostHog.',
  };
}

router.get('/google/callback', async (req, res) => {
  if (req.session?.googleSignIn) return googleSignInCallback(req, res);
  if (req.session?.gbpConnect) return businessProfileCallback(req, res);
  const back = (params) => res.redirect(`/workspace?${new URLSearchParams(params)}`);
  const pending = req.session?.googleConnect;
  if (req.session) delete req.session.googleConnect; // single use, whatever happens next
  try {
    if (!req.session?.userId) return res.redirect('/');
    if (req.query.error) return back({ finish: pending?.siteId ?? '', gerror: 'cancelled' });
    // The nonce was minted for this session, this user and this project, and is good for
    // ten minutes: a link copied to someone else, replayed, or left open for a day is refused.
    const fresh = pending && Date.now() - pending.at < 10 * 60 * 1000;
    if (!fresh || !req.query.state || req.query.state !== pending.nonce || pending.userId !== req.session.userId) {
      return back({ gerror: 'expired' });
    }

    if ((await getUserStatus(req.session.userId)) !== 'active') return back({ gerror: 'denied' });
    const ctx = await getAccessContext(req.session.userId, pending.siteId);
    const role = ctx && siteRoleFromDecision(decideSiteAccess({ ...ctx, companySiteId: companySiteId() }));
    if (!role || !roleAtLeast(role, 'admin')) return back({ gerror: 'denied' });
    const project = await getProject(pending.siteId);
    if (!project) return back({ gerror: 'denied' });

    const { refreshToken, email, scopes } = await exchangeCode({ code: String(req.query.code || ''), redirectUri: pending.redirectUri });
    // A different Google account sees different properties: the ones saved for the old
    // account are not known to be readable by this one, so they are cleared and chosen again.
    const before = await getGoogleConnection(project.id).catch(() => null);
    if (before && before.google_email && email && before.google_email.toLowerCase() !== email.toLowerCase()) {
      await clearSiteGoogleProperties(project.id);
    }
    await saveGoogleConnection({
      siteId: project.id, email, refreshTokenEnc: encryptSecret(refreshToken), scopes, connectedBy: req.session.userId,
    });
    forgetProjectGoogleAuth(project.id);
    import('../ingest/ga4.js').then((m) => m.forgetGa4Client(project.id)).catch(() => {});

    const audit = (action, metadata) => recordAuditEvent(asSessionActor(req), {
      action, targetType: 'site', targetId: String(project.id), tenantSiteId: project.id, tenantName: project.name,
      metadata: { workspaceId: project.workspace_id, ...metadata }, success: true,
    });
    await audit('project.google_connected', { googleAccount: email });

    // Exactly one Search Console property and one Analytics property on this account:
    // nothing to choose, so save them now and say so. Otherwise leave the choice to the
    // person (the popup reopens with their account's list and the best match selected).
    let saved = false;
    try {
      const picked = autoPickProperties(await googleLists(await getProjectGoogleAuth(project)));
      if (picked.gscProperty && picked.ga4PropertyId) {
        await updateSiteConnection({ siteId: project.id, gscProperty: picked.gscProperty, ga4PropertyId: picked.ga4PropertyId });
        await audit('tenant.connected', { gscProperty: picked.gscProperty, ga4PropertyId: picked.ga4PropertyId, selfServe: true, ownGoogle: true, automatic: true });
        saved = true;
      }
    } catch (err) {
      // e.g. another project already holds this pair (unique) — fall through to asking.
      console.error(`[projects] automatic property save skipped for site ${project.id}:`, err.message);
    }
    return back({ ws: project.workspace_id ?? '', finish: project.id, google: saved ? 'saved' : 'connected' });
  } catch (err) {
    const code = err instanceof GoogleConnectError ? err.code : 'exchange_failed';
    if (!(err instanceof GoogleConnectError)) console.error('[projects] Google callback failed:', err.message);
    return back({ finish: pending?.siteId ?? '', gerror: code });
  }
});

// Stop reading with this person's Google account. The property ids go too: they belonged
// to that account's view of Google, and keeping them would let the daily jobs quietly carry
// on through the shared platform account. The project reads nothing until Google is
// connected again.
router.delete('/projects/:siteId/connect/google', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const removed = await deleteGoogleConnection(req.projectId);
    if (removed) await clearSiteGoogleProperties(req.projectId);
    forgetProjectGoogleAuth(req.projectId);
    import('../ingest/ga4.js').then((m) => m.forgetGa4Client(req.projectId)).catch(() => {});
    if (removed) {
      await recordAuditEvent(req, {
        action: 'project.google_disconnected', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name,
        metadata: { workspaceId: req.project.workspace_id }, success: true,
      });
    }
    res.json({ disconnected: removed });
  } catch (e) { next(e); }
});

router.post('/projects/:siteId/connect/google', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const staff = await canPickFromSharedAccounts(req);
    const own = await getGoogleConnection(req.projectId);
    if (!own && !staff) return res.status(403).json({ error: 'Connect your Google account first.', code: 'GOOGLE_NOT_CONNECTED' });

    const gscProperty = String(req.body?.gscProperty || '').trim();
    const ga4PropertyId = String(req.body?.ga4PropertyId || '').trim();
    if (!gscProperty || !GSC_PROPERTY_RE.test(gscProperty)) {
      return res.status(400).json({ error: 'Choose a Search Console property from the list.' });
    }
    if (!/^\d+$/.test(ga4PropertyId)) {
      return res.status(400).json({ error: 'Choose a Google Analytics property from the list.' });
    }

    // With the project's own connection, both values must be ones THAT account can reach,
    // checked against Google here rather than trusted from the request: naming another
    // client's property by hand cannot work, because this account cannot see it.
    if (own) {
      const lists = await googleLists(await getProjectGoogleAuth(req.project));
      const sc = Array.isArray(lists.searchConsole) && lists.searchConsole.some((r) => r.property === gscProperty);
      const ga = Array.isArray(lists.analytics) && lists.analytics.some((r) => r.propertyId === ga4PropertyId);
      if (!sc || !ga) return res.status(400).json({ error: 'That property is not one your Google account can access.' });
    }

    let site;
    try {
      site = await updateSiteConnection({ siteId: req.projectId, gscProperty, ga4PropertyId });
    } catch (err) {
      // Same guard the staff route has: two projects pointing at one property
      // pair would make every number ambiguous.
      if (err.code === '23505') return res.status(409).json({ error: 'Another project is already connected to this Search Console and Analytics pair.' });
      throw err;
    }
    await recordAuditEvent(req, {
      action: 'tenant.connected', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: site.name,
      metadata: { workspaceId: req.project.workspace_id, gscProperty, ga4PropertyId, selfServe: true, ownGoogle: Boolean(own) }, success: true,
    });
    res.json({ state: connectionState(site) });
  } catch (e) { next(e); }
});

// "Which of my Business Profiles is this?": sign in with the Google account that manages them, approve read access,
// and pick from the list (see integrations/gbp-locations.js). A separate, optional consent from Connect Google, and
// the list is read once and held in the session for a few minutes: no long-lived token is stored.
const GBP_SESSION_MS = 15 * 60 * 1000;

router.get('/projects/:siteId/connect/business-profile/start', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    if (!googleConnectConfigured()) return res.status(503).json({ error: GOOGLE_ERRORS.not_configured, code: 'NOT_CONFIGURED' });
    const nonce = newConnectNonce();
    const redirectUri = redirectUriFor(`${req.protocol}://${req.get('host')}`);
    req.session.gbpConnect = { nonce, siteId: req.projectId, userId: req.userId, redirectUri, at: Date.now() };
    res.json({ url: buildBusinessConsentUrl({ redirectUri, state: nonce }) });
  } catch (e) { next(e); }
});

// What the Business step shows: the list this person's Google account returned a moment ago (if they just came back
// from Google for THIS project), and whether signing in with Google is possible on this server at all.
router.get('/projects/:siteId/connect/business-profile/locations', requireAuth, requireProjectRole('admin'), (req, res) => {
  const held = req.session?.gbpLocations;
  const fresh = held && held.siteId === req.projectId && held.userId === req.userId && Date.now() - held.at < GBP_SESSION_MS;
  // "Connect Google" for Business Profiles is offered only once Google has approved SuperRank's API access (it answers with
  // quota 0 until then). Off by default, so the step goes straight to "open your profile, copy its link, paste it"; set
  // GBP_LIST_ENABLED=true after the approval and the pick-from-your-list path appears with no other change.
  res.json({ canConnect: googleConnectConfigured() && process.env.GBP_LIST_ENABLED === 'true', locations: fresh ? held.locations : null, account: fresh ? held.email : null });
});

// Google's answer to the Business Profile sign-in. Same rules as the main callback (single-use nonce for THIS session,
// user and project, ten minutes, still an admin), and every outcome ends in a redirect back to the popup.
async function businessProfileCallback(req, res) {
  const pending = req.session.gbpConnect;
  delete req.session.gbpConnect; // single use, whatever happens next
  const back = (params) => res.redirect(`/workspace?${new URLSearchParams({ finish: pending?.siteId ?? '', ...params })}`);
  try {
    if (!req.session?.userId) return res.redirect('/');
    if (req.query.error) return back({ gbp: 'cancelled' });
    const fresh = pending && Date.now() - pending.at < 10 * 60 * 1000;
    if (!fresh || !req.query.state || req.query.state !== pending.nonce || pending.userId !== req.session.userId) return back({ gbp: 'expired' });
    if ((await getUserStatus(req.session.userId)) !== 'active') return back({ gbp: 'denied' });
    const ctx = await getAccessContext(req.session.userId, pending.siteId);
    const role = ctx && siteRoleFromDecision(decideSiteAccess({ ...ctx, companySiteId: companySiteId() }));
    if (!role || !roleAtLeast(role, 'admin')) return back({ gbp: 'denied' });
    const project = await getProject(pending.siteId);
    if (!project) return back({ gbp: 'denied' });

    const { accessToken, email } = await exchangeBusinessCode({ code: String(req.query.code || ''), redirectUri: pending.redirectUri });
    const locations = await listBusinessLocations(accessToken);
    req.session.gbpLocations = { siteId: project.id, userId: req.session.userId, at: Date.now(), email, locations };
    await recordAuditEvent(asSessionActor(req), {
      action: 'project.business_profiles_listed', targetType: 'site', targetId: String(project.id), tenantSiteId: project.id, tenantName: project.name,
      metadata: { workspaceId: project.workspace_id, googleAccount: email, count: locations.length }, success: true,
    });
    return back({ gbp: 'listed' });
  } catch (err) {
    if (err instanceof GoogleConnectError) return back({ gbp: err.code });
    if (err?.gbp) {
      console.warn(`[projects] Business Profile list refused for site ${pending?.siteId}: ${err.gbp} (${err.message})`);
      return back({ gbp: err.gbp });
    }
    console.error('[projects] Business Profile callback failed:', err.message);
    return back({ gbp: 'failed' });
  }
}

// Google Business Profile: the optional step after Google. Nothing here is read from Google (no API
// access is needed): the person says whether they have one, pastes its Maps link, or says it does not apply.
router.post('/projects/:siteId/connect/business-profile', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const parsed = parseBusinessProfile(req.body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    let site;
    try {
      site = await setSiteBusinessProfile(req.projectId, parsed.value);
    } catch (err) {
      if (err?.code === '42703') return res.status(503).json({ error: 'Saving a Business Profile is not available on this server yet.' });
      throw err;
    }
    await recordAuditEvent(req, {
      action: 'project.business_profile_set', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: site.name,
      metadata: { workspaceId: req.project.workspace_id, status: parsed.value.status }, success: true,
    });
    if (req.session) delete req.session.gbpLocations; // the list was only there to choose from
    res.json({ state: connectionState(site) });
  } catch (e) { next(e); }
});

// Connecting a repo also runs the two things that decide whether the agent can
// ever open a real PR against it: discovery (its framework and URL-to-file map)
// and the config-completeness audit. Both are best-effort — a connect that
// saved the repo must not fail because discovery had a bad minute — and the
// audit's own result is what Integration Health reads back.
// getBranchSha throws "getBranchSha failed (404): ..." when GitHub has no such branch. Anything else (no access, a
// broken App key, GitHub down) is a different problem and must not be reported as a missing branch.
export const branchMissing = (err) => /failed \((404|422)\)/.test(String(err?.message || ''));

function branchCheckFailed(res, err, branch, match) {
  console.error(`[projects] could not check branch "${branch}" in ${match.fullName}:`, err?.message);
  return res.status(400).json({ error: `SuperRank could not read the branches of ${match.fullName} through GitHub, so "${branch}" could not be checked. Check that the app is still installed on it, then try again.` });
}

router.post('/projects/:siteId/connect/github', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    // Two ways to pick: staff from the shared SuperRank app's list, or anyone from THEIR OWN GitHub sign-in.
    const mine = req.body?.source === 'mine';
    if (!mine && !(await canPickFromSharedAccounts(req))) return sharedAccountsOnlyForStaff(res);
    const userSession = mine ? githubSessionFor(req) : null;
    if (mine && !userSession) return res.status(403).json({ error: 'Connect your GitHub account first.', code: 'GITHUB_NOT_CONNECTED' });
    const owner = String(req.body?.repoOwner || '').trim();
    const name = String(req.body?.repoName || '').trim();
    if (!/^[\w.-]+$/.test(owner) || !/^[\w.-]+$/.test(name)) {
      return res.status(400).json({ error: 'Choose a repository from the list.' });
    }

    // The installation id is taken from GitHub's own list, never from the
    // request: a caller-supplied id would let one project mint a token for an
    // installation it was never granted (github/credentials.js treats a stored
    // installation id as authoritative).
    const listing = mine ? { repos: (await listUserRepos(userSession.token)).repos } : await listGithubRepos();
    const match = (listing.repos || []).find((r) => r.owner.toLowerCase() === owner.toLowerCase() && r.name.toLowerCase() === name.toLowerCase());
    if (!match) {
      return res.status(400).json({
        error: 'The SuperRank GitHub app cannot reach that repository. Install it on the repository, or add the repository to the existing installation, then try again.',
        installUrl: listing.installUrl || null,
      });
    }

    // Runs before the branch checks: they sign in as the same App, and a broken key there used to read as
    // "There is no main branch" (live, 2026-11-17).
    // Prove the connect App can really act on this installation BEFORE the project is pointed at it: a wrong
    // key or App id would otherwise save fine and fail every pull request days later at 07:00.
    if (mine) {
      try {
        const { getInstallationToken } = await import('../github/app-auth.js');
        await getInstallationToken(String(match.installationId), { credentials: connectAppCredentials() });
      } catch (err) {
        console.error(`[projects] connect App could not act on installation ${match.installationId}:`, err.message);
        return res.status(400).json({ error: 'SuperRank could not get access to that repository through GitHub. Check that the app is still installed on it, then try again.' });
      }
    }

    const branch = String(req.body?.repoDefaultBranch || match.defaultBranch || 'main').trim();
    if (!/^[\w./-]+$/.test(branch)) return res.status(400).json({ error: 'That branch name has characters a branch cannot have.' });

    // A production branch other than the repository's own default: it must exist, or every day's work
    // would be cut from nothing.
    if (branch !== match.defaultBranch) {
      try {
        const { getBranchSha } = await import('../github/client.js');
        await getBranchSha({
          repo_owner: match.owner, repo_name: match.name, repo_default_branch: match.defaultBranch,
          github_app_installation_id: Number(match.installationId),
          ...(mine ? { github_app_id: Number(process.env.GITHUB_CONNECT_APP_ID), github_app_private_key_env_var: CONNECT_KEY_ENV } : {}),
        }, branch);
      } catch (err) {
        if (!branchMissing(err)) return branchCheckFailed(res, err, branch, match);
        return res.status(400).json({ error: `There is no "${branch}" branch in ${match.fullName}. Choose one from the list.` });
      }
    }

    // Optional stage branch: work is still cut from `branch` (production), but
    // the day's PR is opened into this one. Verified to exist BEFORE anything is
    // saved — a typo here would otherwise fail every PR the agent ever opens,
    // days later, with a GitHub error nobody connects to this field.
    const stageRaw = String(req.body?.prTargetBranch || '').trim();
    const prTargetBranch = stageRaw && stageRaw !== branch ? stageRaw : null;
    if (prTargetBranch) {
      if (!/^[\w./-]+$/.test(prTargetBranch)) return res.status(400).json({ error: 'That branch name has characters a branch cannot have.' });
      try {
        const { getBranchSha } = await import('../github/client.js');
        await getBranchSha({
          repo_owner: match.owner, repo_name: match.name, repo_default_branch: branch,
          github_app_installation_id: Number(match.installationId),
          ...(mine ? { github_app_id: Number(process.env.GITHUB_CONNECT_APP_ID), github_app_private_key_env_var: CONNECT_KEY_ENV } : {}),
        }, prTargetBranch);
      } catch (err) {
        if (!branchMissing(err)) return branchCheckFailed(res, err, prTargetBranch, match);
        return res.status(400).json({ error: `There is no "${prTargetBranch}" branch in ${match.fullName}. Create it on GitHub first, or leave this empty to open pull requests into ${branch}.` });
      }
    }

    const repoBefore = req.project; // the project as it was BEFORE this connect: decides whether this is a move to a different repository
    let site = await updateSiteRepoConfig({
      siteId: req.projectId,
      repoOwner: match.owner,
      repoName: match.name,
      repoUrl: `https://github.com/${match.fullName}`,
      repoDefaultBranch: branch,
      prTargetBranch,
      githubAppInstallationId: Number(match.installationId),
      // Connected through the person's own GitHub sign-in = through the SuperRank connect App: record that, so
      // the agent signs in as THAT App for this project. The shared-list path leaves this alone (Admizz,
      // Chayce and every older project keep exactly the App they have).
      ...(mine ? { githubAppId: Number(process.env.GITHUB_CONNECT_APP_ID), githubAppPrivateKeyEnvVar: CONNECT_KEY_ENV } : {}),
    });
    if (mine) delete req.session.githubUser; // the sign-in did its job; nothing of it stays

    // A move to a DIFFERENT repository: what was saved about the old one (map, design profile, templates) no longer describes this repo. Keep it under
    // _previousRepo, clear it, and let the steps below re-read the design and rebuild the map. See lib/repo-switch.js.
    if (isRepoSwitch(repoBefore, site)) {
      try {
        await applyRepoSwitchReset(req.projectId, { from: `${repoBefore.repo_owner}/${repoBefore.repo_name}`, to: match.fullName }, { patch: patchUrlFileMap });
        site = (await getSiteById(req.projectId)) || site;
        await recordAuditEvent(req, {
          action: 'tenant.repo_switched', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: site.name,
          metadata: { workspaceId: req.project.workspace_id, from: `${repoBefore.repo_owner}/${repoBefore.repo_name}`, to: match.fullName, mapKeptUnder: '_previousRepo', selfServe: true }, success: true,
        });
      } catch (err) {
        console.error(`[projects] repo switch cleanup failed for site ${req.projectId}:`, err.message);
      }
    }

    await recordAuditEvent(req, {
      action: 'tenant.repo_connected', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: site.name,
      metadata: { workspaceId: req.project.workspace_id, repo: match.fullName, repoDefaultBranch: branch, prTargetBranch, installationId: match.installationId, selfServe: true }, success: true,
    });

    // A genuinely first repo connection grants the same autonomy consent the staff route
    // grants (routes/clients.js): the agent then ships up to the daily limit as pull
    // requests, never merged by it, from the next 07:00 run. Without this a project
    // connected here would sit in the pipeline doing nothing. `req.project` is the row
    // from BEFORE this connect, which is what "first connection" is judged against.
    try {
      const shouldAutoEnable = await heavy.autoEnable();
      if (shouldAutoEnable({ existing: req.project, site })) {
        site = await updateSiteAutoRemediation({ siteId: req.projectId, enabled: true, dailyLimit: site.auto_remediation_daily_limit });
        await recordAuditEvent(req, {
          action: 'tenant.auto_remediation_enabled', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: site.name,
          metadata: { workspaceId: req.project.workspace_id, enabled: true, dailyLimit: site.auto_remediation_daily_limit, autoEnabledAtOnboarding: true, selfServe: true }, success: true,
        });
      }
    } catch (err) {
      console.error(`[projects] could not switch on autonomous fixes for site ${req.projectId}:`, err.message);
    }

    heavy.designProfile()
      .then((queue) => queue(site))
      .catch((err) => console.error(`[projects] could not queue design-profile derivation for site ${req.projectId}:`, err.message));

    let discovery = null;
    try {
      const runDiscovery = await heavy.discovery();
      discovery = await runDiscovery(site);
      if (discovery?.ok) site = (await getSiteById(req.projectId)) || site;
    } catch (err) {
      console.error(`[projects] repo discovery failed for site ${req.projectId}:`, err.message);
    }
    if (discovery?.ok) {
      try {
        const persistDerivedContentConfig = await heavy.contentConfig();
        const content = await persistDerivedContentConfig(site, discovery);
        if (content.applied) site = content.site || site;
      } catch (err) {
        console.error(`[projects] content-config derivation failed for site ${req.projectId}:`, err.message);
      }
    }
    // auditSite reports to the console and persists its gap count onto the site
    // row (db.js's recordActionCenterConfigCheck, migration 088) rather than
    // returning it, so the count is read back from there — the same number
    // Integration Health reads, never a second tally that could disagree.
    try {
      const auditSite = await heavy.audit();
      await auditSite(req.projectId);
      site = (await getSiteById(req.projectId)) || site;
    } catch (err) {
      console.error(`[projects] config-completeness check failed for site ${req.projectId}:`, err.message);
    }

    res.json({
      state: connectionState(site),
      techStack: site.tech_stack || null,
      // What the agent still needs, if anything: a gap count of 0 is a repo the
      // agent can actually apply work to. null means the check could not run,
      // which is NOT the same as clean and is shown as unknown.
      checks: {
        gaps: site.action_center_config_gap_count ?? null,
        checkedAt: site.action_center_config_checked_at || null,
      },
    });
  } catch (e) { next(e); }
});

// The baseline, run by the person who just connected the project — no staff
// step. Refuses before Google is connected rather than producing a baseline
// with no real data behind it.
router.post('/projects/:siteId/baseline', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const site = (await getSiteById(req.projectId)) || req.project;
    const state = connectionState(site);
    // The first baseline is part of setting a project up, so the person who set it
    // up may run it. Running it AGAIN re-runs every analysis agent, which costs
    // real money per click, so that stays with staff.
    if (state.baseline.done && !(await canPickFromSharedAccounts(req))) {
      return res.status(403).json({ error: 'This project already has its baseline. SuperRank re-runs it when it is needed.', code: 'STAFF_CONNECT' });
    }
    if (!state.google.connected) {
      return res.status(409).json({ error: 'Connect Google Search Console and Analytics first — the baseline is built from their real data.' });
    }
    // Already going (another tab, a reopened popup, a refresh)? Say so; the screen then
    // follows that run instead of starting a second one.
    const running = await jobLockInfo(jobKeyFor('baseline', req.projectId));
    if (running) return res.status(202).json({ running: true, startedAt: running.acquired_at, state: connectionState(site) });
    await recordAuditEvent(req, {
      action: 'tenant.baseline_started', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: site.name,
      metadata: { workspaceId: req.project.workspace_id, selfServe: true }, success: true,
    });
    const runBaselineSequence = await heavy.baseline();
    const result = await runBaselineSequence(req.projectId, site);
    const after = (await getSiteById(req.projectId)) || site;
    if (result.running) return res.status(202).json({ running: true, state: connectionState(after) });
    if (result.error) return res.status(422).json({ ...result, state: connectionState(after) });
    // A site that opted in (url_file_map.markerSetup.enabled) gets its markers-only setup PR as soon as the baseline is done, so the
    // next scheduled run starts fixing. Never blocks or fails the baseline response; idempotent if a setup PR is already open.
    if (after?.url_file_map?.markerSetup?.enabled === true) {
      import('../implementers/lib/marker-setup-run.js')
        .then((m) => m.setupMarkersForSite(after, { open: true }))
        .then((r) => console.log(`[projects] marker setup for site ${req.projectId}: ${r.status}${r.prUrl ? ` ${r.prUrl}` : ''}`))
        .catch((err) => console.error(`[projects] marker setup failed for site ${req.projectId}:`, err.message));
    }
    res.json({ ...result, state: connectionState(after) });
  } catch (e) { next(e); }
});

// Where the baseline stands, for a screen that was closed or refreshed while it ran.
router.get('/projects/:siteId/baseline', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const running = await jobLockInfo(jobKeyFor('baseline', req.projectId));
    const site = (await getSiteById(req.projectId)) || req.project;
    res.json({
      status: running ? 'running' : site.onboarded_at ? 'done' : 'idle',
      startedAt: running?.acquired_at || null,
      state: connectionState(site),
    });
  } catch (e) { next(e); }
});

// ───────── API tokens of this project ─────────

router.get('/projects/:siteId/tokens', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const rows = await listApiTokensForSite(req.projectId);
    res.json(rows.map((t) => ({ ...t, site_id: req.projectId, site_name: req.project.name })));
  } catch (e) { next(e); }
});

router.post('/projects/:siteId/tokens', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const { label, permissionLevel } = req.body || {};
    const level = permissionLevel || DEFAULT_PERMISSION_LEVEL;
    if (!PERMISSION_LEVELS.includes(level)) return res.status(400).json({ error: `Invalid permission level "${level}".` });
    const created = await createApiToken(req.projectId, {
      label: label ? String(label).trim().slice(0, 120) : null, createdBy: req.userId, permissionLevel: level,
    });
    await recordAuditEvent(req, {
      action: 'mcp_token.created', targetType: 'api_token', targetId: String(created.id), tenantSiteId: req.projectId, tenantName: req.project.name,
      metadata: { workspaceId: req.project.workspace_id, label: created.label, permissionLevel: level }, success: true,
    });
    res.status(201).json(created); // includes `token` (raw value), shown once
  } catch (e) { next(e); }
});

router.delete('/projects/:siteId/tokens/:tokenId', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const tokenId = Number(req.params.tokenId);
    const ok = Number.isInteger(tokenId) && (await revokeApiToken(req.projectId, tokenId));
    if (!ok) return res.status(404).json({ error: 'Token not found.' });
    await recordAuditEvent(req, {
      action: 'mcp_token.revoked', targetType: 'api_token', targetId: String(tokenId), tenantSiteId: req.projectId, tenantName: req.project.name,
      metadata: { workspaceId: req.project.workspace_id, tokenId }, success: true,
    });
    res.json({ revoked: true });
  } catch (e) { next(e); }
});

// ───────── who can open this project ─────────

router.get('/projects/:siteId/members', requireAuth, requireProjectRole('member'), async (req, res, next) => {
  try {
    const [members, invitations] = await Promise.all([listProjectMembers(req.projectId), listPendingInvitationsForProject(req.projectId)]);
    // Only the people with access to THIS project. Workspace-wide members are not
    // listed here, so a project-only person never learns who runs the workspace.
    res.json({ project: { id: req.project.id, name: req.project.name }, yourRole: req.projectRole, members, invitations });
  } catch (e) { next(e); }
});

router.post('/projects/:siteId/members', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    const workspace = req.project.workspace_id ? await getWorkspaceById(req.project.workspace_id) : null;
    if (!workspace) return res.status(400).json({ error: 'This project is not in a workspace yet.' });
    const result = await grantProjectAccess(req, workspace, email, req.body?.role || 'member', [req.projectId]);
    res.status(201).json(result);
  } catch (e) { sendError(res, e, next); }
});

router.patch('/projects/:siteId/members/:userId', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const targetId = Number(req.params.userId);
    const role = req.body?.role;
    if (!PROJECT_ROLES.includes(role)) return res.status(400).json({ error: 'role must be admin or member.' });
    // Only project-level access is changed here; a workspace member's role is changed in the workspace.
    if (!(await getProjectMembershipRole(targetId, req.projectId))) return res.status(404).json({ error: 'Member not found.' });
    await updateProjectMemberRole(req.projectId, targetId, role);
    await recordAuditEvent(req, {
      action: 'project.member_role_changed', targetType: 'user', targetId: String(targetId), tenantSiteId: req.projectId, tenantName: req.project.name,
      metadata: { workspaceId: req.project.workspace_id, newRole: role }, success: true,
    });
    res.json({ userId: targetId, role });
  } catch (e) { next(e); }
});

router.delete('/projects/:siteId/members/:userId', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const targetId = Number(req.params.userId);
    if (!(await getProjectMembershipRole(targetId, req.projectId))) return res.status(404).json({ error: 'Member not found.' });
    await removeProjectMember(req.projectId, targetId);
    await recordAuditEvent(req, {
      action: 'project.member_removed', targetType: 'user', targetId: String(targetId), tenantSiteId: req.projectId, tenantName: req.project.name,
      metadata: { workspaceId: req.project.workspace_id }, success: true,
    });
    res.json({ userId: targetId, removed: true });
  } catch (e) { next(e); }
});

// ───────── transfer this project to another workspace ─────────

// Only an owner of the workspace holding the project (or the platform admin) can move
// it, and only into a workspace where they are at least an admin. The target is a 404
// otherwise, so a workspace they cannot touch is never confirmed to exist. With
// keepAccess (the default) everyone who can open it now keeps access to this project.
router.post('/projects/:siteId/transfer', requireAuth, requireProjectRole('owner'), async (req, res, next) => {
  try {
    const toWorkspaceId = Number(req.body?.toWorkspaceId);
    if (!Number.isInteger(toWorkspaceId) || toWorkspaceId <= 0) return res.status(400).json({ error: 'toWorkspaceId is required.' });
    const [target, user, membershipRole] = await Promise.all([getWorkspaceById(toWorkspaceId), getUserById(req.userId), getMembershipRole(req.userId, toWorkspaceId)]);
    const targetRole = target && effectiveWorkspaceRole({ user, membershipRole, companySiteId: companySiteId() });
    if (!targetRole || !roleAtLeast(targetRole, 'admin')) return res.status(404).json({ error: 'Not found.' });
    if (req.project.workspace_id === toWorkspaceId) return res.status(400).json({ error: `${req.project.name} is already in ${target.name}.` });

    const plan = await transferProject({ siteId: req.projectId, toWorkspaceId, keepAccess: req.body?.keepAccess !== false, createdBy: req.userId });
    if (!plan.ok) return res.status(400).json({ error: plan.problems[0] });
    await recordAuditEvent(req, {
      action: 'project.transferred', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name,
      metadata: { workspaceId: toWorkspaceId, fromWorkspaceId: req.project.workspace_id, keptAccess: plan.grants.length }, success: true,
    });
    res.json({ project: { id: req.projectId, name: req.project.name }, workspace: { id: target.id, name: target.name }, keptAccess: plan.grants.map((g) => g.email) });
  } catch (e) { next(e); }
});

// ───────── delete this project ─────────
//
// Owner of the workspace holding the project (or the platform admin) only, and the exact project name has to
// be typed back, the same re-typing the admin screen asks for. It is a soft delete (see softDeleteProject):
// the project leaves every list and the agent stops, but nothing is destroyed, so it can be restored.
// The company's own project can never be deleted from here.
router.delete('/projects/:siteId', requireAuth, requireProjectRole('owner'), async (req, res, next) => {
  try {
    if (req.projectId === companySiteId()) return res.status(400).json({ error: "SuperRank's own project cannot be deleted." });
    if (req.project.status === 'soft_deleted') return res.status(404).json({ error: 'Not found.' });
    const confirmName = String(req.body?.confirmName ?? '').trim();
    if (confirmName !== req.project.name) return res.status(400).json({ error: `Type the project's exact name ("${req.project.name}") to confirm.` });

    if (!(await softDeleteProject(req.projectId))) return res.status(409).json({ error: 'This project could not be deleted right now. Refresh and try again.' });

    // Its stored Google sign-in goes now, not later: a deleted project must not keep a working credential.
    await deleteGoogleConnection(req.projectId);
    forgetProjectGoogleAuth(req.projectId);
    import('../ingest/ga4.js').then((m) => m.forgetGa4Client(req.projectId)).catch(() => {});

    await recordAuditEvent(req, {
      action: 'project.deleted', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name,
      metadata: { workspaceId: req.project.workspace_id, softDelete: true }, success: true,
    });

    // If this was the project they are looking at, move the session to another one they can open (or to none),
    // so their next request is not a 403 against a deleted project.
    let activeSiteId = req.session?.siteId ?? null;
    if (activeSiteId === req.projectId) {
      activeSiteId = await pickLoginSite(await getUserById(req.userId), { companySiteId: companySiteId() });
      req.session.siteId = activeSiteId || null;
    }
    res.json({ deleted: true, activeSiteId });
  } catch (e) { next(e); }
});

// ── Brand & topics: what the project's own people tell the agents (the Project settings "Brand & topics" tab) ──────────────────────
// Reading needs member access; adding and removing need a project admin, the same gate as the business profile review. Every query is scoped to req.projectId.
router.get('/projects/:siteId/brand', requireAuth, requireProjectRole('member'), async (req, res, next) => {
  try {
    const { listBrandDocuments, listRequestedTopics, getBrandAbout, MAX_ABOUT_CHARS } = await import('../store/brand.js');
    const [documents, topics, about] = await Promise.all([listBrandDocuments(req.projectId), listRequestedTopics(req.projectId), getBrandAbout(req.projectId)]);
    res.json({ documents, topics, about: about.about, aboutUpdatedAt: about.updated_at, maxAboutChars: MAX_ABOUT_CHARS, canEdit: req.projectRole !== 'member' });
  } catch (err) { next(err); }
});

router.put('/projects/:siteId/brand/about', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const { setBrandAbout, MAX_ABOUT_CHARS } = await import('../store/brand.js');
    const about = typeof req.body?.about === 'string' ? req.body.about.replace(/\u0000/g, '').trim() : null;
    if (about === null) return res.status(400).json({ error: 'Send the text about the brand.' });
    if (about.length > MAX_ABOUT_CHARS) return res.status(400).json({ error: `That is too long (${about.length} characters; the limit is ${MAX_ABOUT_CHARS}). Put the detail in a document instead.` });
    const saved = await setBrandAbout(req.projectId, about, req.userId);
    recordAuditEvent(req, { action: 'brand.about_saved', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name, success: true });
    res.json({ about: saved.about, aboutUpdatedAt: saved.updated_at });
  } catch (err) { next(err); }
});

// A document sent as the file itself (Word, PDF or text): the text is read out of it and saved; the file is not kept.
router.post('/projects/:siteId/brand/documents/upload', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const [{ addBrandDocument, MAX_DOC_CHARS }, { extractDocumentText }] = await Promise.all([import('../store/brand.js'), import('../lib/document-text.js')]);
    const fileName = typeof req.query?.name === 'string' ? req.query.name.trim().slice(0, 200) : '';
    if (!fileName) return res.status(400).json({ error: 'The file has no name.' });
    const text = await extractDocumentText({ name: fileName, buffer: Buffer.isBuffer(req.body) ? req.body : null });
    if (text.length > MAX_DOC_CHARS) return res.status(400).json({ error: `That file has ${text.length.toLocaleString()} characters of text; the limit for one document is ${MAX_DOC_CHARS.toLocaleString()}. Split it into parts.` });
    const name = fileName.replace(/\.[^.]+$/, '').slice(0, 120) || fileName;
    const doc = await addBrandDocument(req.projectId, { name, content: text }, req.userId);
    recordAuditEvent(req, { action: 'brand.document_added', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name, success: true });
    res.status(201).json({ ...doc, chars: text.length });
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});

router.post('/projects/:siteId/brand/documents', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const { addBrandDocument, MAX_DOC_CHARS } = await import('../store/brand.js');
    const name = typeof req.body?.name === 'string' ? req.body.name.trim().slice(0, 120) : '';
    const content = typeof req.body?.content === 'string' ? req.body.content.replace(/\u0000/g, '').trim() : '';
    if (!name) return res.status(400).json({ error: 'Give the document a name.' });
    if (!content) return res.status(400).json({ error: 'The document is empty.' });
    if (content.length > MAX_DOC_CHARS) return res.status(400).json({ error: `That document is too long (${content.length} characters; the limit is ${MAX_DOC_CHARS}). Add it in parts.` });
    const doc = await addBrandDocument(req.projectId, { name, content }, req.userId);
    recordAuditEvent(req, { action: 'brand.document_added', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name, success: true });
    res.status(201).json(doc);
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});

router.delete('/projects/:siteId/brand/documents/:id', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const { deleteBrandDocument } = await import('../store/brand.js');
    const ok = await deleteBrandDocument(req.projectId, Number(req.params.id));
    if (!ok) return res.status(404).json({ error: 'Not found.' });
    recordAuditEvent(req, { action: 'brand.document_deleted', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name, success: true });
    res.json({ deleted: true });
  } catch (err) { next(err); }
});

// A topic the person wants a blog on: it enters the keyword queue as their own request and is planned as a blog right away, so the daily run drafts it.
router.post('/projects/:siteId/brand/topics', requireAuth, requireProjectRole('admin'), async (req, res, next) => {
  try {
    const topic = typeof req.body?.topic === 'string' ? req.body.topic.replace(/\s+/g, ' ').trim() : '';
    if (!topic) return res.status(400).json({ error: 'Type the topic you want a blog on.' });
    if (topic.length > 200) return res.status(400).json({ error: 'A topic must be 200 characters or fewer.' });
    const [{ createUserKeywordGap }, { applyGapPlan }] = await Promise.all([import('../store/data-analyst.js'), import('./keywords.js')]);
    const gap = await createUserKeywordGap(req.projectId, topic, 'Added on the Brand & topics tab as a topic to write a blog on.');
    const planned = await applyGapPlan(req.projectId, gap.id, 'blog');
    recordAuditEvent(req, { action: 'brand.topic_added', targetType: 'site', targetId: String(req.projectId), tenantSiteId: req.projectId, tenantName: req.project.name, success: true });
    res.status(gap.alreadyQueued ? 200 : 201).json({ ...gap, planned });
  } catch (err) { if (err.status) return res.status(err.status).json({ error: err.message }); next(err); }
});

export default router;
