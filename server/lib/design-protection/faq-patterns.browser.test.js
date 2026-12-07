// Which FAQ / accordion patterns a new client might use, and what the pipeline does with each: a native copy that REALLY works (answer hidden, opens on click, closes), or an honest
// fallback to the standard accordion built from the client's own tokens. Never a "native" copy that looks right and does not open. Each pattern is a client's library page; the copy is
// generated through the production path and placed in the client's blog template after load. Run: DATABASE_URL=postgres://test:test@localhost:5432/test node --experimental-test-module-mocks --test <file>
// No database, nothing leaves 127.0.0.1. Skipped when no browser can launch.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { captureTemplateBaseline } from '../../design-agent/protection/capture-baseline.js';
import { buildMergeValues } from '../../implementers/lib/marker-merge.js';

process.env.DESIGN_NATIVE_STRICT = 'on';
const SENT = 'A representative sentence of real article copy that is long enough to count as a body paragraph and to wrap across several lines in the column. ';
const P = (n = 2) => `<p>${SENT.repeat(n)}</p>`;
const MARK = '<!-- SEOAI:E2E:START --><!-- SEOAI:E2E:END -->';
const QA = [['How early should I book?', 'Most customers book two to three weeks ahead and we hold the date once confirmed.'], ['Do you bring materials?', 'Yes. Boxes, tape and blankets come with every crew and are included.'], ['What if the date changes?', 'Tell us two days before and we move the booking at no charge.']];
const BASE = `body{margin:0;font:17px/1.6 Georgia,serif;color:#222;background:#fff}nav.n{padding:14px 24px;background:#222}nav.n a{color:#fff}.wrap{max-width:760px;margin:0 auto;padding:0 24px}h2{font-size:30px;margin:0 0 16px}
  .q{border-bottom:1px solid #ccc;padding:12px 0}.q .t{font-size:19px;font-weight:600;color:#14301f;cursor:pointer}.q .a{color:#456;padding-top:8px}.post{max-width:640px;margin:0 auto;padding:0 20px}footer{padding:24px}`;
const page = (css, body, script = '') => `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${BASE}${css}</style></head><body><nav class="n"><a href="/">Home</a></nav>${body}<footer><p>Footer</p></footer><script>${script}</script></body></html>`;
const blog = (css, script) => page(css, `<main><article class="post"><h1>Post</h1>${P()}${P()}<h2>One</h2>${P()}${P()}${MARK}${P()}</article></main>`, script);
const lib = (inner) => `<main><div class="wrap"><h1>Harbor</h1>${P(1)}<section id="faq"><h2>Frequently asked questions</h2>${inner}</section></div></main>`;

const TOGGLE = 'document.addEventListener("click",function(e){var b=e.target.closest("[data-tg]");if(!b)return;var p=document.getElementById(b.getAttribute("data-tg"));var open=b.getAttribute("aria-expanded")==="true";b.setAttribute("aria-expanded",open?"false":"true");if(p.hasAttribute("hidden")||!open)p.toggleAttribute("hidden",open)});';
const PATTERNS = {
  'static details/summary': { expect: 'native', css: '', html: QA.map(([q, a]) => `<details class="q"><summary class="t">${q}</summary><div class="a"><p>${a}</p></div></details>`).join('') },
  'exclusive details (name=)': { expect: 'native', css: '', html: QA.map(([q, a]) => `<details class="q" name="faq"><summary class="t">${q}</summary><div class="a"><p>${a}</p></div></details>`).join('') },
  'aria-expanded button + hidden attribute, behaviour bound to ids by the site\'s own script': { expect: 'standard', status: 'failed-verification', css: '.a[hidden]{display:none}', script: TOGGLE, html: QA.map(([q, a], i) => `<div class="q"><h3><button class="t" style="all:unset;cursor:pointer;font-weight:600" aria-expanded="false" data-tg="p${i}">${q}</button></h3><div class="a" id="p${i}" hidden><p>${a}</p></div></div>`).join('') },
  'aria-expanded button + class toggle, behaviour bound to data-bs-target (Bootstrap style)': { expect: 'standard', status: 'failed-verification', css: '.collapse:not(.show){display:none}', script: 'document.addEventListener("click",function(e){var b=e.target.closest(".accordion-button");if(!b)return;var p=document.querySelector(b.getAttribute("data-bs-target"));var open=p.classList.contains("show");p.classList.toggle("show",!open);b.classList.toggle("collapsed",open);b.setAttribute("aria-expanded",open?"false":"true")});', html: QA.map(([q, a], i) => `<div class="q accordion-item"><h3><button class="accordion-button collapsed t" style="all:unset;cursor:pointer;font-weight:600" type="button" data-bs-toggle="collapse" data-bs-target="#c${i}" aria-expanded="false" aria-controls="c${i}">${q}</button></h3><div id="c${i}" class="accordion-collapse collapse"><div class="a"><p>${a}</p></div></div></div>`).join('') },
  'aria-expanded buttons with their own listeners, items directly in the section (React / jQuery style)': { expect: 'native', status: 'verified', css: '.q .a{display:none}.q h3:has(button[aria-expanded=true]) + .a{display:block}', script: 'document.querySelectorAll(".q button").forEach(function(b){b.addEventListener("click",function(){b.setAttribute("aria-expanded",b.getAttribute("aria-expanded")==="true"?"false":"true")})});', html: QA.map(([q, a]) => `<div class="q"><h3><button class="t" style="all:unset;cursor:pointer;font-weight:600" aria-expanded="false">${q}</button></h3><div class="a"><p>${a}</p></div></div>`).join('') },
  'questions without a question mark (aria-expanded)': { css: '.a[hidden]{display:none}', script: TOGGLE, html: [['Booking and scheduling', QA[0][1]], ['Packing materials', QA[1][1]], ['Changing your date', QA[2][1]]].map(([q, a], i) => `<div class="q"><h3><button class="t" style="all:unset;cursor:pointer;font-weight:600" aria-expanded="false" data-tg="p${i}">${q}</button></h3><div class="a" id="p${i}" hidden><p>${a}</p></div></div>`).join('') },
  'CSS-only checkbox accordion': { css: '.cb{display:none}.cb~.a{display:none}.cb:checked~.a{display:block}label.t{display:block}', html: QA.map(([q, a], i) => `<div class="q"><input class="cb" type="checkbox" id="k${i}"><label class="t" for="k${i}">${q}</label><div class="a"><p>${a}</p></div></div>`).join('') },
  'always-open Q&A list (dl, no interaction)': { css: '', html: `<dl>${QA.map(([q, a]) => `<dt class="t">${q}</dt><dd class="a">${a}</dd>`).join('')}</dl>` },
};

