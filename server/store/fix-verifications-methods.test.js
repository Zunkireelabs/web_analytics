import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  verificationMethodFor, VERIFICATION_METHOD, longestTextExcerpt, excerptNeedle,
} from './fix-verifications.js';
import { listGeneratorMeta } from '../generators/registry.js';

const ORIGIN = 'https://example.com';

function draft(overrides = {}) {
  return {
    action_type: 'expand-content',
    finding_id: 'f-1',
    source: 'auto-remediation',
    input: { page: `${ORIGIN}/page` },
    content: { sections: ['This is a reasonably long paragraph of generated prose that should be findable.'] },
    ...overrides,
  };
}

describe('verificationMethodFor — every generator has a decided method', () => {
  test('no registered generator is left without a verification decision', async () => {
    const metas = await listGeneratorMeta();
    const ids = (Array.isArray(metas) ? metas : Object.values(metas)).map((g) => g.id);
    assert.ok(ids.length >= 30, 'sanity: the generator registry should be populated');

    const undecided = [];
    for (const id of ids) {
      const plan = verificationMethodFor(draft({ action_type: id }), { siteOrigin: ORIGIN });
      if (!plan?.method) undecided.push(id);
      // An unverifiable decision is only acceptable WITH a stated reason.
      if (plan.method === VERIFICATION_METHOD.UNVERIFIABLE && !plan.reason) undecided.push(`${id} (no reason)`);
    }
    assert.deepEqual(undecided, [], 'every generator must resolve to a method, and unverifiable must carry a reason');
  });

  test('a report-only generator is explicitly unverifiable, never silently verified', () => {
    const plan = verificationMethodFor(draft({ action_type: 'geo-audit' }), { siteOrigin: ORIGIN });
    assert.equal(plan.method, VERIFICATION_METHOD.UNVERIFIABLE);
    assert.match(plan.reason, /audit report/i);
    assert.notEqual(plan.method, VERIFICATION_METHOD.PAGE_CONTENT);
  });

  test('the original nine keep their stronger detector re-run when they qualify for it', () => {
    const d = draft({ action_type: 'meta-title', source: 'opportunity', input: { page: `${ORIGIN}/p` } });
    assert.equal(verificationMethodFor(d, { siteOrigin: ORIGIN }).method, VERIFICATION_METHOD.TAG_RECHECK);
  });

  test('the same type from a source with no detector re-check still gets a real check, not nothing', () => {
    const d = draft({ action_type: 'canonical', source: 'technical-seo' });
    const plan = verificationMethodFor(d, { siteOrigin: ORIGIN });
    assert.equal(plan.method, VERIFICATION_METHOD.PAGE_CONTENT);
  });

  test('site-level assets verify against the site origin', () => {
    const plan = verificationMethodFor(draft({ action_type: 'llms-txt', input: {} }), { siteOrigin: ORIGIN });
    assert.equal(plan.method, VERIFICATION_METHOD.SITE_ASSET);
    assert.equal(plan.target, `${ORIGIN}/llms.txt`);
    assert.equal(plan.expected.structure, 'llms-txt');
  });

  test('a site with no configured domain says so instead of inventing a target', () => {
    const plan = verificationMethodFor(draft({ action_type: 'sitemap', input: {} }), { siteOrigin: null });
    assert.equal(plan.method, VERIFICATION_METHOD.UNVERIFIABLE);
    assert.match(plan.reason, /no site origin/i);
  });

  test('security-headers records the actual header names it shipped', () => {
    const d = draft({ action_type: 'security-headers', input: {}, content: { headers: { 'content-security-policy': "default-src 'self'" } } });
    const plan = verificationMethodFor(d, { siteOrigin: ORIGIN });
    assert.equal(plan.method, VERIFICATION_METHOD.RESPONSE_HEADER);
    assert.deepEqual(plan.expected.headers, ['content-security-policy']);
  });

  test('a change with no public URL falls back to the merged file, not to nothing', () => {
    const d = draft({
      action_type: 'blog-image', input: {},
      content: { imageAlt: 'A long descriptive alt text for the article hero image', appliedFiles: [{ filePath: 'src/blog/x.md' }] },
    });
    const plan = verificationMethodFor(d, { siteOrigin: ORIGIN });
    assert.equal(plan.method, VERIFICATION_METHOD.REPO_FILE);
    assert.deepEqual(plan.expected.files, ['src/blog/x.md']);
  });

  test('a change with neither a URL nor a file is unverifiable with a reason', () => {
    const d = draft({ action_type: 'direct-answer', input: {}, content: { note: 'tiny' } });
    const plan = verificationMethodFor(d, { siteOrigin: ORIGIN });
    assert.equal(plan.method, VERIFICATION_METHOD.UNVERIFIABLE);
    assert.ok(plan.reason.length > 0);
  });
});

describe('excerpt selection', () => {
  test('picks the longest prose string and ignores identifiers and file bodies', () => {
    const excerpt = longestTextExcerpt({
      slug: 'some-slug-that-is-quite-long-but-not-prose',
      body: 'The quick brown fox jumps over the lazy dog and keeps going for a while.',
      appliedFiles: [{ filePath: 'x', content: 'an even longer string living inside the applied file body that must be ignored entirely' }],
    });
    assert.match(excerpt, /quick brown fox/);
  });

  test('the generator\'s research notes (groundingContext) are never the excerpt: they are not on the page', () => {
    const excerpt = longestTextExcerpt({
      groundingContext: 'Search queries the client was found for, with impressions and clicks, and notes that never appear anywhere on the rendered page at all.',
      sections: [{ body: 'The quick brown fox jumps over the lazy dog and keeps going.' }],
    });
    assert.match(excerpt, /quick brown fox/);
  });

  test('too-short content yields no needle, so nothing is matched on a coincidence', () => {
    assert.equal(excerptNeedle('too short'), null);
  });

  test('a long excerpt is matched on its middle, away from markdown edges', () => {
    const long = `${'a'.repeat(30)} ${'middle words here '.repeat(6)} ${'z'.repeat(30)}`;
    const needle = excerptNeedle(long);
    assert.ok(needle.length <= 70);
    assert.ok(!needle.startsWith('aaa'));
  });
});

