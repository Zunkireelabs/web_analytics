import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dismissOwnRecommendation } from './recommendation-dismiss.js';

const deps = (rec) => { const calls = []; return { calls, getRecommendationById: async (s, id) => (rec && s === 1 && id === rec.id ? rec : null), dismissRecommendation: async (id) => calls.push(id) }; };

test('an open recommendation of the caller\'s project is dismissed', async () => {
  const d = deps({ id: 5, status: 'open' });
  assert.deepEqual(await dismissOwnRecommendation(1, 5, d), { status: 'dismissed', changed: true });
  assert.deepEqual(d.calls, [5]);
});
test('one that is not open is left alone', async () => {
  const d = deps({ id: 5, status: 'superseded' });
  assert.deepEqual(await dismissOwnRecommendation(1, 5, d), { status: 'superseded', changed: false });
  assert.deepEqual(d.calls, []);
});
test('another project\'s recommendation is a 404 and is never touched', async () => {
  const d = deps({ id: 5, status: 'open' });
  await assert.rejects(() => dismissOwnRecommendation(2, 5, d), (e) => e.status === 404);
  assert.deepEqual(d.calls, []);
});
