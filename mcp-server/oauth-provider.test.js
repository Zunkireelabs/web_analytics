// The OAuth provider decides what level a grant gets and whether a code/refresh token may be exchanged. Store modules are replaced; the logic is real.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

const st = {};
const reset = () => Object.assign(st, { site: { id: 5, status: 'active', oauth_max_permission_level: 'read_only' }, code: null, consumed: true, refresh: null, calls: [], created: [] });
const R = (p) => new URL(p, import.meta.url).href;
mock.module(R('../server/store/oauth-clients.js'), { namedExports: { getClientById: async () => null, registerClient: async () => null } });
mock.module(R('../server/store/oauth-authorization-codes.js'), { namedExports: { createAuthorizationCode: async () => null, findActiveCodeByRawValue: async () => st.code, consumeAuthorizationCode: async () => st.consumed } });
mock.module(R('../server/store/oauth-access-tokens.js'), { namedExports: {
  createAccessToken: async (a) => { st.created.push(['access', a]); return { token: 'at', expiresAt: new Date(Date.now() + 3600e3) }; },
  findActiveOauthAccessTokenByRawValue: async () => null, revokeOauthAccessTokenByRawValue: async () => false,
  revokeOauthAccessTokensForRefreshFamily: async (f) => { st.calls.push(['revokeAccessFamily', f]); } } });
mock.module(R('../server/store/oauth-refresh-tokens.js'), { namedExports: {
  createRefreshToken: async (a) => { st.created.push(['refresh', a]); return { token: 'rt' }; },
  findRefreshTokenByRawValue: async () => st.refresh,
  rotateRefreshToken: async (id, a) => { st.created.push(['rotate', a]); return { token: 'rt2' }; },
  revokeRefreshTokenFamily: async (f) => { st.calls.push(['revokeRefreshFamily', f]); }, revokeRefreshTokenByRawValue: async () => false } });
mock.module(R('../server/store/read.js'), { namedExports: { getSiteById: async () => st.site } });
const { oauthProvider, computeEffectivePermissionLevel } = await import('./oauth-provider.js');

const client = { client_id: 'c1' };
const code = (o = {}) => ({ id: 9, client_id: 'c1', site_id: 5, user_id: 2, redirect_uri: 'https://app/cb', permission_level: 'read_only', scope: 'read_only', resource: null, ...o });
const refresh = (o = {}) => ({ id: 3, client_id: 'c1', site_id: 5, user_id: 2, family_id: 'fam', permission_level: 'read_only', scope: 'read_only', resource: null, expires_at: new Date(Date.now() + 1e6), revoked_at: null, used_at: null, ...o });

test('the granted level is the lower of what was asked and the site ceiling; a request can never raise it', async () => {
  reset();
  st.site.oauth_max_permission_level = 'read_only';
  assert.equal(await computeEffectivePermissionLevel(5, ['admin']), 'read_only');
  assert.equal(await computeEffectivePermissionLevel(5, []), 'read_only');
  assert.equal(await computeEffectivePermissionLevel(5, ['nonsense']), 'read_only');
  st.site.oauth_max_permission_level = null; // unset ceiling falls back to the default, read_only
  assert.equal(await computeEffectivePermissionLevel(5, ['admin']), 'read_only');
  st.site.oauth_max_permission_level = 'automation'; // a higher ceiling lets the request through, still capped by it
  assert.equal(await computeEffectivePermissionLevel(5, ['ai_actions']), 'ai_actions');
  assert.equal(await computeEffectivePermissionLevel(5, ['admin']), 'automation');
  st.site = null;
  await assert.rejects(() => computeEffectivePermissionLevel(5, ['read_only']), /Site not found/);
});

