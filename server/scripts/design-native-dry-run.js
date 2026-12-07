// READ-ONLY dry run: would the blocks this platform generates look native on each client's real pages?
//
//   node server/scripts/design-native-dry-run.js --sites 1,8862,8864,8871,8872,8874 --out <dir> [--pages 3]
//
// For every site and sampled live page it (1) measures any EXISTING generated block already on the page, and (2) builds the block the real pipeline
// would build today (buildMergeValues with the site's own templates/profile, sample text) and previews it in an isolated browser tab at 1440 and 390.
// Nothing is written anywhere: the DB is only SELECTed (getSiteById), client pages are only GET, previews exist only in the browser tab, screenshots go to --out.
// The sample text is placeholder; only the design is being judged.
import { mkdirSync, writeFileSync } from 'node:fs';
import { getSiteById } from '../store/read.js';
import { buildMergeValues, getMarkerContent, hasMarker } from '../implementers/lib/marker-merge.js';
import { sitePageUrl } from '../implementers/lib/design-drift.js';
import { captureTemplateBaseline } from '../design-agent/protection/capture-baseline.js';
import { runDesignRenderCheck } from '../lib/design-protection/render-check.js';
import { injectBlockInPage } from '../lib/design-protection/tokens.js';
import { launchBrowser } from '../design-agent/live-analysis/capture.js';
import { MEASURE_VIEWPORTS } from '../design-agent/live-analysis/body-measure.js';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const SITES = String(arg('sites', '1,8862,8864,8871,8872,8874')).split(',').map(Number);
const OUT = arg('out'); const PER_SITE = Number(arg('pages', 3));
if (!OUT) { console.error('--out <dir> required'); process.exit(2); }
mkdirSync(`${OUT}/shots`, { recursive: true });

const KINDS = [ // action type -> marker, sample content
  { action: 'faq', marker: 'FAQ', content: { items: [1, 2, 3].map((n) => ({ question: `Sample question ${n} about this page?`, answer: 'Sample answer text that is long enough to wrap across more than one line so line-height and colour can be judged properly on the page.' })) } },
  { action: 'expand-content', marker: 'EXPANDEDCONTENT', content: { sections: [{ heading: 'Sample section heading', body: 'Sample paragraph text that is long enough to wrap across more than one line so size, colour and spacing can be judged.\n\n- First sample point\n- Second sample point' }] } },
  { action: 'internal-links', marker: 'INTERNALLINKS', content: null },
];
const get = async (u) => { try { const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (design dry-run, read-only)' }, signal: AbortSignal.timeout(20000) }); return r.ok ? await r.text() : null; } catch { return null; } };

async function pagesOf(base) {
  const robots = (await get(`${base}/robots.txt`)) || '';
  const roots = [...robots.matchAll(/^sitemap:\s*(\S+)/gim)].map((m) => m[1]); if (!roots.length) roots.push(`${base}/sitemap.xml`);
  const urls = []; const seen = new Set(); const q = [...roots];
  while (q.length && urls.length < 300) { const u = q.shift(); if (seen.has(u)) continue; seen.add(u); const x = await get(u); if (!x) continue; for (const m of x.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/g)) (m[1].endsWith('.xml') ? q.push(m[1]) : urls.push(m[1])); }
  const segs = new Map(); for (const u of urls) { try { const s = new URL(u).pathname.split('/').filter(Boolean)[0] || '/'; (segs.get(s) || segs.set(s, []).get(s)).push(u); } catch { /* skip */ } }
  const pick = [`${base}/`]; for (const a of segs.values()) { if (pick.length > PER_SITE) break; if (!pick.includes(a[0])) pick.push(a[0]); }
  return { pick: pick.slice(0, PER_SITE), pool: urls };
}

/** Maps a verdict onto the categories the owner asked for. */
function classify({ built, check, usableBaseline, isExisting, usedTemplate }) {
  if (!built?.ok) return { category: 'unsupported', why: built?.error || built?.reason || 'the builder could not produce this block here' };
  if (!usableBaseline) return { category: 'cannot-verify', why: 'no usable design baseline for this page' };
  if (check.status !== 'ok') return { category: 'cannot-verify', why: `${check.status}: ${check.error || ''}`.trim() };
  const all = [...check.deviations, ...check.outside, ...check.heading, ...check.overflow];
  if (!all.length) return { category: isExisting ? 'verified-native (existing)' : (usedTemplate ? 'verified-native' : 'cannot-verify'), why: usedTemplate || isExisting ? '' : 'passed, but the block carries no site classes at all, so there was no native pattern to compare' };
  return { category: isExisting ? 'existing-visual-defect' : 'requires-repair', why: [...new Set(all.map((d) => d.kind))].join(', ') };
}

async function screenshot(pageUrl, html, mode, marker, file) {
  const browser = await launchBrowser();
  try {
    for (const vp of MEASURE_VIEWPORTS) {
      const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } }); const page = await ctx.newPage();
      try {
        await page.goto(pageUrl, { waitUntil: 'load', timeout: 25000 }); await page.waitForTimeout(800);
        if (mode === 'append') await page.evaluate(() => { const m = document.querySelector('main') || document.body; m.setAttribute('data-gate-region', '1'); });
        if (!(await page.evaluate(injectBlockInPage, [mode, marker, html]))) continue;
        const box = await page.evaluate(() => { const w = document.querySelector('[data-dp-block]'); const r = (w.firstElementChild || w).getBoundingClientRect(); return { y: r.top + scrollY, h: r.height }; });
        await page.screenshot({ path: `${file}-${vp.name}.png`, fullPage: true, clip: { x: 0, y: Math.max(0, box.y - 160), width: vp.width, height: Math.min(1500, box.h + 320) } });
      } catch { /* screenshot is evidence only */ } finally { await ctx.close().catch(() => {}); }
    }
  } catch { /* evidence only */ } finally { await browser.close().catch(() => {}); }
}

