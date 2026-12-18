// Every draft push goes through pushDraftBranch, so that is where the snapshot is proved: the REAL pushDraftBranch against an
// in-memory repo (gates stubbed open), then the REAL pushRevertBranch against the same repo.
import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const url = (p) => new URL(p, import.meta.url).href;
let branches, overlays, snapshots;
const read = (ref, path) => {
  const o = overlays.get(ref);
  if (o?.has(path)) return o.get(path);
  const c = branches.get(ref)?.get(path);
  return c == null ? null : { content: c };
};
const gh = {
  getFileContent: async (site, path, ref) => read(ref, path),
  getBranchSha: async (site, ref) => { if (!branches.has(ref)) throw new Error('404 Not Found'); return ref; },
  createBranch: async (site, name, sha) => { branches.set(name, new Map(branches.get(sha))); },
  commitFilesAtomic: async (site, branch, files) => {
    for (const f of files) if (f.delete) branches.get(branch).delete(f.path); else branches.get(branch).set(f.path, f.content);
  },
};
let staged = null;
const none = async () => null;
mock.module(url('../../github/client.js'), {
  namedExports: {
    ...gh,
    createCommitObject: async (site, parent, files) => { staged = files; return 'new'; },
    updateRef: async (site, branch) => { await gh.commitFilesAtomic(site, branch, staged); },
    beginFileOverlay: (site, ref) => overlays.set(ref, new Map()),
    endFileOverlay: (site, ref) => overlays.delete(ref),
    recordFileOverlayWrites: (site, ref, files) => files.forEach((f) => overlays.get(ref).set(f.path, { content: f.content })),
    defaultBranchName: () => 'main', prTargetBranchName: () => 'main',
    getCommitMessage: none, openPullRequest: none, retargetPullRequest: none, listOpenPullRequestsForBranch: async () => [],
    pullRequestHasHumanActivity: none, listCommitSubjectsAheadOfBase: none, mergeBranchFromBase: none, compareCommits: none, getFileSha: none,
  },
});
const open = async () => ({ ok: true });
mock.module(url('./rendering-gate.js'), { namedExports: { validateRenderingBatch: open } });
mock.module(url('./referenced-asset-gate.js'), { namedExports: { validateReferencedAssets: open } });
mock.module(url('./section-preservation-gate.js'), { namedExports: { validateSectionPreservation: open } });
mock.module(url('./page-design-integrity-gate.js'), { namedExports: { validatePageDesignIntegrity: open } });
mock.module(url('./write-scope-gate.js'), { namedExports: { validateWriteScope: () => ({ ok: true }) } });
mock.module(url('../../store/drafts.js'), {
  namedExports: {
    listBatchActionTypes: none, setBatchPrBase: none, listBatchDraftsForGate: none,
    recordDraftFileSnapshot: async (siteId, id, files) => { snapshots.set(id, files); },
  },
});
process.env.OVERWRITE_GUARD = 'off';

const { pushDraftBranch, beginBatchPush, endBatchPush } = await import('./github-ops.js');
const { pushRevertBranch, invertFile } = await import('./revert-snapshot.js');

const site = { id: 1 };
const page = '<head>\n<!-- META -->\n<title>Old</title>\n<!-- /META -->\n</head>\n<body>\n<h1>Hi</h1>\n<!-- FAQ -->\n<!-- /FAQ -->\n</body>\n';
const robots = 'User-agent: *\nAllow: /\n';
beforeEach(() => {
  branches = new Map([['main', new Map([['index.html', page], ['robots.txt', robots]])]]);
  overlays = new Map(); snapshots = new Map();
});
const merge = (branch) => branches.set('main', new Map(branches.get(branch)));
const draftRow = (id, type) => ({ id, action_type: type, rollback_snapshot: { files: snapshots.get(id) } });

for (const [type, path, change] of [
  ['meta-title', 'index.html', (s) => s.replace('Old', 'New')],
  ['schema', 'index.html', (s) => s.replace('</head>', '<script type="application/ld+json">{}</script>\n</head>')],
  ['faq', 'index.html', (s) => s.replace('<!-- FAQ -->\n', '<!-- FAQ -->\n<details>Q</details>\n')],
  ['robots-fix', 'robots.txt', (s) => s + 'Disallow: /tmp\n'],
  ['redirect-fix', '_redirects', () => '/a /b 301\n'], // new file: the revert deletes it
]) {
  test(`${type}: the push records before/after and the revert is byte-identical to the original`, async () => {
    const original = new Map(branches.get('main'));
    const after = change(original.get(path));
    const pushed = await pushDraftBranch(site, { id: 7, action_type: type }, [{ path, content: after }], { branchName: 'work', exists: false });
    assert.equal(pushed.ok, true);
    assert.deepEqual(snapshots.get(7), [{ path, before: original.get(path) ?? null, after }]);
    merge('work');
    const reverted = await pushRevertBranch(site, draftRow(7, type), gh);
    assert.equal(reverted.ok, true);
    assert.deepEqual(branches.get(reverted.branchName), original);
    assert.equal(branches.get('main').get(path), after, 'main is untouched until a person merges');
  });
}

test('batch push: each draft records its own change, and one can be reverted without undoing the other', async () => {
  branches.set('batch', new Map(branches.get('main')));
  beginBatchPush(site, 'batch');
  const one = page.replace('Old', 'New');
  const two = one.replace('<!-- FAQ -->\n', '<!-- FAQ -->\n<details>Q</details>\n');
  await pushDraftBranch(site, { id: 1, action_type: 'meta-title' }, [{ path: 'index.html', content: one }], { branchName: 'batch', exists: true });
  await pushDraftBranch(site, { id: 2, action_type: 'faq' }, [{ path: 'index.html', content: two }], { branchName: 'batch', exists: true });
  assert.equal((await endBatchPush(site, 'batch')).ok, true);
  assert.equal(snapshots.get(1)[0].before, page);
  assert.equal(snapshots.get(2)[0].before, one);
  merge('batch');
  const reverted = await pushRevertBranch(site, draftRow(1, 'meta-title'), gh);
  assert.equal(reverted.ok, true);
  assert.equal(branches.get(reverted.branchName).get('index.html'), page.replace('<!-- FAQ -->\n', '<!-- FAQ -->\n<details>Q</details>\n'));
});

test('a file whose changed lines were edited again is refused and nothing is pushed', async () => {
  branches.get('main').set('index.html', page.replace('Old', 'Edited by hand'));
  const res = await pushRevertBranch(site, { id: 3, action_type: 'meta-title', rollback_snapshot: { files: [{ path: 'index.html', before: page, after: page.replace('Old', 'New') }] } }, gh);
  assert.equal(res.reason, 'revert-conflict');
  assert.deepEqual([...branches.keys()], ['main']);
});

test('a change that is not on the base branch has nothing to revert', async () => {
  const res = await pushRevertBranch(site, { id: 4, action_type: 'meta-title', rollback_snapshot: { files: [{ path: 'index.html', before: page, after: 'x' }] } }, gh);
  assert.equal(res.reason, 'nothing-to-revert');
});

test('invertFile refuses an ambiguous match', () => {
  assert.deepEqual(invertFile('a\nX\nc\na\nX\nc', { before: 'a\nb\nc', after: 'a\nX\nc' }), { conflict: true });
});
