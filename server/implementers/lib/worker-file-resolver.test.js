import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { shortlistFiles, pageFingerprint, fileMatchesPage, resolveFileWithWorker, takeResolveSlot, resetResolveBudgetForTests } from './worker-file-resolver.js';

beforeEach(() => resetResolveBudgetForTests());
const html = '<html><head><title>Visa Help | Acme</title></head><body><h1>Student Visa Help For Nepal</h1></body></html>';
const tree = { files: ['src/pages/student-visa.njk', 'src/pages/visa-help-nepal.njk', 'src/_includes/visa.njk', 'node_modules/x/visa.html', 'src/pages/about.njk', 'README.md'] };
const files = {
  'src/pages/student-visa.njk': '---\ntitle: x\n---\n<h1>Study visas</h1>',
  'src/pages/visa-help-nepal.njk': '---\ntitle: y\n---\n<section><h1>Student Visa Help For Nepal</h1></section>',
};
const fetchFile = async (_s, p) => (files[p] ? { content: files[p] } : null);
const base = { tree, fetchFile, branch: 'main', fetchLivePage: async () => ({ html }) };

test('the shortlist skips shared dirs and files with no path match, best match first', () => {
  const s = shortlistFiles('https://a.com/student-visa-help', tree.files);
  assert.ok(!s.some((f) => f.includes('_includes') || f.includes('node_modules')));
  assert.ok(!s.includes('src/pages/about.njk'));
  assert.equal(s[0], 'src/pages/student-visa.njk');
});

test('page identity: permalink wins, then the heading, never a loose match', () => {
  const fp = pageFingerprint(html);
  assert.equal(fp.h1, 'Student Visa Help For Nepal');
  assert.equal(fileMatchesPage('---\npermalink: /visa/\n---', 'https://a.com/visa/', fp).kind, 'permalink');
  assert.equal(fileMatchesPage('<h1>Student Visa Help For Nepal</h1>', 'https://a.com/x', fp).kind, 'h1-exact');
  assert.equal(fileMatchesPage('<h1>Study visas</h1>', 'https://a.com/x', fp), null);
});

test('resolves when the worker picks a file that carries the page heading', async () => {
  const r = await resolveFileWithWorker({ id: 1 }, 'https://a.com/student-visa-help-nepal', { ...base, llm: async () => ({ file: 'src/pages/visa-help-nepal.njk', reason: 'h1 matches' }) });
  assert.equal(r.kind, 'resolved');
  assert.equal(r.file, 'src/pages/visa-help-nepal.njk');
});

test('a worker choice without the page heading is NOT trusted', async () => {
  const r = await resolveFileWithWorker({ id: 1 }, 'https://a.com/student-visa-help-nepal', { ...base, llm: async () => ({ file: 'src/pages/student-visa.njk', reason: 'name looks right' }) });
  assert.equal(r.kind, 'ambiguous');
  assert.match(r.reason, /not confirmed/);
});

test('a path the worker invented, or null, resolves nothing', async () => {
  const invented = await resolveFileWithWorker({ id: 1 }, 'https://a.com/student-visa-help-nepal', { ...base, llm: async () => ({ file: 'src/pages/made-up.njk' }) });
  assert.equal(invented.kind, 'ambiguous');
  const none = await resolveFileWithWorker({ id: 1 }, 'https://a.com/student-visa-help-nepal', { ...base, llm: async () => ({ file: null, reason: 'unsure' }) });
  assert.equal(none.kind, 'ambiguous');
});

test('a worker failure, an unreadable page and the hourly limit all fall back to ambiguous', async () => {
  const down = await resolveFileWithWorker({ id: 1 }, 'https://a.com/student-visa-help-nepal', { ...base, llm: async () => { throw new Error('worker offline'); } });
  assert.equal(down.kind, 'ambiguous');
  const noPage = await resolveFileWithWorker({ id: 1 }, 'https://a.com/student-visa-help-nepal', { ...base, fetchLivePage: async () => { throw new Error('x'); }, llm: async () => ({ file: 'src/pages/visa-help-nepal.njk' }) });
  assert.equal(noPage.kind, 'ambiguous');
  resetResolveBudgetForTests();
  const env = { WORKER_FILE_RESOLVE_PER_HOUR: '1' };
  assert.equal(takeResolveSlot(9, 0, env), true);
  assert.equal(takeResolveSlot(9, 1, env), false);
  assert.equal(takeResolveSlot(9, 3_600_001, env), true);
});

test('fileMatchesPage: scattered common words never confirm a file (found on a real private repo); an unbroken run of the heading does', async () => {
  const { fileMatchesPage } = await import('./worker-file-resolver.js');
  const fp = { h1: 'Build your career with our global team' };
  const unrelated = '<p>Our team will build a global brand. Your career grows. With care.</p>';
  assert.equal(fileMatchesPage(unrelated, 'https://x.test/careers', fp), null);
  const fragments = '<h1>Build your career <span>with our global team</span></h1>';
  assert.equal(fileMatchesPage(fragments, 'https://x.test/careers', fp)?.kind, 'h1-exact');
  const partial = '<h1>Build your career with our</h1><p>global things</p>';
  assert.equal(fileMatchesPage(partial, 'https://x.test/careers', fp)?.kind, 'h1-phrase'); // 5 of 7 consecutive words
  assert.equal(fileMatchesPage('<p>this is it</p>', 'https://x.test/a', { h1: 'is' }), null);
});

test('followsMappingConvention: a file outside the roots the site maps its pages under is not trusted (real private repo: product-pages/*.html vs src/pages/*.astro)', async () => {
  const { followsMappingConvention } = await import('./worker-file-resolver.js');
  const site = { url_file_map: { pages: { '/': { file: 'src/pages/index.astro' }, '/about': { file: 'src/pages/about.astro' }, '/blog': { file: 'src/pages/blog/index.astro' }, '/login': { file: 'src/pages/login.astro' } } } };
  assert.equal(followsMappingConvention('src/pages/mcp.astro', site), true);
  assert.equal(followsMappingConvention('src/product-pages/mcp-workflows.html', site), false);
  const per = { url_file_map: { pages: { '/terms': { file: 'src/terms/index.njk' }, '/inside': { file: 'src/inside/index.njk' }, '/blog': { file: 'src/blog/index.njk' }, '/': { file: 'src/index.njk' } } } };
  assert.equal(followsMappingConvention('src/careers/index.njk', per, { pagePath: '/careers' }), true);   // same shape: src/*/index.njk
  assert.equal(followsMappingConvention('src/careers/ht.njk', per, { pagePath: '/careers' }), false);    // different shape, and not a root other pages share
  assert.equal(followsMappingConvention('anything/at/all.njk', { url_file_map: { pages: { '/': { file: 'a/b.njk' } } } }), true); // too little evidence of a convention to judge by
});