const report = [];
for (const id of SITES) {
  const site = await getSiteById(id);
  if (!site) { report.push({ site: id, error: 'site not found' }); continue; }
  const root = site.url_file_map?.siteRoot || {};
  const base = new URL(sitePageUrl(site)).origin;
  const entry = { site: id, name: site.name, base, hasProfile: Boolean(root.designProfile), templateKeys: Object.keys(root.componentTemplates || {}), results: [] };
  report.push(entry);
  const { pick, pool } = await pagesOf(base);
  if (!pick.length) { entry.note = 'no pages reachable'; continue; }
  const targets = pick.slice(0, PER_SITE);
  for (const pageUrl of targets) {
    const live = await get(pageUrl);
    if (!live) { entry.results.push({ pageUrl, category: 'cannot-verify', why: 'page not reachable' }); continue; }
    const baseline = await captureTemplateBaseline({ urls: [pageUrl] });
    const usable = baseline.status === 'ready' || baseline.status === 'unstable';
    const origin = new URL(pageUrl).origin;
    for (const k of KINDS) {
      const slot = hasMarker(live, k.marker);
      const existing = slot ? (getMarkerContent(live, k.marker) || '').trim() : '';
      const content = k.action === 'internal-links'
        ? { suggestions: pool.filter((u) => u !== pageUrl && u.startsWith(origin)).slice(0, 3).map((u, n) => ({ targetUrl: new URL(u).pathname, anchorText: new URL(u).pathname.split('/').filter(Boolean).pop()?.replace(/[-_]+/g, ' ') || 'home' })) }
        : k.content;
      const items = [];
      if (existing && !/^<script/i.test(existing)) items.push({ isExisting: true, html: existing, built: { ok: true } });
      let built;
      try { built = buildMergeValues(k.action, content, 'visible', root.componentTemplates || {}, root.designProfile || null, { pageHtml: live, page: pageUrl }); } catch (e) { built = { ok: false, error: e.message }; }
      if (built?.ok) { const h = Object.values(built.values || {}).filter((v) => typeof v === 'string' && !/<script\b/i.test(v) && v.trim()).join('\n'); if (h) items.push({ isExisting: false, html: h, built }); else built = { ok: false, error: 'builder returned no visible HTML' }; }
      if (!items.length) { entry.results.push({ pageUrl, kind: k.action, ...classify({ built }) }); continue; }
      for (const it of items) {
        const mode = slot ? 'marker' : 'append';
        const check = usable ? await runDesignRenderCheck({ pageUrl, html: it.html, mode, marker: k.marker, baseline }) : { status: 'skipped' };
        const usedTemplate = /class="[^"]+"/.test(it.html) && !/^\s*<(dl|div)(\s+class="faq")?>\s*$/.test(it.html.slice(0, 40));
        const c = classify({ built: it.built, check, usableBaseline: usable, isExisting: it.isExisting, usedTemplate });
        const file = `${OUT}/shots/${id}-${new URL(pageUrl).pathname.replace(/\W+/g, '_').slice(0, 40)}-${k.action}${it.isExisting ? '-existing' : ''}`;
        if (check.status === 'ok') await screenshot(pageUrl, it.html, mode, k.marker, file);
        entry.results.push({ pageUrl, kind: k.action, existing: it.isExisting, slot: slot ? 'real marker' : 'synthetic (appended to body region; page has no marker slot)', ...c,
          deviations: check.deviations?.slice(0, 6), outside: check.outside?.length, heading: check.heading, overflow: check.overflow?.length, htmlBytes: it.html.length });
      }
    }
  }
}
writeFileSync(`${OUT}/dry-run.json`, JSON.stringify(report, null, 1));
const tally = {}; for (const e of report) for (const r of e.results || []) { const k = `${e.site}|${r.category}`; tally[k] = (tally[k] || 0) + 1; }
console.log(JSON.stringify(tally, null, 1));
process.exit(0);
