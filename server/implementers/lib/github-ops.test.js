import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { __resetInternalErrorDedupe } from '../../lib/errors.js';

const resolve = (p) => new URL(p, import.meta.url).href;

// Every GitHub call fails by default, so each entry point below takes its
// catch branch. Individual tests that need a happy path (e.g. the
// family-write marker tests) swap the relevant `defaults` entry for the
// duration of the test and restore it afterwards — node:test's mock.module
// can only mock a given specifier once per file, so per-test variation has
// to happen through this indirection rather than a second mock.module call.
const defaults = {
  getBranchSha: async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); },
  createBranch: async () => { throw new Error('Bad credentials (401)'); },
  commitFilesAtomic: async () => { throw new Error('Bad credentials (401)'); },
  createCommitObject: async () => { throw new Error('Bad credentials (401)'); },
  updateRef: async () => { throw new Error('Bad credentials (401)'); },
  openPullRequest: async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); },
  getFileContent: async () => null,
  getFileSha: async () => null,
  mergeBranchFromBase: async () => ({ ok: true, conflicted: false, synced: false }),
  compareCommits: async () => ({ files: [] }),
  listOpenPullRequestsForBranch: async () => [],
  pullRequestHasHumanActivity: async () => false,
  listCommitSubjectsAheadOfBase: async () => null,
  getCommitMessage: async () => { throw new Error('Bad credentials (401)'); },
};

mock.module(resolve('../../github/client.js'), {
  namedExports: {
    getBranchSha: (...a) => defaults.getBranchSha(...a),
    createBranch: (...a) => defaults.createBranch(...a),
    commitFilesAtomic: (...a) => defaults.commitFilesAtomic(...a),
    // Not exercised by any test below (none of them enter batch mode via
    // beginBatchPush) — stubs exist only so github-ops.js's imports resolve.
    createCommitObject: (...a) => defaults.createCommitObject(...a),
    updateRef: (...a) => defaults.updateRef(...a),
    getCommitMessage: (...a) => defaults.getCommitMessage(...a),
    beginFileOverlay: () => {},
    endFileOverlay: () => {},
    recordFileOverlayWrites: () => {},
    mergeBranchFromBase: (...a) => defaults.mergeBranchFromBase(...a),
    compareCommits: (...a) => defaults.compareCommits(...a),
    openPullRequest: (...a) => defaults.openPullRequest(...a),
    retargetPullRequest: async () => ({}),
    listOpenPullRequestsForBranch: (...a) => defaults.listOpenPullRequestsForBranch(...a),
    pullRequestHasHumanActivity: (...a) => defaults.pullRequestHasHumanActivity(...a),
    listCommitSubjectsAheadOfBase: (...a) => defaults.listCommitSubjectsAheadOfBase(...a),
    getPullRequest: async () => ({}),
    getCheckRunsForRef: async () => [],
    defaultBranchName: (site) => site.repo_default_branch || 'main',
    prTargetBranchName: (site) => site.pr_target_branch || site.repo_default_branch || 'main',
    getFileContent: (...a) => defaults.getFileContent(...a),
    getFileSha: (...a) => defaults.getFileSha(...a),
    getRepoTree: async () => ({ files: [], truncated: false }),
    putFile: async () => ({}),
  },
});

mock.module(resolve('../../store/drafts.js'), { namedExports: { listBatchActionTypes: async () => [], listBatchDraftsForGate: async () => [], setBatchPrBase: async () => 0 } });

const {
  pushDraftBranch, openPrForBranch, openRollbackPr, batchBranchName, beginBatchPush, endBatchPush, checkpointBatch, resumeStagedBatch, flushStagedBatch,
  getOrInitBatchBranch, batchBranchConflictError, syncBranchWithBase,
} = await import('./github-ops.js');

const site = { id: 1, repo_owner: 'acme', repo_name: 'site', repo_default_branch: 'main' };
const draft = { id: 42, action_type: 'schema', branch_name: 'action-center/batch-1-2026-08-13', content: {} };

// A persisted failure has to stay diagnosable. safeMessage deliberately replaces
// the real error with fixed customer-safe wording, so without the correlation id
// travelling alongside it, drafts.apply_error says only "could not be pushed" —
// which is exactly the state four real drafts on site 1 sat in for three days.
describe('persisted GitHub failures carry a correlation ref', () => {
  // logInternal caps a STORM of identical errors (lib/errors.js) with
  // process-wide state. These cases deliberately repeat the same failure, so
  // each one starts with a clean window — otherwise the "distinct refs" test
  // below would be the 4th identical failure and hit the cap.
  beforeEach(() => __resetInternalErrorDedupe());

  const cases = [
    ['pushDraftBranch', () => pushDraftBranch(site, draft, [{ path: 'a.njk', content: 'x' }], 'main')],
    ['openPrForBranch', () => openPrForBranch(site, draft, draft.branch_name)],
    ['openRollbackPr', () => openRollbackPr(site, draft, { filePath: 'a.njk', content: 'x' })],
  ];

  for (const [name, run] of cases) {
    test(`${name} returns a ref alongside the sanitized message`, async () => {
      const result = await run();

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'github-error');
      assert.match(result.error, /\(ref: [0-9a-f]+\)$/, 'the log correlation id must survive into the persisted error');
    });

    test(`${name} still redacts the underlying error`, async () => {
      const result = await run();

      // The raw error carried a token and an HTTP status. Neither may reach a
      // string that gets stored on the draft and rendered to a customer.
      assert.doesNotMatch(result.error, /ghp_SECRET/);
      // the correlation ref is random hex and can contain "401" by chance (it did, 2026-11-26): check the message with the ref removed
      assert.doesNotMatch(result.error.replace(/\(ref: [0-9a-f]+\)/, ''), /401/);
      assert.match(result.error, /our team has been notified/);
    });
  }

  test('two failures get distinct refs, so they can be told apart in the logs', async () => {
    const a = await pushDraftBranch(site, draft, [{ path: 'a.njk', content: 'x' }], 'main');
    const b = await pushDraftBranch(site, draft, [{ path: 'b.njk', content: 'y' }], 'main');
    const refOf = (s) => s.error.match(/\(ref: ([0-9a-f]+)\)/)[1];

    assert.notEqual(refOf(a), refOf(b));
  });
});

