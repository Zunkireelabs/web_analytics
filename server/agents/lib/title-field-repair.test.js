import { test } from 'node:test';
import assert from 'node:assert/strict';
import { repairOverwrittenHeadlines } from './title-field-repair.js';

const file = '---\ntitle: "New search title" # SEOAI:TITLE\nseoTitle: "Old search title"\n---\ntitle: "body text"\n';
const patch = '@@ -1 +1 @@\n-title: "The headline"\n+title: "New search title" # SEOAI:TITLE';

function fake({ content = file, open = [] } = {}) {
  const calls = { committed: [], requeued: 0 };
  const db = { query: async (sql) => (sql.startsWith('UPDATE') ? (calls.requeued += 1, {}) : { rows: [{ id: 1, site_id: 2, draft_id: 3, pr_url: 'https://github.com/o/r/pull/4', wanted: 'New search title' }] }) };
  const gh = {
    prTargetBranchName: () => 'stage', listPullRequestFiles: async () => [{ path: 'a.md', patch }], getFileContent: async () => ({ content }),
    listOpenPullRequestsForBranch: async () => open, findMergedPullRequestForHead: async () => null, getBranchSha: async () => 's', createBranch: async () => true,
    commitFilesAtomic: async (_s, _b, files) => calls.committed.push(files[0].content), openPullRequest: async () => ({ url: 'u' }),
  };
  return { calls, run: () => repairOverwrittenHeadlines({ db, getSite: async () => ({}), gh }) };
}

test('restores the headline, moves the new title to seoTitle, leaves the body alone', async () => {
  const { calls, run } = fake();
  assert.deepEqual(await run(), ['u']);
  assert.equal(calls.committed[0], '---\ntitle: "The headline"\nseoTitle: "New search title" # SEOAI:TITLE\n---\ntitle: "body text"\n');
});

test('does not open a second PR', async () => {
  const { calls, run } = fake({ open: [{ number: 9 }] });
  assert.deepEqual(await run(), []);
  assert.equal(calls.committed.length, 0);
});

test('once repaired, the check is queued again and nothing is committed', async () => {
  const { calls, run } = fake({ content: '---\ntitle: "The headline"\nseoTitle: "New search title"\n---\n' });
  await run();
  assert.equal(calls.requeued, 1);
  assert.equal(calls.committed.length, 0);
});
