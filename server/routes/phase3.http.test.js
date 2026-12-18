// Opt-in HTTP test of the Phase 3 honest-dashboard changes with the REAL routers, REAL auth middleware and a REAL database.
// PHASE3_PG_URL must name a LOCAL database whose name starts with verify_ (a clone of the local container, port 55432); it refuses anything else.
// It creates its own sites/users/rows and deletes them afterwards. Only the session (a header picks the user) is stubbed; no LLM is called.
// Run alone: PHASE3_PG_URL=... AI_ROUTE_RATE_MAX=2 SITE_AUDIT_RATE_MAX=2 node --test --test-concurrency=1 server/routes/phase3.http.test.js
import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';

const url = process.env.PHASE3_PG_URL;
const skip = !url || !/@(localhost|127\.0\.0\.1):55432\/verify_/.test(url) ? 'set PHASE3_PG_URL to a verify_* database on the local container (localhost:55432)' : false;

const tag = `p3${Date.now()}`;
const created = { sites: [], users: [] };
let pool; let server; let base;
let A; let B; let GONE; let COMPANY; let admin; let userA; let userB;

const mkSite = async (label, { onboarded = false, status = 'active', ptype = 'website' } = {}) => {
  const { rows: [s] } = await pool.query(
    `INSERT INTO sites (name, website_domain, status, property_type, onboarded_at) VALUES ($1, 'example.test', $2, $3, ${onboarded ? 'now()' : 'NULL'}) RETURNING id`, [`${tag}-${label}`, status, ptype]);
  created.sites.push(s.id); return s.id;
};
const mkUser = async (label, role, siteId) => {
  const { rows: [u] } = await pool.query(`INSERT INTO users (email, password_hash, role, site_id) VALUES ($1, 'x', $2, $3) RETURNING id`, [`${tag}-${label}@example.test`, role, siteId]);
  created.users.push(u.id); return { id: u.id, site: siteId };
};
const daily = (siteId, date, clicks) => pool.query(`INSERT INTO gsc_daily (site_id, date, clicks, impressions, position) VALUES ($1, $2, $3, $3 * 10, 5)`, [siteId, date, clicks]);
const get = async (path, user) => {
  const r = await fetch(base + path, { headers: user ? { 'x-test-user': `${user.id}:${user.site}` } : {} });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text };
};
const post = async (path, body, user) => {
  const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': `${user.id}:${user.site}` } : {}) }, body: JSON.stringify(body) });
  const text = await r.text(); let json = null; try { json = JSON.parse(text); } catch { /* not json */ }
  return { status: r.status, json, text, retryAfter: r.headers.get('retry-after') };
};

before(async () => {
  if (skip) return;
  process.env.DATABASE_URL = url; process.env.DB_SSL = 'off';
  const pg = (await import('pg')).default;
  pool = new pg.Pool({ connectionString: url });
  COMPANY = await mkSite('company');
  process.env.COMPANY_SITE_ID = String(COMPANY);
  A = await mkSite('A', { onboarded: true }); B = await mkSite('B', { onboarded: true }); GONE = await mkSite('gone', { onboarded: true, status: 'soft_deleted' });
  admin = await mkUser('admin', 'platform_admin', COMPANY);
  userA = await mkUser('a', 'tenant_admin', A); userB = await mkUser('b', 'tenant_admin', B);

  // Site A: Search Console data for 2026-11-01 .. 2026-12-11 (10 clicks a day). Site B has the SAME dates with 1000 clicks a day, to prove A never reads B.
  for (let d = Date.UTC(2026, 10, 1); d <= Date.UTC(2026, 11, 11); d += 86400000) {
    const iso = new Date(d).toISOString().slice(0, 10);
    await daily(A, iso, 10); await daily(B, iso, 1000);
  }
  // Query rows that explain 36 of A's last-28-day clicks' worth: 28 days x 10 = 280 clicks; 100 clicks in query rows = 36%.
  await pool.query(`INSERT INTO gsc_query_page (site_id, date, query, page, clicks, impressions, position) VALUES ($1, '2026-12-05', 'some keyword', '/p', 100, 500, 4)`, [A]);

  const metrics = (await import('./metrics.js')).default;
  const { clientKeywordsRouter } = await import('./keywords.js');
  const clients = (await import('./clients.js')).default;
  const aiVis = (await import('./ai-visibility.js')).default;
  const siteAudit = (await import('./site-audit.js')).default;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { const h = req.get('x-test-user'); if (h) { const [userId, siteId] = h.split(':').map(Number); req.session = { userId, siteId, homeSiteId: siteId, save: (cb) => cb() }; } next(); });
  // clients.js gates every path under /api to platform admins, so it is mounted last, as in index.js.
  app.use('/api', metrics); app.use('/api', clientKeywordsRouter); app.use('/api', aiVis); app.use('/api', siteAudit); app.use('/api', clients);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));
  server = app.listen(0);
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (skip) return;
  server?.close();
  for (const t of ['gsc_daily', 'gsc_query_page', 'ai_prompt_runs', 'ai_tracked_prompts', 'audit_runs', 'audit_log']) {
    await pool.query(`DELETE FROM ${t} WHERE ${t === 'audit_log' ? 'tenant_site_id' : 'site_id'} = ANY($1)`, [created.sites]).catch(() => {});
  }
  await pool.query(`DELETE FROM users WHERE id = ANY($1)`, [created.users]);
  await pool.query(`DELETE FROM sites WHERE id = ANY($1)`, [created.sites]);
  await pool.end();
  (await import('../db.js')).pool.end().catch(() => {});
});

