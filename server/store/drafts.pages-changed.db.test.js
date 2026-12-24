import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { query, pool } from '../db.js';
import { pagesChangedRecently } from './drafts.js';

let siteId;
after(async () => { if (siteId) { await query('DELETE FROM drafts WHERE site_id = $1', [siteId]); await query('DELETE FROM sites WHERE id = $1', [siteId]); } await pool.end(); });

test('lists whole-page changes that went live inside the window, for this site only', async () => {
  ({ rows: [{ id: siteId }] } = await query('INSERT INTO sites (name) VALUES ($1) RETURNING id', [`pages-changed-${process.pid}-${Date.now()}`]));
  const add = (type, input, days) => query(
    `INSERT INTO drafts (site_id, action_type, source, input, content, status, implemented_at)
     VALUES ($1, $2, 'test', $3, '{}', $4, CASE WHEN $5::int IS NULL THEN NULL ELSE now() - ($5::int * interval '1 day') END)`,
    [siteId, type, JSON.stringify(input), days == null ? 'draft' : 'implemented', days]);
  await add('meta-title', { page: 'https://a.example/new/' }, 5);
  await add('meta-title', { page: 'https://a.example/old' }, 40);
  await add('meta-title', { page: 'https://a.example/not-live' }, null);
  await add('expand-content', { page: 'https://a.example/new', focus: 'external-citations' }, 5);
  assert.deepEqual([...await pagesChangedRecently(siteId, 31)], ['meta-title::https://a.example/new']);
  assert.equal((await pagesChangedRecently(-1, 31)).size, 0);
});
