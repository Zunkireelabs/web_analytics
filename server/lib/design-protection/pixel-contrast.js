// CONTRAST OVER IMAGERY. A text element that sits on a photo, a video or a gradient overlay (a card title over its picture) has no single background colour in the DOM: the picture
// and its overlay are siblings, not ancestors, so reading the ancestors' background-color gives the white card behind them (contrast 1:1 for white text that is in fact on a dark
// gradient). The only honest measure is the rendered pixels: hide the text, look at what is actually behind it, and take the WORST pixel.
//
//   worstContrast   pure: the lowest WCAG contrast of a text colour over a set of RGBA background pixels (the text's alpha is composited over each pixel)
//   measurePixelContrast(page)   reads the probes tokens.js marked (data-dp-px), screenshots each text's own box with every text of the block made transparent, returns the lowest ratio
const lum = (r, g, b) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };

/** Pure. `text` = [r,g,b,a?]; `pixels` = flat RGBA bytes. The lowest contrast ratio (2 decimals) of the text over any of those pixels; null when there are none. */
export function worstContrast(text, pixels) {
  if (!text || !pixels || pixels.length < 4) return null;
  const a = text.length > 3 ? text[3] : 1; let worst = Infinity;
  for (let i = 0; i + 3 < pixels.length; i += 4) {
    if (pixels[i + 3] < 8) continue; // a transparent screenshot pixel carries no information
    const bg = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const fg = text.slice(0, 3).map((c, k) => c * a + bg[k] * (1 - a));
    const l1 = lum(...fg); const l2 = lum(...bg);
    worst = Math.min(worst, (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05));
  }
  return Number.isFinite(worst) ? Math.round(worst * 100) / 100 : null;
}

/* eslint-disable no-undef */
/** Runs IN THE PAGE. Scrolls the probe into view, returns its text box (viewport coordinates) and colour; every text in the block is made transparent first by the caller. */
export function probeBoxInPage(i) {
  const el = document.querySelector(`[data-dp-px="${i}"]`); if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'nearest' });
  const r = document.createRange(); r.selectNodeContents(el); const b = r.getBoundingClientRect();
  if (!b.width || !b.height) return null;
  return { x: Math.max(0, b.left), y: Math.max(0, b.top), width: Math.min(b.width, innerWidth - Math.max(0, b.left)), height: b.height, color: el.getAttribute('data-dp-px-color') };
}
export async function decodePixelsInPage(b64) {
  const im = new Image(); im.src = `data:image/png;base64,${b64}`; await im.decode();
  const cv = document.createElement('canvas'); cv.width = im.width; cv.height = im.height; const x = cv.getContext('2d'); x.drawImage(im, 0, 0);
  return Array.from(x.getImageData(0, 0, im.width, im.height).data);
}
/* eslint-enable no-undef */

/** The lowest contrast over the marked probes, or null when there is nothing to measure or the screenshot could not be taken (the caller keeps what it had). Never throws. */
export async function measurePixelContrast(page) {
  let styleEl = null;
  try {
    const n = await page.evaluate(() => document.querySelectorAll('[data-dp-px]').length);
    if (!n) return null;
    styleEl = await page.addStyleTag({ content: '[data-dp-block], [data-dp-block] * { color: transparent !important; text-shadow: none !important; -webkit-text-fill-color: transparent !important; }' });
    await page.waitForTimeout(400);
    let worst = null;
    for (let i = 0; i < n; i++) {
      // eslint-disable-next-line no-await-in-loop
      const box = await page.evaluate(probeBoxInPage, i); if (!box) continue;
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(250); // lazy pictures finish when scrolled to
      // eslint-disable-next-line no-await-in-loop
      const buf = await page.screenshot({ clip: { x: box.x, y: box.y, width: Math.max(1, box.width), height: Math.max(1, box.height) } });
      // eslint-disable-next-line no-await-in-loop
      const px = await page.evaluate(decodePixelsInPage, buf.toString('base64'));
      const c = worstContrast((String(box.color).match(/[\d.]+/g) || []).map(Number), px);
      if (c != null) worst = worst == null ? c : Math.min(worst, c);
    }
    return worst;
  } catch { return null; } finally {
    // the page may be used again (the original component is measured in the capture page): leave it as it was
    if (styleEl) await styleEl.evaluate((e) => e.remove()).catch(() => {});
    await page.evaluate(() => document.querySelectorAll('[data-dp-px]').forEach((e) => { e.removeAttribute('data-dp-px'); e.removeAttribute('data-dp-px-color'); })).catch(() => {});
  }
}
