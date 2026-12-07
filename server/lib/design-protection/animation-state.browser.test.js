// A site that hides content until a script reveals it (scroll-reveal, fade-in, stagger) must never have that TRANSIENT hidden/offset state copied as the client's permanent design.
// Each mechanism below is a different common way sites do it (class toggle, Tailwind opacity swap, visibility, AOS-style attributes + classes, a script writing inline styles, a CSS animation
// still running). For each: the client's own CTA is captured from its live page, a block is generated from it and placed in the client's blog template AFTER load (nothing will reveal it),
// and every element of the block must be fully visible and in place at 1440 and 390. Also: the gate itself must refuse a block that is hidden, whatever hid it.
// Run: DATABASE_URL=postgres://test:test@localhost:5432/test node --experimental-test-module-mocks --test <this file>. No database, nothing leaves 127.0.0.1. Skipped when no browser can launch.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { captureTemplateBaseline } from '../../design-agent/protection/capture-baseline.js';
import { runDesignRenderCheck } from './render-check.js';
import { renderComponent } from './component-render.js';

const SENT = 'A representative sentence of real article copy that is long enough to count as a body paragraph and to wrap across several lines in the column. ';
const P = (n = 2) => `<p>${SENT.repeat(n)}</p>`;
const MARK = '<!-- SEOAI:E2E:START --><!-- SEOAI:E2E:END -->';
const BASE = `body{margin:0;font:17px/1.6 Georgia,serif;color:#222;background:#fff}nav.n{padding:14px 24px;background:#222}nav.n a{color:#fff}.wrap{max-width:900px;margin:0 auto;padding:0 24px}
  section.cta{background:#17324d;color:#fff;padding:70px 0;text-align:center}section.cta h2{font-size:38px;margin:0 0 14px;color:#fff}section.cta p{color:#dbe6f0;margin:0 auto 24px;max-width:520px}
  a.btn{display:inline-block;background:#f0b429;color:#111;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:700}
  .post{max-width:640px;margin:0 auto;padding:0 20px}.post h2{font-size:28px}footer{padding:24px}`;
const html = (css, body, script = '') => `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${BASE}${css}</style></head><body><nav class="n"><a href="/">Home</a></nav>${body}<footer><p>Footer</p></footer><script>${script}</script></body></html>`;
const cta = (cls, attrs = '') => `<main><section class="cta"><div class="wrap"><h2 class="${cls}" ${attrs}>Ready to talk it through?</h2><p class="${cls}" ${attrs}>Tell us what you need and we will come back with a clear next step this week.</p><a class="btn ${cls}" ${attrs} href="/contact">Get in touch</a></div></section><div class="wrap">${P()}${P()}</div></main>`;
const blogOf = (css, script) => html(css, `<main><article class="post"><h1>Post</h1>${P()}${P()}<h2>One</h2>${P()}${P()}${MARK}${P()}</article></main>`, script);

// Each mechanism: the CSS that hides, the markup, and the script that reveals (after load, staggered) exactly as such sites do.
const SEQ = (sel, fn) => `window.addEventListener('load',function(){var i=0;document.querySelectorAll('${sel}').forEach(function(e){setTimeout(function(){${fn}},150+i++*120)})});`;
const MECH = {
  'class toggle (.reveal + .in, transform offset)': { css: '.rv{opacity:0;transform:translateY(28px);transition:opacity .5s,transform .5s}.rv.in{opacity:1;transform:none}', cls: 'rv', script: SEQ('.rv', 'e.classList.add("in")') },
  'Tailwind-style opacity-0 swapped for opacity-100': { css: '.op0{opacity:0}.op100{opacity:1}.tr{transition:opacity .6s}', cls: 'op0 tr', script: SEQ('.op0', 'e.classList.remove("op0");e.classList.add("op100")') },
  'visibility hidden then visible': { css: '.vh{visibility:hidden}.vv{visibility:visible}', cls: 'vh', script: SEQ('.vh', 'e.classList.remove("vh");e.classList.add("vv")') },
  'AOS-style data-aos + aos-animate': { css: '[data-aos]{opacity:0;transform:translateY(20px);transition:opacity .7s,transform .7s}[data-aos].aos-animate{opacity:1;transform:none}', cls: '', attrs: 'data-aos="fade-up"', script: SEQ('[data-aos]', 'e.classList.add("aos-animate")') },
  'a script writing inline opacity/transform (GSAP style)': { css: '', cls: 'gs', script: 'window.addEventListener("load",function(){var els=[].slice.call(document.querySelectorAll(".gs"));els.forEach(function(e){e.style.opacity="0";e.style.transform="translateY(30px)"});els.forEach(function(e,i){setTimeout(function(){var t0=performance.now();(function f(t){var k=Math.min(1,(t-t0)/600);e.style.opacity=String(k);e.style.transform="translateY("+(30*(1-k))+"px)";if(k<1)requestAnimationFrame(f);else{e.style.opacity="1";e.style.transform="translate(0px, 0px)"}})(t0)},150+i*120)})});' },
  'a CSS animation still running when the page is read': { css: '@keyframes fi{from{opacity:0;transform:translateY(24px)}to{opacity:1;transform:none}}.fa{animation:fi 9s ease both}', cls: 'fa', script: '' },
};