describe('family-write marker on same-day _data batches', () => {
  test('a second draft touching an already-changed _data file gets the marker', async () => {
    let captured;
    defaults.getBranchSha = async () => 'sha123';
    defaults.createBranch = async () => ({});
    defaults.commitFilesAtomic = async (site, branch, files, message) => { captured = message; return { sha: 'new' }; };
    // base branch still has the old record; today's batch branch already
    // carries an earlier draft's edit to the same shared _data file.
    defaults.getFileContent = async (site, path, ref) => (
      ref === 'main' ? { content: 'old', sha: 'a' } : { content: 'new', sha: 'b' }
    );

    try {
      const result = await pushDraftBranch(
        site, draft,
        [{ path: 'src/_data/comparisons.js', content: 'x' }],
        { branchName: 'action-center/batch-1-2026-08-16', exists: true },
      );

      assert.equal(result.ok, true);
      assert.match(captured, /\[family-write\]$/);
    } finally {
      defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
      defaults.createBranch = async () => { throw new Error('Bad credentials (401)'); };
      defaults.commitFilesAtomic = async () => { throw new Error('Bad credentials (401)'); };
      defaults.getFileContent = async () => null;
    }
  });

  test('the first draft of the day on a fresh branch gets no marker', async () => {
    let captured;
    defaults.getBranchSha = async () => 'sha123';
    defaults.createBranch = async () => ({});
    defaults.commitFilesAtomic = async (site, branch, files, message) => { captured = message; return { sha: 'new' }; };
    // The section-preservation gate reads the base file (null: a new file); nothing may read a batch branch that does not exist yet.
    defaults.getFileContent = async (s, p, ref) => { if (ref === 'main') return null; throw new Error('should not be called when target.exists is false'); };

    try {
      const result = await pushDraftBranch(
        site, draft,
        [{ path: 'src/_data/comparisons.js', content: 'x' }],
        { branchName: 'action-center/batch-1-2026-08-16', exists: false },
      );

      assert.equal(result.ok, true);
      assert.doesNotMatch(captured, /\[family-write\]/);
    } finally {
      defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
      defaults.createBranch = async () => { throw new Error('Bad credentials (401)'); };
      defaults.commitFilesAtomic = async () => { throw new Error('Bad credentials (401)'); };
      defaults.getFileContent = async () => null;
    }
  });

  test('a global-by-design draft (analytics-install) gets the marker on its own, even as the day\'s first commit', async () => {
    let captured;
    defaults.getBranchSha = async () => 'sha123';
    defaults.createBranch = async () => ({});
    defaults.commitFilesAtomic = async (site, branch, files, message) => { captured = message; return { sha: 'new' }; };
    defaults.getFileContent = async (s, p, ref) => { if (ref === 'main') return null; throw new Error('should not be consulted — global-by-design short-circuits the _data diff check'); };

    try {
      const result = await pushDraftBranch(
        site, { ...draft, action_type: 'analytics-install' },
        [{ path: 'src/_includes/layouts/base.njk', content: 'x' }],
        { branchName: 'action-center/batch-1-2026-08-16', exists: false },
      );

      assert.equal(result.ok, true);
      assert.match(captured, /\[family-write\]$/);
    } finally {
      defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
      defaults.createBranch = async () => { throw new Error('Bad credentials (401)'); };
      defaults.commitFilesAtomic = async () => { throw new Error('Bad credentials (401)'); };
      defaults.getFileContent = async () => null;
    }
  });
});

