import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
const { fileVersion } = await import('../../implementers/lib/github-ops.js');
const { liveDataPageReason } = await import('../../implementers/lib/action-scope.js');
const { applyEdits, keepsWording, repairSiteFiles, typedNumber, withSeoTitle } = await import('./site-file-repair.js');

const files = [{ path: 'a.njk', content: 'title: x\n<h1>{{ title }}</h1>' }];

test('only exact edits to the files that were shown are accepted', () => {
  assert.deepEqual(applyEdits(files, [{ path: 'a.njk', find: 'title: x', replace: 'title: x\nseoTitle: y' }]), [{ path: 'a.njk', content: 'title: x\nseoTitle: y\n<h1>{{ title }}</h1>' }]);
  for (const bad of [[], [{ path: 'b.njk', find: 'x', replace: 'y' }], [{ path: 'a.njk', find: 'title', replace: 'y' }], [{ path: 'a.njk', find: 'absent', replace: 'y' }]]) {
    assert.equal(applyEdits(files, bad), null, JSON.stringify(bad));
  }
});

// A repository and a shipping queue held in memory.
function setup(repo) {
  const items = [];
  const at = (id) => items.find((i) => i.id === id);
  return {
    items, repo,
    gh: { getFileContent: async (_s, p) => (repo[p] ? { content: repo[p] } : null), getRepoTree: async () => ({ files: Object.keys(repo) }) },
    queue: {
      latestForFinding: async (_s, f) => items.filter((i) => i.finding_id === f).at(-1) || null,
      enqueue: async (_s, x) => { const row = { id: items.length + 1, state: 'queued', finding_id: x.findingId, ...x }; items.push(row); return { row, created: true }; },
      markPrepared: async (id) => { at(id).state = 'prepared'; },
      markSuperseded: async (id) => { at(id).state = 'superseded'; },
    },
    log: () => {},
  };
}
const TEMPLATE = 'a shared template that renders many pages';

test('a repair joins the day\'s batch, carries the version it was made from, and is not prepared twice', async () => {
  const t = setup({ 'a.njk': files[0].content });
  const run = () => repairSiteFiles({ id: 1 }, [{ id: 2, page: '/p', blocked_reason: TEMPLATE }], { ...t, resolveFile: () => 'a.njk', llm: async () => ({ edits: [{ path: 'a.njk', find: 'title: x', replace: 'title: x\nseoTitle: x' }] }) });
  assert.equal(await run(), 1);
  assert.equal(await run(), 0);
  assert.equal(t.items.length, 1);
  assert.deepEqual([t.items[0].state, t.items[0].kind, t.items[0].params.edits[0].base], ['prepared', 'file-edits', fileVersion(files[0].content)]);
});

test('a repair whose push failed is prepared again the next day instead of waiting for ever', async () => {
  const t = setup({ 'a.njk': files[0].content });
  let day = Date.parse('2026-12-24T06:00:00Z');
  const run = () => repairSiteFiles({ id: 3 }, [{ id: 2, page: '/p', blocked_reason: TEMPLATE }], { ...t, now: () => day, resolveFile: () => 'a.njk', llm: async () => ({ edits: [{ path: 'a.njk', find: 'title: x', replace: 'title: x\nseoTitle: x' }] }) });
  await run();
  t.items[0].state = 'queued'; // what releaseItem does after a failed push
  assert.equal(await run(), 0);
  day += 86400000;
  assert.equal(await run(), 1);
  assert.deepEqual(t.items.map((i) => i.state), ['superseded', 'prepared']);
});

test('at most five repairs a run; the rest come in the next one', async () => {
  const t = setup(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`${i}.njk`, 'title: x'])));
  const rows = Array.from({ length: 8 }, (_, i) => ({ id: i, page: String(i), blocked_reason: TEMPLATE }));
  const run = () => repairSiteFiles({ id: 4 }, rows, { ...t, resolveFile: (_s, p) => `${p}.njk`, llm: async (_sys, user) => ({ edits: [{ path: /=== (\S+) ===/.exec(user)[1], find: 'title: x', replace: 'title: x\nseoTitle: x' }] }) });
  assert.deepEqual([await run(), await run(), await run()], [5, 3, 0]);
});

