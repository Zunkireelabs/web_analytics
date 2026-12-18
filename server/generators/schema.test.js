import { analyzePage } from '../agents/lib/page-content.js';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { applyPublishedDate, resolvePlaceholders, dropUnverifiableOptionalFields, needsArticleFallback, meta, generate, verifyCurrentState } from './schema.js';

// Stubs global fetch (the only thing page-content.js's fetchHtml calls) so
// generate()'s pre-LLM guards (requireGroundedContent, the duplicate-schema
// check) can be exercised without a real network call or LLM API key —
// both guards run and throw before generate() ever reaches callLLMForJson,
// so no LLM call happens in these tests.
function stubFetchHtml(html) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => ({
    ok: true,
    headers: { get: () => 'text/html; charset=utf-8' },
    text: async () => html,
    url,
  });
  return () => { globalThis.fetch = original; };
}

const REAL_ARTICLE_PARAGRAPH = 'This is a real, substantial paragraph of genuine article content about the topic at hand, '
  + 'written with enough real words to clear the grounding floor so the generator treats this page as having actual '
  + 'extractable content rather than a thin or boilerplate-only page. '.repeat(3);

describe('schema generator — content-extraction and duplicate-schema guards', () => {
  test('refuses to draft schema when the page has only nav/footer boilerplate (thin extraction)', async () => {
    const restore = stubFetchHtml(
      '<html><head><title>T</title></head><body>'
      + '<nav><a href="/">Home</a><a href="/about">About</a><a href="/contact">Contact</a></nav>'
      + '<footer>Copyright 2026 Example Co. All rights reserved.</footer>'
      + '</body></html>',
    );
    try {
      await assert.rejects(
        () => generate({ siteId: 1, params: { page: 'https://example.com/thin', schemaType: 'Article' } }),
        /not enough real page content/i,
      );
    } finally { restore(); }
  });

  test('refuses to draft a duplicate of schema the page already really has', async () => {
    const restore = stubFetchHtml(
      '<html><head><title>Real Article</title>'
      + '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Real Article"}</script>'
      + `</head><body><article><h1>Real Article</h1><p>${REAL_ARTICLE_PARAGRAPH}</p></article></body></html>`,
    );
    try {
      await assert.rejects(
        () => generate({ siteId: 1, params: { page: 'https://example.com/real', schemaType: 'Article' } }),
        /already has real "Article" schema/i,
      );
    } finally { restore(); }
  });
});

describe('schema generator — listing pages', () => {
  test('refuses (stale) Article schema for a section index', async () => {
    const links = Array.from({ length: 6 }, (_, i) => `<a href="/blog/post-${i}/">Post ${i}</a>`).join('');
    const restore = stubFetchHtml(
      '<html><head><title>Blog</title></head><body><main><h1>Blog</h1>'
      + `<p>${REAL_ARTICLE_PARAGRAPH}</p>${links}</main></body></html>`,
    );
    try {
      await assert.rejects(
        () => generate({ siteId: 1, params: { page: 'https://example.com/blog/', schemaType: 'Article' } }),
        (err) => err.stale === true && /listing/i.test(err.message),
      );
    } finally { restore(); }
  });
});

describe('schema verifyCurrentState (pre-flight)', () => {
  const ARTICLE_HTML = '<html><head><title>T</title>'
    + '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"T"}</script>'
    + `</head><body><article><h1>T</h1><p>${REAL_ARTICLE_PARAGRAPH}</p></article></body></html>`;

  test('already_resolved when the page already carries the recommended type', async () => {
    const restore = stubFetchHtml(ARTICLE_HTML);
    try {
      const r = await verifyCurrentState({ params: { page: 'https://example.com/a', schemaType: 'Article' } });
      assert.equal(r.decision, 'already_resolved');
    } finally { restore(); }
  });

  test('still_valid when the type is genuinely missing', async () => {
    const restore = stubFetchHtml(ARTICLE_HTML);
    try {
      const r = await verifyCurrentState({ params: { page: 'https://example.com/a', schemaType: 'Organization' } });
      assert.equal(r.decision, 'still_valid');
    } finally { restore(); }
  });

  test('still_valid (not resolved) when the page cannot be fetched', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async () => { throw new Error('network down'); };
    try {
      const r = await verifyCurrentState({ params: { page: 'https://example.com/a', schemaType: 'Article' } });
      assert.equal(r.decision, 'still_valid');
    } finally { globalThis.fetch = original; }
  });
});

