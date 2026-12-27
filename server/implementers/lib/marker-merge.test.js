import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { explainAttrGap, hasMarker, classifyMarkerGap, ensureMarkers, spliceMarkers, isHeadScopedField, isNoEofInsertField, buildMergeValues, findMarkerCorruption, findUnbalancedBlockHtml, findDuplicateFrontMatterKeys, dedupeFrontMatterKeys, renderExpandedHtml, sanitizeCapturedTemplate } from './marker-merge.js';

// Regression coverage for the zunkireelabs-web PR #87 incident: two
// independent title drafts (one landed on main, one on the batch branch)
// each cleanly replaced the same LINE marker's line in place — no single
// commit ever produced a duplicate. It was git's own "clean" merge of the
// two, sync'd by getOrInitBatchBranch (github-ops.js), that left both
// `title:` lines behind as invalid YAML. findMarkerCorruption is the
// content-level check that catches that outcome after the fact.
describe('findMarkerCorruption', () => {
  test('finds nothing wrong in a normal, single-occurrence LINE marker', () => {
    const content = '---\nlayout: base.njk\ntitle: "Hello" # SEOAI:TITLE\n---\n';
    assert.deepEqual(findMarkerCorruption(content), []);
  });

  test('flags a duplicated LINE marker, the actual PR #87 shape', () => {
    const content = [
      '---',
      'layout: base.njk',
      'title: "AI Search Playbook for Product Teams | Zunkiree Labs" # SEOAI:TITLE',
      'title: "Zunkiree Labs: AI Search Playbook for Product Teams" # SEOAI:TITLE',
      'description: x',
      '---',
    ].join('\n');
    assert.deepEqual(findMarkerCorruption(content), ['TITLE']);
  });

  test('finds nothing wrong in a normal, balanced BLOCK marker', () => {
    const content = '<!-- SEOAI:FAQ:START -->hi<!-- SEOAI:FAQ:END -->';
    assert.deepEqual(findMarkerCorruption(content), []);
  });

  test('flags a BLOCK marker with two START tags (or any start/end mismatch)', () => {
    const content = '<!-- SEOAI:FAQ:START -->a<!-- SEOAI:FAQ:START -->b<!-- SEOAI:FAQ:END -->';
    assert.deepEqual(findMarkerCorruption(content), ['FAQ']);
  });

  test('a file with several distinct, healthy markers stays clean', () => {
    const content = [
      'title: "T" # SEOAI:TITLE',
      '<!-- SEOAI:FAQ:START -->x<!-- SEOAI:FAQ:END -->',
      '{/* SEOAI:SCHEMA:START */}y{/* SEOAI:SCHEMA:END */}',
    ].join('\n');
    assert.deepEqual(findMarkerCorruption(content), []);
  });
});

