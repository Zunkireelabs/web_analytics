import { test } from 'node:test';
import assert from 'node:assert/strict';
import { collidingOpenPrs, validateNoOpenPrCollision } from './open-pr-collision-gate.js';

const P = 'src/areas/downsizing-help-for-elderly.njk';
const prs = [{ number: 86, headRef: 'batch-a' }, { number: 88, headRef: 'batch-b' }];
const listOpen = async () => prs;
const listFiles = async (_s, n) => (n === 86 ? [{ path: P }] : [{ path: 'src/other.njk' }]);

test('collidingOpenPrs ignores the draft\'s own branch and unrelated files', () => {
  assert.deepEqual(collidingOpenPrs([P], [{ number: 1, headRef: 'mine', files: [P] }], 'mine'), []);
  assert.equal(collidingOpenPrs([P], [{ number: 1, headRef: 'x', files: ['a'] }]).length, 0);
});
test('an expand draft waits (retryable) while another open PR changes the same page', async () => {
  const r = await validateNoOpenPrCollision({ id: 1 }, { action_type: 'expand-content' }, [{ path: P }], { base: 'stage', ownBranch: 'today', listOpen, listFiles });
  assert.deepEqual([r.ok, r.reason, r.retryable], [false, 'file-in-open-pr', true]);
  assert.match(r.error, /#86/);
});
test('other pages and other action types are untouched; unreadable GitHub fails open', async () => {
  assert.equal((await validateNoOpenPrCollision({ id: 1 }, { action_type: 'expand-content' }, [{ path: 'src/new.njk' }], { base: 'stage', listOpen, listFiles })).ok, true);
  assert.equal((await validateNoOpenPrCollision({ id: 1 }, { action_type: 'meta-title' }, [{ path: P }], { base: 'stage', listOpen, listFiles })).ok, true);
  assert.equal((await validateNoOpenPrCollision({ id: 1 }, { action_type: 'expand-content' }, [{ path: P }], { base: 'stage', listOpen: async () => { throw new Error('down'); }, listFiles })).ok, true);
});
