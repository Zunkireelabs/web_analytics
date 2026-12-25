import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { validatePageDesignIntegrity } from './page-design-integrity-gate.js';

const BASE = '<main><section class="post-wrap prose"><p>Body</p></section></main>';
const site = { id: 3, url_file_map: { siteRoot: {
  designProfile: { typography: { body: 'text-base' }, pages: [{ url: 'https://x.test/blog/b', sections: [{ role: 'content', classes: 'captured-only-class' }] }] },
  componentTemplates: { faq: { wrapper: '<div class="faq-wrap">{{ROWS}}</div>', row: '<div class="faq-row">{{Q}}</div>' } },
} } };
const run = (after, { draft = { id: 1, action_type: 'faq', input: { page: '/blog/b' } }, mode = 'enforce', base = BASE, saved = [] } = {}) => {
  const records = [];
  return validatePageDesignIntegrity(site, draft, [{ path: 'src/b.njk', content: after }], { fetchFile: async () => (base == null ? null : { content: base }), mode, record: async (id, r) => records.push(r), savedMarkup: async () => saved }).then((r) => ({ r, records }));
};

describe('validatePageDesignIntegrity', () => {
  test('a FAQ or an expanded section may use a class its own live page shows, whatever the file type; other edits may not', async () => {
    const block = BASE.replace('</main>', '<div class="cta__copy">Q</div></main>');
    const go = (action_type) => validatePageDesignIntegrity(site, { action_type, input: { page: '/blog/b' } }, [{ path: 'src/b.astro', content: block }], { fetchFile: async () => ({ content: BASE }), fetchPage: async () => '<div class="cta__copy"></div>', savedMarkup: async () => [], mode: 'enforce' });
    assert.equal((await go('qa-content')).ok, true);
    assert.equal((await go('expand-content')).ok, true);
    assert.equal((await go('meta-title')).ok, false);
    const invented = await validatePageDesignIntegrity(site, { action_type: 'expand-content', input: { page: '/blog/b' } }, [{ path: 'src/b.astro', content: BASE.replace('</main>', '<div class="made-up">Q</div></main>') }], { fetchFile: async () => ({ content: BASE }), fetchPage: async () => '<div class="cta__copy"></div>', savedMarkup: async () => [], mode: 'enforce' });
    assert.equal(invented.ok, false, 'a class the live page does not have is still refused');
  });
  test('a component saved from this site passes with its own classes and <style>; anything changed is still refused', async () => {
    const style = '<style>[data-seoai-c="faq-1"]{color:red}</style>';
    const saved = [`<div class="max-w-content divide-navy-100">{{ROWS}}${style}</div>`];
    const block = (css) => BASE.replace('</main>', `<div class="max-w-content divide-navy-100">Q${css}</div></main>`);
    assert.equal((await run(block(style), { saved })).r.ok, true);
    assert.equal((await run(block(style))).r.ok, false, 'not saved from this site');
    assert.equal((await run(block(style.replace('red', 'blue')), { saved })).r.ok, false, 'a different <style>');
  });
  test('allowed vocabulary: the file\'s own classes, the captured design, verified templates and THIS page\'s captured sections', async () => {
    const { r } = await run(BASE.replace('</main>', '<div class="faq-wrap faq-row text-base captured-only-class post-wrap"></div></main>'));
    assert.equal(r.ok, true);
  });
  test('every decision is recorded as evidence — passes included — with mode and issue types (M2)', async () => {
    const pass = await run(BASE);
    assert.deepEqual(pass.records.map((x) => [x.kind, x.ok, x.mode]), [['integrity', true, 'enforce']]);
    const fail = await run(BASE + '<div class="new-thing"></div>', { mode: 'log' });
    assert.equal(fail.r.ok, true, 'log mode ships');
    assert.deepEqual(fail.records[0].issues, [{ type: 'unknown-class', classes: ['new-thing'] }]);
    assert.equal(fail.records[0].mode, 'log');
  });
  test('structured-data and analytics edits may add their scripts; others may not', async () => {
    const withScript = BASE + '<script async src="https://www.googletagmanager.com/gtag/js"></script>';
    assert.equal((await run(withScript, { draft: { id: 1, action_type: 'analytics-install' } })).r.ok, true);
    assert.equal((await run(withScript, { draft: { id: 1, action_type: 'faq' } })).r.ok, false);
    assert.equal((await run(BASE + '<script type="application/ld+json">{}</script>', { draft: { id: 1, action_type: 'schema' } })).r.ok, true);
  });
  test('an unreadable base fails OPEN (same contract as the section-preservation gate)', async () => {
    assert.equal((await run(BASE + '<div class="new-thing"></div>', { base: null })).r.ok, true);
  });
  test('a recorder that throws never blocks or crashes the push', async () => {
    const r = await validatePageDesignIntegrity(site, { id: 1, action_type: 'faq' }, [{ path: 'a.njk', content: BASE }], { fetchFile: async () => ({ content: BASE }), mode: 'enforce', record: async () => { throw new Error('db down'); } });
    assert.equal(r.ok, true);
  });
  test('net-new files: checked against the SITE vocabulary, recorded as evidence, log mode by default; enforce blocks', async () => {
    const records = [];
    const run2 = (content, env) => { const prev = process.env.PAGE_DESIGN_INTEGRITY_NEW_FILES; if (env) process.env.PAGE_DESIGN_INTEGRITY_NEW_FILES = env; else delete process.env.PAGE_DESIGN_INTEGRITY_NEW_FILES;
      return validatePageDesignIntegrity(site, { id: 2, action_type: 'landing-page' }, [{ path: 'src/new.njk', content }], { fetchFile: async () => null, mode: 'enforce', record: async (id, r) => records.push(r) })
        .finally(() => { if (prev === undefined) delete process.env.PAGE_DESIGN_INTEGRITY_NEW_FILES; else process.env.PAGE_DESIGN_INTEGRITY_NEW_FILES = prev; }); };
    assert.equal((await run2('<div class="faq-wrap captured-only-class text-base"></div>')).ok, true, 'site vocabulary passes');
    assert.equal((await run2('<div class="neon-hero"></div>')).ok, true, 'log mode ships…');
    assert.equal(records.at(-1).kind, 'integrity-new-file'); assert.equal(records.at(-1).ok, false, '…but the violation is recorded');
    assert.equal((await run2('<div class="neon-hero"></div>', 'enforce')).ok, false, 'enforce blocks');
  });
});