test('authorization code: wrong client, unknown code, redirect mismatch and replay are all refused; a good one is issued with the stored level', async () => {
  reset();
  await assert.rejects(() => oauthProvider.exchangeAuthorizationCode(client, 'x', undefined, 'https://app/cb'), /Invalid or expired/);
  st.code = code({ client_id: 'other' });
  await assert.rejects(() => oauthProvider.exchangeAuthorizationCode(client, 'x', undefined, 'https://app/cb'), /Invalid or expired/);
  st.code = code();
  await assert.rejects(() => oauthProvider.exchangeAuthorizationCode(client, 'x', undefined, 'https://evil/cb'), /redirect_uri does not match/);
  st.consumed = false;
  await assert.rejects(() => oauthProvider.exchangeAuthorizationCode(client, 'x', undefined, 'https://app/cb'), /already been used/);
  assert.deepEqual(st.created, [], 'no token minted on any refusal');
  st.consumed = true;
  const out = await oauthProvider.exchangeAuthorizationCode(client, 'x', undefined, 'https://app/cb');
  assert.equal(out.access_token, 'at'); assert.equal(out.refresh_token, 'rt'); assert.equal(out.token_type, 'bearer');
  assert.equal(st.created.find((c) => c[0] === 'access')[1].permissionLevel, 'read_only');
});

test('a tenant suspended between consent and exchange gets no tokens', async () => {
  reset(); st.code = code(); st.site.status = 'suspended';
  await assert.rejects(() => oauthProvider.exchangeAuthorizationCode(client, 'x', undefined, 'https://app/cb'), /suspended/);
  assert.deepEqual(st.created, []);
});

test('refresh: unknown, other-client, revoked and expired tokens are refused', async () => {
  reset();
  await assert.rejects(() => oauthProvider.exchangeRefreshToken(client, 'r'), /Invalid refresh/);
  st.refresh = refresh({ client_id: 'other' });
  await assert.rejects(() => oauthProvider.exchangeRefreshToken(client, 'r'), /Invalid refresh/);
  st.refresh = refresh({ revoked_at: new Date() });
  await assert.rejects(() => oauthProvider.exchangeRefreshToken(client, 'r'), /revoked/);
  st.refresh = refresh({ expires_at: new Date(Date.now() - 1000) });
  await assert.rejects(() => oauthProvider.exchangeRefreshToken(client, 'r'), /expired/);
  assert.deepEqual(st.created, []);
});

test('refresh reuse: an already-rotated token revokes the whole family (refresh and access) and issues nothing', async () => {
  reset(); st.refresh = refresh({ used_at: new Date() });
  await assert.rejects(() => oauthProvider.exchangeRefreshToken(client, 'r'), /already been used/);
  assert.deepEqual(st.calls, [['revokeRefreshFamily', 'fam'], ['revokeAccessFamily', 'fam']]);
  assert.deepEqual(st.created, []);
});

test('refresh rotates and re-derives the level against the CURRENT ceiling, never widening it; suspended tenants are refused', async () => {
  reset(); st.refresh = refresh({ permission_level: 'admin' }); st.site.oauth_max_permission_level = 'read_only';
  const out = await oauthProvider.exchangeRefreshToken(client, 'r');
  assert.equal(out.refresh_token, 'rt2');
  assert.deepEqual(st.created.map(([k, a]) => [k, a.permissionLevel]), [['rotate', 'read_only'], ['access', 'read_only']]);
  reset(); st.refresh = refresh(); st.site.status = 'suspended';
  await assert.rejects(() => oauthProvider.exchangeRefreshToken(client, 'r'), /suspended/);
});

test('authorize only redirects to the consent page, carrying the validated params; nothing is written', async () => {
  reset(); delete process.env.DASHBOARD_ORIGIN;
  let got; await oauthProvider.authorize(client, { redirectUri: 'https://app/cb', codeChallenge: 'ch', state: 's', scopes: ['read_only'] }, { redirect: (c, u) => { got = [c, u]; } });
  assert.equal(got[0], 302);
  assert.match(got[1], /^\/oauth\/authorize-consent\?client_id=c1&redirect_uri=https%3A%2F%2Fapp%2Fcb&code_challenge=ch&state=s&scope=read_only$/);
  assert.deepEqual(st.created, []);
});
