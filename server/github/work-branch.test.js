import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultBranchName, prTargetBranchName } from './client.js';
import { routeBatch } from '../lib/pr-routing.js';

test('a site with no workBranch keeps its default branch, exactly as before', () => {
  assert.equal(defaultBranchName({ repo_default_branch: 'main' }), 'main');
  assert.equal(defaultBranchName({}), 'main');
  assert.equal(defaultBranchName({ repo_default_branch: 'develop', url_file_map: {} }), 'develop');
});

test('a workBranch replaces it: work is cut from, read from and opened into that branch', () => {
  const site = { repo_default_branch: 'main', pr_target_branch: 'staging', url_file_map: { workBranch: 'staging' } };
  assert.equal(defaultBranchName(site), 'staging');
  assert.equal(prTargetBranchName(site), 'staging');
  // With the working branch equal to the stage branch every batch goes to it, so stage-only work is never carried into main.
  assert.deepEqual(routeBatch({ defaultBranch: defaultBranchName(site), stageBranch: site.pr_target_branch, actionTypes: ['canonical'] }), { base: 'staging', goesToStage: false, reason: 'no-stage-branch' });
});

test('an unsafe or non-string workBranch is ignored', () => {
  for (const bad of ['', '  ', 'a b', 'x;rm -rf', 42, null, '../x'.repeat(40)]) {
    assert.equal(defaultBranchName({ repo_default_branch: 'main', url_file_map: { workBranch: bad } }), 'main', JSON.stringify(bad));
  }
});
