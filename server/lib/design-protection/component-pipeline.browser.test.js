// INTEGRATION TEST of the whole component pipeline in a REAL browser, at 1440 and 390 px, on fixture "client sites" served from 127.0.0.1 (nothing leaves the machine):
//   discover (site library + template)  ->  design capture  ->  resolve (own, else library, else standard)  ->  generate  ->  render in the DESTINATION template  ->  gate  ->  repair.
// One fixture client (DARK) keeps its CTA and cards on a dark-theme home / about, and publishes a light blog template with its OWN conflicting CSS. A second client (PLAIN) shows no
// component at all. The tests pin the shared rules behind the six flagged real-site cases, not any client's output. Skipped (not failed) when no browser can launch.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { captureTemplateBaseline } from '../../design-agent/protection/capture-baseline.js';
import { runDesignRenderCheck } from './render-check.js';
import { renderComponent } from './component-render.js';
import { standardComponent } from './standard-component.js';
import { resolveComponents } from './store.js';
import { protectVisibleChange } from './protect.js';
import { buildMergeValues } from '../../implementers/lib/marker-merge.js';

const SENT = 'A representative sentence of real article copy that is long enough to count as a body paragraph and to wrap across several lines in the column. ';
const P = (n = 2) => `<p>${SENT.repeat(n)}</p>`;
const MARK = '<!-- SEOAI:E2E:START --><!-- SEOAI:E2E:END -->';
const shell = (cls, css, body) => `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${css}</style></head><body class="${cls}">
  <nav class="site-nav"><a href="/">Home</a><a href="/blog/a">Blog</a></nav>${body}<footer class="site-foot"><p>Footer text</p></footer></body></html>`;

// ---- DARK: a dark-theme marketing site and a light blog (the MOBILISE shape). Its CTA is white text on the PAGE's dark background; its cards are a 4-column grid.
const DARK_CSS = `body{margin:0;font:18px/1.6 'Helvetica Neue',Arial,sans-serif}body.theme-dark{background:#0d0d0d;color:#fff}.wrap{max-width:1160px;margin:0 auto;padding:0 24px}
  nav.site-nav{padding:14px 24px;display:flex;gap:16px}nav.site-nav a{color:inherit}
  section.final-cta{padding:90px 0;text-align:center}section.final-cta h2{font-size:48px;line-height:1.1;margin:0 0 16px;color:#fff;font-weight:800}section.final-cta p{font-size:18px;color:#ddd;margin:0 auto 28px;max-width:560px}
  section.final-cta a.btn{display:inline-block;background:#e0a800;color:#111;padding:14px 30px;border-radius:999px;text-decoration:none;font-weight:700}
  section.guides{padding:60px 0}section.guides h2{font-size:34px;margin:0 0 24px;color:#fff}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:24px}
  a.tile{display:block;border:1px solid #333;border-radius:10px;padding:20px;color:#fff;text-decoration:none;background:#161616}a.tile h3{font-size:20px;margin:0 0 8px;color:#fff}a.tile p{font-size:14px;margin:0;color:#aaa;line-height:1.5}
  @media(max-width:700px){.grid{grid-template-columns:1fr}section.final-cta h2{font-size:30px}section.guides h2{font-size:26px}}
  footer.site-foot{background:#111;padding:24px}`;
const tiles = ['Alpha', 'Beta', 'Gamma', 'Delta'].map((n) => `<a class="tile" href="/g/${n.toLowerCase()}"><h3>${n} guide to better results</h3><p>A description of the ${n} guide that is long enough to wrap onto a second line inside the tile.</p></a>`).join('');
const darkHome = shell('theme-dark', DARK_CSS, `<main><div class="wrap"><section class="final-cta"><h2>Ready when you are</h2><p>Tell us what you need and we will come back with a clear next step this week.</p><a class="btn" href="/contact">Start a project</a></section></div></main>`);
const darkAbout = shell('theme-dark', DARK_CSS, `<main><div class="wrap"><section class="guides"><h2>Our guides</h2><div class="grid">${tiles}</div></section></div></main>`);
// the blog: light, a 640px column, and its OWN rules that reach into anything placed in it
const BLOG_CSS = `body{margin:0;font:17px/1.7 Georgia,serif;background:#fff;color:#222}nav.site-nav{background:#222;padding:14px 24px;display:flex;gap:16px}nav.site-nav a{color:#fff}.post{max-width:640px;margin:0 auto;padding:0 20px}
  .post p{font-size:17px;line-height:1.7;margin:0 0 18px}.post h2{font-size:28px;margin:30px 0 12px;line-height:1.25}.post a{color:#b00020;text-decoration:underline}
  .post section{border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.25)}.post div{background:#f3f1ec}
  footer.site-foot{background:#eee;padding:24px;margin-top:40px}@media(max-width:600px){.post{padding:0 16px}.post h2{font-size:22px}}`;
