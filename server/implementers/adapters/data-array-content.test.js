import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { computeChange, isDataReady } from './data-array-content.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const locationsFixture = readFileSync(join(HERE, 'lib', '__fixtures__', 'locations.js'), 'utf8');
const comparisonsFixture = readFileSync(join(HERE, 'lib', '__fixtures__', 'comparisons.js'), 'utf8');

const fetchLocations = async () => ({ content: locationsFixture });
const fetchComparisons = async () => ({ content: comparisonsFixture });

// Stub for the schemaField insert-path's live-page duplicate check — a page
// with no existing live schema of any type, so inserting is always allowed.
const analyzeNoExistingSchema = async () => ({ ok: true, analysis: { schemaTypes: [] } });

// Three different tenants, three different configs, same adapter code —
// this is the whole point of the generic refactor.
const tenantA = {
  id: 1,
  url_file_map: {
    patterns: [
      { match: '^/locations/([^/]+)$', adapters: { faq: { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/locations.js', idField: 'id', itemsField: 'faqs' } } },
    ],
  },
};
const tenantB = {
  id: 2,
  url_file_map: {
    patterns: [
      { match: '^/compare/([^/]+)$', adapters: { faq: { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/comparisons.js', idField: 'id', itemsField: 'faqs' } } },
    ],
  },
};

describe('data-array-content computeChange — real zunkireelabs-web fixtures via generic config', () => {
  test('tenant A: resolves a real location purely from config, no hardcoded path', async () => {
    const r = await computeChange(tenantA, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchLocations);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/_data/locations.js');
    assert.equal(r.faqDiff.added.length, 1);
  });

  test('tenant B: resolves a real comparison from a DIFFERENT config, same adapter code', async () => {
    const r = await computeChange(tenantB, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/compare/zunkiree-vs-algolia/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchComparisons);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/_data/comparisons.js');
  });

  test('no adapter config for this page -> honest no-file-mapping, not a crash', async () => {
    const r = await computeChange(tenantA, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/compare/zunkiree-vs-algolia/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-file-mapping');
  });

  test('id derived from last URL path segment matches a real entry', async () => {
    const r = await computeChange(tenantA, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/locations/pokhara', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchLocations);
    assert.equal(r.ok, true);
  });

  test('nonexistent id -> honest no-insertion-marker', async () => {
    const r = await computeChange(tenantA, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/locations/nowhere/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });
});

// The `fields` config shape (meta-title, not faq) — this is what unblocks
// pages like /locations/kathmandu/ whose title/description live as plain
// data fields on an Eleventy pagination entry rather than in a per-page
// template file (the config gap that produced "No url_file_map entry
// matches..." for every non-faq generator on these pages until this config
// shape existed).
const tenantAWithMetaTitle = {
  id: 1,
  url_file_map: {
    patterns: [
      {
        match: '^/locations/([^/]+)$',
        adapters: {
          faq: { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/locations.js', idField: 'id', itemsField: 'faqs' },
          'meta-title': { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/locations.js', idField: 'id', fields: { title: 'title', metaDescription: 'description' } },
        },
      },
    ],
  },
};

describe('data-array-content computeChange — fields config (meta-title scalar writes)', () => {
  test('writes selected title + meta description into the real location entry, real fixture', async () => {
    const r = await computeChange(tenantAWithMetaTitle, {
      action_type: 'meta-title',
      content: {
        page: 'https://zunkireelabs.com/locations/kathmandu/',
        selectedTitle: 'AI Development in Kathmandu — Zunkiree Labs',
        metaDescription: 'A tightened, on-length meta description for the Kathmandu location page.',
      },
    }, fetchLocations);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/_data/locations.js');
    assert.match(r.newContent, /title: "AI Development in Kathmandu — Zunkiree Labs"/);
    assert.match(r.newContent, /description: "A tightened, on-length meta description for the Kathmandu location page\."/);
    // sibling entries and unrelated fields on the same entry must be untouched
    assert.match(r.newContent, /id: "pokhara"/);
    assert.match(r.newContent, /phone: "\+977-9849839728"/);
  });

  test('title-only draft (no metaDescription yet) writes only the title field', async () => {
    const r = await computeChange(tenantAWithMetaTitle, {
      action_type: 'meta-title',
      content: { page: 'https://zunkireelabs.com/locations/pokhara/', selectedTitle: 'New Pokhara Title' },
    }, fetchLocations);
    assert.equal(r.ok, true);
    assert.match(r.newContent, /title: "New Pokhara Title"/);
  });

  test('no title selected yet -> honest draft-not-ready, not a crash', async () => {
    const r = await computeChange(tenantAWithMetaTitle, {
      action_type: 'meta-title',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/' },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'draft-not-ready');
  });

  test('a page with no meta-title adapter configured (e.g. glossary) still falls through to the honest no-file-mapping failure', async () => {
    const tenantGlossaryOnlyFaq = {
      id: 3,
      url_file_map: {
        patterns: [
          { match: '^/glossary/([^/]+)$', adapters: { faq: { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/glossary.js', idField: 'id', itemsField: 'faqs' } } },
        ],
      },
    };
    const r = await computeChange(tenantGlossaryOnlyFaq, {
      action_type: 'meta-title',
      content: { page: 'https://zunkireelabs.com/glossary/agentic-commerce/', selectedTitle: 'x' },
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-file-mapping');
  });
});

// Regression for the production incident (zunkireelabs.com's index page
// shipped a second, visually mismatched Q&A block): this adapter's
// scalarValuesFromDraft used to call marker-merge's buildMergeValues with
// only (actionType, content, mode, componentTemplates) — silently dropping
// the site's designProfile, the 5th argument buildMergeValues uses to
// project the site's REAL accordion/component markup when no explicit
// componentTemplates entry is configured. Losing that argument meant any
// site relying on the profile projection (rather than an explicit
// componentTemplates entry) got marker-merge.js's generic DEFAULT_* markup
// instead — a real, silent design mismatch with no gate catching it.
describe('data-array-content computeScalarFieldChange — designProfile plumbing', () => {
  const usableProfile = {
    version: 2,
    typography: { body: 'text-base text-gray-700', heading: { item: 'text-2xl font-semibold' } },
    layout: { container: 'container-custom' },
    components: {}, // no captured accordion — qa-content's projector doesn't need one
  };
  const tenantWithFieldsQa = (designProfile) => ({
    id: 1,
    url_file_map: {
      siteRoot: { designProfile },
      patterns: [
        { match: '^/locations/([^/]+)$', adapters: { 'qa-content': { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/locations.js', idField: 'id', fields: { qaContent: 'qaHtml' } } } },
      ],
    },
  });

  test('a designProfile on the site is actually used to render — not silently dropped in favor of the generic default', async () => {
    const r = await computeChange(tenantWithFieldsQa(usableProfile), {
      action_type: 'qa-content',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchLocations);
    assert.equal(r.ok, true);
    const written = r.changedRegions.find((c) => c.field === 'qaContent');
    assert.ok(written, 'expected the qaContent field to be written');
    // The profile's own typography class must appear in the rendered HTML —
    // proof the projection ran — and the hardcoded generic wrapper class
    // marker-merge.js's DEFAULT_QA_TEMPLATE uses must NOT appear.
    assert.match(written.after, /text-2xl font-semibold/);
    assert.doesNotMatch(written.after, /class=\\"qa-content\\"/);
  });

  test('with no designProfile at all, still falls back to the generic default rather than crashing', async () => {
    const r = await computeChange(tenantWithFieldsQa(null), {
      action_type: 'qa-content',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchLocations);
    assert.equal(r.ok, true);
    const written = r.changedRegions.find((c) => c.field === 'qaContent');
    assert.match(written.after, /class=\\"qa-content\\"/);
  });
});

// Regression for the 2026-09-10 incident (PR #92, 7 zunkireelabs.com blog
// posts): this adapter's scalarValuesFromDraft/computeScalarFieldChange
// computed `page` from the draft but never passed it into buildMergeValues,
// so marker-merge.js's blog-context sanitization (isBlogPage/
// sanitizeCapturedTemplate — added 2026-09-09 for exactly this class of
// defect) silently never ran for ANY page generated through this
// data-array adapter (i.e. every pagination-generated page, blog posts
// included) — only the marker-splice path (backend.js) ever threaded page
// through. A site's captured section-scale componentTemplates.faq (real
// homepage markup, container + section-headline heading) shipped verbatim
// into blog article body copy as a result.
describe('data-array-content computeScalarFieldChange — blog page context reaches buildMergeValues', () => {
  const sectionScaleFaqTemplate = {
    wrapper: '<dl class="container-custom py-12 md:py-20">\n{{ROWS}}\n</dl>',
    row: '  <dt class="text-2xl md:text-3xl font-normal text-gray-900">{{QUESTION}}</dt>\n  <dd class="text-lg text-gray-600">{{ANSWER}}</dd>',
  };
  const blogJsonFixture = JSON.stringify([
    { id: 'exploring-the-best-it-companies-in-nepal' },
    { id: 'some-guide' },
  ]);
  const fetchBlogPosts = async () => ({ content: blogJsonFixture });
  // `fields` (a plain string field holding rendered HTML), same shape as the
  // existing designProfile-plumbing test's `qaContent: 'qaHtml'` above —
  // this is the actual code path (computeScalarFieldChange ->
  // scalarValuesFromDraft -> buildMergeValues) the 2026-09-10 incident went
  // through. An `itemsField` config (raw question/answer items, no rendered
  // HTML/componentTemplates involved at all) never touches buildMergeValues
  // and isn't the shape that broke.
  const tenantBlogFaq = {
    id: 1,
    url_file_map: {
      siteRoot: { componentTemplates: { faq: sectionScaleFaqTemplate } },
      patterns: [
        { match: '^/blog/([^/]+)/?$', adapters: { faq: { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/blog.json', idField: 'id', fields: { faq: 'faqHtml' } } } },
      ],
    },
  };

  test('a blog-post draft strips the captured template\'s section-container/heading-scale classes', async () => {
    const r = await computeChange(tenantBlogFaq, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/blog/exploring-the-best-it-companies-in-nepal/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchBlogPosts);
    assert.equal(r.ok, true);
    const written = r.changedRegions.find((c) => c.field === 'faq');
    assert.ok(written, 'expected the faqHtml field to be written');
    assert.doesNotMatch(written.after, /container-custom/, 'blog post must not get the section-level container');
    assert.doesNotMatch(written.after, /md:text-3xl/, 'blog post must not get the section-headline-scale heading');
  });

  test('a page type this site conventionally builds AS its own section (a service page) keeps the site\'s real captured styling untouched', async () => {
    const tenantNonBlogFaq = {
      ...tenantBlogFaq,
      url_file_map: {
        ...tenantBlogFaq.url_file_map,
        // Same adapter/template/data file, but a /services/ route — per
        // classifyPageType this is a page type sites conventionally build
        // with their own dedicated, section-scale FAQ block (same
        // established behavior marker-merge.test.js's 2026-09-09 regression
        // coverage already locks in for /services/), so the real captured
        // styling should ship unmodified here.
        patterns: [
          { match: '^/services/([^/]+)/?$', adapters: { faq: { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/blog.json', idField: 'id', fields: { faq: 'faqHtml' } } } },
        ],
      },
    };
    const r = await computeChange(tenantNonBlogFaq, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/services/some-guide/', items: [{ question: 'Q?', answer: 'A' }] },
    }, fetchBlogPosts);
    assert.equal(r.ok, true);
    const written = r.changedRegions.find((c) => c.field === 'faq');
    assert.match(written.after, /container-custom/);
    assert.match(written.after, /md:text-3xl/);
  });
});

// nestedField — location × service pages (e.g. /locations/kathmandu/aeo-seo/),
// where the real content lives at services.<serviceId> on the location
// object: a plain KEYED object, not another id-matched array entry. Real
// report this closes: these pages produced "No url_file_map entry matches"
// for every generator, since the old idFromPageUrl (last URL segment only)
// had no way to express "match the location by its OWN id, then reach one
// level deeper into a specific named property."
const tenantAWithNestedServices = {
  id: 1,
  url_file_map: {
    patterns: [
      {
        match: '^/locations/([^/]+)/([^/]+)/?$',
        adapters: {
          'meta-title': { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/locations.js', idField: 'id', nestedField: 'services', fields: { title: 'title', metaDescription: 'description' } },
        },
      },
    ],
  },
};

describe('data-array-content computeChange — nestedField (location × service pages)', () => {
  test('writes into the real nested services.<id> sub-object, sibling services and fields untouched', async () => {
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'meta-title',
      content: {
        page: 'https://zunkireelabs.com/locations/kathmandu/aeo-seo/',
        selectedTitle: 'AEO & SEO in Kathmandu — Zunkiree Labs',
        metaDescription: 'Refreshed, on-length meta description for the Kathmandu AEO/SEO service page.',
      },
    }, fetchLocations);
    assert.equal(r.ok, true);
    assert.match(r.newContent, /title: "AEO & SEO in Kathmandu — Zunkiree Labs"/);
    assert.match(r.newContent, /description: "Refreshed, on-length meta description for the Kathmandu AEO\/SEO service page\."/);
    // a sibling service's own title on the SAME location must be untouched
    assert.match(r.newContent, /title: "AI Development Services in Kathmandu"/);
    // the location's own top-level title (a different field entirely) must be untouched
    assert.match(r.newContent, /title: "AI Development Company in Kathmandu \| Zunkiree Labs"/);
  });

  test('a location with no services object at all -> honest no-insertion-marker, not a guess', async () => {
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'meta-title',
      content: { page: 'https://zunkireelabs.com/locations/pokhara/aeo-seo/', selectedTitle: 'x' },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
    assert.match(r.error, /services\.aeo-seo/);
  });

  test('a real location but a service id that does not exist on it -> honest no-insertion-marker', async () => {
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'meta-title',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/not-a-real-service/', selectedTitle: 'x' },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });

  test('URL too short to have both a location and a service segment -> honest no-file-mapping', async () => {
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'meta-title',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/', selectedTitle: 'x' },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-file-mapping');
  });
});

// isDataReady is the pre-flight readiness check agents/lib/recommendations.js
// calls before ever surfacing a recommendation, so a page whose nested
// service data doesn't exist yet stops resurfacing as a dead-end
// recommendation every refresh (previously only discovered per-draft, at
// apply time, via the exact same no-insertion-marker error the tests above
// assert on). Same fixture/config, so "ready according to this check" and
// "computeChange actually succeeds" can never quietly disagree.
describe('data-array-content isDataReady — pre-flight check mirrors computeChange exactly', () => {
  const config = tenantAWithNestedServices.url_file_map.patterns[0].adapters['meta-title'];

  test('a real location + real service -> ready', async () => {
    const ready = await isDataReady(tenantAWithNestedServices, 'https://zunkireelabs.com/locations/kathmandu/aeo-seo/', config, fetchLocations);
    assert.equal(ready, true);
  });

  test('a location with no services object at all -> not ready', async () => {
    const ready = await isDataReady(tenantAWithNestedServices, 'https://zunkireelabs.com/locations/pokhara/aeo-seo/', config, fetchLocations);
    assert.equal(ready, false);
  });

  test('a real location but a service id that does not exist on it -> not ready', async () => {
    const ready = await isDataReady(tenantAWithNestedServices, 'https://zunkireelabs.com/locations/kathmandu/not-a-real-service/', config, fetchLocations);
    assert.equal(ready, false);
  });

  test('URL too short to have both segments -> not ready', async () => {
    const ready = await isDataReady(tenantAWithNestedServices, 'https://zunkireelabs.com/locations/kathmandu/', config, fetchLocations);
    assert.equal(ready, false);
  });
});

// itemsParentField — web-zenly's Feature pages, where the FAQ-like content
// ("objections") sits at a FIXED key one level under each matched entry
// (objections.items), unlike solutions.json's own faq array which is
// already top-level. Distinct from nestedField above: there is only ONE id
// here (the feature slug from the URL's last segment) — objections is not
// derived from a second URL segment, it's the same fixed key on every entry.
const tenantWithNestedObjections = {
  id: 5,
  url_file_map: {
    patterns: [
      {
        match: '^/features/([^/]+)/?$',
        adapters: {
          faq: { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/features.json', idField: 'slug', itemsParentField: 'objections', itemsField: 'items' },
        },
      },
    ],
  },
};
const featuresFixture = JSON.stringify([
  {
    slug: 'booking',
    name: 'Booking',
    metaDescription: 'Existing description, untouched.',
    objections: { headline: 'Things we get asked.', items: [{ question: 'Existing objection?', answer: 'Existing answer.' }] },
  },
  { slug: 'reports', name: 'Reports', objections: { headline: 'Questions.' } },
  { slug: 'payment-tracking', name: 'Payment Tracking' },
]);
const fetchFeatures = async () => ({ content: featuresFixture });

describe('data-array-content computeChange — itemsParentField (Feature-page objections.items)', () => {
  test('appends into the real nested objections.items array, existing item and sibling fields untouched', async () => {
    const r = await computeChange(tenantWithNestedObjections, {
      action_type: 'faq',
      content: { page: 'https://zennly.example.com/features/booking/', items: [{ question: 'What booking software fits a multi-branch spa?', answer: 'Zennly.' }] },
    }, fetchFeatures);
    assert.equal(r.ok, true);
    const parsed = JSON.parse(r.newContent);
    const booking = parsed.find((f) => f.slug === 'booking');
    assert.equal(booking.objections.items.length, 2);
    assert.ok(booking.objections.items.some((i) => i.question === 'Existing objection?'));
    assert.ok(booking.objections.items.some((i) => i.question === 'What booking software fits a multi-branch spa?'));
    // sibling top-level fields on the same entry, and other entries entirely, untouched
    assert.equal(booking.metaDescription, 'Existing description, untouched.');
    assert.equal(booking.objections.headline, 'Things we get asked.');
    assert.equal(parsed.find((f) => f.slug === 'reports').objections.headline, 'Questions.');
  });

  test('creates a brand-new items array when objections exists but items does not', async () => {
    const r = await computeChange(tenantWithNestedObjections, {
      action_type: 'faq',
      content: { page: 'https://zennly.example.com/features/reports/', items: [{ question: 'Q?', answer: 'A.' }] },
    }, fetchFeatures);
    assert.equal(r.ok, true);
    const parsed = JSON.parse(r.newContent);
    const reports = parsed.find((f) => f.slug === 'reports');
    assert.equal(reports.objections.items.length, 1);
    assert.equal(reports.objections.headline, 'Questions.'); // sibling field on the same nested object untouched
  });

  test('an entry with no objections object at all -> honest no-insertion-marker, not a guess', async () => {
    const r = await computeChange(tenantWithNestedObjections, {
      action_type: 'faq',
      content: { page: 'https://zennly.example.com/features/payment-tracking/', items: [{ question: 'Q?', answer: 'A.' }] },
    }, fetchFeatures);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
    assert.match(r.error, /objections/);
  });

  test('a slug that does not exist in the data file at all -> honest no-insertion-marker', async () => {
    const r = await computeChange(tenantWithNestedObjections, {
      action_type: 'faq',
      content: { page: 'https://zennly.example.com/features/not-a-real-feature/', items: [{ question: 'Q?', answer: 'A.' }] },
    }, fetchFeatures);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });
});

describe('data-array-content isDataReady — itemsParentField mirrors computeChange exactly', () => {
  const config = tenantWithNestedObjections.url_file_map.patterns[0].adapters.faq;

  test('a real feature with objections.items already present -> ready', async () => {
    assert.equal(await isDataReady(tenantWithNestedObjections, 'https://zennly.example.com/features/booking/', config, fetchFeatures), true);
  });

  test('a real feature with objections but no items yet -> still ready (objections object exists)', async () => {
    assert.equal(await isDataReady(tenantWithNestedObjections, 'https://zennly.example.com/features/reports/', config, fetchFeatures), true);
  });

  test('a real feature with no objections object at all -> not ready', async () => {
    assert.equal(await isDataReady(tenantWithNestedObjections, 'https://zennly.example.com/features/payment-tracking/', config, fetchFeatures), false);
  });

  test('a slug that does not exist at all -> not ready', async () => {
    assert.equal(await isDataReady(tenantWithNestedObjections, 'https://zennly.example.com/features/not-a-real-feature/', config, fetchFeatures), false);
  });
});

// 'location-service-bootstrap' is the SAFE_RECOVERY write path
// (agents/lib/location-service-gap.js decides WHETHER to authorize it;
// this only tests what actually gets written once authorized) — it creates
// the missing EMPTY services.<id> container, never any content, so the same
// generators exercised above can then write real fields into it exactly the
// way they already do for kathmandu's real services.
describe('data-array-content computeChange — location-service-bootstrap (structural recovery)', () => {
  const baseConfig = tenantAWithNestedServices.url_file_map.patterns[0].adapters['meta-title'];

  test('location has no services object at all -> creates services AND the nested entry, both empty', async () => {
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'location-service-bootstrap',
      content: { page: 'https://zunkireelabs.com/locations/pokhara/aeo-seo/', baseConfig },
    }, fetchLocations);
    assert.equal(r.ok, true);
    assert.equal(r.bootstrap, true);
    assert.match(r.newContent, /id:\s*"pokhara"[\s\S]*?services:\s*\{\s*["']?aeo-seo["']?:\s*\{\s*\}/);
    // sibling location's real content untouched
    assert.match(r.newContent, /title: "AI Development Services in Kathmandu"/);
  });

  test('location already has a services object but not this service -> adds only the new key, siblings untouched', async () => {
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'location-service-bootstrap',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/quantum-computing/', baseConfig },
    }, fetchLocations);
    assert.equal(r.ok, true);
    assert.match(r.newContent, /["']?quantum-computing["']?:\s*\{\s*\}/);
    assert.match(r.newContent, /"ai-development":\s*\{/); // untouched sibling
  });

  test('entry already exists -> refuses rather than overwriting real content', async () => {
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'location-service-bootstrap',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/aeo-seo/', baseConfig },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'already-exists');
  });

  test('the newly-created container is then a normal, ready insertion point for a real generator', async () => {
    const bootstrapped = await computeChange(tenantAWithNestedServices, {
      action_type: 'location-service-bootstrap',
      content: { page: 'https://zunkireelabs.com/locations/pokhara/aeo-seo/', baseConfig },
    }, fetchLocations);
    const fetchBootstrapped = async () => ({ content: bootstrapped.newContent });
    const r = await computeChange(tenantAWithNestedServices, {
      action_type: 'meta-title',
      content: { page: 'https://zunkireelabs.com/locations/pokhara/aeo-seo/', selectedTitle: 'SEO & AEO in Pokhara' },
    }, fetchBootstrapped);
    assert.equal(r.ok, true);
    assert.match(r.newContent, /title: "SEO & AEO in Pokhara"/);
  });
});

describe('data-array-content computeChange — json-array format, synthetic fixture', () => {
  const jsonFixture = JSON.stringify([
    { id: 'widget-a', name: 'Widget A', faqs: [{ question: 'Hand-authored', answer: 'Kept as-is' }] },
    { id: 'widget-b', name: 'Widget B' },
  ]);
  const tenantC = {
    id: 3,
    url_file_map: {
      patterns: [{ match: '^/products/([^/]+)$', adapters: { faq: { id: 'data-array-content', format: 'json-array', dataFile: 'data/products.json', idField: 'id', itemsField: 'faqs' } } }],
    },
  };
  const fetchJson = async () => ({ content: jsonFixture });

  test('appends to an existing faqs array, hand-authored item preserved', async () => {
    const r = await computeChange(tenantC, {
      action_type: 'faq',
      content: { page: 'https://example.com/products/widget-a/', items: [{ question: 'New?', answer: 'Yes.' }] },
    }, fetchJson);
    assert.equal(r.ok, true);
    const parsed = JSON.parse(r.newContent);
    assert.equal(parsed[0].faqs.length, 2);
    assert.ok(parsed[0].faqs.some((f) => f.question === 'Hand-authored'));
  });

  test('creates a brand-new faqs field when absent', async () => {
    const r = await computeChange(tenantC, {
      action_type: 'faq',
      content: { page: 'https://example.com/products/widget-b/', items: [{ question: 'Q?', answer: 'A.' }] },
    }, fetchJson);
    assert.equal(r.ok, true);
    const parsed = JSON.parse(r.newContent);
    assert.equal(parsed[1].faqs.length, 1);
  });
});

describe('data-array-content computeChange — flat-array shape (zunkireelabs-web homepage faq.json shape)', () => {
  const flatFixture = JSON.stringify([{ question: 'Existing?', answer: 'Kept as-is', _aiManaged: true }]);
  const tenantD = {
    id: 4,
    url_file_map: {
      pages: {
        '/': { adapters: { faq: { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/faq.json', shape: 'flat-array' } } },
      },
    },
  };
  const fetchFlat = async () => ({ content: flatFixture });
  const fetchEmptyFlat = async () => ({ content: '[]' });

  test('appends to an empty flat array', async () => {
    const r = await computeChange(tenantD, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/', items: [{ question: 'New?', answer: 'Yes.' }] },
    }, fetchEmptyFlat);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/_data/faq.json');
    const parsed = JSON.parse(r.newContent);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].question, 'New?');
  });

  test('idempotent re-apply updates the AI-managed region instead of duplicating', async () => {
    const r = await computeChange(tenantD, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/', items: [{ question: 'Existing?', answer: 'Updated answer' }] },
    }, fetchFlat);
    assert.equal(r.ok, true);
    const parsed = JSON.parse(r.newContent);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].answer, 'Updated answer');
  });

  test('hand-authored items (no _aiManaged flag) are preserved alongside AI-managed ones', async () => {
    const mixedFixture = JSON.stringify([
      { question: 'Hand-authored', answer: 'Never touched' },
      { question: 'Existing?', answer: 'Kept as-is', _aiManaged: true },
    ]);
    const r = await computeChange(tenantD, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/', items: [{ question: 'New?', answer: 'Yes.' }] },
    }, async () => ({ content: mixedFixture }));
    assert.equal(r.ok, true);
    const parsed = JSON.parse(r.newContent);
    assert.equal(parsed.length, 2);
    assert.ok(parsed.some((f) => f.question === 'Hand-authored'));
    assert.ok(parsed.some((f) => f.question === 'New?'));
    assert.ok(!parsed.some((f) => f.question === 'Existing?'));
  });

  test('"shape: flat-array" + "idField" together is an honest invalid-config, not a silent guess', async () => {
    const badTenant = {
      id: 5,
      url_file_map: {
        pages: {
          '/': { adapters: { faq: { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/faq.json', shape: 'flat-array', idField: 'id' } } },
        },
      },
    };
    const r = await computeChange(badTenant, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/', items: [{ question: 'Q?', answer: 'A.' }] },
    }, fetchFlat);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'invalid-config');
  });

  test('flat-array config needs no itemsField — only dataFile/shape', async () => {
    const r = await computeChange(tenantD, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/', items: [{ question: 'New?', answer: 'Yes.' }] },
    }, fetchEmptyFlat);
    assert.equal(r.ok, true);
    assert.equal(r.changedRegions[0].field, '(root array)');
  });

  // renderMode is always 'visible' here — resolve.js's resolveImplementerForApply
  // only ever routes a 'faq' draft to this adapter once the real render-mode
  // decision (lib/faq-render-mode.js) has already come out 'visible', so this
  // adapter never has to (and never does) redecide it. Without this field,
  // store/drafts.js's countVisibleFaqDrafts/hasImplementedVisibleFaqForPage
  // can't see drafts this adapter wrote at all — see that function's comment.
  test('always stamps renderMode: visible on its result', async () => {
    const r = await computeChange(tenantD, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/', items: [{ question: 'New?', answer: 'Yes.' }] },
    }, fetchEmptyFlat);
    assert.equal(r.ok, true);
    assert.equal(r.renderMode, 'visible');
  });
});

// schemaField config — real report: "Add Review or AggregateRating JSON-LD
// schema" recommendations for /locations/<location>/<service>/ pages (e.g.
// /locations/kathmandu/web-development/) always failed with "No
// url_file_map entry matches", because these pages are rendered by ONE
// shared pagination template (location-service.njk) for every
// location×service combination — a marker splice there would apply one
// page's schema to every page using that template, so schema was never
// wired to `file`/marker-merge for this pattern (see url-file-map.js's
// isPageMapped/resolveAdapter). schemaField is the safe fix: it writes into
// this specific entry's own field in the data array (the same real
// per-page-uniqueness mechanism `fields` already proves out for
// meta-title), for the site's own template to render.
const tenantAWithSchema = {
  id: 1,
  url_file_map: {
    patterns: [
      {
        match: '^/locations/([^/]+)/([^/]+)/?$',
        adapters: {
          schema: { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/locations.js', idField: 'id', nestedField: 'services', schemaField: 'reviewSchema' },
        },
      },
    ],
  },
};

describe('data-array-content computeChange — schemaField (JSON-LD object writes)', () => {
  const jsonLd = { '@context': 'https://schema.org', '@type': 'Article', headline: 'Web Development in Kathmandu' };

  test('inserts a brand-new schema field into the real nested services.<id> sub-object', async () => {
    const r = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/web-development/', jsonLd, placeholderFields: [] },
    }, fetchLocations, undefined, analyzeNoExistingSchema);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/_data/locations.js');
    assert.match(r.newContent, /reviewSchema:\s*\{/);
    assert.match(r.newContent, /"headline":\s*"Web Development in Kathmandu"/);
    // sibling service and the location's own top-level fields untouched
    assert.match(r.newContent, /title: "AI Development Services in Kathmandu"/);
    assert.match(r.newContent, /id: "pokhara"/);
  });

  test('splices an EXISTING schema field in place on a second draft, does not duplicate it', async () => {
    const first = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/web-development/', jsonLd, placeholderFields: [] },
    }, fetchLocations, undefined, analyzeNoExistingSchema);
    const fetchAfterFirst = async () => ({ content: first.newContent });
    const updatedJsonLd = { ...jsonLd, headline: 'Updated headline' };
    const second = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/web-development/', jsonLd: updatedJsonLd, placeholderFields: [] },
    }, fetchAfterFirst);
    assert.equal(second.ok, true);
    assert.match(second.newContent, /"headline":\s*"Updated headline"/);
    assert.doesNotMatch(second.newContent, /Web Development in Kathmandu/);
    assert.equal((second.newContent.match(/reviewSchema/g) || []).length, 1);
  });

  test('no jsonLd on the draft -> honest draft-not-ready, never a silent no-op', async () => {
    const r = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/web-development/' },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'draft-not-ready');
  });

  test('unresolved placeholder fields refuse to auto-apply, same rule as the marker-merge schema path', async () => {
    const r = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: {
        page: 'https://zunkireelabs.com/locations/kathmandu/web-development/',
        jsonLd, placeholderFields: ['reviewRating.ratingValue'],
      },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'draft-not-ready');
    assert.match(r.error, /unverified placeholder/);
  });

  test('a service id that does not exist on the location -> honest no-insertion-marker, never fabricated', async () => {
    const r = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/not-a-real-service/', jsonLd, placeholderFields: [] },
    }, fetchLocations);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });

  test('written content is valid JS — a fresh computeChange re-parse of the result succeeds', async () => {
    const r = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/web-development/', jsonLd, placeholderFields: [] },
    }, fetchLocations, undefined, analyzeNoExistingSchema);
    assert.equal(r.ok, true);
    const reparsed = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/aeo-seo/', jsonLd, placeholderFields: [] },
    }, async () => ({ content: r.newContent }), undefined, analyzeNoExistingSchema);
    assert.equal(reparsed.ok, true);
  });

  test('refuses to insert a NEW schema field when the live page already renders this @type (would create a duplicate)', async () => {
    const analyzeHasArticle = async () => ({ ok: true, analysis: { schemaTypes: ['Article'] } });
    const r = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/web-development/', jsonLd, placeholderFields: [] },
    }, fetchLocations, undefined, analyzeHasArticle);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'would-duplicate-schema');
    assert.match(r.error, /already has real "Article" schema/);
  });

  test('a failed live-page fetch does not block the insert — only a confirmed existing type refuses', async () => {
    const analyzeFailed = async () => ({ ok: false, error: 'timeout' });
    const r = await computeChange(tenantAWithSchema, {
      action_type: 'schema',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/web-development/', jsonLd, placeholderFields: [] },
    }, fetchLocations, undefined, analyzeFailed);
    assert.equal(r.ok, true);
  });
});

// Regression coverage for the file-scope-safety investigation: meta-title
// and faq/qa-content routinely share one dataFile (see tenantAWithMetaTitle
// above — both point at src/_data/locations.js), and github-ops.js's
// needsFamilyWriteMarker only flags that a batch's later commits touch an
// already-touched _data file — it relies on each draft's own computeChange
// being applied against the batch branch's CURRENT tip (not stale base
// content) to actually avoid clobbering an earlier draft's write. This was
// previously true only by inspection of the caller wiring (auto-remediation
// applies serially, preview/apply re-fetch off the batch branch); nothing
// exercised the actual two-draft splice sequence end-to-end.
describe('data-array-content computeChange — cross-generator batch sequencing (shared _data file safety)', () => {
  test('a meta-title draft applied after a faq draft on the same entry preserves both writes', async () => {
    const first = await computeChange(tenantAWithMetaTitle, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/', items: [{ question: 'New Q?', answer: 'New A' }] },
    }, fetchLocations);
    assert.equal(first.ok, true);

    const second = await computeChange(tenantAWithMetaTitle, {
      action_type: 'meta-title',
      content: {
        page: 'https://zunkireelabs.com/locations/kathmandu/',
        selectedTitle: 'AI Development in Kathmandu — Zunkiree Labs',
        metaDescription: 'A tightened, on-length meta description for the Kathmandu location page.',
      },
    }, async () => ({ content: first.newContent }));

    assert.equal(second.ok, true);
    // the faq draft's earlier write survives the meta-title draft's splice
    assert.match(second.newContent, /New Q\?/);
    // and the meta-title draft's own write is present
    assert.match(second.newContent, /title: "AI Development in Kathmandu — Zunkiree Labs"/);
    // an unrelated sibling entry is untouched by either draft
    assert.match(second.newContent, /id: "pokhara"/);
  });

  test('two faq drafts for different pages in the same dataFile both land, applied in sequence', async () => {
    const first = await computeChange(tenantAWithMetaTitle, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/locations/kathmandu/', items: [{ question: 'Kathmandu Q?', answer: 'Kathmandu A' }] },
    }, fetchLocations);
    assert.equal(first.ok, true);

    const second = await computeChange(tenantAWithMetaTitle, {
      action_type: 'faq',
      content: { page: 'https://zunkireelabs.com/locations/pokhara/', items: [{ question: 'Pokhara Q?', answer: 'Pokhara A' }] },
    }, async () => ({ content: first.newContent }));

    assert.equal(second.ok, true);
    assert.match(second.newContent, /Kathmandu Q\?/);
    assert.match(second.newContent, /Pokhara Q\?/);
  });
});

describe('data-array-content computeChange — content-integrity-repair (data-array-generated pages)', () => {
  const widgetA = '<table><tbody></tbody></table>';
  const widgetB = '<table><tbody></tbody></table>'; // identical markup on a SIBLING entry, on purpose
  const fixture = `export default [
  { id: "widget-a", name: "Widget A", content: "intro text ${widgetA} more text" },
  { id: "widget-b", name: "Widget B", content: "intro text ${widgetB} more text" },
];
`;
  const tenantE = {
    id: 5,
    url_file_map: {
      patterns: [{
        match: '^/products/([^/]+)$',
        adapters: { 'content-integrity-repair': { id: 'data-array-content', format: 'js-export-array', dataFile: 'src/_data/products.js', idField: 'id' } },
      }],
    },
  };
  const fetchProducts = async () => ({ content: fixture });

  test('removes a broken table anchor scoped to the matched entry only — the identical anchor on a sibling entry is untouched', async () => {
    const r = await computeChange(tenantE, {
      action_type: 'content-integrity-repair',
      content: { page: 'https://example.com/products/widget-a/', fixType: 'malformed-table', anchorHtml: widgetA, replacement: '' },
    }, fetchProducts);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/_data/products.js');
    // widget-a's own table is gone...
    assert.doesNotMatch(r.newContent.split('widget-b')[0], /<table>/);
    // ...but widget-b's byte-identical table survives — scoping to the
    // matched object's own range is what makes this safe despite the two
    // entries sharing identical markup.
    assert.match(r.newContent.split('widget-b')[1], /<table>/);
  });

  test('faq-schema-mismatch anchors on originalRaw and writes the new JSON-LD verbatim', async () => {
    const schemaFixture = `export default [
  { id: "widget-a", name: "Widget A", schema: '{"old":"data"}' },
];
`;
    const r = await computeChange(tenantE, {
      action_type: 'content-integrity-repair',
      content: {
        page: 'https://example.com/products/widget-a/', fixType: 'faq-schema-mismatch',
        originalRaw: '{"old":"data"}', jsonLd: { '@type': 'FAQPage', mainEntity: [] },
      },
    }, async () => ({ content: schemaFixture }));
    assert.equal(r.ok, true);
    assert.match(r.newContent, /"@type":"FAQPage"/);
    assert.doesNotMatch(r.newContent, /"old":"data"/);
  });

  test('anchor no longer found verbatim (source changed since detection) -> honest source-anchor-not-found, never a guess', async () => {
    const r = await computeChange(tenantE, {
      action_type: 'content-integrity-repair',
      content: { page: 'https://example.com/products/widget-a/', fixType: 'malformed-table', anchorHtml: '<table><tbody><tr><td>real row</td></tr></tbody></table>', replacement: '' },
    }, fetchProducts);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'source-anchor-not-found');
  });

  test('unknown fixType -> honest draft-not-ready, never a silent no-op', async () => {
    const r = await computeChange(tenantE, {
      action_type: 'content-integrity-repair',
      content: { page: 'https://example.com/products/widget-a/', fixType: 'not-a-real-fixtype' },
    }, fetchProducts);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'draft-not-ready');
  });

  test('no entry matches this id -> honest no-insertion-marker', async () => {
    const r = await computeChange(tenantE, {
      action_type: 'content-integrity-repair',
      content: { page: 'https://example.com/products/does-not-exist/', fixType: 'malformed-table', anchorHtml: widgetA, replacement: '' },
    }, fetchProducts);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });

  test('no adapter configured for content-integrity-repair on this route -> honest no-file-mapping, not a crash', async () => {
    const tenantNoAdapter = {
      id: 6,
      url_file_map: { patterns: [{ match: '^/products/([^/]+)$', adapters: {} }] },
    };
    const r = await computeChange(tenantNoAdapter, {
      action_type: 'content-integrity-repair',
      content: { page: 'https://example.com/products/widget-a/', fixType: 'malformed-table', anchorHtml: widgetA, replacement: '' },
    }, fetchProducts);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-file-mapping');
  });

  test('a fresh computeChange re-parse of the result succeeds — the write is valid JS', async () => {
    const r = await computeChange(tenantE, {
      action_type: 'content-integrity-repair',
      content: { page: 'https://example.com/products/widget-a/', fixType: 'malformed-table', anchorHtml: widgetA, replacement: '' },
    }, fetchProducts);
    assert.equal(r.ok, true);
    const reread = await computeChange(tenantE, {
      action_type: 'content-integrity-repair',
      content: { page: 'https://example.com/products/widget-b/', fixType: 'malformed-table', anchorHtml: widgetB, replacement: '' },
    }, async () => ({ content: r.newContent }));
    assert.equal(reread.ok, true);
  });
});

// chayce-properties builds /elderly-removals-<slug>/ from src/_data/localAreas.json: the URL's last segment is
// "elderly-removals-wellingborough" but the data entry's own id is "wellingborough". `idPrefix` strips the fixed text.
describe('data-array-content computeChange — idPrefix (permalink wraps the data id in fixed text)', () => {
  const localAreas = JSON.stringify([
    { slug: 'kettering', name: 'Kettering', seoTitle: 'Removals Kettering | Chayce' },
    { slug: 'wellingborough', name: 'Wellingborough', seoTitle: 'Removals Wellingborough: Residential & Elderly Moves | Chayce' },
  ], null, 2);
  const fetchAreas = async () => ({ content: localAreas });
  const chayce = {
    id: 3,
    url_file_map: {
      patterns: [{
        match: '^/elderly-removals-(kettering|wellingborough)/?$',
        adapters: { 'meta-title': { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/localAreas.json', idField: 'slug', idPrefix: 'elderly-removals-', fields: { title: 'seoTitle' } } },
      }],
    },
  };
  const draftFor = (page) => ({ action_type: 'meta-title', content: { page, selectedTitle: 'New Wellingborough Title | Chayce', metaDescription: 'unused: no data field' } });

  test('matches the entry whose slug is the URL minus the prefix, and rewrites only that entry\'s title', async () => {
    const r = await computeChange(chayce, draftFor('https://chayceproperties.com/elderly-removals-wellingborough/'), fetchAreas);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/_data/localAreas.json');
    assert.equal(r.changedRegions.length, 1);
    const after = JSON.parse(r.newContent);
    assert.equal(after[1].seoTitle, 'New Wellingborough Title | Chayce');
    assert.equal(after[0].seoTitle, 'Removals Kettering | Chayce', 'the other area is untouched');
    assert.equal(r.newContent.split('\n').length, r.oldContent.split('\n').length, 'one line changed, nothing added');
  });

  test('a URL that does not start with the prefix gets no id, so nothing is guessed', async () => {
    const noPrefix = { ...chayce, url_file_map: { patterns: [{ ...chayce.url_file_map.patterns[0], match: '^/(wellingborough)/?$' }] } };
    const r = await computeChange(noPrefix, draftFor('https://chayceproperties.com/wellingborough/'), fetchAreas);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-file-mapping');
  });

  test('a slug that is not in the data file is refused, not matched loosely', async () => {
    const r = await computeChange(chayce, draftFor('https://chayceproperties.com/elderly-removals-kettering-north/'), async () => ({ content: localAreas }));
    assert.equal(r.ok, false);
  });
});

// Chayce's city pages: one JSON array, one object per city, a hand-written FAQ at `localFaqs` as { q, a }, and (new) a related-posts list.
const CITIES = JSON.stringify([
  { slug: 'corby', name: 'Corby', localFaqs: [{ q: 'Do you cover Corby?', a: 'Yes.' }] },
  { slug: 'kettering', name: 'Kettering', localFaqs: [{ q: 'Which council covers Kettering?', a: 'North Northamptonshire.' }] },
], null, 2);
const cityConfig = (extra = {}) => ({ id: 'data-array-content', format: 'json-array', idField: 'slug', idPrefix: 'elderly-removals-', dataFile: 'src/_data/localAreas.json', ...extra });
const citySite = (adapters) => ({ id: 8864, url_file_map: { patterns: [{ match: '^/elderly-removals-(kettering|corby)/?$', adapters }] } });
const KETTERING = 'https://chayceproperties.com/elderly-removals-kettering/';
const fetchCities = async () => ({ content: CITIES });

describe('data-array-content: FAQ items written with the data file\'s own key names (itemKeys)', () => {
  const site = citySite({ faq: cityConfig({ itemsField: 'localFaqs', itemKeys: { question: 'q', answer: 'a' } }) });
  const draft = { action_type: 'faq', content: { page: KETTERING, items: [{ question: 'Do you offer parking help in Kettering?', answer: 'Yes, we arrange it.' }] } };

  test('appends { q, a } to the right city and leaves the other city and the hand-written item alone', async () => {
    const r = await computeChange(site, draft, fetchCities);
    assert.equal(r.ok, true, r.error);
    const out = JSON.parse(r.newContent);
    const k = out.find((c) => c.slug === 'kettering'); const c = out.find((x) => x.slug === 'corby');
    assert.deepEqual(k.localFaqs[0], { q: 'Which council covers Kettering?', a: 'North Northamptonshire.' });
    assert.equal(k.localFaqs.length, 2);
    assert.equal(k.localFaqs[1].q, 'Do you offer parking help in Kettering?');
    assert.equal(k.localFaqs[1].a, 'Yes, we arrange it.');
    assert.equal('question' in k.localFaqs[1], false, 'never the default key names');
    assert.deepEqual(c, JSON.parse(CITIES).find((x) => x.slug === 'corby'));
  });
  test('re-applying replaces only the AI-managed item and the diff reads q/a back', async () => {
    const first = await computeChange(site, draft, fetchCities);
    const again = await computeChange(site, { ...draft, content: { ...draft.content, items: [{ question: 'Do you offer parking help in Kettering?', answer: 'Yes, and we pay the permit fee.' }] } }, async () => ({ content: first.newContent }));
    assert.equal(again.ok, true);
    assert.equal(JSON.parse(again.newContent).find((c) => c.slug === 'kettering').localFaqs.length, 2);
    assert.equal(again.faqDiff.modified.length, 1);
  });
  test('without itemKeys the original question/answer behaviour is unchanged', async () => {
    const plain = citySite({ faq: cityConfig({ itemsField: 'localFaqs' }) });
    const spelled = CITIES.replaceAll('"q":', '"question":').replaceAll('"a":', '"answer":');
    const r = await computeChange(plain, draft, async () => ({ content: spelled }));
    assert.equal(JSON.parse(r.newContent).find((c) => c.slug === 'kettering').localFaqs[1].question, 'Do you offer parking help in Kettering?');
    // Against a { q, a } file those same default names would publish a blank question, so that is refused.
    assert.equal((await computeChange(plain, draft, fetchCities)).reason, 'invalid-config');
  });
  test('malformed itemKeys are refused before any file is read', async () => {
    let reads = 0;
    for (const bad of [{ question: 'q' }, { question: 'q', answer: 'q' }, { question: 'a b', answer: 'a' }, 'q']) {
      const r = await computeChange(citySite({ faq: cityConfig({ itemsField: 'localFaqs', itemKeys: bad }) }), draft, async () => { reads++; return { content: CITIES }; });
      assert.equal(r.ok, false, JSON.stringify(bad)); assert.equal(r.reason, 'invalid-config');
    }
    assert.equal(reads, 0);
  });
});

describe('data-array-content: internal-links written as a STRUCTURED related-posts list, never HTML', () => {
  const site = citySite({ 'internal-links': cityConfig({ itemsField: 'relatedPosts' }) });
  const sug = (u, t, a = 'anchor') => ({ anchorText: a, targetUrl: u, targetTitle: t, rationale: 'r' });
  const draft = (suggestions) => ({ action_type: 'internal-links', content: { page: KETTERING, suggestions } });

  test('creates relatedPosts as { title, href } with the post\'s real title and a site-relative path', async () => {
    const r = await computeChange(site, draft([sug('https://chayceproperties.com/blog/when-to-downsize-uk/', 'When Is the Right Time to Downsize?'), sug('https://chayceproperties.com/blog/downsizing-checklist-what-to-keep-uk/', 'Downsizing Checklist UK')]), fetchCities);
    assert.equal(r.ok, true, r.error);
    const k = JSON.parse(r.newContent).find((c) => c.slug === 'kettering');
    assert.deepEqual(k.relatedPosts.map(({ title, href }) => ({ title, href })), [
      { title: 'When Is the Right Time to Downsize?', href: '/blog/when-to-downsize-uk/' },
      { title: 'Downsizing Checklist UK', href: '/blog/downsizing-checklist-what-to-keep-uk/' },
    ]);
    assert.ok(!/<a |<ul|<li/.test(r.newContent), 'no HTML is written');
    assert.deepEqual(JSON.parse(r.newContent).find((c) => c.slug === 'corby'), JSON.parse(CITIES).find((x) => x.slug === 'corby'));
  });
  test('falls back to the anchor text when the target has no title, drops duplicates, and caps at 3 by default', async () => {
    const many = ['a', 'b', 'c', 'd', 'e'].map((x) => sug(`/blog/${x}/`, '', `Anchor ${x}`));
    const r = await computeChange(site, draft([sug('/blog/a/', '', 'Dup A'), ...many]), fetchCities);
    const k = JSON.parse(r.newContent).find((c) => c.slug === 'kettering');
    assert.equal(k.relatedPosts.length, 3);
    assert.equal(k.relatedPosts[0].title, 'Dup A');
    assert.deepEqual(new Set(k.relatedPosts.map((p) => p.href)).size, 3);
  });
  test('maxItems and itemKeys are honoured', async () => {
    const s2 = citySite({ 'internal-links': cityConfig({ itemsField: 'related', maxItems: 2, itemKeys: { title: 'label', href: 'url' } }) });
    const r = await computeChange(s2, draft([sug('/blog/a/', 'A'), sug('/blog/b/', 'B'), sug('/blog/c/', 'C')]), fetchCities);
    const k = JSON.parse(r.newContent).find((c) => c.slug === 'kettering');
    assert.deepEqual(k.related.map(({ label, url }) => ({ label, url })), [{ label: 'A', url: '/blog/a/' }, { label: 'B', url: '/blog/b/' }]);
  });
  test('re-applying replaces the AI-managed list instead of stacking', async () => {
    const first = await computeChange(site, draft([sug('/blog/a/', 'A')]), fetchCities);
    const again = await computeChange(site, draft([sug('/blog/b/', 'B')]), async () => ({ content: first.newContent }));
    const k = JSON.parse(again.newContent).find((c) => c.slug === 'kettering');
    assert.deepEqual(k.relatedPosts.map((p) => p.href), ['/blog/b/']);
  });
  test('a draft with no usable suggestion is refused, and unsupported shapes are refused before any read', async () => {
    assert.equal((await computeChange(site, draft([{ anchorText: 'x' }, { targetUrl: '' }]), fetchCities)).reason, 'draft-not-ready');
    let reads = 0; const spy = async () => { reads++; return { content: CITIES }; };
    const flat = citySite({ 'internal-links': { id: 'data-array-content', format: 'json-array', dataFile: 'src/_data/localAreas.json', shape: 'flat-array', itemsField: 'relatedPosts' } });
    assert.equal((await computeChange(flat, draft([sug('/blog/a/', 'A')]), spy)).reason, 'invalid-config');
    assert.equal(reads, 0);
  });
  test('a text-field internal-links config (fields) still takes the original HTML path, unchanged', async () => {
    const htmlSite = citySite({ 'internal-links': cityConfig({ fields: { links: 'internalLinksHtml' } }) });
    const r = await computeChange(htmlSite, draft([sug('/blog/a/', 'A')]), fetchCities);
    assert.ok(r.ok === false || /internalLinksHtml/.test(r.newContent || ''), 'takes the scalar-field path, not the list path');
  });
});

test('a FAQ setting that disagrees with the file it writes is refused; the matching one creates, edits and keeps hand-written items', async () => {
  let content = 'export default [\n  { id: "a", faq: [{ q: "Hand?", a: "Kept" }] },\n  { id: "b" },\n];\n';
  const site = (extra) => ({ id: 9, url_file_map: { patterns: [{ match: '^/compare/([^/]+)$', adapters: { faq: { id: 'data-array-content', format: 'js-export-array', dataFile: 'd.js', idField: 'id', ...extra } } }] } });
  const run = (config, page, question) => computeChange(site(config), { action_type: 'faq', content: { page: `https://x.com/compare/${page}`, items: [{ question, answer: 'A.' }] } }, async () => ({ content }));
  for (const wrong of [{ itemsField: 'faqs' }, { itemsField: 'faq' }]) {
    const r = await run(wrong, 'a', 'New?');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'invalid-config');
  }
  const right = { itemsField: 'faq', itemKeys: { question: 'q', answer: 'a' } };
  for (const [page, question] of [['a', 'First?'], ['a', 'Second?'], ['b', 'Created?']]) {
    const r = await run(right, page, question);
    assert.equal(r.ok, true, r.error);
    content = r.newContent;
  }
  const data = new Function(content.replace('export default', 'return'))();
  assert.deepEqual(data[0].faq.map((f) => f.q), ['Hand?', 'Second?']);
  assert.deepEqual(data[1].faq.map((f) => f.q), ['Created?']);
});
