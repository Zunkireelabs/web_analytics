import { test, describe, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const resolve = (p) => new URL(p, import.meta.url).href;

let files; // path -> raw content string, or undefined for "not found"

mock.module(resolve('../../github/client.js'), {
  namedExports: {
    getFileContent: async (site, path) => {
      const content = files[path];
      return content === undefined ? null : { content, sha: 'abc123' };
    },
    defaultBranchName: (site) => site.repo_default_branch || 'main',
  },
});

const { checkExpandContentStructuralFit } = await import('./expand-content-structural-fit.js');

const PAGE_PATH = 'src/app/study-in-nepal/page.tsx';
const site = {
  repo_owner: 'Zunkireelabs', repo_name: 'admizz-web-dev', repo_default_branch: 'main',
  url_file_map: { pages: { '/study-in-nepal': { file: PAGE_PATH } } },
};

// The real shape confirmed on Admizz Education (site 8862): a page-data-object
// page with a local const passed as data={...} to a shared template, no free
// JSX body of its own.
const PAGE_DATA_OBJECT_SHAPE = `
const nepalData = {
  countryName: "Nepal",
  faqItems: [],
};
export default async function StudyInNepalPage() {
  return <CountryPageTemplate data={nepalData} />;
}
`;

const NORMAL_JSX_SHAPE = `
export default function AboutPage() {
  return (
    <main>
      <h1>About us</h1>
      <p>Real body content goes here.</p>
    </main>
  );
}
`;

beforeEach(() => { files = {}; });

describe('checkExpandContentStructuralFit', () => {
  test('returns ok:false for a page-data-object-shaped page with no free JSX body', async () => {
    files[PAGE_PATH] = PAGE_DATA_OBJECT_SHAPE;
    const result = await checkExpandContentStructuralFit(site, '/study-in-nepal');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'self-closing-root-no-body');
    assert.match(result.detail, /has no free-form body region/);
    assert.match(result.detail, /template change, not a content edit/);
  });

  test('returns ok:true for a normal page with a real JSX body', async () => {
    files[PAGE_PATH] = NORMAL_JSX_SHAPE;
    const result = await checkExpandContentStructuralFit(site, '/study-in-nepal');
    assert.equal(result.ok, true);
  });

  test('returns null (cannot check) when the site has no repo connected', async () => {
    const result = await checkExpandContentStructuralFit({ repo_owner: null, repo_name: null }, '/study-in-nepal');
    assert.equal(result, null);
  });

  test('returns null when there is no url_file_map entry for this page', async () => {
    const result = await checkExpandContentStructuralFit(site, '/not-mapped-anywhere');
    assert.equal(result, null);
  });

  test('returns null when the file fetch fails', async () => {
    // PAGE_PATH intentionally left out of `files`, so getFileContent returns null
    const result = await checkExpandContentStructuralFit(site, '/study-in-nepal');
    assert.equal(result, null);
  });

  test('returns ok:true (defers to the existing apply-time path) for an unrelated structural failure reason', async () => {
    // A file that fails detection for a DIFFERENT reason than the two this
    // check specifically targets — e.g. a genuinely unsupported file type.
    files['src/app/weird/page.xyz'] = 'not a real file';
    const weirdSite = { ...site, url_file_map: { pages: { '/weird': { file: 'src/app/weird/page.xyz' } } } };
    const result = await checkExpandContentStructuralFit(weirdSite, '/weird');
    assert.equal(result.ok, true);
  });
});

