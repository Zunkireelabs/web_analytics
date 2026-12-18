// requireMcpToken is the only gate in front of the MCP endpoint (no cookie, just a bearer token). The store lookups are replaced; the middleware logic is real.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const st = { token: null, oauth: null, status: 'active', touched: [] };
const R = (p) => new URL(p, import.meta.url).href;
mock.module(R('../server/store/api-tokens.js'), { namedExports: { findActiveTokenByRawValue: async () => st.token, touchApiTokenLastUsed: async (id) => { st.touched.push(['api', id]); } } });
mock.module(R('../server/store/oauth-access-tokens.js'), { namedExports: { OAUTH_ACCESS_TOKEN_PREFIX: 'oat_', findActiveOauthAccessTokenByRawValue: async () => st.oauth, touchOauthAccessTokenLastUsed: async (id) => { st.touched.push(['oauth', id]); } } });
mock.module(R('../server/store/read.js'), { namedExports: { getSiteStatus: async () => st.status } });
const { requireMcpToken } = await import('./auth.js');

const call = async (header, ip = '10.0.0.1') => {
  const req = { ip, get: (h) => (h.toLowerCase() === 'authorization' ? header : undefined) };
  const out = { code: null, body: null, nexted: false };
  const res = { status(c) { out.code = c; return this; }, json(b) { out.body = b; return this; } };
  await requireMcpToken(req, res, () => { out.nexted = true; });
  return { req, ...out };
};
const reset = () => { st.token = null; st.oauth = null; st.status = 'active'; st.touched = []; };

test('no bearer, wrong scheme, or an unknown token: 401 and nothing reaches a tool', async () => {
  reset();
  for (const h of [undefined, '', 'Basic abc', 'Bearer ', 'Bearer nope']) { const r = await call(h, '10.1.0.1'); assert.equal(r.code, 401, String(h)); assert.equal(r.nexted, false); }
});

test('a valid token sets site, token id and level from the TOKEN, never from the request', async () => {
  reset(); st.token = { id: 7, site_id: 8862, permission_level: 'ai_actions' };
  const r = await call('Bearer abc', '10.2.0.1');
  assert.equal(r.nexted, true);
  assert.deepEqual([r.req.mcpSiteId, r.req.mcpTokenId, r.req.mcpPermissionLevel], [8862, 7, 'ai_actions']);
});

test('a suspended or removed site is refused with 403 even though its token is still valid, for manual and OAuth tokens alike', async () => {
  reset(); st.status = 'suspended';
  st.token = { id: 1, site_id: 1, permission_level: 'admin' }; let r = await call('Bearer abc', '10.3.0.1'); assert.equal(r.code, 403); assert.equal(r.nexted, false);
  st.token = null; st.oauth = { id: 2, site_id: 1, permission_level: 'admin' }; r = await call('Bearer oat_xyz', '10.3.0.2'); assert.equal(r.code, 403); assert.equal(r.nexted, false);
});

test('an OAuth-prefixed bearer is looked up as an OAuth token, and a manual one is not', async () => {
  reset(); st.oauth = { id: 5, site_id: 8872, permission_level: 'read_only' };
  assert.equal((await call('Bearer oat_xyz', '10.4.0.1')).req.mcpSiteId, 8872);
  assert.equal((await call('Bearer plain', '10.4.0.2')).code, 401, 'a bare token must not be answered from the OAuth table');
});

test('failed lookups from one address are throttled (429) while another address is unaffected, and valid tokens never count against the address', async () => {
  reset();
  for (let i = 0; i < 20; i++) assert.equal((await call('Bearer bad', '10.5.0.1')).code, 401);
  assert.equal((await call('Bearer bad', '10.5.0.1')).code, 429);
  assert.equal((await call('Bearer bad', '10.5.0.2')).code, 401);
  st.token = { id: 9, site_id: 1, permission_level: 'read_only' };
  for (let i = 0; i < 25; i++) assert.equal((await call('Bearer good', '10.5.0.3')).nexted, true);
});

test('one token is limited to 60 requests a minute (429), and only that token', async () => {
  reset(); st.token = { id: 100, site_id: 1, permission_level: 'read_only' };
  let limited = 0; for (let i = 0; i < 62; i++) if ((await call('Bearer t', '10.6.0.1')).code === 429) limited++;
  assert.equal(limited, 2);
  st.token = { id: 101, site_id: 1, permission_level: 'read_only' };
  assert.equal((await call('Bearer t', '10.6.0.1')).nexted, true);
});
