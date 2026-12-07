// Pins the three causes of run-to-run flips in native component discovery, in a REAL browser on a local fixture (nothing leaves the machine). Skipped (not failed) when no browser can launch.
//  1. a stored positional path that, after the page changed (hydration), finds ANOTHER section: the original must be re-found by its own signature and text, never trusted blindly
//  2. the gate's "block text" probe measured a card's <li> wrapper (inherited 16px dark) instead of the card's own caption (14px muted), tying with it and winning on document order
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { discoverComponents, verifyCandidateInPage } from './component-reference.js';
import { measureInsertedBlockInPage } from './tokens.js';

let browser;
before(async () => { try { browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }); } catch { browser = null; } });
after(() => browser?.close());

const CSS = 'body{margin:0;font:16px/1.5 sans-serif}section.guides{max-width:800px;margin:0 auto;padding:40px 20px}section.guides h2{font-size:24px;margin:0 0 16px}.row{display:grid;gap:16px}.card{border:1px solid #ddd;padding:20px}.card b{font-size:16px}.card p{font-size:14px;color:#6b6255;margin:6px 0 0}';
const card = (t, d) => `<div class="card"><b>${t}</b><p>${d}</p></div>`;
const REAL = `<section class="guides"><h2>Our guides</h2><div class="row">${card('Alpha guide', 'First description long enough to count as text.')}${card('Beta guide', 'Second description long enough to count as text.')}${card('Gamma guide', 'Third description long enough to count as text.')}</div></section>`;
const DECOY = '<section class="guides" style="padding-top:64px"><h2>Something else entirely</h2><p>An unrelated section that shares the real one\'s classes but is not the component.</p></section>';

test('a stale positional path that now lands on another section does not decide the verification: the original is re-found by signature and text', async (t) => {
  if (!browser) return t.skip('no browser');
  const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
  try {
    await page.setContent(`<style>${CSS}</style><main>${REAL}</main>`);
    const found = await discoverComponents(await page.content(), page);
    const c = found.cards; assert.equal(c.status, 'candidate', JSON.stringify(c));
    assert.equal((await verifyCandidateInPage(page, 'cards', c)).ok, true, 'verifies on the page it was found on');
    // late content inserted BEFORE it (what hydration does at a different moment under load): the stored nth-child path now points at the decoy
    await page.evaluate((h) => document.querySelector('main').insertAdjacentHTML('afterbegin', h), DECOY);
    const r = await verifyCandidateInPage(page, 'cards', c);
    assert.equal(r.ok, true, `must still verify against the real component, not the decoy: ${r.error || JSON.stringify(r.diffs?.[0])}`);
  } finally { await page.close(); }
});

test('the block text the gate judges is the card caption, not the <li> that wraps it', async (t) => {
  if (!browser) return t.skip('no browser');
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    await page.setContent(`<style>body{font:16px sans-serif;color:#23211d}li p{font-size:14px;color:#6b6255;margin:0}</style><div data-dp-block><ul><li><h3>One</h3><p>Caption of the first card.</p></li><li><h3>Two</h3><p>Caption of the second card.</p></li><li><h3>Three</h3><p>Caption of the third card.</p></li></ul></div>`);
    const m = await page.evaluate(measureInsertedBlockInPage);
    assert.equal(m.text.fontSize, 14); assert.equal(m.text.color, 'rgb(107, 98, 85)');
  } finally { await page.close(); }
});
