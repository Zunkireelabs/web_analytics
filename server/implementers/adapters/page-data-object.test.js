import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { computeChange, hasManagedLinksSection, withoutManagedLinksSection, slugOfTarget, withRelatedSlugs, templateImportPath, __testables } from './page-data-object.js';

const { findPageDataObjectRange, findExportedItemsArray, readDataFileConfig, targetFilePath } = __testables;

// A trimmed, real shape (Admizz Education's src/app/study-in-australia/
// page.tsx, 2026-09-11) — a local data object passed as `data={...}` to a
// shared template, with a hand-authored faqItems array already on it.
const PAGE_FIXTURE = `import type { Metadata } from "next";
import CountryPageTemplate from "@/components/ui/CountryPageTemplate";

export const metadata: Metadata = {
  title: "Study in Australia - Admizz Education",
};

const ausData: CountryPageData = {
  countryName: "Australia",
  quickFacts: [
    { label: "Capital", value: "Canberra" },
  ],
  faqItems: [
    { question: "Is Australia good for students?", answer: "Yes, world-ranked universities." },
    { question: "How much does it cost?", answer: "AUD 20,000-50,000 per year." },
  ],
};

export default async function StudyInAustraliaPage() {
  return <CountryPageTemplate data={ausData} blogPosts={[]} />;
}
`;

// A local data object (same shape the adapter follows fine) that simply has
// no faqItems field on it yet — the field-level gap this adapter must
// refuse rather than fabricate a starting point for.
const NO_FAQ_FIXTURE = `import CityLandingTemplate from "@/components/city-landing/CityLandingTemplate";

const cityData = {
  city: "Birgunj",
  hero: { heading: "Birgunj" },
};

export default function BirgunjPage() {
  return <CityLandingTemplate data={cityData} />;
}
`;

// A page whose template prop references an imported var with no local
// declaration in this file — this adapter does not follow imports.
const IMPORTED_DATA_FIXTURE = `import { externalData } from "./data";
import SomeTemplate from "@/components/SomeTemplate";

export default function Page() {
  return <SomeTemplate data={externalData} />;
}
`;

