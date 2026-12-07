// The style layer reads computed styles from the client's live page. An element caught in the MIDDLE of a fade or slide (a transition or animation still running) shows a value
// that is not its design (Zunkiree's FAQ heading was read at opacity 0.08 and written into the copy as a permanent rule). Whatever the site uses to start the fade, a value from a
// running transition/animation must not be recorded; a steady muted opacity (a real design choice) must be. Skipped when no browser can launch.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { tagElementsInPage, captureStylesInPage } from './component-style.js';

let browser;
before(async () => { try { browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }); } catch { browser = null; } });
after(() => browser?.close());

// no data-reveal anywhere: the only signal is that the transition / animation is running
const PAGE = `<style>body{margin:0;font:16px sans-serif}.fade{opacity:0;transition:opacity 20s linear}.fade.go{opacity:1}.slide{animation:s 20s linear both}@keyframes s{from{opacity:0}to{opacity:1}}.muted{opacity:0.6}</style>
  <div id="a" class="fade"><h2 id="ha">Fading in</h2></div><div id="b" class="slide"><h2 id="hb">Animating</h2></div><div id="c" class="muted"><h2 id="hc">Muted by design</h2></div>`;

test('opacity read from a running transition or animation is not recorded; a steady muted opacity is', async (t) => {
  if (!browser) return t.skip('no browser');
  const page = await browser.newPage();
  try {
    await page.setContent(PAGE);
    await page.evaluate(() => { document.getElementById('a').classList.add('go'); });
    await page.waitForTimeout(1500); // mid-way through both 20s fades: opacity is roughly 0.07, nowhere near its final value
    await page.evaluate(tagElementsInPage);
    const ids = await page.evaluate(() => ['a', 'b', 'c'].map((i) => document.getElementById(i).getAttribute('data-cs')));
    const styles = await page.evaluate(captureStylesInPage, ids);
    const op = (i) => styles[ids[i]]?.p?.opacity;
    assert.equal(op(0), undefined, `transition caught mid-fade was recorded: ${op(0)}`);
    assert.equal(op(1), undefined, `animation caught mid-fade was recorded: ${op(1)}`);
    assert.equal(op(2), '0.6', 'a steady muted opacity is still design');
  } finally { await page.close(); }
});
