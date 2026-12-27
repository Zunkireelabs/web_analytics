import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { mergeReferenceScale, checkStyleFidelity, judgeStyleFidelity, styleFidelityMode, STYLE_CHECKED_MARKERS, describeStyleIssues } from './style-fidelity-gate.js';

const S = (o = {}) => ({ weight: 400, size: 16, color: 'rgb(0, 0, 0)', italic: 'normal', upper: 'none', ...o });
const facts = (o = {}) => ({ injected: 'marker', refFamily: 'inter', blockFamily: 'inter', pairs: [], textElements: 6, ...o });
const pair = (q = S(), a = S(), gap = 0) => ({ q, a, gap });

describe('styleFidelityMode', () => {
  test('defaults to enforce; accepts enforce, log, off; anything else is enforce', () => {
    assert.equal(styleFidelityMode({}), 'enforce');
    for (const m of ['enforce', 'log', 'off']) assert.equal(styleFidelityMode({ STYLE_FIDELITY_GATE: m }), m);
    assert.equal(styleFidelityMode({ STYLE_FIDELITY_GATE: 'maybe' }), 'enforce');
  });
});

describe('judgeStyleFidelity — type scale, colour, spacing, column and phone width', () => {
  const page = { pageSizes: [14, 16, 18, 24], pageColours: ['34,34,51', '17,17,17', '0,102,204'], pageBackgrounds: ['255,255,255', '245,247,250'], rhythm: 16 };
  const ok = (o = {}) => judgeStyleFidelity(facts({ ...page, blockSizes: [16], blockColours: ['34,34,51'], blockBackgrounds: [], gapAbove: 20, outside: { left: 0, right: 0 }, ...o }), { kind: 'prose', mobile: o.mobile ?? null });
  const types = (r) => r.issues.map((i) => i.type);
  test('a block that stays inside the page\'s own sizes, colours, spacing and column passes', () => assert.equal(ok().status, 'passed'));
  test('a font size the page never uses fails; sub-pixel differences do not', () => {
    assert.deepEqual(types(ok({ blockSizes: [11] })), ['off-scale-size']);
    assert.equal(ok({ blockSizes: [12] }).status, 'passed'); // within 2px of the page's 14: one page shows only some of the site's sizes
    assert.equal(ok({ blockSizes: [20] }).status, 'passed'); // 20px beside the page's 18px is the same scale
    assert.equal(ok({ blockSizes: [16, 18, 15] }).status, 'passed'); // 15 is within 1px of the page's 14 and 16
  });
  test('a text colour the page never uses fails; an opacity-like variant of a page colour does not', () => {
    assert.deepEqual(types(ok({ blockColours: ['255,0,170'] })), ['off-palette-colour']);
    assert.equal(ok({ blockColours: ['40,40,55'] }).status, 'passed');
  });
  test('a background no part of the page has fails; one the page has does not', () => {
    assert.deepEqual(types(ok({ blockBackgrounds: ['255,230,0'] })), ['off-palette-background']);
    assert.equal(ok({ blockBackgrounds: ['245,247,250', '255,255,255'] }).status, 'passed');
  });
  test('touching the content above fails only where the page\'s own paragraphs have air', () => {
    assert.deepEqual(types(ok({ gapAbove: 0 })), ['butted']);
    assert.equal(ok({ gapAbove: 0, rhythm: 4 }).status, 'passed');
  });
  test('a full-width page band is spaced by its own padding and is as wide as the page: never "butted" or "out of the column"', () => {
    assert.equal(ok({ gapAbove: 0, outside: { left: 300, right: 400 }, fullBleed: true }).status, 'passed');
    assert.deepEqual(types(ok({ gapAbove: 0, outside: { left: 300, right: 400 }, fullBleed: false })).sort(), ['butted', 'out-of-container']);
    assert.deepEqual(types(ok({ fullBleed: true, blockColours: ['255,0,170'] })), ['off-palette-colour']); // everything else still applies to a band
  });
  test('a guessed position (no marker on the page yet) is never called butted: it says nothing about where the block will really sit', () => {
    assert.equal(ok({ gapAbove: 0, injected: 'fallback' }).status, 'passed');
  });
  test('answers running into the next question fail where the page has air, and only warn where it does not', () => {
    const q = S({ weight: 600 });
    const crammed = (rhythm) => judgeStyleFidelity(facts({ ...page, rhythm, blockSizes: [16], blockColours: ['34,34,51'], pairs: [pair(q, S(), 1), pair(q, S(), 2)] }));
    assert.deepEqual(crammed(16).issues.map((i) => i.type), ['crammed']);
    assert.equal(crammed(null).status, 'passed');
    assert.equal(crammed(null).warnings[0].type, 'crammed');
  });
  test('sticking out of its column fails', () => {
    assert.deepEqual(types(ok({ outside: { left: 0, right: 40 } })), ['out-of-container']);
    assert.equal(ok({ outside: { left: 1, right: 22 } }).status, 'passed'); // a card or indent a little off the column is fine
  });
  test('centered text in a left-aligned page fails on alignment (Zunkiree\'s current FAQ template)', () => {
    assert.deepEqual(types(ok({ refAlign: 'left', blockAlign: 'center' })), ['alignment-mismatch']);
    assert.equal(ok({ refAlign: 'center', blockAlign: 'center' }).status, 'passed');
  });
  test('headings may use a display font the page uses somewhere; a font nothing else uses fails (Chayce\'s headings are a design, not a mismatch)', () => {
    assert.equal(ok({ pageFamilies: ['poppins', 'playfair display'], headingFamilies: ['playfair display'] }).status, 'passed');
    assert.deepEqual(types(ok({ pageFamilies: ['poppins'], headingFamilies: ['comic sans ms'] })), ['font-mismatch']);
  });
  test('wider than a phone screen, or text too small to read on one, fails', () => {
    assert.deepEqual(types(ok({ mobile: { blocks: 1, overflowPx: 72, minText: 14 } })), ['mobile-overflow']);
    assert.deepEqual(types(ok({ mobile: { blocks: 1, overflowPx: 0, minText: 9 } })), ['mobile-tiny-text']);
    assert.equal(ok({ mobile: { blocks: 1, overflowPx: 0, minText: 14 } }).status, 'passed');
  });
  test('too little to compare against (a page with almost no text) is never held against the block', () => {
    const r = judgeStyleFidelity(facts({ pageSizes: [16], pageColours: ['0,0,0'], blockSizes: [40], blockColours: ['255,0,0'] }), { kind: 'prose' });
    assert.equal(r.status, 'passed');
  });
});