describe('verificationMethodFor — a brand-new blog post is checked on its live URL', () => {
  const post = { action_type: 'blog-outline', finding_id: 'f-9', source: 'auto-remediation', input: {}, content: { title: 'T', sections: [{ heading: 'H', body: 'A reasonably long paragraph of generated blog prose that should be findable on the live page.' }] } };
  test('with the URL worked out from the site pattern, the live page is fetched', () => {
    const plan = verificationMethodFor(post, { siteOrigin: 'https://zennly.io', newPageUrl: '/businesses/blog/t' });
    assert.equal(plan.method, VERIFICATION_METHOD.PAGE_CONTENT);
    assert.equal(plan.target, 'https://zennly.io/businesses/blog/t');
  });
  test('without it the old behaviour is unchanged (no public URL, so not checkable)', () => {
    const plan = verificationMethodFor(post, { siteOrigin: 'https://zennly.io' });
    assert.equal(plan.method, VERIFICATION_METHOD.UNVERIFIABLE);
  });
  test('a draft that already names its page keeps that page', () => {
    const plan = verificationMethodFor({ ...post, input: { page: 'https://zennly.io/x' } }, { siteOrigin: 'https://zennly.io', newPageUrl: '/businesses/blog/t' });
    assert.equal(plan.target, 'https://zennly.io/x');
  });
});

import { appliedFilePaths, unreachableDelayHours, UNREACHABLE_MAX_ATTEMPTS } from './fix-verifications.js';
import { verificationMethodFor as _methodFor } from './fix-verifications.js';
import { test as _test } from 'node:test';
import _assert from 'node:assert/strict';

_test('a draft that recorded its file only in target_file_path or content.filePath is repo-file verifiable, not "unverifiable"', () => {
  const noProse = { action_type: 'blog-image', content: { imageAlt: 'x' } };
  assert.equal(_methodFor(noProse).method, 'unverifiable');
  const a = _methodFor({ ...noProse, target_file_path: 'src/blog/a.md' });
  assert.deepEqual([a.method, a.expected.files], ['repo-file', ['src/blog/a.md']]);
  const b = _methodFor({ ...noProse, content: { ...noProse.content, filePath: 'src/blog/b.md' } });
  assert.deepEqual([b.method, b.expected.files], ['repo-file', ['src/blog/b.md']]);
  assert.deepEqual(appliedFilePaths({ content: { appliedFiles: [{ filePath: 'x' }, { filePath: 'y' }], filePath: 'x' }, target_file_path: 'z' }), ['x', 'y', 'z']);
});

_test('unreachable retries back off 3h, 6h, 12h, 24h and stay capped at a day', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(unreachableDelayHours), [3, 6, 12, 24, 24, 24]);
  assert.ok(UNREACHABLE_MAX_ATTEMPTS >= 3);
});

describe('blog-outline needle is the post title', () => {
  const PROSE = 'An unrelated and very long mock FAQ answer that the site renders differently from the draft text, joined without spaces.';
  const post = (content) => draft({ action_type: 'blog-outline', input: {}, content: { ...content, appliedFiles: [] } });
  test('title wins over the longest prose string, and is capped at the match length', () => {
    const title = 'How Do I Get Cited by ChatGPT for My Brand? SuperRank Explains Everything In Detail';
    const plan = verificationMethodFor(post({ title, faq: PROSE }), { siteOrigin: ORIGIN, newPageUrl: '/blog/x' });
    assert.equal(plan.method, VERIFICATION_METHOD.PAGE_CONTENT);
    assert.equal(plan.target, `${ORIGIN}/blog/x`);
    assert.equal(plan.expected.needle, title.slice(0, 70));
    assert.equal(plan.expected.needle.length, 70);
  });
  test('a short title still counts (15+ chars); no title falls back to the prose heuristic', () => {
    assert.equal(verificationMethodFor(post({ title: 'AEO for Retailers', faq: PROSE }), { siteOrigin: ORIGIN, newPageUrl: '/blog/x' }).expected.needle, 'AEO for Retailers');
    assert.equal(verificationMethodFor(post({ faq: PROSE }), { siteOrigin: ORIGIN, newPageUrl: '/blog/x' }).expected.needle, PROSE.slice(Math.floor((PROSE.length - 70) / 2), Math.floor((PROSE.length - 70) / 2) + 70));
  });
  test('with no public URL the post is checked in its merged file, still by title', () => {
    const plan = verificationMethodFor(draft({ action_type: 'blog-outline', input: {}, target_file_path: 'src/blog/x.md', content: { title: 'A Perfectly Good Post Title' } }), { siteOrigin: ORIGIN });
    assert.deepEqual([plan.method, plan.expected.files, plan.expected.needle], ['repo-file', ['src/blog/x.md'], 'A Perfectly Good Post Title']);
  });
  test('other generators keep the longest-prose needle', () => {
    const plan = verificationMethodFor(draft({ action_type: 'expand-content', input: { page: `${ORIGIN}/p` }, content: { title: 'Some Title Here Long Enough', body: PROSE } }), { siteOrigin: ORIGIN });
    assert.ok(plan.expected.needle.length === 70 && PROSE.includes(plan.expected.needle));
  });
});
