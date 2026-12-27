// Pure helpers for the Claude Code worker (worker.mjs). No I/O here, so every rule that matters can be tested.

/**
 * The arguments for ONE request. The writer is deliberately a plain text writer:
 *   --tools ""                  no file, shell or web tools: it can only return text (a request with options.webSearch gets WebSearch and WebFetch only)
 *   --no-session-persistence    nothing is saved to disk
 *   --setting-sources ""        none of the account's settings, hooks or instructions files are loaded
 *   --disable-slash-commands / --strict-mcp-config   no skills, no connectors
 * The system prompt goes in a file (it can be tens of kilobytes) and the user prompt on stdin.
 */
export function buildClaudeArgs({ systemFile, model = null, webSearch = false, hasImages = false, session = null }) {
  const args = [
    '-p', '--output-format', 'json',
    // Text only, EXCEPT a request that asked for web research (finding official sources for a post): that one may search and read pages, and nothing else. Shell, files
    // and every other tool stay off. The server verifies every URL it gets back (lib/verified-sources.js), so a wrong page found here still never ships.
    // A request that came with screenshots may also use Read, so Claude Code can look at them. It runs inside the worker's one work folder (only request inputs live there, saved answers are kept elsewhere), and a read
    // outside that folder is not permitted in this non-interactive mode.
    '--tools', [webSearch ? 'WebSearch,WebFetch' : '', hasImages ? 'Read' : ''].filter(Boolean).join(','),
    // A session is kept on disk ONLY while one client's quick fixes share it (see nextSession); every other request is a clean, unsaved session.
    ...(session ? [session.resume ? '--resume' : '--session-id', session.id] : ['--no-session-persistence']),
    '--setting-sources', '',
    '--disable-slash-commands',
    '--strict-mcp-config',
    '--system-prompt-file', systemFile,
  ];
  // --tools only makes a tool available; in -p mode an ungranted tool is refused and the model answers from memory. Grant the web tools by name.
  // Never Read: granting it lets the writer read any file on the laptop, while the default rule already permits a Read inside the request's own folder.
  if (webSearch) args.push('--allowedTools', 'WebSearch,WebFetch');
  if (model) args.push('--model', model);
  return args;
}

// WHICH MODEL ANSWERS A REQUEST. Mechanical jobs (a 60-character meta title, a page-type label, a schema block, a pass/fail QA) do not need the strongest model, and
// each call costs about 10 seconds of Claude Code start-up either way: the light model is faster and uses far less of the plan. Everything else, blog posts and the
// analysis and narratives included, keeps WORKER_MODEL (Claude Code's default when unset). WORKER_LIGHT_MODEL=off turns this off; WORKER_LIGHT_GENERATORS replaces the list.
export const DEFAULT_LIGHT_GENERATORS = ['meta-title', 'page-content-classifier', 'gap-coverage', 'schema', 'qa-content', 'internal-links'];
export function modelForRequest(req, { model = null, lightModel = 'haiku', lightGenerators = DEFAULT_LIGHT_GENERATORS } = {}) {
  if (!lightModel || String(lightModel).toLowerCase() === 'off') return model;
  return req?.generatorId && lightGenerators.includes(req.generatorId) ? lightModel : model;
}

// Claude Code words the same thing several ways ("usage limit reached", "You've hit your weekly limit · resets 3:45am (Asia/Katmandu)", "session limit"): all are the account being full, never the request's fault.
const LIMIT = /usage limit|limit reached|(?:hit|reached|exceeded)\b[^.\n]{0,40}\blimit|\b(?:weekly|session|daily|hourly|monthly|opus|5-hour)\s+limit|rate.?limit|too many requests|quota|overloaded|capacity|try again (later|in)|resets? (at|in|\d)/i;
const MAX_REST_MS = 8 * 60 * 60_000;

