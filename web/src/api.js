import { safeErrorMessage } from './lib/errors.js';
import { createSseParser } from './lib/sse.js';

// Ceiling only, not a target duration — Run Full Analysis legitimately awaits
// ~19 parallel agents server-side, some LLM-heavy. Without this, a stalled
// request leaves the calling page's "Running…" state stuck forever with no
// way for the user to tell a hang from real, still-in-progress work.
const REQUEST_TIMEOUT_MS = 5 * 60_000;

// Appends `?siteId=`/`&siteId=` when siteId is set — used by actionCenter's
// methods to carry a platform_admin's cross-client site override through to
// the server (see server/routes/action-center.js's siteId-override
// middleware). A no-op for every normal tenant call, where siteId is undefined.
function withSite(path, siteId) {
  if (!siteId) return path;
  return `${path}${path.includes('?') ? '&' : '?'}siteId=${encodeURIComponent(siteId)}`;
}

// Thin fetch wrapper. Sends cookies (session) and throws on non-2xx.
//
// Set by App.jsx from /me. When the person has read-only access, a write is refused here with a plain
// message instead of a 403 from the server; the server still enforces it either way. Mirrors the server's
// short list of personal actions that stay allowed (server/store/workspaces.js READ_ONLY_ALLOWED_WRITES).
let readOnlyAccess = false;
export function setReadOnlyAccess(v) { readOnlyAccess = Boolean(v); }
const READ_ONLY_OK = /^\/(logout|login.*|signup.*|workspaces\/switch|workspaces|workspaces\/\d+.*|projects\/\d+.*|change-password|verify-password|notifications.*)\/?(\?.*)?$/;

// Every thrown Error's `.message` here is passed through safeErrorMessage
// (lib/errors.js) — the one place in the whole frontend this needs to
// happen, since ~90 components across this app just do
// `setError(e.message || '...')` with no sanitization of their own. The
// server already centralizes this at the source (server/lib/errors.js), so
// this is defense-in-depth: it also catches a raw browser/network-level
// failure (a fetch() TypeError, a devtools-visible connection error) that
// never went through the server's sanitizer at all.
async function req(path, opts = {}) {
  if (readOnlyAccess && String(opts.method || 'GET').toUpperCase() !== 'GET' && !READ_ONLY_OK.test(path)) {
    throw Object.assign(new Error('You have read-only access to this project, so you can look but not change anything.'), { status: 403, code: 'READ_ONLY' });
  }
  let res;
  try {
    res = await fetch(`${import.meta.env.BASE_URL}api${path}`, {
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      ...opts,
    });
  } catch (e) {
    if (e.name === 'TimeoutError') {
      throw new Error('Request timed out — it may still be running on the server.');
    }
    throw new Error(safeErrorMessage(e?.message, 'Could not reach the server — check your connection and try again.'));
  }
  if (res.status === 401) {
    // Lets App.jsx react to a session going invalid on ANY data call, not
    // just the ones that explicitly check for it — without this, mid-session
    // expiry just left individual pages showing local error states while
    // the URL/rendered-Login mismatch bug (see App.jsx) never got triggered.
    window.dispatchEvent(new Event('api:unauthorized'));
    throw new Error('UNAUTH');
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = safeErrorMessage(body.error, 'Something went wrong — please try again.');
    // Most callers only ever read `.message` — this just makes any other
    // fields a specific error response includes (e.g. render-mode-uncertain's
    // confidence/suggestedMode) available to callers that need them, without
    // changing behavior for the ones that don't. Those fields are always
    // categorical/enum-shaped, never raw error text, so they don't need the
    // same sanitization `.message` just got.
    throw Object.assign(new Error(message), body, { status: res.status });
  }
  return res.json();
}

// The logged-in client's OWN site, for the calls that have a client-facing mirror on the server
// (keywords, the Analyst, backlinks). Pass it wherever a staff page would pass a client id: the
// server then takes the site from the session and never from the URL, so a client can only ever
// reach their own. Staff pages keep passing real ids and keep using the /internal/... routes.
export const SELF = 'self';
const kw = (siteId) => (siteId === SELF ? '/keywords' : `/internal/keywords/${siteId}`);

