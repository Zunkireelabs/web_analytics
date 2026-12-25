// RENDER BEFORE / AFTER, in the client's real template, at 1440 and 390. The page is loaded live, measured, the change is put where it will really land
// (inside its SEOAI marker, at the end of the body region for a first insertion, or as the whole body region for a new page), and everything is
// measured again IN THE SAME PAGE. Each viewport is a fresh navigation, so one viewport's DOM edit never leaks into the other.
//
// Reads only (GET). Nothing is written to the client's site or repository. A page that cannot be loaded, or has no body region, is reported as such:
// that is "could not check", which decide.js turns into awaiting-verification, never into a pass.
import { launchBrowser } from '../../design-agent/live-analysis/capture.js';
import { measureBodyInPage, MEASURE_VIEWPORTS } from '../../design-agent/live-analysis/body-measure.js';
import { measureInsertedBlockInPage, snapshotOutsideInPage, injectBlockInPage } from './tokens.js';
import { measurePixelContrast } from './pixel-contrast.js';
import { compareBlockToBaseline, compareOutside, headingIssues, overflowRegression } from './compare.js';
import { moveMarkerIntoArticleInPage } from '../../implementers/lib/expand-placement.js';

/**
 * @param {object} a
 *   pageUrl   the real page the change lands on (or the template's reference page for a new page)
 *   html      the exact markup about to be published
 *   mode      'marker' | 'append' | 'region'
 *   marker    SEOAI marker name for mode 'marker' (e.g. 'FAQ')
 *   baseline  the template baseline row (tokens per viewport, vocabulary, patterns)
 * @returns {Promise<{status:'ok'|'unreachable'|'no-region'|'error', deviations?, outside?, heading?, overflow?, evidence?, error?}>}
 */
export async function runDesignRenderCheck({ pageUrl, html, mode = 'marker', marker = null, intoArticle = false, baseline, viewports = MEASURE_VIEWPORTS, launchBrowserFn = launchBrowser, navTimeoutMs = 20000, settleTries = 8, settleGapMs = 700 } = {}) {
  if (!pageUrl || html == null || !baseline) return { status: 'error', error: 'pageUrl, html and a baseline are required.' };
  let browser;
  try { browser = await launchBrowserFn(); } catch (err) { return { status: 'unreachable', error: err.message }; }
  const out = { status: 'ok', deviations: [], outside: [], heading: [], overflow: [], evidence: { pageUrl, mode, marker, viewports: {} } };
  try {
    for (const vp of viewports) {
      // eslint-disable-next-line no-await-in-loop
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      try {
        // eslint-disable-next-line no-await-in-loop
        const page = await context.newPage();
        try { await page.goto(pageUrl, { waitUntil: 'load', timeout: navTimeoutMs }); } catch (err) { return { status: 'unreachable', error: err.message, evidence: out.evidence }; }
        // eslint-disable-next-line no-await-in-loop
        if (intoArticle) await page.evaluate(moveMarkerIntoArticleInPage, marker);
        // eslint-disable-next-line no-await-in-loop
        const body = await page.evaluate(measureBodyInPage, true);
        if (mode !== 'marker' && !body?.found) return { status: 'no-region', error: 'the page has no body region to put the change in', evidence: out.evidence };
        // The "before" must be the page at REST: consent banners, widgets and reveal animations mount after load, and a snapshot taken mid-mount makes the page look
        // changed by our block (measured 2026-12-02: with NO block at all, Zennly's outside signature changed 75 -> 82 elements within 1.5 s). Wait until two
        // consecutive snapshots are identical. The comparison itself is unchanged and exact; a page that never settles is judged as strictly as before, and says so.
        const snapArgs = [mode === 'marker' ? marker : null, mode === 'region'];
        // eslint-disable-next-line no-await-in-loop
        let before = await page.evaluate(snapshotOutsideInPage, snapArgs);
        let pageStable = false; let quiet = 0; // two identical gaps in a row: one identical pair can be a lull between two mounts (Admizz settles 1.4-2 s after load)
        for (let i = 0; i < settleTries && !pageStable; i++) {
          // eslint-disable-next-line no-await-in-loop
          await page.waitForTimeout(settleGapMs);
          // eslint-disable-next-line no-await-in-loop
          const again = await page.evaluate(snapshotOutsideInPage, snapArgs);
          quiet = again.count === before.count && again.sig.every((x, k) => x === before.sig[k]) ? quiet + 1 : 0;
          pageStable = quiet >= 2;
          before = again;
        }
        // eslint-disable-next-line no-await-in-loop
        const injected = await page.evaluate(injectBlockInPage, [mode, marker, html]);
        if (!injected) return { status: 'no-region', error: mode === 'marker' ? `the page has no ${marker} marker to put the change in` : 'no body region', evidence: out.evidence };
        // eslint-disable-next-line no-await-in-loop
        const after = await page.evaluate(snapshotOutsideInPage, [mode === 'marker' ? marker : null, mode === 'region']);
        // eslint-disable-next-line no-await-in-loop
        const block = await page.evaluate(measureInsertedBlockInPage);
        // text over a picture / gradient: contrast from the rendered pixels (worst pixel), combined with the DOM-measured texts (the lower of the two stands)
        if (block.pixelProbes) { const pc = await measurePixelContrast(page); if (pc != null) block.contrast = block.contrast == null ? pc : Math.min(block.contrast, pc); }
        out.deviations.push(...compareBlockToBaseline(block, baseline, vp.name));
        out.outside.push(...compareOutside(before, after).map((d) => ({ ...d, viewport: vp.name })));
        out.heading.push(...headingIssues(before.heading, after.heading, block).map((d) => ({ ...d, viewport: vp.name })));
        if (vp.name === 'mobile') out.overflow.push(...overflowRegression(before.overflow, after.overflow).map((d) => ({ ...d, viewport: vp.name })));
        out.evidence.viewports[vp.name] = { headingContext: before.around, radiusDetail: block.radiusDetail, headingLevels: { before: before.heading.join(''), after: after.heading.join('') }, pageStable, text: block.text, headings: block.headings, maxWidth: block.maxWidth, gapBefore: block.gapBefore, outsideElements: before.count, overflowing: block.overflowing };
      } finally { await context.close().catch(() => {}); }
    }
    return out;
  } catch (err) {
    return { status: 'error', error: err.message, evidence: out.evidence };
  } finally {
    await browser.close().catch(() => {});
  }
}