describe('applyPublishedDate', () => {
  test('uses the old date stated in the page meta, only on articles', () => {
    const { publishedDate } = analyzePage('<meta property="article:published_time" content="2023-05-04T10:00:00Z">', 'https://example.com/blog/a');
    const article = { datePublished: '2026-12-16' };
    applyPublishedDate(article, 'BlogPosting', publishedDate);
    assert.equal(article.datePublished, '2023-05-04');
    const product = {};
    applyPublishedDate(product, 'Product', publishedDate);
    assert.deepEqual(product, {});
    assert.equal(analyzePage('<time datetime="2027-01-01">event</time>', 'https://example.com/e').publishedDate, null);
  });
});

describe('resolvePlaceholders', () => {
  const PLACEHOLDER = '[NEEDS INPUT — not found on the page]';

  test('finds nested placeholders by dotted path', () => {
    const jsonLd = {
      '@type': 'Review',
      author: { name: PLACEHOLDER },
      reviewRating: { ratingValue: PLACEHOLDER, bestRating: '5' },
    };
    const fields = resolvePlaceholders(jsonLd);
    assert.deepEqual(fields.sort(), ['author.name', 'reviewRating.ratingValue']);
  });

  test('a date the page does not state is left out, never set to today, and a real one is kept', () => {
    const jsonLd = { '@type': 'Article', datePublished: PLACEHOLDER, dateModified: '2024-03-01', review: { dateCreated: PLACEHOLDER } };
    assert.deepEqual(resolvePlaceholders(jsonLd), []);
    assert.deepEqual(jsonLd, { '@type': 'Article', dateModified: '2024-03-01', review: {} });
  });

  test('no placeholders when every field is real', () => {
    const jsonLd = { '@type': 'Article', headline: 'Real title' };
    assert.deepEqual(resolvePlaceholders(jsonLd), []);
  });
});

// Regression coverage for a real report: a page with a stale/boilerplate
// "Review" @type already on it (no real reviewer/rating data anywhere in
// the real page content) kept getting offered the same unusable, all-
// placeholder Review draft on every audit run. needsArticleFallback is what
// schema.js's generate() uses to detect that and fall back to Article —
// deliberately type-agnostic (no hardcoded "which fields matter per type"
// list), grounded in the fact that ANY placeholder already blocks
// auto-publish regardless of type, so any non-Article type with even one
// unresolved field falls back, for every type this can ever happen to.
describe('needsArticleFallback', () => {
  test('true for any non-Article type with at least one placeholder', () => {
    assert.equal(needsArticleFallback('Review', ['author.name']), true);
    assert.equal(needsArticleFallback('Product', ['offers.price']), true);
    assert.equal(needsArticleFallback('ContactPage', ['email']), true);
    assert.equal(needsArticleFallback('SomeFutureType', ['anyField']), true);
  });

  test('false when there are no placeholders at all, whatever the type', () => {
    assert.equal(needsArticleFallback('Review', []), false);
    assert.equal(needsArticleFallback('Product', []), false);
  });

  test('false for Article itself, even with placeholders — nowhere left to fall back to', () => {
    assert.equal(needsArticleFallback('Article', ['headline']), false);
  });
});

test('meta.id is still "schema"', () => {
  assert.equal(meta.id, 'schema');
});

describe('dropUnverifiableOptionalFields: optional unverified fields are left out, not a reason to hold the draft', () => {
  const NOTE = '[NEEDS INPUT — not found on the page]';
  test('drops author / image / url that carry a placeholder, keeps real values, lists what it dropped', () => {
    const ld = { '@type': 'Article', headline: 'Real title', author: { '@type': 'Person', name: NOTE }, image: NOTE, url: 'https://x.test/a', publisher: { name: 'Real Co' } };
    assert.deepEqual(dropUnverifiableOptionalFields(ld).sort(), ['author', 'image']);
    assert.deepEqual(ld, { '@type': 'Article', headline: 'Real title', url: 'https://x.test/a', publisher: { name: 'Real Co' } });
    assert.deepEqual(resolvePlaceholders(ld), []);
  });
  test('a placeholder in a field the type is about (headline) is NOT dropped, so the draft is still held', () => {
    const ld = { '@type': 'Article', headline: NOTE, image: NOTE };
    dropUnverifiableOptionalFields(ld);
    assert.deepEqual(resolvePlaceholders(ld), ['headline']);
  });
});
