import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { robotsAllowsAiCrawlers, analyzePage, contentGapsFor, isCompressedEncoding, llmsTxtHasValidStructure, titleKeywordConsistency, inferSchemaType, MAX_INLINE_STYLE_COUNT, MIN_GROUNDING_WORDS, hasSufficientGroundingContent, requireGroundedContent, rebuildFaqContainerText, isListingPage, isDeclaredDuplicate } from './page-content.js';

// Regression coverage for a real false-positive found in production: a
// robots.txt that correctly Allow's every real answer-engine crawler while
// disallowing only Bytespider (a training-data-only scraper, no live
// citation role) was being reported as robotsAllowsAiCrawlers: false,
// wrongly capping a real site's llmsReadiness score and re-surfacing an
// already-fixed "robots.txt blocks AI crawlers" finding on every
// subsequent audit run.

describe('robotsAllowsAiCrawlers RFC 9309 rules (shared evaluator)', () => {
  test('honours Allow rules, own groups and longest match (the old line scan did not)', () => {
    assert.equal(robotsAllowsAiCrawlers('User-agent: *\nDisallow: /\nAllow: /'), true);
    assert.equal(robotsAllowsAiCrawlers('User-agent: *\nDisallow: /\n\nUser-agent: OAI-SearchBot\nAllow: /'), false); // the other bots still fall under *
    assert.equal(robotsAllowsAiCrawlers('User-agent: OAI-SearchBot\nDisallow: /\nAllow: /public/'), false); // root still closed
    assert.equal(robotsAllowsAiCrawlers('User-agent: GPTBot\nDisallow: /private/'), true);
  });
});

describe('robotsAllowsAiCrawlers', () => {
  test('true when every real answer-engine crawler is explicitly allowed, even if Bytespider is disallowed', () => {
    const robotsTxt = [
      'User-agent: *',
      'Allow: /blog/',
      'Disallow: /?*page=',
      'User-agent: GPTBot',
      'Allow: /',
      'User-agent: ClaudeBot',
      'Allow: /',
      'User-agent: PerplexityBot',
      'Allow: /',
      'User-agent: Google-Extended',
      'Allow: /',
      'User-agent: Applebot-Extended',
      'Allow: /',
      'User-agent: Bytespider',
      'Disallow: /',
    ].join('\n');
    assert.equal(robotsAllowsAiCrawlers(robotsTxt), true);
  });

  test('true when CCBot (training-data-only) is disallowed but real answer engines are not mentioned at all', () => {
    const robotsTxt = ['User-agent: *', 'Allow: /', 'User-agent: CCBot', 'Disallow: /'].join('\n');
    assert.equal(robotsAllowsAiCrawlers(robotsTxt), true);
  });

  test('false when a real answer-engine crawler is explicitly disallowed', () => {
    const robotsTxt = ['User-agent: PerplexityBot', 'Disallow: /'].join('\n');
    assert.equal(robotsAllowsAiCrawlers(robotsTxt), false);
  });

  test('blocking only training bots is not flagged', () => {
    const robotsTxt = ['GPTBot', 'ClaudeBot', 'anthropic-ai', 'CCBot', 'Bytespider', 'Applebot-Extended', 'meta-externalagent'].map((b) => `User-agent: ${b}\nDisallow: /`).join('\n\n');
    assert.equal(robotsAllowsAiCrawlers(robotsTxt), true);
  });

  test('blocking OAI-SearchBot is flagged, even with GPTBot allowed', () => {
    assert.equal(robotsAllowsAiCrawlers('User-agent: GPTBot\nAllow: /\n\nUser-agent: OAI-SearchBot\nDisallow: /'), false);
  });

  test('false when the wildcard user-agent blocks everything site-wide', () => {
    const robotsTxt = ['User-agent: *', 'Disallow: /'].join('\n');
    assert.equal(robotsAllowsAiCrawlers(robotsTxt), false);
  });

  test('true for an empty/permissive robots.txt with no disallow rules at all', () => {
    assert.equal(robotsAllowsAiCrawlers('User-agent: *\nAllow: /'), true);
  });

  test('a partial-path disallow (not a bare "/") is not treated as a full block', () => {
    const robotsTxt = ['User-agent: GPTBot', 'Disallow: /admin/'].join('\n');
    assert.equal(robotsAllowsAiCrawlers(robotsTxt), true);
  });

  test('crawler token matching is case-insensitive', () => {
    const robotsTxt = ['User-agent: oai-searchbot', 'Disallow: /'].join('\n');
    assert.equal(robotsAllowsAiCrawlers(robotsTxt), false);
  });
});

// Regression coverage for a real production case (zunkireelabs.com): the
// site's live llms.txt returns 200 with text/plain content-type — passing
// the bare existence check — but is a plain "Key Pages:" list with no "#
// Title" heading and no markdown links, so it doesn't actually follow the
// llms.txt convention and gives AI crawlers nothing structured to parse.
describe('llmsTxtHasValidStructure', () => {
  test('true for a well-formed file: top-level heading plus at least one markdown link', () => {
    const text = '# Acme Inc\n\nAcme sells widgets.\n\n## Key Pages\n- [Pricing](https://acme.com/pricing)';
    assert.equal(llmsTxtHasValidStructure(text), true);
  });

  test('false for a real production example: plain-text list, no heading, no markdown links', () => {
    const text = 'Key Pages:\n- URL: https://zunkireelabs.com/blog Title: Blog Meta Description: Our blog';
    assert.equal(llmsTxtHasValidStructure(text), false);
  });

  test('false when a markdown link exists but there is no top-level heading', () => {
    const text = 'Some intro text.\n- [Pricing](https://acme.com/pricing)';
    assert.equal(llmsTxtHasValidStructure(text), false);
  });

  test('false when a heading exists but there are no markdown links', () => {
    const text = '# Acme Inc\n\nAcme sells widgets. Visit https://acme.com/pricing for pricing.';
    assert.equal(llmsTxtHasValidStructure(text), false);
  });

  test('false for empty or missing content', () => {
    assert.equal(llmsTxtHasValidStructure(''), false);
    assert.equal(llmsTxtHasValidStructure(null), false);
    assert.equal(llmsTxtHasValidStructure(undefined), false);
  });

  test('a "#" inside body text (not at the start of a line) does not count as a heading', () => {
    const text = 'This costs #5 per unit.\n- [Pricing](https://acme.com/pricing)';
    assert.equal(llmsTxtHasValidStructure(text), false);
  });
});

