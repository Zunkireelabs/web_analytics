// The single-use / expiry / revocation rules of the three token stores, on the LOCAL throwaway database only (skipped unless DATABASE_URL points at localhost:55432).
//   DB_SSL=off DATABASE_URL=postgres://postgres@localhost:55432/<db> node --experimental-test-module-mocks --test server/store/token-stores.db.test.js
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

const LOCAL = /@(localhost|127\.0\.0\.1):55432\//.test(process.env.DATABASE_URL || '');

describe('token stores (api tokens, OAuth codes, password resets)', { skip: !LOCAL }, () => {
  let db; let codes; let resets; let tokens; let siteA; let siteB; let userId; const clientId = `tok-test-${Date.now()}`;

  before(async () => {
    db = await import('../db.js'); codes = await import('./oauth-authorization-codes.js'); resets = await import('./password-resets.js'); tokens = await import('./api-tokens.js');
    const mk = async (d) => (await db.query(`INSERT INTO sites (name, website_domain, timezone) VALUES ($1, $2, 'UTC') RETURNING id`, [`Token test ${d}`, `${d}.token-test.invalid`])).rows[0].id;
    siteA = await mk('a'); siteB = await mk('b');
    userId = (await db.query(`INSERT INTO users (email, password_hash) VALUES ($1, 'x') RETURNING id`, [`token-test-${Date.now()}@example.invalid`])).rows[0].id;
    await db.query(`INSERT INTO oauth_clients (client_id, redirect_uris) VALUES ($1, $2)`, [clientId, ['https://app.invalid/cb']]);
  });
  after(async () => {
    await db.query(`DELETE FROM oauth_clients WHERE client_id = $1`, [clientId]);
    await db.query(`DELETE FROM users WHERE id = $1`, [userId]);
    await db.query(`DELETE FROM sites WHERE id = ANY($1::int[])`, [[siteA, siteB]]);
  });

  const newCode = () => codes.createAuthorizationCode({ clientId, siteId: siteA, userId, redirectUri: 'https://app.invalid/cb', codeChallenge: 'c', permissionLevel: 'read_only' });

  test('an authorization code is stored hashed, found once, and consumed exactly once (a replay gets nothing)', async () => {
    const raw = await newCode();
    assert.equal((await db.query(`SELECT count(*)::int n FROM oauth_authorization_codes WHERE code_hash = $1`, [raw])).rows[0].n, 0, 'the raw code is never stored');
    const row = await codes.findActiveCodeByRawValue(raw);
    assert.equal(row.site_id, siteA); assert.equal(row.permission_level, 'read_only');
    assert.equal(await codes.consumeAuthorizationCode(row.id), true);
    assert.equal(await codes.consumeAuthorizationCode(row.id), false, 'second use refused');
    assert.equal(await codes.findActiveCodeByRawValue(raw), null, 'a used code no longer matches');
  });
  test('an expired or unknown authorization code matches nothing', async () => {
    const raw = await newCode();
    await db.query(`UPDATE oauth_authorization_codes SET expires_at = now() - interval '1 second' WHERE client_id = $1 AND used_at IS NULL`, [clientId]);
    assert.equal(await codes.findActiveCodeByRawValue(raw), null);
    assert.equal(await codes.findActiveCodeByRawValue('0'.repeat(64)), null);
  });

  test('a password reset works once; an expired or unknown one never works', async () => {
    const r = await resets.createPasswordReset(userId);
    assert.equal((await db.query(`SELECT count(*)::int n FROM password_resets WHERE token_hash = $1`, [r.token])).rows[0].n, 0, 'the raw token is never stored');
    assert.equal((await resets.consumePasswordReset(r.token)).user_id, userId);
    assert.equal(await resets.consumePasswordReset(r.token), null, 'replay refused');
    const old = await resets.createPasswordReset(userId);
    await db.query(`UPDATE password_resets SET expires_at = now() - interval '1 second' WHERE id = $1`, [old.id]);
    assert.equal(await resets.consumePasswordReset(old.token), null);
    assert.equal(await resets.consumePasswordReset('nope'), null);
  });

  test('an API token resolves to ITS site and level, defaults to read_only, and stops working once revoked; another site cannot revoke it', async () => {
    const t = await tokens.createApiToken(siteA, { label: 'test' });
    assert.equal(t.permission_level, 'read_only');
    const found = await tokens.findActiveTokenByRawValue(t.token);
    assert.deepEqual([found.site_id, found.permission_level], [siteA, 'read_only']);
    assert.equal(await tokens.revokeApiToken(siteB, t.id), false, "another site's id cannot revoke it");
    assert.ok(await tokens.findActiveTokenByRawValue(t.token));
    assert.equal(await tokens.revokeApiToken(siteA, t.id), true);
    assert.equal(await tokens.revokeApiToken(siteA, t.id), false);
    assert.equal(await tokens.findActiveTokenByRawValue(t.token), null);
    assert.ok(!JSON.stringify(await tokens.listApiTokensForSite(siteA)).includes(t.token), 'the list never shows the raw token');
    assert.deepEqual(await tokens.listApiTokensForSite(siteB), []);
  });
});
