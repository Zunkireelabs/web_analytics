import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launchBrowser } from '../../design-agent/live-analysis/capture.js';
import { measurePageLook } from './page-look.js';

const P = 'Text long enough to count as a real paragraph of this page and not as a label.';
const url = (body) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><style>body{margin:0;font:16px Arial}section{padding:90px 0}.in{max-width:1000px;margin:0 auto}h2{font:500 40px Georgia}h3{font-size:18px}.card{width:300px;border:1px solid #ccc;border-radius:12px}</style><body><main>${body}</main>`)}`;
const sec = `<section><div class="in"><h2>Heading</h2><p>${P}</p><div class="card"><h3>Title</h3><p>${P}</p></div></div></section>`;

test('the look is read from the page itself, our own published block is not evidence, and an article gives none', async (t) => {
  try { await (await launchBrowser()).close(); } catch { return t.skip('no browser available'); }
  const ours = '<!-- SEOAI:EXPANDEDCONTENT:START --><section style="padding:10px"><h2 style="font-size:70px">A</h2><h2 style="font-size:70px">B</h2><h2 style="font-size:70px">C</h2></section><!-- SEOAI:EXPANDEDCONTENT:END -->';
  const brand = `<a href="/" style="display:inline-block;padding:12px 30px;color:#fff;background:rgb(213,78,0)">Start now</a>`;
  const [page, article] = await Promise.all([measurePageLook(url(sec + `<section style="background:#fafaf9"><div class="in"><h2>Heading</h2><p>${P}</p>${brand}</div></section>` + sec + sec.replace('>Heading<', '>Frequently asked questions<') + ours)), measurePageLook(url(`<article>${`<h2>H</h2><p>${P}</p>`.repeat(3)}</article>`))]);
  const d = page.desktop;
  assert.deepEqual([d.h2.fontSize, d.h2.family, d.h3.fontSize, d.p.fontSize, d.containerWidth, d.sectionPad, d.card.radius], [40, 'Georgia', 18, 16, 1000, 90, 12]);
  assert.deepEqual([d.accent, d.tint], [[213, 78, 0], 'rgb(250, 250, 249)']);
  assert.match(d.accentText, /^rgb\((19|20|21)\d, 7\d, 0\)$/);
  assert.equal(article, null);
});