// GEO (Generative Engine Optimization) signals — confirmed via a real
// cross-check against the sibling audit tool's geo checks
// (authorExpertise.js/freshnessSignals.js/reviewRatingSchema.js/
// externalCitations.js): same detection logic, so a page verified by that
// tool and this one agree.
describe('analyzePage — GEO signals', () => {
  const PAGE_URL = 'https://example.com/blog/post';

  test('no author/freshness/review/citation signals on a bare page', () => {
    const html = '<html><body><p>Hello world.</p></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.hasAuthorSignal, false);
    assert.equal(a.hasFreshnessSignal, false);
    assert.equal(a.hasReviewSchema, false);
    assert.equal(a.externalCitationDomainCount, 0);
    assert.equal(a.hasExternalCitations, false);
  });

  test('author schema (JSON-LD) is detected', () => {
    const html = `<html><body><script type="application/ld+json">
      {"@type":"Article","author":{"@type":"Person","name":"Jane Doe"}}
    </script></body></html>`;
    assert.equal(analyzePage(html, PAGE_URL).hasAuthorSignal, true);
  });

  test('a visible byline class is detected without any schema', () => {
    const html = '<html><body><span class="byline">By Jane Doe</span></body></html>';
    assert.equal(analyzePage(html, PAGE_URL).hasAuthorSignal, true);
  });

  test('rel="author" link is detected', () => {
    const html = '<html><body><a rel="author" href="/about">Jane Doe</a></body></html>';
    assert.equal(analyzePage(html, PAGE_URL).hasAuthorSignal, true);
  });

  test('datePublished schema is detected as a freshness signal', () => {
    const html = `<html><body><script type="application/ld+json">
      {"@type":"Article","datePublished":"2026-01-01"}
    </script></body></html>`;
    assert.equal(analyzePage(html, PAGE_URL).hasFreshnessSignal, true);
  });

  test('article:modified_time meta tag is detected as a freshness signal', () => {
    const html = '<html><head><meta property="article:modified_time" content="2026-01-01"></head><body></body></html>';
    assert.equal(analyzePage(html, PAGE_URL).hasFreshnessSignal, true);
  });

  test('a <time datetime> element is detected as a freshness signal', () => {
    const html = '<html><body><time datetime="2026-01-01">Jan 1</time></body></html>';
    assert.equal(analyzePage(html, PAGE_URL).hasFreshnessSignal, true);
  });

  test('Review schema type is detected', () => {
    const html = `<html><body><script type="application/ld+json">
      {"@type":"Review","reviewBody":"Great product"}
    </script></body></html>`;
    assert.equal(analyzePage(html, PAGE_URL).hasReviewSchema, true);
  });

  test('a nested aggregateRating (ratingValue + reviewCount) is detected without an explicit AggregateRating @type', () => {
    const html = `<html><body><script type="application/ld+json">
      {"@type":"Product","aggregateRating":{"ratingValue":"4.5","reviewCount":"120"}}
    </script></body></html>`;
    assert.equal(analyzePage(html, PAGE_URL).hasReviewSchema, true);
  });

  test('a @graph entry is inspected the same as a top-level JSON-LD block', () => {
    const html = `<html><body><script type="application/ld+json">
      {"@context":"https://schema.org","@graph":[{"@type":"Article","author":{"name":"Jane Doe"},"datePublished":"2026-01-01"}]}
    </script></body></html>`;
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.hasAuthorSignal, true);
    assert.equal(a.hasFreshnessSignal, true);
  });

  test('external citations: 2+ distinct outside domains passes, self-links and duplicates never count', () => {
    const html = `<html><body>
      <a href="https://example.com/other-page">self</a>
      <a href="https://wikipedia.org/x">source 1</a>
      <a href="https://wikipedia.org/y">source 1 again, same domain</a>
      <a href="https://nytimes.com/z">source 2</a>
    </body></html>`;
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.externalCitationDomainCount, 2);
    assert.equal(a.hasExternalCitations, true);
  });

  test('external citations: exactly 1 distinct outside domain does not pass the >=2 threshold', () => {
    const html = '<html><body><a href="https://wikipedia.org/x">source</a></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.externalCitationDomainCount, 1);
    assert.equal(a.hasExternalCitations, false);
  });

  // Regression coverage: only the DOMAIN set was ever kept, so nothing
  // could liveness-check a specific citation later — technical-seo-
  // analysis.js's crawlExternalCitations needs the real hrefs themselves.
  test('externalCitationLinks captures the real hrefs, not just their domains, self-links excluded', () => {
    const html = `<html><body>
      <a href="https://example.com/other-page">self</a>
      <a href="https://wikipedia.org/x">source 1</a>
      <a href="https://nytimes.com/z">source 2</a>
    </body></html>`;
    const a = analyzePage(html, PAGE_URL);
    assert.deepEqual(a.externalCitationLinks.sort(), ['https://nytimes.com/z', 'https://wikipedia.org/x']);
  });
});

describe('isCompressedEncoding', () => {
  test('true for gzip, br, and deflate', () => {
    assert.equal(isCompressedEncoding('gzip'), true);
    assert.equal(isCompressedEncoding('br'), true);
    assert.equal(isCompressedEncoding('deflate'), true);
  });

  test('true for a case-different or combined value (e.g. "gzip, br")', () => {
    assert.equal(isCompressedEncoding('GZIP'), true);
    assert.equal(isCompressedEncoding('gzip, br'), true);
  });

  test('false for a missing or non-compressing value', () => {
    assert.equal(isCompressedEncoding(null), false);
    assert.equal(isCompressedEncoding(undefined), false);
    assert.equal(isCompressedEncoding(''), false);
    assert.equal(isCompressedEncoding('identity'), false);
  });
});

describe('contentGapsFor — GEO gap types', () => {
  const baseAnalysis = {
    title: 'A perfectly good title for this page', metaDescription: 'A'.repeat(80),
    hasMetaDescription: true, hasFaq: true, hasSchema: true, h1Count: 1, h2Count: 1,
    hasComparisonContent: true, imagesTotal: 0, imagesWithoutAlt: 0, hasCanonical: true,
    canonicalUrl: null, pageHost: null, hasOpenGraph: true, listCount: 1, questionHeadingCount: 1,
    hasAuthorSignal: true, hasFreshnessSignal: true, hasReviewSchema: true,
    externalCitationDomainCount: 3, hasExternalCitations: true, isArticlePage: true,
  };

  test('no GEO gaps reported when every GEO signal is present', () => {
    const gaps = contentGapsFor(baseAnalysis, []);
    const geoTypes = gaps.map((g) => g.type).filter((t) => t.includes('author') || t.includes('freshness') || t.includes('review') || t.includes('citations'));
    assert.deepEqual(geoTypes, []);
  });

  test('missing author/freshness/review/citation signals each produce their own gap', () => {
    const analysis = { ...baseAnalysis, hasAuthorSignal: false, hasFreshnessSignal: false, hasReviewSchema: false, hasExternalCitations: false, externalCitationDomainCount: 0 };
    const gaps = contentGapsFor(analysis, []).map((g) => g.type);
    assert.ok(gaps.includes('Missing author/expertise signal'));
    assert.ok(gaps.includes('Missing freshness signal'));
    assert.ok(gaps.includes('Missing review/rating schema'));
    assert.ok(gaps.includes('Missing external citations'));
  });
});

describe('contentGapsFor — Missing breadcrumbs gap', () => {
  const baseAnalysis = {
    title: 'A perfectly good title for this page', metaDescription: 'A'.repeat(80),
    hasMetaDescription: true, hasFaq: true, hasSchema: true, h1Count: 1, h2Count: 1,
    hasComparisonContent: true, imagesTotal: 0, imagesWithoutAlt: 0, hasCanonical: true,
    canonicalUrl: null, pageHost: null, hasOpenGraph: true, listCount: 1, questionHeadingCount: 1,
    hasAuthorSignal: true, hasFreshnessSignal: true, hasReviewSchema: true,
    externalCitationDomainCount: 3, hasExternalCitations: true, schemaTypes: [],
  };

  test('flags missing breadcrumbs on a non-root page with no BreadcrumbList schema', () => {
    const gaps = contentGapsFor({ ...baseAnalysis, isRootPage: false }, []).map((g) => g.type);
    assert.ok(gaps.includes('Missing breadcrumbs'));
  });

  test('does not flag missing breadcrumbs on the site root — breadcrumbs.js refuses to draft a trail for it', () => {
    const gaps = contentGapsFor({ ...baseAnalysis, isRootPage: true }, []).map((g) => g.type);
    assert.ok(!gaps.includes('Missing breadcrumbs'));
  });

  test('does not flag missing breadcrumbs on a noindex page: it has no search listing for a trail to appear in', () => {
    const gaps = contentGapsFor({ ...baseAnalysis, isRootPage: false, isNoindex: true }, []).map((g) => g.type);
    assert.ok(!gaps.includes('Missing breadcrumbs'));
  });

  test('does not flag missing breadcrumbs when BreadcrumbList schema is already present', () => {
    const gaps = contentGapsFor({ ...baseAnalysis, isRootPage: false, schemaTypes: ['BreadcrumbList'] }, []).map((g) => g.type);
    assert.ok(!gaps.includes('Missing breadcrumbs'));
  });
});