test('compare-range: bad dates are 400, not a query', { skip }, async () => {
  for (const q of ['', '?a_start=2026-12-01', '?a_start=x&a_end=2026-12-07&b_start=2026-12-08&b_end=2026-12-14', '?a_start=2026-13-01&a_end=2026-12-07&b_start=2026-12-08&b_end=2026-12-14']) {
    const r = await get(`/api/compare-range${q}`, userA);
    assert.equal(r.status, 400, q);
    assert.match(r.json.error, /YYYY-MM-DD/);
  }
});

test('compare-range: a partial period is cut at the data end and both periods are the same length, with a note', { skip }, async () => {
  const r = await get('/api/compare-range?a_start=2026-12-01&a_end=2026-12-07&b_start=2026-12-08&b_end=2026-12-14', userA);
  assert.equal(r.status, 200);
  assert.equal(r.json.clamped, true);
  assert.deepEqual([r.json.a.start, r.json.a.end, r.json.b.start, r.json.b.end], ['2026-12-01', '2026-12-04', '2026-12-08', '2026-12-11']);
  assert.equal(Number(r.json.a.clicks), 40); assert.equal(Number(r.json.b.clicks), 40); // 4 days x 10: never B's 1000
  assert.match(r.json.note, /2026-12-11.*4 days/);
});

test('compare-range: complete periods are untouched and carry no note', { skip }, async () => {
  const r = await get('/api/compare-range?a_start=2026-11-01&a_end=2026-11-07&b_start=2026-11-08&b_end=2026-11-14', userA);
  assert.equal(r.json.clamped, false); assert.equal(r.json.note, null);
  assert.equal(Number(r.json.a.clicks), 70); assert.equal(Number(r.json.b.clicks), 70);
});

test('compare (month): bad months 400; the unfinished month is called partial, a finished one is not', { skip }, async () => {
  assert.equal((await get('/api/compare?a=2026-13&b=2026-12', userA)).status, 400);
  assert.equal((await get('/api/compare?a=2026-11', userA)).status, 400);
  const partial = await get('/api/compare?a=2026-11&b=2026-12', userA);
  assert.equal(partial.status, 200);
  assert.equal(partial.json.partial, true);
  assert.match(partial.json.note, /2026-12 is incomplete/);
  assert.ok(!/2026-11/.test(partial.json.note));
  assert.equal(Number(partial.json.a.clicks), 300); // 30 days x 10
  const whole = await get('/api/compare?a=2026-10&b=2026-11', userA);
  assert.equal(whole.json.note, null); assert.equal(whole.json.partial, false);
});

test('tenant isolation: B sees only B', { skip }, async () => {
  const r = await get('/api/compare-range?a_start=2026-11-01&a_end=2026-11-07&b_start=2026-11-08&b_end=2026-11-14', userB);
  assert.equal(Number(r.json.a.clicks), 7000);
  assert.equal((await get('/api/compare-range?a_start=2026-11-01&a_end=2026-11-07&b_start=2026-11-08&b_end=2026-11-14')).status, 401);
});

test('per-site rate limit: AI compare calls are counted per site; another site keeps its own budget', { skip }, async () => {
  // AI_ROUTE_RATE_MAX=2 (set by the runner). Bad bodies are refused with 400 AFTER the limiter, so no LLM is called.
  const body = { a_start: 'x' };
  const codes = [];
  for (let i = 0; i < 4; i++) codes.push((await post('/api/ai-compare-range', body, userA)).status);
  assert.deepEqual(codes, [400, 400, 429, 429]);
  const limited = await post('/api/ai-compare-range', body, userA);
  assert.ok(Number(limited.retryAfter) > 0);
  assert.match(limited.json.error, /Too many requests/);
  assert.equal((await post('/api/ai-compare-range', body, userB)).status, 400, 'site B is not throttled by site A');
  assert.equal((await post('/api/ai-compare', {}, userB)).status, 400, 'B second call still inside its own budget of 2');
});