// Regression coverage for the PR #87 incident (zunkireelabs-web,
// 2026-09-08): getOrInitBatchBranch's sync with main came back 201 (no
// reported git conflict), yet left a duplicated `title:` line in the synced
// file — invalid YAML that broke CI. A "clean" mergeBranchFromBase result
// must not be trusted blindly; getOrInitBatchBranch now scans the files the
// sync actually touched for marker corruption before reporting success.
describe('getOrInitBatchBranch — post-sync marker corruption check', () => {
  function resetDefaults() {
    defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
    defaults.mergeBranchFromBase = async () => ({ ok: true, conflicted: false, synced: false });
    defaults.compareCommits = async () => ({ files: [] });
    defaults.getFileContent = async () => null;
  }

  test('a branch that does not exist yet is reported as not existing, no sync attempted', async () => {
    defaults.getBranchSha = async () => { const e = new Error('Not Found (404)'); throw e; };
    let called = false;
    defaults.mergeBranchFromBase = async () => { called = true; return { ok: true, synced: false }; };

    try {
      const info = await getOrInitBatchBranch(site);
      assert.equal(info.exists, false);
      assert.equal(info.conflicted, false);
      assert.equal(called, false);
    } finally {
      resetDefaults();
    }
  });

  test('a real git conflict (409) is reported conflicted, no corruption check attempted', async () => {
    defaults.getBranchSha = async () => 'batch-sha';
    defaults.mergeBranchFromBase = async () => ({ ok: false, conflicted: true });
    let compareCalled = false;
    defaults.compareCommits = async () => { compareCalled = true; return { files: [] }; };

    try {
      const info = await getOrInitBatchBranch(site);
      assert.equal(info.conflicted, true);
      assert.equal(info.corrupted, undefined);
      assert.equal(compareCalled, false);
    } finally {
      resetDefaults();
    }
  });

  test('nothing to sync (204) is reported clean without touching compareCommits', async () => {
    defaults.getBranchSha = async () => 'batch-sha';
    defaults.mergeBranchFromBase = async () => ({ ok: true, conflicted: false, synced: false });
    let compareCalled = false;
    defaults.compareCommits = async () => { compareCalled = true; return { files: [] }; };

    try {
      const info = await getOrInitBatchBranch(site);
      assert.equal(info.conflicted, false);
      assert.equal(compareCalled, false);
    } finally {
      resetDefaults();
    }
  });

  test('a clean (201) sync that leaves no duplicated marker is reported clean', async () => {
    defaults.getBranchSha = async () => 'before-sha';
    defaults.mergeBranchFromBase = async () => ({ ok: true, conflicted: false, synced: true, sha: 'after-sha' });
    defaults.compareCommits = async (s, base, head) => {
      assert.equal(base, 'before-sha');
      assert.equal(head, 'after-sha');
      return { files: ['src/pages/resources/ai-search-playbook.njk'] };
    };
    defaults.getFileContent = async () => ({ content: 'title: "Hello" # SEOAI:TITLE\n', sha: 'x' });

    try {
      const info = await getOrInitBatchBranch(site);
      assert.equal(info.conflicted, false);
      assert.equal(info.corrupted, undefined);
    } finally {
      resetDefaults();
    }
  });

  test('a clean (201) sync that duplicates a LINE marker is reported conflicted+corrupted — the actual PR #87 shape', async () => {
    const path = 'src/pages/resources/ai-search-playbook.njk';
    defaults.getBranchSha = async () => 'before-sha';
    defaults.mergeBranchFromBase = async () => ({ ok: true, conflicted: false, synced: true, sha: 'after-sha' });
    defaults.compareCommits = async () => ({ files: [path, 'unrelated/page.njk'] });
    defaults.getFileContent = async (s, p) => (
      p === path
        ? { content: 'title: "A" # SEOAI:TITLE\ntitle: "B" # SEOAI:TITLE\n', sha: 'x' }
        : { content: 'title: "fine" # SEOAI:TITLE\n', sha: 'y' }
    );

    try {
      const info = await getOrInitBatchBranch(site);
      assert.equal(info.conflicted, true);
      assert.equal(info.corrupted, true);
      assert.equal(info.corruptedFiles.length, 1);
      assert.equal(info.corruptedFiles[0].path, path);
      assert.deepEqual(info.corruptedFiles[0].markers, ['TITLE']);

      const err = batchBranchConflictError(site, info);
      assert.equal(err.ok, false);
      assert.match(err.error, new RegExp(path.replace(/\//g, '\\/')));
      assert.match(err.error, /TITLE/);
    } finally {
      resetDefaults();
    }
  });

  test('a failure inside the corruption check itself never blocks an otherwise-clean sync', async () => {
    defaults.getBranchSha = async () => 'before-sha';
    defaults.mergeBranchFromBase = async () => ({ ok: true, conflicted: false, synced: true, sha: 'after-sha' });
    defaults.compareCommits = async () => { throw new Error('transient GitHub 5xx'); };

    try {
      const info = await getOrInitBatchBranch(site);
      assert.equal(info.conflicted, false);
    } finally {
      resetDefaults();
    }
  });
});

// Regression coverage for the actual Action Center batching feature:
// up to 60 recommendations in one run used to mean up to 60 separate GitHub
// pushes (each its own Vercel preview build) AND 60 separate commits on the
// same branch/PR. beginBatchPush/endBatchPush stage every item's files/
// message in memory and build exactly ONE commit + ONE ref move at the end
// of the run.
describe('beginBatchPush / endBatchPush', () => {
  const batchBranch = 'action-center/batch-1-2026-08-30';

  function stubCommitAndRef() {
    const commits = []; // {parentSha, files, message, treeBaseSha}
    const refUpdates = []; // {branch, sha, forced}
    let nextSha = 1;
    defaults.getBranchSha = async () => 'main-tip-sha';
    defaults.createBranch = async () => ({});
    defaults.createCommitObject = async (site, parentSha, files, message, opts = {}) => {
      commits.push({ parentSha, files, message, treeBaseSha: opts.treeBaseSha });
      return `commit-sha-${nextSha++}`;
    };
    defaults.updateRef = async (site, branch, sha, opts = {}) => { refUpdates.push({ branch, sha, forced: opts.force ?? false }); };
    return { commits, refUpdates };
  }

  function resetDefaults() {
    defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
    defaults.createBranch = async () => { throw new Error('Bad credentials (401)'); };
    defaults.commitFilesAtomic = async () => { throw new Error('Bad credentials (401)'); };
    defaults.createCommitObject = async () => { throw new Error('Bad credentials (401)'); };
    defaults.updateRef = async () => { throw new Error('Bad credentials (401)'); };
    defaults.getFileContent = async () => null;
    defaults.listOpenPullRequestsForBranch = async () => [];
    defaults.getCommitMessage = async () => { throw new Error('Bad credentials (401)'); };
  }

  test('two pushes in one batch stage locally, create no commit, and move the ref exactly once at endBatchPush', async () => {
    const { commits, refUpdates } = stubCommitAndRef();
    try {
      beginBatchPush(site, batchBranch);
      const r1 = await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      const r2 = await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });

      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(refUpdates.length, 0, 'no ref move must happen until endBatchPush');
      assert.equal(commits.length, 0, 'no commit must be created until endBatchPush builds the single batch commit');

      const finalized = await endBatchPush(site, batchBranch);
      assert.deepEqual(finalized, { ok: true, pushed: 2 });
      assert.equal(commits.length, 1, 'exactly ONE commit for the whole batch');
      assert.equal(commits[0].parentSha, 'main-tip-sha', 'the single commit chains off the real branch tip');
      assert.deepEqual(commits[0].files.map((f) => f.path).sort(), ['a.njk', 'b.njk'], 'both drafts\' files land in the one commit');
      assert.match(commits[0].message, /draft #1/, 'the single commit subject still references draft #1');
      assert.match(commits[0].message, /draft #2/, 'the single commit subject still references draft #2');
      assert.doesNotMatch(commits[0].message, /\n/, 'the subject must stay one line — batch-pr-recovery matches against the first line only');
      assert.deepEqual(refUpdates, [{ branch: batchBranch, sha: 'commit-sha-1', forced: false }], 'exactly ONE ref move, pointing at the one batch commit, not forced (first commit of the day)');
    } finally {
      resetDefaults();
    }
  });

  test('a staged file whose live version changed while it waited is dropped, with its commit entry; the rest ship', async () => {
    const { commits } = stubCommitAndRef();
    let live = 'as staged from';
    defaults.getFileContent = async (s, path) => ({ content: path === 'a.njk' ? live : 'same' });
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      live = 'fixed by a person';
      assert.deepEqual(await endBatchPush(site, batchBranch), { ok: true, pushed: 1 });
      assert.deepEqual(commits[0].files.map((f) => f.path), ['b.njk']);
      assert.doesNotMatch(commits[0].message, /draft #1/);
    } finally {
      resetDefaults();
    }
  });

  test('endBatchPush with nothing queued is a no-op — never calls updateRef', async () => {
    const { refUpdates } = stubCommitAndRef();
    try {
      beginBatchPush(site, batchBranch);
      const finalized = await endBatchPush(site, batchBranch);
      assert.deepEqual(finalized, { ok: true, pushed: 0 });
      assert.equal(refUpdates.length, 0);
    } finally {
      resetDefaults();
    }
  });

  test('endBatchPush without a matching beginBatchPush is also a safe no-op', async () => {
    const finalized = await endBatchPush(site, 'never-begun-branch');
    assert.deepEqual(finalized, { ok: true, pushed: 0 });
  });

  test('a failed ref update surfaces as a persisted, ref-carrying failure — same shape as every other GitHub failure here', async () => {
    stubCommitAndRef();
    defaults.updateRef = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });

      const finalized = await endBatchPush(site, batchBranch);
      assert.equal(finalized.ok, false);
      assert.doesNotMatch(finalized.error, /ghp_SECRET/);
      assert.match(finalized.error, /\(ref: [0-9a-f]+\)$/);
    } finally {
      resetDefaults();
    }
  });

  test('endBatchPush clears state — a later push for the same branch is NOT deferred anymore', async () => {
    const { refUpdates } = stubCommitAndRef();
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch);
      assert.equal(refUpdates.length, 1);

      // No beginBatchPush this time — pushDraftBranch must fall back to its
      // original immediate commitFilesAtomic path.
      let immediateCalled = false;
      defaults.commitFilesAtomic = async () => { immediateCalled = true; return { sha: 'x' }; };
      const result = await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'c.njk', content: 'z' }], { branchName: batchBranch, exists: true });

      assert.equal(result.ok, true);
      assert.equal(immediateCalled, true, 'must push immediately once no batch is active for this branch');
    } finally {
      resetDefaults();
    }
  });

  test('beginBatchPush is idempotent — a re-entrant call does not reset an in-progress batch', async () => {
    const { commits, refUpdates } = stubCommitAndRef();
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      beginBatchPush(site, batchBranch); // re-entrant — must be a no-op
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });

      const finalized = await endBatchPush(site, batchBranch);
      assert.equal(finalized.pushed, 2);
      assert.equal(commits.length, 1, 'the re-entrant begin did not split the batch into two commits');
      assert.equal(commits[0].parentSha, 'main-tip-sha', 'the re-entrant begin did not reset the base sha away from the real branch tip');
      assert.equal(refUpdates.length, 1);
    } finally {
      resetDefaults();
    }
  });
});