describe('head-scoped fields (canonical, open-graph)', () => {
  test('isHeadScopedField identifies the right fields', () => {
    assert.equal(isHeadScopedField('canonical'), true);
    assert.equal(isHeadScopedField('openGraph'), true);
    assert.equal(isHeadScopedField('analyticsScriptGa4'), true);
    assert.equal(isHeadScopedField('analyticsScriptFacebookPixel'), true);
    assert.equal(isHeadScopedField('faq'), false);
    assert.equal(isHeadScopedField('title'), false);
  });

  test('ensureMarkers auto-creates a head-scoped field marker nested inside an existing HEAD region', () => {
    const file = '<head>\n<!-- SEOAI:HEAD:START --><!-- SEOAI:HEAD:END -->\n</head>';
    const { content, inserted } = ensureMarkers(file, { canonical: 'CANONICAL' });
    assert.deepEqual(inserted, ['CANONICAL']);
    assert.match(content, /<!-- SEOAI:HEAD:START -->[\s\S]*<!-- SEOAI:CANONICAL:START --><!-- SEOAI:CANONICAL:END -->[\s\S]*<!-- SEOAI:HEAD:END -->/);
  });

  test('ensureMarkers does NOT fall back to EOF insert when the HEAD region is absent', () => {
    const file = '<html><body>no head marker here</body></html>';
    const { content, inserted } = ensureMarkers(file, { canonical: 'CANONICAL' });
    assert.deepEqual(inserted, []);
    assert.equal(content, file); // untouched
    assert.doesNotMatch(content, /SEOAI:CANONICAL/);
  });

  test('spliceMarkers honestly fails when a head-scoped marker was never created (no HEAD region)', () => {
    const file = '<html><body>no head marker here</body></html>';
    const markerMap = { canonical: 'CANONICAL' };
    const { content: ensured } = ensureMarkers(file, markerMap);
    const spliced = spliceMarkers(ensured, markerMap, { canonical: '<link rel="canonical" href="https://example.com/">' });
    assert.equal(spliced.ok, false);
    assert.deepEqual(spliced.missingMarkers, ['CANONICAL']);
  });

  test('full round trip: HEAD region present -> auto-create -> splice succeeds', () => {
    const file = '<head>\n<!-- SEOAI:HEAD:START --><!-- SEOAI:HEAD:END -->\n</head>';
    const markerMap = { canonical: 'CANONICAL' };
    const { content: ensured } = ensureMarkers(file, markerMap);
    const spliced = spliceMarkers(ensured, markerMap, { canonical: '<link rel="canonical" href="https://example.com/">' });
    assert.equal(spliced.ok, true);
    assert.match(spliced.newContent, /<link rel="canonical" href="https:\/\/example\.com\/">/);
  });

  // Regression coverage for the admizz-web-dev (Next.js App Router) build
  // break: a head-scoped marker nested inside a .tsx file's own JSX-style
  // HEAD region must itself use JSX comment syntax — a raw HTML comment
  // isn't a comment inside JSX and breaks compilation (`Expected '</',
  // got '!'`). Confirmed on layout.tsx PR #31, 2026-09-11.
  test('ensureMarkers nests a head-scoped marker in JSX comment syntax when the HEAD region itself is JSX-style', () => {
    const file = '<html><head>\n{/* SEOAI:HEAD:START */}{/* SEOAI:HEAD:END */}\n</head></html>';
    const { content, inserted } = ensureMarkers(file, { canonical: 'CANONICAL' }, 'src/app/layout.tsx');
    assert.deepEqual(inserted, ['CANONICAL']);
    assert.match(content, /\{\/\* SEOAI:HEAD:START \*\/\}[\s\S]*\{\/\* SEOAI:CANONICAL:START \*\/\}\{\/\* SEOAI:CANONICAL:END \*\/\}[\s\S]*\{\/\* SEOAI:HEAD:END \*\/\}/);
    assert.doesNotMatch(content, /<!--/); // never a raw HTML comment inside a .tsx file
  });

  test('full round trip on a .tsx file: JSX HEAD region present -> auto-create -> splice succeeds', () => {
    const file = '<html><head>\n{/* SEOAI:HEAD:START */}{/* SEOAI:HEAD:END */}\n</head></html>';
    const markerMap = { canonical: 'CANONICAL' };
    const { content: ensured } = ensureMarkers(file, markerMap, 'src/app/layout.tsx');
    const spliced = spliceMarkers(ensured, markerMap, { canonical: '<link rel="canonical" href="https://example.com/">' });
    assert.equal(spliced.ok, true);
    // A JSX-kind marker splices via dangerouslySetInnerHTML (raw HTML can't
    // be interpolated directly into JSX) — same as any other jsx-kind splice.
    assert.match(spliced.newContent, /dangerouslySetInnerHTML/);
    assert.match(spliced.newContent, /<link rel=\\"canonical\\" href=\\"https:\/\/example\.com\/\\">/);
  });

  // Regression coverage for web-chayce-properties PR #17: src/index.njk
  // nests its whole SEOAI:HEAD region inside a `headExtra: |` YAML
  // block-scalar front-matter value, indented 2 spaces. Auto-creating the
  // nested CANONICAL/OPENGRAPH markers (and splicing open-graph's
  // multi-line meta tags into OPENGRAPH) at column 0 dropped below the
  // block scalar's indentation, ending it early — the next real
  // front-matter key (footScripts) then got misparsed as stray content and
  // Eleventy's build failed with a YAMLException. Confirmed real on that
  // PR, 2026-09-15.
  test('nested head-scoped markers and multi-line splice values preserve a YAML block-scalar front matter\'s indentation', () => {
    const file = [
      '---',
      'title: "Chayce"',
      'headExtra: |',
      '  <style>.chayce-footer{display:flex}</style>',
      '  <!-- SEOAI:HEAD:START --><!-- SEOAI:HEAD:END -->',
      'footScripts: |',
      '  <script src="/js/a.js"></script>',
      '---',
      'body',
    ].join('\n');
    const markerMap = { canonical: 'CANONICAL', openGraph: 'OPENGRAPH' };
    const { content: ensured } = ensureMarkers(file, markerMap, 'src/index.njk');
    const spliced = spliceMarkers(ensured, markerMap, {
      canonical: '<link rel="canonical" href="https://chayceproperties.com/">',
      openGraph: ['<meta property="og:title" content="Chayce">', '<meta name="twitter:card" content="summary_large_image">'].join('\n'),
    });
    assert.equal(spliced.ok, true);
    // Every line inside the headExtra block scalar — including both
    // continuation lines of the multi-line openGraph value — must keep the
    // block's 2-space indentation; nothing drops to column 0.
    const headExtraLines = spliced.newContent.split('headExtra: |\n')[1].split('footScripts:')[0].split('\n').filter(Boolean);
    for (const line of headExtraLines) assert.match(line, /^  /, `expected 2-space indent, got: ${JSON.stringify(line)}`);
  });

  // Plain Markdown/MDX is the one shape where EOF really is inside the
  // rendered body (see isNoEofInsertField's comment) — every OTHER body
  // field, including faq, now needs real structural detection
  // (insertion-engine.js's resolveInsertion) rather than a blind EOF guess.
  test('a normal BLOCK field (faq) still auto-inserts at EOF on a plain Markdown file', () => {
    const file = '# Post\n\nplain body content';
    const { content, inserted } = ensureMarkers(file, { faq: 'FAQ' }, 'content/post.md');
    assert.deepEqual(inserted, ['FAQ']);
    assert.match(content, /<!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->/);
  });

  test('a normal BLOCK field (faq) does NOT auto-insert at EOF on a non-Markdown file — real structural detection is required instead', () => {
    const file = 'plain body content';
    const { content, inserted } = ensureMarkers(file, { faq: 'FAQ' }, 'src/pages/about.astro');
    assert.deepEqual(inserted, []);
    assert.equal(content, file); // untouched
  });

  // Regression coverage for the chayceproperties.com incident: a shared-
  // layout SSG page file (Eleventy front matter + a `layout:` reference, no
  // literal <head> of its own) has no nested-HEAD anchor to auto-create, but
  // DOES have front matter — the LINE_HEAD_FALLBACK_KEY fallback should kick
  // in instead of failing honestly.
  test('ensureMarkers falls back to a new front-matter field for canonical when no HEAD region exists but front matter does', () => {
    const file = '---\ntitle: "Get Started"\nlayout: base.njk\n---\nPage body.\n';
    const { content, inserted } = ensureMarkers(file, { canonical: 'CANONICAL' });
    assert.deepEqual(inserted, ['CANONICAL']);
    assert.match(content, /canonicalUrl: "" # SEOAI:CANONICAL/);
    assert.doesNotMatch(content, /SEOAI:HEAD/); // no nested-HEAD region was invented
  });

  test('spliceMarkers picks the bare-URL value for a front-matter-fallback canonical marker', () => {
    const file = '---\ntitle: "Get Started"\nlayout: base.njk\n---\nPage body.\n';
    const markerMap = { canonical: 'CANONICAL' };
    const { content: ensured } = ensureMarkers(file, markerMap);
    const spliced = spliceMarkers(ensured, markerMap, {
      canonical: { block: '<link rel="canonical" href="https://example.com/get-started/">', line: 'https://example.com/get-started/' },
    });
    assert.equal(spliced.ok, true);
    assert.match(spliced.newContent, /canonicalUrl: "https:\/\/example\.com\/get-started\/" # SEOAI:CANONICAL/);
    assert.doesNotMatch(spliced.newContent, /<link rel="canonical"/); // the HTML-tag variant was never written into front matter
  });

  test('a real nested-HEAD region still wins over the front-matter fallback when both are available', () => {
    const file = '---\ntitle: "Get Started"\n---\n<head>\n<!-- SEOAI:HEAD:START --><!-- SEOAI:HEAD:END -->\n</head>\nPage body.\n';
    const markerMap = { canonical: 'CANONICAL' };
    const { content: ensured } = ensureMarkers(file, markerMap);
    assert.doesNotMatch(ensured, /canonicalUrl:/); // no front-matter field invented
    const spliced = spliceMarkers(ensured, markerMap, {
      canonical: { block: '<link rel="canonical" href="https://example.com/get-started/">', line: 'https://example.com/get-started/' },
    });
    assert.equal(spliced.ok, true);
    assert.match(spliced.newContent, /<link rel="canonical" href="https:\/\/example\.com\/get-started\/">/);
  });
});

describe('body-scoped fields (expand-content)', () => {
  test('isNoEofInsertField identifies every body-scoped BLOCK field, not just expandedContent/qaContent — LINE and HEAD-scoped fields are the only exceptions', () => {
    assert.equal(isNoEofInsertField('expandedContent'), true);
    assert.equal(isNoEofInsertField('qaContent'), true);
    assert.equal(isNoEofInsertField('faq'), true);
    assert.equal(isNoEofInsertField('schema'), true);
    assert.equal(isNoEofInsertField('links'), true);
    assert.equal(isNoEofInsertField('canonical'), false);
    assert.equal(isNoEofInsertField('title'), false);
  });

  // Regression test: a component-based page (.jsx/.tsx/.astro) has real
  // markup after its last source line that is outside the rendered
  // component tree entirely. Before this guard, ensureMarkers would append
  // an empty EXPANDEDCONTENT marker at EOF, spliceMarkers would "succeed",
  // the PR would merge — and the new sections would never actually render
  // on the live page.
  test('ensureMarkers does NOT fall back to EOF insert for expandedContent', () => {
    const file = 'export default function Page() {\n  return <div>existing content</div>;\n}\n';
    const { content, inserted } = ensureMarkers(file, { expandedContent: 'EXPANDEDCONTENT' });
    assert.deepEqual(inserted, []);
    assert.equal(content, file); // untouched
    assert.doesNotMatch(content, /SEOAI:EXPANDEDCONTENT/);
  });

  test('spliceMarkers honestly fails when no human-placed expandedContent marker exists', () => {
    const file = 'export default function Page() {\n  return <div>existing content</div>;\n}\n';
    const markerMap = { expandedContent: 'EXPANDEDCONTENT' };
    const { content: ensured } = ensureMarkers(file, markerMap);
    const spliced = spliceMarkers(ensured, markerMap, { expandedContent: '<h2>New section</h2>' });
    assert.equal(spliced.ok, false);
    assert.deepEqual(spliced.missingMarkers, ['EXPANDEDCONTENT']);
  });

  test('full round trip: human-placed marker inside real body -> splice succeeds', () => {
    const file = 'export default function Page() {\n  return <div>existing content\n<!-- SEOAI:EXPANDEDCONTENT:START --><!-- SEOAI:EXPANDEDCONTENT:END -->\n</div>;\n}\n';
    const markerMap = { expandedContent: 'EXPANDEDCONTENT' };
    const { content: ensured } = ensureMarkers(file, markerMap);
    const spliced = spliceMarkers(ensured, markerMap, { expandedContent: '<h2>New section</h2>' });
    assert.equal(spliced.ok, true);
    assert.match(spliced.newContent, /<h2>New section<\/h2>/);
  });

  // A plain .md/.mdx content file has no component wrapper — the whole file
  // body IS the rendered article, so EOF is genuinely inside the render
  // tree here (unlike the .jsx regression case above). ensureMarkers should
  // auto-place the marker when given the file's path.
  test('ensureMarkers DOES fall back to EOF insert for expandedContent on a plain .md file', () => {
    const file = '---\ntitle: "Example"\n---\nSome article body.\n';
    const markerMap = { expandedContent: 'EXPANDEDCONTENT' };
    const { content, inserted } = ensureMarkers(file, markerMap, 'src/blog/example.md');
    assert.deepEqual(inserted, ['EXPANDEDCONTENT']);
    assert.match(content, /SEOAI:EXPANDEDCONTENT:START.*SEOAI:EXPANDEDCONTENT:END/s);

    const spliced = spliceMarkers(content, markerMap, { expandedContent: '<h2>New section</h2>' });
    assert.equal(spliced.ok, true);
    assert.match(spliced.newContent, /<h2>New section<\/h2>/);
  });

  test('ensureMarkers still does NOT fall back to EOF insert for expandedContent on a .jsx file even with a filePath given', () => {
    const file = 'export default function Page() {\n  return <div>existing content</div>;\n}\n';
    const markerMap = { expandedContent: 'EXPANDEDCONTENT' };
    const { content, inserted } = ensureMarkers(file, markerMap, 'src/pages/example.jsx');
    assert.deepEqual(inserted, []);
    assert.equal(content, file);
  });
});

describe('buildMergeValues — canonical/open-graph/expand-content', () => {
  test('canonical produces both a link tag (nested-HEAD convention) and a bare URL (front-matter LINE fallback)', () => {
    const result = buildMergeValues('canonical', { canonicalUrl: 'https://example.com/page' });
    assert.equal(result.ok, true);
    assert.equal(result.values.canonical.block, '<link rel="canonical" href="https://example.com/page">');
    assert.equal(result.values.canonical.line, 'https://example.com/page');
  });

  test('canonical fails honestly with no URL', () => {
    const result = buildMergeValues('canonical', {});
    assert.equal(result.ok, false);
  });

  test('open-graph produces title + description meta tags', () => {
    const result = buildMergeValues('open-graph', { ogTitle: 'Title', ogDescription: 'Desc' });
    assert.equal(result.ok, true);
    assert.match(result.values.openGraph, /og:title" content="Title"/);
    assert.match(result.values.openGraph, /og:description" content="Desc"/);
  });

  test('open-graph also emits matching Twitter Card tags under the same field', () => {
    const result = buildMergeValues('open-graph', {
      ogTitle: 'Title', ogDescription: 'Desc', twitterCard: 'summary_large_image', twitterTitle: 'Title', twitterDescription: 'Desc',
    });
    assert.equal(result.ok, true);
    assert.match(result.values.openGraph, /twitter:card" content="summary_large_image"/);
    assert.match(result.values.openGraph, /twitter:title" content="Title"/);
    assert.match(result.values.openGraph, /twitter:description" content="Desc"/);
  });

  test('open-graph escapes untrusted content', () => {
    const result = buildMergeValues('open-graph', { ogTitle: '<script>x</script>', ogDescription: '' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.openGraph, /<script>/);
  });

  test('open-graph blocks publishing when the placeholder (no real title/description found) is unresolved', () => {
    const result = buildMergeValues('open-graph', {
      ogTitle: '[NEEDS INPUT — not verifiable from real site data]',
      ogDescription: 'Real desc',
      placeholderFields: ['ogTitle'],
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /ogTitle/);
  });

  test('analytics-install produces the real script verbatim once a real tracking ID is resolved, under its provider-specific field', () => {
    const result = buildMergeValues('analytics-install', {
      provider: 'ga4',
      script: '<script>gtag("config", "G-REAL123");</script>',
      placeholderFields: [],
    });
    assert.equal(result.ok, true);
    assert.equal(result.values.analyticsScriptGa4, '<script>gtag("config", "G-REAL123");</script>');
  });

  test('analytics-install uses a DIFFERENT field per provider, so a GA4 draft and a Facebook Pixel draft never target the same marker', () => {
    const ga4 = buildMergeValues('analytics-install', { provider: 'ga4', script: '<script>ga4</script>', placeholderFields: [] });
    const pixel = buildMergeValues('analytics-install', { provider: 'facebook-pixel', script: '<script>pixel</script>', placeholderFields: [] });
    assert.deepEqual(Object.keys(ga4.values), ['analyticsScriptGa4']);
    assert.deepEqual(Object.keys(pixel.values), ['analyticsScriptFacebookPixel']);
  });

  test('analytics-install blocks publishing when the real tracking ID is still a placeholder', () => {
    const result = buildMergeValues('analytics-install', {
      provider: 'ga4',
      script: '<!-- placeholder -->',
      placeholderFields: ['trackingId'],
    });
    assert.equal(result.ok, false);
    assert.match(result.error, /trackingId/);
  });

  test('analytics-install fails honestly for an unknown provider instead of silently picking a field', () => {
    const result = buildMergeValues('analytics-install', { provider: 'bing-ads', script: '<script>x</script>', placeholderFields: [] });
    assert.equal(result.ok, false);
    assert.match(result.error, /Unknown analytics-install provider/);
  });

  test('expand-content falls back to plain, zero-CSS-assumption tags when the site has no configured template', () => {
    const result = buildMergeValues('expand-content', { sections: [{ heading: 'H1', body: 'Body text' }] });
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<h2>H1<\/h2>/);
    assert.match(result.values.expandedContent, /<p>Body text<\/p>/);
  });

  // Real defect, chayceproperties.com (2026-09-22): a one-sentence
  // author-byline section shares the same wrapper template as a full
  // comparison-content section, so it renders with identical full
  // section-level padding — a whole page-section's worth of whitespace
  // around one line of text. The wrapper's own class is preserved (never
  // replaced) and this modifier is only ever meaningful to a site that
  // defines it in its own stylesheet — inert everywhere else.
  test('author-byline gets a compact-modifier class appended to the wrapper, alongside the site\'s own classes', () => {
    const componentTemplates = {
      expandContent: { wrapper: '<div class="container seoai-content-section">\n{{ROWS}}\n</div>', row: '  <section><h2>{{HEADING}}</h2><p>{{BODY}}</p></section>' },
    };
    const result = buildMergeValues('expand-content', {
      focus: 'author-byline',
      sections: [{ heading: 'About the Author', body: 'By the Team.' }],
    }, 'visible', componentTemplates);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /class="container seoai-content-section seoai-content-section--compact"/);
  });

  test('a non-byline focus (e.g. comparison-content) keeps the plain wrapper, no compact modifier', () => {
    const componentTemplates = {
      expandContent: { wrapper: '<div class="container seoai-content-section">\n{{ROWS}}\n</div>', row: '  <section><h2>{{HEADING}}</h2><p>{{BODY}}</p></section>' },
    };
    const result = buildMergeValues('expand-content', {
      focus: 'comparison-content',
      sections: [{ heading: 'Comparison', body: 'Real content.' }],
    }, 'visible', componentTemplates);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /class="container seoai-content-section"/);
    assert.doesNotMatch(result.values.expandedContent, /seoai-content-section--compact/);
  });

  // Regression, measured live on site 1 (2026-09-18): expand-content's
  // marker is shared across every FOCUS on a page (comparison-content,
  // author-byline, freshness-date, external-citations, ... — each its own
  // recommendation/draft). Without `fileContent`, a later draft for a
  // DIFFERENT focus on the same page wholesale-replaced the marker with
  // only its own section, silently deleting an earlier focus's already-
  // shipped content — caught live by section-preservation-gate.js when it
  // deleted a <table>, but only after burning a full ship attempt.
  test('expand-content PRESERVES a different focus\'s already-shipped section instead of replacing it', () => {
    const fileContent = '<!-- SEOAI:EXPANDEDCONTENT:START --><div><section><h2>Old Focus</h2><p>Old body.</p><table><tr><td>data</td></tr></table></section></div><!-- SEOAI:EXPANDEDCONTENT:END -->';
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'New Focus', body: 'New body.' }],
    }, 'visible', {}, null, { fileContent });
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /Old Focus/, 'the earlier focus\'s heading must survive');
    assert.match(result.values.expandedContent, /<table>/, 'the earlier focus\'s table must survive');
    assert.match(result.values.expandedContent, /New Focus/, 'the new focus\'s own section is still added');
  });

  test('expand-content does not duplicate a focus retried against its own already-shipped section', () => {
    const fileContent = '<!-- SEOAI:EXPANDEDCONTENT:START --><div><section><h2>Same Focus</h2><p>Old body.</p></section></div><!-- SEOAI:EXPANDEDCONTENT:END -->';
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'Same Focus', body: 'Updated body.' }],
    }, 'visible', {}, null, { fileContent });
    assert.equal(result.ok, true);
    const occurrences = result.values.expandedContent.match(/Same Focus/g) || [];
    assert.equal(occurrences.length, 1, 'retrying the same focus must not stack a second copy of its heading');
  });

  // Real incident, site 8864 (chayceproperties.com, 2026-09-20): two
  // separate comparison-content drafts for /our-services/, three days
  // apart, both passed the old heading-text check because their LLM-written
  // headings genuinely differed ("Comparison of Moving Services" vs
  // "Comparison of Home Moving Services") — the text check never recognised
  // the second as a repeat of the same focus, so it appended a visible
  // duplicate section instead of replacing the first.
  test('a SAME focus retried with DIFFERENT LLM-written heading text still replaces, not stacks (via the focus marker)', () => {
    const first = buildMergeValues('expand-content', {
      focus: 'comparison-content',
      sections: [{ heading: 'Comparison of Home Moving Services', body: 'Old body.' }],
    }, 'visible', {}, null, {});
    const fileContent = `<!-- SEOAI:EXPANDEDCONTENT:START -->${first.values.expandedContent}<!-- SEOAI:EXPANDEDCONTENT:END -->`;

    const second = buildMergeValues('expand-content', {
      focus: 'comparison-content',
      sections: [{ heading: 'Comparison of Moving Services', body: 'New body.' }],
    }, 'visible', {}, null, { fileContent });

    assert.equal(second.ok, true);
    assert.doesNotMatch(second.values.expandedContent, /Comparison of Home Moving Services/,
      'the earlier draft\'s different-wording heading must not survive alongside the new one');
    assert.match(second.values.expandedContent, /Comparison of Moving Services/);
    const occurrences = (second.values.expandedContent.match(/Comparison of/g) || []).length;
    assert.equal(occurrences, 1, 'only one comparison-content section should remain, not two stacked');
  });

  test('the focus marker still preserves a DIFFERENT focus\'s section, even when one of them carries no marker at all', () => {
    const fileContent = '<!-- SEOAI:EXPANDEDCONTENT:START --><!-- SEOAI:FOCUS:author-byline --><div><section><h2>About the Author</h2><p>By the Team.</p></section></div><!-- SEOAI:EXPANDEDCONTENT:END -->';
    const result = buildMergeValues('expand-content', {
      focus: 'comparison-content',
      sections: [{ heading: 'Comparison of Services', body: 'New body.' }],
    }, 'visible', {}, null, { fileContent });
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /About the Author/);
    assert.match(result.values.expandedContent, /Comparison of Services/);
  });

  test('expand-content with no fileContent given (preview/schema-probe callers) still works exactly as before', () => {
    const result = buildMergeValues('expand-content', { sections: [{ heading: 'H1', body: 'Body text' }] }, 'visible', {}, null, {});
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<h2>H1<\/h2>/);
  });

  // The real defect this closes: even with NO configured componentTemplates
  // at all, a site with a real design profile still has real typography
  // evidence. Previously that evidence was only ever applied to the row's
  // HEADING (via expandContentTemplate's projection) — body prose, links and
  // lists stayed bare <p>/<a>/<ul> regardless, which is the actual "generated
  // text looks flat" symptom markdown-prose-render.js's own comment names.
  test('expand-content applies the site\'s real body/link/list typography from the design profile, even with no captured template', () => {
    const designProfile = {
      typography: { body: 'text-lg text-gray-600 leading-relaxed', link: 'text-zunkiree-600 hover:underline' },
      components: { list: { wrapper: 'space-y-2 my-4', item: 'flex items-start gap-2' } },
    };
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'H1', body: 'See [our docs](https://example.com/docs) for more.\n\n- First point\n- Second point' }],
    }, 'visible', {}, designProfile);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<p class="text-lg text-gray-600 leading-relaxed">/);
    assert.match(result.values.expandedContent, /<a href="https:\/\/example\.com\/docs" class="text-zunkiree-600 hover:underline">/);
    assert.match(result.values.expandedContent, /<ul class="space-y-2 my-4">/);
    assert.match(result.values.expandedContent, /<li class="flex items-start gap-2">First point<\/li>/);
  });

  test('expand-content with no design profile at all still renders plain tags — never invents typography', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'H1', body: 'Plain body text.' }],
    }, 'visible', {}, null);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<p>Plain body text\.<\/p>/);
  });

  // Same gap, table side: no captured componentTemplates.table (the common
  // case — nothing ever prompts a first-use table capture the way faq/
  // expand-content get one) used to ship a completely bare <table>. A
  // design profile's real components.table/typography/color evidence — the
  // same evidence markdown-table-render.js's buildTableHtml already uses for
  // every OTHER generated table on this platform — now grounds this one too.
  test('expand-content projects a real table style from the design profile when no table has been captured', () => {
    const designProfile = { components: { table: { wrapper: 'w-full border-collapse acme-table', headerCell: 'acme-th', row: 'acme-row', cell: 'acme-td' } } };
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'Comparison', body: 'Here:\n\n| Feature | Ours | Theirs |\n| --- | --- | --- |\n| Speed | Fast | Slow |' }],
    }, 'visible', {}, designProfile);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<table class="w-full border-collapse acme-table">/);
    assert.match(result.values.expandedContent, /<th class="acme-th">Feature<\/th>/);
    assert.match(result.values.expandedContent, /<tr class="acme-row"><td class="acme-td">Speed<\/td>/);
    assert.match(result.values.expandedContent, /<div class="overflow-x-auto">/, 'a projected table still gets the structural scroll-safety wrapper, even with no captured wrapper class');
  });

  test('a real captured componentTemplates.table still wins over a design-profile projection', () => {
    const componentTemplates = { table: { table: 'captured-table', th: 'captured-th', td: 'captured-td', wrapper: 'captured-wrapper' } };
    const designProfile = { components: { table: { wrapper: 'projected-table', headerCell: 'projected-th', cell: 'projected-td' } } };
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'Comparison', body: '| Feature | Ours |\n| --- | --- |\n| Speed | Fast |' }],
    }, 'visible', componentTemplates, designProfile);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<table class="captured-table">/);
    assert.doesNotMatch(result.values.expandedContent, /projected-table/);
  });

  test('expand-content uses the site\'s own configured template when given one, not the fallback', () => {
    const componentTemplates = {
      expandContent: {
        wrapper: '<section>\n{{ROWS}}\n</section>',
        row: '<h3 class="site-heading">{{HEADING}}</h3><p class="site-body">{{BODY}}</p>',
      },
    };
    const result = buildMergeValues('expand-content', { sections: [{ heading: 'H1', body: 'Body text' }] }, 'visible', componentTemplates);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<h3 class="site-heading">H1<\/h3>/);
    assert.doesNotMatch(result.values.expandedContent, /<h2>/);
  });

  test('expand-content uses the card variant on a page whose own sections are card-heavy', () => {
    const componentTemplates = {
      expandContentCard: {
        wrapper: '<div>\n{{ROWS}}\n</div>',
        row: '<div class="rounded-lg border p-6"><h2 class="card-heading">{{HEADING}}</h2><p class="card-body">{{BODY}}</p></div>',
      },
      expandContent: {
        wrapper: '<section>\n{{ROWS}}\n</section>',
        row: '<h3 class="site-heading">{{HEADING}}</h3><p class="site-body">{{BODY}}</p>',
      },
    };
    const designProfile = {
      pages: [{
        url: 'https://example.com/projects/',
        sections: [
          { components: [{ type: 'card' }] },
          { components: [{ type: 'card' }] },
        ],
      }],
    };
    const result = buildMergeValues(
      'expand-content',
      { sections: [{ heading: 'H1', body: 'Body text' }] },
      'visible',
      componentTemplates,
      designProfile,
      { page: 'https://example.com/projects/' },
    );
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /rounded-lg border p-6/);
    assert.doesNotMatch(result.values.expandedContent, /site-heading/);
  });

  test('expand-content keeps the plain template on a page that is not card-heavy, even with a card variant configured', () => {
    const componentTemplates = {
      expandContentCard: {
        wrapper: '<div>\n{{ROWS}}\n</div>',
        row: '<div class="rounded-lg border p-6"><h2>{{HEADING}}</h2><p>{{BODY}}</p></div>',
      },
      expandContent: {
        wrapper: '<section>\n{{ROWS}}\n</section>',
        row: '<h3 class="site-heading">{{HEADING}}</h3><p class="site-body">{{BODY}}</p>',
      },
    };
    const designProfile = {
      pages: [{ url: 'https://example.com/about/', sections: [{ components: [] }] }],
    };
    const result = buildMergeValues(
      'expand-content',
      { sections: [{ heading: 'H1', body: 'Body text' }] },
      'visible',
      componentTemplates,
      designProfile,
      { page: 'https://example.com/about/' },
    );
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /site-heading/);
    assert.doesNotMatch(result.values.expandedContent, /rounded-lg border p-6/);
  });

  test('expand-content on a card-heavy page with no configured card template falls back to plain, never a guessed card look', () => {
    const componentTemplates = {
      expandContent: {
        wrapper: '<section>\n{{ROWS}}\n</section>',
        row: '<h3 class="site-heading">{{HEADING}}</h3><p class="site-body">{{BODY}}</p>',
      },
    };
    const designProfile = {
      pages: [{
        url: 'https://example.com/projects/',
        sections: [{ components: [{ type: 'card' }] }, { components: [{ type: 'card' }] }],
      }],
    };
    const result = buildMergeValues(
      'expand-content',
      { sections: [{ heading: 'H1', body: 'Body text' }] },
      'visible',
      componentTemplates,
      designProfile,
      { page: 'https://example.com/projects/' },
    );
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /site-heading/);
  });

  test('a comparison table with no captured componentTemplates.table gets a neutral inline layout, not a bare zero-CSS <table>', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'Chayce Properties vs. Alternative Relocation Services',
        body: 'Here is how it compares.',
        table: [
          { feature: 'Personal Coordination', alternative: 'Distributed', 'this-option': 'One dedicated coordinator' },
          { feature: 'Team Consistency', alternative: 'Outsourced', 'this-option': 'In-house team' },
        ],
      }],
    });
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<table style="width:100%;border-collapse:collapse">/);
    assert.match(result.values.expandedContent, /<th style="[^"]+">Feature<\/th>/);
    assert.doesNotMatch(result.values.expandedContent, /<table><thead>/);
  });

  test('a comparison table uses the site\'s own captured table classes when present, never the neutral fallback', () => {
    const componentTemplates = {
      table: { table: 'site-table', th: 'site-th', td: 'site-td', tdFirst: 'site-td-first' },
    };
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'H1',
        body: 'Body',
        table: [{ feature: 'A', value: 'B' }, { feature: 'C', value: 'D' }],
      }],
    }, 'visible', componentTemplates);
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<table class="site-table">/);
    assert.match(result.values.expandedContent, /<th class="site-th">/);
    assert.match(result.values.expandedContent, /<td class="site-td-first">/);
    assert.doesNotMatch(result.values.expandedContent, / style="/);
  });

  test('expand-content fails honestly with no sections', () => {
    const result = buildMergeValues('expand-content', { sections: [] });
    assert.equal(result.ok, false);
  });

  test('expand-content never publishes a dead "#" link — downgrades it to plain text', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'H1', body: 'See [Authoritative Source](#) for details.' }],
    });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.expandedContent, /href="#"/);
    assert.match(result.values.expandedContent, /<p>See Authoritative Source for details\.<\/p>/);
  });

  test('expand-content renders a real http(s) link as a clickable anchor, and bold as <strong>', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'H1', body: 'Per [OpenAI docs](https://openai.com/docs), this is **important**.' }],
    });
    assert.equal(result.ok, true);
    assert.match(result.values.expandedContent, /<a href="https:\/\/openai\.com\/docs">OpenAI docs<\/a>/);
    assert.match(result.values.expandedContent, /<strong>important<\/strong>/);
  });

  test('expand-content renders a "- " bullet list (external-citations\' natural multi-source shape) as a real <ul><li>, never leaking literal "- " as visible text', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'References',
        body: '- [Source One](https://example.com/one)\n- [Source Two](https://example.com/two)',
      }],
    });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.expandedContent, />-\s/);
    assert.match(
      result.values.expandedContent,
      /<ul><li><a href="https:\/\/example\.com\/one">Source One<\/a><\/li><li><a href="https:\/\/example\.com\/two">Source Two<\/a><\/li><\/ul>/,
    );
    // Regression: the row template used to wrap the whole body in a fixed
    // <p>...</p>, so a bullet-list-only body rendered as <p><ul>...</ul></p>
    // — block content nested inside a <p>, which is invalid HTML that
    // browsers recover from by force-closing the <p> early.
    assert.doesNotMatch(result.values.expandedContent, /<p>\s*<ul>/);
  });

  test('expand-content keeps prose and a bullet list as siblings, never a <ul> nested inside a <p>', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'References',
        body: 'See the sources below.\n- [Source One](https://example.com/one)\n- [Source Two](https://example.com/two)\nMore context after the list.',
      }],
    });
    assert.equal(result.ok, true);
    const html = result.values.expandedContent;
    assert.doesNotMatch(html, /<p>[^<]*<ul>/, 'a <ul> must never be nested inside a <p> — invalid HTML that browsers force-close');
    assert.match(html, /<p>See the sources below\.<\/p>/);
    assert.match(html, /<ul><li>.*<\/li><\/ul>/s);
    assert.match(html, /<p>More context after the list\.<\/p>/, 'text after the list must survive as its own paragraph, not get silently dropped');
  });

  // Regression for the production incident (zunkireelabs.com/locations/
  // kathmandu/, PR #64 on zunkireelabs-web): generators/expand-content.js's
  // comparison-content focus asks the LLM for "a comparison table
  // structure" and reliably gets back GFM pipe-table syntax. Before this
  // fix, none of markdownToHtml's branches recognized a table row, so the
  // whole table (including its `|---|---|` separator) shipped as one long
  // <p> of literal pipes and dashes straight to a live page.
  test('expand-content renders a GFM pipe-table as a real <table>, never leaking literal pipes/dashes as visible text', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'Comparison Table',
        body: '| Feature | Zunkiree Labs | Generic AI Provider |\n'
          + '|---------|---------------|----------------------|\n'
          + '| Location | Kathmandu, Nepal | Global (various locations) |\n'
          + '| Competitive Rates | Yes | Varies, often higher |',
      }],
    });
    assert.equal(result.ok, true);
    const html = result.values.expandedContent;
    assert.doesNotMatch(html, /\|-{2,}/, 'a raw separator row must never leak as visible text');
    assert.doesNotMatch(html, /<p>[^<]*\|/, 'a raw pipe-delimited row must never leak inside a paragraph');
    assert.match(html, /<table><thead><tr><th>Feature<\/th><th>Zunkiree Labs<\/th><th>Generic AI Provider<\/th><\/tr><\/thead>/);
    assert.match(html, /<tbody>.*<tr><td>Location<\/td><td>Kathmandu, Nepal<\/td><td>Global \(various locations\)<\/td><\/tr>/s);
    assert.match(html, /<tr><td>Competitive Rates<\/td><td>Yes<\/td><td>Varies, often higher<\/td><\/tr><\/tbody><\/table>/);
  });

  test('expand-content keeps prose before and after a table as separate paragraphs, table never nested inside a <p>', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'Comparison',
        body: 'Here is how we compare.\n| A | B |\n|---|---|\n| 1 | 2 |\nThat concludes the comparison.',
      }],
    });
    assert.equal(result.ok, true);
    const html = result.values.expandedContent;
    assert.doesNotMatch(html, /<p>[^<]*<table>/, 'a <table> must never be nested inside a <p>');
    assert.match(html, /<p>Here is how we compare\.<\/p>/);
    assert.match(html, /<table>.*<\/table>/s);
    assert.match(html, /<p>That concludes the comparison\.<\/p>/);
  });

  // Regression for the production incident (zunkireelabs.com/locations/, PR
  // #64 on zunkireelabs-web): expand-content's comparison-content prompt
  // doesn't dictate a format, so the LLM sometimes writes literal HTML
  // instead of GFM markdown. Escaped like any other body text, that real
  // <table> markup shipped as visible `&lt;table class=...&gt;` text on a
  // live page.
  test('expand-content passes a body that already opens with real HTML through verbatim, never escaped', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'Comparison Table',
        body: "<table class='table-auto w-full'> <thead> <tr> <th class='px-4 py-2'>Feature</th><th class='px-4 py-2'>Zunkiree Labs</th> </tr> </thead> <tbody> <tr> <td class='border px-4 py-2'>Headquarters</td><td class='border px-4 py-2'>Kathmandu, Nepal</td> </tr> </tbody> </table>",
      }],
    });
    assert.equal(result.ok, true);
    const html = result.values.expandedContent;
    assert.doesNotMatch(html, /&lt;table/, 'real HTML must never come out HTML-entity-escaped');
    assert.match(html, /<table class='table-auto w-full'>/);
    assert.match(html, /<td class='border px-4 py-2'>Kathmandu, Nepal<\/td>/);
  });

  // generators/expand-content.js's structured "table" field (added
  // alongside the markdown/HTML fallbacks above): rendered with OUR OWN
  // markup, never model-authored classes, and column labels are derived
  // from the row keys rather than a fixed schema — this data's real column
  // names ("zunkiree_labs", "competitor") are exactly what generators/
  // expand-content.test.js's real production example produced unprompted.
  test('expand-content renders a structured "table" field as a real <table>, columns Title Cased from the row keys', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'Service Comparison Table',
        body: 'Below is a comparison table outlining the key differences.',
        table: [
          { feature: 'Custom AI Solutions', competitor: 'No', zunkiree_labs: 'Yes' },
          { feature: 'Local Market Specialization', competitor: 'Limited', zunkiree_labs: 'Yes (eSewa and Khalti integration)' },
        ],
      }],
    });
    assert.equal(result.ok, true);
    const html = result.values.expandedContent;
    assert.match(html, /<p>Below is a comparison table outlining the key differences\.<\/p>/);
    assert.match(html, /<table[^>]*><thead><tr><th[^>]*>Feature<\/th><th[^>]*>Competitor<\/th><th[^>]*>Zunkiree Labs<\/th><\/tr><\/thead>/);
    assert.match(html, /<tr><td[^>]*>Custom AI Solutions<\/td><td[^>]*>No<\/td><td[^>]*>Yes<\/td><\/tr>/);
    assert.match(html, /<td[^>]*>Yes \(eSewa and Khalti integration\)<\/td><\/tr><\/tbody><\/table>/);
    assert.doesNotMatch(html, /<p>[^<]*<table>/, 'the table must never be nested inside the body <p>');
  });

  test('expand-content escapes structured table cell values, never trusts them as HTML', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{
        heading: 'Comparison',
        body: 'See below.',
        table: [
          { feature: '<script>alert(1)</script>', us: 'Yes' },
          { feature: 'Normal', us: 'No' },
        ],
      }],
    });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.expandedContent, /<script>/);
    assert.match(result.values.expandedContent, /&lt;script&gt;/);
  });

  test('expand-content with no table field renders body alone, no stray empty <table>', () => {
    const result = buildMergeValues('expand-content', {
      sections: [{ heading: 'Plain', body: 'Just prose, no table here.' }],
    });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.expandedContent, /<table>/);
  });

  test('qa-content falls back to a native <details>/<summary> with a real <h3> question — no site-specific CSS required to look correct', () => {
    const result = buildMergeValues('qa-content', {
      items: [{ question: 'What is this?', answer: 'A real answer.' }],
    });
    assert.equal(result.ok, true);
    assert.match(result.values.qaContent, /<summary><h3>What is this\?<\/h3><\/summary>/);
    assert.match(result.values.qaContent, /<p>A real answer\.<\/p>/);
  });

  test('qa-content uses the site\'s own configured qaContent template when given one, not the fallback', () => {
    const componentTemplates = {
      qaContent: {
        wrapper: '<section class="site-qa">\n{{ROWS}}\n</section>',
        row: '<h3 class="site-question">{{QUESTION}}</h3><p class="site-answer">{{ANSWER}}</p>',
      },
    };
    const result = buildMergeValues('qa-content', {
      items: [{ question: 'What is this?', answer: 'A real answer.' }],
    }, 'visible', componentTemplates);
    assert.equal(result.ok, true);
    assert.match(result.values.qaContent, /<h3 class="site-question">What is this\?<\/h3>/);
    assert.doesNotMatch(result.values.qaContent, /<details>/);
  });

  test('qa-content escapes untrusted question/answer text', () => {
    const result = buildMergeValues('qa-content', {
      items: [{ question: '<script>x</script>?', answer: '<script>y</script>' }],
    });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.qaContent, /<script>/);
  });

  test('qa-content fails honestly with no items', () => {
    const result = buildMergeValues('qa-content', { items: [] });
    assert.equal(result.ok, false);
  });

  // Regression: a page that already has a visible FAQ must be able to get
  // qa-content as structured data only, the same way 'faq' can — otherwise
  // render-inspector.js's cap/dedup deciding 'schema-only' for this
  // generator would have nothing it could actually publish, since the mode
  // decision and the content-building capability have to agree.
  test('qa-content schema-only mode publishes real JSON-LD, mirroring faq', () => {
    const schemaJsonLd = { '@type': 'FAQPage', mainEntity: [{ '@type': 'Question', name: 'What is this?' }] };
    const result = buildMergeValues('qa-content', {
      items: [{ question: 'What is this?', answer: 'A real answer.' }], schemaJsonLd,
    }, 'schema-only');
    assert.equal(result.ok, true);
    assert.match(result.values.qaContent, /<script type="application\/ld\+json">.*"@type":"FAQPage"/);
    assert.doesNotMatch(result.values.qaContent, /<details>/, 'schema-only must not also publish the visible accordion');
  });

  test('qa-content schema-only mode fails honestly with no schemaJsonLd to publish', () => {
    const result = buildMergeValues('qa-content', {
      items: [{ question: 'What is this?', answer: 'A real answer.' }],
    }, 'schema-only');
    assert.equal(result.ok, false);
  });

  test('qa-content still appends the JSON-LD schema after the visible block, mirroring faq', () => {
    const schemaJsonLd = { '@type': 'FAQPage' };
    const result = buildMergeValues('qa-content', {
      items: [{ question: 'What is this?', answer: 'A real answer.' }], schemaJsonLd,
    });
    assert.match(result.values.qaContent, /<script type="application\/ld\+json">.*"@type":"FAQPage"/);
  });

  test('qa-content suppressSchema omits the JSON-LD, avoiding a second FAQPage schema when faq already published one', () => {
    const schemaJsonLd = { '@type': 'FAQPage' };
    const result = buildMergeValues('qa-content', {
      items: [{ question: 'What is this?', answer: 'A real answer.' }], schemaJsonLd,
    }, 'visible', {}, null, { suppressSchema: true });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.qaContent, /application\/ld\+json/);
  });

  test('qa-content suppressSchema in schema-only mode fails honestly instead of publishing nothing silently', () => {
    const schemaJsonLd = { '@type': 'FAQPage' };
    const result = buildMergeValues('qa-content', {
      items: [{ question: 'What is this?', answer: 'A real answer.' }], schemaJsonLd,
    }, 'schema-only', {}, null, { suppressSchema: true });
    assert.equal(result.ok, false);
    assert.match(result.error, /already has an FAQPage schema/);
  });

  test('internal-links never ships the bare default <ul>: a site with no template of its own gets nothing until one exists', () => {
    const result = buildMergeValues('internal-links', {
      suggestions: [{ targetUrl: '/products/search/', anchorText: 'Zunkiree Search' }],
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no-reliable-tokens');
  });

  test('internal-links uses the site\'s own configured template when given one, not the fallback', () => {
    const componentTemplates = {
      internalLinks: {
        wrapper: '<nav class="related">\n{{ROWS}}\n</nav>',
        row: '<a class="site-link" href="{{URL}}">{{ANCHOR_TEXT}}</a>',
      },
    };
    const result = buildMergeValues('internal-links', {
      suggestions: [{ targetUrl: '/products/search/', anchorText: 'Zunkiree Search' }],
    }, 'visible', componentTemplates);
    assert.equal(result.ok, true);
    assert.match(result.values.links, /<a class="site-link" href="\/products\/search\/">Zunkiree Search<\/a>/);

    assert.doesNotMatch(result.values.links, /<ul class="related-links">/);
  });

  test('internal-links escapes untrusted anchor text/URLs', () => {
    const result = buildMergeValues('internal-links', {
      suggestions: [{ targetUrl: '"><script>x</script>', anchorText: '<script>y</script>' }],
    }, 'visible', { internalLinks: { wrapper: '<nav>\n{{ROWS}}\n</nav>', row: '<a href="{{URL}}">{{ANCHOR_TEXT}}</a>' } });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.links, /<script>/);
  });

  test('internal-links fails honestly with no suggestions', () => {
    const result = buildMergeValues('internal-links', { suggestions: [] });
    assert.equal(result.ok, false);
  });
});

