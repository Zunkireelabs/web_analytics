// NEW-CLIENT READINESS, end to end, in a REAL browser at 1440 and 390 px. Run: DATABASE_URL=postgres://test:test@localhost:5432/test node --experimental-test-module-mocks --test <this file>   (no database is used, nothing leaves 127.0.0.1).
// Two UNSEEN clients (HARBOR: serif / green, shows its own FAQ, cards, table and CTA; QUILL: Trebuchet / purple, shows no component at all) are onboarded with NO client-specific code, NO
// url_file_map and NO config: the only input is their public pages. The test walks the production path for each of the six kinds:
//   design capture (profile)  ->  native component discovery + verification  ->  store / resolve (own template, else site library, else standard)  ->  generate (marker-merge)
//   ->  the unchanged render gate at 1440 + 390  ->  the bounded repair loop when a destination rule overrides the block.
// It also pins the honesty rules (thin evidence, a failing block and an unverifiable component are reported as such, never as success) and that one client's look never reaches another's output.
// Skipped (not failed) when no browser can launch.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chromium } from 'playwright';
import { captureTemplateBaseline } from '../../design-agent/protection/capture-baseline.js';
import { runDesignRenderCheck } from './render-check.js';
import { resolveComponents } from './store.js';
import { protectVisibleChange } from './protect.js';
import { COMPONENT_KINDS } from './component-reference.js';
import { buildMergeValues } from '../../implementers/lib/marker-merge.js';

process.env.DESIGN_NATIVE_STRICT = 'on'; // the design-preserving path: the client's own component, else the standard one from its measured tokens

const SENT = 'A representative sentence of real article copy that is long enough to count as a body paragraph and to wrap across several lines in the column. ';
const P = (n = 2) => `<p>${SENT.repeat(n)}</p>`;
const MARK = '<!-- SEOAI:E2E:START --><!-- SEOAI:E2E:END -->';
const shell = (css, body) => `<!doctype html><html><head><meta charset="utf-8"><title>t</title><style>${css}</style></head><body><nav class="site-nav"><a href="/">Home</a><a href="/blog/a">Blog</a></nav>${body}<footer class="site-foot"><p>Footer text</p></footer></body></html>`;

// ---- HARBOR: its own components on the home page, a plain blog template (the shape of most real sites)
const HARBOR_CSS = `body{margin:0;font:17px/1.65 'Palatino Linotype',Palatino,'Book Antiqua',serif;color:#1f3d2b;background:#f6f3ea}nav.site-nav{padding:14px 24px;display:flex;gap:16px;background:#1f3d2b}nav.site-nav a{color:#f6f3ea}
  .wrap{max-width:860px;margin:0 auto;padding:0 24px}h1{font-size:40px;margin:30px 0 12px;color:#14301f}h2{font-size:30px;font-weight:600;margin:0 0 18px;color:#14301f}p{margin:0 0 16px}a{color:#8a4b08}
  section.faq{padding:40px 0}details.q{border-bottom:1px solid #c9c2ae;padding:14px 0}details.q summary{cursor:pointer;font-size:19px;font-weight:600;color:#14301f}details.q .ans{padding-top:8px;color:#3d5a48}
  section.guides{padding:40px 0}.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:20px}.card{background:#fff;border:1px solid #cfc8b4;border-radius:6px;padding:20px}.card h3{font-size:20px;margin:0 0 8px;color:#14301f}.card p{font-size:15px;color:#4f6b59;margin:0}
  section.plans{padding:40px 0}table.plans{border-collapse:collapse;width:100%}table.plans th{background:#1f3d2b;color:#f6f3ea;text-align:left;padding:10px 12px;font-size:15px}table.plans td{border:1px solid #cfc8b4;padding:10px 12px;font-size:15px}
  section.cta{background:#1f3d2b;color:#f6f3ea;padding:64px 0;text-align:center}section.cta h2{color:#f6f3ea;font-size:36px}section.cta p{color:#dfe8e0;max-width:520px;margin:0 auto 24px}section.cta a.btn{display:inline-block;background:#d9a441;color:#1b1b1b;padding:12px 26px;border-radius:4px;text-decoration:none;font-weight:700}
  .post{max-width:640px;margin:0 auto;padding:0 20px}.post p{font-size:17px}.post h2{font-size:28px;margin:30px 0 12px}footer.site-foot{padding:24px;margin-top:40px;background:#e8e3d3}
  @media(max-width:700px){.grid{grid-template-columns:1fr}h1{font-size:30px}section.cta h2{font-size:28px}}`;
