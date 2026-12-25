import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { documentQaPlacement, DOCUMENT_QA_TEMPLATE, moveMarkerIntoArticleInPage } from './expand-placement.js';
import { renderQaHtml } from './marker-merge.js';
import { checkStyleFidelity } from '../../generators/lib/style-fidelity-gate.js';

const M = '<!-- SEOAI:QACONTENT:START --><!-- SEOAI:QACONTENT:END -->';
const S = '<!-- SEOAI:SCHEMA:START --><!-- SEOAI:SCHEMA:END -->';
const P = 'These terms govern your use of the service, and they explain what you can expect from us in return for your subscription.';
const sections = ['Agreement', 'Service', 'Fees', 'Contact'].map((t, i) => `      <h2 id="s${i}">${i + 1}. ${t}</h2>\n      <p>${P}</p>\n      <p>${P}</p>`).join('\n');
const page = ({ inArticle = '', below = M, h2 = sections } = {}) => `<main>\n<section>\n  <div class="grid">\n    <aside>On this page</aside>\n    <article class="doc">\n      <h1>Terms</h1>\n${h2}\n${inArticle}    </article>\n  </div>\n</section>\n\n${below}\n\n${S}\n</main>\n`;
const squash = (s) => s.replace(/\s+/g, '');

test('an empty marker below the article moves to its end; nothing else changes', () => {
  const r = documentQaPlacement(page(), 'QACONTENT');
  assert.equal(r.moved, true);
  assert.match(r.content, /<\/p>\n {6}<!-- SEOAI:QACONTENT:START --><!-- SEOAI:QACONTENT:END -->\n {4}<\/article>/);
  assert.equal(r.content.split('SEOAI:QACONTENT:START').length, 2);
  assert.equal(squash(r.content.replace(M, '')), squash(page().replace(M, '')));
  assert.deepEqual(documentQaPlacement(r.content, 'QACONTENT'), { content: r.content, moved: false });
});

test('left alone: published content, no article, several articles, styled sections, no marker', () => {
  assert.equal(documentQaPlacement(page({ below: M.replace('--><', '--><p>Live</p><') }), 'QACONTENT'), null);
  assert.equal(documentQaPlacement(page().replace(/<(\/?)article/g, '<$1div'), 'QACONTENT'), null);
  assert.equal(documentQaPlacement(page().replace('</main>', '<article>card</article></main>'), 'QACONTENT'), null);
  assert.equal(documentQaPlacement(page({ h2: sections.replace(/<h2 /g, '<h2 class="title" ') }), 'QACONTENT'), null);
  assert.equal(documentQaPlacement(page({ below: '' }), 'QACONTENT'), null);
});

let browser = null;
before(async () => { for (const channel of [undefined, 'chrome']) { try { browser = await chromium.launch({ channel }); return; } catch { browser = null; } } });
after(async () => { await browser?.close(); });

test('the style check judges the block inside the article: refused below it, passed in it', async (t) => {
  if (!browser) return t.skip('no browser available');
  const css = 'body{margin:0;font:16px/26px Arial;color:#171717}.grid{display:grid;grid-template-columns:200px 600px;margin:0 200px;gap:60px}h1{font-size:48px}h2{font-size:20px;font-weight:500;margin:44px 0 0}p{margin:14px 0 0}';
  const pageUrl = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><style>${css}</style>${page()}`)}`;
  const html = renderQaHtml([{ question: 'How long is the trial?', answer: P }, { question: 'Can I cancel?', answer: P }], DOCUMENT_QA_TEMPLATE);
  const run = (intoArticle) => checkStyleFidelity({ pageUrl, marker: 'QACONTENT', newContentHtml: html, intoArticle, launchBrowserFn: async () => ({ newContext: (o) => browser.newContext(o), close: async () => {} }) });
  assert.ok((await run(false)).issues.some((i) => i.type === 'out-of-container'));
  const inside = await run(true);
  assert.deepEqual(inside.issues, []);
  assert.equal(inside.injected, 'marker');
  const p = await browser.newPage();
  await p.goto(pageUrl);
  assert.equal(await p.evaluate(moveMarkerIntoArticleInPage, 'QACONTENT'), true);
  assert.equal(await p.evaluate(moveMarkerIntoArticleInPage, 'QACONTENT'), false); // already there
  await p.close();
});