const blogBody = (n) => `<main><article class="post"><h1>Post ${n}</h1>${P()}${P()}<h2>One</h2>${P()}${P()}${MARK}${P()}</article></main>`;
const blogPage = (n) => shell('theme-light', BLOG_CSS, blogBody(n));
// a second light template whose rule BEATS the layer's specificity with !important on headings and links (the repair loop's case)
const HARD_CSS = `${BLOG_CSS}.post h2, .post h3{font-size:30px !important;color:#222 !important}`;
const hardPage = (n) => shell('theme-light', HARD_CSS, blogBody(n));
// a page whose component reads only on a PICTURE behind it: not carriable
const photoPage = shell('theme-photo', `${DARK_CSS}body.theme-photo{background:#fff;color:#fff}section.final-cta{background:#444 url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='%23224'/></svg>") repeat}`,
  `<main><div class="wrap"><section class="final-cta"><h2>Ready when you are</h2><p>Tell us what you need and we will come back with a clear next step this week.</p><a class="btn" href="/contact">Start a project</a></section></div></main>`);
// a CTA whose OWN root carries the gradient (Zennly): that paint travels in the style layer, and no band of ancestors (html, body, main) may be wrapped around it
const gradPage = shell('theme-light', `${DARK_CSS}body.theme-light{background:#fafaf9;color:#30302d}section.final-cta{background:linear-gradient(#cf8e95,#d99a8c)}`, `<main><div class="wrap"><section class="final-cta"><h2>Ready when you are</h2><p>Tell us what you need and we will come back with a clear next step this week.</p><a class="btn" href="/contact">Start a project</a></section></div></main>`);
// ---- PLAIN: shows no component at all; its own look is Verdana / teal
const PLAIN_CSS = `body{font:16px/1.5 Verdana,sans-serif;margin:0;color:#10302f}.post{max-width:700px;margin:0 auto;padding:0 24px}.post p{margin:0 0 16px}.post h2{font-size:26px;margin:30px 0 12px}.post a{color:#0b6e68}footer.site-foot{padding:24px}`;
const plainPage = shell('', PLAIN_CSS, `<main><article class="post"><h1>Plain</h1>${P()}${P()}<h2>One</h2>${P()}${P()}${MARK}${P()}</article></main>`);

