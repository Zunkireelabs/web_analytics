import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { query, pool } from '../db.js';
import { createDraft, markDraftAbandoned, keepDraftForReview, getDraftedFindingIds } from './drafts.js';

let siteId = null; let up = false;
before(async () => {
  try { siteId = (await query('SELECT id FROM sites ORDER BY id LIMIT 1')).rows[0]?.id; up = !!siteId; } catch { up = false; }
});
after(async () => { if (up) await query("DELETE FROM drafts WHERE site_id = $1 AND finding_id = 'keep-test'", [siteId]); await pool?.end?.(); });

test('a refused draft that is kept comes back with its reason and holds its finding, so it is not written again', async (t) => {
  if (!up) return t.skip('no migrated local database');
  const d = await createDraft(siteId, { actionType: 'faq', source: 'manual', input: { page: '/x' }, content: { a: 1 }, findingId: 'keep-test' });
  await markDraftAbandoned(siteId, d.id, 'Auto-ship failed: x');
  assert.equal((await getDraftedFindingIds(siteId)).has('keep-test'), false);
  const kept = await keepDraftForReview(siteId, d.id, 'why it was refused');
  assert.equal(kept.status, 'draft'); assert.equal(kept.abandoned_reason, null);
  assert.deepEqual(kept.input, { page: '/x', heldForReview: 'why it was refused' });
  assert.equal((await getDraftedFindingIds(siteId)).has('keep-test'), true);
});