describe('titleKeywordConsistency', () => {
  test('not checked when the title is empty or only stopwords', () => {
    assert.equal(titleKeywordConsistency('', 'some body text').checked, false);
    assert.equal(titleKeywordConsistency('The And Of', 'some body text').checked, false);
  });

  test('ratio 1 when every real title keyword appears in the body', () => {
    const result = titleKeywordConsistency('Best Hiking Boots for Winter', 'Our best winter hiking boots are built for cold trails.');
    assert.equal(result.checked, true);
    assert.equal(result.ratio, 1);
    assert.deepEqual(result.missingWords, []);
  });

  test('ratio reflects the fraction of title keywords missing from the body, case-insensitively', () => {
    const result = titleKeywordConsistency('Best Scuba Diving Gear', 'This page talks about hiking boots only.');
    assert.equal(result.checked, true);
    assert.ok(result.ratio < 0.5);
    assert.ok(result.missingWords.includes('scuba'));
    assert.ok(result.missingWords.includes('diving'));
  });
});

describe('contentGapsFor — Keyword consistency gap', () => {
  const baseAnalysis = {
    title: 'A perfectly good title for this page', metaDescription: 'A'.repeat(80),
    hasMetaDescription: true, hasFaq: true, hasSchema: true, h1Count: 1, h2Count: 1,
    hasComparisonContent: true, imagesTotal: 0, imagesWithoutAlt: 0, hasCanonical: true,
    canonicalUrl: null, pageHost: null, hasOpenGraph: true, listCount: 1, questionHeadingCount: 1,
    hasAuthorSignal: true, hasFreshnessSignal: true, hasReviewSchema: true,
    externalCitationDomainCount: 3, hasExternalCitations: true,
    bodyText: 'A perfectly good page about this exact title and topic, written in full.',
  };

  test('no gap when the title\'s real keywords show up in the body', () => {
    const gaps = contentGapsFor(baseAnalysis, []).map((g) => g.type);
    assert.ok(!gaps.includes('Keyword consistency'));
  });

  test('flags a gap when the title\'s keywords are absent from the body', () => {
    const analysis = { ...baseAnalysis, title: 'Scuba Diving Equipment Reviews', bodyText: 'This page is actually about hiking trails and camping gear.' };
    const gaps = contentGapsFor(analysis, []).map((g) => g.type);
    assert.ok(gaps.includes('Keyword consistency'));
  });
});

// Regression coverage for a real false positive found in production
// (zunkireelabs.com, 2026-09-12): a nav link written as the full path plus a
// same-page anchor ("/services/#ai") — not a bare "#ai" — was being crawled
// and stored as its own page. Every fragment variant then fetches identical
// HTML, which duplicate-content.js reads as N pages sharing one content
// hash: a detector artifact, not a real duplicate-content editorial call.
describe('analyzePage — internalLinks fragment stripping', () => {
  test('a same-page anchor written as a full path is normalized to the fragment-free URL', () => {
    const html = '<html><body><a href="/services/#ai">AI</a><a href="/services/#data">Data</a></body></html>';
    const { internalLinks } = analyzePage(html, 'https://example.com/services/');
    assert.deepEqual(internalLinks, ['https://example.com/services/', 'https://example.com/services/']);
  });

  test('a bare same-page anchor ("#ai") is still excluded entirely, not just stripped', () => {
    const html = '<html><body><a href="#ai">AI</a></body></html>';
    const { internalLinks } = analyzePage(html, 'https://example.com/services/');
    assert.deepEqual(internalLinks, []);
  });
});

describe('analyzePage — isRootPage', () => {
  const html = '<html><body><p>Hello world.</p></body></html>';

  test('true for the bare domain root', () => {
    assert.equal(analyzePage(html, 'https://example.com/').isRootPage, true);
    assert.equal(analyzePage(html, 'https://example.com').isRootPage, true);
  });

  test('false for any real subpath', () => {
    assert.equal(analyzePage(html, 'https://example.com/about/').isRootPage, false);
  });
});

describe('analyzePage — page-weight signals', () => {
  test('counts elements with a style="" attribute', () => {
    const html = `<html><head><title>T</title></head><body>${'<div style="color:red">x</div>'.repeat(3)}<p>no style here</p></body></html>`;
    const analysis = analyzePage(html, 'https://example.com/');
    assert.equal(analysis.inlineStyleCount, 3);
  });

  test('reports the real byte size of the fetched HTML', () => {
    const html = '<html><head><title>T</title></head><body>hello</body></html>';
    const analysis = analyzePage(html, 'https://example.com/');
    assert.equal(analysis.htmlByteSize, Buffer.byteLength(html, 'utf8'));
  });

  test('MAX_INLINE_STYLE_COUNT is a positive threshold', () => {
    assert.ok(MAX_INLINE_STYLE_COUNT > 0);
  });
});

// Regression coverage for a real systemic bug: analyzePage()'s bodyText
// used to be a raw `$('body').text()` with no boilerplate stripping and no
// content-container targeting, so it always included nav/header/footer
// text verbatim — every LLM generator that grounds itself in bodyText
// (schema, faq, qa-content, meta-title, expand-content, internal-links,
// translation, open-graph) inherited that risk. These tests pin the fixed
// behavior directly, since analyzePage() is pure (takes an html string, no
// network) and every consuming generator's own test just stubs fetch to
// reach this same code path.
describe('analyzePage — main content extraction', () => {
  const REAL_PARAGRAPH = 'This is a real, substantial paragraph of genuine article content about the topic at hand, '
    + 'written with enough real words to clear the grounding floor for a realistic test of extraction behavior. '.repeat(3);
  const NAV = '<nav><a href="/">Home</a><a href="/about">About</a><a href="/contact">Contact</a><a href="/pricing">Pricing</a></nav>';
  const FOOTER = '<footer>Copyright 2026 Example Co. All rights reserved. Privacy Policy | Terms of Service</footer>';

  test('bodyText excludes nav/header/footer text even when a real <article> exists', () => {
    const html = `<html><head><title>T</title></head><body>${NAV}` +
      `<header><div class="site-header">Example Co</div></header>` +
      `<article><h1>Real Article</h1><p>${REAL_PARAGRAPH}</p></article>${FOOTER}</body></html>`;
    const { bodyText, mainContentSelector } = analyzePage(html, 'https://example.com/page');
    assert.ok(!/Home|About|Contact|Pricing/.test(bodyText), 'nav links leaked into bodyText');
    assert.ok(!/Copyright|Privacy Policy|Terms of Service/.test(bodyText), 'footer text leaked into bodyText');
    assert.ok(!/Example Co/.test(bodyText) || bodyText.includes('Real Article'), 'site-header leaked into bodyText');
    assert.ok(bodyText.includes('Real Article'));
    assert.equal(mainContentSelector, 'article');
  });

  test('prefers a real content container (main/article) over sibling boilerplate', () => {
    const html = `<html><head><title>T</title></head><body>${NAV}` +
      `<main><h1>Main Heading</h1><p>${REAL_PARAGRAPH}</p></main>${FOOTER}</body></html>`;
    const { bodyText, mainContentSelector, wordCount } = analyzePage(html, 'https://example.com/page');
    assert.equal(mainContentSelector, 'main');
    assert.ok(bodyText.includes('Main Heading'));
    assert.ok(wordCount >= MIN_GROUNDING_WORDS);
  });

  test('falls back to the stripped whole body (still boilerplate-free) when no content container matches', () => {
    const html = `<html><head><title>T</title></head><body>${NAV}` +
      `<div><p>${REAL_PARAGRAPH}</p></div>${FOOTER}</body></html>`;
    const { bodyText, mainContentSelector } = analyzePage(html, 'https://example.com/page');
    assert.equal(mainContentSelector, null);
    assert.ok(bodyText.includes('substantial paragraph'));
    assert.ok(!/Copyright|Home.*About.*Contact/.test(bodyText));
  });

  test('a genuinely nav/footer-only page (no real content anywhere) produces a thin bodyText, not boilerplate text', () => {
    const html = `<html><head><title>T</title></head><body>${NAV}${FOOTER}</body></html>`;
    const { bodyText, wordCount } = analyzePage(html, 'https://example.com/page');
    assert.ok(!/Home|Copyright/.test(bodyText));
    assert.ok(wordCount < MIN_GROUNDING_WORDS);
  });
});