test('pages built by one live-data file are one repair; it closes them once merged, and refuses a typed number or broken code', async () => {
  const route = 'src/app/areas/[area]/page.tsx';
  const source = 'export async function generateMetadata() { return { title: `Salons in ${area}` }; }\nexport default function Page() { return null; }';
  const rows = ['ktm', 'pkr'].map((a, i) => ({ id: 10 + i, page: `https://z.test/areas/${a}`, recommendation_type: 'meta-title', reason: 'low clicks', blocked_reason: liveDataPageReason(route) }));
  const attempt = (siteId, replace, t = setup({ [route]: source }), closed = []) => ({ t, closed, run: () => repairSiteFiles({ id: siteId }, rows, { ...t, close: async (id) => closed.push(id), llm: async () => ({ edits: [{ path: route, find: 'Salons in ${area}', replace }] }) }) });
  assert.equal(await attempt(5, 'Over 1,500 salons in ${area}').run(), 0);
  assert.equal(await attempt(6, 'Salons in ${area').run(), 0);
  const ok = attempt(7, 'Best salons in ${area}');
  assert.equal(await ok.run(), 1);
  Object.assign(ok.t.items[0], { state: 'shipped', shipped_at: new Date().toISOString() });
  await ok.run();
  assert.deepEqual(ok.closed, []); // still in the client's pull request
  ok.t.repo[route] = source.replace('Salons in', 'Best salons in');
  await ok.run();
  assert.deepEqual(ok.closed, [10, 11]);
  assert.equal(typedNumber([{ content: 'from 1500' }], [{ replace: 'from 1500' }]), false);
});

test('a shared title is repaired in the layout that prints it, without the worker, and once for all its pages', async () => {
  const t = setup({
    'src/blog/a.md': '---\ntitle: A\n---\n', 'src/blog/b.md': '---\ntitle: B\n---\n', 'src/blog/blog.json': '{"layout":"blog-post.njk"}',
    'src/_includes/blog-post.njk': '---\nlayout: base.njk\n---\n<h1>{{ title }}</h1>', 'src/_includes/base.njk': '<title>{{ title | safe }}</title>\n<meta content="{{ ogTitle or title | safe }}">',
  });
  const rows = ['a', 'b'].map((x, i) => ({ id: 90 + i, page: x, blocked_reason: 'the front-matter title is also the visible headline' }));
  const run = () => repairSiteFiles({ id: 77 }, rows, { ...t, resolveFile: (_s, p) => `src/blog/${p}.md`, llm: async () => { throw new Error('not needed'); } });
  assert.equal(await run(), 1);
  assert.equal(await run(), 0);
  assert.deepEqual(t.items.map((i) => i.params.edits.map(({ path, content }) => ({ path, content }))), [[{ path: 'src/_includes/base.njk', content: '<title>{{ (seoTitle or title) | safe }}</title>\n<meta content="{{ ogTitle or title | safe }}">' }]]);
  assert.equal(withSeoTitle({ path: 'a.liquid', content: '<title>{{ title }}</title>', keys: ['title'] }), null);
});

test('a repair that changes a page\'s words or title is refused, and the worker is told which pages rank', async () => {
  const page = [{ path: 'a.md', content: 'title: "Visa help"\n<p>Old text</p>' }];
  const edit = (find, replace) => [{ path: 'a.md', find, replace }];
  assert.equal(keepsWording(page, edit('title: "Visa help"', 'title: "Visa help"\nseoTitle: "Visa help"')), true);
  assert.equal(keepsWording(page, edit('<p>Old text</p>', '<p>{{ intro or "Old text" }}</p>')), true);
  assert.equal(keepsWording(page, edit('title: "Visa help"', 'title: "Visa help"\nseoTitle: "Best visa"')), false);
  assert.equal(keepsWording(page, edit('<p>Old text</p>', '<p>New text</p>')), false);
  const t = setup({ 'a.njk': files[0].content }); let asked = '';
  const n = await repairSiteFiles({ id: 8 }, [{ id: 1, page: '/p', blocked_reason: TEMPLATE }], { ...t, ranking: ['x.test/p'], resolveFile: () => 'a.njk', llm: async (_s, user) => { asked = user; return { edits: [{ path: 'a.njk', find: 'title: x', replace: 'title: better' }] }; } });
  assert.equal(n, 0);
  assert.match(asked, /already rank well.*x\.test\/p/);
});

test('a repair that types one page\'s text into a shared template is refused', () => {
  const files = [{ path: 't.tsx', content: '<h1>{d.title}</h1>' }];
  assert.equal(keepsWording(files, [{ path: 't.tsx', find: '<h1>{d.title}</h1>', replace: '<h1>{d.title ?? "Nails in Kathmandu Valley"}</h1>' }]), false);
  assert.equal(keepsWording(files, [{ path: 't.tsx', find: '<h1>{d.title}</h1>', replace: '<h1>{d.seoTitle ?? d.title}</h1>' }]), true);
});
