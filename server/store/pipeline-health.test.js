import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
const resolve = (p) => fileURLToPath(new URL(p, import.meta.url));

// A tiny in-memory integration_health keyed like the real unique index (integration_id, COALESCE(site_id,-1)); sites 8868 is soft-deleted.
let health;
const key = (id, site) => `${id}:${site ?? -1}`;
mock.module(resolve('./upsert.js'), { namedExports: { recordIntegrationCheck: async (id, site, { ok, errorMessage }) => { health.set(key(id, site), { site_id: site, status: ok ? 'ok' : 'error', error_message: errorMessage }); } } });
mock.module(resolve('../db.js'), { namedExports: { query: async () => ({ rows: [{ failing: [...health.values()].filter((h) => h.site_id != null && h.site_id !== 8868 && h.status === 'error').length }] }) } });
const { recordPipelineOutcome } = await import('./pipeline-health.js');
const row = (site) => health.get(key('daily-pipeline', site));

beforeEach(() => { health = new Map(); });

test('site A failing and then site B succeeding leaves A failed, and the aggregate red', async () => {
  await recordPipelineOutcome(false, new Error('gsc 403'), 8862);
  await recordPipelineOutcome(true, null, 8864);
  assert.equal(row(8862).status, 'error'); assert.equal(row(8862).error_message, 'gsc 403');
  assert.equal(row(8864).status, 'ok');
  assert.equal(row(null).status, 'error');
});
test('the aggregate turns green only when no active project is failing', async () => {
  await recordPipelineOutcome(false, new Error('x'), 8862);
  await recordPipelineOutcome(true, null, 8862);
  assert.equal(row(null).status, 'ok');
});
test('a removed (soft-deleted) project does not keep the aggregate red', async () => {
  await recordPipelineOutcome(false, new Error('old'), 8868);
  await recordPipelineOutcome(true, null, 8862);
  assert.equal(row(null).status, 'ok');
});
test('a null site id writes the global row directly (legacy callers)', async () => {
  await recordPipelineOutcome(false, new Error('boom'));
  assert.equal(row(null).status, 'error');
});