describe('hasSufficientGroundingContent / requireGroundedContent', () => {
  test('false/throws below MIN_GROUNDING_WORDS', () => {
    assert.equal(hasSufficientGroundingContent({ wordCount: MIN_GROUNDING_WORDS - 1 }), false);
    assert.throws(() => requireGroundedContent({ wordCount: 5 }, { generatorId: 'schema' }), /not enough real page content/i);
  });

  test('declining a page with no real text is a refusal, not a generator failure', () => {
    let thrown;
    try { requireGroundedContent({ wordCount: 5 }, { generatorId: 'internal-links' }); } catch (e) { thrown = e; }
    assert.equal(thrown?.refusal, true);
    assert.equal(thrown?.userFacing, true);
  });

  test('true/does not throw at or above MIN_GROUNDING_WORDS', () => {
    assert.equal(hasSufficientGroundingContent({ wordCount: MIN_GROUNDING_WORDS }), true);
    assert.doesNotThrow(() => requireGroundedContent({ wordCount: MIN_GROUNDING_WORDS + 10 }, { generatorId: 'schema' }));
  });

  test('null/undefined analysis is treated as insufficient, not a crash', () => {
    assert.equal(hasSufficientGroundingContent(null), false);
    assert.throws(() => requireGroundedContent(null, { generatorId: 'faq' }));
  });
});

describe('analyzePage — duplicate/invalid structured data (Phase 3 technical checks)', () => {
  const PAGE_URL = 'https://example.com/product';

  test('two independent blocks of the same @type are flagged as duplicates', () => {
    const html = `<html><body>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"A"}</script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"B"}</script>
    </body></html>`;
    const a = analyzePage(html, PAGE_URL);
    assert.deepEqual(a.duplicateSchemaTypes, ['Product']);
  });

  test('two different @types are not flagged as duplicates', () => {
    const html = `<html><body>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Product","name":"A"}</script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"B"}</script>
    </body></html>`;
    const a = analyzePage(html, PAGE_URL);
    assert.deepEqual(a.duplicateSchemaTypes, []);
  });

  describe('distinct @ids are distinct entities (a head office and a branch are both LocalBusiness)', () => {
    const wrap = (...blocks) => `<html><body>${blocks.map((b) => `<script type="application/ld+json">${JSON.stringify(b)}</script>`).join('')}</body></html>`;
    test('the Admizz shape: two LocalBusiness nodes in one @graph, each with its own @id, are NOT duplicates', () => {
      const a = analyzePage(wrap({ '@context': 'https://schema.org', '@graph': [
        { '@type': 'LocalBusiness', '@id': 'https://x.test/#office-kathmandu', name: 'X Kathmandu' },
        { '@type': 'LocalBusiness', '@id': 'https://x.test/#office-bengaluru', name: 'X Bengaluru' },
      ] }), PAGE_URL);
      assert.deepEqual(a.duplicateSchemaTypes, []);
    });
    test('the same holds across separate script tags and for other types (Person, Product, Event)', () => {
      for (const type of ['Person', 'Product', 'Event', 'LocalBusiness']) {
        const a = analyzePage(wrap({ '@type': type, '@id': '#a', name: 'A' }, { '@type': type, '@id': '#b', name: 'B' }), PAGE_URL);
        assert.deepEqual(a.duplicateSchemaTypes, [], type);
      }
    });
    test('the SAME @id described twice IS a duplicate', () => {
      const a = analyzePage(wrap({ '@type': 'LocalBusiness', '@id': '#a', name: 'A' }, { '@type': 'LocalBusiness', '@id': '#a', name: 'A again' }), PAGE_URL);
      assert.deepEqual(a.duplicateSchemaTypes, ['LocalBusiness']);
    });
    test('an unlabelled node next to a labelled one cannot be told apart, so it is still flagged', () => {
      const a = analyzePage(wrap({ '@type': 'Organization', '@id': '#a', name: 'A' }, { '@type': 'Organization', name: 'B' }), PAGE_URL);
      assert.deepEqual(a.duplicateSchemaTypes, ['Organization']);
    });
    test('a whitespace-only or non-string @id counts as no @id', () => {
      const a = analyzePage(wrap({ '@type': 'Product', '@id': '  ', name: 'A' }, { '@type': 'Product', '@id': 5, name: 'B' }), PAGE_URL);
      assert.deepEqual(a.duplicateSchemaTypes, ['Product']);
    });
  });

  // The fabrication loop, cut at its source. This app's own
  // schema-repair-inject.js writes `<script type="application/ld+json"></script>`
  // when it removes a duplicate. `JSON.parse('')` throws, so this function
  // recorded every one of those as MALFORMED — manufacturing findings against
  // the app's own output. schema-repair.js then fed the empty string to an LLM
  // that, with nothing to repair, invented schema outright ("John Doe",
  // johndoe@example.com, "123 Main St, Anytown"). An empty JSON-LD tag is
  // inert; it is not malformed.
  test('an EMPTY json-ld tag is inert, not malformed — it must never become a repair candidate', () => {
    const html = `<html><body>
      <script type="application/ld+json"></script>
      <script type="application/ld+json">   </script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Real"}</script>
    </body></html>`;
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.malformedJsonLdBlocks, 0, 'an empty tag is not a defect to repair');
    assert.deepEqual(a.malformedSchemaBlocks, [], 'and must never reach schema-repair as an anchor');
    assert.ok(a.schemaTypes.includes('Organization'), 'the real block beside it is still read normally');
  });

  test('malformed JSON-LD is counted, not thrown, and does not poison other blocks', () => {
    const html = `<html><body>
      <script type="application/ld+json">{ not valid json </script>
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"Organization","name":"Real"}</script>
    </body></html>`;
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.malformedJsonLdBlocks, 1);
    assert.ok(a.schemaTypes.includes('Organization'));
  });
});

