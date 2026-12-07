// DELIVERY of a JS-driven accordion into a Next.js / JSX page, with REAL React 18 and the implementer's OWN splice. The block goes in through dangerouslySetInnerHTML
// (implementers/lib/marker-merge.js jsxSafeWrap), so it must work in the three ways React puts it on a page:
//   server HTML (renderToString)  ·  hydration (hydrateRoot)  ·  client render (createRoot = what a Next <Link> navigation does; React writes the prop with innerHTML)
// and a <script> would NOT run in the last one (control below), which is why the behaviour is an inline handler on the container, never a script.
// Skipped (not failed) when no browser can launch. Nothing leaves 127.0.0.1.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { chromium } from 'playwright';
import { accordionCandidate } from './component-verify.js';
import { componentRecord } from './component-reference.js';
import { renderComponent } from './component-render.js';
import { spliceMarkers } from '../../implementers/lib/marker-merge.js';

const require = createRequire(import.meta.url);
const React = require('react'); const { renderToString } = require('react-dom/server'); const esbuild = require('esbuild');
const pkgDir = (n) => dirname(require.resolve(`${n}/package.json`));
const UMD = { react: readFileSync(join(pkgDir('react'), 'umd/react.production.min.js'), 'utf8'), dom: readFileSync(join(pkgDir('react-dom'), 'umd/react-dom.production.min.js'), 'utf8') };

// What captureAccordionInPage observes on a real accordion (shape of Admizz's): item classes, aria-expanded, label colour, inline panel height; one open at a time.
const item = (q, a) => `<div class="item" data-cap-item=""><h3 class="c"><button class="btn" aria-expanded="false"><span class="lbl">${q}</span><span class="ico">+</span></button></h3><div class="panel" style="height:0"><div class="inner"><p>${a}</p></div></div></div>`;
const cap = {
  found: true, opened: true, single: true, itemCount: 2, rowPath: 'html > body > section > div > div:nth-child(1)', sectionPath: 'html > body > section',
  closedHtml: '<div class="item"><h3 class="c"><button class="btn" aria-expanded="false"><span class="lbl">Old question?</span><span class="ico">+</span></button></h3><div class="panel" style="height:0"><div class="inner"><p>Old answer.</p></div></div></div>',
  sectionHtml: `<section class="faq"><h2>Frequently asked questions</h2><div class="list" data-cap-container="">${item('Q1?', 'A1.')}${item('Q2?', 'A2.')}</div></section>`,
  diff: [{ i: 0, a: ['is-open'], r: [] }, { i: 2, a: [], r: [], x: 1 }, { i: 3, a: ['lbl-open'], r: [] }, { i: 5, a: [], r: [], h: 1 }],
};
const CSS = '<style>.item{border:1px solid #ccc;margin:6px}.item.is-open{border-color:#06c}.btn{display:flex;width:100%;padding:12px;background:none;border:0;text-align:left}.lbl-open{color:#06c}.panel{overflow:hidden;transition:height .2s}.inner{padding:0 12px 12px}</style>';
const TSX = (marker) => `export default function Page() { return (<main><h1>Test page</h1>{/* SEOAI:FAQ:START */}${marker}{/* SEOAI:FAQ:END */}</main>); }`;

let server; let base; let canLaunch = true; let ssr; let clientBundle;
const FAQ = { items: [{ question: 'Is it real?', answer: 'Yes it is.' }, { question: 'Does it open?', answer: 'It does, one at a time.' }] };

const compile = (tsx) => esbuild.transformSync(tsx, { loader: 'tsx', jsx: 'transform', format: 'cjs' }).code;
const load = (code, extra = {}) => { const m = { exports: {} }; new Function('module', 'exports', 'require', 'React', code)(m, m.exports, (n) => (n === 'react' ? React : require(n)), React); return m.exports.default; };

