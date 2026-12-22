import { join } from 'node:path';

// Serves a built output folder locally and screenshots the given pages at desktop / tablet / mobile widths, reporting horizontal overflow
// and failed requests per page. Shared by scripts/validate-site-change.js and onboarding's build check. Returns { shots } or { skipped }.
export async function screenshots(dir, urls, outDir, label) {
  let chromium;
  try { ({ chromium } = await import('playwright')); } catch { return { skipped: 'playwright not installed' }; }
  const http = await import('node:http'); const fs = await import('node:fs'); const path = await import('node:path');
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    let f = path.join(dir, p);
    if (fs.existsSync(f) && fs.statSync(f).isDirectory()) f = fs.existsSync(path.join(f, 'index.html')) ? path.join(f, 'index.html') : `${f}.html`;
    if (!fs.existsSync(f) && fs.existsSync(`${f}.html`)) f = `${f}.html`;
    if (!fs.existsSync(f)) { res.statusCode = 404; return res.end('not found'); }
    res.end(fs.readFileSync(f));
  });
  await new Promise((r) => server.listen(0, r));
  const port = server.address().port;
  let browser;
  try { browser = await chromium.launch(); } catch (e) { server.close(); return { skipped: `browser unavailable: ${String(e.message).split('\n')[0]}` }; }
  const sizes = { desktop: [1440, 900], tablet: [820, 1180], mobile: [390, 844] };
  const shots = [];
  for (const [name, [width, height]] of Object.entries(sizes)) {
    const ctx = await browser.newContext({ viewport: { width, height } });
    const page = await ctx.newPage();
    const failed = [];
    page.on('response', (r) => { if (r.status() >= 400) failed.push(`${r.status()} ${r.url().replace(`http://localhost:${port}`, '')}`); });
    for (const u of urls) {
      await page.goto(`http://localhost:${port}${u}`, { waitUntil: 'load', timeout: 30000 }).catch(() => {});
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1).catch(() => false);
      const file = join(outDir, `${label}-${name}-${u.replace(/\W+/g, '_') || 'home'}.png`);
      await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      shots.push({ url: u, viewport: name, file, horizontalOverflow: overflow, failedRequests: [...new Set(failed.splice(0))] });
    }
    await ctx.close();
  }
  await browser.close(); server.close();
  return { shots };
}
