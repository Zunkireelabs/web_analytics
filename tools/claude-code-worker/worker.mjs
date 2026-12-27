#!/usr/bin/env node
// The Claude Code worker. Runs on a laptop; connects OUT to the SuperRank server, takes AI writing requests, writes the text with Claude Code and sends it back.
// It never sees a repository, GitHub or the database: a prompt in, text out. The server does everything else. See README.md.
import { spawn, execFileSync } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname, homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { buildClaudeArgs, modelForRequest, parseClaudeOutput, workerIdFrom, backoffMs, resultFileName, nextSession, logLine, decideClaimFailure, deliverWithRetry } from './lib.mjs';

const env = process.env;
const SERVER = String(env.SUPERRANK_URL || '').replace(/\/+$/, '');
const CONCURRENCY = Math.max(1, Math.min(Number(env.WORKER_CONCURRENCY) || 2, 4));
const TIMEOUT_MS = Math.max(30_000, Number(env.WORKER_TIMEOUT_MS) || 4 * 60_000);
const CLAUDE_BIN = env.CLAUDE_BIN || 'claude';
// WORKER_CLAUDE_CONFIG_DIR=default runs Claude Code exactly as the person normally uses it (their own login, nothing set). Setting CLAUDE_CONFIG_DIR, even to
// ~/.claude, makes Claude Code look for the login under a different keychain entry, so it would ask for a second sign-in.
const USE_DEFAULT_PROFILE = env.WORKER_CLAUDE_CONFIG_DIR === 'default';
const CONFIG_DIR = USE_DEFAULT_PROFILE ? null : (env.WORKER_CLAUDE_CONFIG_DIR || join(homedir(), '.superrank-worker', 'claude'));
const MODEL = env.WORKER_MODEL || null;
// ONE folder the worker always works in (never a new one per request), and one folder where every answer is kept. They are separate on purpose: a request that came with
// screenshots may Read inside the work folder, and must not be able to see another client's finished answer.
const WORK_DIR = env.WORKER_WORK_DIR || join(homedir(), '.superrank-worker', 'work');
const RESULTS_DIR = env.WORKER_RESULTS_DIR || join(homedir(), '.superrank-worker', 'results');
mkdirSync(WORK_DIR, { recursive: true }); mkdirSync(RESULTS_DIR, { recursive: true });
// WORKER_AUTH_RECOVERY=on: when Claude Code is signed out, stay running, pick nothing up (so the server sees no worker and stops its pass) and carry on once somebody has
// signed in. Off: the worker exits, and the rest of the day is lost until it is started by hand (2026-12-26, 14:43).
const AUTH_RECOVERY = env.WORKER_AUTH_RECOVERY === 'on';
const AUTH_CHECK_MS = Math.max(100, Number(env.WORKER_AUTH_CHECK_MS) || 2 * 60_000);
const WORKER_ID = env.WORKER_ID || workerIdFrom(hostname(), userInfo().username);
const VERSION = '1';

function readToken() {
  if (env.LLM_WORKER_TOKEN) return env.LLM_WORKER_TOKEN;
  if (process.platform === 'darwin') {
    try { return execFileSync('security', ['find-generic-password', '-s', 'superrank-worker', '-w'], { encoding: 'utf8' }).trim(); } catch { /* not stored */ }
  }
  return '';
}
const TOKEN = readToken();
if (!SERVER || !TOKEN) {
  console.error('Set SUPERRANK_URL and the worker token (LLM_WORKER_TOKEN, or in the macOS keychain: security add-generic-password -s superrank-worker -a worker -w <token>).');
  process.exit(2);
}

const say = (e) => console.log(logLine(e));
const stats = { done: 0, failed: 0, active: 0 };
let stopping = false; let signedOut = false; let restUntil = 0; let serverFailures = 0;
const held = new Set();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(path, body, { timeoutMs = 40_000, method = 'POST' } = {}) {
  const res = await fetch(`${SERVER}/api/worker${path}`, {
    method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: method === 'GET' ? undefined : JSON.stringify({ workerId: WORKER_ID, ...body }), signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error || `HTTP ${res.status}`), { status: res.status });
  return json;
}

