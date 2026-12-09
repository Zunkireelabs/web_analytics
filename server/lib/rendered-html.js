import { assertPublicUrl } from '../free-audit/urlGuard.js';

// The page as a browser shows it AFTER its scripts ran (so a navigation or footer a script builds is in it). Public hosts only, one browser slot at a time.
// Returns null when no browser is available or the page does not load; the caller then uses what a plain fetch gave.
export async function renderedHtml(url, { timeoutMs = 20000 } = {}) {
  let browser;
  try {
    await assertPublicUrl(new URL(url));
    const { chromium } = await import('playwright');
    const { launchWithSlot } = await import('./browser-slots.js');
    browser = await launchWithSlot(() => chromium.launch({ headless: true }));
    const page = await browser.newPage();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.route('**/*', async (route) => { try { await assertPublicUrl(new URL(route.request().url())); await route.continue(); } catch { await route.abort('blockedbyclient').catch(() => {}); } });
    await page.goto(url, { waitUntil: 'networkidle', timeout: timeoutMs });
    return await page.content();
  } catch { return null; } finally { await browser?.close().catch(() => {}); }
}