// The gap ACROSS separate same-day runs: beginBatchPush/endBatchPush above
// already guarantee ONE commit WITHIN a single run, but a SECOND, separate
// invocation later the same day (a different cron pass, a human's own
// "Execute Safe Fixes"/"bulk approve" click) used to stack its own commit on
// top instead of joining the day's one commit. This block covers
// endBatchPush's squash: it must still end up as exactly one commit per day.
describe('endBatchPush — same-day squash (one commit per day, across separate runs)', () => {
  const batchBranch = 'action-center/batch-1-2026-09-29';
  const BASE_TIP = 'main-base-sha'; // the site's real default-branch tip, unmoved all day
  const EARLIER_TODAY_SHA = 'earlier-today-commit-sha'; // today's FIRST run already committed and moved the branch here

  function resetDefaults() {
    defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
    defaults.createBranch = async () => { throw new Error('Bad credentials (401)'); };
    defaults.createCommitObject = async () => { throw new Error('Bad credentials (401)'); };
    defaults.updateRef = async () => { throw new Error('Bad credentials (401)'); };
    defaults.listOpenPullRequestsForBranch = async () => [];
    defaults.pullRequestHasHumanActivity = async () => false;
    defaults.listCommitSubjectsAheadOfBase = async () => null;
    defaults.getCommitMessage = async () => { throw new Error('Bad credentials (401)'); };
  }

  // branchTip: what the batch branch's own ref currently points at (as seen
  // by pushDraftBranch's first-write read, i.e. state.baseSha) — distinct
  // from BASE_TIP so the squash path's "is there anything to squash" check
  // (trueBase vs currentTipSha) has something real to compare.
  function stubSecondRun({ branchTip, openPrs = [], priorMessage = null, priorMessageOk = true }) {
    const commits = [];
    const refUpdates = [];
    let nextSha = 1;
    defaults.getBranchSha = async (site, branch) => (branch === batchBranch ? branchTip : BASE_TIP);
    defaults.createBranch = async () => ({});
    defaults.createCommitObject = async (site, parentSha, files, message, opts = {}) => {
      commits.push({ parentSha, files, message, treeBaseSha: opts.treeBaseSha });
      return `squashed-commit-sha-${nextSha++}`;
    };
    defaults.updateRef = async (site, branch, sha, opts = {}) => { refUpdates.push({ branch, sha, forced: opts.force ?? false }); };
    defaults.listOpenPullRequestsForBranch = async () => openPrs;
    defaults.getCommitMessage = async () => {
      if (!priorMessageOk) throw new Error('network error reading prior commit');
      return priorMessage;
    };
    return { commits, refUpdates };
  }

  test('a second same-day run with no PR open yet squashes into ONE commit off the real pre-today base', async () => {
    const { commits, refUpdates } = stubSecondRun({
      branchTip: EARLIER_TODAY_SHA,
      openPrs: [],
      priorMessage: 'Action Center: batch — draft #1 (schema)',
    });
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      const finalized = await endBatchPush(site, batchBranch);

      assert.deepEqual(finalized, { ok: true, pushed: 1 });
      assert.equal(commits.length, 1);
      assert.equal(commits[0].parentSha, BASE_TIP, 'the squashed commit\'s parent skips past today\'s earlier commit, straight to the real pre-today base');
      assert.equal(commits[0].treeBaseSha, EARLIER_TODAY_SHA, 'the tree still builds on everything already on the branch, so earlier-today\'s files are not lost');
      assert.match(commits[0].message, /draft #1 \(schema\)/, 'the earlier run\'s real entry is preserved, not discarded');
      assert.match(commits[0].message, /draft #2/, 'this run\'s new entry is included too');
      assert.deepEqual(refUpdates, [{ branch: batchBranch, sha: 'squashed-commit-sha-1', forced: true }], 'a non-fast-forward update is required since the new commit is not a descendant of the one it replaces');
    } finally {
      resetDefaults();
    }
  });

  const runSecond = async (setup) => {
    const out = stubSecondRun({ branchTip: EARLIER_TODAY_SHA, openPrs: [{ number: 42 }], priorMessage: 'Action Center: batch — draft #1 (schema)' });
    setup?.();
    beginBatchPush(site, batchBranch);
    await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
    await endBatchPush(site, batchBranch);
    return out;
  };

  test('a PR is open but nobody has touched it: still ONE commit (squashed), so the client never sees a trail of commits', async () => {
    try {
      const { commits, refUpdates } = await runSecond();
      assert.equal(commits.length, 1);
      assert.equal(commits[0].parentSha, BASE_TIP, 'parent is the real pre-today base: the earlier commit is replaced, not stacked on');
      assert.match(commits[0].message, /draft #1/); assert.match(commits[0].message, /draft #2/);
      assert.equal(refUpdates[0].forced, true);
    } finally { resetDefaults(); }
  });

  test('a PR a person has reviewed or commented on is never rewritten: stacks normally', async () => {
    try {
      const { commits, refUpdates } = await runSecond(() => { defaults.pullRequestHasHumanActivity = async () => true; });
      assert.equal(commits[0].parentSha, EARLIER_TODAY_SHA, 'stacks on top: their review comments stay attached to the commit they were made on');
      assert.equal(refUpdates[0].forced, false);
      assert.doesNotMatch(commits[0].message, /draft #1/);
    } finally { resetDefaults(); }
  });

  test('not being able to check the PR for activity counts as touched (never rewrite on doubt)', async () => {
    try {
      const { commits } = await runSecond(() => { defaults.pullRequestHasHumanActivity = async () => { throw new Error('API down'); }; });
      assert.equal(commits[0].parentSha, EARLIER_TODAY_SHA);
    } finally { resetDefaults(); }
  });

  test('a branch that already holds several of our commits folds them ALL into the one, keeping every draft reference', async () => {
    try {
      const { commits } = await runSecond(() => {
        defaults.listCommitSubjectsAheadOfBase = async () => ['Action Center: batch — draft #1 (schema)', 'Action Center: batch — draft #5; draft #6', 'Action Center: batch — draft #7'];
      });
      assert.equal(commits.length, 1);
      for (const n of [1, 2, 5, 6, 7]) assert.match(commits[0].message, new RegExp(`draft #${n}\\b`));
    } finally { resetDefaults(); }
  });

  test('a commit that is not ours in the stack is never absorbed', async () => {
    try {
      const { commits, refUpdates } = await runSecond(() => {
        defaults.listCommitSubjectsAheadOfBase = async () => ['Action Center: batch — draft #1', 'Fix typo by a person'];
      });
      assert.equal(commits[0].parentSha, EARLIER_TODAY_SHA);
      assert.equal(refUpdates[0].forced, false);
    } finally { resetDefaults(); }
  });

  test('could not determine whether a PR is open: refuses to guess, stacks normally', async () => {
    const { commits } = stubSecondRun({ branchTip: EARLIER_TODAY_SHA, priorMessage: 'Action Center: batch — draft #1' });
    defaults.listOpenPullRequestsForBranch = async () => { throw new Error('GitHub API unreachable'); };
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch);

      assert.equal(commits[0].parentSha, EARLIER_TODAY_SHA, 'unknown PR status is treated the same as "a PR might be open" — never squash on a guess');
    } finally {
      resetDefaults();
    }
  });

  test('the existing tip commit is not one of ours (no recognizable prefix): refuses to guess, stacks normally', async () => {
    const { commits } = stubSecondRun({
      branchTip: EARLIER_TODAY_SHA, openPrs: [],
      priorMessage: 'Manual hotfix pushed directly by a human',
    });
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch);

      assert.equal(commits[0].parentSha, EARLIER_TODAY_SHA, 'never absorbs or discards a commit this app did not write itself');
    } finally {
      resetDefaults();
    }
  });

  test('could not read the prior commit\'s message at all: refuses to guess, stacks normally', async () => {
    const { commits } = stubSecondRun({ branchTip: EARLIER_TODAY_SHA, openPrs: [], priorMessageOk: false });
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch);

      assert.equal(commits[0].parentSha, EARLIER_TODAY_SHA);
    } finally {
      resetDefaults();
    }
  });

  test('the branch tip already equals the real base (first commit of the day): no squash logic even attempted', async () => {
    const { commits } = stubSecondRun({ branchTip: BASE_TIP, openPrs: [] });
    let prCheckCalled = false;
    defaults.listOpenPullRequestsForBranch = async () => { prCheckCalled = true; return []; };
    try {
      beginBatchPush(site, batchBranch);
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch);

      assert.equal(commits[0].parentSha, BASE_TIP);
      assert.equal(prCheckCalled, false, 'nothing to squash — never even asks whether a PR is open');
    } finally {
      resetDefaults();
    }
  });
});