let server; let base; let canLaunch = true; const PAGES = {};
Object.values(PATTERNS).forEach((p, i) => { PAGES[`/p${i}/`] = page(p.css, lib(p.html), p.script || ''); PAGES[`/p${i}/blog/a`] = blog(p.css, p.script || ''); PAGES[`/p${i}/blog/b`] = blog(p.css, p.script || ''); });
const launch = () => chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const url = (p) => `${base}${p}`;
before(async () => {
  server = http.createServer((req, res) => { const h = PAGES[req.url.split('?')[0]]; res.writeHead(h ? 200 : 404, { 'content-type': 'text/html' }); res.end(h || 'nope'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  try { const b = await launch(); await b.close(); } catch { canLaunch = false; }
});
after(() => server?.close());

const DRAFT = { items: [{ question: 'How long does a typical job take?', answer: 'Most jobs are scoped within a week and we confirm the timeline in writing before work starts.' }, { question: 'Can we change the plan later?', answer: 'Yes. We review progress together and adjust whenever your priorities change.' }] };
/** In the destination, after load: is the first answer hidden, does clicking its question show it, and does a second click hide it again? */
async function behaves(browser, path, blockHtml) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } }); const page = await ctx.newPage();
  try {
    await page.goto(url(path), { waitUntil: 'load' }); await page.waitForTimeout(800);
    return await page.evaluate(async (h) => {
      const holder = document.createElement('div'); holder.id = '__blk'; holder.innerHTML = h;
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT); let n = w.nextNode(); while (n && n.data.trim() !== 'SEOAI:E2E:END') n = w.nextNode(); n.parentNode.insertBefore(holder, n);
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const trig = holder.querySelector('summary, [aria-expanded]'); if (!trig) return { interactive: false, items: 0 };
      const ansText = "Most jobs are scoped within a week"; const shown = () => { const el = [...holder.querySelectorAll('p, div, dd')].find((e) => e.children.length === 0 && (e.textContent || '').includes(ansText)); return Boolean(el) && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && el.offsetHeight > 0; };
      const before = shown(); trig.click(); await wait(900); const opened = shown(); trig.click(); await wait(900); const closed = !shown();
      return { interactive: true, before, opened, closed };
    }, blockHtml).catch((e) => ({ error: e.message }));
  } finally { await ctx.close(); }
}

describe('FAQ / accordion patterns: a working native copy, or an honest standard one', () => {
  let browser; before(async () => { if (canLaunch) browser = await launch(); }); after(() => browser?.close());
  Object.entries(PATTERNS).forEach(([label, pat], i) => {
    test(label, async (t) => {
      if (!canLaunch) return t.skip('no browser');
      const cap = await captureTemplateBaseline({ urls: [url(`/p${i}/`)], launchBrowserFn: launch, navTimeoutMs: 20000 });
      const c = cap.components?.faq; assert.ok(c, `no faq record: ${cap.error}`);
      const rec = c.status === 'verified' ? c : null;
      t.diagnostic(`${label}: ${c.status}${c.reason ? ` (${c.reason})` : ''}`);
      if (!rec) assert.ok(c.reason, 'not verified, and no reason given');
      if (pat.status) assert.equal(c.status, pat.status, `record: ${c.status} ${c.reason || ''}`);
      const tokens = { desktop: cap.tokens?.desktop, mobile: cap.tokens?.mobile };
      const b = buildMergeValues('faq', DRAFT, 'visible', {}, null, { pageHtml: '<p>none</p>', storedComponents: rec ? { faq: rec } : {}, designTokens: tokens });
      assert.ok(b.ok, `generation refused: ${b.error}`);
      const r = await behaves(browser, `/p${i}/blog/b`, b.values.faq);
      t.diagnostic(`${label}: origin=${b.componentOrigin || 'n/a'} behaviour=${JSON.stringify(r)}`);
      assert.ok(!r.error, r.error);
      assert.equal(b.componentOrigin === 'native' ? 'native' : 'standard', pat.expect || 'standard', `expected ${pat.expect || 'standard'} for this pattern (record: ${c.status}${c.reason ? ` ${c.reason}` : ''})`);
      assert.equal(r.interactive, true, 'the generated FAQ has no working trigger');
      assert.deepEqual([r.before, r.opened, r.closed], [false, true, true], `answer must start hidden, open on click, close again: ${JSON.stringify(r)}`);
    });
  });
});