// Regression coverage for a real bug: breadcrumbs.js (generators/) and
// risk-tiers.js both already treated 'breadcrumbs' as a real, safe-tier
// generator, but buildMergeValues had no case for it at all — every
// breadcrumbs draft would fail at apply time with "No merge strategy for
// action type." These pin the fix, including the field name: breadcrumbs
// must NOT share schema.js's 'schema' field, since a page can carry real
// Article/Product/etc. schema AND a BreadcrumbList at once, and
// spliceMarkers is a wholesale replace, not an append — sharing one field
// would mean whichever of the two generators applies second destroys the
// other's JSON-LD.
describe('buildMergeValues — breadcrumbs', () => {
  const jsonLd = {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home', item: 'https://example.com/' }],
  };

  test('produces a JSON-LD script tag under its own breadcrumbSchema field, not schema', () => {
    const result = buildMergeValues('breadcrumbs', { jsonLd });
    assert.equal(result.ok, true);
    assert.deepEqual(Object.keys(result.values), ['breadcrumbSchema']);
    assert.match(result.values.breadcrumbSchema, /<script type="application\/ld\+json">/);
    assert.match(result.values.breadcrumbSchema, /"@type":"BreadcrumbList"/);
  });

  test('fails honestly with no JSON-LD', () => {
    const result = buildMergeValues('breadcrumbs', {});
    assert.equal(result.ok, false);
  });

  test('has no schema-only representation (already schema-only by nature)', () => {
    const result = buildMergeValues('breadcrumbs', { jsonLd }, 'schema-only');
    assert.equal(result.ok, false);
  });
});