/** Milliseconds until the "resets 3:45am (Asia/Katmandu)" time a limit message names (just after it), or null when the message names none. Clock arithmetic in that zone, so no date maths. */
export function msUntilReset(text, now = Date.now()) {
  const m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?/i.exec(String(text || ''));
  if (!m) return null;
  let h = Number(m[1]) % 12; if (/pm/i.test(m[3])) h += 12;
  const target = h * 60 + Number(m[2] || 0);
  let parts;
  try { parts = new Intl.DateTimeFormat('en-GB', { timeZone: m[4] || undefined, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(now)); } catch { return null; }
  const get = (t) => Number(parts.find((x) => x.type === t)?.value || 0);
  const nowMin = get('hour') * 60 + get('minute');
  const wait = (((target - nowMin) % 1440) + 1440) % 1440;
  return (wait * 60 - get('second')) * 1000 + 30_000; // a half minute past the reset, so the first call lands after it
}
const AUTH = /not logged in|please (run )?\/?login|invalid api key|authentication|unauthori[sz]ed|credential/i;
const TRANSIENT = /ECONNRESET|ECONNREFUSED|EPIPE|socket connection|closed unexpectedly|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network|fetch failed|timed out|timeout|5\d\d\b/i;

/**
 * What a failure means for the queue. A usage limit or an overloaded service is not the request's fault: it is given back and the worker rests (cooldownMs).
 * "Not logged in" is the person's to fix and stops the worker rather than failing request after request.
 */
export function classifyClaudeError(text) {
  const t = String(text || '');
  if (AUTH.test(t)) return { kind: 'auth', retryable: true, cooldownMs: 5 * 60_000, stop: true };
  if (LIMIT.test(t)) {
    // The message says when the limit lifts: rest until then (never spin a full account), at most a working day; with no time named, ten minutes.
    const until = msUntilReset(t);
    return { kind: 'limit', retryable: true, cooldownMs: until == null ? 10 * 60_000 : Math.min(MAX_REST_MS, Math.max(60_000, until)) };
  }
  if (TRANSIENT.test(t)) return { kind: 'transient', retryable: true, cooldownMs: 15_000 };
  return { kind: 'other', retryable: false, cooldownMs: 0 };
}

// Only the figures Claude Code actually printed; a missing one is left out, never zero.
function usageFrom(j) {
  const u = {
    input: j.usage.input_tokens, output: j.usage.output_tokens,
    cacheRead: j.usage.cache_read_input_tokens, cacheCreation: j.usage.cache_creation_input_tokens,
    // Notional on a flat-rate plan, so the server stores it as "reported", never as a bill.
    costUsd: typeof j.total_cost_usd === 'number' ? j.total_cost_usd : undefined,
    model: j.modelUsage && typeof j.modelUsage === 'object' ? Object.keys(j.modelUsage)[0] : undefined,
  };
  return Object.fromEntries(Object.entries(u).filter(([, v]) => v !== undefined));
}

/** Reads what `claude -p --output-format json` printed. @returns {{ok:true, text:string, usage?:object} | {ok:false, error:string, retryable:boolean, cooldownMs:number, stop?:boolean, kind:string}} */
export function parseClaudeOutput({ stdout = '', stderr = '', code = 0, signal = null, timedOut = false } = {}) {
  if (timedOut) return { ok: false, error: 'claude took too long and was stopped', retryable: true, cooldownMs: 0, kind: 'timeout' };
  let j = null;
  try { j = JSON.parse(String(stdout).trim()); } catch { /* not JSON: handled below */ }
  // A refused tool means the answer was written without what it asked for (a "researched" source list from memory): never deliver it as done.
  const denied = Array.isArray(j?.permission_denials) ? j.permission_denials : [];
  if (denied.length) {
    const names = [...new Set(denied.map((d) => d?.tool_name).filter(Boolean))].join(', ') || 'a tool';
    // A refused screenshot Read is a slip that usually does not repeat, so it is tried again; the refused path is kept to find out why it happens.
    const paths = denied.map((d) => d?.tool_input?.file_path).filter(Boolean).join(', ');
    return { ok: false, error: `claude was refused ${names}, so the answer was not written with it${paths ? ` (${paths.slice(0, 300)})` : ''}`, retryable: names === 'Read', cooldownMs: 0, kind: 'tool-denied' };
  }
  if (j && j.is_error !== true && typeof j.result === 'string') {
    const text = j.result.trim();
    if (!text) return { ok: false, error: 'claude returned an empty answer', retryable: true, cooldownMs: 0, kind: 'empty' };
    return { ok: true, text, usage: j.usage ? usageFrom(j) : undefined };
  }
  const reason = String(j?.result || j?.subtype || stderr || stdout || (signal ? `killed by ${signal}` : `claude exited ${code}`)).trim().slice(0, 400);
  return { ok: false, error: reason, ...classifyClaudeError(reason) };
}

/** Worker ids are 3-64 letters, digits, dots, dashes, underscores (the server refuses anything else). */
export function workerIdFrom(hostname, user = '') {
  const base = `${String(hostname || 'laptop').split('.')[0]}${user ? `-${user}` : ''}`.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56);
  return base.length >= 3 ? base : `${base || 'worker'}-1`.padEnd(3, 'x');
}

/** Waiting time after a failed call to the server: 2s, 4s, 8s ... never more than a minute. */
/**
 * What the claim loop does with a failed call to the server. Only a refused token (401) stops the worker: that never fixes itself.
 * A 404 is what the server answers while it is being deployed or restarted (the route is simply not there yet), and it looks exactly like
 * "feature not enabled". 2026-11-25: one 404 seen mid-deploy made the worker exit, and no AI call was answered for the rest of the day.
 * So a 404 is retried for as long as it lasts; after SUSPECT_404_MS it is also reported as probably a wrong URL or token setting, but the
 * worker still keeps trying (a 60-second poll costs nothing, and a worker that has quit cannot notice the server coming back).
 * @returns {{action:'stop'|'retry', suspect?:boolean, reason?:string}}
 */
export const SUSPECT_404_MS = 30 * 60_000;
export function decideClaimFailure({ status = 0, firstNotFoundAt = null, now = Date.now() } = {}) {
  if (status === 401) return { action: 'stop', reason: 'the server refused the worker token' };
  if (status === 404) return { action: 'retry', suspect: firstNotFoundAt != null && now - firstNotFoundAt >= SUSPECT_404_MS, reason: 'route not found (server restarting, or a wrong SUPERRANK_URL / LLM_WORKER_TOKEN not set on the server)' };
  return { action: 'retry' };
}

