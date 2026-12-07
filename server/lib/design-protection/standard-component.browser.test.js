// REAL-BROWSER tests of the universal component rule, at 1440 and 390 px, on fixture "client sites" served from 127.0.0.1:
//   1. a client that HAS the component: its own design is reproduced (its classes, its look), and when the page shows several examples the right one is chosen, not the first;
//   2. a client that LACKS it: the standard component is generated and styled from THAT client's measured tokens, and passes the unchanged protection gate at both widths.
// Two clients with different typography prove no look is shared. Skipped (not failed) when no browser can launch. Nothing leaves 127.0.0.1.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { captureTemplateBaseline } from '../../design-agent/protection/capture-baseline.js';
import { runDesignRenderCheck } from './render-check.js';
import { renderComponent } from './component-render.js';
import { standardComponent, resolveComponent } from './standard-component.js';
import { COMPONENT_KINDS } from './component-reference.js';

const SENT = 'A representative sentence of real article copy that is long enough to count as a body paragraph and to wrap across several lines in the column. ';
const P = (n = 2) => `<p>${SENT.repeat(n)}</p>`;
const MARK = '<!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->';
const shell = (css, body) => `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${css}</style></head><body>
  <nav class="site-nav"><a href="/">Home</a><a href="/blog/a">Blog</a><a href="/about">About</a></nav>${body}<footer class="site-foot"><p>Footer text</p></footer></body></html>`;

// Client PLAIN: prose only, Georgia, red links. It shows no table, no CTA, no related links, no cards, no FAQ.
const PLAIN_CSS = `body{font:17px/1.6 Georgia,serif;margin:0;color:#1a1a1a}nav.site-nav{background:#222;color:#fff;padding:14px 24px;display:flex;gap:16px}.wrap{max-width:700px;margin:0 auto;padding:0 24px}
  .post p{font-size:17px;line-height:1.7;margin:0 0 18px}.post h2{font-size:30px;margin:32px 0 12px;line-height:1.2}.post a{color:#b00020}footer.site-foot{background:#eee;padding:24px;margin-top:40px}
  @media(max-width:600px){.wrap{padding:0 16px}.post h2{font-size:24px}.post p{font-size:16px}}`;
const plainPage = shell(PLAIN_CSS, `<main><article class="wrap post"><h1>Plain</h1>${P()}${P()}<h2>One</h2>${P()}${P()}<h2>Two</h2>${P()}${P()}${MARK}</article></main>`);

// Client OWN: a different look (sans-serif, teal), with its OWN table, CTA, related links and cards, each next to a decoy that comes FIRST in the document.
const OWN_CSS = `body{font:16px/1.5 Verdana,sans-serif;margin:0;color:#10302f}nav.site-nav{background:#0b4f4a;color:#fff;padding:14px 24px;display:flex;gap:16px}.wrap{max-width:760px;margin:0 auto;padding:0 24px}
  .post p{font-size:16px;line-height:1.6;margin:0 0 16px}.post h2{font-size:28px;margin:30px 0 12px}
  table.price-grid{border-collapse:collapse;width:100%}table.price-grid th{background:#0b4f4a;color:#fff;text-align:left;padding:10px;border-radius:0}table.price-grid td{padding:10px;border-bottom:2px solid #0b4f4a}
  table.layout-junk td{padding:2px;font-size:11px}
  ul.related-guides{list-style:none;margin:0;padding:0}ul.related-guides li{border-left:5px solid #e08a00;padding:8px 12px;margin:8px 0}ul.related-guides a{color:#0b4f4a;font-weight:700}
  ul.foot-strip{list-style:none;display:flex;gap:12px;padding:0}ul.foot-strip a{font-size:12px}
  section.own-cta{background:#0b4f4a;color:#fff;padding:28px;border-radius:14px;margin:30px 0}section.own-cta h2{color:#fff;margin:0 0 8px}section.own-cta a{background:#e08a00;color:#10302f;padding:10px 18px;border-radius:999px;text-decoration:none;font-weight:700;display:inline-block}
  footer.site-foot{background:#eee;padding:24px;margin-top:40px}@media(max-width:600px){.wrap{padding:0 16px}.post h2{font-size:22px}section.own-cta{padding:18px}}`;