describe('buildMergeValues — faq (per-site template, not one tenant\'s markup hardcoded for everyone)', () => {
  const items = [
    { question: 'How do I get in touch?', answer: 'Email or call us.' },
    { question: 'What are your hours?', answer: '9-5 Nepal time.' },
  ];

  test('falls back to a plain <dl>, zero site-specific CSS assumptions, when the site has no configured template', () => {
    const result = buildMergeValues('faq', { items });
    assert.equal(result.ok, true);
    assert.match(result.values.faq, /<dl class="faq">/);
    assert.match(result.values.faq, /<dt>How do I get in touch\?<\/dt>/);
    assert.match(result.values.faq, /<dd>Email or call us\.<\/dd>/);
  });

  test('uses the site\'s own configured accordion template when given one, not the fallback', () => {
    const componentTemplates = {
      faq: {
        wrapper: '<section x-data="{ activeIndex: null }">\n{{ROWS}}\n</section>',
        row: '<button @click="activeIndex = {{INDEX}}">{{QUESTION}}</button><p>{{ANSWER}}</p>',
      },
    };
    const result = buildMergeValues('faq', { items }, 'visible', componentTemplates);
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /<dl class="faq">/);
    assert.match(result.values.faq, /<button @click="activeIndex = 1">How do I get in touch\?<\/button>/);
    assert.match(result.values.faq, /<button @click="activeIndex = 2">What are your hours\?<\/button>/);
  });

  test('escapes untrusted question/answer content', () => {
    const result = buildMergeValues('faq', { items: [{ question: '<script>x</script>', answer: 'ok' }] });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /<script>/);
  });

  test('still appends the JSON-LD schema after the visible block', () => {
    const schemaJsonLd = { '@type': 'FAQPage' };
    const result = buildMergeValues('faq', { items, schemaJsonLd });
    assert.match(result.values.faq, /<script type="application\/ld\+json">.*"@type":"FAQPage"/);
  });

  test('fails honestly with no items', () => {
    const result = buildMergeValues('faq', { items: [] });
    assert.equal(result.ok, false);
  });

  test('suppressSchema omits the JSON-LD but keeps the visible block, avoiding a second FAQPage schema when qa-content already published one', () => {
    const schemaJsonLd = { '@type': 'FAQPage' };
    const result = buildMergeValues('faq', { items, schemaJsonLd }, 'visible', {}, null, { suppressSchema: true });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /application\/ld\+json/);
    assert.match(result.values.faq, /<dl class="faq">/);
  });

  test('suppressSchema in schema-only mode fails honestly instead of publishing nothing silently', () => {
    const schemaJsonLd = { '@type': 'FAQPage' };
    const result = buildMergeValues('faq', { items, schemaJsonLd }, 'schema-only', {}, null, { suppressSchema: true });
    assert.equal(result.ok, false);
    assert.match(result.error, /already has an FAQPage schema/);
  });
});

// The reported symptom this covers: on site 1, /team/ and the blog posts
// rendered a bare <details> Q&A block while / and /resources/ rendered the
// site's real Alpine accordion, because the site had captured
// componentTemplates.faq but never a separate qaContent.
describe('buildMergeValues — qa-content borrows the site\'s own FAQ template', () => {
  const items = [
    { question: 'How do I get in touch?', answer: 'Email or call us.' },
    { question: 'What are your hours?', answer: '9-5 Nepal time.' },
  ];
  const accordion = {
    wrapper: '<section x-data="{ activeIndex: null }">\n{{ROWS}}\n</section>',
    row: '<button @click="activeIndex = {{INDEX}}"><h3>{{QUESTION}}</h3></button><p>{{ANSWER}}</p>',
  };

  test('uses the captured faq accordion when the site has no qaContent template', () => {
    const result = buildMergeValues('qa-content', { items }, 'visible', { faq: accordion });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.qaContent, /<details>/);
    assert.match(result.values.qaContent, /<h3>How do I get in touch\?<\/h3>/);
    assert.match(result.values.qaContent, /activeIndex = 2/);
  });

  test('a captured qaContent template still wins outright', () => {
    const qaOwn = { wrapper: '<div class="qa">{{ROWS}}</div>', row: '<h2>{{QUESTION}}</h2><p>{{ANSWER}}</p>' };
    const result = buildMergeValues('qa-content', { items }, 'visible', { faq: accordion, qaContent: qaOwn });
    assert.equal(result.ok, true);
    assert.match(result.values.qaContent, /<div class="qa">/);
    assert.doesNotMatch(result.values.qaContent, /activeIndex/);
  });

  // Borrowing this one would look right and silently defeat the
  // questionHeadingCount check qa-content exists to satisfy.
  test('refuses to borrow a <dt>-based faq template, keeping the <details> default', () => {
    const dlTemplate = { wrapper: '<dl>{{ROWS}}</dl>', row: '<dt>{{QUESTION}}</dt><dd>{{ANSWER}}</dd>' };
    const result = buildMergeValues('qa-content', { items }, 'visible', { faq: dlTemplate });
    assert.equal(result.ok, true);
    assert.match(result.values.qaContent, /<details>/);
    assert.match(result.values.qaContent, /<h3>How do I get in touch\?<\/h3>/);
  });

  test('a site with no templates at all is unchanged — still the <details> default', () => {
    const result = buildMergeValues('qa-content', { items }, 'visible', {});
    assert.equal(result.ok, true);
    assert.match(result.values.qaContent, /<div class="qa-content">/);
    assert.match(result.values.qaContent, /<details>/);
  });
});

