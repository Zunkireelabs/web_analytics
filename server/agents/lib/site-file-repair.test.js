import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
const { applyEdits, repairSiteFiles } = await import('./site-file-repair.js');

const files = [{ path: 'a.njk', content: 'title: x\n<h1>{{ title }}</h1>' }];

test('only exact edits to the files that were shown are accepted', () => {
  assert.deepEqual(applyEdits(files, [{ path: 'a.njk', find: 'title: x', replace: 'title: x\nseoTitle: y' }]), [{ path: 'a.njk', content: 'title: x\nseoTitle: y\n<h1>{{ title }}</h1>' }]);
  for (const bad of [[], [{ path: 'b.njk', find: 'x', replace: 'y' }], [{ path: 'a.njk', find: 'title', replace: 'y' }], [{ path: 'a.njk', find: 'absent', replace: 'y' }]]) {
    assert.equal(applyEdits(files, bad), null, JSON.stringify(bad));
  }
});

test('a blocked item gets a pull request that is never merged; an existing one is left alone', async () => {
  const done = [];
  const gh = {
    listOpenPullRequestsForBranch: async (_s, b) => (b.endsWith('-1') ? [{}] : []), findMergedPullRequestForHead: async () => null, prTargetBranchName: () => 'stage',
    getFileContent: async () => ({ content: files[0].content }), getBranchSha: async () => 's', createBranch: async (_s, b) => done.push(b),
    commitFilesAtomic: async () => done.push('commit'), openPullRequest: async () => { done.push('pr'); return { url: 'u' }; },
  };
  const rows = [1, 2].map((id) => ({ id, page: '/p', blocked_reason: 'a shared template that renders many pages' }));
  const url = await repairSiteFiles({ id: 1 }, rows, { gh, resolveFile: () => 'a.njk', llm: async () => ({ edits: [{ path: 'a.njk', find: 'title: x', replace: 'title: z' }] }), log: () => {} });
  assert.equal(url, 'u');
  assert.deepEqual(done, ['fix/SRANK-49-site-repair-2', 'commit', 'pr']);
});