describe('batchBranchName', () => {
  test('is keyed per site and per day, so one tenant-day means one branch', () => {
    const d = new Date('2026-08-13T09:00:00Z');
    assert.equal(batchBranchName({ id: 1 }, d), 'action-center/batch-1-2026-08-13');
    assert.equal(batchBranchName({ id: 7 }, d), 'action-center/batch-7-2026-08-13');
  });

  test('rolls to a new branch on the next day', () => {
    assert.notEqual(
      batchBranchName({ id: 1 }, new Date('2026-08-13T23:59:00Z')),
      batchBranchName({ id: 1 }, new Date('2026-08-14T00:01:00Z')),
    );
  });

  // The whole point of using the site's own timezone: the morning run and the
  // catch-up guard a few hours later are the SAME local day and the same
  // budget day, so they must land on the same branch and therefore the same
  // PR. Under the previous UTC slice these two instants produced different
  // names and a second PR for one day's work.
  test('a site-local day is one branch even when it straddles UTC midnight', () => {
    const site = { id: 1, timezone: 'Asia/Kolkata' };
    const morningRun = new Date('2026-08-13T01:30:00Z');   // 07:00 IST, 13 Aug
    const catchupRun = new Date('2026-08-13T05:35:00Z');   // 11:05 IST, still 13 Aug
    assert.equal(batchBranchName(site, morningRun), 'action-center/batch-1-2026-08-13');
    assert.equal(batchBranchName(site, catchupRun), batchBranchName(site, morningRun));
  });

  test('rolls over on the SITE local day boundary, not the UTC one', () => {
    const site = { id: 1, timezone: 'Asia/Kolkata' };
    // 2026-08-13T19:00Z is already 14 Aug 00:30 IST — a new local day.
    assert.equal(batchBranchName(site, new Date('2026-08-13T19:00:00Z')), 'action-center/batch-1-2026-08-14');
    // ...while 18:00Z is still 23:30 IST on the 13th.
    assert.equal(batchBranchName(site, new Date('2026-08-13T18:00:00Z')), 'action-center/batch-1-2026-08-13');
  });

  test('falls back to UTC for a site with no timezone set', () => {
    assert.equal(batchBranchName({ id: 3 }, new Date('2026-08-13T23:00:00Z')), 'action-center/batch-3-2026-08-13');
  });
});

// H2 — the final page design-integrity gate sits in pushDraftBranch, the ONE function every
// implementer funnels through. Exercised here for every action type that writes into an
// existing page's markup, through the real pushDraftBranch.
describe('page design-integrity gate in pushDraftBranch — every markup-writing path', () => {
  const BASE = '<main><section class="post-wrap prose"><h2 class="post-h2">Old</h2><p>Body</p></section></main>';
  const OFF_DESIGN = BASE.replace('</main>', '<section class="bg-fuchsia-600 brand-new-hero" style="color:#f0f"><h2>New</h2></section></main>');
  const ON_DESIGN = BASE.replace('</main>', '<section class="post-wrap prose"><h2 class="post-h2">New</h2><p>More</p></section></main>');
  const MARKUP_WRITERS = ['faq', 'qa-content', 'expand-content', 'internal-links', 'refresh-content', 'breadcrumbs', 'blog-image',
    'content-integrity-repair', 'alt-text', 'broken-link-fix', 'duplicate-id-fix', 'schema-repair', 'schema', 'meta-title', 'canonical',
    'open-graph', 'analytics-install', 'html-lang', 'viewport', 'content-repair', 'template-capability-repair'];
  let commits;
  const withHappyGithub = async (fn) => {
    const saved = { ...defaults };
    commits = [];
    defaults.getFileContent = async () => ({ content: BASE, sha: 's' });
    defaults.getBranchSha = async () => 'sha';
    defaults.createBranch = async () => ({});
    defaults.commitFilesAtomic = async (s, b, files) => { commits.push(files.map((f) => f.path)); return { sha: 'c' }; };
    try { return await fn(); } finally { Object.assign(defaults, saved); delete process.env.PAGE_DESIGN_INTEGRITY; }
  };
  const target = { branchName: 'action-center/batch-x', exists: false };

  for (const actionType of MARKUP_WRITERS) {
    test(`${actionType}: an edit that adds classes/styles the page never had is held, and nothing is committed`, () => withHappyGithub(async () => {
      const r = await pushDraftBranch(site, { id: 9, action_type: actionType, content: {} }, [{ path: 'src/page.njk', content: OFF_DESIGN }], target);
      assert.equal(r.ok, false, `${actionType} bypassed the gate`);
      assert.equal(r.reason, 'page-design-integrity-failed');
      assert.deepEqual(commits, []);
    }));
  }

  test('an edit that reuses the page\'s own design passes and is committed', () => withHappyGithub(async () => {
    const r = await pushDraftBranch(site, { id: 9, action_type: 'faq', content: {} }, [{ path: 'src/page.njk', content: ON_DESIGN }], target);
    assert.equal(r.ok, true); assert.equal(commits.length, 1);
  }));

  test('net-new files and non-markup files are not judged by this gate (documented scope)', () => withHappyGithub(async () => {
    defaults.getFileContent = async () => null; // brand-new file: no before-state
    assert.equal((await pushDraftBranch(site, { id: 9, action_type: 'landing-page', content: {} }, [{ path: 'src/new-page.njk', content: OFF_DESIGN }], target)).ok, true);
    defaults.getFileContent = async () => ({ content: 'User-agent: *' });
    assert.equal((await pushDraftBranch(site, { id: 9, action_type: 'robots-fix', content: {} }, [{ path: 'robots.txt', content: 'User-agent: *\nDisallow: /x <div class="q">' }], target)).ok, true);
  }));

  test('PAGE_DESIGN_INTEGRITY=log lets the edit through; =off skips; anything else enforces', () => withHappyGithub(async () => {
    process.env.PAGE_DESIGN_INTEGRITY = 'log';
    assert.equal((await pushDraftBranch(site, { id: 9, action_type: 'faq', content: {} }, [{ path: 'p.njk', content: OFF_DESIGN }], target)).ok, true);
    process.env.PAGE_DESIGN_INTEGRITY = 'off';
    assert.equal((await pushDraftBranch(site, { id: 9, action_type: 'faq', content: {} }, [{ path: 'p.njk', content: OFF_DESIGN }], target)).ok, true);
    process.env.PAGE_DESIGN_INTEGRITY = 'nonsense';
    assert.equal((await pushDraftBranch(site, { id: 9, action_type: 'faq', content: {} }, [{ path: 'p.njk', content: OFF_DESIGN }], target)).ok, false);
  }));
});