describe('judgeStyleFidelity — what the browser measured', () => {
  test('nothing inserted means nothing judged (the page had no insertion point)', () => {
    assert.deepEqual(judgeStyleFidelity({ injected: false }), { status: 'skipped', reason: 'no-insertion-point', issues: [], warnings: [] });
  });
  test('questions set apart from answers pass', () => {
    const r = judgeStyleFidelity(facts({ pairs: [pair(S({ weight: 600, size: 18 }), S({ size: 14 })), pair(S({ weight: 600, size: 18 }), S({ size: 14 }))] }));
    assert.equal(r.status, 'passed');
  });
  test('MOBILISE / Superrank: questions identical to answers is a failure', () => {
    const r = judgeStyleFidelity(facts({ pairs: [pair(), pair(), pair()] }));
    assert.equal(r.status, 'failed');
    assert.equal(r.issues[0].type, 'no-hierarchy');
    assert.match(r.issues[0].detail, /All 3 questions look exactly like their answers/);
  });
  test('one differing property is enough to count as set apart (weight, size, colour, italic, case)', () => {
    for (const q of [S({ weight: 700 }), S({ size: 19 }), S({ color: 'rgb(20, 20, 20)' }), S({ italic: 'italic' }), S({ upper: 'uppercase' })]) {
      assert.equal(judgeStyleFidelity(facts({ pairs: [pair(q, S()), pair(q, S())] })).status, 'passed');
    }
  });
  test('a single pair is not enough evidence to judge hierarchy', () => {
    assert.equal(judgeStyleFidelity(facts({ pairs: [pair()] })).status, 'passed');
  });
  test('a different font from the page\'s own text fails, and says which', () => {
    const r = judgeStyleFidelity(facts({ blockFamily: 'times new roman' }), { kind: 'prose' });
    assert.equal(r.status, 'failed');
    assert.equal(r.issues[0].type, 'font-mismatch');
    assert.match(r.issues[0].detail, /"times new roman".*"inter"/);
  });
  test('a page that sets its body text in two families accepts a block in either (Admizz: Rubik 22 paragraphs, Montserrat 13)', () => {
    const f = (block) => judgeStyleFidelity(facts({ refFamily: 'rubik', refFamilies: ['rubik', 'montserrat'], blockFamily: block }), { kind: 'prose' });
    assert.equal(f('montserrat').status, 'passed');
    assert.equal(f('rubik').status, 'passed');
    assert.equal(f('times new roman').status, 'failed');
  });
  test('an unknown reference font is never held against the block', () => {
    assert.equal(judgeStyleFidelity(facts({ refFamily: null, blockFamily: 'x' }), { kind: 'prose' }).status, 'passed');
  });
  test('crammed answers are only a warning where the page gives no rhythm to compare with', () => {
    const q = S({ weight: 600 });
    const r = judgeStyleFidelity(facts({ pairs: [pair(q, S(), 2), pair(q, S(), 0), pair(q, S(), null)] }));
    assert.equal(r.status, 'passed');
    assert.equal(r.warnings[0].type, 'crammed');
  });
  test('prose blocks are never asked for question hierarchy', () => {
    assert.equal(judgeStyleFidelity(facts({ pairs: [pair(), pair()] }), { kind: 'prose' }).status, 'passed');
  });
  test('the markers that are judged', () => {
    assert.deepEqual(Object.keys(STYLE_CHECKED_MARKERS).sort(), ['DIRECTANSWER', 'EXPANDEDCONTENT', 'FAQ', 'INTERNALLINKS', 'QACONTENT']);
    assert.equal(describeStyleIssues([{ detail: 'a.' }, { detail: 'b.' }]), 'a. b.');
  });
});