describe('analyzePage — imagesMissingAlt (alt-text.js grounding)', () => {
  const PAGE_URL = 'https://example.com/gallery';

  test('images with real alt text are excluded', () => {
    const html = '<html><body><img src="/a.jpg" alt="A real description"></body></html>';
    assert.deepEqual(analyzePage(html, PAGE_URL).imagesMissingAlt, []);
  });

  test('an image missing alt captures its src and nearest heading as context', () => {
    const html = '<html><body><h2>Product Gallery</h2><img src="/shoe.jpg"></body></html>';
    const images = analyzePage(html, PAGE_URL).imagesMissingAlt;
    assert.equal(images.length, 1);
    assert.equal(images[0].src, '/shoe.jpg');
    assert.equal(images[0].nearbyText, 'Product Gallery');
  });

  test('a figcaption takes priority over a page heading', () => {
    const html = '<html><body><h2>Gallery</h2><figure><img src="/x.jpg"><figcaption>Real caption text</figcaption></figure></body></html>';
    const images = analyzePage(html, PAGE_URL).imagesMissingAlt;
    assert.equal(images[0].nearbyText, 'Real caption text');
  });

  // Regression: a lazy-loaded/srcset-only <img> with no src/data-src still
  // has a real, patchable originalTag — dropping it here (on missing src)
  // used to make alt-text.js's generator see 0 images while the "Missing
  // alt text" finding it was drafting for still said N/M, a guaranteed-to-
  // fail recommendation shown as SAFE — AUTO-ELIGIBLE. src is only a
  // best-effort filename hint for the LLM prompt, not the patch anchor.
  test('an image with no extractable src is still included (originalTag is the real anchor)', () => {
    const html = '<html><body><img srcset="/a-2x.jpg 2x, /a-3x.jpg 3x" data-lazy="/a.jpg"></body></html>';
    const images = analyzePage(html, PAGE_URL).imagesMissingAlt;
    assert.equal(images.length, 1);
    assert.equal(images[0].src, '');
    assert.ok(images[0].originalTag.includes('srcset='));
  });

  // Regression, real production bug (Zunkiree Labs, drafts 1608/2387/2422/
  // 2950, confirmed 2026-09-22): a purely decorative image with alt="" AND
  // aria-hidden="true" is NOT missing alt text — that pairing is the
  // correct, complete accessibility treatment (assistive tech already skips
  // it). alt-text.js kept drafting real captions for a decorative hero image
  // shared across multiple service pages, and the apply-time safety check
  // correctly refused every one (it wasn't the page's own registered hero)
  // — the real fix is never treating an aria-hidden image as needing a
  // caption in the first place.
  test('a decorative image (alt="" + aria-hidden="true") is excluded, not flagged as missing alt text', () => {
    const html = '<html><body><img src="/decor.webp" alt="" aria-hidden="true" class="absolute inset-0"></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.deepEqual(a.imagesMissingAlt, []);
    assert.equal(a.imagesWithoutAlt, 0);
  });

  test('aria-hidden alone (with alt already present) is unaffected — still excluded from missing, same as before', () => {
    const html = '<html><body><img src="/decor.webp" alt="Decorative background" aria-hidden="true"></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.deepEqual(a.imagesMissingAlt, []);
  });

  test('aria-hidden="false" (explicitly not hidden) still gets flagged if alt is missing', () => {
    const html = '<html><body><img src="/real.jpg" aria-hidden="false"></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.imagesMissingAlt.length, 1);
    assert.equal(a.imagesWithoutAlt, 1);
  });
});

// Regression coverage: page-content.js used to only COUNT malformed JSON-LD
// blocks (malformedJsonLdBlocks) and detect duplicate @types
// (duplicateSchemaTypes) with no generator able to act on either — the real
// raw text captured here (malformedSchemaBlocks/schemaScriptBlocks) is what
// generators/schema-repair.js needs to both feed an LLM correction and
// later find verbatim in the site's real source to patch.
describe('analyzePage — structured-data repair signals', () => {
  const PAGE_URL = 'https://example.com/blog/post';

  test('a malformed JSON-LD block is counted and its raw text captured', () => {
    const html = '<html><head><script type="application/ld+json">{"@type": "Article", headline: "missing quotes"}</script></head><body></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.malformedJsonLdBlocks, 1);
    assert.equal(a.malformedSchemaBlocks.length, 1);
    assert.match(a.malformedSchemaBlocks[0], /missing quotes/);
  });

  test('schemaScriptBlocks captures one entry per real script tag, in document order, with its real types', () => {
    const html = '<html><head>'
      + '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"First"}</script>'
      + '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Second"}</script>'
      + '</head><body></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.schemaScriptBlocks.length, 2);
    assert.deepEqual(a.schemaScriptBlocks[0].types, ['Article']);
    assert.match(a.schemaScriptBlocks[1].raw, /"headline":"Second"/);
    assert.deepEqual(a.duplicateSchemaTypes, ['Article']);
  });

  test('no false positives on a page with clean, non-duplicate schema', () => {
    const html = '<html><head><script type="application/ld+json">{"@context":"https://schema.org","@type":"Article","headline":"Real"}</script></head><body></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.malformedJsonLdBlocks, 0);
    assert.deepEqual(a.malformedSchemaBlocks, []);
    assert.deepEqual(a.duplicateSchemaTypes, []);
  });
});

// Regression coverage for a real production bug: a comparison table shipped
// as raw pipe-delimited text still failed content-integrity-repair.js's
// raw-text-table fix whenever the table shared its <p> with an ordinary
// lead-in sentence ("...here's a breakdown: | Feature | ...") — a real,
// common shape a writer/LLM produces — because the old `clean` check
// required the ENTIRE block to be table-shaped, no prose at all.
describe('analyzePage — rawTextTableBlocks (raw-text-table detection)', () => {
  const PAGE_URL = 'https://example.com/resources/report';

  test('a pure pipe-table block (no prose) is still clean, with no before/after text', () => {
    const html = '<html><body><p>Feature | Plan A | Plan B\nPrice | $10 | $20\nSupport | Email | Phone</p></body></html>';
    const a = analyzePage(html, PAGE_URL);
    const block = a.rawTextTableBlocks[0];
    assert.equal(block.clean, true);
    assert.equal(block.beforeText, null);
    assert.equal(block.afterText, null);
    assert.deepEqual(block.rows[0], ['Feature', 'Plan A', 'Plan B']);
  });

  test('a lead-in sentence sharing the paragraph with the table is extracted, not treated as irregular', () => {
    const html = '<html><body><p>Here is a breakdown of the key differences:\n'
      + '| Feature | AI-Native Search | Traditional Keyword Search |\n'
      + '|---|---|---|\n'
      + '| User Intent | Understands intent | Matches terms |\n'
      + '| Response Type | Direct answers | Ranked links |'
      + '</p></body></html>';
    const a = analyzePage(html, PAGE_URL);
    const block = a.rawTextTableBlocks[0];
    assert.equal(block.clean, true);
    assert.equal(block.beforeText, 'Here is a breakdown of the key differences:');
    assert.equal(block.afterText, null);
    assert.deepEqual(block.rows[0], ['Feature', 'AI-Native Search', 'Traditional Keyword Search']);
    assert.deepEqual(block.rows[1], ['User Intent', 'Understands intent', 'Matches terms']);
  });

  test('trailing prose after the table is captured as afterText', () => {
    const html = '<html><body><p>'
      + '| Feature | Plan A | Plan B |\n'
      + '| Price | $10 | $20 |\n'
      + '| Support | Email | Phone |\n'
      + 'Contact sales for enterprise pricing.'
      + '</p></body></html>';
    const a = analyzePage(html, PAGE_URL);
    const block = a.rawTextTableBlocks[0];
    assert.equal(block.clean, true);
    assert.equal(block.beforeText, null);
    assert.equal(block.afterText, 'Contact sales for enterprise pricing.');
  });

  test('prose interleaved BETWEEN table rows (not just around them) stays irregular', () => {
    const html = '<html><body><p>Some prose here.\nFeature | Plan A | Extra\nMore prose in between.\nPrice | $10 | $20\nSupport | Email | Phone</p></body></html>';
    const a = analyzePage(html, PAGE_URL);
    assert.equal(a.rawTextTableBlocks.find((b) => b.clean), undefined);
  });
});