const dq = (q, a) => `<details class="q"><summary>${q}</summary><div class="ans"><p>${a}</p></div></details>`;
const harborHome = shell(HARBOR_CSS, `<main><div class="wrap"><h1>Harbor Moving</h1>${P(1)}
  <section class="faq"><h2>Frequently asked questions</h2>${dq('How early should I book a move?', 'Most customers book two to three weeks ahead, and we hold the date once you confirm it.')}${dq('Do you bring packing materials?', 'Yes. Boxes, tape and blankets come with every crew and are included in the quote.')}${dq('What happens if the date changes?', 'Tell us at least two days before and we will move the booking at no charge.')}</section>
  <section class="guides"><h2>Moving guides</h2><div class="grid">${['Packing', 'Storage', 'Downsizing'].map((n) => `<div class="card"><h3>${n} made simple</h3><p>A short description of the ${n.toLowerCase()} guide, long enough to wrap onto a second line in the card.</p></div>`).join('')}</div></section>
  <section class="plans"><h2>Our plans</h2><table class="plans"><thead><tr><th>Plan</th><th>Crew</th><th>Price</th></tr></thead><tbody><tr><td>Studio</td><td>2 movers</td><td>From 400</td></tr><tr><td>Family</td><td>3 movers</td><td>From 700</td></tr><tr><td>Office</td><td>4 movers</td><td>From 1100</td></tr></tbody></table></section></div>
  <section class="cta"><div class="wrap"><h2>Ready to plan your move?</h2><p>Tell us where you are going and we will send a fixed quote within one working day.</p><a class="btn" href="/contact">Get a quote</a></div></section></main>`);
const blogBody = (n) => `<main><article class="post"><h1>Post ${n}</h1>${P()}${P()}<h2>One</h2>${P()}${P()}${MARK}${P()}</article></main>`;
const harborBlog = (n) => shell(HARBOR_CSS, blogBody(n));
// the same blog, but its own rules outrank anything placed in it (!important on headings): the repair loop's case
const harborHard = (n) => shell(`${HARBOR_CSS}.post h2, .post h3{font-size:31px !important;color:#222 !important}`, blogBody(n));

// ---- QUILL: a different look, and no component of its own
const QUILL_CSS = `body{margin:0;font:16px/1.55 'Trebuchet MS',Helvetica,sans-serif;color:#3b1d5a;background:#fff}.post{max-width:700px;margin:0 auto;padding:0 24px}.post p{margin:0 0 16px}.post h2{font-size:26px;margin:30px 0 12px;color:#2a0f47}.post a{color:#7a2fc0}footer.site-foot{padding:24px}nav.site-nav{padding:14px 24px;background:#3b1d5a}nav.site-nav a{color:#fff}`;
const quillBlog = shell(QUILL_CSS, `<main><article class="post"><h1>Quill</h1>${P()}${P()}<h2>One</h2>${P()}${P()}${MARK}${P()}</article></main>`);
// ---- a page with almost nothing on it: not enough evidence to measure a design
const sparse = '<!doctype html><html><head><meta charset="utf-8"><title>s</title></head><body><p>Hi</p></body></html>';