// MOBILISE /inside/ (2026-11-23): an FAQ went out as a bare <dl> with no classes, which renders as unstyled text. It added no UNKNOWN class, so the
// old rules let it through. A content block must arrive dressed in the site's classes.
describe('an added content block must carry classes (unstyled-block)', () => {
  const BARE_FAQ = BASE.replace('</main>', '<!-- SEOAI:FAQ:START --><dl>\n  <dt class="captured-only-class">Q?</dt>\n  <dd>A.</dd>\n</dl><!-- SEOAI:FAQ:END --></main>');
  const DRESSED_FAQ = BASE.replace('</main>', '<!-- SEOAI:FAQ:START --><dl class="faq-wrap">\n  <dt class="faq-row">Q?</dt>\n  <dd>A.</dd>\n</dl><!-- SEOAI:FAQ:END --></main>');
  test('a bare <dl> FAQ is refused with the unstyled-block reason and nothing else is blamed', async () => {
    const { r, records } = await run(BARE_FAQ);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'page-design-integrity-failed');
    assert.deepEqual(r.issues.map((i) => i.type), ['unstyled-block']);
    assert.match(r.error, /bare <dl>/);
    assert.deepEqual(records[0].issues.map((i) => i.type), ['unstyled-block']);
  });
  test('the same FAQ wrapped in the site\'s own classes passes', async () => {
    assert.equal((await run(DRESSED_FAQ)).r.ok, true);
  });
  test('log mode records it and ships; off ships without looking', async () => {
    assert.equal((await run(BARE_FAQ, { mode: 'log' })).r.ok, true);
    assert.equal((await run(BARE_FAQ, { mode: 'off' })).r.ok, true);
  });
  test('only block-adding edit types are held to it; a meta-title edit that happens to add a bare div is not', async () => {
    assert.equal((await run(BARE_FAQ, { draft: { id: 2, action_type: 'meta-title', input: { page: '/blog/b' } } })).r.ok, true);
  });
  test('a site with no captured design is not held to it (nothing to compare against)', async () => {
    const bare = { id: 4, url_file_map: { siteRoot: {} } };
    const r = await validatePageDesignIntegrity(bare, { id: 1, action_type: 'faq' }, [{ path: 'src/b.njk', content: BASE.replace('</main>', '<dl><dt>Q?</dt><dd>A.</dd></dl></main>') }], { fetchFile: async () => ({ content: BASE }), mode: 'enforce' });
    assert.equal(r.ok, true);
  });
  test('an edit that adds no block at all (a paragraph, a text change) is untouched', async () => {
    assert.equal((await run(BASE.replace('Body', 'Body, reworded.'))).r.ok, true);
  });
});

