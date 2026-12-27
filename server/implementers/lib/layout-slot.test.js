import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { frontMatterLayout, layoutCandidatePaths, layoutOutputsContent, layoutSlotsContent } from './layout-slot.js';
import { detectInsertionPoint } from './structural-detect.js';

const EMPTY_PAGE = '---\nlayout: v2-page.njk\ntitle: x\nhero:\n  title: T\n---\n';

describe('layout-slot', () => {
  test('reads the layout name', () => {
    assert.equal(frontMatterLayout(EMPTY_PAGE), 'v2-page.njk');
    assert.equal(frontMatterLayout('---\nlayout: false\n---\n'), null);
    assert.equal(frontMatterLayout('<p>no front matter</p>'), null);
  });
  test('finds {{ content }} in its common spellings, not in a comment', () => {
    for (const ok of ['{{ content | safe }}', '{{content}}', '{{{ content }}}', '{{ layoutContent }}']) assert.equal(layoutOutputsContent(`<main>${ok}</main>`), true, ok);
    assert.equal(layoutOutputsContent('{# {{ content }} #}<main></main>'), false);
    assert.equal(layoutOutputsContent('<main>{{ page.title }}</main>'), false);
  });
  test('candidate paths run nearest-first and refuse traversal', () => {
    const c = layoutCandidatePaths('src/areas/x.njk', 'v2-page.njk');
    assert.equal(c[0], 'src/areas/_includes/v2-page.njk');
    assert.ok(c.includes('src/_includes/v2-page.njk'));
    assert.deepEqual(layoutCandidatePaths('a/b.njk', '../x.njk'), []);
  });
  test('true when the found layout slots the body, false when it does not, null when it cannot be read', async () => {
    const mk = (map) => async (_s, p) => (map[p] === undefined ? null : { content: map[p] });
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: mk({ 'src/_includes/v2-page.njk': '<div>{{ content | safe }}</div>' }) }), true);
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: mk({ 'src/_includes/v2-page.njk': '<div>{{ hero.title }}</div>' }) }), false);
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: mk({}) }), null);
    assert.equal(await layoutSlotsContent({}, EMPTY_PAGE, 'src/areas/x.njk', { ref: 'main', fetchFile: async () => { throw new Error('boom'); } }), null);
  });
  test('the detector refuses an empty body by default and accepts it only when the slot is proven', () => {
    assert.equal(detectInsertionPoint(EMPTY_PAGE, 'src/areas/x.njk').ok, false);
    const r = detectInsertionPoint(EMPTY_PAGE, 'src/areas/x.njk', { layoutSlotsContent: true });
    assert.equal(r.ok, true);
    assert.equal(r.insertBeforeOffset, EMPTY_PAGE.length);
  });
  test('a file ending at its closing --- with no newline still resolves once the slot is proven', () => {
    const src = EMPTY_PAGE.replace(/\n$/, '');
    assert.equal(detectInsertionPoint(src, 'src/areas/x.njk', { layoutSlotsContent: true }).ok, true);
  });
  test('a fragment that carries its own footer is still refused', () => {
    const src = `${EMPTY_PAGE}{% include "footer.njk" %}`;
    assert.equal(detectInsertionPoint(src, 'src/areas/x.njk', { layoutSlotsContent: true }).ok, false);
  });
});