// superrank-web PR #15: a post whose front matter names a key twice does not build ("duplicated mapping key").
describe('pushDraftBranch refuses a duplicated front-matter key', () => {
  test('nothing is written to GitHub, and the reason names the file and the key', async () => {
    let wrote = false;
    defaults.commitFilesAtomic = async () => { wrote = true; return { sha: 'new' }; };
    defaults.getBranchSha = async () => 'sha123';
    try {
      const result = await pushDraftBranch(
        site, draft,
        [{ path: 'src/content/blog/post.md', content: '---\ntitle: "A"\ndescription: "B"\ntitle: "C"\n---\n\nBody\n' }],
        { branchName: 'action-center/batch-1-2026-11-23', exists: true },
      );
      assert.equal(result.ok, false);
      assert.equal(result.reason, 'front-matter-duplicate-key');
      assert.match(result.error, /src\/content\/blog\/post\.md \(title\)/);
      assert.equal(wrote, false);
    } finally {
      defaults.commitFilesAtomic = async () => { throw new Error('Bad credentials (401)'); };
      defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
    }
  });
});

// MOBILISE, 2026-11-23: PR 12 was cut from main and opened into staging. main had been reset to the original site by PR 11, so the PR deleted 93 files
// (25 blog posts, /locations/, /compare/) from staging. A daily batch only adds and edits files, so a deletion into a stage branch means the branches
// diverged, and the PR is refused before it exists.
describe('openPrForBranch refuses a batch that would delete files from the stage branch', () => {
  const stageSite = { ...site, pr_target_branch: 'staging' };
  const heavy = { id: 7, action_type: 'cookie-policy', branch_name: 'action-center/batch-8874-2026-11-21', content: {} };
  const reset = () => {
    defaults.compareCommits = async () => ({ files: [], removed: [] });
    defaults.listOpenPullRequestsForBranch = async () => [];
    defaults.openPullRequest = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
  };
  beforeEach(reset);

  test('a PR into staging whose diff deletes files is not opened, and the reason names them', async () => {
    let opened = false;
    defaults.compareCommits = async (_s, base, head) => ({ files: ['src/blog/a/index.njk', 'src/compare/index.njk', 'x.njk'], removed: ['src/blog/a/index.njk', 'src/compare/index.njk'], _args: [base, head] });
    defaults.openPullRequest = async () => { opened = true; return { number: 12, url: 'u' }; };
    const r = await openPrForBranch(stageSite, heavy, heavy.branch_name);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'batch-would-delete-from-stage');
    assert.match(r.error, /into "staging" would delete 2 files/);
    assert.match(r.error, /src\/blog\/a\/index\.njk/);
    assert.match(r.error, /"staging" holds work "main" does not/);
    assert.equal(opened, false);
  });

  test('the same batch with no deletions opens normally, against the stage branch', async () => {
    let base = null;
    defaults.openPullRequest = async (_s, o) => { base = o.base; return { number: 13, url: 'u13' }; };
    const r = await openPrForBranch(stageSite, heavy, heavy.branch_name);
    assert.equal(r.ok, true);
    assert.equal(base, 'staging');
  });

  test('a compare that fails (GitHub trouble) does not block the batch', async () => {
    defaults.compareCommits = async () => { throw new Error('502'); };
    defaults.openPullRequest = async () => ({ number: 14, url: 'u14' });
    assert.equal((await openPrForBranch(stageSite, heavy, heavy.branch_name)).ok, true);
  });

  test('a site with no stage branch is not compared at all', async () => {
    let compared = false;
    defaults.compareCommits = async () => { compared = true; return { files: [], removed: ['x'] }; };
    defaults.openPullRequest = async () => ({ number: 15, url: 'u15' });
    assert.equal((await openPrForBranch(site, heavy, heavy.branch_name)).ok, true);
    assert.equal(compared, false);
  });
});

// The stale-batch guard (lib/stale-batch-guard.js) brings main into an OLDER open batch branch with the same operation today's branch gets.
describe('syncBranchWithBase — any batch branch, not only today\'s', () => {
  const reset = () => {
    defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
    defaults.mergeBranchFromBase = async () => ({ ok: true, conflicted: false, synced: false });
    defaults.compareCommits = async () => ({ files: [] });
    defaults.getFileContent = async () => null;
  };

  test('merges the default branch INTO the named branch and reports the new merge commit', async () => {
    let merged;
    defaults.getBranchSha = async () => 'before-sha';
    defaults.mergeBranchFromBase = async (_s, branch, base) => { merged = { branch, base }; return { ok: true, conflicted: false, synced: true, sha: 'after-sha' }; };
    try {
      const r = await syncBranchWithBase(site, 'action-center/batch-1-2026-11-21');
      assert.deepEqual(merged, { branch: 'action-center/batch-1-2026-11-21', base: 'main' });
      assert.equal(r.synced, true); assert.equal(r.sha, 'after-sha'); assert.equal(r.conflicted, false);
    } finally { reset(); }
  });

  test('a branch already up to date is reported as not synced (no merge commit)', async () => {
    defaults.getBranchSha = async () => 'same';
    try { assert.equal((await syncBranchWithBase(site, 'action-center/batch-1-2026-11-21')).synced, undefined); } finally { reset(); }
  });

  test('a merge conflict is reported as conflicted and nothing is claimed as synced', async () => {
    defaults.getBranchSha = async () => 'before-sha';
    defaults.mergeBranchFromBase = async () => ({ ok: false, conflicted: true });
    try {
      const r = await syncBranchWithBase(site, 'action-center/batch-1-2026-11-21');
      assert.equal(r.conflicted, true); assert.equal(r.synced, undefined);
    } finally { reset(); }
  });

  test('a clean merge that duplicates a marker is held as corrupted, exactly as for today\'s branch', async () => {
    const path = 'src/pages/a.njk';
    defaults.getBranchSha = async () => 'before-sha';
    defaults.mergeBranchFromBase = async () => ({ ok: true, conflicted: false, synced: true, sha: 'after-sha' });
    defaults.compareCommits = async () => ({ files: [path] });
    defaults.getFileContent = async () => ({ content: 'title: "A" # SEOAI:TITLE\ntitle: "B" # SEOAI:TITLE\n', sha: 'x' });
    try {
      const r = await syncBranchWithBase(site, 'action-center/batch-1-2026-11-21');
      assert.equal(r.conflicted, true); assert.equal(r.corrupted, true);
    } finally { reset(); }
  });
});