test('a Markdown FAQ in the style of the blog\'s other posts and the live page is not refused', async () => {
  const faq = '<!-- SEOAI:FAQ:START --><div class="faq-box"><p class="faq-q">Q?</p></div><!-- SEOAI:FAQ:END -->';
  const fetchFile = async (_s, p) => ({ content: p === 'blog/new.md' ? '# New' : `# Old\n${faq}` });
  const args = [{ id: 'md-faq' }, { action_type: 'faq', input: { page: 'https://x.test/blog/new/' } }, [{ path: 'blog/new.md', content: `# New\n${faq.replace('faq-q', 'faq-q live-only')}` }]];
  const opts = { mode: 'enforce', fetchFile, fetchPage: async () => '<p class="live-only">x</p>' };
  const ok = await validatePageDesignIntegrity(...args, { ...opts, listTree: async () => ({ files: ['blog/old.md'] }) });
  assert.equal(ok.ok, true, ok.error);
  const refused = await validatePageDesignIntegrity({ id: 'md-faq-2' }, args[1], args[2], { ...opts, listTree: async () => ({ files: [] }) });
  assert.equal(refused.ok, false);
});

test('an inline value our measured repair took from the live page passes; the same edit without it, or with any other inline value, is refused', async () => {
  const go = (measuredStyles, extra = '') => validatePageDesignIntegrity(site, { id: 1, action_type: 'faq', input: { page: '/blog/b' } },
    [{ path: 'src/b.njk', content: BASE.replace('</main>', `<div class="faq-wrap"><h3 style="font-size:20px">Q?</h3>${extra}</div></main>`), measuredStyles }],
    { fetchFile: async () => ({ content: BASE }), fetchPage: async () => '', savedMarkup: async () => [], mode: 'enforce' });
  assert.equal((await go(['font-size:20px'])).ok, true);
  assert.equal((await go(undefined)).ok, false);
  assert.equal((await go(['font-size:20px'], '<p style="color:#f00">x</p>')).ok, false);
});

// Chayce drafts #5779-#5781 (2026-12-25): the site's own "More from Chayce" card, inline styles included, was refused three times and dropped. A card built for a site that has none is
// all inline styles in a bare <section>, so it could never pass.
test('a block built from the site\'s own look passes once the rendered check passed it; unchecked, or with a value or class added since, it is refused', async () => {
  const card = '<section style="padding:64px 0"><h2 style="font-size:28px;color:#1a1a1a">Related guides</h2></section>';
  const go = (extra, more = '') => validatePageDesignIntegrity(site, { id: 1, action_type: 'internal-links', input: { page: '/blog/b' } },
    [{ path: 'src/b.njk', content: BASE.replace('</main>', `${card}${more}</main>`), ...extra }],
    { fetchFile: async () => ({ content: BASE }), fetchPage: async () => '', savedMarkup: async () => [], liveCards: async () => null, mode: 'enforce' });
  const checked = { measuredStyles: ['padding:64px 0', 'font-size:28px;color:#1a1a1a'], measuredBlock: true };
  assert.equal((await go(checked)).ok, true);
  assert.deepEqual((await go({})).issues.map((i) => i.type), ['unstyled-block', 'inline-style']);
  assert.deepEqual((await go(checked, '<p style="color:#f00">x</p>')).issues.map((i) => i.type), ['inline-style']);
  assert.deepEqual((await go(checked, '<p class="neon-hero">x</p>')).issues.map((i) => i.type), ['unknown-class']);
});
