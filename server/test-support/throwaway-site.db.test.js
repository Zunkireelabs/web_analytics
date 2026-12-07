import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { pool, query } from '../db.js';
import { createThrowawaySite, dropThrowawaySite } from './throwaway-site.js';

const cols = { name: 'throwaway-helper-test', gsc_property: 'sc-domain:throwaway-helper.example', ga4_property_id: 'x' };
after(async () => { await dropThrowawaySite(query, { id: (await query('SELECT id FROM sites WHERE gsc_property = $1', [cols.gsc_property])).rows[0]?.id }); await pool.end(); });

test('a site left behind by a killed run does not block the next run', async () => {
  const first = await createThrowawaySite(query, cols); // "the killed run": never dropped
  const second = await createThrowawaySite(query, cols);
  assert.notEqual(second.id, first.id);
  assert.equal((await query('SELECT count(*)::int AS n FROM sites WHERE gsc_property = $1', [cols.gsc_property])).rows[0].n, 1);
});
test('drop is safe when setup never produced a site, and only .example properties may be purged', async () => {
  await dropThrowawaySite(query, undefined);
  await assert.rejects(() => createThrowawaySite(query, { ...cols, gsc_property: 'sc-domain:real-client.com' }), /\.example/);
});