// OVERWRITE PROTECTION wired into the one push funnel (lib/content-index/overwrite-guard.js). The read ledger is fed by getFileContent in the real client;
// here it is fed directly, and the file's CURRENT sha comes from the mocked getFileSha.
const { noteFileRead, clearReadLedger } = await import('../../lib/content-index/overwrite-guard.js');
describe('pushDraftBranch refuses to overwrite a file that changed after the item read it', () => {
  const target = { branchName: 'action-center/batch-1-2026-11-25', exists: true };
  const arrange = () => {
    const committed = [];
    defaults.getBranchSha = async () => 'sha123'; defaults.createBranch = async () => ({});
    defaults.commitFilesAtomic = async (s, b, files) => { committed.push(files.map((f) => f.path)); return { sha: 'new' }; };
    defaults.getFileSha = async () => 's2';           // main now has a different version
    clearReadLedger(); noteFileRead(site.id, 'main', 'src/faq.md', 's1'); // ...than the one this item read
    return committed;
  };
  const restore = () => {
    defaults.getBranchSha = async () => { throw new Error('Bad credentials (401) token=ghp_SECRET'); };
    defaults.createBranch = async () => { throw new Error('Bad credentials (401)'); };
    defaults.commitFilesAtomic = async () => { throw new Error('Bad credentials (401)'); };
    defaults.getFileSha = async () => null; clearReadLedger(); delete process.env.OVERWRITE_GUARD;
  };

  test('enforce: the push is refused as retryable, nothing is committed', async () => {
    const committed = arrange(); process.env.OVERWRITE_GUARD = 'enforce';
    try {
      const r = await pushDraftBranch(site, { ...draft, action_type: 'faq' }, [{ path: 'src/faq.md', content: 'x' }], target);
      assert.deepEqual([r.ok, r.reason, r.retryable], [false, 'file-changed-since-read', true]); assert.match(r.error, /Nothing was written/);
      assert.deepEqual(committed, []);
    } finally { restore(); }
  });
  test('log (the default): the same push goes through, so deploying the guard changes nothing by itself', async () => {
    const committed = arrange();
    const warn = console.warn; console.warn = () => {};
    try {
      const r = await pushDraftBranch(site, { ...draft, action_type: 'faq' }, [{ path: 'src/faq.md', content: 'x' }], target);
      assert.equal(r.ok, true); assert.deepEqual(committed, [['src/faq.md']]);
    } finally { console.warn = warn; restore(); }
  });
  test('enforce: an unchanged file is written; a brand-new page at a free path is written; a new blog onto an existing path is refused', async () => {
    const committed = arrange(); process.env.OVERWRITE_GUARD = 'enforce';
    try {
      defaults.getFileSha = async (_s, p) => (p === 'src/faq.md' ? 's1' : p === 'src/blog/taken.md' ? 'old' : null);
      assert.equal((await pushDraftBranch(site, { ...draft, action_type: 'faq' }, [{ path: 'src/faq.md', content: 'x' }], target)).ok, true);
      assert.equal((await pushDraftBranch(site, { ...draft, id: 43, action_type: 'blog-outline' }, [{ path: 'src/blog/new-post.md', content: 'x' }], target)).ok, true);
      const taken = await pushDraftBranch(site, { ...draft, id: 44, action_type: 'blog-outline' }, [{ path: 'src/blog/taken.md', content: 'x' }], target);
      assert.deepEqual([taken.ok, taken.reason, taken.retryable], [false, 'overwrite-blocked', false]);
      assert.deepEqual(committed, [['src/faq.md'], ['src/blog/new-post.md']]);
    } finally { restore(); }
  });
  test('off: the guard is skipped entirely', async () => {
    arrange(); process.env.OVERWRITE_GUARD = 'off'; let asked = false; defaults.getFileSha = async () => { asked = true; return 's2'; };
    try { assert.equal((await pushDraftBranch(site, { ...draft, action_type: 'faq' }, [{ path: 'src/faq.md', content: 'x' }], target)).ok, true); assert.equal(asked, false); } finally { restore(); }
  });
});