/** Deletes a finished session's saved conversation from the worker's own Claude Code profile. */
function clearSession(sessionId) {
  if (!sessionId) return;
  const projects = join(CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  try { for (const d of readdirSync(projects)) rmSync(join(projects, d, `${sessionId}.jsonl`), { force: true }); } catch { /* nothing saved */ }
}

/** Runs Claude Code on one request: system prompt in a file, user prompt on stdin, answer from its JSON output. */
function runClaude({ id, session = null, system, user, model = MODEL, webSearch = false, images = [] }) {
  const dir = WORK_DIR;
  const scratch = [];   // this request's own input files: removed when it ends (the work folder itself and the saved answers are never removed)
  const systemFile = join(dir, `system-${id}.txt`); scratch.push(systemFile);
  writeFileSync(systemFile, system);
  // Screenshots sent with the request are saved next to nothing else, and the prompt names them so Claude Code reads each one before answering.
  const imageNames = (Array.isArray(images) ? images : []).slice(0, 4).map((b64, i) => {
    const name = `image-${id}-${i + 1}.jpg`;
    writeFileSync(join(dir, name), Buffer.from(String(b64), 'base64')); scratch.push(join(dir, name));
    return name;
  });
  // Full paths: given bare names the model guesses a folder (/tmp/..., /...), and reading there is refused.
  if (imageNames.length) user = `${user}\n\nScreenshot file${imageNames.length > 1 ? 's' : ''} for this task: ${imageNames.map((n) => join(dir, n)).join(', ')}. Open and look at each one with the Read tool before you answer.`;
  if (CONFIG_DIR) mkdirSync(CONFIG_DIR, { recursive: true });
  const cleanup = () => { for (const f of scratch) rmSync(f, { force: true }); };
  return new Promise((resolve) => {
    const child = spawn(CLAUDE_BIN, buildClaudeArgs({ systemFile, model, webSearch, hasImages: imageNames.length > 0, session }), { cwd: dir, env: CONFIG_DIR ? { ...env, CLAUDE_CONFIG_DIR: CONFIG_DIR } : (({ CLAUDE_CONFIG_DIR: _drop, ...rest }) => rest)(env), stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += d; }); child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); cleanup(); resolve(parseClaudeOutput({ stderr: `spawn failed: ${e.message}`, code: 1 })); });
    child.on('close', (code, signal) => { clearTimeout(timer); cleanup(); resolve(parseClaudeOutput({ stdout, stderr, code, signal, timedOut })); });
    child.stdin.end(user);
  });
}

/** Claude Code is signed out: ask it one tiny question every AUTH_CHECK_MS until it answers with anything other than "not signed in". One check at a time for all lanes. */
async function waitForSignIn() {
  if (signedOut) return;
  signedOut = true; say({ type: 'signed-out', ms: AUTH_CHECK_MS });
  while (!stopping) {
    await sleep(AUTH_CHECK_MS);
    const r = await runClaude({ id: 'sign-in-check', system: 'Answer with the single word OK.', user: 'OK?', model: 'haiku' });
    if (r.ok || r.kind === 'limit') { if (r.cooldownMs) restUntil = Date.now() + r.cooldownMs; signedOut = false; say({ type: 'signed-in' }); return; }
  }
}

async function handle(req, lane) {
  const started = Date.now();
  say({ type: 'claimed', id: req.id, generatorId: req.generatorId, siteId: req.siteId });
  stats.active++; held.add(req.id);
  const plan = nextSession(lane.state, req, randomUUID);
  lane.state = plan.lane;
  let ok = false;
  try {
    const out = await runClaude({ id: req.id, session: plan.session, system: req.system, user: req.user, model: modelForRequest(req, { model: MODEL, lightModel: env.WORKER_LIGHT_MODEL === undefined ? 'haiku' : env.WORKER_LIGHT_MODEL, lightGenerators: env.WORKER_LIGHT_GENERATORS ? env.WORKER_LIGHT_GENERATORS.split(',').map((x) => x.trim()).filter(Boolean) : undefined }), webSearch: req.options?.webSearch === true, images: req.options?.images });
    ok = out.ok;
    if (out.ok) {
      try { writeFileSync(join(RESULTS_DIR, resultFileName(req)), out.text); } catch (e) { say({ type: 'server-error', error: `could not keep a copy of #${req.id}: ${e.message}`, ms: 0 }); }
      // The answer is already paid for: hand it over even if the server is restarting right now (see deliverWithRetry).
      const sent = await deliverWithRetry(() => api(`/requests/${req.id}/complete`, { text: out.text, usage: out.usage }), { onRetry: ({ error, attempt, ms }) => say({ type: 'server-error', error: `could not hand over #${req.id}: ${error.message} (attempt ${attempt}, keeping the answer)`, ms }) });
      if (!sent.ok) throw sent.error;
      stats.done++;
      say({ type: 'done', id: req.id, ms: Date.now() - started, chars: out.text.length, tokens: out.usage ? (out.usage.input || 0) + (out.usage.output || 0) : null });
    } else {
      // Signed out, or the account is full: never the request's fault, so it is given back without costing one of its attempts (three would fail it for good).
      const giveBack = AUTH_RECOVERY && (out.kind === 'auth' || out.kind === 'limit');
      const sent = await deliverWithRetry(() => (giveBack ? api('/release', { ids: [Number(req.id)] }) : api(`/requests/${req.id}/fail`, { error: out.error, retryable: out.retryable })));
      if (!sent.ok) throw sent.error;
      stats.failed++;
      say({ type: 'failed', id: req.id, error: out.error, retryable: out.retryable });
      if (out.stop && AUTH_RECOVERY) { waitForSignIn(); return; }
      if (out.cooldownMs) { restUntil = Date.now() + out.cooldownMs; say({ type: 'resting', ms: out.cooldownMs, why: out.kind === 'limit' ? 'the Claude usage limit or service is busy' : out.kind }); }
      if (out.stop) { stopping = true; process.exitCode = 4; console.error('\nClaude Code is not signed in for the worker profile. Run:\n  ' + (CONFIG_DIR ? 'CLAUDE_CONFIG_DIR="' + CONFIG_DIR + '" ' : '') + 'claude\nthen /login, and start the worker again.'); }
    }
  } catch (e) {
    say({ type: 'failed', id: req.id, error: `could not report the result: ${e.message}`, retryable: true });
  } finally {
    stats.active--; held.delete(req.id);
    // A failed call may have left a half-written session: drop it. Otherwise it is cleared when its client's fixes are done (or it hit its limit).
    if (plan.session && !ok) { clearSession(plan.session.id); lane.state = null; }
    else if (plan.clear) clearSession(plan.clear);
  }
}