/**
 * Hands a FINISHED answer (or a failure report) to the server, and keeps trying through a deploy or a network drop. Before this, one failed
 * hand-over (the server restarting at that moment) threw the written answer away: the request stayed "claimed" until the stale timer put it
 * back and the whole generation was paid for again. The text stays in memory and is retried with growing waits for up to `maxMs` (default
 * 10 minutes, longer than the server's 5-minute stale-claim window would make useful: after that the server has given the request to someone else).
 * Final at once (no retry): 400/401/403/409/410/413/422 — the server answered and means it ("not held by you any more", "too long", "bad token").
 * Retried: no answer at all, 404 (a deploy: the route is not there yet), 408, 429, and any 5xx.
 * @returns {Promise<{ok:true, value:any} | {ok:false, final:boolean, error:Error}>}
 */
export const FINAL_STATUSES = new Set([400, 401, 403, 409, 410, 413, 422]);
export async function deliverWithRetry(send, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, maxMs = 10 * 60_000, onRetry = () => {} } = {}) {
  const started = now(); let attempt = 0;
  for (;;) {
    try { return { ok: true, value: await send() }; }
    catch (error) {
      if (FINAL_STATUSES.has(error?.status)) return { ok: false, final: true, error };
      if (now() - started >= maxMs) return { ok: false, final: false, error };
      const ms = backoffMs(++attempt);
      onRetry({ error, attempt, ms });
      await sleep(ms);
    }
  }
}

export const backoffMs = (attempt) => Math.min(60_000, 2000 * 2 ** Math.max(0, attempt - 1));

export const clock = (d) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;

/** One readable line per event, no prompt content. */
export function logLine(event, d = new Date()) {
  const at = clock(d);
  switch (event.type) {
    case 'start': return `${at}  worker ${event.workerId} started: ${event.concurrency} at a time, server ${event.server}`;
    case 'claimed': return `${at}  #${event.id} ${event.generatorId || 'ai call'} (site ${event.siteId ?? '-'}) picked up`;
    case 'done': return `${at}  #${event.id} done in ${secs(event.ms)} (${event.chars} characters)${event.tokens ? `, ${event.tokens} tokens` : ''}`;
    case 'failed': return `${at}  #${event.id} could not be written: ${event.error}${event.retryable ? ' (given back for another try)' : ''}`;
    case 'resting': return `${at}  resting ${Math.round(event.ms / 1000)}s: ${event.why}`;
    case 'signed-out': return `${at}  CLAUDE CODE IS SIGNED OUT: nothing is written until somebody runs "claude" and then /login on this laptop. Checking again every ${Math.round(event.ms / 1000)}s`;
    case 'signed-in': return `${at}  Claude Code is signed in again, carrying on`;
    case 'server-error': return `${at}  cannot reach the server (${event.error}); trying again in ${Math.round(event.ms / 1000)}s`;
    case 'stats': return `${at}  so far: ${event.done} written, ${event.failed} failed, ${event.active} in progress`;
    case 'stop': return `${at}  stopping${event.held ? `, giving back ${event.held} unfinished` : ''}`;
    default: return `${at}  ${JSON.stringify(event)}`;
  }
}

/** The file name a finished answer is kept under: request id, generator and site, nothing taken from the answer or the page. */
export function resultFileName(req) {
  const part = (v) => String(v ?? 'x').replace(/[^a-z0-9-]/gi, '').slice(0, 40) || 'x';
  return `${part(req?.id)}-${part(req?.generatorId)}-site${part(req?.siteId)}.txt`;
}

// ONE CLIENT AT A TIME. A client's quick fixes (meta title, FAQ, internal links) share one Claude Code session, up to MAX_PER_SESSION; then the session is cleared and the next
// client starts a new one. A long job (a blog draft, a landing page) always gets a session of its own, cleared as soon as it ends. A session is never shared across clients.
export const SMALL_FIXES = ['meta-title', 'faq', 'internal-links'];
export const MAX_PER_SESSION = 3;
/** Pure. `lane` is { siteId, sessionId, count } or null. Returns { session: {id, resume} | null, lane: next state, clear: a session id to delete or null }. */
export function nextSession(lane, req, newId) {
  const small = SMALL_FIXES.includes(req?.generatorId) && req?.siteId != null;
  const reuse = small && lane && lane.siteId === req.siteId && lane.count < MAX_PER_SESSION;
  if (reuse) return { session: { id: lane.sessionId, resume: true }, lane: { ...lane, count: lane.count + 1 }, clear: lane.count + 1 >= MAX_PER_SESSION ? lane.sessionId : null };
  const clear = lane?.sessionId || null;
  if (!small) return { session: null, lane: null, clear };
  const id = newId();
  return { session: { id, resume: false }, lane: { siteId: req.siteId, sessionId: id, count: 1 }, clear };
}