// THE DAY'S BATCH WAITS FOR 16:00 (owner, 2026-12-01): before the delivery time endBatchPush saves the staged files and pushes nothing; the next pass loads them back;
// the delivery pushes the ONE commit and clears them.
describe('held batch: save before 16:00, push at the delivery', () => {
  const batchBranch = 'action-center/batch-1-2026-12-01';
  const fakeStaging = () => {
    const rows = new Map();
    return {
      rows,
      loadStaged: async (id, b) => rows.get(`${id}:${b}`) || null,
      saveStaged: async (id, b, v) => { rows.set(`${id}:${b}`, JSON.parse(JSON.stringify(v))); },
      clearStaged: async (id, b) => { rows.delete(`${id}:${b}`); },
    };
  };
  function stub() {
    const commits = []; const refUpdates = [];
    defaults.getBranchSha = async () => 'main-tip-sha';
    defaults.createBranch = async () => ({});
    defaults.createCommitObject = async (st, parentSha, files, message) => { commits.push({ parentSha, files, message }); return `c${commits.length}`; };
    defaults.updateRef = async (st, branch, sha, opts = {}) => { refUpdates.push({ branch, sha, forced: opts.force ?? false }); };
    defaults.getFileContent = async () => null;
    defaults.listOpenPullRequestsForBranch = async () => [];
    return { commits, refUpdates };
  }
  const reset = () => {
    defaults.getBranchSha = async () => { throw new Error('Bad credentials (401)'); };
    defaults.createBranch = async () => { throw new Error('Bad credentials (401)'); };
    defaults.createCommitObject = async () => { throw new Error('Bad credentials (401)'); };
    defaults.updateRef = async () => { throw new Error('Bad credentials (401)'); };
    defaults.getFileContent = async () => null;
    defaults.listOpenPullRequestsForBranch = async () => [];
  };

  test('a held pass pushes nothing and saves what it staged', async () => {
    const { commits, refUpdates } = stub(); const staging = fakeStaging();
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      const r = await endBatchPush(site, batchBranch, { hold: true, staging });
      assert.deepEqual(r, { ok: true, pushed: 1, held: true });
      assert.equal(commits.length, 0); assert.equal(refUpdates.length, 0, 'no commit and no ref move before the delivery');
      assert.deepEqual(staging.rows.get(`${site.id}:${batchBranch}`).files.map(({ path, content }) => ({ path, content })), [{ path: 'a.njk', content: 'x' }]);
    } finally { reset(); }
  });

  test('each finished item is saved at once, so a restart mid-pass loses nothing; a failed push puts the saved batch back', async () => {
    stub(); const staging = fakeStaging(); const key = `${site.id}:${batchBranch}`;
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      assert.equal(await checkpointBatch(site, batchBranch, { staging }), true);
      assert.equal(staging.rows.get(key).entries.length, 1, 'saved before the pass ended');
      defaults.createCommitObject = async () => { throw new Error('boom'); };
      assert.equal((await endBatchPush(site, batchBranch, { hold: false, staging })).ok, false);
      assert.equal(staging.rows.has(key), false, 'the caller re-queues these drafts, so they are not also delivered from the saved batch');
    } finally { reset(); }
  });

  test('the next pass loads the saved files back, adds its own, and a later write to the same path replaces the earlier one', async () => {
    stub(); const staging = fakeStaging();
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch, { hold: true, staging });

      beginBatchPush(site, batchBranch);
      const resumed = await resumeStagedBatch(site, batchBranch, { staging });
      assert.equal(resumed.resumed, 1);
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'a.njk', content: 'x2' }, { path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      const r = await endBatchPush(site, batchBranch, { hold: true, staging });
      assert.equal(r.pushed, 2);
      const saved = staging.rows.get(`${site.id}:${batchBranch}`);
      assert.deepEqual(saved.files.map((f) => `${f.path}=${f.content}`).sort(), ['a.njk=x2', 'b.njk=y']);
      assert.equal(saved.entries.length, 2, 'one commit-message line per draft, from both passes');
    } finally { reset(); }
  });

  test('a held pass that staged nothing new leaves the saved row alone', async () => {
    stub(); const staging = fakeStaging();
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch, { hold: true, staging });
      let saves = 0; const orig = staging.saveStaged; staging.saveStaged = async (...a) => { saves++; return orig(...a); };
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      const r = await endBatchPush(site, batchBranch, { hold: true, staging });
      assert.equal(r.pushed, 0); assert.equal(saves, 0);
    } finally { reset(); }
  });

  test('the delivery pushes the saved files as ONE commit referencing every draft, then clears the row', async () => {
    const { commits, refUpdates } = stub(); const staging = fakeStaging();
    try {
      for (const [id, path] of [[1, 'a.njk'], [2, 'b.njk']]) {
        beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
        await pushDraftBranch(site, { ...draft, id }, [{ path, content: id }], { branchName: batchBranch, exists: true });
        await endBatchPush(site, batchBranch, { hold: true, staging });
      }
      assert.equal(commits.length, 0);
      const res = await flushStagedBatch(site, batchBranch, { staging });
      assert.deepEqual(res, { ok: true, pushed: 2 });
      assert.equal(commits.length, 1); assert.equal(refUpdates.length, 1);
      assert.deepEqual(commits[0].files.map((f) => f.path).sort(), ['a.njk', 'b.njk']);
      assert.match(commits[0].message, /draft #1/); assert.match(commits[0].message, /draft #2/);
      assert.equal(staging.rows.size, 0, 'the saved row is gone once it is on the branch');
    } finally { reset(); }
  });

  test('a failed delivery keeps the saved files for the next try', async () => {
    stub(); const staging = fakeStaging();
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch, { hold: true, staging });
      defaults.updateRef = async () => { throw new Error('GitHub is down'); };
      const res = await flushStagedBatch(site, batchBranch, { staging });
      assert.equal(res.ok, false);
      assert.equal(staging.rows.size, 1, 'nothing is dropped');
    } finally { reset(); }
  });

  test('a list saved from an older copy is added to the list as it is now, never written over it (Admizz PR #170: two live posts and three new ones lost)', async () => {
    const { commits } = stub(); const staging = fakeStaging();
    const post = (slug) => ({ slug, title: slug, _aiManaged: true });
    const list = (...s) => JSON.stringify(s.map(post), null, 2);
    const on = { main: list('old'), [batchBranch]: list('old') };
    defaults.getFileContent = async (s, path, ref) => (path === 'posts.json' && on[ref] ? { content: on[ref] } : null);
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'new/page.tsx', content: 'x' }, { path: 'posts.json', content: list('old', 'new'), adds: [{ kind: 'manifest', entry: post('new') }] }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch, { hold: true, staging });
      on.main = list('old', 'live-since'); on[batchBranch] = list('old', 'live-since', 'same-day');
      assert.deepEqual(await flushStagedBatch(site, batchBranch, { staging }), { ok: true, pushed: 1 });
      const pushed = JSON.parse(commits[0].files.find((f) => f.path === 'posts.json').content).map((x) => x.slug);
      assert.deepEqual(pushed, ['old', 'live-since', 'same-day', 'new']);
    } finally { reset(); }
  });

  test('a saved page that changed on the batch branch while it waited is not written over at delivery', async () => {
    const { commits } = stub(); const staging = fakeStaging();
    let onBranch = 'v1';
    defaults.getFileContent = async (s, path, ref) => (path === 'a.njk' ? { content: ref === batchBranch ? onBranch : 'v1' } : null);
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'v1 edited' }], { branchName: batchBranch, exists: true });
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch, { hold: true, staging });
      onBranch = 'v1 fixed by a person';
      assert.deepEqual(await flushStagedBatch(site, batchBranch, { staging }), { ok: true, pushed: 1 });
      assert.deepEqual(commits[0].files.map((f) => f.path), ['b.njk']);
      assert.doesNotMatch(commits[0].message, /draft #1\b/);
    } finally { reset(); }
  });

  test('nothing saved: the delivery is a no-op', async () => {
    stub();
    try { assert.deepEqual(await flushStagedBatch(site, batchBranch, { staging: fakeStaging() }), { ok: true, pushed: 0 }); } finally { reset(); }
  });

  test('after the delivery time a pass pushes at once, including files saved earlier, and clears the row', async () => {
    const { commits } = stub(); const staging = fakeStaging();
    try {
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 1 }, [{ path: 'a.njk', content: 'x' }], { branchName: batchBranch, exists: true });
      await endBatchPush(site, batchBranch, { hold: true, staging });
      beginBatchPush(site, batchBranch); await resumeStagedBatch(site, batchBranch, { staging });
      await pushDraftBranch(site, { ...draft, id: 2 }, [{ path: 'b.njk', content: 'y' }], { branchName: batchBranch, exists: true });
      const r = await endBatchPush(site, batchBranch, { hold: false, staging });
      assert.equal(r.pushed, 2); assert.equal(commits.length, 1);
      assert.deepEqual(commits[0].files.map((f) => f.path).sort(), ['a.njk', 'b.njk']);
      assert.equal(staging.rows.size, 0);
    } finally { reset(); }
  });
});

describe('openPrForBranch: callers arriving together open ONE pull request', () => {
  const batch = { id: 9, action_type: 'cookie-policy', branch_name: 'action-center/batch-1-2026-12-01', content: {} };
  test('three simultaneous calls for the same branch open one PR and the other two reuse it (zunkireelabs-web #164/#165/#166)', async () => {
    const open = []; let opens = 0;
    defaults.listOpenPullRequestsForBranch = async () => { await new Promise((r) => setTimeout(r, 15)); return [...open]; };
    defaults.openPullRequest = async () => { opens++; await new Promise((r) => setTimeout(r, 15)); const pr = { number: 164, html_url: 'u164', base: { ref: 'main' } }; open.push(pr); return { number: 164, url: 'u164' }; };
    const rs = await Promise.all([1, 2, 3].map(() => openPrForBranch(site, batch, batch.branch_name)));
    assert.equal(opens, 1);
    assert.deepEqual(rs.map((r) => r.prNumber), [164, 164, 164]);
    assert.equal(rs.filter((r) => r.reused).length, 2);
  });
  test('a different branch is not made to wait for another one', async () => {
    let opens = 0;
    defaults.listOpenPullRequestsForBranch = async () => [];
    defaults.openPullRequest = async () => ({ number: ++opens, url: 'u' });
    await Promise.all([openPrForBranch(site, batch, 'action-center/batch-1-a'), openPrForBranch(site, batch, 'action-center/batch-1-b')]);
    assert.equal(opens, 2);
  });
});
