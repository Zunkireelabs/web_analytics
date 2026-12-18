// Each owner rule / per-site mode, enforced where the work actually happens, and ONLY for the site that opted in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { routeBatch } from './pr-routing.js';
import { mergePullRequest } from '../github/client.js';
import { promoteMergedStageBatches } from './stage-promotion.js';
import { buildFindings } from '../agents/blog-pagination.js';
import { generate } from '../generators/blog-pagination.js';
import { planBlogSlots } from '../agents/lib/keyword-schedule.js';
import { gateModeFor } from './site-policy.js';

const pol = (ownerRules) => ({ id: 1, repo_owner: 'o', repo_name: 'r', repo_default_branch: 'main', pr_target_branch: 'stage', url_file_map: { sitePolicy: { ownerRules } } });
const plain = { ...pol({}), url_file_map: {} };

test('routeBatch: stagingOnly sends even tag-only edits to stage; another site unchanged', () => {
  const light = { defaultBranch: 'main', stageBranch: 'stage', actionTypes: ['meta-title'] };
  assert.equal(routeBatch(light).base, 'main');                                   // unchanged default
  assert.deepEqual(routeBatch({ ...light, stagingOnly: true }), { base: 'stage', goesToStage: true, reason: 'staging-only' });
  const none = routeBatch({ defaultBranch: 'main', stageBranch: null, actionTypes: ['meta-title'], stagingOnly: true });
  assert.equal(none.blocked, true); assert.equal(none.base, null);                // no stage branch: blocked, never main
  assert.equal(routeBatch({ defaultBranch: 'main', stageBranch: 'main', actionTypes: [], stagingOnly: true }).blocked, true);
});

test('mergePullRequest: stagingOnly refuses a PR into main before any merge call', async () => {
  await assert.rejects(mergePullRequest(pol({ stagingOnly: true }), 5, {}, { getPr: async () => ({ base: 'main' }) }), /only merges into its stage branch/);
  await assert.rejects(mergePullRequest(pol({ stagingOnly: true }), 5, {}, { getPr: async () => ({ base: null }) }), /only merges/);
});

test('stage promotion: stagingOnly site is never promoted; a normal stage site still is evaluated', async () => {
  const r = await promoteMergedStageBatches(1, { loadSite: async () => pol({ stagingOnly: true }), query: async () => ({ rows: [] }) });
  assert.equal(r.reason, 'staging-only'); assert.equal(r.opened, null);
  const n = await promoteMergedStageBatches(2, { loadSite: async () => plain, query: async () => ({ rows: [] }) });
  assert.notEqual(n.reason, 'staging-only');
});

test('blog pagination agent: keepLoadMore drops the "too long" finding only', () => {
  const a = { root: '/blog/', status: 'ok', notLinked: [], listedPosts: 20, publishedPosts: 20, pages: 1, firstPagePosts: 20, tooLong: true, notLinkedUnverified: 0 };
  const o = { origin: 'https://x.test' };
  assert.equal(buildFindings([a], o).length, 1);
  assert.equal(buildFindings([a], { ...o, keepLoadMore: true }).length, 0);
  assert.equal(buildFindings([{ ...a, tooLong: false, notLinked: ['a'] }], { ...o, keepLoadMore: true }).length, 1); // crawl finding still reported
});

test('blog pagination generator: keepLoadMore refuses with a reason, before reading the repo', async () => {
  let read = 0;
  await assert.rejects(
    generate({ siteId: 1, params: { listing: 'https://x.test/blog' } }, { loadSite: async () => pol({ keepLoadMore: true }), readFile: async () => { read++; return null; }, readTree: async () => { read++; return { files: [] }; } }),
    (e) => e.reason === 'owner-rule-load-more' && e.refusal === true);
  assert.equal(read, 0);
});

test('gate mode override is per site and falls back to the env mode', () => {
  const a = { url_file_map: { sitePolicy: { gateModes: { designProtection: 'enforce' } } } };
  assert.equal(gateModeFor(a, 'designProtection', 'log'), 'enforce');
  assert.equal(gateModeFor({ url_file_map: {} }, 'designProtection', 'log'), 'log');
});

test('blog gap policy changes slot spacing for that site only', () => {
  const open = [{ id: 1, params: {} }, { id: 2, params: {} }];
  const today = '2026-12-17';
  const wide = planBlogSlots(open, { today, gapDays: 7 }).slots;
  const dflt = planBlogSlots(open, { today, gapDays: 3 }).slots;
  assert.notDeepEqual(wide, dflt);
});