describe('a template page whose content is all front-matter data', () => {
  const NJK = 'src/areas/downsizing-help.njk';
  const njkSite = { repo_owner: 'o', repo_name: 'r', repo_default_branch: 'main', url_file_map: { pages: { '/downsizing-help/': { file: NJK } } } };
  const EMPTY = '---\nlayout: v2-page.njk\ntitle: "x"\nhero:\n  title: Downsize\nintro:\n  h2: Help\n---\n';
  test('a layout that outputs {{ content }} makes the empty body a real slot: expand-content applies', async () => {
    files[NJK] = EMPTY;
    const r = await checkExpandContentStructuralFit(njkSite, '/downsizing-help/', { fetchLayout: async () => true });
    assert.equal(r.ok, true);
  });
  test('a layout that does NOT output the body is the honest template-change refusal', async () => {
    files[NJK] = EMPTY;
    const r = await checkExpandContentStructuralFit(njkSite, '/downsizing-help/', { fetchLayout: async () => false });
    assert.deepEqual([r.ok, r.reason], [false, 'data-driven-template-page']);
    assert.match(r.detail, /does not output the page body/);
  });
  test('an unreadable layout proves nothing: not blocked', async () => {
    files[NJK] = EMPTY;
    assert.equal(await checkExpandContentStructuralFit(njkSite, '/downsizing-help/', { fetchLayout: async () => null }), null);
  });
  test('a FAQ is still refused when the front matter already declares one (the layout renders it and its schema)', async () => {
    files[NJK] = EMPTY.replace('---\n', '---\nfaqs:\n- q: a\n  a: b\n---\n').replace(/\n---\n$/, '\n---\n');
    files[NJK] = '---\nlayout: v2-page.njk\nfaqs:\n- q: a\n  a: b\n---\n';
    const r = await checkExpandContentStructuralFit(njkSite, '/downsizing-help/', { actionType: 'faq', fetchLayout: async () => true });
    assert.deepEqual([r.ok, r.reason], [false, 'front-matter-faq-already-rendered']);
    const ok = await checkExpandContentStructuralFit(njkSite, '/downsizing-help/', { actionType: 'expand-content', fetchLayout: async () => true });
    assert.equal(ok.ok, true);
  });
  test('a template page with a real body is NOT refused', async () => {
    files[NJK] = `---\nlayout: base.njk\ntitle: x\n---\n<main><h1>Title</h1><p>${'Real prose for the page. '.repeat(30)}</p></main>`;
    const r = await checkExpandContentStructuralFit(njkSite, '/downsizing-help/');
    assert.equal(r.ok, true);
  });
});

describe('a page that is one self-closing template call', () => {
  const SHAPE = 'const d = { sections: [] };\nexport default function P() { return <GeneratedBlogPost {...d} />; }\n';
  const s = { repo_owner: 'o', repo_name: 'r', repo_default_branch: 'main', url_file_map: { pages: { '/p': { file: PAGE_PATH } } } };
  test('is accepted for expand-content when its data object route applies', async () => {
    files[PAGE_PATH] = SHAPE;
    assert.equal((await checkExpandContentStructuralFit(s, '/p', { actionType: 'expand-content', dataObject: async () => true })).ok, true);
  });
  test('is still refused when no data-object route applies', async () => {
    files[PAGE_PATH] = SHAPE;
    const r = await checkExpandContentStructuralFit(s, '/p', { actionType: 'expand-content', dataObject: async () => false });
    assert.equal(r.ok, false);
  });
  test('an explicit page-data-object config for expand-content counts as the route', async () => {
    files[PAGE_PATH] = SHAPE;
    const cfgSite = { ...s, url_file_map: { pages: { '/p': { file: PAGE_PATH, adapters: { 'expand-content': { id: 'page-data-object', field: 'extraSections', itemKeys: { heading: 'title', body: 'intro' } } } } } } };
    assert.equal((await checkExpandContentStructuralFit(cfgSite, '/p', { actionType: 'expand-content' })).ok, true);
  });
});

describe('a blog post kept as its own JSON file', () => {
  const zsite = {
    repo_owner: 'o', repo_name: 'r', repo_default_branch: 'main',
    url_file_map: {
      patterns: [{ match: '^/(.+)/?$', file: 'src/app/[...unmatched]/page.tsx' }],
      newContentTargets: { 'blog-outline': { dir: 'content/blog', extension: '.json', urlPattern: '/blogs/{slug}' } },
    },
  };
  const CATCH_ALL = 'import { notFound } from "next/navigation";\nexport default function Unmatched() { notFound(); }\n';

  test('is judged by its post file, not by the catch-all route that also matches its address', async () => {
    files['src/app/[...unmatched]/page.tsx'] = CATCH_ALL;
    for (const actionType of ['expand-content', 'internal-links', 'faq']) {
      assert.deepEqual(await checkExpandContentStructuralFit(zsite, 'https://x.example/blogs/a-post', { actionType }), { ok: true }, actionType);
    }
  });
  test('any other address that only the catch-all matches is still refused', async () => {
    files['src/app/[...unmatched]/page.tsx'] = CATCH_ALL;
    assert.equal((await checkExpandContentStructuralFit(zsite, 'https://x.example/providers/someone')).ok, false);
  });
});