let server; let base; let canLaunch = true;
const PAGES = {};
for (const [i, m] of Object.entries(Object.values(MECH))) { PAGES[`/m${i}/`] = html(m.css, cta(m.cls, m.attrs || ''), m.script); PAGES[`/m${i}/blog/a`] = blogOf(m.css, m.script); PAGES[`/m${i}/blog/b`] = blogOf(m.css, m.script); }
const launch = () => chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const url = (p) => `${base}${p}`;
before(async () => {
  server = http.createServer((req, res) => { const h = PAGES[req.url.split('?')[0]]; res.writeHead(h ? 200 : 404, { 'content-type': 'text/html' }); res.end(h || 'nope'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  try { const b = await launch(); await b.close(); } catch { canLaunch = false; }
});
after(() => server?.close());

const CTA = { heading: 'Ready to talk it through?', text: 'Tell us what you need and we will come back to you with a clear next step.', linkText: 'Get in touch', linkUrl: '/contact' };
/** Places `blockHtml` into the blog AFTER load (no script will reveal it) at both widths; returns every element of the block that is not fully visible and in place. */
async function hiddenParts(browser, path, blockHtml) {
  const out = {};
  for (const [name, w] of [['desktop', 1440], ['mobile', 390]]) {
    const ctx = await browser.newContext({ viewport: { width: w, height: 900 } }); const page = await ctx.newPage();
    try {
      await page.goto(url(path), { waitUntil: 'load' }); await page.waitForTimeout(1200);
      out[name] = await page.evaluate((h) => {
        const mark = [...document.body.childNodes].length; const holder = document.createElement('div'); holder.id = '__blk'; holder.innerHTML = h;
        const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT); let n = walker.nextNode(); while (n && n.data.trim() !== 'SEOAI:E2E:END') n = walker.nextNode(); n.parentNode.insertBefore(holder, n); void mark;
        return new Promise((resolve) => setTimeout(() => {
          const bad = [];
          for (const e of holder.querySelectorAll('*')) {
            if (/^(style|script)$/i.test(e.tagName)) continue;
            if (!(e.textContent || '').trim() && !/^(a|button)$/i.test(e.tagName)) continue;
            let op = 1; for (let x = e; x && x !== document.body; x = x.parentElement) op *= parseFloat(getComputedStyle(x).opacity);
            const cs = getComputedStyle(e); const r = e.getBoundingClientRect(); const own = [...e.childNodes].some((c) => c.nodeType === 3 && c.data.trim());
            if (!own && e.tagName !== 'A') continue;
            if (op < 0.99 || cs.visibility !== 'visible' || r.width === 0 || r.right > innerWidth + 1) bad.push(`${e.tagName.toLowerCase()}: opacity ${op.toFixed(2)}, visibility ${cs.visibility}, w ${Math.round(r.width)}`);
          }
          resolve(bad);
        }, 1500));
      }, blockHtml);
    } finally { await ctx.close(); }
  }
  return out;
}

describe('transient hidden / offset states are not copied as the client\'s permanent design', () => {
  let browser; before(async () => { if (canLaunch) browser = await launch(); }); after(() => browser?.close());
  Object.entries(MECH).forEach(([label, m], i) => {
    test(label, async (t) => {
      if (!canLaunch) return t.skip('no browser');
      const cap = await captureTemplateBaseline({ urls: [url(`/m${i}/`)], launchBrowserFn: launch, navTimeoutMs: 20000 });
      const c = cap.components?.cta;
      // Honest outcomes only: a verified native CTA, or a stated reason. Never "verified" with a hidden copy.
      assert.ok(c, `no CTA record: ${JSON.stringify(cap.error)}`);
      t.diagnostic(`${label}: ${c.status}${c.reason ? ` (${c.reason})` : ''}`);
      if (c.status !== 'verified') { assert.ok(c.reason, `${c.status} without a reason`); return; }
      const out = renderComponent('cta', c, CTA); assert.ok(out.ok, out.reason);
      assert.doesNotMatch(out.html, /opacity:\s*0?\.\d|opacity:\s*0[;" ]/, 'no partial / zero opacity written as design');
      assert.doesNotMatch(out.html, /data-aos|data-reveal/, 'no reveal hook is carried');
      const bad = await hiddenParts(browser, `/m${i}/blog/b`, out.html);
      assert.deepEqual(bad, { desktop: [], mobile: [] }, `parts of the copy are hidden or offset: ${JSON.stringify(bad)}`);
    });
  });
});

describe('the gate itself refuses a hidden block, whatever hid it', () => {
  test('a block that is hidden by the destination\'s own CSS is reported as a deviation, not passed', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const cap = await captureTemplateBaseline({ urls: ['/m0/blog/a', '/m0/blog/b'].map(url), launchBrowserFn: launch, navTimeoutMs: 20000 });
    const row = { status: 'ready', tokens: cap.tokens, patterns: cap.patterns, vocabulary: cap.vocabulary, sample_urls: cap.sampleUrls, captured_at: new Date().toISOString(), components: cap.components };
    const hidden = '<section class="rv" style="padding:40px"><h2 class="rv">Hidden heading</h2><p class="rv">This copy is hidden by the page\'s own reveal CSS and nothing will ever reveal it.</p></section>';
    const r = await runDesignRenderCheck({ pageUrl: url('/m0/blog/b'), html: hidden, mode: 'marker', marker: 'E2E', baseline: row, launchBrowserFn: launch });
    const found = [...(r.deviations || []), ...(r.outside || []), ...(r.heading || []), ...(r.overflow || [])];
    assert.ok(r.status !== 'ok' || found.length > 0, `an invisible block passed the gate: ${JSON.stringify({ status: r.status, found })}`);
  });
});