// ASTRO: a page that is one layout component. Shapes taken from blue-smoke-landing (privacy.astro + layouts/Legal.astro).
describe('astro layout slot', () => {
  const LEGAL = '---\nconst { title } = Astro.props;\n---\n<html><body><header class="n"><nav>x</nav></header>\n<main class="legal">\n  <slot />\n</main>\n<footer>f</footer></body></html>';
  const PAGE = '---\nimport Legal from \'../layouts/Legal.astro\';\n---\n<Legal title="Privacy">\n<h1>Privacy Policy</h1>\n<p>Some text.</p>\n</Legal>\n';
  const site = { id: 1 };
  const read = (files) => ({ fetchFile: async (_s, p) => (p in files ? { content: files[p] } : Promise.reject(new Error('404'))), ref: 'main' });

  test('proves the plain shape and resolves the layout path relative to the page', async () => {
    assert.equal(await layoutSlotsContent(site, PAGE, 'src/pages/privacy.astro', read({ 'src/layouts/Legal.astro': LEGAL })), true);
  });

  test('a layout with no unnamed slot is false; every less-plain layout is null (nothing proven)', async () => {
    const at = (layout) => layoutSlotsContent(site, PAGE, 'src/pages/privacy.astro', read({ 'src/layouts/Legal.astro': layout }));
    assert.equal(await at('<main><p>no slot</p></main>'), false);
    assert.equal(await at('<main><slot /></main><aside><slot /></aside>'), null, 'two default slots');
    assert.equal(await at('<header><slot /></header><main></main>'), null, 'slot in the header');
    assert.equal(await at('<div><slot /></div>'), null, 'slot outside main/article');
    assert.equal(await at('{show && (<main><slot /></main>)}'), null, 'slot inside an expression');
    assert.equal(await at('<main><slot name="a" /></main>'), false, 'named slots do not print the children');
    assert.equal(await layoutSlotsContent(site, PAGE, 'src/pages/privacy.astro', read({})), null, 'layout unreadable');
    assert.equal(await layoutSlotsContent(site, PAGE.replace("'../layouts/Legal.astro'", "'@layouts/Legal.astro'"), 'src/pages/privacy.astro', read({ 'src/layouts/Legal.astro': LEGAL })), null, 'alias import');
  });

  test('insertion lands last inside the layout tag, only with proof, and refuses an ambiguous page', () => {
    const r = detectInsertionPoint(PAGE, 'src/pages/privacy.astro', { layoutSlotsContent: true });
    assert.equal(r.ok, true); assert.equal(r.fileKind, 'astro-layout-slot');
    const out = PAGE.slice(0, r.insertBeforeOffset) + '<!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->\n' + PAGE.slice(r.insertBeforeOffset);
    assert.ok(out.indexOf('Some text.') < out.indexOf('SEOAI:FAQ:START') && out.indexOf('SEOAI:FAQ:START') < out.indexOf('</Legal>'));
    assert.equal(detectInsertionPoint(PAGE, 'src/pages/privacy.astro').ok, false, 'no layout proof, no insertion');
    for (const bad of [PAGE.replace('</Legal>', '</Legal>\n<script>x()</script>'), PAGE.replace('<Legal title="Privacy">', '<Legal title="Privacy" />'), PAGE.replace('</Legal>', '<Legal>x</Legal></Legal>')]) {
      assert.equal(detectInsertionPoint(bad, 'src/pages/privacy.astro', { layoutSlotsContent: true }).ok, false);
    }
  });
});