// Regression coverage for the wrong-@type bug: inferSchemaType used to end in
// `return 'Article'`, so every page that didn't match one of five hardcoded
// ENGLISH path words got an Article recommendation — and since the `schema`
// generator is SAFE-tier (agents/lib/risk-tiers.js) and generators/schema.js
// only validates field VALUES, that wrong @type could reach a tenant's live
// site unattended. Abstaining (null) is the only correct answer when the
// page's own evidence doesn't support a type.
describe('inferSchemaType', () => {
  test('abstains rather than guessing Article for a page with no type evidence', () => {
    assert.equal(inferSchemaType('https://example.com/pricing', []), null);
    assert.equal(inferSchemaType('https://example.com/services/booking', []), null);
    assert.equal(inferSchemaType('https://example.com/team', []), null);
  });

  test('abstains on a non-English site, where no path hint can ever match', () => {
    // The exact case the English regexes silently mistyped as Article for
    // every page on the site.
    assert.equal(inferSchemaType('https://example.de/produkte/wanderstiefel', []), null);
    assert.equal(inferSchemaType('https://example.fr/a-propos', []), null);
    assert.equal(inferSchemaType('https://example.jp/よくある質問', []), null);
  });

  test('abstains on an unparseable URL instead of falling back to a default', () => {
    assert.equal(inferSchemaType('not a url', []), null);
  });

  test('a real non-boilerplate @type already on the page wins over everything else', () => {
    assert.equal(inferSchemaType('https://example.com/blog/post', ['Course']), 'Course');
    // Site-wide boilerplate says nothing about THIS page, so it is skipped.
    assert.equal(inferSchemaType('https://example.com/pricing', ['Organization', 'WebSite']), null);
  });

  test('og:type is real page-declared evidence and works with no English in the URL', () => {
    assert.equal(inferSchemaType('https://example.de/beitrag/xyz', [], { openGraphType: 'article' }), 'Article');
    assert.equal(inferSchemaType('https://example.de/xyz', [], { openGraphType: 'product' }), 'Product');
    // 'website' is the near-universal default and says nothing page-specific.
    assert.equal(inferSchemaType('https://example.de/xyz', [], { openGraphType: 'website' }), null);
  });

  test('still returns the types it can honestly derive', () => {
    assert.equal(inferSchemaType('https://example.com/', []), 'Organization');
    assert.equal(inferSchemaType('https://example.com/products/hat', []), 'Product');
    assert.equal(inferSchemaType('https://example.com/faq', []), 'FAQPage');
    assert.equal(inferSchemaType('https://example.com/blog/post', []), 'Article');
  });
});

describe('analyzePage — faqContainerHtml (content-integrity-repair anchor)', () => {
  test('captures the one qualifying FAQ container\'s exact outerHTML', () => {
    const html = '<html><body><div id="faq"><button>What is X?</button><button>How does Y work?</button></div></body></html>';
    const a = analyzePage(html, 'https://example.com/x');
    assert.equal(a.faqContainerHtml, '<div id="faq"><button>What is X?</button><button>How does Y work?</button></div>');
  });

  test('stays null when there are two qualifying FAQ containers — no single unambiguous anchor', () => {
    const html = '<html><body>'
      + '<div class="faq-a"><button>What is X?</button><button>How does Y work?</button></div>'
      + '<div id="faq-b"><button>What is Z?</button><button>Who does W?</button></div>'
      + '</body></html>';
    const a = analyzePage(html, 'https://example.com/x');
    assert.equal(a.faqContainerHtml, null);
  });

  test('stays null when no FAQ-marked container qualifies at all', () => {
    const a = analyzePage('<html><body><p>No FAQ here.</p></body></html>', 'https://example.com/x');
    assert.equal(a.faqContainerHtml, null);
  });
});

describe('rebuildFaqContainerText', () => {
  test('swaps question/answer text via aria-controls, leaving every other byte of the container untouched', () => {
    const container = '<div id="faq"><button aria-controls="a1">Old question?</button><div id="a1">Old answer.</div></div>';
    const out = rebuildFaqContainerText(container, [{ question: 'New question?', answer: 'New answer.' }]);
    assert.equal(out, '<div id="faq"><button aria-controls="a1">New question?</button><div id="a1">New answer.</div></div>');
  });

  test('swaps question/answer text via a dt/dd pair', () => {
    const container = '<dl><dt>Old question?</dt><dd>Old answer.</dd></dl>';
    const out = rebuildFaqContainerText(container, [{ question: 'New question?', answer: 'New answer.' }]);
    assert.equal(out, '<dl><dt>New question?</dt><dd>New answer.</dd></dl>');
  });

  test('refuses (returns null) when the item count does not match the container\'s real question count', () => {
    const container = '<div id="faq"><button aria-controls="a1">Q1?</button><div id="a1">A1.</div><button aria-controls="a2">Q2?</button><div id="a2">A2.</div></div>';
    assert.equal(rebuildFaqContainerText(container, [{ question: 'Only one?', answer: 'One answer.' }]), null);
  });

  test('refuses (returns null) for an unsupported answer shape (details/summary) rather than risk destroying nested markup', () => {
    const container = '<details><summary>Old question?</summary><p>Old <strong>answer</strong>.</p></details>';
    assert.equal(rebuildFaqContainerText(container, [{ question: 'New question?', answer: 'New answer.' }]), null);
  });

  test('refuses (returns null) rather than overwrite a question element that has real nested markup', () => {
    const container = '<div id="faq"><button aria-controls="a1"><em>Old</em> question?</button><div id="a1">Old answer.</div></div>';
    assert.equal(rebuildFaqContainerText(container, [{ question: 'New question?', answer: 'New answer.' }]), null);
  });
});

describe('analyzePage openGraphType', () => {
  test('captures the page\'s own og:type declaration, null when absent', () => {
    const withOg = '<html><head><meta property="og:type" content="product"></head><body></body></html>';
    assert.equal(analyzePage(withOg, 'https://example.com/x').openGraphType, 'product');
    assert.equal(analyzePage('<html><head></head><body></body></html>', 'https://example.com/x').openGraphType, null);
  });
});

// Detector false-positive fixes (2026-10 audit): every case below was a real
// live-site shape the old detector misread.
const faqSchema = (n) => `<script type="application/ld+json">${JSON.stringify({
  '@context': 'https://schema.org', '@type': 'FAQPage',
  mainEntity: Array.from({ length: n }, (_, i) => ({ '@type': 'Question', name: `Q${i}?`, acceptedAnswer: { '@type': 'Answer', text: 'A' } })),
})}</script>`;

describe('analyzePage — faqSchemaWithoutVisible abstains on any visible FAQ shape', () => {
  const wrap = (body, head = faqSchema(2)) => `<html><head>${head}</head><body>${body}</body></html>`;

  test('asserts zero only when no FAQ-shaped content exists at all', () => {
    const a = analyzePage(wrap('<h1>Hi</h1><p>Plain page text.</p>'), 'https://example.com/x');
    assert.equal(a.faqSchemaWithoutVisible, true);
  });

  test('h3 questions with <p> answers (platform FAQ output) count as a visible FAQ', () => {
    const a = analyzePage(wrap('<h2>Questions</h2><h3>What is it?</h3><p>Thing.</p><h3>How much?</h3><p>Little.</p>'), 'https://example.com/x');
    assert.equal(a.faqSchemaWithoutVisible, false);
  });

  test('<p><strong>Question?</strong> pairs count as a visible FAQ', () => {
    const a = analyzePage(wrap('<p><strong>Do you ship?</strong></p><p>Yes.</p>'), 'https://example.com/x');
    assert.equal(a.faqSchemaWithoutVisible, false);
  });

  test('a visible "Frequently asked questions" heading counts even without ?-terminated questions', () => {
    const a = analyzePage(wrap('<h2>Frequently asked questions</h2><div>Answer blocks</div>'), 'https://example.com/x');
    assert.equal(a.faqSchemaWithoutVisible, false);
  });

  test('<summary>Q?<span>+</span> — decorative child text no longer breaks the "?" check', () => {
    const a = analyzePage(wrap('<details><summary>What is it?<span>+</span></summary>It is a thing.</details><details><summary>Why?<span class="icon">▾</span></summary>Because.</details>'), 'https://example.com/x');
    assert.equal(a.faqVisibleQuestionCount, 2);
    assert.equal(a.faqSchemaWithoutVisible, false);
    assert.equal(a.faqVisibleItems[0].question, 'What is it?');
  });
});