const PAGES = { '/': darkHome, '/about': darkAbout, '/blog/a': blogPage('a'), '/blog/b': blogPage('b'), '/hard/a': hardPage('a'), '/hard/b': hardPage('b'), '/photo': photoPage, '/grad': gradPage, '/plain/a': plainPage, '/plain/b': plainPage };
let server; let base; let canLaunch = true;
const launch = () => chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const url = (p) => `${base}${p}`;
before(async () => {
  server = http.createServer((req, res) => { const html = PAGES[req.url.split('?')[0]]; res.writeHead(html ? 200 : 404, { 'content-type': 'text/html' }); res.end(html || 'nope'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  try { const b = await launch(); await b.close(); } catch { canLaunch = false; }
});
after(() => server?.close());

const cache = {};
const capture = async (name, paths) => { if (!cache[name]) cache[name] = await captureTemplateBaseline({ urls: paths.map(url), launchBrowserFn: launch, navTimeoutMs: 20000 }); return cache[name]; };
const library = () => capture('library', ['/', '/about']);
const blog = () => capture('blog', ['/blog/a', '/blog/b']);
const hard = () => capture('hard', ['/hard/a', '/hard/b']);
const plain = () => capture('plain', ['/plain/a', '/plain/b']);
const tokensOf = (b) => ({ desktop: b.tokens.desktop, mobile: b.tokens.mobile });
const asRow = (b) => ({ status: 'ready', tokens: b.tokens, patterns: b.patterns, vocabulary: b.vocabulary, sample_urls: b.sampleUrls, captured_at: new Date().toISOString(), components: b.components });
/** The stored components of the library and the template, read back through the production resolver (an in-memory stand-in for the two rows). */
const resolve = async (tpl, kinds) => {
  const lib = await library();
  const rows = { 'tpl': { components: tpl.components }, 'site:library': { components: lib.components } };
  const query = async (_sql, [, key]) => ({ rows: key === 'site:library' ? [rows['site:library']] : [rows.tpl] });
  return resolveComponents(1, 'page:/x', kinds, { query });
};
const gate = (path, html, native = null, tpl = blog) => tpl().then(async (b) => runDesignRenderCheck({ pageUrl: url(path), html, mode: 'marker', marker: 'E2E', baseline: { ...asRow(b), ...(native?.ownStyle ? { nativeOwnStyle: native.ownStyle } : {}) }, launchBrowserFn: launch }));
const flat = (r) => [...r.deviations, ...r.outside, ...r.heading, ...r.overflow].map((d) => `${d.viewport?.[0] || ''}:${d.kind}:${d.expected}->${d.actual}`);
const CTA = { heading: 'Ready to talk it through?', text: 'Tell us what you need and we will come back to you with a clear next step.', linkText: 'Get in touch', linkUrl: '/contact' };
const CARDS = { suggestions: [['alpha', 'Alpha guide'], ['beta', 'Beta guide'], ['gamma', 'Gamma guide']].map(([s, t]) => ({ targetUrl: `/${s}`, anchorText: t, meta: { title: t, description: 'A short description long enough to wrap onto a second line in the card.' } })), heading: 'Related guides' };

describe('discovery: the client\'s components are found across its site, not only on the page being edited', () => {
  test('the blog template shows neither a CTA nor cards; the home and about pages do, and both are verified at 1440 and 390', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const b = await blog(); const l = await library();
    for (const k of ['cta', 'cards']) assert.notEqual(b.components[k].status, 'verified', `the blog shows no ${k}`);
    for (const k of ['cta', 'cards']) { const c = l.components[k]; assert.equal(c.status, 'verified', `${k}: ${c.reason}`); assert.ok(c.verified.desktop.ok && c.verified.mobile.ok, `${k} at both widths`); }
  });
  test('resolution hands the blog the library\'s verified components, marked as such, and says why anything is missing', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const r = await resolve(await blog(), ['cta', 'cards', 'table']);
    assert.equal(r.components.cta.fromLibrary, true); assert.equal(r.components.cards.fromLibrary, true);
    assert.equal(r.components.table, undefined); assert.ok(r.reasons.table.reason);
  });
  test('a component that reads only on a picture behind it is refused with the reason, never recorded as verified', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const c = (await capture('photo', ['/photo'])).components.cta;
    assert.equal(c.status, 'failed-verification'); assert.match(c.reason, /not portable/);
  });
});

describe('band: only a REAL backdrop behind the component is carried', () => {
  test('a gradient on the component\'s own root is not wrapped in its ancestors (no html/body/main classes in the output)', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const c = (await capture('grad', ['/grad'])).components.cta;
    assert.equal(c.status, 'verified', c.reason);
    assert.ok(!c.band || (c.band.mids || []).length === 0, JSON.stringify(c.band));
    const html = renderComponent('cta', c, CTA).html; assert.doesNotMatch(html, /theme-light|lenis|<body|<html/);
  });
});