export const api = {
  me: () => req('/me'),
  login: (email, password) => req('/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  // Public — no session required to call this (same as /login). Only ever
  // creates a pending signup_requests row, never a real account.
  submitSignupRequest: (body) => req('/signup-requests', { method: 'POST', body: JSON.stringify(body) }),
  // The link in the approval email: look the token up (no side effects), then confirm (creates the login).
  signupVerify: {
    peek: (token) => req(`/signup/verify?token=${encodeURIComponent(token)}`),
  },
  // The approval email's Sign in button: the sign-in page sends the link's token with the password they
  // chose at sign-up; the server checks it, uses the link, creates the login and signs them in.
  passwordReset: (token, newPassword) => req(`/password-reset/${encodeURIComponent(token)}`, { method: 'POST', body: JSON.stringify({ newPassword }) }),
  // "Continue" on the approval page: the emailed link alone is the way in, no password.
  signupContinue: (token) => req('/signup/activate', { method: 'POST', body: JSON.stringify({ token, oneClick: true }) }),
  signupActivate: (token, password, newPassword) => req('/signup/activate', { method: 'POST', body: JSON.stringify({ token, password, newPassword }) }),
  // Sign in with an emailed 6-digit code.
  loginCode: {
    send: (email) => req('/login/code/send', { method: 'POST', body: JSON.stringify({ email }) }),
    verify: (email, code) => req('/login/code/verify', { method: 'POST', body: JSON.stringify({ email, code }) }),
  },
  // Public — no session required to call this (same as /login). Only ever
  // creates a contact_requests row: a lightweight lead, never an account.
  submitContactRequest: (body) => req('/contact-requests', { method: 'POST', body: JSON.stringify(body) }),
  logout: () => req('/logout', { method: 'POST' }),
  changePassword: (currentPassword, newPassword) =>
    req('/change-password', { method: 'POST', body: JSON.stringify({ currentPassword, newPassword }) }),
  verifyPassword: (password) => req('/verify-password', { method: 'POST', body: JSON.stringify({ password }) }),
  sites: () => req('/sites'),
  // Workspaces the signed-in user belongs to (a platform admin sees all), each
  // with its projects, and the switch endpoint that changes the active project.
  workspaces: () => req('/workspaces'),
  switchProject: (siteId) => req('/workspaces/switch', { method: 'POST', body: JSON.stringify({ siteId }) }),
  workspace: {
    // Create a workspace (creator becomes owner; a platform admin may pass ownerEmail to set one up for a client).
    create: (body) => req('/workspaces', { method: 'POST', body: JSON.stringify(body) }),
    rename: (id, name) => req(`/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
    // The owner removes their own workspace; its name must be typed back.
    remove: (id, confirmName) => req(`/workspaces/${id}`, { method: 'DELETE', body: JSON.stringify({ confirmName }) }),
    // Projects with their goal + plain health checks, and recent activity.
    overview: (id) => req(`/workspaces/${id}/overview`),
    setGoal: (id, siteId, goal) => req(`/workspaces/${id}/projects/${siteId}/goal`, { method: 'PUT', body: JSON.stringify(goal) }),
    handover: (id, body) => req(`/workspaces/${id}/handover`, { method: 'POST', body: JSON.stringify(body) }),
    tokens: {
      list: (id) => req(`/workspaces/${id}/tokens`),
      create: (id, body) => req(`/workspaces/${id}/tokens`, { method: 'POST', body: JSON.stringify(body) }),
      revoke: (id, tokenId) => req(`/workspaces/${id}/tokens/${tokenId}`, { method: 'DELETE' }),
    },
    members: (id) => req(`/workspaces/${id}/members`),
    createProject: (id, body) => req(`/workspaces/${id}/projects`, { method: 'POST', body: JSON.stringify(body) }),
    invite: (id, body) => req(`/workspaces/${id}/members`, { method: 'POST', body: JSON.stringify(body) }),
    setRole: (id, userId, role) => req(`/workspaces/${id}/members/${userId}`, { method: 'PATCH', body: JSON.stringify({ role }) }),
    remove: (id, userId) => req(`/workspaces/${id}/members/${userId}`, { method: 'DELETE' }),
  },
  // The platform admin's own view across every client workspace (404 for anyone else).
  platform: {
    workspaces: () => req('/platform/workspaces'),
    // Every client's day: the closed record, what is blocked and why, who merged what, and the alerts (platform admins only).
    deliveryStatus: () => req('/platform/delivery/status'),
    // AI usage per project against its allowance; set an allowance; start a fresh count (platform admins only).
    usage: (month) => req(`/platform/usage${month ? `?month=${encodeURIComponent(month)}` : ''}`),
    saveUsageLimit: (siteId, body) => req(`/platform/usage/${encodeURIComponent(siteId)}/limit`, { method: 'PUT', body: JSON.stringify(body) }),
    resetUsage: (siteId) => req(`/platform/usage/${encodeURIComponent(siteId)}/reset`, { method: 'POST' }),
    // What the system learned from its failures and waits on a person for; approve or reject one (platform admins only).
    learnedRules: () => req('/platform/learned-rules'),
    decideLearnedRule: (id, decision) => req(`/platform/learned-rules/${encodeURIComponent(id)}/${decision}`, { method: 'POST' }),
    // Agent instances, read only: one row per project, and one project's counts and statuses (never its content).
    instances: () => req('/platform/instances'),
    // AI crawler visits for every client, side by side (platform admins only).
    aiCrawlers: (days = 28) => req(`/platform/ai-crawlers?days=${days}`),
    instance: (siteId) => req(`/platform/instances/${siteId}`),
    masterAgent: () => req('/platform/master-agent'),
    // Industry sets (what the platform knows up front about each industry). A saved set replaces the built-in default; reset restores it.
    industrySets: () => req('/platform/industry-sets'),
    saveIndustrySet: (industry, set) => req(`/platform/industry-sets/${industry}`, { method: 'PUT', body: JSON.stringify({ set }) }),
    resetIndustrySet: (industry) => req(`/platform/industry-sets/${industry}`, { method: 'DELETE' }),
    // Switch the Master Agent between off / shadow / on. The server enforces the readiness rule and the server-setting ceiling.
    setMasterMode: (mode) => req('/platform/master-agent/mode', { method: 'PUT', body: JSON.stringify({ mode }) }),
    // Auto-fixes (autonomous shipping) for one project. Needs a connected GitHub repository to turn on.
    setAutonomy: (siteId, enabled) => req(`/platform/projects/${siteId}/autonomy`, { method: 'PUT', body: JSON.stringify({ enabled }) }),
    // Platform admin: remove a whole workspace and its projects. The workspace name must be typed back.
    deleteWorkspace: (id, confirmName) => req(`/platform/workspaces/${id}`, { method: 'DELETE', body: JSON.stringify({ confirmName }) }),
    // Records that support opened a client's project, before the page switches to it.
    supportView: (siteId) => req('/platform/support-view', { method: 'POST', body: JSON.stringify({ siteId }) }),
    // People who started /get-started and have not finished: progress, the one reminder email, and its settings.
    signupProgress: {
      list: (days = 30) => req(`/platform/signup-progress?days=${days}`),
      remind: (userId) => req(`/platform/signup-progress/${userId}/remind`, { method: 'POST' }),
      mute: (userId, muted) => req(`/platform/signup-progress/${userId}/mute`, { method: 'POST', body: JSON.stringify({ muted }) }),
      resumeLink: (userId) => req(`/platform/signup-progress/${userId}/resume-link`, { method: 'POST' }),
      settings: () => req('/platform/signup-recovery/settings'),
      saveSettings: (body) => req('/platform/signup-recovery/settings', { method: 'PUT', body: JSON.stringify(body) }),
    },
  },
  // One project, for the people who manage or watch it. A project admin manages
  // just their project; a workspace admin reaches the same routes for any project
  // in their workspace.
  project: {
    overview: (siteId) => req(`/projects/${siteId}/overview`),
    setGoal: (siteId, goal) => req(`/projects/${siteId}/goal`, { method: 'PUT', body: JSON.stringify(goal) }),
    // Brand & topics tab: the project's own documents and the topics it wants blogs on, and its business profile (fields a person can correct).
    brand: {
      get: (siteId) => req(`/projects/${siteId}/brand`),
      saveAbout: (siteId, about) => req(`/projects/${siteId}/brand/about`, { method: 'PUT', body: JSON.stringify({ about }) }),
      // The file's own bytes (Word, PDF or text); the server reads the text out of it.
      uploadDocument: (siteId, file) => req(`/projects/${siteId}/brand/documents/upload?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file, headers: { 'Content-Type': 'application/octet-stream' } }),
      addDocument: (siteId, doc) => req(`/projects/${siteId}/brand/documents`, { method: 'POST', body: JSON.stringify(doc) }),
      deleteDocument: (siteId, id) => req(`/projects/${siteId}/brand/documents/${id}`, { method: 'DELETE' }),
      addTopic: (siteId, topic) => req(`/projects/${siteId}/brand/topics`, { method: 'POST', body: JSON.stringify({ topic }) }),
      profile: (siteId) => req(`/projects/${siteId}/business-profile`),
      reviewProfile: (siteId, edits) => req(`/projects/${siteId}/business-profile/review`, { method: 'POST', body: JSON.stringify({ edits }) }),
      refreshProfile: (siteId) => req(`/projects/${siteId}/business-profile/refresh`, { method: 'POST' }),
    },
    // Delete the project (a soft delete the server can undo). The exact name must be sent back as confirmation.
    // Named deleteProject, NOT remove: project.remove is already 'remove a person from this project'.
    deleteProject: (siteId, confirmName) => req(`/projects/${siteId}`, { method: 'DELETE', body: JSON.stringify({ confirmName }) }),
    // Move the project to another workspace; keepAccess keeps everyone who can open it now.
    transfer: (siteId, body) => req(`/projects/${siteId}/transfer`, { method: 'POST', body: JSON.stringify(body) }),
    members: (siteId) => req(`/projects/${siteId}/members`),
    invite: (siteId, body) => req(`/projects/${siteId}/members`, { method: 'POST', body: JSON.stringify(body) }),
    setRole: (siteId, userId, role) => req(`/projects/${siteId}/members/${userId}`, { method: 'PATCH', body: JSON.stringify({ role }) }),
    remove: (siteId, userId) => req(`/projects/${siteId}/members/${userId}`, { method: 'DELETE' }),
    tokens: {
      list: (siteId) => req(`/projects/${siteId}/tokens`),
      create: (siteId, body) => req(`/projects/${siteId}/tokens`, { method: 'POST', body: JSON.stringify(body) }),
      revoke: (siteId, id) => req(`/projects/${siteId}/tokens/${id}`, { method: 'DELETE' }),
    },
    // Connecting a project itself: where it stands, plus the Search Console /
    // Analytics properties and GitHub repositories there are to choose from.
    // Nothing here is typed in by hand — every value is picked from these lists.
    connect: {
      state: (siteId, { shared = false } = {}) => req(`/projects/${siteId}/connect${shared ? '?shared=1' : ''}`),
      // Google's own sign-in: returns { url } to send the browser to. The person comes back to /workspace.
      googleStart: (siteId) => req(`/projects/${siteId}/connect/google/start`),
      githubMine: (siteId) => req(`/projects/${siteId}/connect/github/mine`),
      githubBranches: (siteId, owner, name) => req(`/projects/${siteId}/connect/github/branches?owner=${encodeURIComponent(owner)}&name=${encodeURIComponent(name)}`),
      githubStart: (siteId) => req(`/projects/${siteId}/connect/github/start`),
      googleDisconnect: (siteId) => req(`/projects/${siteId}/connect/google`, { method: 'DELETE' }),
      google: (siteId, body) => req(`/projects/${siteId}/connect/google`, { method: 'POST', body: JSON.stringify(body) }),
      githubRepos: (siteId, { fresh = false } = {}) => req(`/projects/${siteId}/connect/github${fresh ? '?fresh=1' : ''}`),
      github: (siteId, body) => req(`/projects/${siteId}/connect/github`, { method: 'POST', body: JSON.stringify(body) }),
      // Optional Google Business Profile answer: { status: 'linked' | 'none' | 'not_applicable', url? }
      // Pick the business from the Google account that manages it: start returns { url } for Google's own screen;
      // locations returns { canConnect, locations: [{ id, name, address, mapsUrl, verified }] | null, account }.
      businessProfileStart: (siteId) => req(`/projects/${siteId}/connect/business-profile/start`),
      businessProfileLocations: (siteId) => req(`/projects/${siteId}/connect/business-profile/locations`),
      businessProfile: (siteId, body) => req(`/projects/${siteId}/connect/business-profile`, { method: 'POST', body: JSON.stringify(body) }),
      // Optional PostHog, for a client who already uses it. GET returns { connected, connection, guide } — never the
      // key itself, which the server deliberately does not select. POST verifies the key immediately, so a wrong
      // project ID or host is reported here rather than discovered as empty charts a week later.
      posthog: (siteId) => req(`/projects/${siteId}/connect/posthog`),
      posthogSave: (siteId, body) => req(`/projects/${siteId}/connect/posthog`, { method: 'POST', body: JSON.stringify(body) }),
      posthogDisconnect: (siteId) => req(`/projects/${siteId}/connect/posthog`, { method: 'DELETE' }),
      // "Connect with PostHog": the server returns PostHog's own sign-in address; the person comes back to the Workspace page.
      posthogStart: (siteId, region, host) => req(`/projects/${siteId}/connect/posthog/start?region=${encodeURIComponent(region)}${host ? `&host=${encodeURIComponent(host)}` : ''}`),
      posthogProjects: (siteId) => req(`/projects/${siteId}/connect/posthog/projects`),
      posthogSelect: (siteId, projectId) => req(`/projects/${siteId}/connect/posthog/select`, { method: 'POST', body: JSON.stringify({ projectId }) }),
    },
    // Where a local business works: the town it is based in, then the places around it, in priority order.
    places: {
      get: (siteId) => req(`/projects/${siteId}/places`),
      save: (siteId, body) => req(`/projects/${siteId}/places`, { method: 'PUT', body: JSON.stringify(body) }),
    },
    // What the project offers: discovery PROPOSES from the client's own site, a person approves. Nothing proposed
    // steers research or content until it is approved here.
    capabilities: {
      list: (siteId) => req(`/projects/${siteId}/capabilities`),
      review: (siteId, id, body) => req(`/projects/${siteId}/capabilities/${id}/review`, { method: 'POST', body: JSON.stringify(body) }),
      add: (siteId, body) => req(`/projects/${siteId}/capabilities`, { method: 'POST', body: JSON.stringify(body) }),
      discover: (siteId) => req(`/projects/${siteId}/capabilities/discover`, { method: 'POST' }),
    },
    // Runs the real baseline (discovery, GSC/GA4 ingestion, first analysis).
    // Slow by nature — minutes, not seconds.
    baseline: (siteId) => req(`/projects/${siteId}/baseline`, { method: 'POST' }),
    baselineStatus: (siteId) => req(`/projects/${siteId}/baseline`),
  },
  // PostHog product metrics, when the project connected it. { summary: null } means not connected — a normal state.
  // The metrics router takes the site from the authenticated session (req.siteId), like every other route on it —
  // passing a siteId here would be ignored and would imply a per-site switch that does not exist.
  // The client's Industry page. { available: false } until the industry is confirmed from two signals.
  industry: (siteId) => req(`/projects/${siteId}/industry`),
  product: (start, end) => req(`/product?start=${start}&end=${end}`),
  // Google Analytics views by page title for a range, with the previous period alongside (the Visitors tab's Top pages).
  ga4Pages: (start, end, compareStart, compareEnd) => req(`/ga4-pages?start=${start}&end=${end}${compareStart && compareEnd ? `&compareStart=${compareStart}&compareEnd=${compareEnd}` : ''}`),
  demand: {
    prospects: () => req('/demand/prospects'),
    approve: (id) => req(`/demand/prospects/${id}/approve`, { method: 'POST' }),
    trialSignups: () => req('/demand/trial-signups'),
  },
  agents: () => req('/agents'),
  agentsStatus: () => req('/agents/status'),
  agentsActivity: (limit = 12) => req(`/agents/activity?limit=${limit}`),
  runAgent: (id, start, end, params) => req(`/agents/${id}/run`, { method: 'POST', body: JSON.stringify({ start, end, params }) }),
  agentRuns: (id, limit = 10) => req(`/agents/${id}/runs?limit=${limit}`),
  // Free-trial access for the active project (server/routes/access.js)
  access: () => req('/access'),
  requestAccess: () => req('/access/request', { method: 'POST' }),
  onboardingSummary: () => req('/onboarding/summary'),
  range: (site) => req(`/range?site=${site}`),
  reportSummary: (site, period) => req(`/report-summary?site=${site}&period=${period}`),
  reportInsights: (site) => req(`/report-insights?site=${site}`),
  // The project's own brand for its report pages: colour, what to print on it, and its logo (server/report/brand.js).
  reportBrand: (site) => req(`/report-brand?site=${site}`),
  series: (site, start, end) => req(`/series?site=${site}&start=${start}&end=${end}`),
  // siteId is only ever passed by an internal admin's Milestones picker
  // (web/src/pages/GrowthReport.jsx) to view another client's site — every
  // other caller (and every non-internal user) omits it and hits the plain
  // session-scoped route exactly as before.
  growthReport: (siteId) => (siteId ? req(`/internal/growth-report/${siteId}`) : req('/growth-report')),
  // The client-facing "day 0" document — same client/internal pair pattern
  // as growthReport above. downloadUrl is a plain href (not fetched via
  // req()) since it needs to trigger a browser file download, not a JSON
  // response; session cookies cover auth the same way any other same-origin
  // GET does.
  baselineReport: (siteId) => (siteId ? req(`/internal/baseline-report/${siteId}`) : req('/baseline-report')),
  baselineReportDownloadUrl: (siteId) =>
    `${import.meta.env.BASE_URL}api${siteId ? `/internal/baseline-report/${siteId}/download` : '/baseline-report/download'}`,
  progressReportDownloadUrl: (siteId) =>
    `${import.meta.env.BASE_URL}api${siteId ? `/internal/progress-report/${siteId}/download` : '/progress-report/download'}`,
  weeklyReportDownloadUrl: (siteId) =>
    `${import.meta.env.BASE_URL}api${siteId ? `/internal/weekly-report/${siteId}/download` : '/weekly-report/download'}`,
  generateBaselineReport: (siteId) => req(`/internal/baseline-report/${siteId}/generate`, { method: 'POST' }),
  growthTargets: {
    set: (body) => req('/growth-targets', { method: 'POST', body: JSON.stringify(body) }),
    setBatch: (targets) => req('/growth-targets/batch', { method: 'POST', body: JSON.stringify({ targets }) }),
    history: (metric) => req(`/growth-targets/${metric}/history`),
  },
  runAiRecommendation: () => req('/growth-report/run-ai-recommendation', { method: 'POST' }),
  compare: (site, a, b) => req(`/compare?site=${site}&a=${a}&b=${b}`),
  compareRange: (site, aS, aE, bS, bE) => req(`/compare-range?site=${site}&a_start=${aS}&a_end=${aE}&b_start=${bS}&b_end=${bE}`),
  channels: (site, start, end) => req(`/channels?site=${site}&start=${start}&end=${end}`),
  breakdownRange: (site, start, end, dim, limit = 10) => req(`/breakdown-range?site=${site}&start=${start}&end=${end}&dim=${dim}&limit=${limit}`),
  device: (site, start, end) => req(`/device?site=${site}&start=${start}&end=${end}`),
  country: (site, start, end) => req(`/country?site=${site}&start=${start}&end=${end}`),
  movers: (site, start, end) => req(`/movers?site=${site}${start && end ? `&start=${start}&end=${end}` : ''}`),
  translate: (q) => req(`/translate?query=${encodeURIComponent(q)}`),

  // server/routes/assistant.js — replaces the old Growth Copilot / Analyst
  // Chat pair. `siteId` is only honored server-side for a platform_admin
  // caller (resolveContext), so a tenant session passing it would be a
  // silent no-op, not a real override.
  assistant: {
    message: (message, conversationId, siteId) => req(`/assistant/message${siteId ? `?siteId=${siteId}` : ''}`, { method: 'POST', body: JSON.stringify({ message, conversationId }) }),
    // The same chat, streamed: onDelta gets each piece of the answer as it is written, onStatus what it is looking up. Resolves with
    // the final { message, actions, data }. Rejects with `.noStream` when the server has no streaming route (an older deploy), so
    // the caller can fall back to message() above; with `.partial` when it broke after some words were already shown.
    stream: async (message, conversationId, { onDelta, onStatus, signal, siteId } = {}) => {
      if (readOnlyAccess) throw Object.assign(new Error('You have read-only access to this project, so you can look but not change anything.'), { status: 403, code: 'READ_ONLY' });
      let res;
      try {
        res = await fetch(`${import.meta.env.BASE_URL}api/assistant/message/stream${siteId ? `?siteId=${encodeURIComponent(siteId)}` : ''}`, {
          method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ message, conversationId }), signal,
        });
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        throw new Error(safeErrorMessage(e?.message, 'Could not reach the server — check your connection and try again.'));
      }
      if (res.status === 401) { window.dispatchEvent(new Event('api:unauthorized')); throw new Error('UNAUTH'); }
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw Object.assign(new Error(safeErrorMessage(body.error, 'Something went wrong — please try again.')), { status: res.status, noStream: [404, 405, 501].includes(res.status) || res.ok });
      }
      let final = null; let failure = null; let shown = false;
      const parser = createSseParser((e) => {
        if (e.type === 'delta') { shown = true; onDelta?.(e.text); }
        else if (e.type === 'status') onStatus?.(e.text);
        else if (e.type === 'final') final = e;
        else if (e.type === 'error') failure = e;
      });
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.feed(decoder.decode(value, { stream: true }));
      }
      if (failure) throw Object.assign(new Error(safeErrorMessage(failure.message, 'Something went wrong — please try again.')), { partial: shown || Boolean(failure.partial) });
      if (!final) throw Object.assign(new Error('The answer was cut off — please try again.'), { partial: shown });
      return final;
    },
    invoke: (capability, args, siteId) => req(`/assistant/invoke/${capability}${siteId ? `?siteId=${siteId}` : ''}`, { method: 'POST', body: JSON.stringify(args || {}) }),
    capabilities: (siteId) => req(`/assistant/capabilities${siteId ? `?siteId=${siteId}` : ''}`),
  },

  watchlist: {
    list: (status) => req(`/watchlist${status ? `?status=${status}` : ''}`),
    setStatus: (id, status) => req(`/watchlist/${id}/status`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  },

  commonCrawlBacklinks: {
    // Staff: any domain. Clients read their OWN site's through the next one, which takes no domain at all
    // (the server uses the session's own site, see server/routes/commoncrawl-backlinks.js).
    summary: (domain) => req(`/commoncrawl-backlinks/summary?domain=${encodeURIComponent(domain)}`),
    summaryOwn: () => req('/backlinks/summary'),
  },

  commandCenter: {
    get: () => req('/command-center'),
    refresh: (start, end) => req('/command-center/refresh', { method: 'POST', body: JSON.stringify({ start, end }) }),
    agenticStats: () => req('/command-center/agentic-stats'),
  },

  aiVisibility: {
    board: () => req('/ai-visibility'),
    addPrompt: (text) => req('/ai-visibility/prompts', { method: 'POST', body: JSON.stringify({ text }) }),
    ship: (promptIds, now) => req('/ai-visibility/ship', { method: 'POST', body: JSON.stringify({ promptIds, now }) }),
  },

  // AI crawler visits for the active project (server/routes/ai-crawlers.js). days: 7 | 28 | 90.
  aiCrawlers: {
    summary: (days = 28) => req(`/ai-crawlers/summary?days=${days}`),
  },

  notifications: {
    list: () => req('/notifications'),
    markRead: (id) => req(`/notifications/${id}/read`, { method: 'POST' }),
    markAllRead: () => req('/notifications/read-all', { method: 'POST' }),
  },

  integrations: {
    health: (siteId) => req(`/integrations/health${siteId ? `?siteId=${siteId}` : ''}`),
    check: (id) => req(`/integrations/${id}/check`, { method: 'POST' }),
  },

  clients: {
    list: () => req('/internal/clients'),
    // Staff controls for one project (Account settings -> Platform). All platform_admin on the server.
    setAutoRemediation: (id, enabled, dailyLimit) => req(`/internal/clients/${id}/auto-remediation`, { method: 'POST', body: JSON.stringify({ enabled, dailyLimit }) }),
    sharedDomain: (id) => req(`/internal/clients/${id}/shared-domain`),
    setSharedDomain: (id, body) => req(`/internal/clients/${id}/shared-domain`, { method: 'POST', body: JSON.stringify(body) }),
    setAnalyticsIds: (id, ga4MeasurementId, facebookPixelId) => req(`/internal/clients/${id}/analytics-ids`, { method: 'POST', body: JSON.stringify({ ga4MeasurementId, facebookPixelId }) }),
    suspend: (id) => req(`/internal/tenants/${id}/suspend`, { method: 'POST' }),
    reactivate: (id) => req(`/internal/tenants/${id}/reactivate`, { method: 'POST' }),
    softDelete: (id) => req(`/internal/tenants/${id}/soft-delete`, { method: 'POST' }),
    // Free-trial requests from /get-started: approve as a 15-day demo or a real client, renew, end, make client, reject.
    access: {
      list: () => req('/internal/access'),
      details: (siteId) => req(`/internal/access/${siteId}/details`),
      returning: {
        list: () => req('/internal/returning'),
        approve: (id) => req(`/internal/returning/${id}/approve`, { method: 'POST' }),
        reject: (id) => req(`/internal/returning/${id}/reject`, { method: 'POST' }),
      },
      approve: (siteId, body) => req(`/internal/access/${siteId}/approve`, { method: 'POST', body: JSON.stringify(body) }),
      renew: (siteId) => req(`/internal/access/${siteId}/renew`, { method: 'POST' }),
      end: (siteId) => req(`/internal/access/${siteId}/end`, { method: 'POST' }),
      makeClient: (siteId) => req(`/internal/access/${siteId}/make-client`, { method: 'POST' }),
      reject: (siteId) => req(`/internal/access/${siteId}/reject`, { method: 'POST' }),
    },
    signupRequests: {
      list: () => req('/internal/signup-requests'),
      approve: (id) => req(`/internal/signup-requests/${id}/approve`, { method: 'POST' }),
      // Approved, waiting for the person to confirm their email; resend replaces the old link.
      awaiting: () => req('/internal/signup-requests/awaiting'),
      resend: (id) => req(`/internal/signup-requests/${id}/resend`, { method: 'POST' }),
      reject: (id) => req(`/internal/signup-requests/${id}/reject`, { method: 'POST' }),
    },
  },

  // Staff-only "Analyst" dashboard — thin passthrough to the standalone
  // data-analyst-agent/ Python service via server/routes/dataAnalyst.js
  // (which attaches the service's admin key server-side). Cross-client, same
  // gate as `clients` above.
  //
  // Pass clientId 'self' (SELF) for the logged-in client's OWN site: those calls go through the client-facing
  // /analyst/... mirror, where the server takes the site from the session and never from the URL. Any other id is
  // the staff-only cross-client route above.
  analyst: {
    dashboard: (clientId) => (clientId === SELF ? req('/analyst/dashboard') : req(`/internal/analyst/dashboard/${clientId}`)),
    series: (clientId, metricKey) => (clientId === SELF
      ? req(`/analyst/dashboard/series/${metricKey}`)
      : req(`/internal/analyst/dashboard/${clientId}/series/${metricKey}`)),
    // Client only: the AI briefing (a fixed question, answered server-side) and whether Search Console is connected.
    briefing: () => req('/analyst/briefing'),
    connections: () => req('/analyst/connections'),
    // Outlook / Fixes subpages: what is predicted for next week, and what the agent is fixing (own site, from the session).
    outlook: () => req('/analyst/outlook'),
    fixes: () => req('/analyst/fixes'),
    approveFix: (id) => req('/analyst/fixes/' + id + '/approve', { method: 'POST' }),
    // Platform admin only: what the shared model has learned across projects.
    learning: () => req('/platform/analyst-learning'),
    writeForKeyword: (keyword) => req('/analyst/keywords/write', { method: 'POST', body: JSON.stringify({ keyword }) }),
    breakdown: (clientId, metricKey, dimensionType) =>
      req(`/internal/analyst/dashboard/${clientId}/breakdown/${metricKey}/${dimensionType}`),
    availableDimensions: (clientId, metricKey) =>
      req(`/internal/analyst/clients/${clientId}/metrics/${metricKey}/dimensions`),
    ask: (clientId, question) => req(`/internal/analyst/ask/${clientId}`, { method: 'POST', body: JSON.stringify({ question }) }),
    resolveRecommendation: (clientId, recommendationId) => (clientId === SELF
      ? req(`/analyst/recommendations/${recommendationId}/resolve`, { method: 'POST' })
      : req(`/internal/analyst/clients/${clientId}/recommendations/${recommendationId}/resolve`, { method: 'POST' })),
    dismissRecommendation: (clientId, recommendationId) => (clientId === SELF
      ? req(`/analyst/recommendations/${recommendationId}/dismiss`, { method: 'POST' })
      : req(`/internal/analyst/clients/${clientId}/recommendations/${recommendationId}/dismiss`, { method: 'POST' })),
    recommendationSummary: (clientId, recommendationId) =>
      req(`/internal/analyst/clients/${clientId}/recommendations/${recommendationId}/summary`, { method: 'POST' }),
    investigationReport: (clientId, title, sections) =>
      req(`/internal/analyst/clients/${clientId}/insights/investigation-report`, {
        method: 'POST', body: JSON.stringify({ title, sections }),
      }),
    generateSeoDraft: (clientId, insight) =>
      req(clientId === SELF ? '/analyst/insights/generate-draft' : `/internal/analyst/clients/${clientId}/insights/generate-draft`, {
        method: 'POST', body: JSON.stringify({ insight }),
      }),
    alerts: () => req('/internal/analyst/alerts'),
    // AI Analyst Workspace — Phase 2 intelligence engines.
    diagnostics: (clientId, metricKey) => req(`/internal/analyst/clients/${clientId}/diagnostics/${metricKey}`),
    correlations: (clientId) => req(`/internal/analyst/clients/${clientId}/correlations`),
    rootCause: (clientId, insightId) => req(`/internal/analyst/clients/${clientId}/root-cause/${insightId}`),
    effortEstimation: (clientId, recommendationId) =>
      req(`/internal/analyst/clients/${clientId}/effort-estimation/${recommendationId}`),
    timeToImpact: (clientId, recommendationId) =>
      req(`/internal/analyst/clients/${clientId}/time-to-impact/${recommendationId}`),
    opportunityScore: (clientId, recommendationId) =>
      req(`/internal/analyst/clients/${clientId}/opportunity-score/${recommendationId}`),
    recommendationRankings: (clientId) =>
      req(`/internal/analyst/clients/${clientId}/recommendation-rankings`),
    featureImportance: (clientId, targetMetricKey) =>
      req(`/internal/analyst/clients/${clientId}/feature-importance/${targetMetricKey}`),
    impactProjection: (clientId, body) =>
      req(`/internal/analyst/clients/${clientId}/impact-projection`, { method: 'POST', body: JSON.stringify(body) }),
    executiveSummary: (clientId) =>
      req(`/internal/analyst/dashboard/${clientId}/executive-summary`, { method: 'POST' }),
    getBusinessValues: (clientId) => req(`/internal/analyst/clients/${clientId}/business-values`),
    setBusinessValues: (clientId, body) =>
      req(`/internal/analyst/clients/${clientId}/business-values`, { method: 'PUT', body: JSON.stringify(body) }),
  },

  // Keyword Discovery (server/routes/keywords.js) — clusters/gaps/site-profile
  // produced by agents/clustering.py. gaps' status is pending_review/approved/
  // rejected end-to-end (gaps() returns it, updateGapStatus() takes it back),
  // matching server/store/data-analyst.js's own public vocabulary exactly.
  keywords: {
    clusters: (siteId, clusterType) =>
      req(`${kw(siteId)}/clusters${clusterType ? `?cluster_type=${clusterType}` : ''}`),
    gaps: (siteId, status) =>
      req(`${kw(siteId)}/gaps${status ? `?status=${status}` : ''}`),
    // { translations: { [term]: { language, english } } } for the non-English
    // terms only — see server/agents/lib/keyword-translation.js.
    translate: (siteId, terms) =>
      req(`${kw(siteId)}/translate`, { method: 'POST', body: JSON.stringify({ terms }) }),
    // A keyword the user typed on the Analyst page as a growth target — queued
    // as a normal pending gap, then approved through updateGapStatus like any
    // machine-found one.
    createGap: (siteId, topic, plan) =>
      req(`${kw(siteId)}/gaps`, { method: 'POST', body: JSON.stringify(plan ? { topic, plan } : { topic }) }),
    // The Keywords page: what the site ranks for and what it lacks, which pages rank for what, what to
    // create for a typed keyword (writes nothing), and carrying out the person's choice for a keyword
    // ('blog' | 'landing' | 'track'). See server/agents/lib/keyword-plan.js.
    overview: (siteId) => req(`${kw(siteId)}/overview`),
    pages: (siteId) => req(`${kw(siteId)}/pages`),
    recommend: (siteId, topic) =>
      req(`${kw(siteId)}/recommend`, { method: 'POST', body: JSON.stringify({ topic }) }),
    setGapPlan: (siteId, gapId, plan) =>
      req(`${kw(siteId)}/gaps/${gapId}/plan`, { method: 'POST', body: JSON.stringify({ plan }) }),
    updateGapStatus: (siteId, gapId, status) =>
      req(`${kw(siteId)}/gaps/${gapId}`, { method: 'PUT', body: JSON.stringify({ status }) }),
    // "Write a blog on this keyword?" — approves the gap AND queues exactly one
    // blog for the next daily run, rather than drafting on the spot the way
    // updateGapStatus('approved') does. See the route's own comment.
    requestBlogForGap: (siteId, gapId) =>
      req(`${kw(siteId)}/gaps/${gapId}/request-blog`, { method: 'POST' }),
    // Website-wide Growth Opportunities (Analyst page) — computed read-time
    // from real GSC query/page data + the keyword_gaps review queue, no
    // separate persistence. See server/agents/lib/growth-opportunities.js.
    growthOpportunities: (siteId) => req(`${kw(siteId)}/growth-opportunities`),
    // Quick Win / Page 1 / Declining / Content Expansion "Send to Action
    // Center" — Content Gap opportunities use updateGapStatus above instead.
    generateOpportunityDraft: (siteId, opportunity) =>
      req(`${kw(siteId)}/growth-opportunities/generate-draft`, {
        method: 'POST', body: JSON.stringify({ opportunity }),
      }),
    profile: (siteId) => req(`${kw(siteId)}/profile`),
    // Supplementary narrative (server/agents/keyword-narrative.js) — separate
    // from api.analyst.executiveSummary's Python pipeline.
    narrative: (siteId) => req(`${kw(siteId)}/narrative`),
    // Product Understanding Layer (migration 111) — this site's OWN verified
    // capabilities, not topics it merely ranks for.
    // `kind` (migration 176): omitted = capabilities only (what every existing
    // caller has always received); 'all' = every kind of product knowledge.
    capabilities: (siteId, status, kind) => {
      const qs = [status && `status=${status}`, kind && `kind=${kind}`].filter(Boolean).join('&');
      return req(`${kw(siteId)}/capabilities${qs ? `?${qs}` : ''}`);
    },
    addCapability: (siteId, capability) =>
      req(`${kw(siteId)}/capabilities`, { method: 'POST', body: JSON.stringify(capability) }),
    updateCapabilityStatus: (siteId, capabilityId, status) =>
      req(`${kw(siteId)}/capabilities/${capabilityId}`, { method: 'PUT', body: JSON.stringify({ status }) }),
    // Strategic Product Topic Map — read-time aggregation, not a stored resource.
    topicMap: (siteId) => req(`${kw(siteId)}/topic-map`),
    // AI-suggested section order (server/routes/keywords.js's GET .../layout) —
    // consumed by Analyst.jsx's loadAILayout, separate from api.keywords.narrative.
    layout: (siteId) => req(`/internal/keywords/${siteId}/layout`),
  },

  // Platform-wide user directory (PLATFORM-ADMIN-DESIGN.md §E, §K Phase 4) —
  // any tenant, any role including platform tiers. Distinct from `team`
  // below, which is scoped to the caller's own tenant.
  adminUsers: {
    list: () => req('/internal/users'),
    invite: (body) => req('/internal/users', { method: 'POST', body: JSON.stringify(body) }),
    updateRole: (id, role) => req(`/internal/users/${id}`, { method: 'PATCH', body: JSON.stringify({ role }) }),
    disable: (id) => req(`/internal/users/${id}`, { method: 'DELETE' }),
  },

  // Own-tenant user management, backs Settings.jsx's Team tab — site_id is
  // always the caller's own session, server-derived, never sent from here.
  team: {
    list: () => req('/users'),
    invite: (body) => req('/users', { method: 'POST', body: JSON.stringify(body) }),
    updateRole: (id, role) => req(`/users/${id}`, { method: 'PATCH', body: JSON.stringify({ role }) }),
    disable: (id) => req(`/users/${id}`, { method: 'DELETE' }),
  },

  // Cross-tenant MCP token oversight (PLATFORM-ADMIN-DESIGN.md §F.6, §K
  // Phase 5) — metadata only, never a raw token value.
  mcpAdmin: {
    list: () => req('/internal/mcp-tokens'),
    revoke: (id) => req(`/internal/mcp-tokens/${id}/revoke`, { method: 'POST' }),
  },

  systemHealth: {
    get: () => req('/internal/system-health'),
  },

  opsCenter: {
    get: () => req('/internal/ops-center'),
  },

  auditLog: {
    list: (filters = {}) => req(`/internal/audit-log?${new URLSearchParams(filters)}`),
  },

  actionCenter: {
    // Every method here takes a trailing optional `siteId` — populated only
    // when this page was reached via a platform_admin cross-client deep link
    // (e.g. the Analyst's "Send to Action Center"/"In Action Center" links,
    // which carry `?siteId=` — see ActionCenter.jsx). Omitted, the server
    // scopes to the session's own site as always (server/routes/
    // action-center.js's siteId-override middleware ignores the query param
    // for any non-platform_admin session).
    recommendations: (siteId) => req(withSite('/action-center/recommendations', siteId)),
    refresh: (start, end, siteId) => req(withSite('/action-center/recommendations/refresh', siteId), { method: 'POST', body: JSON.stringify({ start, end }) }),
    generators: (siteId) => req(withSite('/action-center/generators', siteId)),
    generate: (generatorId, params, source, findingId, siteId) => req(withSite('/action-center/generate', siteId), { method: 'POST', body: JSON.stringify({ generatorId, params, source, findingId }) }),
    drafts: (filters = {}, siteId) => req(withSite(`/action-center/drafts?${new URLSearchParams(filters)}`, siteId)),
    // Content picks: the one-click approval on a content idea. GET returns { picks, catalog } (the options come from the
    // server, so this page carries no copy of them). Saving builds nothing; the next scheduled run builds the picks.
    contentPicks: (siteId, { previews = true } = {}) => req(withSite(`/action-center/content-picks${previews ? '' : '?previews=none'}`, siteId)),
    // The option pictures for some kinds (generator ids), so the Content page opens on the picks and fills these in. `settling` = the site's fonts are still loading.
    contentPreviews: (generatorIds, siteId) => req(withSite(`/action-center/content-previews?generatorId=${encodeURIComponent([].concat(generatorIds).join(','))}`, siteId)),
    blogOptionPreview: (option, title, siteId, generatorId = 'blog-outline', url = '') => req(withSite(`/action-center/content-picks/blog-preview?option=${encodeURIComponent(option)}&title=${encodeURIComponent(title || '')}&generatorId=${encodeURIComponent(generatorId)}&url=${encodeURIComponent(url || '')}`, siteId)),
    saveContentPick: (findingId, body, siteId) => req(withSite(`/action-center/content-picks/${encodeURIComponent(findingId)}`, siteId), { method: 'PUT', body: JSON.stringify(body) }),
    clearContentPick: (findingId, siteId) => req(withSite(`/action-center/content-picks/${encodeURIComponent(findingId)}`, siteId), { method: 'DELETE' }),
    // Design choices: fixes the agent could not fit into the client's design. Picking builds nothing now; the next run builds it.
    // Approve everything selected at once (the Approve button under the list): { picks: [{ findingId, generatorId, optionKey }] } / { choices: [{ id, optionKey }] }.
    approveContentPicks: (picks, siteId) => req(withSite('/action-center/content-picks', siteId), { method: 'PUT', body: JSON.stringify({ picks }) }),
    approveDesignChoices: (choices, siteId) => req(withSite('/action-center/design-choices/approve', siteId), { method: 'PUT', body: JSON.stringify({ choices }) }),
    designChoices: (siteId) => req(withSite('/action-center/design-choices', siteId)),
    chooseDesign: (id, optionKey, siteId) => req(withSite(`/action-center/design-choices/${id}/choice`, siteId), { method: 'PUT', body: JSON.stringify({ optionKey }) }),
    clearDesignChoice: (id, siteId) => req(withSite(`/action-center/design-choices/${id}/choice`, siteId), { method: 'DELETE' }),
    // Exact tab-badge counts (total/nonImplemented/implemented/abandoned/
    // submittedForApproval/implementedThisWeek) — independent of drafts()'s
    // own cap on the unfiltered board load, so a badge is never wrong just
    // because the list underneath it was capped.
    draftCounts: (siteId) => req(withSite('/action-center/drafts/counts', siteId)),
    workerStatus: (siteId) => req(withSite('/action-center/worker-status', siteId)),
    articlePreview: (id, siteId) => req(withSite(`/action-center/drafts/${id}/article-preview`, siteId)),
    livePreview: (id, siteId) => req(withSite(`/action-center/drafts/${id}/live-preview`, siteId)),
    editFields: (id, siteId) => req(withSite(`/action-center/drafts/${id}/edit-fields`, siteId)),
    rewriteField: (id, body, siteId) => req(withSite(`/action-center/drafts/${id}/rewrite-field`, siteId), { method: 'POST', body: JSON.stringify(body) }),
    editContent: (id, body, siteId) => req(withSite(`/action-center/drafts/${id}/edit-content`, siteId), { method: 'POST', body: JSON.stringify(body) }),
    editBlock: (id, body, siteId) => req(withSite(`/action-center/drafts/${id}/edit-block`, siteId), { method: 'POST', body: JSON.stringify(body) }),
    draft: (id, siteId) => req(withSite(`/action-center/drafts/${id}`, siteId)),
    saveDraft: (id, content, siteId) => req(withSite(`/action-center/drafts/${id}`, siteId), { method: 'PUT', body: JSON.stringify({ content }) }),
    deleteDraft: (id, siteId) => req(withSite(`/action-center/drafts/${id}`, siteId), { method: 'DELETE' }),
    submitDraft: (id, siteId) => req(withSite(`/action-center/drafts/${id}/submit`, siteId), { method: 'POST' }),
    reject: (id, reason, siteId) => req(withSite(`/action-center/drafts/${id}/reject`, siteId), { method: 'POST', body: JSON.stringify({ reason }) }),
    // The shipping flow behind the card: where it is, open the PR for what was approved, merge it into stage, open the PR to main.
    shipState: (scope, siteId) => req(withSite(`/action-center/ship/state?scope=${scope}`, siteId)),
    shipPushBranch: (scope, siteId) => req(withSite('/action-center/ship/push-branch', siteId), { method: 'POST', body: JSON.stringify({ scope }) }),
    shipOpenPr: (scope, siteId) => req(withSite('/action-center/ship/open-pr', siteId), { method: 'POST', body: JSON.stringify({ scope }) }),
    shipMergeStage: (prNumber, siteId) => req(withSite('/action-center/ship/merge-stage', siteId), { method: 'POST', body: JSON.stringify({ prNumber }) }),
    shipOpenMain: (siteId) => req(withSite('/action-center/ship/open-main', siteId), { method: 'POST', body: JSON.stringify({}) }),
    // The client's Approve: records the approval only, opens no PR (the day's approved drafts go as one PR when they say so).
    approveDraftOnly: (id, siteId, renderMode) => req(withSite(`/action-center/drafts/${id}/approve-only`, siteId), { method: 'POST', body: JSON.stringify(renderMode ? { renderMode } : {}) }),
    rejectDraft: (id, reason, siteId) => req(withSite(`/action-center/drafts/${id}/reject`, siteId), { method: 'POST', body: JSON.stringify({ reason }) }),
    // A copy draft drawn in the site's own design: { html }.
    designPreview: (id, siteId) => req(withSite(`/action-center/drafts/${id}/design-preview`, siteId)),
    approveDraft: (id, renderMode, siteId) => req(withSite(`/action-center/drafts/${id}/approve`, siteId), { method: 'POST', body: JSON.stringify({ renderMode }) }),
    implementDraft: (id, siteId) => req(withSite(`/action-center/drafts/${id}/implemented`, siteId), { method: 'POST' }),
    pushBranch: (id, renderMode, siteId) => req(withSite(`/action-center/drafts/${id}/push-branch`, siteId), { method: 'POST', body: JSON.stringify({ renderMode }) }),
    openPr: (id, siteId) => req(withSite(`/action-center/drafts/${id}/open-pr`, siteId), { method: 'POST' }),
    checkPrStatus: (id, siteId) => req(withSite(`/action-center/drafts/${id}/check-pr-status`, siteId), { method: 'POST' }),
    previewDraft: (id, siteId) => req(withSite(`/action-center/drafts/${id}/preview`, siteId)),
    rollback: (id, siteId) => req(withSite(`/action-center/drafts/${id}/rollback`, siteId), { method: 'POST' }),
    executeSafeFixes: (limit, siteId, scope) => req(withSite('/action-center/execute-safe-fixes', siteId), { method: 'POST', body: JSON.stringify({ limit, scope }) }),
    // scope: 'content' | 'fixes' limits it to that page's own drafts; omitted = every pending draft (as before).
    bulkApproveDrafts: (limit, siteId, scope) => req(withSite('/action-center/drafts/bulk-approve', siteId), { method: 'POST', body: JSON.stringify({ limit, scope }) }),
    latestExecutionJob: (siteId) => req(withSite('/action-center/execution-jobs/latest', siteId)),
    approveAndShip: (recommendationId, siteId) => req(withSite(`/action-center/recommendations/${recommendationId}/approve-and-ship`, siteId), { method: 'POST' }),
    recheckRecommendation: (recommendationId, siteId) => req(withSite(`/action-center/recommendations/${recommendationId}/recheck`, siteId), { method: 'POST' }),
    // "This change to the page is intended": the page's latest capture becomes its baseline and the item is dismissed (seo-drift only).
    acceptChange: (recommendationId, siteId) => req(withSite(`/action-center/recommendations/${recommendationId}/accept-change`, siteId), { method: 'POST' }),
    dismissRecommendation: (recommendationId, siteId) => req(withSite(`/action-center/recommendations/${recommendationId}/dismiss`, siteId), { method: 'POST' }),
    getExecutionJob: (id, siteId) => req(withSite(`/action-center/execution-jobs/${id}`, siteId)),

    todayExecutionStats: (siteId) => req(withSite('/action-center/execution-stats/today', siteId)),

  },

  siteAudit: {
    trigger: (maxPages) => req('/site-audit/run', { method: 'POST', body: JSON.stringify(maxPages ? { maxPages } : {}) }),
    list: () => req('/site-audit/runs'),
    get: (id) => req(`/site-audit/runs/${id}`),
    cancel: (id) => req(`/site-audit/runs/${id}/cancel`, { method: 'POST' }),
  },

  mcpTokens: {
    list: () => req('/mcp-tokens'),
    create: (label, permissionLevel) => req('/mcp-tokens', { method: 'POST', body: JSON.stringify({ label, permissionLevel }) }),
    revoke: (id) => req(`/mcp-tokens/${id}`, { method: 'DELETE' }),
  },

  // Backs the OAuth "Connect" consent screen (pages/OAuthAuthorize.jsx).
  // Deliberately no `permissionLevel`/tier field anywhere here — the server
  // derives it from this session's own site, never from what the browser
  // sends. See server/routes/oauth-consent.js.
  oauth: {
    authorizeInfo: (params) => req(`/oauth/authorize-info?${new URLSearchParams(params)}`),
    decide: (body) => req('/oauth/authorize/decision', { method: 'POST', body: JSON.stringify(body) }),
  },
};

// YYYY-MM-DD for `n` days before today (browser-local; fine for UI defaults).
export function daysAgo(n) {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return d.toISOString().slice(0, 10);
}

// Shortens a full page URL down to just its path, e.g.
// "https://zunkireelabs.com/services/consulting" -> "/services/consulting" —
// which page a finding/action is actually about is the single most useful
// piece of context on a card face (it's what tells two otherwise-identical
// "Add an FAQ section" cards apart), and nobody needs the domain repeated
// on every card of a single-site dashboard. Falls back to the raw value
// (or null) if it isn't a parseable URL.
export function pagePathFor(url) {
  if (!url) return null;
  try { return new URL(url).pathname || '/'; } catch { return url; }
}

// Compact "Xm/Xh/Xd ago" for a timestamp — shared by any page showing
// freshness of a persisted run (Action Center, AI Command Center).
export function timeAgo(iso) {
  if (!iso) return 'never';
  const ms = Date.now() - new Date(iso).getTime();
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.round(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.round(hrs / 24)}d ago`;
}