describe('accordion delivery through React/JSX (real React 18, real splice)', () => {
  before(async () => {
    const rec = componentRecord(accordionCandidate(cap), { desktop: { ok: true }, mobile: { ok: true } }, { sourceUrl: 'x' });
    assert.equal(rec.status, 'verified'); assert.ok(rec.behaviour, 'the observed behaviour is stored');
    const html = renderComponent('faq', rec, FAQ);
    assert.ok(html.ok); assert.doesNotMatch(html.html, /<script/i);
    // the implementer's own JSX splice: block -> dangerouslySetInnerHTML in the page source
    const spliced = spliceMarkers(TSX(''), { faq: 'FAQ' }, { faq: html.html });
    assert.equal(spliced.ok, true, JSON.stringify(spliced).slice(0, 300));
    const src = spliced.newContent;
    assert.match(src, /dangerouslySetInnerHTML/);
    const Page = load(compile(src));
    ssr = renderToString(React.createElement(Page));
    clientBundle = esbuild.transformSync(src, { loader: 'tsx', jsx: 'transform', format: 'iife', globalName: 'PageMod' }).code;
    server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/react.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(UMD.react); }
      if (u.pathname === '/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(UMD.dom); }
      const mode = u.pathname.slice(1);
      const head = `<!doctype html><html><head><meta charset="utf-8">${CSS}</head><body>`;
      const libs = '<script src="/react.js"></script><script src="/react-dom.js"></script>';
      const boot = { ssr: '', hydrate: `${libs}<script>${clientBundle};ReactDOM.hydrateRoot(document.getElementById("root"), React.createElement(PageMod.default));</script>`, client: `${libs}<script>${clientBundle};ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(PageMod.default));</script>` }[mode];
      res.writeHead(200, { 'content-type': 'text/html' }); res.end(`${head}<div id="root">${mode === 'client' ? '' : ssr}</div>${boot ?? ''}</body></html>`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
    try { const b = await chromium.launch({ headless: true, args: ['--no-sandbox'] }); await b.close(); } catch { canLaunch = false; }
  });
  after(() => server?.close());

  const exercise = async (mode) => {
    const b = await chromium.launch({ headless: true, args: ['--no-sandbox'] }); const errors = [];
    try {
      const page = await b.newPage(); page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(`${base}/${mode}`); await page.waitForSelector('[data-seoai-acc-item]'); await page.waitForTimeout(400);
      const items = page.locator('[data-seoai-acc-item]'); assert.equal(await items.count(), 2);
      const state = async (i) => items.nth(i).evaluate((e) => ({ exp: e.querySelector('[aria-expanded]').getAttribute('aria-expanded'), h: e.querySelector('.panel').getBoundingClientRect().height, cls: e.className, lbl: e.querySelector('.lbl').className }));
      assert.equal((await state(0)).exp, 'false'); assert.equal((await state(0)).h, 0);
      await items.nth(0).locator('button').click(); await page.waitForTimeout(450);
      const o = await state(0); assert.equal(o.exp, 'true', `${mode}: aria-expanded after click`); assert.ok(o.h > 10, `${mode}: panel opened`); assert.match(o.cls, /is-open/); assert.match(o.lbl, /lbl-open/);
      await items.nth(1).locator('button').click(); await page.waitForTimeout(450);
      assert.equal((await state(0)).exp, 'false', `${mode}: single-open closes the other`); assert.equal((await state(1)).exp, 'true');
      await items.nth(1).locator('button').click(); await page.waitForTimeout(450);
      assert.equal((await state(1)).exp, 'false'); assert.equal((await state(1)).h, 0);
      assert.deepEqual(errors, [], `${mode}: no page errors`);
    } finally { await b.close(); }
  };
  test('server-rendered HTML: opens, closes, one at a time', async (t) => { if (!canLaunch) return t.skip('no browser'); await exercise('ssr'); });
  test('after hydrateRoot: still works, no page errors', async (t) => { if (!canLaunch) return t.skip('no browser'); await exercise('hydrate'); });
  test('client render (what a Next <Link> navigation does): works', async (t) => { if (!canLaunch) return t.skip('no browser'); await exercise('client'); });

  test('control: a <script> in the same delivery runs in server HTML and is INERT after a client render, which is why the behaviour is not a script', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const withScript = spliceMarkers(TSX(''), { faq: 'FAQ' }, { faq: '<section class="s"><p>x</p><script>document.documentElement.setAttribute("data-ran","1")</script></section>' }).newContent;
    const Page = load(compile(withScript)); const ssrHtml = renderToString(React.createElement(Page)); const bundle = esbuild.transformSync(withScript, { loader: 'tsx', jsx: 'transform', format: 'iife', globalName: 'PageMod' }).code;
    const s2 = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/react.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(UMD.react); }
      if (u.pathname === '/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(UMD.dom); }
      const client = u.pathname === '/client';
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><html><body><div id="root">${client ? '' : ssrHtml}</div>${client ? `<script src="/react.js"></script><script src="/react-dom.js"></script><script>${bundle};ReactDOM.createRoot(document.getElementById("root")).render(React.createElement(PageMod.default));</script>` : ''}</body></html>`);
    });
    await new Promise((r) => s2.listen(0, '127.0.0.1', r)); const o = `http://127.0.0.1:${s2.address().port}`;
    const b = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
    try {
      const p1 = await b.newPage(); await p1.goto(`${o}/ssr`); assert.equal(await p1.evaluate(() => document.documentElement.getAttribute('data-ran')), '1', 'script runs in server HTML');
      const p2 = await b.newPage(); await p2.goto(`${o}/client`); await p2.waitForSelector('section.s'); await p2.waitForTimeout(300);
      assert.equal(await p2.evaluate(() => document.documentElement.getAttribute('data-ran')), null, 'script does NOT run after a client render');
    } finally { await b.close(); s2.close(); }
  });
});