test('keywords overview: query rows explain 36%, and the page says so; a site with no data says nothing', { skip }, async () => {
  const r = await get('/api/keywords/overview', userA);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.coverage.pct, 36);
  assert.match(r.json.coverage.note, /36%/);
  const none = await get('/api/keywords/overview', userB);
  assert.equal(none.json.coverage?.note ?? null, null);
});

test('growth-summary: the removed site is gone, every other onboarded site is still listed', { skip }, async () => {
  const r = await get('/api/internal/clients/growth-summary', admin);
  assert.equal(r.status, 200, r.text);
  const ids = r.json.map((x) => x.id).sort((x, y) => x - y);
  const { rows } = await pool.query(`SELECT id FROM sites WHERE onboarded_at IS NOT NULL AND status IS DISTINCT FROM 'soft_deleted' ORDER BY id`);
  assert.deepEqual(ids, rows.map((x) => x.id), 'exactly the onboarded, not-removed sites');
  assert.ok(ids.includes(A) && ids.includes(B) && !ids.includes(GONE));
  const { rows: [suspendedKept] } = await pool.query(`SELECT count(*)::int n FROM sites WHERE status = 'suspended' AND onboarded_at IS NOT NULL`);
  const listedSuspended = r.json.filter((x) => x.id).length;
  assert.ok(listedSuspended >= suspendedKept.n, 'suspended sites are not excluded');
});

test('recommendations carry lastSeenAt', { skip }, async () => {
  const { rows: [r0] } = await pool.query(`SELECT site_id FROM recommendations WHERE status = 'open' GROUP BY site_id ORDER BY count(*) DESC LIMIT 1`);
  if (!r0) return;
  const { getRecommendations } = await import('../agents/lib/recommendation-coordinator.js');
  const { items } = await getRecommendations(r0.site_id);
  assert.ok(items.length > 0);
  assert.ok(items.every((i) => i.lastSeenAt), 'every open recommendation has a last-seen time');
});

test('ai-visibility board: each row carries its own check date, old and new side by side', { skip }, async () => {
  const mk = async (text) => (await pool.query(`INSERT INTO ai_tracked_prompts (site_id, prompt_text, source) VALUES ($1, $2, 'agent') RETURNING id`, [A, text])).rows[0].id;
  const fresh = await mk('best widgets for small shops'); const old = await mk('who sells blue widgets near me');
  const run = (id, date, mentioned) => pool.query(`INSERT INTO ai_prompt_runs (site_id, prompt_id, model, run_date, mentioned, provider) VALUES ($1, $2, 'm', $3, $4, 'openai')`, [A, id, date, mentioned]);
  await run(fresh, '2026-12-14', true); await run(old, '2026-11-02', false);
  const r = await get('/api/ai-visibility', userA);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.json.seen.find((x) => x.id === fresh).checkedAt, '2026-12-14');
  assert.equal(r.json.missing.find((x) => x.id === old).checkedAt, '2026-11-02');
});

test('compare-range: a week entirely after the data end is flagged empty with a note, nothing is trimmed', { skip }, async () => {
  const r = await get('/api/compare-range?a_start=2026-12-07&a_end=2026-12-13&b_start=2026-12-14&b_end=2026-12-20', userA);
  assert.equal(r.status, 200);
  assert.equal(r.json.empty, true);
  assert.deepEqual([r.json.b.start, r.json.b.end], ['2026-12-14', '2026-12-20']);
  assert.match(r.json.note, /no data yet for 2026-12-14 to 2026-12-20/);
});

test('per-site rate limit: site-audit runs are counted per site; the third start in the window is 429', { skip }, async () => {
  // SITE_AUDIT_RATE_MAX=2 (set by the runner). example.test never resolves, so the started audits fail fast and are deleted afterwards.
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await post('/api/site-audit/run', { maxPages: 1 }, userA)).status);
  assert.deepEqual(codes, [200, 200, 429]);
  assert.equal((await post('/api/site-audit/run', { maxPages: 1 }, userB)).status, 200, 'site B keeps its own budget');
  await new Promise((r) => setTimeout(r, 3000)); // let the background crawls finish before the rows are removed
});