// Reported 2026-09-09: a real captured template (site 8862) carried a
// fixed `h-[70px]` wrapper height plus the site's page-level FAQ *section*
// sizing (`max-w-7xl mx-auto ...`). Applied verbatim to a blog post's FAQ,
// a genuinely long question overflowed/clipped past the viewport edge.
describe('buildMergeValues — captured template with unsafe classes never ships verbatim', () => {
  const items = [
    { question: 'Why is patient data security important for healthcare providers?', answer: 'Because compromised data leads to identity theft and loss of trust.' },
  ];
  const captured = {
    wrapper: '<dl class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-[70px]">\n{{ROWS}}\n</dl>',
    row: '  <dt class="text-[28px] sm:text-[36px] md:text-[50px] font-bold h-12">{{QUESTION}}</dt>\n  <dd class="mt-3 text-sm opacity-80">{{ANSWER}}</dd>',
  };

  test('a fixed wrapper height is always stripped, on any page', () => {
    const result = buildMergeValues('faq', { items }, 'visible', { faq: captured }, null, { page: 'https://example.com/services/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /h-\[70px\]/);
  });

  test('a fixed row height is always stripped, on any page', () => {
    const result = buildMergeValues('faq', { items }, 'visible', { faq: captured }, null, { page: 'https://example.com/services/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /h-12/);
  });

  test('a non-blog page keeps the site\'s real section container sizing', () => {
    const result = buildMergeValues('faq', { items }, 'visible', { faq: captured }, null, { page: 'https://example.com/services/' });
    assert.equal(result.ok, true);
    assert.match(result.values.faq, /max-w-7xl mx-auto/);
  });

  test('a blog page drops the page-level container sizing but keeps typography', () => {
    const result = buildMergeValues('faq', { items }, 'visible', { faq: captured }, null, { page: 'https://example.com/blog/patient-data-security/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /max-w-7xl/);
    assert.doesNotMatch(result.values.faq, /mx-auto/);
    // Non-size typography — weight, color, opacity — is what "keeps
    // typography" means here, and still carries over untouched.
    assert.match(result.values.faq, /font-bold/);
    assert.match(result.values.faq, /opacity-80/);
  });

  // This fixture IS admizzeducation.com's real stored template. Section-scale
  // SIZE has to be stripped inline for the same reason `max-w-7xl` is — and
  // this assertion used to require the exact opposite, encoding the bug as
  // expected behaviour: the strip rule only recognised NAMED Tailwind scales
  // (`text-4xl`), so every arbitrary-value class sailed through it and the
  // site's FAQ questions shipped at 50px inside article body copy. Judged by
  // rendered size now (lib/text-scale.js), not by notation: 28px is ordinary
  // subheading scale and stays, 36px and 50px are section scale and go.
  test('section-scale ARBITRARY-value sizes are stripped inline, exactly like named ones', () => {
    const result = buildMergeValues('faq', { items }, 'visible', { faq: captured }, null, { page: 'https://example.com/blog/patient-data-security/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /text-\[50px\]/);
    assert.doesNotMatch(result.values.faq, /text-\[36px\]/);
    assert.match(result.values.faq, /text-\[28px\]/);
  });

  // Site 8862's real capture bug wasn't limited to faq/qaContent — EVERY
  // captured componentTemplate (expandContent, internalLinks too) carried
  // the same `h-[70px]`. Confirms the fix, moved into templateFor() itself,
  // covers every actionType that resolves a componentTemplate, not just the
  // one first reported.
  test('qa-content, expand-content and internal-links strip the same unsafe classes', () => {
    const qaResult = buildMergeValues('qa-content', { items }, 'visible', { qaContent: {
      wrapper: '<div class="max-w-7xl mx-auto h-[70px]">{{ROWS}}</div>',
      row: '<details><summary><h3 class="h-8">{{QUESTION}}</h3></summary><p>{{ANSWER}}</p></details>',
    } }, null, { page: 'https://example.com/blog/patient-data-security/' });
    assert.equal(qaResult.ok, true);
    assert.doesNotMatch(qaResult.values.qaContent, /h-\[70px\]|h-8|max-w-7xl|mx-auto/);

    const expandResult = buildMergeValues('expand-content', { sections: [{ heading: 'H', body: 'Body' }] }, 'visible', { expandContent: {
      wrapper: '<div class="max-w-7xl mx-auto h-[70px]">{{ROWS}}</div>',
      row: '<section><h2>{{HEADING}}</h2><div>{{BODY}}</div></section>',
    } }, null, { page: 'https://example.com/blog/some-post/' });
    assert.equal(expandResult.ok, true);
    assert.doesNotMatch(expandResult.values.expandedContent, /h-\[70px\]|max-w-7xl|mx-auto/);

    const linksResult = buildMergeValues('internal-links', { suggestions: [{ targetUrl: '/ai-guide/', anchorText: 'AI guide' }] }, 'visible', { internalLinks: {
      wrapper: '<ul class="max-w-7xl mx-auto h-[70px]">{{ROWS}}</ul>',
      row: '<li><a href="{{URL}}">{{ANCHOR_TEXT}}</a></li>',
    } }, null, { page: 'https://example.com/blog/some-post/' });
    assert.equal(linksResult.ok, true);
    assert.doesNotMatch(linksResult.values.links, /h-\[70px\]|max-w-7xl|mx-auto/);
  });

  // Reported 2026-09-25: zunkireelabs.com's real internal-links row carries a
  // `w-4 h-4` arrow icon next to each link. The fixed-height strip above
  // (correctly aimed at a wrapper/heading holding arbitrary-length body
  // copy) doesn't distinguish an <svg> icon from those — it stripped h-4
  // right along with h-[70px]/h-12, leaving the icon at its browser-default
  // intrinsic height instead of its real square size.
  test('a fixed height on an <svg> icon survives the strip, unlike a text-flow element', () => {
    const linksResult = buildMergeValues('internal-links', { suggestions: [{ targetUrl: '/ai-guide/', anchorText: 'AI guide' }] }, 'visible', { internalLinks: {
      wrapper: '<ul class="max-w-7xl mx-auto h-[70px]">{{ROWS}}</ul>',
      row: '<li><a href="{{URL}}">{{ANCHOR_TEXT}}<svg class="w-4 h-4"></svg></a></li>',
    } }, null, { page: 'https://example.com/blog/some-post/' });
    assert.equal(linksResult.ok, true);
    assert.doesNotMatch(linksResult.values.links, /h-\[70px\]|max-w-7xl|mx-auto/);
    assert.match(linksResult.values.links, /<svg class="w-4 h-4">/);
  });
});

describe('JSX marker convention (.jsx/.tsx bootstrap-created markers)', () => {
  // ensureMarkers itself no longer creates a body-scoped marker on a .tsx
  // file at all (see isNoEofInsertField above) — that's now
  // insertion-engine.js's job, via real structural detection, and it's the
  // one that uses the {/* */} JSX comment convention (see its own tests).
  test('ensureMarkers refuses a body-scoped marker on a .tsx file, leaving it for real structural detection', () => {
    const file = 'export default function Page() {\n  return <main>hi</main>;\n}\n';
    const { content, inserted } = ensureMarkers(file, { links: 'LINKS' }, 'src/pages/about.tsx');
    assert.deepEqual(inserted, []);
    assert.equal(content, file);
  });

  test('spliceMarkers wraps the value in dangerouslySetInnerHTML for a JSX marker, never splices raw HTML as JSX children', () => {
    const file = 'function Page() {\n  return (\n    <main>\n      {/* SEOAI:QACONTENT:START */}{/* SEOAI:QACONTENT:END */}\n    </main>\n  );\n}\n';
    const spliced = spliceMarkers(file, { qaContent: 'QACONTENT' }, { qaContent: '<div class="qa"><p>Q</p></div>' });
    assert.equal(spliced.ok, true);
    // one classed root element: the site's own element is the host (no extra classless <div>), same DOM
    assert.match(spliced.newContent, /<div className="qa" suppressHydrationWarning dangerouslySetInnerHTML=\{\{ __html: "<p>Q<\/p>" \}\} \/>/);
    assert.doesNotMatch(spliced.newContent, /<main>\s*<div class="qa">/); // never a raw, invalid-JSX splice
  });

  describe('JSX host element: the injected block never adds a classless wrapper (the design gate refuses those)', () => {
    const page = 'function Page() {\n  return (\n    <main>\n      {/* SEOAI:FAQ:START */}{/* SEOAI:FAQ:END */}\n    </main>\n  );\n}\n';
    const splice = (html) => spliceMarkers(page, { faq: 'FAQ' }, { faq: html }).newContent;
    const WRAP = (html) => `<div suppressHydrationWarning dangerouslySetInnerHTML={{ __html: ${JSON.stringify(html)} }} />`;

    test('a FAQ wrapped in the site\'s own classed <dl> uses that <dl> as the host, and the rendered DOM is identical', () => {
      const html = '<dl class="mx-auto max-w-7xl px-6 py-10">\n  <dt class="text-2xl">Q?</dt>\n  <dd class="text-muted">A.</dd>\n</dl>';
      const out = splice(html);
      assert.match(out, /<dl className="mx-auto max-w-7xl px-6 py-10" suppressHydrationWarning dangerouslySetInnerHTML=/);
      const m = /<dl className="([^"]*)" suppressHydrationWarning dangerouslySetInnerHTML=\{\{ __html: ("(?:[^"\\]|\\.)*") \}\} \/>/.exec(out);
      assert.equal(`<dl class="${m[1]}">${JSON.parse(m[2])}</dl>`, html, 'host element + innerHTML reproduces the original HTML exactly');
    });
    test('the design gate now accepts it: the site\'s own classed container is judged, as host or inside our wrapper', async () => {
      const { findBareAddedBlock } = await import('../../design-agent/lib/live-design-validation.js');
      const html = '<dl class="mx-auto max-w-7xl"><dt class="t">Q?</dt><dd class="d">A.</dd></dl>';
      assert.equal(findBareAddedBlock(page, splice(html)), null);
      assert.equal(findBareAddedBlock(page, page.replace('{/* SEOAI:FAQ:START */}{/* SEOAI:FAQ:END */}', `{/* SEOAI:FAQ:START */}${WRAP(html)}{/* SEOAI:FAQ:END */}`)), null, 'our wrapper itself is not the block');
    });
    test('a classless injected root is NOT dressed up: it keeps the wrapper, and the gate still refuses it', async () => {
      const { findBareAddedBlock } = await import('../../design-agent/lib/live-design-validation.js');
      const html = '<dl><dt>Q?</dt><dd>A.</dd></dl>';
      assert.ok(splice(html).includes(WRAP(html)));
      assert.equal(findBareAddedBlock(page, splice(html)), 'dl');
    });
    test('several roots, other attributes, braces, void elements and unbalanced nesting all keep the wrapper exactly as before', () => {
      for (const html of ['<div class="a">x</div><div class="b">y</div>', '<div class="a" style="color:red">x</div>', '<div class="a" onclick="f()">x</div>', '<div class="a{b}">x</div>', '<img class="a">', '<div class="a"><div>x</div>', '<p class="a">x</p> trailing']) {
        assert.ok(splice(html).includes(WRAP(html)), html);
      }
    });
    test('the same tag nested inside the root is handled: only the outermost element becomes the host', () => {
      const out = splice('<div class="outer"><div class="inner">x</div></div>');
      assert.match(out, /<div className="outer" suppressHydrationWarning dangerouslySetInnerHTML=\{\{ __html: "<div class=\\"inner\\">x<\/div>" \}\} \/>/);
    });
    test('aria-, data-, id and role attributes are carried over; the marker comments around the block are untouched', () => {
      const out = splice('<section id="faq" role="region" aria-label="FAQ" data-x="1" class="s"><p>t</p></section>');
      assert.match(out, /\{\/\* SEOAI:FAQ:START \*\/\}<section id="faq" role="region" aria-label="FAQ" data-x="1" className="s" suppressHydrationWarning dangerouslySetInnerHTML=/);
      assert.match(out, /\/>\{\/\* SEOAI:FAQ:END \*\/\}/);
    });
  });

  test('a marker already present on a JSX file round-trips through ensureMarkers unchanged', () => {
    const file = 'function Page() {\n  return <main>{/* SEOAI:LINKS:START */}{/* SEOAI:LINKS:END */}</main>;\n}\n';
    const { content, inserted } = ensureMarkers(file, { links: 'LINKS' }, 'page.jsx');
    assert.deepEqual(inserted, []);
    assert.equal(content, file);
  });
});

// Regression coverage for a real design-breakdown that shipped autonomously:
// renderExpandedHtml already received the site's own captured table styling
// and passed it to renderComparisonTable (the STRUCTURED table path), but
// never to markdownToHtml — so the same comparison content, written by the
// model as MARKDOWN instead (which its own prompt invites), rendered as a
// bare class-less <table>. On a Tailwind site that is a visibly foreign
// block sitting beside a correctly-styled one on the same page.
test('several added sections become one section with one heading and cards; an article and a page nothing was measured on keep the old form', () => {
  const sections = [{ heading: 'One', body: 'Intro text.' }, { heading: 'Two', body: 'A.\n\nB.' }, { heading: 'Three', body: 'C.' }];
  const pageLook = { desktop: { p: { fontSize: 16 }, h2: { fontSize: 44 } }, mobile: null };
  const html = (o, sec = sections) => buildMergeValues('expand-content', { sections: sec }, 'visible', {}, null, { page: '/product/x', pageLook, ...o }).values.expandedContent;
  const count = (h, tag) => (h.match(new RegExp(`<${tag}[ >]`, 'g')) || []).length;
  assert.deepEqual([count(html(), 'h2'), count(html(), 'h3'), count(html(), 'p')], [1, 2, 4]);
  assert.equal(count(html({ page: 'https://x.com/blog/x' }), 'h2'), 3);
  assert.equal(count(html({ pageLook: null }), 'h2'), 3);
  // a table, a list or a single section is built from the page's look too, one under the other instead of as cards
  const rich = html({}, [{ heading: 'L', body: 'Intro:\n- a\n- b\n\n1. one\n2. two' }, { heading: 'T', body: 'x', table: [{ a: '1', b: '2' }] }]);
  assert.deepEqual([count(rich, 'h2'), count(rich, 'h3'), count(rich, 'table'), count(rich, 'p')], [1, 1, 1, 4]);
  assert.doesNotMatch(rich, /<(p|ul|li)>|\{\{/);
  assert.match(html({}, [sections[0]]), /^<section style=/);
  const own = { expandContent: { wrapper: '<section class="own">{{ROWS}}</section>', row: '<h2>{{HEADING}}</h2>{{BODY}}' } };
  assert.match(buildMergeValues('expand-content', { sections: [sections[0]] }, 'visible', own, null, { page: '/product/x', pageLook }).values.expandedContent, /class="own"/);
});

test('added sections show the fact panel on every card or on none', () => {
  const pts = [{ label: 'Forums', value: 'Ongoing' }, { label: 'News', value: '6 weeks' }, { label: 'Own site', value: '1 day' }];
  const pageLook = { desktop: { p: { fontSize: 16 }, h2: { fontSize: 44 }, accent: [213, 78, 0], tint: 'rgb(250, 250, 249)' }, mobile: null };
  const html = (points) => buildMergeValues('expand-content', { sections: [{ heading: 'One', body: 'Intro.' }, { heading: 'Two', body: 'A.', points: pts }, { heading: 'Three', body: 'B.', points }] }, 'visible', {}, null, { page: '/product/x', pageLook }).values.expandedContent;
  assert.equal((html(pts).match(/<li /g) || []).length, 6);
  assert.match(html(pts), /background:rgb\(250, 250, 249\)/);
  assert.equal((html(undefined).match(/<li /g) || []).length, 0);
  assert.doesNotMatch(html(pts), /\{\{/);
});

test('renderExpandedHtml: a blank line starts a new paragraph, a single line break does not', () => {
  const html = renderExpandedHtml([{ heading: 'H', body: 'First one.\n\nSecond one,\nstill the second.' }], undefined, { bodyClass: 'b' });
  assert.match(html, /<p class="b">First one\.<\/p>\n<p class="b">Second one,\nstill the second\.<\/p>/);
});

describe('renderExpandedHtml — a markdown table gets the site\'s own table styling', () => {
  const STYLE = {
    wrapper: 'overflow-x-auto', table: 'w-full acme-table', thead: 'acme-head',
    tbody: 'acme-body', th: 'acme-th', td: 'acme-td', tdFirst: 'acme-td-first',
  };
  const SECTIONS = [{
    heading: 'Comparison',
    body: 'Here is a breakdown:\n\n| Feature | Ours | Theirs |\n| --- | --- | --- |\n| Speed | Fast | Slow |\n| Cost | Low | High |',
  }];

  test('applies the tenant\'s real captured classes, the same ones a structured table gets', () => {
    const html = renderExpandedHtml(SECTIONS, undefined, STYLE);
    assert.match(html, /<table class="w-full acme-table">/);
    assert.match(html, /<th class="acme-th">Feature<\/th>/);
    assert.match(html, /<td class="acme-td-first">Speed<\/td>/, 'the row-label column uses the site\'s own first-cell class');
    assert.match(html, /<td class="acme-td">Fast<\/td>/);
    assert.match(html, /<div class="overflow-x-auto">/);
    assert.doesNotMatch(html, /\| --- \|/, 'no raw markdown table syntax survives into the page');
  });

  test('a site with no captured table still renders a real, bare table (never another tenant\'s look)', () => {
    const html = renderExpandedHtml(SECTIONS, undefined, {});
    assert.match(html, /<table><thead><tr><th>Feature<\/th>/);
    assert.doesNotMatch(html, /acme/);
  });

  test('a table collapsed onto ONE line still renders as a real table, not literal pipes', () => {
    // The rows arrive joined by spaces with no newlines at all, so the
    // line-based detection has no next line to test for a separator row.
    const collapsed = [{
      heading: 'Comparison',
      body: 'Here is a breakdown: | Feature | Ours | Theirs | |---|---|---| | Speed | Fast | Slow | | Cost | Low | High |',
    }];
    const html = renderExpandedHtml(collapsed, undefined, STYLE);
    assert.match(html, /<table class="w-full acme-table">/);
    assert.match(html, /<th class="acme-th">Feature<\/th>/);
    assert.match(html, /<td class="acme-td">Fast<\/td>/);
    assert.doesNotMatch(html, /\|---\|/, 'no raw separator syntax survives');
    assert.match(html, /Here is a breakdown:/, 'the real lead-in sentence is preserved');
  });

  test('a normal row with an empty middle cell is NOT mistaken for collapsed rows', () => {
    // "| A |  | C |" also has two pipes separated only by spaces; without the
    // separator-run guard this would be split into bogus rows.
    const withEmptyCell = [{
      heading: 'Comparison',
      body: '| Feature | Ours | Theirs |\n| --- | --- | --- |\n| Speed |  | Slow |',
    }];
    const html = renderExpandedHtml(withEmptyCell, undefined, STYLE);
    assert.match(html, /<td class="acme-td-first">Speed<\/td><td class="acme-td"><\/td><td class="acme-td">Slow<\/td>/);
  });
});

// Regression for the 2026-09-10 incident: site 1's captured
// componentTemplates.faq/qaContent (a homepage section's real markup —
// `container-custom py-12 md:py-20` wrapper, `text-2xl md:text-3xl` row
// heading) got spliced verbatim into 7 blog posts' body copy via PR #92,
// rendering an oversized, H1-looking heading inside a full-width section
// nested in the article column. sanitizeCapturedTemplate already stripped
// section-container classes off the WRAPPER for a blog page (2026-09-09
// fix); this adds the matching strip for a section-headline-scale class on
// the ROW (which the 09-09 fix deliberately left untouched), and generalizes
// the whole mechanism from a URL-substring "/blog/" guess to the platform's
// real page-type classifier (classifyPageType/pageTypePatterns), so any page
// type — legal, location, service, a future client's own equivalent — gets
// the same protection, not just URLs containing "/blog/".
describe('sanitizeCapturedTemplate — page-type-aware heading-size correction', () => {
  const captured = {
    wrapper: '<dl class="container-custom py-12 md:py-20">\n{{ROWS}}\n</dl>',
    row: '  <dt class="text-2xl md:text-3xl font-normal text-gray-900">{{QUESTION}}</dt>\n  <dd class="text-lg text-gray-600">{{ANSWER}}</dd>',
  };

  test('outside inline-content context, both wrapper and row classes are left untouched', () => {
    const result = sanitizeCapturedTemplate(captured, { inline: false });
    assert.match(result.wrapper, /container-custom/);
    assert.match(result.row, /text-2xl md:text-3xl/);
  });

  test('inline context strips the wrapper\'s section-container classes (existing 09-09 behavior)', () => {
    const result = sanitizeCapturedTemplate(captured, { inline: true });
    assert.doesNotMatch(result.wrapper, /container-custom/);
  });

  test('with no grounded substitute, inline context strips only the section-headline-scale (3xl+) row class; 2xl and weight/color survive', () => {
    const result = sanitizeCapturedTemplate(captured, { inline: true });
    // text-2xl is ordinary in-article subheading scale (site-editor/H2-ish
    // sizing) and is deliberately left alone — only text-3xl-and-up, which
    // is section-headline scale in virtually every real Tailwind config, is
    // unsafe to reuse inline.
    assert.match(result.row, /text-2xl/);
    assert.doesNotMatch(result.row, /md:text-3xl/);
    assert.match(result.row, /font-normal/);
    assert.match(result.row, /text-gray-900/);
    // Row's OWN answer text (text-lg) is ordinary in-article scale, not a
    // section headline — must survive untouched.
    assert.match(result.row, /text-lg/);
  });

  test('with a real grounded subheading class for this page type, that class replaces the stripped one instead of leaving nothing', () => {
    const result = sanitizeCapturedTemplate(captured, { inline: true, groundedHeadingClass: 'text-xl font-semibold' });
    assert.doesNotMatch(result.row, /md:text-3xl/);
    assert.match(result.row, /text-xl/);
    assert.match(result.row, /font-semibold/);
    // Original weight/color untouched — the grounded class is ADDED, not a
    // wholesale replacement of everything the site's own captured markup said.
    assert.match(result.row, /font-normal/);
    assert.match(result.row, /text-gray-900/);
  });

  test('buildMergeValues threads a blog page URL through to strip the row heading\'s 3xl+ scale too', () => {
    const result = buildMergeValues('faq', {
      items: [{ question: 'Q?', answer: 'A' }],
    }, 'visible', { faq: captured }, null, { page: 'https://example.com/blog/some-post/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /md:text-3xl/);
    assert.doesNotMatch(result.values.faq, /container-custom/);
  });

  test('buildMergeValues leaves a homepage (a page type this site builds as its own full-bleed FAQ section) untouched', () => {
    const result = buildMergeValues('faq', {
      items: [{ question: 'Q?', answer: 'A' }],
    }, 'visible', { faq: captured }, null, { page: 'https://example.com/' });
    assert.equal(result.ok, true);
    assert.match(result.values.faq, /text-2xl md:text-3xl/);
    assert.match(result.values.faq, /container-custom/);
  });

  test('buildMergeValues corrects a NON-blog inline page type too (a legal page) — not a URL-substring special case', () => {
    const result = buildMergeValues('faq', {
      items: [{ question: 'Q?', answer: 'A' }],
    }, 'visible', { faq: captured }, null, { page: 'https://example.com/legal/privacy-policy/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /md:text-3xl/);
    assert.doesNotMatch(result.values.faq, /container-custom/);
  });

  test('buildMergeValues uses the site\'s real captured subheading class for a page type it has real evidence for', () => {
    const designProfile = {
      pageTypePatterns: {
        'blog-article': { textHierarchy: [{ role: 'subheading', classes: 'text-xl font-semibold text-slate-800' }] },
      },
    };
    const result = buildMergeValues('faq', {
      items: [{ question: 'Q?', answer: 'A' }],
    }, 'visible', { faq: captured }, designProfile, { page: 'https://example.com/blog/some-post/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /md:text-3xl/);
    assert.match(result.values.faq, /text-xl font-semibold text-slate-800/);
  });

  // The real gap: a site with NO page-type-specific subheading evidence yet
  // (freshly onboarded, or a page type the weekly rescan hasn't covered) used
  // to strip straight to a bare, unstyled row with nothing replacing it. The
  // site's own real typography is grounded evidence too, just not
  // page-type-specific, and is a better floor than shipping no styling at all.
  //
  // The fallback is typography.heading.ITEM, not .section. This test used to
  // assert .section, which was the defect: .section is the site's own
  // page/section HEADLINE class, so the fallback INFLATED the very heading
  // this correction exists to shrink. Confirmed live on site 1, where every
  // block spliced into a blog post rendered at `text-3xl md:text-4xl
  // lg:text-5xl` because no 'blog-article' evidence had ever been captured.
  test('buildMergeValues falls back to the site\'s real ITEM-scale heading class, never its section headline', () => {
    const designProfile = {
      typography: {
        heading: {
          item: 'text-2xl md:text-3xl font-bold text-navy-900',
          section: 'text-5xl font-black text-hero',
        },
      },
    };
    const result = buildMergeValues('faq', {
      items: [{ question: 'Q?', answer: 'A' }],
    }, 'visible', { faq: captured }, designProfile, { page: 'https://example.com/blog/some-post/' });
    assert.equal(result.ok, true);
    assert.match(result.values.faq, /font-bold/);
    assert.match(result.values.faq, /text-navy-900/);
    // The section headline must never be reachable from an inline insert...
    assert.doesNotMatch(result.values.faq, /text-hero|font-black|text-5xl/);
    // ...and even the item class gets its own section-scale size filtered out,
    // since an item scale can legitimately include md:text-3xl (site 1's does).
    assert.doesNotMatch(result.values.faq, /md:text-3xl/);
    assert.match(result.values.faq, /text-2xl/);
  });

  test('buildMergeValues strips to nothing when neither page-type evidence nor a site-wide heading class exists', () => {
    const result = buildMergeValues('faq', {
      items: [{ question: 'Q?', answer: 'A' }],
    }, 'visible', { faq: captured }, {}, { page: 'https://example.com/blog/some-post/' });
    assert.equal(result.ok, true);
    assert.doesNotMatch(result.values.faq, /md:text-3xl/);
  });
});

describe('inline inserts must not break the article they land in', () => {
  // The three defects that shipped together on site 1's blog posts, each
  // reproduced from the real stored template shapes.
  const expandTemplate = {
    wrapper: '<div class="container-custom py-12 md:py-20">\n{{ROWS}}\n</div>',
    row: '<section class="gap-2 text-3xl md:text-4xl">\n  <h2 class="text-3xl font-normal text-gray-900">{{HEADING}}</h2>\n  <p>{{BODY}}</p>\n</section>',
  };
  const profile = { typography: { heading: { item: 'text-2xl font-normal text-gray-900', section: 'text-5xl font-black' } } };
  const blogPage = 'https://example.com/blog/a-post/';

  test('section-scale vertical padding is stripped so the block does not open a gap in the copy', () => {
    const r = buildMergeValues('expand-content', { sections: [{ heading: 'H', body: 'B' }] },
      'visible', { expandContent: expandTemplate }, profile, { page: blogPage });
    assert.equal(r.ok, true);
    const html = Object.values(r.values)[0];
    assert.doesNotMatch(html, /py-12/);
    assert.doesNotMatch(html, /md:py-20/);
  });

  test('the grounded class lands on the real heading, not the row wrapper', () => {
    const r = buildMergeValues('expand-content', { sections: [{ heading: 'H', body: 'B' }] },
      'visible', { expandContent: expandTemplate }, profile, { page: blogPage });
    const html = Object.values(r.values)[0];
    assert.match(html, /<h2 class="[^"]*text-2xl/, 'the <h2> itself must carry the corrected size');
    assert.doesNotMatch(html, /<section class="[^"]*text-2xl/, 'the wrapper must not inherit a heading size that cascades to all children');
  });

  test('no hero-scale size survives anywhere in an inline insert', () => {
    const r = buildMergeValues('expand-content', { sections: [{ heading: 'H', body: 'B' }] },
      'visible', { expandContent: expandTemplate }, profile, { page: blogPage });
    const html = Object.values(r.values)[0];
    assert.doesNotMatch(html, /text-3xl|text-4xl|text-5xl|font-black/);
  });

  test('the same template on a NON-inline page keeps its full section treatment', () => {
    const r = buildMergeValues('expand-content', { sections: [{ heading: 'H', body: 'B' }] },
      'visible', { expandContent: expandTemplate }, profile, { page: 'https://example.com/' });
    const html = Object.values(r.values)[0];
    assert.match(html, /py-12/, 'a homepage section legitimately earns its own vertical rhythm');
    assert.match(html, /text-3xl/, 'and its own headline scale');
  });
});

// Regression coverage for a real report on site 1 (zunkireelabs): ~10
// meta-title recommendations kept re-drafting forever because a shipped
// fix's meta description never actually landed on the live page, even
// though the title did. Root cause was two layers deep:
//   1. PLATFORM_DEFAULT_MARKERS['meta-title'] (url-file-map.js) had only a
//      `title` field — description had no default marker at all, so
//      spliceMarkers (which iterates markerMap's own keys, never values')
//      never even looked at a drafted description.
//   2. Even with a marker configured, ensureMarkers only knows how to
//      auto-insert a LINE marker for a field in LINE_CONVENTION_FIELDS,
//      which was `title`-only — description would have fallen through to
//      the BLOCK/EOF default and been spliced as VISIBLE body text at the
//      end of the file, not into the front-matter field.
// buildMergeValues intentionally maps the generator's own `metaDescription`
// content field onto a marker-map field named `description` — matching the
// real Eleventy/Jekyll/Hugo front-matter key, not the generator's internal
// name — so ensureMarkers' front-matter LINE search actually finds it.
describe('meta-title — description gets a real marker, not just title (regression)', () => {
  test('buildMergeValues maps content.metaDescription onto the `description` field, not `metaDescription`', () => {
    const r = buildMergeValues('meta-title', {
      selectedTitle: 'A Correct, Grounded Title Tag Under Sixty Characters',
      metaDescription: 'A grounded meta description between one-fifty and one-sixty characters long, written for this exact page and query, no more and no less than that.',
    }, 'visible');
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.values).sort(), ['description', 'title']);
    assert.equal(r.values.title, 'A Correct, Grounded Title Tag Under Sixty Characters');
  });

  test('no metaDescription on the draft — only title is set, same as before', () => {
    const r = buildMergeValues('meta-title', { selectedTitle: 'Just A Title, No Description Drafted Yet' }, 'visible');
    assert.equal(r.ok, true);
    assert.deepEqual(Object.keys(r.values), ['title']);
  });

  test('ensureMarkers auto-inserts a LINE marker onto an existing, unmarked `description:` front-matter field', () => {
    const fileContent = [
      '---',
      'layout: post.njk',
      'title: "Old Title" # SEOAI:TITLE',
      'description: "An old, unmarked meta description nobody ever wired a marker onto."',
      '---',
      'Body content.',
    ].join('\n');
    const markerMap = { title: 'TITLE', description: 'METADESCRIPTION' };
    const { content, inserted } = ensureMarkers(fileContent, markerMap, 'src/blog/post.md');
    assert.ok(inserted.includes('METADESCRIPTION'), 'the description marker must be auto-inserted');
    assert.match(content, /description: "An old, unmarked meta description nobody ever wired a marker onto\." # SEOAI:METADESCRIPTION/);
    // The critical assertion: it must NOT fall through to a BLOCK/EOF
    // marker, which would splice future content as visible text at the end
    // of the file instead of into the front-matter field.
    assert.doesNotMatch(content, /<!-- SEOAI:METADESCRIPTION:START -->/);
  });

  test('end to end: spliceMarkers actually rewrites BOTH title and description in front matter', () => {
    const fileContent = [
      '---',
      'layout: post.njk',
      'title: "Old Title" # SEOAI:TITLE',
      'description: "Old description."',
      '---',
      'Body content.',
    ].join('\n');
    const markerMap = { title: 'TITLE', description: 'METADESCRIPTION' };
    const { content: ensured } = ensureMarkers(fileContent, markerMap, 'src/blog/post.md');
    const built = buildMergeValues('meta-title', {
      selectedTitle: 'A New, Correctly Sized Title Tag For This Page',
      metaDescription: 'A new, correctly sized meta description for this exact page, long enough to clear the minimum recommended character count for search snippets.',
    }, 'visible');
    const spliced = spliceMarkers(ensured, markerMap, built.values);
    assert.equal(spliced.ok, true);
    assert.match(spliced.newContent, /title: "A New, Correctly Sized Title Tag For This Page" # SEOAI:TITLE/);
    assert.match(spliced.newContent, /description: "A new, correctly sized meta description for this exact page, long enough to clear the minimum recommended character count for search snippets\." # SEOAI:METADESCRIPTION/);
  });
});

// ── a person's design choice names one of the site's own templates (Action Center, "Needs your design choice") ──
import { test as designChoiceTest } from 'node:test';
import assertDesignChoice from 'node:assert/strict';
designChoiceTest('buildMergeValues: a picked template is used for the FAQ, and an unusable pick falls back to the default', () => {
  const faq = { wrapper: '<dl class="faq-list">\n{{ROWS}}\n</dl>', row: '  <dt>{{QUESTION}}</dt>\n  <dd>{{ANSWER}}</dd>' };
  const qaContent = { wrapper: '<div class="qa-stack">\n{{ROWS}}\n</div>', row: '  <details><summary><h3>{{QUESTION}}</h3></summary><div>{{ANSWER}}</div></details>' };
  const links = { wrapper: '<ul>{{ROWS}}</ul>', row: '<li>{{URL}}</li>' };
  const items = [{ question: 'How long does it take?', answer: 'About ten weeks.' }];
  const build = (content, templates) => buildMergeValues('faq', { items, ...content }, 'visible', templates, null, { page: null });

  const byDefault = build({}, { faq, qaContent });
  assertDesignChoice.equal(byDefault.ok, true);
  assertDesignChoice.match(byDefault.values.faq, /faq-list/, 'with no choice the site\'s default faq template is used');

  const picked = build({ designTemplate: 'qaContent' }, { faq, qaContent });
  assertDesignChoice.match(picked.values.faq, /qa-stack/);
  assertDesignChoice.match(picked.values.faq, /<details>/, 'the same questions, rendered in the picked accordion');
  assertDesignChoice.match(picked.values.faq, /How long does it take\?/);
  assertDesignChoice.doesNotMatch(picked.values.faq, /faq-list/);

  assertDesignChoice.match(build({ designTemplate: 'internalLinks' }, { faq, internalLinks: links }).values.faq, /faq-list/, 'a template that cannot show FAQ items is ignored');
  assertDesignChoice.match(build({ designTemplate: 'qaContent' }, { faq }).values.faq, /faq-list/, 'a template the site does not have is ignored');
});

// ---- JSON-style front matter (mobilise.agency, copied from src/services/index.njk on 2026-11-19) ----
describe('JSON-style front matter: a quoted key and a trailing comma', () => {
  const MOBILISE = `---
{
  "layout": "layouts/base.njk",
  "permalink": "/services/index.html",
  "headInclude": "heads/services-index.njk",
  "title": "B2B Marketing Services & Creative Production | MOBILISE",
  "bodyAttributes": " class=\\"theme-black\\"",
  "description": "B2B marketing services from MOBILISE: full-service marketing",
  "componentBase": "../"
}
---


    <main id="smooth-wrapper"><h1>Services</h1></main>
`;

  test('title and description each get their marker comment after the comma, and nothing else changes', () => {
    const r = ensureMarkers(MOBILISE, { title: 'TITLE', description: 'METADESCRIPTION' }, 'src/services/index.njk');
    assert.match(r.content, /^ {2}"title": "B2B Marketing Services & Creative Production \| MOBILISE", # SEOAI:TITLE$/m);
    assert.match(r.content, /^ {2}"description": "B2B marketing services from MOBILISE: full-service marketing", # SEOAI:METADESCRIPTION$/m);
    assert.equal(r.content.replace(/ # SEOAI:\w+/g, ''), MOBILISE);          // removing the two comments gives the original file back exactly
    assert.deepEqual(r.inserted.sort(), ['METADESCRIPTION', 'TITLE']);
  });

  test('a second run changes nothing (the marker is found, not added again)', () => {
    const once = ensureMarkers(MOBILISE, { title: 'TITLE' }, 'src/services/index.njk').content;
    assert.equal(ensureMarkers(once, { title: 'TITLE' }, 'src/services/index.njk').content, once);
  });

  test('applying a new title rewrites only the value; the comma, the key and the comment stay', () => {
    const marked = ensureMarkers(MOBILISE, { title: 'TITLE' }, 'x.njk').content;
    const out = spliceMarkers(marked, { title: 'TITLE' }, { title: 'New "quoted" title | MOBILISE' });
    assert.equal(out.ok, true);
    assert.match(out.newContent, /^ {2}"title": "New \\"quoted\\" title \| MOBILISE", # SEOAI:TITLE$/m);
    assert.equal(out.newContent.split('\n').length, marked.split('\n').length);   // same number of lines
  });

  test('a key that appears twice (a nested object with its own title) is left alone, never guessed at', () => {
    const nested = MOBILISE.replace('"componentBase": "../"', '"componentBase": "../",\n  "og": { "title": "x" }');
    const r = ensureMarkers(nested, { title: 'TITLE' }, 'x.njk');
    assert.equal(r.content, nested);
    assert.deepEqual(r.inserted, []);
  });

  test('the key on the LAST line with no comma also takes the comment', () => {
    const last = MOBILISE.replace('"componentBase": "../"', '"title": "Last"').replace('  "title": "B2B Marketing Services & Creative Production | MOBILISE",\n', '');
    const r = ensureMarkers(last, { title: 'TITLE' }, 'x.njk');
    assert.match(r.content, /^ {2}"title": "Last" # SEOAI:TITLE$/m);
  });

  test('plain YAML front matter behaves exactly as before', () => {
    const yml = '---\ntitle: "A post"\nexcerpt: "x"\n---\nBody\n';
    const r = ensureMarkers(yml, { title: 'TITLE' }, 'p.md');
    assert.equal(r.content, '---\ntitle: "A post" # SEOAI:TITLE\nexcerpt: "x"\n---\nBody\n');
    assert.equal(spliceMarkers(r.content, { title: 'TITLE' }, { title: 'B' }).newContent, '---\ntitle: "B" # SEOAI:TITLE\nexcerpt: "x"\n---\nBody\n');
  });
});


// ---- ATTRIBUTE markers on an Astro page's layout tag (REAL excerpts, Zunkireelabs/superrank-web src/pages/*.astro, 2026-11-19) ----
describe('Astro: title and description markers on the layout tag', () => {
  // pricing.astro: an expression attribute (jsonLd) BEFORE title/description, and later a component whose title contains `<br>` and `>` characters.
  const PRICING = `---
import { softwareBrands } from '../lib/seo.js';
import Layout from '../layouts/Layout.astro';
import '../styles/styles.css';
import CtaSection from '../components/CtaSection.astro';
import '../styles/pricing.css';
---
<Layout jsonLd={[softwareBrands]} title="SuperRank Pricing: AI Search Visibility Plans from $95/mo" description="SuperRank pricing for brands. Track, measure and improve your brand's performance in AI search. Unlimited users on every plan." bodyClass="page-pricing">
<main>
<CtaSection title="Find out what AI says<br><span class='muted-line'>about your brand</span>" text="Connect your site, pick your prompts and see how ChatGPT, Gemini and Google talk about you." link="Talk to Sales" note="14-day trial · Cancel anytime">
</main>`;
  // book-demo.astro: a bare flag attribute (faqOnly) before title.
  const BOOK = `---
import Layout from '../layouts/Layout.astro';
import '../styles/styles.css';
import '../styles/book-demo.css';
import Faq from '../components/Faq.astro';
const faq = [
  ["What happens on the demo?", "It is a 30-minute live call on your own site. We show you where you are missing from Google and AI answers, and you watch the agent write a fix."],
  ["How long is the demo?", "30 minutes, with no slides."],
  ["Do I need to prepare anything?", "No. Give us your name, work email and website. We audit your site and the prompts your buyers ask before the call."],
  ["What do I get after the call?", "The same day, you get the audit, your first fixes and a plan that fits."],
  ["What if I am not ready for a call?", "You can <a href=\"/get-started\">start a free trial</a> or <a href=\"/talk-to-us\">talk to us</a>."],
  ["How is my information used?", "We only use it to prepare your call. No spam."],
];
---
<Layout faqOnly title="Book a SuperRank Demo: AI Search Visibility Audit" description="Book a 30-minute SuperRank demo on your own site. We show you where you are missing from Google and AI answers, and what the agent would fix first." bodyClass="page-demo">`;
  const PRIVACY = `---
import Layout from '../layouts/Layout.astro';
import '../styles/styles.css';
import '../styles/legal.css';

const updated = 'October 28, 2026';
const sections = [
  { id: 'who', title: 'Who we are' },
  { id: 'collect', title: 'What we collect' },
  { id: 'google-data', title: 'Google user data' },
  { id: 'use', title: 'How we use it' },
  { id: 'limited-use', title: 'Google API Services User Data Policy' },
  { id: 'security', title: 'How we protect it' },
  { id: 'sharing', title: 'Who we share it with' },
  { id: 'retention', title: 'Keeping and deleting data' },
  { id: 'rights', title: 'Your rights' },
  { id: 'cookies', title: 'Cookies and analytics' },
  { id: 'transfers', title: 'Where data is processed' },
  { id: 'children', title: 'Children' },
  { id: 'changes', title: 'Changes to this policy' },
  { id: 'contact', title: 'Contact' },
];
---
<Layout title="Privacy Policy | SuperRank" description="How SuperRank collects, uses and protects your data, including the Google data you choose to connect.">`;

  test('the layout tag\'s literal title and description get an attribute marker; removing it gives the file back exactly', () => {
    for (const src of [PRICING, BOOK, PRIVACY]) {
      const r = ensureMarkers(src, { title: 'TITLE', description: 'METADESCRIPTION' }, 'src/pages/x.astro');
      assert.deepEqual(r.inserted.sort(), ['METADESCRIPTION', 'TITLE']);
      assert.match(r.content, /title=\{\/\* SEOAI:TITLE \*\/ "[^"]+"\}/);
      assert.match(r.content, /description=\{\/\* SEOAI:METADESCRIPTION \*\/ "[^"]+"\}/);
      assert.equal(r.content.replace(/=\{\/\* SEOAI:\w+ \*\/ ("[^"]*")\}/g, '=$1'), src);
    }
  });

  test('only the layout tag is touched: the later component\'s own title attribute (with <br> in it) is left alone', () => {
    const r = ensureMarkers(PRICING, { title: 'TITLE' }, 'src/pages/pricing.astro');
    assert.equal((r.content.match(/SEOAI:/g) || []).length, 1);
    assert.match(r.content, /<CtaSection title="Find out what AI says<br>/);
  });

  test('applying a new title rewrites only the quoted value, keeps the expression and the marker, and escapes a quote', () => {
    const marked = ensureMarkers(BOOK, { title: 'TITLE', description: 'METADESCRIPTION' }, 'x.astro').content;
    const out = spliceMarkers(marked, { title: 'TITLE', description: 'METADESCRIPTION' }, { title: 'Book a "live" demo | SuperRank', description: 'A new description.' });
    assert.equal(out.ok, true);
    assert.match(out.newContent, /title=\{\/\* SEOAI:TITLE \*\/ "Book a \\"live\\" demo \| SuperRank"\}/);
    assert.match(out.newContent, /description=\{\/\* SEOAI:METADESCRIPTION \*\/ "A new description\."\}/);
    assert.match(out.newContent, /<Layout faqOnly title=/);
  });

  test('a second run changes nothing, and the markers are counted once each (no corruption)', () => {
    const once = ensureMarkers(PRIVACY, { title: 'TITLE', description: 'METADESCRIPTION' }, 'x.astro').content;
    assert.equal(ensureMarkers(once, { title: 'TITLE', description: 'METADESCRIPTION' }, 'x.astro').content, once);
    assert.deepEqual(findMarkerCorruption(once), []);
    assert.equal(hasMarker(once, 'TITLE'), true);
  });

  test('refuses, with the reason, instead of guessing: an expression title, no layout tag, layout not first, and non-Astro files', () => {
    const expr = '---\nconst t = "x";\n---\n<Layout title={t} description="d">\n</Layout>\n';
    assert.equal(explainAttrGap(expr, 'title'), 'title-is-an-expression');
    assert.equal(ensureMarkers(expr, { title: 'TITLE' }, 'x.astro').content, expr);
    assert.equal(explainAttrGap('---\n---\n<div>no component</div>\n', 'title'), 'no-component-tag');
    assert.equal(explainAttrGap('---\n---\n<Layout bodyClass="a">\n</Layout>\n', 'title'), 'layout-tag-has-no-title-and-description');
    // a component that is NOT the first one carrying the literals is never chosen
    const notFirst = '---\n---\n<Layout bodyClass="a">\n<Hero title="T" description="D" />\n</Layout>\n';
    assert.equal(explainAttrGap(notFirst, 'title'), 'layout-tag-has-no-title-and-description');
    assert.equal(ensureMarkers(PRIVACY, { title: 'TITLE' }, 'src/pages/x.jsx').content.includes('SEOAI:TITLE */'), false);   // attribute markers are Astro-only
  });

  test('classifyMarkerGap and the real engine agree: this page self-heals, an expression-title page does not', () => {
    assert.equal(classifyMarkerGap('title', 'src/pages/privacy.astro', PRIVACY), 'self-heals');
    assert.equal(classifyMarkerGap('title', 'src/pages/x.astro', '---\nconst t=1;\n---\n<Layout title={t} description="d"></Layout>\n'), 'fatal-no-front-matter');
  });
});


// ---- a front-matter key that differs from the field's name (REAL: Zunkireelabs/web-zenly src/blog/discount-leakage.njk, layout reads `metaDescription`) ----
describe('lineKeys: description lives under another key', () => {
  const ZENNLY = '---\nlayout: layouts/blog-article.njk\ntitle: "Discount Leakage: Hidden Cost of Staff Discounts | Zennly"\nh1: "The real cost of undocumented staff discounts"\nmetaDescription: "Unapproved staff discounts quietly drain margins in spas, salons and multi-branch businesses."\ndatePublished: "2026-07-17"\n---\n<p>Body</p>\n';

  test('without the alias the description has no marker; with it the real key gets one', () => {
    assert.equal(ensureMarkers(ZENNLY, { title: 'TITLE', description: 'METADESCRIPTION' }, 'x.njk').inserted.join(), 'TITLE');
    const r = ensureMarkers(ZENNLY, { title: 'TITLE', description: 'METADESCRIPTION' }, 'x.njk', { lineKeys: { description: 'metaDescription' } });
    assert.deepEqual(r.inserted.sort(), ['METADESCRIPTION', 'TITLE']);
    assert.match(r.content, /^metaDescription: "Unapproved staff discounts[^"]*" # SEOAI:METADESCRIPTION$/m);
    assert.equal(r.content.replace(/ # SEOAI:\w+/g, ''), ZENNLY);                       // comments only
  });

  test('a fix then rewrites that key by marker name; the key and the comment stay', () => {
    const marked = ensureMarkers(ZENNLY, { description: 'METADESCRIPTION' }, 'x.njk', { lineKeys: { description: 'metaDescription' } }).content;
    const out = spliceMarkers(marked, { description: 'METADESCRIPTION' }, { description: 'A better description.' });
    assert.match(out.newContent, /^metaDescription: "A better description\." # SEOAI:METADESCRIPTION$/m);
  });

  test('an alias for a different field does not touch the title, and no alias behaves exactly as before', () => {
    const r = ensureMarkers(ZENNLY, { title: 'TITLE' }, 'x.njk', { lineKeys: { description: 'metaDescription' } });
    assert.match(r.content, /^title: "Discount Leakage[^"]*" # SEOAI:TITLE$/m);
    assert.equal(ensureMarkers(ZENNLY, { title: 'TITLE' }, 'x.njk').content, r.content);
  });
});

// superrank-web PR #15 (2026-11-23): the Astro build stopped with "duplicated mapping key" on a blog post's front matter.
describe('findDuplicateFrontMatterKeys', () => {
  const post = (fm) => `---\n${fm}\n---\n\nBody text.\n`;
  test('a front matter with every key once is clean', () => {
    assert.deepEqual(findDuplicateFrontMatterKeys(post('title: "A"\ndescription: "B"\ndate: 2026-11-01'), 'a.md'), []);
  });
  test('a repeated top-level key is reported once, by name', () => {
    assert.deepEqual(findDuplicateFrontMatterKeys(post('title: "A"\ndescription: "B"\ntitle: "C"\ntitle: "D"'), 'a.md'), ['title']);
  });
  test('quoted keys and CRLF line endings are read too', () => {
    assert.deepEqual(findDuplicateFrontMatterKeys('---\r\n"title": "A"\r\ntitle: "B"\r\n---\r\nx', 'a.md'), ['title']);
  });
  test('the same key nested under another key, or inside a block scalar, is not a repeat', () => {
    assert.deepEqual(findDuplicateFrontMatterKeys(post('title: "A"\nauthor:\n  title: "Dr"\nsummary: |\n  title: not a key\n  more'), 'a.md'), []);
  });
  test('a repeated key after the closing --- (body text) is not read', () => {
    assert.deepEqual(findDuplicateFrontMatterKeys('---\ntitle: "A"\n---\ntitle: "B"\n', 'a.md'), []);
  });
  test('a file with no front matter, or a script file, is never flagged', () => {
    assert.deepEqual(findDuplicateFrontMatterKeys('title: a\ntitle: b\n', 'a.md'), []);
    assert.deepEqual(findDuplicateFrontMatterKeys('---\ntitle: a\ntitle: b\n---\n', 'page.astro'), []);
  });
  test('findMarkerCorruption reports it too, so the batch-branch sync check catches it', () => {
    assert.deepEqual(findMarkerCorruption(post('title: "A"\ntitle: "B"'), 'a.md'), ['front-matter key "title"']);
    assert.deepEqual(findMarkerCorruption(post('title: "A"'), 'a.md'), []);
  });
});

describe('dedupeFrontMatterKeys', () => {
  const post = (fm) => `---\n${fm}\n---\n\nBody text.\n`;
  test('keeps the FIRST copy of a repeated key and drops the later ones, blank lines between them included only where the key was', () => {
    const out = dedupeFrontMatterKeys(post('title: "New"\nexcerpt: "New e"\n\ntitle: "Old"\nexcerpt: "Old e"\ndate: 2026-01-01'), 'a.md');
    assert.equal(out, post('title: "New"\nexcerpt: "New e"\n\ndate: 2026-01-01'));
    assert.deepEqual(findDuplicateFrontMatterKeys(out, 'a.md'), []);
  });
  test('a repeated key takes its indented continuation lines with it, and the closing fence survives', () => {
    const out = dedupeFrontMatterKeys(post('cover:\n  kind: a\ntitle: "T"\ncover:\n  kind: b'), 'a.md');
    assert.equal(out, post('cover:\n  kind: a\ntitle: "T"'));
  });
  test('the body is never touched', () => {
    const src = '---\ntitle: "A"\ntitle: "B"\n---\ntitle: "in the body"\ntitle: "again"\n';
    assert.equal(dedupeFrontMatterKeys(src, 'a.md'), '---\ntitle: "A"\n---\ntitle: "in the body"\ntitle: "again"\n');
  });
  test('a file with nothing to repair comes back unchanged, and so does a script file', () => {
    const ok = post('title: "A"\ndate: 2026-01-01');
    assert.equal(dedupeFrontMatterKeys(ok, 'a.md'), ok);
    const astro = '---\ntitle: a\ntitle: b\n---\n';
    assert.equal(dedupeFrontMatterKeys(astro, 'page.astro'), astro);
  });
});

describe('a table on a site with none captured is built as the standard table, not held (2026-11-26)', () => {
  const sections = [{ heading: 'How the plans compare', body: 'Both plans include support.', table: [{ plan: 'Starter', price: '£10', support: 'Email' }, { plan: 'Pro', price: '£25', support: 'Phone' }] }];
  test('structured table: a full-width table with a header row, inline styles, and a horizontal-scroll safety wrapper; no site-specific classes', () => {
    const r = buildMergeValues('expand-content', { sections }, 'visible', {}, null);
    assert.equal(r.ok, true, r.error);
    const html = JSON.stringify(r.values);
    assert.match(html, /<table[^>]*width:100%;border-collapse:collapse/);
    assert.match(html, /<thead[^>]*>/);
    assert.match(html, /<th[^>]*>Plan<\/th>/);
    assert.match(html, /<td[^>]*>£10<\/td>/);
    assert.doesNotMatch(html, /class="[^"]*(bg-|text-|border-)/);   // no borrowed look
  });
  test('a Markdown table written in the body gets the same standard table', () => {
    const md = [{ heading: 'Compare', body: 'Intro text.\n\n| Plan | Price |\n|---|---|\n| Starter | £10 |\n| Pro | £25 |\n\nAfter text.' }];
    const r = buildMergeValues('expand-content', { sections: md }, 'visible', {}, null);
    assert.equal(r.ok, true, r.error);
    assert.match(JSON.stringify(r.values), /<table/);
  });
  test('a site that HAS captured a table still gets exactly its own classes (the captured table wins)', () => {
    const own = { table: 'min-w-full text-sm', th: 'px-3 py-2 text-left font-semibold', td: 'px-3 py-2', tr: 'border-b', wrapper: 'overflow-x-auto' };
    const r = buildMergeValues('expand-content', { sections }, 'visible', { table: own }, null);
    assert.equal(r.ok, true, r.error);
    assert.match(JSON.stringify(r.values), /min-w-full text-sm/);
  });
});

import { explainLineGap } from './marker-merge.js';
test('explainLineGap says which front-matter problem it is, not always "no-front-matter"', () => {
  assert.equal(explainLineGap('# just a heading\n', 'title'), 'no-front-matter');
  assert.equal(explainLineGap('---\ndescription: "x"\n---\nbody', 'seoTitle'), 'no-seoTitle-line-in-front-matter');
  assert.equal(explainLineGap('---\ntitle: "x"\n---\nbody', 'title'), 'front-matter-value-not-safe-to-annotate');
});

import { isNavigationTemplate as isNavTpl } from './marker-merge.js';
import { test as navTest } from 'node:test';
import navAssert from 'node:assert/strict';
navTest('SRANK-49: a links template captured from the header or menu is recognised, a content block (even with card-header) is not', () => {
  navAssert.equal(isNavTpl({ wrapper: '<ul class="nav-menu">{{items}}</ul>' }), true);
  navAssert.equal(isNavTpl({ item: '<a class="text-sm nav-link" href="{{url}}">' }), true);
  navAssert.equal(isNavTpl('<header class="x"><ul>'), true);
  navAssert.equal(isNavTpl({ wrapper: '<nav aria-label="Related">{{ROWS}}</nav>' }), false, 'a bare <nav> may be a real related-links block');
  navAssert.equal(isNavTpl({ wrapper: '<div class="card card-header">' }), false);
  navAssert.equal(isNavTpl({ wrapper: '<section class="related-guides">' }), false);
  navAssert.equal(isNavTpl(null), false);
});

navTest("SRANK-49: production's stored links templates (2026-12-10): footer and page-shell captures refused, content blocks kept", () => {
  const live = {
    admizz: '<ul class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 space-y-4 min-h-[80vh] overflow-x-clip">\n{{ROWS}}\n</ul>',
    mobilise: '<ul class="footer-link-list section">\n{{ROWS}}\n</ul>',
    chayce: '<ul class="container v2-steps v2-sec">\n{{ROWS}}\n</ul>',
    superrank: '<ul class="container checks section">\n{{ROWS}}\n</ul>',
    zennly: '<ul class="mx-auto max-w-7xl px-6 mt-3 flex flex-col gap-2 max-w-4xl px-5 py-10">\n{{ROWS}}\n</ul>',
    zunkiree: '<ul class="container-custom space-y-1 sm:space-y-3 px-4 py-12 sm:px-6 sm:py-16 lg:px-8 lg:py-20">\n{{ROWS}}\n</ul>',
  };
  const verdict = Object.fromEntries(Object.entries(live).map(([k, wrapper]) => [k, isNavTpl({ wrapper })]));
  navAssert.deepEqual(verdict, { admizz: true, mobilise: true, chayce: false, superrank: false, zennly: false, zunkiree: false });
  navAssert.equal(isNavTpl({ wrapper: '<footer><ul>' }), true);
});

test('JSON-LD on the marker path escapes `<`, so a value cannot close the script tag', () => {
  const jsonLd = { '@type': 'Thing', name: 'x</script><script>alert(1)</script>' };
  for (const type of ['schema', 'breadcrumbs']) {
    const res = buildMergeValues(type, { jsonLd });
    assert.equal(res.ok, true, type);
    const [html] = Object.values(res.values);
    assert.equal(html.match(/<\/script>/g).length, 1, type);
    assert.deepEqual(JSON.parse(html.replace(/^<script[^>]*>|<\/script>$/g, '')), jsonLd);
  }
});

describe('guards against breaking an expanded-content block', () => {
  const S = '<!-- SEOAI:EXPANDEDCONTENT:START -->', E = '<!-- SEOAI:EXPANDEDCONTENT:END -->';
  test('the Chayce shape (two START, one END) is reported as corrupted', () => {
    assert.deepEqual(findMarkerCorruption(`${S}<div></div>\n${S}<div></div>${E}`), ['EXPANDEDCONTENT']);
    assert.deepEqual(findMarkerCorruption(`${S}<div></div>${E}`), []);
  });
  test('unbalanced div/section in a block is reported, balanced is not', () => {
    assert.deepEqual(findUnbalancedBlockHtml('<div class="a"><section><h2>x</h2></section></div>'), []);
    assert.equal(findUnbalancedBlockHtml('<div><section></section>').length, 1);
    assert.equal(findUnbalancedBlockHtml('<div></div></div><section>').length, 2);
  });
});
