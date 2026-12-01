import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { postSlugs, postTitle, stripCardLines, inboundLinks, planCleanup, openTopicCleanupPr } from './blog-topic-cleanup.js';

const site = { url_file_map: { newContentTargets: { 'blog-outline': { cover: { style: 'gradient', dir: 'src/assets/images/blog', urlBase: '/assets/images/blog', variant: 'smooth', palettes: [{ top: '#0a919b', bottom: '#064e54', left: '#0f6f78', right: '#1bb3bd' }] } } } } };
const post = (slug, img = `../../images/blog/${slug}.svg`, extra = '') => `---\n{ "title": "${slug} | X" }\n---\n<h1>Title of ${slug}</h1>\n<img class="blog-image" src="${img}" alt="">${extra}`;
const card = (slug, img = `../../images/blog/${slug}.svg`) => `<a href="../${slug}/" class="blog-card"><img src="${img}"></a>`;
const listing = (slugs) => `<section>\n${slugs.map((s) => card(s)).join('\n')}\n</section>`;

describe('blog topic cleanup', () => {
  test('finds posts, never the listing pages', () => {
    assert.deepEqual(postSlugs(['src/blog/a/index.njk', 'src/blog/all/index.njk', 'src/blog/index.njk', 'src/blog/b/index.njk']), ['a', 'b']);
  });
  test('reads the heading', () => assert.equal(postTitle(post('x')), 'Title of x'));
  test('strips only that post\'s card line', () => {
    const out = stripCardLines(listing(['a', 'b']), 'a');
    assert.ok(!out.includes('../a/')); assert.ok(out.includes('../b/'));
  });
  test('reports kept posts that link to a removed one', () => {
    assert.deepEqual(inboundLinks('a', [{ slug: 'b', raw: '<a href="/blog/a/">x</a>' }, { slug: 'c', raw: 'nothing' }]), ['b']);
  });
  test('removes an off-topic stage post with its head, cover and cards; keeps on-topic and live ones', () => {
    const posts = [
      { slug: 'off', raw: post('off'), onDefaultBranch: false, around: false },
      { slug: 'on', raw: post('on'), onDefaultBranch: false, around: true },
      { slug: 'live-off', raw: post('live-off'), onDefaultBranch: true, around: false },
    ];
    const listings = { 'src/blog/all/index.njk': listing(['off', 'on', 'live-off']) };
    const { files, report } = planCleanup({ site, posts, listings });
    const del = files.filter((f) => f.delete).map((f) => f.path).sort();
    assert.deepEqual(del, ['src/_includes/heads/blog-off-index.njk', 'src/assets/images/blog/off.svg', 'src/blog/off/index.njk']);
    assert.deepEqual(report.removed, ['off']); assert.deepEqual(report.protectedLive, ['live-off']);
    const l = files.find((f) => f.path === 'src/blog/all/index.njk').content;
    assert.ok(!l.includes('../off/') && l.includes('../on/') && l.includes('../live-off/'));
  });
  test('a shared image is never deleted', () => {
    const { files } = planCleanup({ site, posts: [{ slug: 'off', raw: post('off', '../../images/blog/b1.jpg'), around: false }], listings: {} });
    assert.ok(!files.some((f) => f.path.endsWith('b1.jpg')));
  });
  test('an unknown verdict leaves the post alone', () => {
    const { files, report } = planCleanup({ site, posts: [{ slug: 'x', raw: post('x'), around: null }], listings: {} });
    assert.equal(files.length, 0); assert.deepEqual(report.removed, []);
  });
  test('a kept post with a photo gets a gradient cover; post and card point at it', () => {
    const posts = [{ slug: 'old', raw: post('old', '../../images/blog/b1.jpg'), around: true }];
    const listings = { 'src/blog/all/index.njk': `<a href="../old/" class="blog-card"><img src="../../images/blog/b1.jpg"></a>` };
    const { files, report } = planCleanup({ site, posts, listings });
    assert.deepEqual(report.covered, ['old']);
    assert.ok(files.find((f) => f.path === 'src/assets/images/blog/old.svg')?.content.includes('<svg'));
    assert.ok(files.find((f) => f.path === 'src/blog/old/index.njk').content.includes('../../images/blog/old.svg'));
    assert.ok(files.find((f) => f.path === 'src/blog/all/index.njk').content.includes('images/blog/old.svg'));
  });
  test('a failed judge opens nothing; nothing-to-change opens nothing; a change opens one PR and never merges', async () => {
    const mk = (extra = {}) => ({ github: {
      prTargetBranchName: () => 'staging', defaultBranchName: () => 'main',
      listOpenPullRequestsForBranch: async () => [],
      getRepoTree: async (_s, b) => ({ files: b === 'staging' ? ['src/blog/off/index.njk', 'src/blog/on/index.njk', 'src/blog/all/index.njk'] : ['src/blog/on/index.njk'].map((path) => ({ path })) }),
      getFileContent: async (_s, p) => (p.endsWith('all/index.njk') ? listing(['off', 'on']) : p.includes('/off/') ? post('off') : post('on')),
      createBranch: async () => { calls.push('branch'); }, getBranchSha: async () => 'sha', commitFilesAtomic: async (_s, _b, f) => { calls.push(['commit', f.length]); },
      openPullRequest: async () => { calls.push('pr'); return { url: 'u', number: 1 }; }, ...extra } });
    let calls = [];
    assert.equal((await openTopicCleanupPr(site, { subjects: [], judge: async () => null, deps: mk() })).reason, 'judge-unavailable');
    assert.deepEqual(calls, []);
    const ok = await openTopicCleanupPr(site, { subjects: [], judge: async () => new Map([['Title of off', false], ['Title of on', true]]), deps: mk() });
    assert.equal(ok.opened, true); assert.deepEqual(ok.report.removed, ['off']); assert.deepEqual(calls.map((c) => (Array.isArray(c) ? c[0] : c)), ['branch', 'commit', 'pr']);
    calls = [];
    const none = await openTopicCleanupPr(site, { subjects: [], judge: async () => new Map([['Title of off', true], ['Title of on', true]]), deps: mk() });
    assert.equal(none.reason, 'nothing-to-change'); assert.deepEqual(calls, []);
  });
});


describe('blog topic cleanup: posts live on the default branch are left exactly as they are', () => {
  test('a kept hand-made post that is live on main keeps its photo; a kept stage-only post with a photo gets the gradient', () => {
    const posts = [
      { slug: 'live-photo', raw: post('live-photo', '../../images/blog/b3.jpg'), onDefaultBranch: true, around: true },
      { slug: 'stage-photo', raw: post('stage-photo', '../../images/blog/b9.jpg'), onDefaultBranch: false, around: true },
    ];
    const listings = { 'src/blog/all/index.njk': listing(['live-photo', 'stage-photo']) };
    const { files, report } = planCleanup({ site, posts, listings });
    assert.deepEqual(report.covered, ['stage-photo']);
    assert.ok(!files.some((f) => f.path.includes('live-photo')));
  });
  test('a live post judged off-topic is still only listed, never removed or re-covered', () => {
    const posts = [{ slug: 'live-off', raw: post('live-off', '../../images/blog/b2.jpg'), onDefaultBranch: true, around: false }];
    const { files, report } = planCleanup({ site, posts, listings: { 'src/blog/all/index.njk': listing(['live-off']) } });
    assert.deepEqual(report.protectedLive, ['live-off']);
    assert.deepEqual(files, []);
  });
});
