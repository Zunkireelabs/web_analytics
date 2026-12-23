import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { getCheckRunsForRef } from './client.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
process.env.BUILD_READ_KEY = Buffer.from(privateKey).toString('base64');
process.env.GITHUB_PAT = 'site-token';
const original = globalThis.fetch;
after(() => { globalThis.fetch = original; });
const site = { id: 9, repo_owner: 'acme', repo_name: 'private', github_app_id: '1', github_app_installation_id: '2', github_app_private_key_env_var: 'BUILD_READ_KEY' };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const fake = (patStatus) => async (url, init = {}) => {
  if (String(url).includes('/access_tokens')) return json({ token: 'app-token', expires_at: new Date(Date.now() + 3_600_000).toISOString() }, 201);
  if (init.headers.Authorization === 'token site-token') return patStatus === 200 ? json({ check_runs: [{ name: 'build', status: 'completed', conclusion: 'success' }] }) : json({ message: 'Not Found' }, patStatus);
  return json({ message: 'Resource not accessible by integration' }, 403);
};

test('checks the App is refused on are read with the site token', async () => {
  globalThis.fetch = fake(200);
  assert.deepEqual(await getCheckRunsForRef(site, 'main'), [{ name: 'build', status: 'completed', conclusion: 'success' }]);
});
test('when the site token is refused too, the App answer is the one reported', async () => {
  globalThis.fetch = fake(404);
  await assert.rejects(getCheckRunsForRef(site, 'main'), /403.*not accessible by integration/);
});