// SuperRank shapes (verbatim from origin/main login.astro and blog/[slug].astro, 135247b): redirect stubs and the collection-driven blog template stay blocked, now with an honest diagnosis.
describe('astro blocked pages: honest diagnosis, never forced', () => {
  const STUB = "---\n// Sign-in lives in the app (app.superrank.si/login). This page only exists so old links and bookmarks to\n// superrank.si/login (with or without ?next=) still land in the right place: it forwards to the app and\n// keeps the query. Without JavaScript the meta refresh still gets them there, minus the query.\nimport { LOGIN_URL } from '../lib/app-urls.js';\n---\n<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>Opening sign in | SuperRank</title>\n<meta name=\"robots\" content=\"noindex\">\n<meta http-equiv=\"refresh\" content={`0; url=${LOGIN_URL}`}>\n<link rel=\"icon\" type=\"image/png\" href=\"/assets/favicon.png\">\n<style>body { margin: 0; min-height: 100vh; display: grid; place-items: center; font: 15px/1.5 Inter, system-ui, sans-serif; color: #555; background: #fbfaf8; } a { color: #111; }</style>\n</head>\n<body>\n<p>Opening sign in\u2026 <a href={LOGIN_URL}>Continue</a></p>\n<script is:inline define:vars={{ target: LOGIN_URL }}>location.replace(target + location.search + location.hash);</script>\n</body>\n</html>\n";
  const TEMPLATE = "---\n// One page per post in src/content/blog (peec.ai article layout).\nimport Layout from '../../layouts/Layout.astro';\nimport '../../styles/styles.css';\nimport PostCard from '../../components/PostCard.astro';\nimport PostCover from '../../components/PostCover.astro';\nimport { getCollection, getEntry, render, type CollectionEntry } from 'astro:content';\nimport { formatDate } from '../../lib/format';\nimport { faqAccordion } from '../../lib/faq';\nimport '../../styles/blog.css';\nimport '../../styles/article.css';\n\nexport async function getStaticPaths() {\n  const posts = await getCollection('blog');\n  return posts.map((post) => ({ params: { slug: post.id }, props: { post, posts } }));\n}\n\ninterface Props { post: CollectionEntry<'blog'>; posts: CollectionEntry<'blog'>[] }\nconst { post, posts } = Astro.props;\nconst { title, seoTitle, excerpt, date, updated, category, cover } = post.data;\nconst author = await getEntry(post.data.author);\nif (!author) throw new Error(`Unknown author \"${post.data.author.id}\" in src/content/blog/${post.id}.md`);\nconst { Content, headings } = await render(post);\n// The post's HTML with its FAQ shown in the shared accordion design (falls back to <Content /> if no HTML is available).\nconst bodyHtml = post.rendered?.html ? faqAccordion(post.rendered.html) : null;\nconst toc = headings.filter((h) => h.depth === 2);\nconst initials = author.data.name.split(' ').map((p) => p[0]).join('');\n\n// Related: same category first, then the newest of the rest.\nconst others = posts.filter((p) => p.id !== post.id).sort((a, b) => b.data.date.valueOf() - a.data.date.valueOf());\nconst related = [...others.filter((p) => p.data.category === category), ...others.filter((p) => p.data.category !== category)].slice(0, 3);\n\nconst url = new URL(`/blog/${post.id}`, Astro.site).href;\nconst iso = (d: Date) => d.toISOString().slice(0, 10);\nconst schema = {\n  '@context': 'https://schema.org',\n  '@type': 'BlogPosting',\n  headline: title,\n  description: excerpt,\n  datePublished: iso(date),\n  dateModified: iso(updated ?? date),\n  author: author.id === 'superrank-team'\n    ? { '@type': 'Organization', name: 'SuperRank', url: Astro.site?.href }\n    : { '@type': 'Person', name: author.data.name, jobTitle: author.data.role },\n  publisher: { '@type': 'Organization', name: 'SuperRank', url: Astro.site?.href, logo: new URL('/assets/logo.png', Astro.site).href },\n  mainEntityOfPage: { '@type': 'WebPage', '@id': url },\n  url,\n  image: new URL('/assets/og-superrank.png', Astro.site).href,\n  inLanguage: 'en',\n  articleSection: category,\n};\nconst share = {\n  x: `https://x.com/intent/post?url=${encodeURIComponent(url)}&text=${encodeURIComponent(title)}`,\n  linkedin: `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(url)}`,\n};\n---\n<Layout title={seoTitle ?? (title.length <= 48 ? `${title} | SuperRank` : title)} description={excerpt} ogTitle={seoTitle ?? title} ogType=\"article\" bodyClass=\"page-blog page-article\">\n<Fragment slot=\"head\">\n<meta property=\"article:published_time\" content={iso(date)}>\n<meta property=\"article:modified_time\" content={iso(updated ?? date)}>\n<meta property=\"article:section\" content={category}>\n<script type=\"application/ld+json\" set:html={JSON.stringify(schema)} />\n</Fragment>\n\n<main>\n\n<article>\n  <header class=\"a-head\">\n    <div class=\"container\">\n      <h1>{title}</h1>\n      <div class=\"a-byline\">\n        <div class=\"author author--lg\"><i>{initials}</i><div><b>{author.data.name}</b><span>{author.data.role}</span></div></div>\n        <div class=\"meta\"><time datetime={iso(date)}>{formatDate(date)}</time><span class=\"sep\"></span><span class=\"chip\">{category}</span></div>\n      </div>\n    </div>\n  </header>\n\n  <div class=\"a-cover-wrap\">\n    <div class=\"frame\"><div class=\"post a-cover\"><div class=\"post__cover\" aria-hidden=\"true\"><PostCover cover={cover} /></div></div></div>\n  </div>\n\n  <div class=\"a-grid container\">\n    <aside class=\"a-side\">\n      {toc.length > 0 && (\n        <nav class=\"side-card\" aria-label=\"Inside the page\">\n          <h2>Inside the page</h2>\n          <ol class=\"toc\">{toc.map((h) => <li><a href={`#${h.slug}`} data-toc={h.slug}>{h.text}</a></li>)}</ol>\n        </nav>\n      )}\n      <div class=\"side-card\">\n        <h2>Want more from SuperRank?</h2>\n        <p>Get our research on AI search in your inbox.</p>\n        <form class=\"subscribe subscribe--stack\" data-subscribe>\n          <label class=\"sr-only\" for=\"side-email\">Email</label>\n          <input id=\"side-email\" type=\"email\" placeholder=\"Enter your email\" required autocomplete=\"email\">\n          <button class=\"btn btn--dark\" type=\"submit\">Subscribe</button>\n        </form>\n        <p class=\"subscribe__ok\" hidden>Thanks. You\u2019re on the list.</p>\n      </div>\n      <div class=\"side-card\">\n        <h2>Share this</h2>\n        <div class=\"share\">\n          <button type=\"button\" class=\"share__btn\" data-copy={url} aria-label=\"Copy link\"><svg width=\"16\" height=\"16\" viewBox=\"0 0 20 20\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"1.6\" stroke-linecap=\"round\"><path d=\"M8.5 11.5a3.5 3.5 0 0 0 5 0l2.5-2.5a3.5 3.5 0 0 0-5-5l-1 1\"/><path d=\"M11.5 8.5a3.5 3.5 0 0 0-5 0L4 11a3.5 3.5 0 0 0 5 5l1-1\"/></svg></button>\n          <a class=\"share__btn\" href={share.x} target=\"_blank\" rel=\"noopener\" aria-label=\"Share on X\"><svg width=\"15\" height=\"15\" viewBox=\"0 0 24 24\" fill=\"currentColor\"><path d=\"M17.8 3h3.1l-6.8 7.7L22 21h-6.2l-4.9-6.3L5.3 21H2.2l7.2-8.3L1.9 3h6.4l4.4 5.8Zm-1.1 16.2h1.7L7.4 4.7H5.6Z\"/></svg></a>\n          <a class=\"share__btn\" href={share.linkedin} target=\"_blank\" rel=\"noopener\" aria-label=\"Share on LinkedIn\"><svg width=\"15\" height=\"15\" viewBox=\"0 0 24 24\" fill=\"currentColor\"><path d=\"M4.98 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5ZM3 9.75h4V21H3Zm6.5 0h3.8v1.6h.06c.53-1 1.83-2.05 3.77-2.05 4.03 0 4.77 2.65 4.77 6.1V21h-4v-4.95c0-1.18-.02-2.7-1.65-2.7-1.65 0-1.9 1.29-1.9 2.62V21h-4Z\"/></svg></a>\n          <span class=\"share__ok\" hidden>Link copied</span>\n        </div>\n      </div>\n    </aside>\n\n    <div class=\"prose\">\n      {bodyHtml ? <Fragment set:html={bodyHtml} /> : <Content />}\n    </div>\n  </div>\n</article>\n\n{related.length > 0 && (\n  <section class=\"a-related\">\n    <div class=\"container\">\n      <h2 class=\"h2\">Related articles</h2>\n    </div>\n    <div class=\"frame\"><div class=\"b-grid\">{related.map((p) => <PostCard post={p} />)}</div></div>\n  </section>\n)}\n\n</main>\n\n<Fragment slot=\"scripts\">\n<script src=\"../../scripts/subscribe.js\"></script>\n<script src=\"../../scripts/article.js\"></script>\n</Fragment>\n</Layout>\n";
  test('a redirect stub is blocked as redirect-stub, the collection template as collection-template; the failing reason is unchanged', () => {
    for (const [src, diagnosis] of [[STUB, 'redirect-stub'], [TEMPLATE, 'collection-template']]) {
      const r = detectInsertionPoint(src, 'src/pages/x.astro');
      assert.equal(r.ok, false); assert.equal(r.reason, 'no-confident-html-container'); assert.equal(r.diagnosis, diagnosis);
    }
  });
  test('a layout that prints children via Astro.slots.render is unproven (null), not "no slot"', async () => {
    const page = '---\nimport Layout from \'../layouts/Layout.astro\';\n---\n<Layout title="a"><main>x</main></Layout>';
    const layout = '---\nconst body = await Astro.slots.render(\'default\');\n---\n<body><Fragment set:html={body} /></body>';
    assert.equal(await layoutSlotsContent({ id: 1 }, page, 'src/pages/a.astro', { fetchFile: async () => ({ content: layout }), ref: 'x' }), null);
  });
});

test('importedBodyPath: the HTML file an Astro page prints as its body, only when there is exactly one', async () => {
  const { importedBodyPath } = await import('./layout-slot.js');
  const page = "---\nimport body from '../../product-pages/a.html?raw';\n---\n<main><Fragment set:html={body} /></main>";
  assert.equal(importedBodyPath(page, 'src/pages/product/a.astro'), 'src/product-pages/a.html');
  assert.equal(importedBodyPath(page.replace('set:html={body}', 'set:html={other}'), 'src/pages/product/a.astro'), null);
  assert.equal(importedBodyPath(page, 'a.astro'), null);
  assert.equal(importedBodyPath(page, 'src/pages/product/a.njk'), null);
});