describe('native component placed in a different template: its design survives the destination\'s own CSS, at both widths', () => {
  test('the CTA keeps its dark band (page-theme backdrop carried), its pill button, and the destination\'s radius / shadow / background rules do not reach it', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const rec = (await resolve(await blog(), ['cta'])).components.cta;
    assert.equal(rec.band?.bg, 'rgb(13, 13, 13)', 'the backdrop that made white text readable travels with the component');
    const out = renderComponent('cta', rec, CTA); assert.ok(out.ok, out.reason);
    const r = await gate('/blog/b', out.html, rec);
    assert.equal(r.status, 'ok'); assert.deepEqual(flat(r), [], `no deviation at either width: ${JSON.stringify(flat(r))}`);
    assert.deepEqual(Object.keys(r.evidence.viewports).sort(), ['desktop', 'mobile']);
  });
  test('cards: a 4-column grid becomes as many columns as the destination\'s narrow column can hold, never squeezed text', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const rec = (await resolve(await blog(), ['cards'])).components.cards;
    const built = buildMergeValues('internal-links', CARDS, 'visible', {}, null, { storedComponents: { cards: rec }, designTokens: tokensOf(await blog()) });
    assert.ok(built.ok, built.error); assert.equal(built.componentOrigin, 'native');
    const r = await gate('/blog/b', built.values.links, rec);
    assert.deepEqual(flat(r).filter((d) => /squeezed|overflow/.test(d)), [], JSON.stringify(flat(r)));
  });
});

describe('a destination rule that outranks the layer is diagnosed and corrected from the native evidence, by the production repair loop', () => {
  const store = (b) => ({ getBaseline: async () => asRow(b), requestBaseline: async () => {}, recordProtectionDecision: async () => true, findSitePatterns: async () => [] });
  test('!important heading rules on the destination: the first gate run flags it; the repair re-states only the deviated properties; the same gate then passes', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const h = await hard(); const lib = await library();
    const rec = { ...lib.components.cta, fromLibrary: true };
    const html = renderComponent('cta', rec, CTA).html;
    const raw = await gate('/hard/b', html, rec, hard);
    assert.ok(flat(raw).some((d) => /heading-scale|text-color/.test(d)), `the destination must visibly override the native heading: ${JSON.stringify(flat(raw))}`);
    const res = await protectVisibleChange({ site: { id: 1 }, mode: 'enforce', change: { generatorId: 'cta', pageUrl: url('/hard/b'), marker: 'E2E', html, componentOrigin: 'native', nativeComponent: { kind: 'cta', ownStyle: rec.ownStyle } },
      deps: { store: store(h), quarantine: async () => {}, renderCheck: (a) => runDesignRenderCheck({ ...a, launchBrowserFn: launch }) } });
    assert.equal(res.verdict, 'pass', JSON.stringify(res.reasons)); assert.equal(res.repaired, true);
    const attempt = res.evidence.repair.attempts[0];
    assert.ok(attempt.repairs.includes('reassertNativeStyle')); assert.ok(!attempt.repairs.includes('adoptSiteClasses'), 'a native block is never rewritten into the template\'s classes');
    assert.match(res.html, /!important/); assert.doesNotMatch(res.html, /(border-radius|box-shadow|padding-[a-z]+|margin-[a-z]+):[^;}]*!important/, 'only what the deviations are about is frozen: shape, shadow and spacing stay overridable by the component\'s own state rules');
  });
});

describe('no native component: the standard one is built from THIS client\'s own measured design, and nothing else', () => {
  test('PLAIN gets Verdana / teal for every kind, never DARK\'s Helvetica / dark theme, and each kind passes the unchanged gate at both widths', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const p = await plain(); const d = await blog();
    for (const kind of ['faq', 'cards', 'related-links', 'table', 'cta', 'content-section']) assert.notEqual(p.components[kind].status, 'verified', `PLAIN shows no ${kind}`);
    const own = JSON.stringify(standardComponent('cta', tokensOf(p))); assert.match(own, /verdana/i); assert.doesNotMatch(own, /helvetica|georgia|13, 13, 13/i);
    const out = renderComponent('cta', standardComponent('cta', tokensOf(p)), CTA); assert.ok(out.ok);
    const r = await runDesignRenderCheck({ pageUrl: url('/plain/b'), html: out.html, mode: 'marker', marker: 'E2E', baseline: asRow(p), launchBrowserFn: launch });
    assert.deepEqual(flat(r), [], JSON.stringify(flat(r)));
    assert.notEqual(JSON.stringify(standardComponent('cta', tokensOf(d))), own, 'two clients never share a look');
  });
});