async function lane() {
  let attempt = 0; let firstNotFoundAt = null; let lost = false;   // lost: the last pick-up failed, so the server may think we hold a request we never received
  const lane = { state: null };   // this lane's open session: one client's quick fixes, see nextSession
  while (!stopping) {
    if (signedOut) { await sleep(Math.min(1000, AUTH_CHECK_MS)); continue; }
    if (Date.now() < restUntil) { await sleep(Math.min(5000, restUntil - Date.now())); continue; }
    try {
      const { requests } = await api('/claim', { limit: 1, waitMs: 20_000, preferSite: lane.state?.siteId, ...(lost ? { holding: [...held] } : {}), info: { host: hostname(), version: VERSION } }, { timeoutMs: 45_000 });
      if (!Array.isArray(requests)) throw new Error('the reply did not arrive whole');
      attempt = 0; serverFailures = 0; firstNotFoundAt = null; lost = false;
      for (const r of requests) await handle(r, lane);
      if (!requests.length && lane.state) { clearSession(lane.state.sessionId); lane.state = null; }   // nothing left for this client: clear its session
    } catch (e) {
      lost = true;
      if (e.status === 404) firstNotFoundAt ??= Date.now(); else firstNotFoundAt = null;
      const d = decideClaimFailure({ status: e.status, firstNotFoundAt });
      if (d.action === 'stop') { console.error(`The server refused the worker (${e.status}): ${e.message}. Check SUPERRANK_URL and the token, and that LLM_WORKER_TOKEN is set on the server.`); process.exitCode = 3; stopping = true; return; }
      const ms = backoffMs(++attempt);
      say({ type: 'server-error', error: d.suspect ? `${e.message} — ${d.reason}; still retrying` : e.message, ms });
      await sleep(ms);
    }
  }
}

async function shutdown() {
  if (stopping && !held.size) return;
  stopping = true; say({ type: 'stop', held: held.size });
  const until = Date.now() + 60_000;
  while (held.size && Date.now() < until) await sleep(500);
  if (held.size) await api('/release', { ids: [...held] }, { timeoutMs: 10_000 }).catch(() => {});
  process.exit(0);
}
process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);

say({ type: 'start', workerId: WORKER_ID, concurrency: CONCURRENCY, server: SERVER });
// A worker that was killed or restarted may have died holding requests. They are given back NOW (without costing an attempt) instead of
// waiting out the 5-minute stale-claim timer. Tried a few times because the server may itself be mid-deploy when the laptop wakes.
for (let i = 0; i < 6; i++) {
  try { const r = await api('/release', {}, { timeoutMs: 10_000 }); if (r.released) console.log(`gave back ${r.released} request(s) the previous run was holding`); break; }
  catch (e) { if (e.status === 401) break; await sleep(Math.min(30_000, 2000 * 2 ** i)); }
}
setInterval(() => say({ type: 'stats', ...stats }), 5 * 60_000).unref();
await Promise.all(Array.from({ length: CONCURRENCY }, lane));
