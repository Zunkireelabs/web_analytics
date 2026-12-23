import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliverApprovedDrafts } from './job.js';

const site = (id, x = {}) => ({ id, repo_owner: 'o', repo_name: 'r', ship_mode: 'review-first', ...x });
const mk = (over = {}) => {
  const calls = [];
  return { calls, deps: { isLocked: async () => false, push: async (id) => { calls.push(`push:${id}`); return { ok: true, pushed: 1, failed: 0, errors: [] }; }, openPr: async (id) => { calls.push(`pr:${id}`); return { ok: true, opened: 1, prUrl: 'u' }; }, ...over } };
};

test('approved drafts of a review-first project are pushed and its PR opened; an auto project retries only posts held for missing sources', async () => {
  const { calls, deps } = mk();
  await deliverApprovedDrafts([site(1), site(2, { ship_mode: 'auto' }), site(3, { repo_owner: null })], deps);
  assert.deepEqual(calls, ['push:1', 'pr:1', 'push:2']);
  let only;
  await deliverApprovedDrafts([site(2, { ship_mode: 'auto' })], { ...deps, push: async (id, o) => { only = o.only; return { pushed: 0, failed: 0 }; } });
  const held = "This site's build requires sources on every new post, and this draft has none of it.";
  assert.equal(only({ action_type: 'blog-outline', apply_error: held }), true);
  assert.equal(only({ action_type: 'blog-outline', apply_error: 'The build failed' }), false);
  assert.equal(only({ action_type: 'faq', apply_error: held }), false);
});
test('a project with a pass running is left alone, and one failure does not stop the next project', async () => {
  const { calls, deps } = mk({ isLocked: async (s) => s.id === 1, push: async (id) => { calls.push(`push:${id}`); if (id === 2) throw new Error('GitHub 502'); return { pushed: 0, failed: 0 }; } });
  await deliverApprovedDrafts([site(1), site(2), site(3)], deps);
  assert.deepEqual(calls, ['push:2', 'push:3', 'pr:3']);
});