const decoyStrip = '<ul class="foot-strip"><li><a href="/x1">Quick link one</a></li><li><a href="/x2">Quick link two</a></li></ul>';
const decoyTable = '<table class="layout-junk"><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr><tr><td>e</td><td>f</td></tr></table>';
const ownBody = (n) => `<div class="promo">${decoyTable}</div><main><article class="wrap post"><h1>Own ${n}</h1>${P()}${P()}<h2>Prices</h2>${P()}
  <table class="price-grid"><thead><tr><th>Plan</th><th>Price</th></tr></thead><tbody><tr><td>Basic</td><td>$10</td></tr><tr><td>Plus</td><td>$20</td></tr><tr><td>Pro</td><td>$30</td></tr></tbody></table>
  ${P()}<div class="related"><h2>Related guides</h2><ul class="related-guides"><li><a href="/g/one">How moving day works</a></li><li><a href="/g/two">Packing like a pro</a></li><li><a href="/g/three">What a quote includes</a></li></ul></div>
  ${P()}<section class="own-cta"><h2>Ready to book your move</h2><p>Tell us the date and the size and we will send a firm quote today.</p><a href="/contact">Get a quote</a></section>${P()}${MARK}</article></main>${decoyStrip}`;
const ownPage = (n) => shell(OWN_CSS, ownBody(n));