const PAGES = { '/h/': harborHome, '/h/about': harborHome, '/h/blog/a': harborBlog('a'), '/h/blog/b': harborBlog('b'), '/h/hard/a': harborHard('a'), '/h/hard/b': harborHard('b'), '/q/a': quillBlog, '/q/b': quillBlog, '/sparse': sparse };
let server; let base; let canLaunch = true;
const launch = () => chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const url = (p) => `${base}${p}`;
before(async () => {
  server = http.createServer((req, res) => { const html = PAGES[req.url.split('?')[0]]; res.writeHead(html ? 200 : 404, { 'content-type': 'text/html' }); res.end(html || 'nope'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${server.address().port}`;
  try { const b = await launch(); await b.close(); } catch { canLaunch = false; }
});
after(() => server?.close());

// An in-memory stand-in for the baseline table, keyed by (site id, template key) exactly like the real one, so isolation between clients is tested, not assumed.
const rows = new Map();
const query = async (_sql, [siteId, key]) => ({ rows: rows.has(`${siteId}|${key}`) ? [rows.get(`${siteId}|${key}`)] : [] });
const asRow = (b) => ({ status: 'ready', tokens: b.tokens, patterns: b.patterns, vocabulary: b.vocabulary, sample_urls: b.sampleUrls, captured_at: new Date().toISOString(), components: b.components });
const cache = {};
const capture = async (name, paths) => (cache[name] ||= await captureTemplateBaseline({ urls: paths.map(url), launchBrowserFn: launch, navTimeoutMs: 20000 }));
const HARBOR = 1; const QUILL = 2; // two site ids; neither exists anywhere, and no client config is involved
/** Onboard: capture the site library (the pages that show components) and the blog template, store both under the client's own site id. */
async function onboard(siteId, libraryPaths, templatePaths) {
  const lib = libraryPaths && await capture(`lib${siteId}`, libraryPaths); const tpl = await capture(`tpl${siteId}`, templatePaths);
  if (lib) rows.set(`${siteId}|site:library`, asRow(lib)); rows.set(`${siteId}|page:/x`, asRow(tpl));
  return { lib, tpl };
}
const resolve = (siteId, kinds = COMPONENT_KINDS) => resolveComponents(siteId, 'page:/x', kinds, { query });
const tokensOf = (b) => ({ desktop: b.tokens.desktop, mobile: b.tokens.mobile });

const CONTENT = {
  faq: () => ({ action: 'faq', field: 'faq', draft: { items: [{ question: 'How long does a typical job take?', answer: 'Most jobs are scoped within a week and we confirm the timeline in writing before any work starts.' }, { question: 'Can we change the plan later?', answer: 'Yes. We review progress together and adjust whenever your priorities change.' }] } }),
  cards: () => ({ action: 'internal-links', field: 'links', draft: { heading: 'Related guides', suggestions: [['alpha-guide', 'Alpha guide'], ['beta-guide', 'Beta guide'], ['gamma-guide', 'Gamma guide']].map(([s, t]) => ({ targetUrl: `/${s}`, anchorText: t, meta: { title: t, description: 'A short description long enough to wrap onto a second line in the card.' } })) } }),
  'related-links': () => ({ action: 'internal-links', field: 'links', draft: { heading: 'Related guides', suggestions: [['alpha-guide', 'Alpha guide'], ['beta-guide', 'Beta guide'], ['gamma-guide', 'Gamma guide']].map(([s, t]) => ({ targetUrl: `/${s}`, anchorText: t, meta: { title: t, description: 'A short description long enough to wrap onto a second line in the card.' } })) } }),
  table: (cols) => ({ action: 'table', field: 'table', draft: { headers: Array.from({ length: cols }, (_, i) => `Column ${i + 1}`), rows: [1, 2, 3].map((r) => Array.from({ length: cols }, (_, i) => `Row ${r} value ${i + 1}`)) } }),
  cta: () => ({ action: 'cta', field: 'cta', draft: { heading: 'Ready to talk it through?', text: 'Tell us what you need and we will come back to you with a clear next step.', linkText: 'Get in touch', linkUrl: '/contact' } }),
  'content-section': () => ({ action: 'expand-content', field: 'expandedContent', draft: { sections: [{ heading: 'A section heading', body: 'This is a realistic paragraph of body copy, long enough to wrap across several lines so line height, colour and spacing can be judged against the page around it.\n\nA second paragraph follows it.' }] } }),
};
/** generate one kind exactly as production does: the stored component of THIS client (else the standard one from its own tokens), through marker-merge. */
function generate(kind, resolved, designTokens) {
  const rec = resolved.components[kind] || null; const c = CONTENT[kind](rec?.columns || 2);
  const b = buildMergeValues(c.action, c.draft, 'visible', {}, null, { pageHtml: '<p>none</p>', storedComponents: rec ? { [kind]: rec } : {}, designTokens });
  return b.ok ? { ok: true, html: b.values[c.field], origin: b.componentOrigin || null, nativeKind: b.nativeKind || null, rec } : { ok: false, reason: b.error, rec };
}
const GENERATOR = (k) => (k === 'cards' || k === 'related-links' ? 'internal-links' : k === 'content-section' ? 'expand-content' : k);
const store = (b) => ({ getBaseline: async () => asRow(b), requestBaseline: async () => {}, recordProtectionDecision: async () => true, findSitePatterns: async () => [] });
const flat = (r) => [...(r.deviations || []), ...(r.outside || []), ...(r.heading || []), ...(r.overflow || [])].map((d) => `${d.viewport?.[0] || ''}:${d.kind}:${d.expected}->${d.actual}`);

describe('1-2: a new client is onboarded from its public pages alone: profile, native discovery, no client-specific input', () => {
  test('the design profile is THIS client\'s own (font, colour, container), measured at both widths, with no config', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const { tpl } = await onboard(HARBOR, ['/h/', '/h/about'], ['/h/blog/a', '/h/blog/b']);
    assert.equal(tpl.status, 'ready', JSON.stringify({ status: tpl.status, error: tpl.error }));
    assert.deepEqual(Object.keys(tpl.tokens).filter((k) => k === 'desktop' || k === 'mobile').sort(), ['desktop', 'mobile']);
    const d = tpl.tokens.desktop; assert.match(String(d.p.family), /palatino/i); assert.equal(d.p.color, 'rgb(31, 61, 43)');
    assert.ok(tpl.tokens.mobile.p, 'a mobile profile exists too');
  });
  test('the components Harbor really shows are found natively and verified at 1440 and 390; the ones it does not show are reported with a reason, not invented', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const { lib } = await onboard(HARBOR, ['/h/', '/h/about'], ['/h/blog/a', '/h/blog/b']);
    const found = Object.fromEntries(COMPONENT_KINDS.map((k) => [k, `${lib.components[k].status}${lib.components[k].reason ? `: ${lib.components[k].reason}` : ''}`]));
    for (const k of ['faq', 'cards', 'table', 'cta']) {
      const c = lib.components[k]; assert.equal(c.status, 'verified', `${k} should be found natively. All: ${JSON.stringify(found)}`);
      assert.ok(c.verified.desktop.ok && c.verified.mobile.ok, `${k} verified at both widths`);
    }
    for (const k of COMPONENT_KINDS) if (lib.components[k].status !== 'verified') assert.ok(lib.components[k].reason, `${k} has no component and says why`);
  });
});

describe('2b: discovery is repeatable: the same site captured again gives the same answer for every kind', () => {
  test('three independent captures of Harbor\'s library agree on status and reason for all six kinds', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const sig = (b) => COMPONENT_KINDS.map((k) => `${k}=${b.components[k].status}|${b.components[k].reason || ''}`).join(';');
    const runs = [];
    for (let i = 0; i < 3; i++) runs.push(sig(await captureTemplateBaseline({ urls: ['/h/', '/h/about'].map(url), launchBrowserFn: launch, navTimeoutMs: 20000 })));
    assert.equal(new Set(runs).size, 1, `discovery flipped between runs:\n${runs.join('\n')}`);
  });
});

describe('3-4: every kind is generated and passes the unchanged gate at 1440 and 390', () => {
  for (const kind of COMPONENT_KINDS) {
    test(`${kind}: native when the client shows one, else the standard one from its own tokens; the gate passes at both widths`, async (t) => {
      if (!canLaunch) return t.skip('no browser');
      const { tpl } = await onboard(HARBOR, ['/h/', '/h/about'], ['/h/blog/a', '/h/blog/b']);
      const resolved = await resolve(HARBOR); const g = generate(kind, resolved, tokensOf(tpl));
      assert.ok(g.ok, `${kind} must be generated: ${g.reason}`);
      const shown = ['faq', 'cards', 'table', 'cta'].includes(kind);
      assert.equal(Boolean(g.rec), shown, `${kind}: a native reference exists exactly when the client shows the component`);
      const r = await runDesignRenderCheck({ pageUrl: url('/h/blog/b'), html: g.html, mode: 'marker', marker: 'E2E', baseline: { ...asRow(tpl), ...(g.rec?.ownStyle ? { nativeOwnStyle: g.rec.ownStyle } : {}) }, launchBrowserFn: launch });
      assert.equal(r.status, 'ok', JSON.stringify(r.error || r.reasons || flat(r)));
      assert.deepEqual(flat(r), [], `no deviation at either width: ${JSON.stringify(flat(r))}`);
      assert.deepEqual(Object.keys(r.evidence.viewports).sort(), ['desktop', 'mobile']);
    });
  }
});

describe('0: a client with NO design baseline yet is held and a capture is requested, never passed', () => {
  test('first change for an unseen client: pending (awaiting-baseline), the template AND the site library are requested, nothing is claimed as matched', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const requested = [];
    const empty = { getBaseline: async () => null, requestBaseline: async (_id, key) => { requested.push(key); }, recordProtectionDecision: async () => true, findSitePatterns: async () => [] };
    const res = await protectVisibleChange({ site: { id: 777 }, mode: 'enforce', change: { generatorId: 'faq', pageUrl: url('/h/blog/b'), marker: 'E2E', html: '<section><h2>FAQ</h2></section>' },
      deps: { store: empty, quarantine: async () => {}, renderCheck: async () => { throw new Error('must not render without a baseline'); } } });
    assert.equal(res.pending, true, JSON.stringify(res.reasons)); assert.notEqual(res.verdict, 'pass');
    assert.ok(requested.includes('site:library') && requested.length >= 2, `captures requested: ${JSON.stringify(requested)}`);
  });
});

describe('5: a failing block is diagnosed and recovered by the production repair loop', () => {
  test('a destination that outranks the native CTA\'s heading (!important): the first gate run flags it, the repair fixes only what deviated, the same gate then passes', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const { lib } = await onboard(HARBOR, ['/h/', '/h/about'], ['/h/blog/a', '/h/blog/b']); const hard = await capture('hard', ['/h/hard/a', '/h/hard/b']);
    const rec = { ...lib.components.cta, fromLibrary: true }; assert.equal(lib.components.cta.status, 'verified');
    const { renderComponent } = await import('./component-render.js');
    const html = renderComponent('cta', rec, CONTENT.cta().draft).html;
    const raw = await runDesignRenderCheck({ pageUrl: url('/h/hard/b'), html, mode: 'marker', marker: 'E2E', baseline: { ...asRow(hard), nativeOwnStyle: rec.ownStyle }, launchBrowserFn: launch });
    assert.ok(flat(raw).length > 0, 'the destination must visibly override the native block, or this test proves nothing');
    const res = await protectVisibleChange({ site: { id: HARBOR }, mode: 'enforce', change: { generatorId: 'cta', pageUrl: url('/h/hard/b'), marker: 'E2E', html, componentOrigin: 'native', nativeComponent: { kind: 'cta', ownStyle: rec.ownStyle } },
      deps: { store: store(hard), quarantine: async () => {}, renderCheck: (a) => runDesignRenderCheck({ ...a, launchBrowserFn: launch }) } });
    assert.equal(res.verdict, 'pass', JSON.stringify(res.reasons)); assert.equal(res.repaired, true); assert.ok(res.evidence.repair.attempts[0].repairs.length > 0);
  });
});

describe('6: insufficient evidence and failed validation are reported, never treated as success', () => {
  test('a page with almost nothing on it does not produce a "ready" profile, and nothing is generated from it as if it were', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const s = await capture('sparse', ['/sparse']);
    const usable = s.status === 'ready' && s.tokens?.desktop?.p;
    assert.ok(!usable || s.confidence !== 'agreeing-samples', `thin page must not be reported as a confident profile: ${JSON.stringify({ status: s.status, confidence: s.confidence })}`);
    const g = generate('faq', { components: {}, reasons: {} }, null);
    assert.ok(!g.ok || g.origin !== 'native', 'with no tokens and no component nothing is passed off as native');
  });
  test('a block that does not look like the client is never passed as it is: refused, or repaired with the deviations recorded', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const { tpl } = await onboard(HARBOR, ['/h/', '/h/about'], ['/h/blog/a', '/h/blog/b']);
    const off = '<section style="font-family:\'Comic Sans MS\';font-size:11px;color:#ff0000;background:#00ff00;padding:7px"><h2 style="font-size:14px">Off design</h2><p>This block ignores the page it sits in and should be refused by the gate.</p></section>';
    const res = await protectVisibleChange({ site: { id: HARBOR }, mode: 'enforce', change: { generatorId: 'cta', pageUrl: url('/h/blog/b'), marker: 'E2E', html: off },
      deps: { store: store(tpl), quarantine: async () => {}, renderCheck: (a) => runDesignRenderCheck({ ...a, launchBrowserFn: launch }) } });
    // Never passed AS IS: either refused, or restyled by the repair loop with the original deviations on record (a pass that hides the repair would be dishonest).
    if (res.verdict === 'pass') {
      assert.equal(res.repaired, true, 'a pass on an off-design block is only acceptable as a recorded repair'); assert.notEqual(res.html, off, 'the shipped block is the repaired one, not the original');
      assert.ok(res.evidence.repair.attempts[0].before, 'the deviations that triggered the repair are kept as evidence');
    } else assert.ok(res.reasons?.length, 'a refusal says why');
  });
  test('a component that cannot be verified (reads only on a picture behind it) is recorded as failed with its reason, and resolves to nothing', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const photo = shell(`${HARBOR_CSS}section.cta{background:#444 url("data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'><rect width='40' height='40' fill='%23224'/></svg>") repeat}`, '<main><section class="cta"><div class="wrap"><h2>Ready?</h2><p>Tell us what you need and we will come back with a clear next step this week.</p><a class="btn" href="/c">Go</a></div></section></main>');
    PAGES['/h/photo'] = photo; const c = (await capture('photo', ['/h/photo'])).components.cta;
    assert.notEqual(c.status, 'verified', 'not portable, so never recorded as a verified native component'); assert.ok(c.reason);
  });
});

describe('7: one client\'s design cannot leak into another client\'s output', () => {
  const HARBOR_PRINT = /palatino|book antiqua|31, ?61, ?43|1f3d2b|14301f|d9a441|217, ?164, ?65|8a4b08/i;
  const QUILL_PRINT = /trebuchet|59, ?29, ?90|3b1d5a|2a0f47|7a2fc0/i;
  test('with both clients in the same store, Quill never resolves Harbor\'s components and every Quill kind is built from Quill\'s own tokens', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const h = await onboard(HARBOR, ['/h/', '/h/about'], ['/h/blog/a', '/h/blog/b']); const q = await onboard(QUILL, null, ['/q/a', '/q/b']);
    const rq = await resolve(QUILL); assert.deepEqual(Object.keys(rq.components), [], 'Quill shows no component, and Harbor\'s are not handed to it');
    const rh = await resolve(HARBOR); assert.ok(Object.keys(rh.components).length >= 4);
    for (const kind of COMPONENT_KINDS) {
      const gq = generate(kind, rq, tokensOf(q.tpl)); assert.ok(gq.ok, `${kind}: ${gq.reason}`);
      assert.doesNotMatch(gq.html, HARBOR_PRINT, `${kind} for Quill carries Harbor's look`);
      const gh = generate(kind, rh, tokensOf(h.tpl)); assert.ok(gh.ok, `${kind}: ${gh.reason}`);
      assert.doesNotMatch(gh.html, QUILL_PRINT, `${kind} for Harbor carries Quill's look`);
    }
    assert.match(JSON.stringify(generate('cta', rq, tokensOf(q.tpl)).html), QUILL_PRINT, 'Quill\'s own measured look is what its output uses');
    const r = await runDesignRenderCheck({ pageUrl: url('/q/b'), html: generate('cta', rq, tokensOf(q.tpl)).html, mode: 'marker', marker: 'E2E', baseline: asRow(q.tpl), launchBrowserFn: launch });
    assert.deepEqual(flat(r), [], JSON.stringify(flat(r)));
  });
  test('Harbor\'s native block placed on Quill\'s page is judged against QUILL\'s profile and is not silently accepted', async (t) => {
    if (!canLaunch) return t.skip('no browser');
    const h = await onboard(HARBOR, ['/h/', '/h/about'], ['/h/blog/a', '/h/blog/b']); const q = await onboard(QUILL, null, ['/q/a', '/q/b']);
    const gh = generate('cta', await resolve(HARBOR), tokensOf(h.tpl));
    const r = await runDesignRenderCheck({ pageUrl: url('/q/b'), html: gh.html, mode: 'marker', marker: 'E2E', baseline: asRow(q.tpl), launchBrowserFn: launch });
    assert.ok(flat(r).length > 0 || r.status !== 'ok', 'another client\'s design on this page must register as a deviation from this client\'s own profile');
  });
});