// Real chromium on fixture pages built like the real failures. Skipped (not failed) where no browser can start.
const PROSE = '<p>' + 'The page\'s own paragraph text, long enough to count as real body copy for the reference measurement. '.repeat(3) + '</p>';
const SITE_CSS = `<style>
  body{font-family:Inter,Arial,sans-serif;font-size:16px;color:#223}
  article p{margin:0 0 16px;line-height:1.6}
  .faq-wrap{margin:32px 0;border-top:1px solid #ccc}
  .faq-q{font-weight:600;font-size:19px;color:#111;margin:20px 0 6px}
  .faq-a{font-size:15px;margin:0 0 18px;color:#445}
  h2{font-size:19px;color:#111;font-weight:600;margin:24px 0 8px}
  .muted{font-size:15px;color:#445;margin:0 0 16px}
  .scroll{overflow-x:auto}
</style>`;
const page = (inner) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">${SITE_CSS}</head><body><article>${PROSE}<h2>A section heading</h2>${PROSE}<p class="muted">Muted supporting text, as real pages have.</p>${inner}</article></body></html>`)}`;
const BARE_FAQ = '<dl><dt>What is X?</dt><dd>It is Y, explained in a sentence.</dd><dt>How does X work?</dt><dd>It works like Z, explained in a sentence.</dd><dt>Is X free?</dt><dd>Yes, it is free to use for everyone.</dd></dl>';
const STYLED_FAQ = '<div class="faq-wrap"><h3 class="faq-q">What is X?</h3><p class="faq-a">It is Y, explained in a sentence.</p><h3 class="faq-q">How does X work?</h3><p class="faq-a">It works like Z, explained in a sentence.</p></div>';
const BARE_DETAILS = '<div><details><summary>What is X?</summary><p>It is Y.</p></details><details><summary>How does X work?</summary><p>It works like Z.</p></details></div>';