describe('analyzePage — multiple FAQPage blocks', () => {
  test('compares against each block: a second block that disagrees is a mismatch', () => {
    const body = '<h2>FAQ</h2><details><summary>A?</summary>a</details><details><summary>B?</summary>b</details>';
    const a = analyzePage(`<html><head>${faqSchema(2)}${faqSchema(5)}</head><body>${body}</body></html>`, 'https://example.com/x');
    assert.equal(a.faqPageBlockCount, 2);
    assert.deepEqual(a.faqSchemaBlockCounts, [2, 5]);
    assert.equal(a.faqCountMismatch, true);
    assert.equal(a.faqSchemaSimple, false, 'two blocks: never offer the single-block auto-resync');
  });

  test('one matching block is not a mismatch', () => {
    const body = '<details><summary>A?</summary>a</details><details><summary>B?</summary>b</details>';
    const a = analyzePage(`<html><head>${faqSchema(2)}</head><body>${body}</body></html>`, 'https://example.com/x');
    assert.equal(a.faqCountMismatch, false);
  });
});

describe('analyzePage — empty-interactive accessibility names', () => {
  const count = (body) => analyzePage(`<html><body>${body}</body></html>`, 'https://example.com/').emptyInteractiveElements;
  test('truly empty button and link are counted', () => {
    assert.equal(count('<button></button><a href="/x"></a>'), 2);
  });
  test('framework-bound names (x-text, :aria-label, v-text, {{ }}) are named', () => {
    assert.equal(count('<button x-text="label"></button><button :aria-label="l"></button><a href="/x" v-text="t"></a><button>{{ count }}</button>'), 0);
  });
  test('an id\'d, empty control is JS-populated and skipped', () => {
    assert.equal(count('<button id="cart-count"></button><a href="/c" id="cart"></a>'), 0);
  });
});

describe('analyzePage — viewportBlocksZoom parses maximum-scale numerically', () => {
  const blocks = (content) => analyzePage(`<html><head><meta name="viewport" content="${content}"></head><body></body></html>`, 'https://example.com/').viewportBlocksZoom;
  test('maximum-scale=1.5 does not block zoom', () => assert.equal(blocks('width=device-width, maximum-scale=1.5'), false));
  test('maximum-scale=5 does not block zoom', () => assert.equal(blocks('width=device-width, maximum-scale=5'), false));
  test('maximum-scale=1 and 1.0 and 0.5 block zoom', () => {
    assert.equal(blocks('width=device-width, maximum-scale=1'), true);
    assert.equal(blocks('width=device-width, maximum-scale=1.0'), true);
    assert.equal(blocks('width=device-width, maximum-scale=0.5'), true);
  });
  test('user-scalable=no still blocks zoom', () => assert.equal(blocks('width=device-width, user-scalable=no'), true));
});

describe('contentGapsFor — false-positive gates', () => {
  const base = {
    title: 'A perfectly good title for this page', metaDescription: 'A'.repeat(80),
    hasMetaDescription: true, hasFaq: true, hasSchema: true, h1Count: 1, h2Count: 1,
    hasComparisonContent: true, imagesTotal: 0, imagesWithoutAlt: 0, hasCanonical: true,
    canonicalUrl: null, pageHost: null, hasOpenGraph: true, listCount: 1, questionHeadingCount: 1,
    hasAuthorSignal: true, hasFreshnessSignal: true, hasReviewSchema: true,
    externalCitationDomainCount: 3, hasExternalCitations: true, isRootPage: true,
  };
  const types = (a, q = []) => contentGapsFor(a, q).map((g) => g.type);

  test('canonical www vs apex is not a different domain', () => {
    const t = types({ ...base, canonicalUrl: 'https://example.com/p', pageHost: 'www.example.com' });
    assert.ok(!t.includes('Canonical points to a different domain'));
  });
  test('a genuinely different canonical domain is still flagged', () => {
    const t = types({ ...base, canonicalUrl: 'https://other.com/p', pageHost: 'www.example.com' });
    assert.ok(t.includes('Canonical points to a different domain'));
  });
  test('a page that 3xx\'d is skipped for the cross-domain canonical check', () => {
    const t = types({ ...base, canonicalUrl: 'https://other.com/p', pageHost: 'example.com', wasRedirected: true });
    assert.ok(!t.includes('Canonical points to a different domain'));
  });
  test('keyword consistency: skipped when bodyText is a narrow sub-container pick', () => {
    const a = { ...base, title: 'Scuba Diving Equipment Reviews', bodyText: 'Totally unrelated narrow sidebar block.', mainContentSelector: 'article' };
    assert.ok(!types(a).includes('Keyword consistency'));
  });
  test('keyword consistency: tested against the full-text result when provided', () => {
    const covered = { ...base, title: 'Scuba Diving Equipment Reviews', bodyText: 'narrow', mainContentSelector: 'main', keywordConsistency: titleKeywordConsistency('Scuba Diving Equipment Reviews', 'scuba diving equipment reviews everywhere') };
    assert.ok(!types(covered).includes('Keyword consistency'));
  });
  test('analyzePage computes keyword consistency over the full text, not the first container', () => {
    const filler = 'lorem ipsum dolor sit amet '.repeat(12);
    const html = `<html><head><title>Scuba Diving Equipment Reviews</title></head><body><main>${filler}</main><section><h2>Scuba diving equipment reviews</h2></section></body></html>`;
    const a = analyzePage(html, 'https://example.com/x');
    assert.equal(a.mainContentSelector, 'main');
    assert.ok(a.keywordConsistency.ratio >= 0.5);
  });
  test('Missing FAQ is not asked of a legal page, or a page with a visible FAQ', () => {
    assert.ok(!types({ ...base, hasFaq: false, isLegalPage: true }).includes('Missing FAQ'));
    assert.ok(!types({ ...base, hasFaq: false, hasVisibleFaqContent: true }).includes('Missing FAQ'));
    assert.ok(types({ ...base, hasFaq: false }).includes('Missing FAQ'));
  });
  test('author/freshness/review/citation gaps only on article pages', () => {
    const missing = { ...base, hasAuthorSignal: false, hasFreshnessSignal: false, hasReviewSchema: false, hasExternalCitations: false, externalCitationDomainCount: 0 };
    const geo = (t) => t.filter((x) => /author|freshness|review|citations/.test(x));
    assert.deepEqual(geo(types({ ...missing, isArticlePage: false })), []);
    assert.equal(geo(types({ ...missing, isArticlePage: true })).length, 4);
  });
  test('analyzePage marks a /blog/ post article-like and a service page not', () => {
    assert.equal(analyzePage('<html><body></body></html>', 'https://example.com/blog/my-post').isArticlePage, true);
    assert.equal(analyzePage('<html><body></body></html>', 'https://example.com/services/web').isArticlePage, false);
    assert.equal(analyzePage('<html><body></body></html>', 'https://example.com/privacy').isLegalPage, true);
  });
  test('cookie-preferences is a legal page; careers/team/contact/projects are utility pages, blog posts and services are not', () => {
    const at = (path) => analyzePage('<html><body></body></html>', `https://example.com${path}`);
    assert.equal(at('/cookie-preferences/').isLegalPage, true);
    for (const path of ['/careers/', '/team/', '/contact/', '/projects/', '/apply/']) assert.equal(at(path).isUtilityPage, true, path);
    for (const path of ['/blog/team-building-tips', '/services/ai-development/', '/products/orca/']) assert.equal(at(path).isUtilityPage, false, path);
  });
});