let server; let base; let canLaunch = true;
// MULTI: the first page of the template shows only a decoy table; the real pricing table is on the other two pages.
const decoyOnly = shell(OWN_CSS, '<main><article class="wrap post"><h1>M</h1>' + P() + '<table class="quick"><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr><tr><td>e</td><td>f</td></tr></table>' + P() + P() + MARK + '</article></main>');
const PAGES = { '/multi/a': decoyOnly, '/multi/b': ownPage('b'), '/multi/c': ownPage('c'), '/plain/a': plainPage, '/plain/b': plainPage, '/own/a': ownPage('a'), '/own/b': ownPage('b') };
const launch = () => chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const url = (p) => `${base}${p}`;
before(async () => {
  server = http.createServer((req, res) => { const html = PAGES[req.url.split('?')[0]]; res.writeHead(html ? 200 : 404, { 'content-type': 'text/html' }); res.end(html || 'nope'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  try { const b = await launch(); await b.close(); } catch { canLaunch = false; }
});
after(() => server?.close());

const cache = {};
const baseline = async (key) => { if (!cache[key]) { const r = await captureTemplateBaseline({ urls: key === 'multi' ? [url('/multi/a'), url('/multi/b'), url('/multi/c')] : [url(`/${key}/a`), url(`/${key}/b`)], launchBrowserFn: launch }); cache[key] = { ...r, sample_urls: r.sampleUrls, usable: true }; } return cache[key]; };
// `native` is the stored component the html was made from: its measured own style is what protect.js passes as nativeOwnStyle, exactly as in production
const gate = async (key, html, native = null) => runDesignRenderCheck({ pageUrl: url(`/${key}/b`), html, mode: 'marker', marker: 'FAQ', baseline: { ...(await baseline(key)), ...(native?.ownStyle ? { nativeOwnStyle: native.ownStyle } : {}) }, launchBrowserFn: launch });
const tokensOf = (b) => ({ desktop: b.tokens.desktop, mobile: b.tokens.mobile });

const CONTENT = {
  faq: { items: [{ question: 'How long does a move take?', answer: 'Most moves finish within one working day, depending on the size of the home and the distance.' }, { question: 'Do you bring boxes?', answer: 'Yes, packing materials are included in every quote, and we collect what is left afterwards.' }] },
  cards: { heading: 'Related guides', items: [{ title: 'How moving day works', text: 'A walk through the day, from the first box to the last.', url: '/g/one' }, { title: 'Packing like a pro', text: 'Room by room advice that saves time on the day.', url: '/g/two' }, { title: 'What a quote includes', text: 'The line items that make up a firm moving quote.', url: '/g/three' }] },
  'related-links': { heading: 'Related guides', items: [{ title: 'How moving day works', url: '/g/one' }, { title: 'Packing like a pro', url: '/g/two' }, { title: 'What a quote includes', url: '/g/three' }] },
  table: { headers: ['Plan', 'Price', 'Includes'], rows: [['Basic', '$10', 'One mover and a van for two hours'], ['Plus', '$20', 'Two movers and a van for four hours'], ['Pro', '$30', 'A full crew, packing and a van for the whole day']] },
  cta: { heading: 'Ready to book your move', text: 'Tell us the date and the size of the home and we will send a firm quote today.', linkText: 'Get a quote', linkUrl: '/contact' },
  'content-section': { heading: 'What affects the price', paragraphs: [SENT.repeat(2), SENT.repeat(2)] },
};

describe('a client with NO such component: the standard one, styled from that client, passes the unchanged gate at 1440 and 390', () => {
  for (const kind of COMPONENT_KINDS) {
    test(`${kind}`, async (t) => {
      if (!canLaunch) return t.skip('no browser');
      const b = await baseline('plain');
      assert.equal(b.status, 'ready');
      for (const k of ['table', 'cta', 'related-links', 'cards']) assert.notEqual(b.components[k]?.status, 'verified', `the plain client must show no ${k} of its own`);
      const std = standardComponent(kind, tokensOf(b));
      const out = renderComponent(kind, std, CONTENT[kind]);
      assert.ok(out.ok, out.reason);
      const r = await gate('plain', out.html);
      assert.equal(r.status, 'ok');
      assert.deepEqual([r.deviations, r.outside, r.heading, r.overflow], [[], [], [], []], `${kind}: ${JSON.stringify([r.deviations, r.outside, r.heading, r.overflow])}`);
      assert.deepEqual(Object.keys(r.evidence.viewports).sort(), ['desktop', 'mobile'], 'both widths measured');
    });
  }
  test('the look is THIS client\'s: its family and colours are in the markup, and a client with another look gets different markup', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const plain = tokensOf(await baseline('plain')); const own = tokensOf(await baseline('own'));
    const html = (t) => { const c = standardComponent('table', t); return c.wrapper + c.cells.head.join('') + c.cells.body.join(''); };
    const a = html(plain); const b = html(own);
    assert.match(a, /georgia/i); assert.match(b, /verdana/i); assert.notEqual(a, b);
    assert.doesNotMatch(a, /verdana|0b4f4a/i, 'nothing of the other client leaks in');
  });
});

describe('a client that HAS the component: its own design is reproduced, and the right example is chosen', () => {
  test('table, CTA and related links are captured from the page\'s own markup, not the decoys that come first', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await baseline('own');
    assert.match(b.components.table.wrapper, /price-grid/, 'the real table, not the 3-row layout table');
    assert.doesNotMatch(b.components.table.wrapper, /layout-junk/);
    assert.match(b.components.cta.wrapper, /own-cta/);
    assert.match(b.components['related-links'].wrapper, /related-guides/, 'the Related guides block, not the footer strip');
    assert.doesNotMatch(b.components['related-links'].wrapper, /foot-strip/);
  });
  test('each is verified at BOTH widths, and what is generated carries the client\'s own classes and passes the gate', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await baseline('own');
    for (const kind of ['table', 'cta', 'related-links']) {
      const rec = b.components[kind];
      assert.equal(rec.status, 'verified', `${kind}: ${rec.reason}`);
      assert.ok(rec.verified.desktop.ok && rec.verified.mobile.ok, `${kind} verified at both widths`);
      assert.equal(resolveComponent(kind, rec, tokensOf(b)).via, 'native', 'the client\'s own always wins over the standard one');
      const out = renderComponent(kind, rec, CONTENT[kind]);
      assert.ok(out.ok, out.reason);
      assert.doesNotMatch(out.html, /style="[^"]*clamp\(/, 'no standard styling in a native component');
      const r = await gate('own', out.html, rec);
      assert.equal(r.status, 'ok');
      assert.deepEqual([r.deviations, r.outside, r.heading, r.overflow], [[], [], [], []], `${kind}: ${JSON.stringify([r.deviations, r.outside, r.heading, r.overflow])}`);
    }
  });
  test('a kind this client does not show (cards, FAQ) is still generated, as the standard one in ITS look', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await baseline('own');
    for (const kind of ['faq', 'cards']) {
      if (b.components[kind]?.status === 'verified') continue;
      const c = resolveComponent(kind, null, tokensOf(b));
      assert.equal(c.via, 'standard');
      const r = await gate('own', renderComponent(kind, c.rec, CONTENT[kind]).html);
      assert.deepEqual([r.deviations, r.outside, r.heading, r.overflow], [[], [], [], []], `${kind}: ${JSON.stringify([r.deviations, r.outside, r.heading, r.overflow])}`);
    }
  });
});

describe('capture selects across the template\'s pages, not the first page', () => {
  test('page 1 shows only a decoy table; the real table from pages 2-3 is the one stored', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await baseline('multi');
    assert.match(b.components.table.wrapper, /price-grid/); assert.doesNotMatch(b.components.table.wrapper, /class="quick"/);
    assert.doesNotMatch(b.components.table.sourceUrl, /\/multi\/a$/);
    assert.equal(b.components.table.status, 'verified');
  });
});