const site = {
  id: 8862,
  url_file_map: {
    pages: {
      '/study-in-australia': { file: 'src/app/study-in-australia/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
      '/birgunj': { file: 'src/app/birgunj/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
      '/imported': { file: 'src/app/imported/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
    },
  },
};

const fetchPage = async () => ({ content: PAGE_FIXTURE });
const fetchNoFaq = async () => ({ content: NO_FAQ_FIXTURE });
const fetchImported = async () => ({ content: IMPORTED_DATA_FIXTURE });

describe('findPageDataObjectRange', () => {
  test('follows data={ausData} to the real local object, not the JSX below it', () => {
    const { range, varName } = findPageDataObjectRange(PAGE_FIXTURE);
    assert.equal(varName, 'ausData');
    assert.ok(range);
    const slice = PAGE_FIXTURE.slice(range.start, range.end + 1);
    assert.ok(slice.includes('faqItems'));
    assert.ok(!slice.includes('StudyInAustraliaPage'));
  });

  test('data prop referencing an import with no local declaration -> null, not a guess', () => {
    const { range, error } = findPageDataObjectRange(IMPORTED_DATA_FIXTURE);
    assert.equal(range, null);
    assert.match(error, /externalData/);
  });
});

describe('computeChange', () => {
  test('faq: appends new AI-managed items inside the existing faqItems array, hand-authored items untouched', async () => {
    const r = await computeChange(site, {
      action_type: 'faq',
      content: {
        page: 'https://admizzeducation.com/study-in-australia',
        items: [{ question: 'What is the visa process?', answer: 'Apply for subclass 500.' }],
      },
    }, fetchPage);
    assert.equal(r.ok, true);
    assert.equal(r.filePath, 'src/app/study-in-australia/page.tsx');
    assert.ok(r.newContent.includes('What is the visa process?'));
    // Hand-authored items survive verbatim.
    assert.ok(r.newContent.includes('Is Australia good for students?'));
    assert.ok(r.newContent.includes('How much does it cost?'));
    assert.equal(r.renderMode, 'visible');
  });

  test('page with no existing faqItems array -> refuses honestly, never fabricates a starting point', async () => {
    const r = await computeChange(site, {
      action_type: 'faq',
      content: { page: 'https://admizzeducation.com/birgunj', items: [{ question: 'Q', answer: 'A' }] },
    }, fetchNoFaq);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
    assert.match(r.error, /faqItems/);
  });

  test('data prop references an import, not a local const -> refuses rather than following the import', async () => {
    const r = await computeChange(site, {
      action_type: 'faq',
      content: { page: 'https://admizzeducation.com/imported', items: [{ question: 'Q', answer: 'A' }] },
    }, fetchImported);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });

  test('action types other than faq are refused, not silently no-op', async () => {
    const r = await computeChange(site, {
      action_type: 'schema',
      content: { page: 'https://admizzeducation.com/study-in-australia', jsonLd: { '@type': 'Thing' } },
    }, fetchPage);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'invalid-config');
  });

  test('no adapter config for this page -> honest no-file-mapping, not a crash', async () => {
    const r = await computeChange(site, {
      action_type: 'faq',
      content: { page: 'https://admizzeducation.com/nowhere', items: [{ question: 'Q', answer: 'A' }] },
    }, fetchPage);
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-file-mapping');
  });
});

// Admizz's generated blog/answer pages (e.g. src/app/uk-student-visa-cost-2027/page.tsx): a JSON-style local `post`
// object (quoted keys) spread into GeneratedBlogPost — `{...post}` instead of `data={post}`.
const SPREAD_FIXTURE = `import type { Metadata } from "next";
import GeneratedBlogPost from "@/components/GeneratedBlogPost";

const post = {
  "title": "UK Student Visa Cost 2027",
  "slug": "uk-student-visa-cost-2027",
  "sections": [
    { "heading": "The three costs", "body": "Three separate amounts." }
  ],
  "faqItems": [
    {
      "answer": "GBP 558 from outside the UK.",
      "question": "How much is the UK student visa fee?"
    }
  ],
  "publishedAt": "2026-04-24T13:16:00.000Z"
};

export const metadata: Metadata = { title: "UK Student Visa Cost 2027" };

export default function Page() {
  return <GeneratedBlogPost {...post} />;
}
`;
const SCHEMA_ONLY_FIXTURE = SPREAD_FIXTURE.replace('"publishedAt"', '"faqSchemaOnly": true,\n  "publishedAt"');
const SPREAD_PROPS_FIXTURE = `import Wrapper from "@/components/Wrapper";
export default function Page(props) {
  return <Wrapper {...props} />;
}
`;
const SPREAD_IMPORTED_FIXTURE = `import { post } from "./post";
import GeneratedBlogPost from "@/components/GeneratedBlogPost";
export default function Page() {
  return <GeneratedBlogPost {...post} />;
}
`;
const LOWERCASE_SPREAD_FIXTURE = `const rest = { faqItems: [] };
export default function Page() {
  return <div {...rest} />;
}
`;
const spreadSite = {
  id: 8862,
  url_file_map: { pages: {
    '/uk-student-visa-cost-2027': { file: 'src/app/uk-student-visa-cost-2027/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
    '/schema-only': { file: 'src/app/schema-only/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
    '/props': { file: 'src/app/props/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
    '/imported-post': { file: 'src/app/imported-post/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
    '/lower': { file: 'src/app/lower/page.tsx', adapters: { faq: { id: 'page-data-object' } } },
  } },
};
const spreadDraft = (page) => ({ action_type: 'faq', content: { page, items: [{ question: 'Is the IHS refundable?', answer: 'Only in limited cases, per GOV.UK.' }] } });

describe('{...post} spread pages (Admizz GeneratedBlogPost / answers)', () => {
  test('findPageDataObjectRange follows {...post} to the local const, not the JSX', () => {
    const { range, varName } = findPageDataObjectRange(SPREAD_FIXTURE);
    assert.equal(varName, 'post');
    assert.ok(range);
    assert.match(SPREAD_FIXTURE.slice(range.start, range.end), /"faqItems"/);
    assert.doesNotMatch(SPREAD_FIXTURE.slice(range.start, range.end), /GeneratedBlogPost/);
  });

  test('data={x} still wins over a spread when both are present', () => {
    const c = 'const a = { faqItems: [] };\nconst b = { faqItems: [] };\nexport default function P() { return <X data={a} {...b} />; }\n';
    assert.equal(findPageDataObjectRange(c).varName, 'a');
  });

  test('faq: appends inside the existing "faqItems" array, hand-authored item untouched, structure intact', async () => {
    const r = await computeChange(spreadSite, spreadDraft('/uk-student-visa-cost-2027'), async () => ({ content: SPREAD_FIXTURE }));
    assert.equal(r.ok, true);
    assert.match(r.newContent, /How much is the UK student visa fee\?/);
    assert.match(r.newContent, /Is the IHS refundable\?/);
    assert.match(r.newContent, /"faqItems"\s*:\s*\[\s*\{/, 'repo validate-content.mjs needs this exact opening to survive');
    assert.equal(r.newContent.includes('<GeneratedBlogPost {...post} />'), true, 'JSX untouched');
    assert.equal(r.renderMode, 'visible');
    // everything outside the faqItems array is byte-identical
    const strip = (s) => s.replace(/"faqItems"\s*:\s*\[[\s\S]*?\]\s*,\n/, '');
    assert.equal(strip(r.newContent), strip(SPREAD_FIXTURE));
  });

  test('faqSchemaOnly: true is refused — items would feed schema with no visible FAQ', async () => {
    const r = await computeChange(spreadSite, spreadDraft('/schema-only'), async () => ({ content: SCHEMA_ONLY_FIXTURE }));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'faq-schema-only');
  });

  test('a spread of props with no local const is refused, never guessed', async () => {
    const r = await computeChange(spreadSite, spreadDraft('/props'), async () => ({ content: SPREAD_PROPS_FIXTURE }));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });

  test('a spread of an imported object is refused rather than following the import', async () => {
    const r = await computeChange(spreadSite, spreadDraft('/imported-post'), async () => ({ content: SPREAD_IMPORTED_FIXTURE }));
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'no-insertion-marker');
  });

  test('a spread on a lower-case DOM element is not a template hand-off', async () => {
    const r = await computeChange(spreadSite, spreadDraft('/lower'), async () => ({ content: LOWERCASE_SPREAD_FIXTURE }));
    assert.equal(r.ok, false);
  });
});

// Admizz's city pages: the page imports its content object from a data module and the FAQ lives at faq.items as { q, a } (real shape
// of src/data/cities/birgunj.ts, trimmed). There is another `items` array earlier in the object that must never be touched.
const CITY_DATA = `import type { CityLandingData } from "./types";

export const birgunjData: CityLandingData = {
  meta: { title: "Study abroad from Birgunj", description: "Counselling in Birgunj." },
  services: {
    heading: "What we do",
    items: [
      { title: "Counselling", body: "One to one." },
    ],
  },
  faq: {
    eyebrow: "FAQ",
    heading: "Birgunj questions, answered",
    items: [
      {
        q: "Do I need to travel to Kathmandu to apply?",
        a: "No. Our Birgunj office handles everything.",
      },
    ],
  },
};
`;
const cityPage = (extra = {}) => ({
  id: 8862,
  url_file_map: { pages: { '/birgunj': { file: 'src/app/birgunj/page.tsx', adapters: { faq: {
    id: 'page-data-object', dataFile: 'src/data/cities/birgunj.ts', exportName: 'birgunjData', itemsPath: ['faq', 'items'], itemKeys: { question: 'q', answer: 'a' }, ...extra,
  } } } } },
});
const cityDraft = { action_type: 'faq', content: { page: 'https://admizzeducation.com/birgunj', items: [{ question: 'Can I apply online?', answer: 'Yes, from home.' }] } };
const fetchCity = async () => ({ content: CITY_DATA });

describe('page-data-object dataFile mode (imported data module, nested items path, q/a keys)', () => {
  test('appends inside faq.items with the data file\'s own key names; hand-written items and the other `items` array untouched', async () => {
    const r = await computeChange(cityPage(), cityDraft, fetchCity);
    assert.equal(r.ok, true, r.error);
    assert.equal(r.filePath, 'src/data/cities/birgunj.ts');
    assert.match(r.newContent, /\{ q: "Can I apply online\?", a: "Yes, from home\." \},/);
    assert.doesNotMatch(r.newContent, /question:/, 'must not write question/answer keys into a q/a file');
    assert.match(r.newContent, /q: "Do I need to travel to Kathmandu to apply\?"/);
    const faqStart = r.newContent.indexOf('faq: {');
    assert.ok(r.newContent.indexOf('SEOAI:FAQ:START') > faqStart, 'inside the faq block');
    assert.equal(r.newContent.slice(0, r.newContent.indexOf('faq: {')), CITY_DATA.slice(0, CITY_DATA.indexOf('faq: {')), 'everything before faq is byte-identical');
    assert.equal(r.renderMode, 'visible');
  });
  test('re-applying replaces only the AI-managed region, and the diff reads the q/a items back', async () => {
    const first = await computeChange(cityPage(), cityDraft, fetchCity);
    const second = await computeChange(cityPage(), { ...cityDraft, content: { ...cityDraft.content, items: [{ question: 'Can I apply online?', answer: 'Yes, from home, any time.' }] } }, async () => ({ content: first.newContent }));
    assert.equal(second.ok, true);
    assert.equal((second.newContent.match(/SEOAI:FAQ:START/g) || []).length, 1);
    assert.deepEqual(second.faqDiff.modified.length, 1);
    assert.match(second.newContent, /Yes, from home, any time\./);
  });
  test('without dataFile the original behaviour is unchanged', () => {
    assert.deepEqual(readDataFileConfig({ id: 'page-data-object' }), { ok: true, mode: 'local' });
    assert.equal(targetFilePath({ url_file_map: { pages: { '/x': { file: 'src/app/x/page.tsx', adapters: { faq: { id: 'page-data-object' } } } } } }, 'https://a.com/x'), 'src/app/x/page.tsx');
  });
  test('the PR and rollback steps target the data file, not the page file', () => {
    assert.equal(targetFilePath(cityPage(), 'https://admizzeducation.com/birgunj'), 'src/data/cities/birgunj.ts');
  });
  test('refuses a wrong export name, a path that is not an array, and a missing nested object — never guesses', async () => {
    const a = await computeChange(cityPage({ exportName: 'otherData' }), cityDraft, fetchCity);
    assert.equal(a.ok, false); assert.equal(a.reason, 'no-insertion-marker');
    const b = await computeChange(cityPage({ itemsPath: ['faq', 'heading'] }), cityDraft, fetchCity);
    assert.equal(b.ok, false); assert.equal(b.reason, 'no-insertion-marker');
    const c = await computeChange(cityPage({ itemsPath: ['nope', 'items'] }), cityDraft, fetchCity);
    assert.equal(c.ok, false); assert.equal(c.reason, 'no-insertion-marker');
  });
  test('a hostile or malformed config is refused before any file is read', async () => {
    let reads = 0; const fetch = async () => { reads++; return { content: CITY_DATA }; };
    for (const bad of [{ dataFile: '../../etc/passwd.ts' }, { dataFile: '/abs/path.ts' }, { dataFile: 'src/data/x.json' }, { dataFile: 'src/data/a b.ts' }, { exportName: 'a;b' }, { itemsPath: [] }, { itemsPath: ['faq', 'a.b'] }, { itemKeys: { question: 'q', answer: 'q' } }]) {
      const r = await computeChange(cityPage(bad), cityDraft, fetch);
      assert.equal(r.ok, false, JSON.stringify(bad)); assert.equal(r.reason, 'invalid-config', JSON.stringify(bad));
    }
    assert.equal(reads, 0);
  });
  test('a data object that sets faqSchemaOnly is refused', async () => {
    const r = await computeChange(cityPage(), cityDraft, async () => ({ content: CITY_DATA.replace('faq: {', 'faqSchemaOnly: true,\n  faq: {') }));
    assert.equal(r.ok, false); assert.equal(r.reason, 'faq-schema-only');
  });
  test('findExportedItemsArray walks the nested path to the right array, not the first `items`', () => {
    const cfg = readDataFileConfig(cityPage().url_file_map.pages['/birgunj'].adapters.faq);
    const { arrayRange } = findExportedItemsArray(CITY_DATA, cfg);
    assert.match(CITY_DATA.slice(arrayRange.start, arrayRange.end), /Kathmandu/);
    assert.doesNotMatch(CITY_DATA.slice(arrayRange.start, arrayRange.end), /Counselling/);
  });
});

// ---- internal links into `sections` (Admizz's generated blog posts: <GeneratedBlogPost {...post} />) ----------------------------------------------------------
import { buildRelatedGuidesBody, linksSectionRange, canHandleInternalLinks } from './page-data-object.js';

const POST_FIXTURE = `import GeneratedBlogPost from "@/components/GeneratedBlogPost";

const post = {
  "title": "NOC for Study Abroad",
  "sections": [
    {
      "heading": "What is the NOC?",
      "body": "The NOC is a certificate. See [the portal](https://noc.moest.gov.np)."
    },
    {
      "heading": "Sources",
      "body": "- [Ministry portal](https://noc.moest.gov.np)"
    }
  ],
  "faqItems": [
    { "question": "Is it online?", "answer": "Yes." }
  ],
  "path": "/how-to-get-your-noc"
};

export default function Page() {
  return <GeneratedBlogPost {...post} />;
}
`;
const NOSRC_FIXTURE = POST_FIXTURE.replace(/,\n    \{\n      "heading": "Sources",\n      "body": "- \[Ministry portal\]\(https:\/\/noc\.moest\.gov\.np\)"\n    \}/, '');
const SITE = { id: 8862, url_file_map: { pages: { '/how-to-get-your-noc': { file: 'src/app/how-to-get-your-noc/page.tsx' } } } };
const draft = (suggestions) => ({ action_type: 'internal-links', content: { page: '/how-to-get-your-noc', suggestions } });
const SUGG = [
  { targetUrl: '/study-in-australia', anchorText: 'studying in Australia' },
  { targetUrl: 'https://admizzeducation.com/ielts-preparation', anchorText: 'IELTS preparation' },
];
const fetcher = (content) => async () => ({ content, sha: 'x' });

describe('page-data-object: internal links', () => {
  test('buildRelatedGuidesBody writes a Markdown list, skips targets already linked, dedupes, and refuses unsafe targets', () => {
    const b = buildRelatedGuidesBody([...SUGG, { targetUrl: '/study-in-australia', anchorText: 'again' }, { targetUrl: 'javascript:x', anchorText: 'bad' }, { targetUrl: '/has space', anchorText: 'bad2' }], POST_FIXTURE);
    assert.deepEqual([b.ok, b.count], [true, 2]);
    assert.equal(b.body, '- [studying in Australia](/study-in-australia)\n- [IELTS preparation](https://admizzeducation.com/ielts-preparation)');
    assert.equal(buildRelatedGuidesBody([{ targetUrl: 'https://noc.moest.gov.np', anchorText: 'portal' }], POST_FIXTURE).ok, false, 'already linked from the page');
    assert.equal(buildRelatedGuidesBody([{ targetUrl: '/a', anchorText: 'A [x]' }], '').body, '- [A x](/a)', 'brackets in an anchor cannot break the link');
  });

  describe('the bare "Related guides" list an earlier run wrote (our own markers) is removed, nothing else', () => {
    const LIST = `    {
      "heading": "Sources",
      "body": "- [Ministry portal](https://noc.moest.gov.np)"
    }`;
    const WITH_LIST = POST_FIXTURE.replace(LIST, `    /* SEOAI:INTERNALLINKS:START */
      { heading: "Related guides", body: "- [study abroad](/study-abroad)", },
      /* SEOAI:INTERNALLINKS:END */
${LIST}`);
    test('own-cards template: a removal change that keeps every hand-written section and still parses', async () => {
      assert.equal(hasManagedLinksSection(WITH_LIST), true);
      assert.equal(hasManagedLinksSection(POST_FIXTURE), false);
      const r = await computeChange(SITE, draft(SUGG), fetcher(WITH_LIST), 'main');
      assert.equal(r.ok, true);
      assert.equal(r.newContent, withoutManagedLinksSection(WITH_LIST));
      assert.doesNotMatch(r.newContent, /SEOAI:INTERNALLINKS|Related guides/);
      assert.match(r.newContent, /"heading": "What is the NOC\?"/);
      assert.match(r.newContent, /"heading": "Sources"/);
      assert.match(r.newContent, /"faqItems"/);
      assert.doesNotThrow(() => new Function(r.newContent.replace(/^import .*$/m, '').replace('export default function', 'function').replace(/return <GeneratedBlogPost \{\.\.\.post\} \/>;/, 'return post;')));
      assert.equal((await computeChange(SITE, draft(SUGG), fetcher(r.newContent), 'main')).reason, 'already-linked', 'once removed, nothing is left to do');
    });
    test('a hand-written "Related guides" section (no markers) is never touched', () => {
      const hand = POST_FIXTURE.replace(LIST, `    { "heading": "Related guides", "body": "- [x](/x)" },\n${LIST}`);
      assert.equal(withoutManagedLinksSection(hand), hand);
    });
  });

  test('never writes a bulleted "Related guides" list: the template draws its own related-article cards, so the answer is "already linked"', async () => {
    const r = await computeChange(SITE, draft(SUGG), fetcher(POST_FIXTURE), 'main');
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'already-linked');
    assert.match(r.error, /related-article cards/);
    assert.equal(r.newContent, undefined, 'nothing is written to the file');
    // the same for a post with no Sources section
    assert.equal((await computeChange(SITE, draft(SUGG), fetcher(NOSRC_FIXTURE), 'main')).reason, 'already-linked');
  });

  describe('hand-picked links through the template\'s own related cards (relatedSlugs)', () => {
    const WITH_SLUG = POST_FIXTURE.replace('"title": "NOC for Study Abroad",', '"title": "NOC for Study Abroad",\n  "slug": "how-to-get-your-noc",');
    const TEMPLATE = 'export interface P { relatedSlugs?: string[] | null }';
    const byPath = (page, tpl) => async (site, path) => (path === 'src/components/GeneratedBlogPost.tsx' ? (tpl == null ? null : { content: tpl }) : { content: page, sha: 'x' });
    // Admizz maps every post through one pattern; a target counts only when its own file is a post of the same template (SRANK-49).
    const POSTS = { patterns: [{ match: '^/([a-z0-9-]+)$', file: 'src/app/$1/page.tsx' }] };
    const LINKS = [{ targetUrl: 'https://admizzeducation.com/5-benefits-of-studying-in-uae', anchorText: 'UAE' }, { targetUrl: '/study-in-australia', anchorText: 'Australia' }, { targetUrl: 'https://other.example/x', anchorText: 'elsewhere' }];

    test('slugOfTarget: a same-site single-segment link is a slug; other sites, nested paths and junk are not', () => {
      assert.equal(slugOfTarget('https://admizzeducation.com/5-benefits-of-studying-in-uae', 'admizzeducation.com'), '5-benefits-of-studying-in-uae');
      assert.equal(slugOfTarget('/study-in-australia', 'admizzeducation.com'), 'study-in-australia');
      assert.equal(slugOfTarget('https://www.admizzeducation.com/a-post/?x=1', 'https://admizzeducation.com'), 'a-post');
      assert.equal(slugOfTarget('https://other.example/x', 'admizzeducation.com'), null);
      assert.equal(slugOfTarget('/a/b', 'admizzeducation.com'), null);
      assert.equal(slugOfTarget('javascript:x', 'admizzeducation.com'), null);
    });

    test('templateImportPath follows the page\'s root call to the component file', () => {
      assert.equal(templateImportPath(POST_FIXTURE), 'src/components/GeneratedBlogPost.tsx');
      assert.equal(templateImportPath('export default function P() { return <div/>; }'), null);
    });

    test('a template that takes relatedSlugs gets the slugs (same-site targets only), written once, and no list', async () => {
      const r = await computeChange({ ...SITE, url_file_map: { ...SITE.url_file_map, ...POSTS }, website_domain: 'admizzeducation.com' }, draft(LINKS), byPath(WITH_SLUG, TEMPLATE), 'main');
      assert.equal(r.ok, true, r.error);
      assert.match(r.newContent, /"relatedSlugs": \["5-benefits-of-studying-in-uae", "study-in-australia"\],/);
      assert.ok(!/Related guides|SEOAI:INTERNALLINKS/.test(r.newContent), 'never a list or a marker block');
      const again = await computeChange({ ...SITE, url_file_map: { ...SITE.url_file_map, ...POSTS }, website_domain: 'admizzeducation.com' }, draft(LINKS), byPath(r.newContent, TEMPLATE), 'main');
      assert.equal(again.reason, 'already-linked', 'idempotent: the same links are not added twice');
    });

    test('new slugs are merged into an existing relatedSlugs, and a template without the prop (or none found) refuses', async () => {
      const first = await computeChange({ ...SITE, url_file_map: { ...SITE.url_file_map, ...POSTS }, website_domain: 'admizzeducation.com' }, draft([LINKS[0]]), byPath(WITH_SLUG, TEMPLATE), 'main');
      const second = await computeChange({ ...SITE, url_file_map: { ...SITE.url_file_map, ...POSTS }, website_domain: 'admizzeducation.com' }, draft([LINKS[1]]), byPath(first.newContent, TEMPLATE), 'main');
      assert.match(second.newContent, /"relatedSlugs": \["5-benefits-of-studying-in-uae", "study-in-australia"\]/);
      assert.equal((second.newContent.match(/relatedSlugs/g) || []).length, 1);
      assert.equal((await computeChange({ ...SITE, url_file_map: { ...SITE.url_file_map, ...POSTS }, website_domain: 'admizzeducation.com' }, draft(LINKS), byPath(WITH_SLUG, 'export const x = 1;'), 'main')).reason, 'already-linked');
      assert.equal((await computeChange({ ...SITE, url_file_map: { ...SITE.url_file_map, ...POSTS }, website_domain: 'admizzeducation.com' }, draft(LINKS), byPath(WITH_SLUG, null), 'main')).reason, 'already-linked');
    });
  });

  test('when every suggested target is already linked it says so (counted as done), and a file with no `sections` array is refused honestly', async () => {
    const done = await computeChange(SITE, draft([{ targetUrl: 'https://noc.moest.gov.np', anchorText: 'portal' }]), fetcher(POST_FIXTURE), 'main');
    assert.deepEqual([done.ok, done.reason], [false, 'already-linked']);
    const none = await computeChange(SITE, draft(SUGG), byPath(POST_FIXTURE.replace('"sections"', '"parts"'), null), 'main'); // template unreadable: nothing proven
    assert.deepEqual([none.ok, none.reason], [false, 'no-insertion-marker']);
  });

  test('linksSectionRange keeps the splice before a LAST Sources section only', () => {
    const c = 'x = [ { "heading": "A" }, { "heading": "Sources", "body": "b" } ]';
    const arr = { start: c.indexOf('[') + 1, end: c.lastIndexOf(']') };
    const r = linksSectionRange(c, arr);
    assert.ok(r.end < c.indexOf('"Sources"') && c.slice(r.start, r.end).trim().endsWith('},') && !c.slice(r.start, r.end).includes('Sources'), 'ends right after the comma that precedes Sources, so no doubled comma can form');
    const mid = 'x = [ { "heading": "Sources", "body": "b" }, { "heading": "Z" } ]';
    const arr2 = { start: mid.indexOf('[') + 1, end: mid.lastIndexOf(']') };
    assert.deepEqual(linksSectionRange(mid, arr2), arr2, 'a Sources section that is not last is left alone: append at the end');
  });

  test('the adapter takes a page ONLY when the marker route cannot (self-closing root) and a `sections` array exists', async () => {
    assert.equal(await canHandleInternalLinks(SITE, '/how-to-get-your-noc', fetcher(POST_FIXTURE), 'main'), true);
    const jsxBody = 'export default function P() { return (<main><h1>x</h1><p>real body</p></main>); }';
    assert.equal(await canHandleInternalLinks(SITE, '/how-to-get-your-noc', fetcher(jsxBody), 'main'), false, 'a page with a JSX body keeps its markers');
    assert.equal(await canHandleInternalLinks(SITE, '/how-to-get-your-noc', fetcher(POST_FIXTURE.replace('"sections"', '"parts"')), 'main'), false);
    assert.equal(await canHandleInternalLinks(SITE, '/unmapped', fetcher(POST_FIXTURE), 'main'), false);
    assert.equal(await canHandleInternalLinks(SITE, '/how-to-get-your-noc', async () => { throw new Error('boom'); }, 'main'), false, 'never throws into the caller');
  });
});

// ---- expand-content into the page's own data object -------------------------------------------------------------------------------------------------------------------------
import { readExpandConfig, expandItemsFromDraft, expandSectionRange, addEmptyArrayField, canHandleExpandContent } from './page-data-object.js';

describe('page-data-object: expand-content', () => {
  const POST = `const post = {
  slug: "x",
  sections: [
    { heading: "Intro", body: "Hand written." },
    { heading: "Sources", body: "- a" },
  ],
};
export default function P() { return <GeneratedBlogPost {...post} />; }
`;
  const NEPAL = `const nepalData = {
  countryName: "Nepal",
  sources: [],
};
export default function P() { return <NepalVariantTemplate data={nepalData} />; }
`;
  const site = (cfg) => ({ id: 1, repo_default_branch: 'main', url_file_map: { pages: { '/p': { file: 'src/app/p/page.tsx', ...(cfg ? { adapters: { 'expand-content': cfg } } : {}) } } } });
  const draft = (sections) => ({ action_type: 'expand-content', content: { page: '/p', sections } });
  const fetchOf = (src) => async () => ({ content: src });
  const SECS = [{ heading: 'Visa costs', body: 'Plain paragraph.\n\nSecond one.' }];

  test('default route: managed region lands in `sections`, above the closing Sources section, hand-written text untouched', async () => {
    const r = await computeChange(site(), draft(SECS), fetchOf(POST), 'main');
    assert.equal(r.ok, true, r.error);
    const out = r.newContent;
    assert.ok(out.indexOf('Hand written.') < out.indexOf('SEOAI:EXPAND:START'));
    assert.ok(out.indexOf('SEOAI:EXPAND:END') < out.indexOf('heading: "Sources"'));
    assert.match(out, /heading: "Visa costs", body: "Plain paragraph\.\\n\\nSecond one\."/);
  });

  test('re-applying replaces the region in place (idempotent), never stacks a second one', async () => {
    const first = await computeChange(site(), draft(SECS), fetchOf(POST), 'main');
    const second = await computeChange(site(), draft([{ heading: 'Other', body: 'Changed.' }]), fetchOf(first.newContent), 'main');
    assert.equal((second.newContent.match(/SEOAI:EXPAND:START/g) || []).length, 1);
    assert.ok(!second.newContent.includes('Visa costs'));
    assert.match(second.newContent, /heading: "Other"/);
  });

  test('sits above a managed Related guides section', async () => {
    const withLinks = POST.replace('{ heading: "Sources"', '/* SEOAI:INTERNALLINKS:START */\n      { heading: "Related guides", body: "- [a](/a)" },\n      /* SEOAI:INTERNALLINKS:END */\n    { heading: "Sources"');
    const r = await computeChange(site(), draft(SECS), fetchOf(withLinks), 'main');
    assert.equal(r.ok, true, r.error);
    assert.ok(r.newContent.indexOf('SEOAI:EXPAND:END') < r.newContent.indexOf('SEOAI:INTERNALLINKS:START'));
  });

  test('explicit extraSections route writes id/title/intro and creates the property when the page has none', async () => {
    const cfg = { id: 'page-data-object', field: 'extraSections', itemKeys: { heading: 'title', body: 'intro' }, idKey: 'id' };
    const r = await computeChange(site(cfg), draft(SECS), fetchOf(NEPAL), 'main');
    assert.equal(r.ok, true, r.error);
    assert.match(r.newContent, /extraSections: \[/);
    assert.match(r.newContent, /\{ title: "Visa costs", intro: "Plain paragraph\. Second one\.", id: "visa-costs" \}/);
    const split = await computeChange(site({ ...cfg, paragraphs: true }), draft(SECS), fetchOf(NEPAL), 'main');
    assert.match(split.newContent, /intro: "Plain paragraph\.\\n\\nSecond one\."/);
    const again = await computeChange(site(cfg), draft([{ heading: 'Visa costs', body: 'New.' }]), fetchOf(r.newContent), 'main');
    assert.equal((again.newContent.match(/extraSections: \[/g) || []).length, 1);
    assert.equal((again.newContent.match(/SEOAI:EXPAND:START/g) || []).length, 1);
  });

  test('dataFile mode writes into the exported object of an imported data module (Admizz city pages)', async () => {
    const MODULE = 'export const birgunjData: CityLandingData = {\n  city: "Birgunj",\n  faq: { items: [] },\n};\n';
    const PAGE = 'import { birgunjData } from "@/data/cities/birgunj";\nexport default function P() { return <CityLandingTemplate data={birgunjData} />; }\n';
    const cfg = { id: 'page-data-object', field: 'extraSections', itemKeys: { heading: 'heading', body: 'body' }, idKey: 'id', paragraphs: true, dataFile: 'src/data/cities/birgunj.ts', exportName: 'birgunjData' };
    const files = { 'src/app/p/page.tsx': PAGE, 'src/data/cities/birgunj.ts': MODULE };
    const r = await computeChange(site(cfg), draft(SECS), async (_s, path) => ({ content: files[path] }), 'main');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.filePath, 'src/data/cities/birgunj.ts');
    assert.match(r.newContent, /extraSections: \[/);
    assert.match(r.newContent, /SEOAI:EXPAND:START/);
    assert.ok(r.newContent.includes('faq: { items: [] },'));
    assert.equal(__testables.targetFilePath(site(cfg), '/p', 'expand-content'), 'src/data/cities/birgunj.ts');
    const bad = await computeChange(site({ ...cfg, exportName: 'nope' }), draft(SECS), async (_s, path) => ({ content: files[path] }), 'main');
    assert.equal(bad.reason, 'no-insertion-marker');
    assert.equal((await computeChange(site({ ...cfg, dataFile: '../x.ts' }), draft(SECS), async () => ({ content: '' }), 'main')).reason, 'invalid-config');
  });

  test('refuses what the data object cannot hold: HTML, a table, no sections array on the default route, bad config', async () => {
    assert.equal((await computeChange(site(), draft([{ heading: 'A', body: '<p>x</p>' }]), fetchOf(POST), 'main')).reason, 'draft-not-ready');
    assert.equal((await computeChange(site(), draft([{ heading: 'A', body: 'x', table: [{ a: 1 }] }]), fetchOf(POST), 'main')).reason, 'draft-not-ready');
    assert.equal((await computeChange(site(), draft(SECS), fetchOf(NEPAL), 'main')).reason, 'no-insertion-marker');
    assert.equal((await computeChange(site({ id: 'page-data-object', field: 'a b' }), draft(SECS), fetchOf(POST), 'main')).reason, 'invalid-config');
  });

  test('the produced file still parses as the same object (balanced, no stray comma)', async () => {
    const r = await computeChange(site(), draft(SECS), fetchOf(POST), 'main');
    const obj = r.newContent.slice(r.newContent.indexOf('const post = ') + 13, r.newContent.indexOf('};') + 1);
    const evaled = new Function(`return (${obj});`)();
    assert.deepEqual(evaled.sections.map((s) => s.heading), ['Intro', 'Visa costs', 'Sources']);
  });

  test('pure helpers', () => {
    assert.deepEqual(readExpandConfig(undefined), { ok: true, field: 'sections', keys: { heading: 'heading', body: 'body' }, idKey: null, keepParagraphs: true, dataFile: null, exportName: null });
    assert.equal(readExpandConfig({ paragraphs: 'yes' }).ok, false);
    assert.equal(readExpandConfig({ idKey: 'title', itemKeys: { heading: 'title', body: 'intro' } }).ok, false);
    assert.equal(expandItemsFromDraft([{ heading: 'A', body: 'x' }, { heading: 'a', body: 'dup' }]).items.length, 1);
    assert.equal(expandItemsFromDraft([]).ok, false);
    assert.equal(typeof canHandleExpandContent, 'function');
    assert.ok(addEmptyArrayField('const o = {\n  a: 1\n};', { start: 10, end: 19 }, 'extraSections').includes('a: 1,\n    extraSections: [],'));
    assert.deepEqual(expandSectionRange('xx', { start: 0, end: 2 }), { start: 0, end: 2 });
  });
});

describe('SRANK-49: one answer for "can this data-object page carry links", before drafting and at apply', async () => {
  const { dataObjectLinksVerdict, realPostSlugs } = await import('./page-data-object.js');
  const FILE = 'src/app/how-to-get-your-noc/page.tsx';
  const tplFetch = (tpl) => async (_s, path) => (path === 'src/components/GeneratedBlogPost.tsx' ? (tpl == null ? null : { content: tpl }) : null);
  test("Admizz's real GeneratedBlogPost (computes related posts, takes no relatedSlugs) draws its own cards: nothing to draft", async () => {
    const real = 'function relatedPosts(currentSlug: string, categories) {}\nconst related = relatedPosts(slug, categories || []);';
    assert.equal(await dataObjectLinksVerdict(SITE, FILE, POST_FIXTURE, tplFetch(real), 'main'), 'own-cards');
  });
  test('a template taking relatedSlugs accepts them', async () => {
    assert.equal(await dataObjectLinksVerdict(SITE, FILE, POST_FIXTURE, tplFetch('relatedSlugs?: string[]'), 'main'), 'accepts');
  });
  test('an unreadable template proves nothing (unknown), so the gate never drops on a network error; the apply step still refuses', async () => {
    assert.equal(await dataObjectLinksVerdict(SITE, FILE, POST_FIXTURE, async () => { throw new Error('502'); }, 'main'), 'unknown');
    assert.equal((await computeChange(SITE, draft(SUGG), async (_s, p) => (p === FILE ? { content: POST_FIXTURE, sha: 'x' } : null), 'main')).reason, 'already-linked');
  });
  test('a page that is not one template call with sections is not this route (null)', async () => {
    assert.equal(await dataObjectLinksVerdict(SITE, FILE, 'export default function P() { return (<main><p>x</p></main>); }', tplFetch('relatedSlugs'), 'main'), null);
    assert.equal(await dataObjectLinksVerdict(SITE, 'src/a.njk', POST_FIXTURE, tplFetch('relatedSlugs'), 'main'), null);
  });
  test('only real posts of the same template become related slugs: /register, other templates, other sites and repeats are dropped', async () => {
    const site = { id: 8862, website_domain: 'admizzeducation.com', url_file_map: { patterns: [{ match: '^/([a-z0-9-]+)$', file: 'src/app/$1/page.tsx' }] } };
    const files = {
      'src/app/study-in-australia/page.tsx': POST_FIXTURE,
      'src/app/register/page.tsx': 'import RegisterForm from "@/components/RegisterForm";\nexport default function P() { return <RegisterForm />; }',
    };
    const fetchFile = async (_s, p) => (files[p] ? { content: files[p] } : null);
    const sugg = ['/study-in-australia', 'https://admizzeducation.com/study-in-australia', '/register', '/affiliate-dashboard', 'https://other.example/x'].map((targetUrl) => ({ targetUrl }));
    assert.deepEqual(await realPostSlugs(site, sugg, 'src/components/GeneratedBlogPost.tsx', fetchFile, 'main'), ['study-in-australia']);
  });
});

// ---- internal links into a template's own `relatedLinks` (Admizz NepalVariantTemplate), no-slot templates, qa-content FAQ count ----------------------------------------
import { dataObjectLinksVerdict, sitePathOfTarget, relatedLinkItems, dataObjectFaqCount } from './page-data-object.js';

const NV_PAGE = `import NepalVariantTemplate from "@/components/ui/NepalVariantTemplate";
import type { NepalVariantData } from "@/components/ui/NepalVariantTemplate";

const pageData: NepalVariantData = {
  countryName: "India",
  faqItems: [
    { question: "Is it cheap?", answer: "Yes." },
  ],
  sources: [{ label: "Gov", href: "https://example.gov" }],
};

export default function Page() {
  return <NepalVariantTemplate data={pageData} blogPosts={[]} />;
}
`;
const NV_TPL = 'export default function NepalVariantTemplate({ data }) { return [data.sources, data.relatedLinks?.map((l) => l.href)]; }';
const NO_SLOT_TPL = 'export default function CountryPageTemplate({ data }) { return data.countryName; }';
const nvSite = { id: 8862, website_domain: 'admizzeducation.com', url_file_map: { pages: { '/study-in-india-from-nepal': { file: 'src/app/study-in-india-from-nepal/page.tsx' } } } };
const byPath = (page, tpl) => async (_s, path) => ({ content: path.includes('components') ? tpl : page, sha: 'x' });
const linksDraft = (suggestions) => ({ action_type: 'internal-links', content: { page: 'https://admizzeducation.com/study-in-india-from-nepal', suggestions } });

describe('page-data-object relatedLinks route', () => {
  test('verdict: relatedLinks template accepts, template without a links field is no-slot, unreadable stays null', async () => {
    assert.equal(await dataObjectLinksVerdict(nvSite, 'src/app/x/page.tsx', NV_PAGE, byPath(NV_PAGE, NV_TPL), 'main'), 'related-links');
    assert.equal(await dataObjectLinksVerdict(nvSite, 'src/app/x/page.tsx', NV_PAGE, byPath(NV_PAGE, NO_SLOT_TPL), 'main'), 'no-slot');
    assert.equal(await dataObjectLinksVerdict(nvSite, 'src/app/x/page.tsx', NV_PAGE, async () => null, 'main'), null);
  });
  test('a page with no sources gets no lone half-width box: no-slot (its category cards carry the related reading)', async () => {
    const noSources = NV_PAGE.replace(/  sources: \[.*\],\n/, '');
    assert.notEqual(noSources, NV_PAGE);
    assert.equal(await dataObjectLinksVerdict(nvSite, 'src/app/x/page.tsx', noSources, byPath(noSources, NV_TPL), 'main'), 'no-slot');
  });
  test('sitePathOfTarget keeps same-site paths only', () => {
    assert.equal(sitePathOfTarget('https://www.admizzeducation.com/study-in-uk/?x=1', 'admizzeducation.com'), '/study-in-uk');
    assert.equal(sitePathOfTarget('/ielts-guide', 'admizzeducation.com'), '/ielts-guide');
    assert.equal(sitePathOfTarget('https://evil.com/a', 'admizzeducation.com'), null);
    assert.equal(sitePathOfTarget('//evil.com/a', 'admizzeducation.com'), null);
    assert.equal(sitePathOfTarget('/a"b', 'admizzeducation.com'), null);
  });
  test('relatedLinkItems skips links already present, duplicates and the page itself', () => {
    const items = relatedLinkItems([
      { targetUrl: '/a', anchorText: 'A' }, { targetUrl: '/a', anchorText: 'A again' }, { targetUrl: '/b', anchorText: 'B' }, { targetUrl: '/self', anchorText: 'Self' },
    ], '{ "href": "/b" }', 'admizzeducation.com', '/self');
    assert.deepEqual(items, [{ question: 'A', answer: '/a' }]);
  });
  test('computeChange creates relatedLinks with a managed region; re-apply replaces it in place', async () => {
    const r = await computeChange(nvSite, linksDraft([{ targetUrl: 'https://admizzeducation.com/study-in-uk-from-nepal', anchorText: 'Study in the UK from Nepal' }]), byPath(NV_PAGE, NV_TPL), 'main');
    assert.equal(r.ok, true, r.error);
    assert.match(r.newContent, /relatedLinks: \[[\s\S]*SEOAI:INTERNALLINKS:START[\s\S]*label: "Study in the UK from Nepal"[\s\S]*href: "\/study-in-uk-from-nepal"/);
    assert.match(r.newContent, /faqItems: \[\n    \{ question: "Is it cheap\?", answer: "Yes." \},\n  \]/, 'hand-written data untouched');
    const again = await computeChange(nvSite, linksDraft([{ targetUrl: '/ielts', anchorText: 'IELTS' }]), byPath(r.newContent, NV_TPL), 'main');
    assert.equal(again.ok, true, again.error);
    assert.equal((again.newContent.match(/SEOAI:INTERNALLINKS:START/g) || []).length, 1);
    assert.doesNotMatch(again.newContent, /study-in-uk-from-nepal/);
    assert.match(again.newContent, /href: "\/ielts"/);
  });
  test('no-slot template answers already-linked; canHandleInternalLinks routes relatedLinks pages', async () => {
    const r = await computeChange(nvSite, linksDraft([{ targetUrl: '/a', anchorText: 'A' }]), byPath(NV_PAGE, NO_SLOT_TPL), 'main');
    assert.equal(r.reason, 'already-linked');
    assert.equal(await canHandleInternalLinks(nvSite, '/study-in-india-from-nepal', byPath(NV_PAGE, NV_TPL), 'main'), true);
    assert.equal(await canHandleExpandContent(nvSite, '/study-in-india-from-nepal', byPath(NV_PAGE, NV_TPL), 'main'), false, 'expand-content still needs sections or explicit config');
  });
  test('dataObjectFaqCount counts the page object\'s own FAQ items', () => {
    assert.equal(dataObjectFaqCount(NV_PAGE), 1);
    assert.equal(dataObjectFaqCount(NV_PAGE.replace(/\{ question[^}]*\},/, '')), 0);
    assert.equal(dataObjectFaqCount('<p>plain</p>'), 0);
  });
});

describe('page-data-object expand-content into a template\'s own extraSections', () => {
  const XS_TPL = 'function GuideBlock({ section }) { return <section id={section.id}><h2>{section.title}</h2><p>{section.intro}</p></section>; }\nexport default function T({ data }) { return data.extraSections?.map((s) => <GuideBlock section={s} />); }';
  const draft = { action_type: 'expand-content', content: { page: 'https://admizzeducation.com/study-in-india-from-nepal', sections: [{ heading: 'Living costs', body: 'Rent is low.\n\nFood is cheap.' }] } };
  test('a template that draws data.extraSections takes the draft with no map config; one without it does not', async () => {
    assert.equal(await canHandleExpandContent(nvSite, '/study-in-india-from-nepal', byPath(NV_PAGE, XS_TPL), 'main'), true);
    assert.equal(await canHandleExpandContent(nvSite, '/study-in-india-from-nepal', byPath(NV_PAGE, NO_SLOT_TPL), 'main'), false);
    const r = await computeChange(nvSite, draft, byPath(NV_PAGE, XS_TPL), 'main');
    assert.equal(r.ok, true, r.error);
    assert.match(r.newContent, /extraSections: \[[\s\S]*SEOAI:EXPAND:START[\s\S]*title: "Living costs"[\s\S]*intro: "Rent is low. Food is cheap."[\s\S]*id: "living-costs"/);
  });
});

test('one page\'s content is never written into a file other pages render', async () => {
  const { sharedDataWriteError, canHandleFaq } = await import('./page-data-object.js');
  const tpl = 'export default function T({ data }) { return data.faqItems; }';
  const pageFile = 'import T from "@/components/T";\nconst d = {\n  faqItems: [],\n};\nexport default function P() {\n  return <T data={d} />;\n}\n';
  const fetchFile = async (_s, p) => ({ content: p === 'src/components/T.tsx' ? tpl : pageFile });
  const site = { url_file_map: { pages: { '/a': { file: 'src/app/a/page.tsx' } }, patterns: [{ match: '^/([^/]+)$', file: 'src/app/[slug]/page.tsx' }] } };
  assert.equal(sharedDataWriteError(site, '/a', 'faq', 'src/app/a/page.tsx'), null);
  assert.match(sharedDataWriteError(site, '/b', 'faq', 'src/app/[slug]/page.tsx'), /appear on all of them/);
  assert.equal(await canHandleFaq(site, '/a', fetchFile, 'main'), true);
  assert.equal(await canHandleFaq(site, '/b', fetchFile, 'main'), false);
  const draft = { action_type: 'faq', content: { page: '/a', items: [{ question: 'How long is it?', answer: 'Two years.' }] } };
  const r = await computeChange(site, draft, fetchFile, 'main');
  assert.equal(r.ok, true);
  assert.equal(r.filePath, 'src/app/a/page.tsx');
  assert.equal((await computeChange(site, { ...draft, content: { ...draft.content, page: '/b' } }, fetchFile, 'main')).reason, 'shared-template-write');
});
