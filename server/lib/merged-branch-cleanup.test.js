import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanMergedBranchesForSite } from './merged-branch-cleanup.js';

test('deletes only merged action-center branches whose tip is the merged commit', async () => {
  const prs = [
    { headRef: 'action-center/batch-1-2026-12-01', headSha: 'a' },
    { headRef: 'action-center/batch-1-2026-12-02', headSha: 'b' }, // tip moved on
    { headRef: 'feature/SRANK-1-x', headSha: 'c' },                // not ours
    { headRef: 'action-center/batch-1-2026-12-03', headSha: 'd' }, // already gone
  ];
  const tips = { 'action-center/batch-1-2026-12-01': 'a', 'action-center/batch-1-2026-12-02': 'zzz', 'feature/SRANK-1-x': 'c' };
  const gone = [];
  const n = await cleanMergedBranchesForSite({ id: 1 }, {
    listMerged: async () => prs,
    getSha: async (_s, b) => { if (!(b in tips)) throw new Error('404'); return tips[b]; },
    del: async (_s, b) => { gone.push(b); },
  });
  assert.equal(n, 1);
  assert.deepEqual(gone, ['action-center/batch-1-2026-12-01']);
});