describe('isListingPage', () => {
  const kids = (n, base = 'https://e.com/blog') => Array.from({ length: n }, (_, i) => `${base}/post-${i}/`);
  test('true for a section index linking to 5+ distinct child pages', () => {
    assert.equal(isListingPage('/blog/', kids(5)), true);
  });
  test('false below the threshold, for the root, and for unrelated links', () => {
    assert.equal(isListingPage('/blog/', kids(4)), false);
    assert.equal(isListingPage('/', kids(9, 'https://e.com')), false);
    assert.equal(isListingPage('/blog/', kids(9, 'https://e.com/other')), false);
  });
  test('duplicate links to one child count once', () => {
    assert.equal(isListingPage('/blog/', Array(9).fill('https://e.com/blog/one/')), false);
  });
});

describe('inferSchemaType — listing pages', () => {
  test('a section index is a CollectionPage, not Article, despite the /blog/ path hint', () => {
    assert.equal(inferSchemaType('https://e.com/blog/', [], { isListingPage: true, openGraphType: 'website' }), 'CollectionPage');
  });
  test('a real page under /blog/ is still Article', () => {
    assert.equal(inferSchemaType('https://e.com/blog/post/', [], { isListingPage: false }), 'Article');
  });
  test('an existing real type still wins over the listing inference', () => {
    assert.equal(inferSchemaType('https://e.com/blog/', ['Blog'], { isListingPage: true }), 'Blog');
  });
});

describe('isDeclaredDuplicate', () => {
  test('a same-site canonical to a different URL marks the page as a duplicate', () => {
    assert.equal(isDeclaredDuplicate('https://x.com/get-started/?package=Gold', 'https://x.com/get-started/'), true);
    assert.equal(isDeclaredDuplicate('https://x.com/get-started/index.html?package=Gold', 'https://x.com/get-started/'), true);
  });

  test('the page itself, a trailing slash, index.html or www are not duplicates', () => {
    assert.equal(isDeclaredDuplicate('https://x.com/a/', 'https://x.com/a/'), false);
    assert.equal(isDeclaredDuplicate('https://x.com/a', 'https://x.com/a/'), false);
    assert.equal(isDeclaredDuplicate('https://x.com/a/index.html', 'https://x.com/a/'), false);
    assert.equal(isDeclaredDuplicate('https://www.x.com/a/', 'https://x.com/a/'), false);
  });

  test('a missing, malformed or cross-host canonical is not judged here', () => {
    assert.equal(isDeclaredDuplicate('https://x.com/a/', null), false);
    assert.equal(isDeclaredDuplicate('https://x.com/a/', 'not a url'), false);
    assert.equal(isDeclaredDuplicate('https://x.com/a/', 'https://other.com/a/'), false);
  });

  test('a declared duplicate raises no content gaps', () => {
    assert.deepEqual(contentGapsFor({ isDeclaredDuplicate: true, h1Count: 0, h2Count: 0 }, []), []);
  });
});

describe('noindex pages are not flagged for a missing canonical', () => {
  const PAGE_URL = 'https://example.com/dashboard';
  const doc = (robots) => `<html><head><title>Dashboard</title>${robots ? `<meta name="robots" content="${robots}"/>` : ''}</head><body><main><h1>x</h1><p>hello</p></main></body></html>`;
  const gapTypes = (html) => contentGapsFor(analyzePage(html, PAGE_URL), []).map((g) => g.type);

  test('noindex, nofollow page: no Missing canonical tag gap', () => {
    assert.equal(analyzePage(doc('noindex, nofollow'), PAGE_URL).isNoindex, true);
    assert.ok(!gapTypes(doc('noindex, nofollow')).includes('Missing canonical tag'));
  });

  test('an indexable page without a canonical is still flagged', () => {
    assert.ok(gapTypes(doc(null)).includes('Missing canonical tag'));
    assert.ok(gapTypes(doc('index, follow')).includes('Missing canonical tag'));
  });

  test('a robots value that merely contains the letters does not count (nonindexable-ish strings)', () => {
    assert.equal(analyzePage(doc('max-snippet:-1'), PAGE_URL).isNoindex, false);
  });
});

describe('fetchTextIfExists says WHY it found nothing (H6): a failed look is never read as "the file is missing"', () => {
  const real = globalThis.fetch;
  const serve = (res) => { globalThis.fetch = async () => { if (res instanceof Error) throw res; return res; }; };
  const reply = (status, type = 'text/plain', body = 'x') => ({ ok: status >= 200 && status < 300, status, headers: { get: () => type }, text: async () => body });
  test('404 and 410 are not-found, an HTML catch-all is wrong-type, everything else is fetch-error', async () => {
    const { fetchTextIfExists } = await import('./page-content.js');
    try {
      serve(reply(404)); assert.deepEqual(await fetchTextIfExists('https://example.com/robots.txt'), { ok: false, status: 404, reason: 'not-found' });
      serve(reply(410)); assert.equal((await fetchTextIfExists('https://example.com/robots.txt')).reason, 'not-found');
      serve(reply(200, 'text/html; charset=utf-8')); assert.equal((await fetchTextIfExists('https://example.com/robots.txt')).reason, 'wrong-type');
      for (const status of [403, 429, 500, 503]) { serve(reply(status)); assert.equal((await fetchTextIfExists('https://example.com/robots.txt')).reason, 'fetch-error', String(status)); }
      serve(new Error('socket hang up')); assert.equal((await fetchTextIfExists('https://example.com/robots.txt')).reason, 'fetch-error');
      assert.equal((await fetchTextIfExists('not a url')).reason, 'fetch-error');
      serve(reply(200, 'text/plain', 'User-agent: *')); assert.deepEqual(await fetchTextIfExists('https://example.com/robots.txt'), { ok: true, text: 'User-agent: *' });
    } finally { globalThis.fetch = real; }
  });
});

describe('render-dependent pages', () => {
  const shell = '<html><head><title>App</title></head><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>';
  test('a JS shell is flagged and raises no content-absence gaps', () => {
    const a = analyzePage(shell, 'https://example.com/pricing');
    assert.equal(a.renderDependent, true);
    assert.deepEqual(contentGapsFor(a, ['pricing']), []);
  });
  test('a short static page, or a server-rendered page with bundles, is not flagged', () => {
    assert.equal(analyzePage('<body><h1>Coming soon</h1></body>', 'https://example.com/').renderDependent, false);
    const ssr = `<body><div id="__next"><p>${'real words here '.repeat(20)}</p></div><script src="/a.js"></script></body>`;
    assert.equal(analyzePage(ssr, 'https://example.com/').renderDependent, false);
  });
  test('Nepali title words are matched against the body', () => {
    assert.equal(titleKeywordConsistency('\u0928\u0947\u092a\u093e\u0932 \u0936\u093f\u0915\u094d\u0937\u093e', '\u0928\u0947\u092a\u093e\u0932 \u092e\u093e \u0936\u093f\u0915\u094d\u0937\u093e').ratio, 1);
  });
});