describe('checkStyleFidelity — a real browser, fixture pages', () => {
  let browser = null;
  before(async () => { for (const channel of [undefined, 'chrome']) { try { browser = await chromium.launch({ headless: true, args: ['--no-sandbox'], channel }); return; } catch { browser = null; } } });
  after(async () => { await browser?.close().catch(() => {}); });
  const run = (pageUrl, marker, html) => checkStyleFidelity({ pageUrl, marker, newContentHtml: html, launchBrowserFn: async () => ({ newContext: (o) => browser.newContext(o), close: async () => {} }) });

  test('a bare <dl> FAQ is refused, first insertion (no marker on the page yet)', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'FAQ', BARE_FAQ);
    assert.equal(r.ok, true);
    assert.equal(r.injected, 'fallback');
    assert.equal(r.passed, false);
    assert.equal(r.issues[0].type, 'no-hierarchy');
  });
  test('bare <details>/<summary> is refused too', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'QACONTENT', BARE_DETAILS);
    assert.equal(r.passed, false);
    assert.equal(r.issues[0].type, 'no-hierarchy');
  });
  test('an FAQ carrying the page\'s own question/answer styling passes', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'FAQ', STYLED_FAQ);
    assert.equal(r.ok, true);
    assert.equal(r.passed, true, JSON.stringify(r.issues));
  });
  test('text running edge to edge outside the article column is refused; a full-width band whose text keeps an inner column is not', async (t) => {
    if (!browser) return t.skip('no browser available');
    const p = page('').replace(encodeURIComponent('<article>'), encodeURIComponent('<article style="max-width:640px;margin:0 auto">')).replace(encodeURIComponent('</article>'), encodeURIComponent('</article><!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->'));
    const loose = await run(p, 'FAQ', STYLED_FAQ);
    assert.equal(loose.injected, 'marker');
    assert.ok(loose.issues.some((i) => i.type === 'out-of-container'), JSON.stringify(loose.issues));
    const band = await run(p, 'FAQ', `<section><div style="max-width:640px;margin:0 auto">${STYLED_FAQ}</div></section>`);
    assert.ok(!band.issues.some((i) => i.type === 'out-of-container'), JSON.stringify(band.issues));
  });
  test('the page\'s own marker is used when it exists (the bare block is still refused there)', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page('<!-- SEOAI:FAQ:START --><!-- SEOAI:FAQ:END -->'), 'FAQ', BARE_FAQ);
    assert.equal(r.injected, 'marker');
    assert.equal(r.passed, false);
  });
  test('an article folded by a script (markers in different parents, its text hidden) is judged, against its real text and not the summaries', async (t) => {
    if (!browser) return t.skip('no browser available');
    const long = 'A real paragraph of this article, long enough to count as its text.';
    const fold = (n) => `<div><p style="text-align:left">Summary ${n}: one short line that stands in for the text.</p><div style="display:none"><p>${long}</p><p>${long} Again.</p></div></div>`;
    const html = `<!doctype html><html><head><style>article p{text-align:justify}</style></head><body><article>${[1, 2, 3].map(fold).join('')}<!-- SEOAI:EXPANDEDCONTENT:START --><div class="xp-body"><p>old</p><!-- SEOAI:EXPANDEDCONTENT:END --><p>${long}</p></div></article></body></html>`;
    const r = await run(`data:text/html,${encodeURIComponent(html)}`, 'EXPANDEDCONTENT', '<h2>More</h2><p>A new paragraph added to the article, long enough to count.</p>');
    assert.equal(r.ok, true, r.error);
    assert.equal(r.injected, 'marker');
    assert.deepEqual(r.issues.filter((i) => i.type === 'alignment-mismatch'), []);
  });
  test('a block in a different font from the page fails on font', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'EXPANDEDCONTENT', '<div style="font-family: Courier New, monospace"><p>An expanded section written in a font the page never uses, long enough to count.</p></div>');
    assert.equal(r.passed, false);
    assert.equal(r.issues[0].type, 'font-mismatch');
  });
  test('a segment the live block already has is the page\'s own: only the new one is judged', async (t) => {
    if (!browser) return t.skip('no browser available');
    const own = '<div style="font-family: Courier New, monospace;background:#f5bd4f"><p>A segment that is already live in this block, in its own window design, long enough to count.</p></div>';
    const live = page(`<!-- SEOAI:EXPANDEDCONTENT:START -->${own}<!-- SEOAI:EXPANDEDCONTENT:END -->`);
    const good = await run(live, 'EXPANDEDCONTENT', `${own}\n<section><h2>More detail</h2><p>A new section that inherits the page typography, long enough to count as text.</p></section>`);
    assert.equal(good.passed, true, JSON.stringify(good.issues));
    const cls = '<div class="mono"><p>A segment that is already live and that the page animates, long enough to count as text.</p></div>';
    const moved = page(`<style>.mono{font-family:Courier New,monospace}</style><!-- SEOAI:EXPANDEDCONTENT:START --><div class="pin" style="top: 125px;">${cls.replace('<div ', '<div style="opacity: 1; transform: translateY(18px);" ').replace('<p>', '<p style="opacity: 0;">')}</div><!-- SEOAI:EXPANDEDCONTENT:END -->`);
    const still = await run(moved, 'EXPANDEDCONTENT', `${cls}\n<section><h2>More</h2><p>A new section that inherits the page typography, long enough to count as text.</p></section>`);
    assert.equal(still.passed, true, JSON.stringify(still.issues));
    const bad = await run(live, 'EXPANDEDCONTENT', `${own}\n<div style="font-family: Papyrus, fantasy"><p>A new section in a font the page never uses, long enough to count as text.</p></div>`);
    assert.equal(bad.passed, false, 'the new segment is still held to the page');
  });
  test('a prose block that inherits the page\'s typography passes', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'EXPANDEDCONTENT', '<section><h2>More detail</h2><p>An expanded section that inherits the page typography, long enough to count as text.</p></section>');
    assert.equal(r.passed, true, JSON.stringify(r.issues));
  });
  test('sections whose headings sit on the text above them are refused, also in a full-width band; spaced, padded and side-by-side ones pass (superrank.si home page)', async (t) => {
    if (!browser) return t.skip('no browser available');
    const text = 'An expanded section with text long enough to count as a real paragraph of the block.';
    const block = (row) => `<section style="padding:96px 0">${['One', 'Two', 'Three'].map(row).join('')}</section>`;
    const bad = await run(page(''), 'EXPANDEDCONTENT', block((h) => `<div class="card"><h2 style="margin:0">${h}</h2><div><p style="margin:0">${text}</p></div></div>`));
    assert.deepEqual(bad.issues.map((i) => i.type), ['crammed']);
    for (const row of [
      (h) => `<div style="margin-bottom:40px"><h2 style="margin:0 0 12px">${h}</h2><p style="margin:0">${text}</p></div>`,
      (h) => `<h2 style="margin:0;padding-top:32px">${h}</h2><p style="margin:0">${text}</p>`,
      (h) => `<div style="display:flex;gap:40px;margin-bottom:40px"><h2 style="margin:0">${h}</h2><p style="margin:0">${text}</p></div>`,
    ]) { const good = await run(page(''), 'EXPANDEDCONTENT', block(row)); assert.equal(good.passed, true, JSON.stringify(good.issues)); }
  });
  test('several full-size headings in one block are refused where the page has one per section, and accepted where the page does the same', async (t) => {
    if (!browser) return t.skip('no browser available');
    const p = 'Text long enough to count as a real paragraph of this page or of the added block.';
    const site = (secs) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><body style="font:16px Arial"><main>${secs}<!-- SEOAI:EXPANDEDCONTENT:START --><!-- SEOAI:EXPANDEDCONTENT:END --></main></body>`)}`;
    const sec = (n) => `<section>${`<h2 style="font-size:40px">Heading</h2><p>${p}</p><p>${p}</p>`.repeat(n)}</section>`;
    const types = async (secs) => (await run(site(secs), 'EXPANDEDCONTENT', sec(3))).issues.map((i) => i.type);
    assert.deepEqual(await types(sec(1).repeat(3)), ['stacked-headings']);
    assert.deepEqual(await types(sec(3)), []);
  });
  test('closed accordion questions written as page-size headings are refused (superrank.si/customer-stories, 2026-12-27)', async (t) => {
    if (!browser) return t.skip('no browser available');
    const p = 'Text long enough to count as a real paragraph of this page or of the added block.';
    const page = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><body style="font:16px Arial"><main>${`<section><h2 style="font-size:40px">Heading</h2><p>${p}</p></section>`.repeat(3)}<!-- SEOAI:QACONTENT:START --><!-- SEOAI:QACONTENT:END --></main></body>`)}`;
    const types = async (size) => (await run(page, 'QACONTENT', `<div>${`<details><summary><h3 style="font-size:${size}px">A question?</h3></summary><p>${p}</p></details>`.repeat(3)}</div>`)).issues.map((i) => i.type);
    assert.ok((await types(40)).includes('stacked-headings'));
    assert.ok(!(await types(16)).includes('stacked-headings'));
  });
  test('a hard-coded colour the page never uses fails', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'EXPANDEDCONTENT', '<section><h2>More detail</h2><p style="color:#ff00aa">Text in a colour the page never uses, long enough to count as real text.</p></section>');
    assert.equal(r.passed, false);
    assert.ok(r.issues.some((i) => i.type === 'off-palette-colour'), JSON.stringify(r.issues));
  });
  test('a font size the page never uses fails', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'EXPANDEDCONTENT', '<section><p style="font-size:40px">Text at a size nothing on the page uses, long enough to count as real text.</p></section>');
    assert.equal(r.passed, false);
    assert.ok(r.issues.some((i) => i.type === 'off-scale-size'), JSON.stringify(r.issues));
  });
  test('a background the page never uses fails', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'EXPANDEDCONTENT', '<section style="background:#ffe600"><p>A section on a yellow background nothing else on the page has, long enough to count.</p></section>');
    assert.ok(r.issues.some((i) => i.type === 'off-palette-background'), JSON.stringify(r.issues));
  });
  test('a block wider than its column fails, and one that is too wide for a phone fails on the phone', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'EXPANDEDCONTENT', '<div style="width:1500px"><p>A very wide block that sticks out of the article column, long enough to count as text.</p></div>');
    assert.ok(r.issues.some((i) => i.type === 'out-of-container'), JSON.stringify(r.issues));
    assert.ok(r.issues.some((i) => i.type === 'mobile-overflow'), JSON.stringify(r.issues));
  });
  test('centered answers on a left-aligned page fail on alignment', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'FAQ', '<div style="text-align:center"><h3 class="faq-q">What is X?</h3><p class="faq-a">It is Y, explained in a sentence that is long enough to count as an answer here.</p><h3 class="faq-q">How does X work?</h3><p class="faq-a">It works like Z, explained in a sentence that is long enough to count as an answer too.</p></div>');
    assert.ok(r.issues.some((i) => i.type === 'alignment-mismatch'), JSON.stringify(r.issues));
  });
  test('the FAQ\'s own <script> (structured data) is not a rendered box and never counts as the block sticking out', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(page(''), 'FAQ', STYLED_FAQ + '<script type="application/ld+json">{"@type":"FAQPage"}</script>');
    assert.equal(r.passed, true, JSON.stringify(r.issues));
  });
  test('a page that already overflows a phone screen is not blamed on the block (Superrank: 614px wide on 390px before any block)', async (t) => {
    if (!browser) return t.skip('no browser available');
    const wide = `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">${SITE_CSS}</head><body><div style="width:700px"><article>${PROSE}<h2>Heading</h2>${PROSE}<p class="muted">Muted text.</p></article></div></body></html>`)}`;
    const r = await run(wide, 'FAQ', STYLED_FAQ);
    assert.ok(!r.issues?.some((i) => i.type === 'mobile-overflow'), JSON.stringify(r.issues));
  });
  test('a closed <details> accordion with the page\'s own styling is not "crammed": hidden answers have no position to measure', async (t) => {
    if (!browser) return t.skip('no browser available');
    const acc = '<div><details><summary class="faq-q">What is X?</summary><p class="faq-a">It is Y, explained in a sentence that is long enough.</p></details><details><summary class="faq-q">How does X work?</summary><p class="faq-a">It works like Z, explained in a sentence that is long enough.</p></details></div>';
    const r = await run(page(''), 'QACONTENT', acc);
    assert.ok(!r.issues?.some((i) => i.type === 'crammed') && !r.warnings?.some((i) => i.type === 'crammed'), JSON.stringify([r.issues, r.warnings]));
    assert.equal(r.passed, true, JSON.stringify(r.issues));
  });
  test('a full-width <section> band on a page with a narrow text column is accepted, but a narrow block that sticks out is still refused', async (t) => {
    if (!browser) return t.skip('no browser available');
    const narrow = (inner) => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1">${SITE_CSS}<style>article{max-width:600px;margin:0 auto}.band{background:#f5f7fa;padding:40px 0}.band h3{font-size:19px;font-weight:600;color:#111}</style></head><body><article>${PROSE}${PROSE}<h2>Heading</h2>${PROSE}<p class="muted">Muted text.</p></article>${inner}</body></html>`)}`;
    const band = '<section class="band"><div style="max-width:600px;margin:0 auto"><h3>What is X?</h3><p class="faq-a">It is Y, explained in a sentence long enough to count as an answer.</p><h3>How does X work?</h3><p class="faq-a">It works like Z, explained in a sentence long enough to count as an answer.</p></div></section>';
    const ok1 = await run(narrow(''), 'FAQ', band);
    assert.ok(!ok1.issues?.some((i) => ['out-of-container', 'butted'].includes(i.type)), JSON.stringify(ok1.issues));
    const bad = await run(narrow(''), 'EXPANDEDCONTENT', '<div style="width:1000px;margin-left:-200px"><p>A plain wide block with no band, sticking out of the text column, long enough to count as text.</p></div>');
    assert.ok(bad.issues?.some((i) => i.type === 'out-of-container'), JSON.stringify(bad.issues));
  });
  test('a wide table inside its own scrolling wrapper is correct responsive design, not an overflow (Zunkiree /blog/how-to-build-rag-pipeline/)', async (t) => {
    if (!browser) return t.skip('no browser available');
    const wide = '<div class="scroll"><table style="min-width:900px"><tr><th>Option</th><th>Latency</th><th>Cost</th></tr><tr><td>One</td><td>Two</td><td>Three</td></tr></table></div>';
    const r = await run(page(''), 'EXPANDEDCONTENT', `<section><h2>Comparison</h2>${wide}</section>`);
    assert.equal(r.passed, true, JSON.stringify(r.issues));
  });
  test('a page with no main text container and no marker is skipped, not failed', async (t) => {
    if (!browser) return t.skip('no browser available');
    const r = await run(`data:text/html,${encodeURIComponent('<html><body><div>tiny</div></body></html>')}`, 'FAQ', BARE_FAQ);
    assert.deepEqual([r.ok, r.skip], [true, true]);
  });
  test('a marker that is not judged (meta-title, schema) is skipped without opening a browser', async () => {
    const r = await checkStyleFidelity({ pageUrl: 'https://x.test', marker: 'SCHEMA', newContentHtml: '<script></script>', launchBrowserFn: async () => { throw new Error('must not launch'); } });
    assert.deepEqual([r.ok, r.skip, r.reason], [true, true, 'marker-not-judged']);
  });
  test('no browser or an unreachable page is "could not run", never a verdict', async () => {
    const r1 = await checkStyleFidelity({ pageUrl: 'https://x.test', marker: 'FAQ', newContentHtml: BARE_FAQ, launchBrowserFn: async () => { throw new Error('no chromium'); } });
    assert.deepEqual([r1.ok, r1.reason], [false, 'browser-unavailable']);
    const fake = { newContext: async () => ({ newPage: async () => ({ goto: async () => { throw new Error('net::ERR_NAME_NOT_RESOLVED'); } }) }), close: async () => {} };
    const r2 = await checkStyleFidelity({ pageUrl: 'https://nope.invalid', marker: 'FAQ', newContentHtml: BARE_FAQ, launchBrowserFn: async () => fake });
    assert.deepEqual([r2.ok, r2.reason], [false, 'unreachable']);
  });
});

import { repairStyleIssues, STYLE_REPAIRABLE, addInlineStyle } from './style-fidelity-gate.js';
describe('repairStyleIssues: a style failure is repaired toward the page\'s OWN measured values, never invented', () => {
  const M = { pageSizes: [16, 18, 24, 30], blockSizes: [22, 18], refAlign: 'left', blockAlign: 'center', pageColours: ['17,24,39', '75,85,99'], blockColours: ['17,24,39', '200,30,30'] };
  test('centred text on a left-aligned page becomes left-aligned (classes and inline), breakpoints kept', () => {
    const r = repairStyleIssues('<div class="text-center sm:text-center" style="text-align:center"><p>x</p></div>', [{ type: 'alignment-mismatch' }], M);
    assert.equal(r.changed, true); assert.match(r.html, /class="text-left sm:text-left"/); assert.match(r.html, /text-align:left/); assert.ok(!/center/.test(r.html));
  });
  test('a font size the page never uses snaps to the nearest size it does use, in arbitrary, named and inline forms', () => {
    const r = repairStyleIssues('<h3 class="text-[22px] md:text-[22px]" style="font-size:22px">q</h3><p class="text-lg">a</p>', [{ type: 'off-scale-size' }], M);
    assert.match(r.html, /text-2xl md:text-2xl/, 'a default-scale size is written as its named class, which the page-design check accepts'); assert.match(r.html, /font-size:24px/); assert.match(r.html, /class="text-lg"/, 'a size the page uses (18px) is left alone');
    assert.deepEqual(r.applied, ['22px -> 24px']);
  });
  test('a size outside the default scale is still written as an arbitrary value', () => {
    const r = repairStyleIssues('<h3 class="text-[22px]">q</h3>', [{ type: 'off-scale-size' }], { ...M, pageSizes: [16, 26] });
    assert.match(r.html, /text-\[26px\]/);
  });
  test('a colour the page never uses becomes the nearest colour it does use', () => {
    const r = repairStyleIssues('<p class="text-[#c81e1e]" style="color:#c81e1e">x</p>', [{ type: 'off-palette-colour' }], M);
    assert.ok(!/c81e1e/i.test(r.html)); assert.match(r.html, /#111827|#4b5563/i);
  });
  test('any issue a mechanical repair cannot fix (no hierarchy, out of the container, mobile overflow without a table) means NO repair is attempted', () => {
    assert.equal(repairStyleIssues('<p>x</p>', [{ type: 'alignment-mismatch' }, { type: 'out-of-container' }], M), null);
    assert.equal(repairStyleIssues('<p>x</p>', [{ type: 'no-hierarchy' }], M), null);
    assert.equal(repairStyleIssues('<p>x</p>', [{ type: 'off-scale-size' }], null), null);
    assert.equal(repairStyleIssues('<p>x</p>', [{ type: 'mobile-overflow' }], M), null);
    assert.deepEqual([...STYLE_REPAIRABLE].sort(), ['alignment-mismatch', 'mobile-overflow', 'off-palette-colour', 'off-scale-size']);
  });
  test('markup with nothing to change reports changed:false, so the caller does not re-run the check for nothing', () => {
    assert.equal(repairStyleIssues('<p>plain</p>', [{ type: 'alignment-mismatch' }], M).changed, false);
  });
});

describe('mergeReferenceScale', () => {
  test("a page with no FAQ yet is judged against the scale the site really uses for it, and a foreign size is still refused", () => {
    const page = facts({ pageSizes: [11, 13, 14, 16, 18, 28], pageColours: ['0,0,0', '17,24,39'], blockSizes: [22], blockColours: ['17,24,39'] });
    assert.equal(judgeStyleFidelity(page).issues.some((i) => i.type === 'off-scale-size'), true);
    const merged = mergeReferenceScale(page, { sizes: [22, 16], colours: ['17,24,39'], backgrounds: [] });
    assert.deepEqual(judgeStyleFidelity(merged).issues, []);
    assert.equal(judgeStyleFidelity({ ...merged, blockSizes: [37] }).issues.some((i) => i.type === 'off-scale-size'), true);
  });
  test('no reference leaves the facts untouched', () => { const f = facts({ pageSizes: [16] }); assert.equal(mergeReferenceScale(f, null), f); });
});

describe('repairStyleIssues: a size or colour that only the site\'s own css gives a tag', () => {
  const M2 = { pageSizes: [14, 16, 20], blockSizes: [22, 16], pageColours: ['rgba(10,10,10,1)'], blockColours: [], refAlign: null, blockAlign: null, blockTextEls: [{ tag: 'summary', size: 22, colour: null }, { tag: 'p', size: 16, colour: null }] };
  test('the html writes no 22px, so the tag that measured 22px is moved to the nearest page size inline', () => {
    const r = repairStyleIssues('<details><summary class="faq-q">Q?</summary><p>A.</p></details>', [{ type: 'off-scale-size' }], M2);
    assert.equal(r.changed, true);
    assert.match(r.html, /<summary class="faq-q" style="font-size:20px">/);
    assert.match(r.html, /<p>A\.<\/p>/, 'a tag that was already on the page scale is untouched');
    assert.ok(r.applied.some((a) => /22px -> 20px \(inline, on summary\)/.test(a)));
  });
  test('an existing inline value for the same property is replaced, not duplicated', () => {
    assert.equal(addInlineStyle('<h3 style="color:red;font-size:30px">T</h3>', ['h3'], 'font-size', '20px'), '<h3 style="color:red;font-size:20px">T</h3>');
  });
  test('a tag name that is not a plain tag is ignored (nothing is built from a measured string)', () => {
    assert.equal(addInlineStyle('<p>x</p>', ['p><script'], 'color', '#000'), '<p>x</p>');
  });
  test('a pattern the html does write is still fixed the old way, with no inline style added', () => {
    const r = repairStyleIssues('<p class="text-[22px]">x</p>', [{ type: 'off-scale-size' }], { ...M2, blockTextEls: [{ tag: 'p', size: 22, colour: null }] });
    assert.doesNotMatch(r.html, /style=/);
  });
});

test('a size is never repaired to the page title\'s own size (superrank.si/terms: 40px question, 48px title, 20px sections)', () => {
  const m = { pageSizes: [19, 14, 13, 12, 11, 48, 16, 20], titleSize: 48, blockSizes: [40, 16], blockTextEls: [{ tag: 'h3', size: 40 }, { tag: 'div', size: 16 }] };
  assert.match(repairStyleIssues('<h3 class="faq-x__h">Q?</h3>', [{ type: 'off-scale-size' }], m).html, /<h3 class="faq-x__h" style="font-size:20px">/);
});
