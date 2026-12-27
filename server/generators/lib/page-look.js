// THE LOOK OF THE PAGE a block lands on, read from the page itself in a browser: its section headings, text, content width, section spacing and cards. The site-wide measurements
// (design_baselines.tokens) were too rough for this: on superrank.si they gave a block as wide as the screen, on Chayce's city pages the wrong heading font (2026-12-27).
// Returned in the same { desktop, mobile } shape standard-component.js takes, plus sectionPad, sectionLine and align. Nothing here is a default: what the page does not show is absent.
import { launchBrowser, DESKTOP_VIEWPORT } from '../../design-agent/live-analysis/capture.js';
import { MOBILE_VIEWPORT } from './style-fidelity-gate.js';

/* eslint-disable no-undef */
export function readLookInPage() {
  const vw = document.documentElement.clientWidth;
  const chrome = 'header:not(main header), nav, footer, aside, form, dialog, [role="navigation"], [role="dialog"]';
  const ours = new Set(); // our own published blocks are not evidence of the site's design
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
  for (let c = walk.nextNode(); c; c = walk.nextNode()) if (/^\s*SEOAI:(?:EXPANDEDCONTENT|QACONTENT|INTERNALLINKS):START/.test(c.data)) for (let n = c.nextSibling; n && !(n.nodeType === 8 && /:END/.test(n.data)); n = n.nextSibling) if (n.nodeType === 1) ours.add(n);
  const mine = (e) => { for (let n = e; n; n = n.parentElement) if (ours.has(n)) return true; return false; };
  const ok = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && !e.closest(chrome) && !mine(e); };
  const all = (sel) => [...document.body.querySelectorAll(sel)].filter(ok);
  const num = (v) => parseFloat(v) || 0;
  const mode = (list) => { const m = new Map(); for (const v of list) { const k = JSON.stringify(v); m.set(k, (m.get(k) || 0) + 1); } const top = [...m.entries()].sort((a, b) => b[1] - a[1])[0]; return top ? JSON.parse(top[0]) : null; };
  const text = (e) => { const cs = getComputedStyle(e); const f = num(cs.fontSize); return { family: cs.fontFamily, fontSize: f, fontWeight: cs.fontWeight, lineHeightRatio: Math.round(((num(cs.lineHeight) || f * 1.5) / f) * 100) / 100, letterSpacingEm: Math.round((num(cs.letterSpacing) / f) * 1000) / 1000, color: cs.color }; };
  const long = (e) => e.textContent.trim().length > 40;

  const body = num(mode(all('p').filter(long).map((e) => getComputedStyle(e).fontSize))) || 16;
  const heads = all('h2').filter((e) => num(getComputedStyle(e).fontSize) >= body * 1.3);
  const h2 = mode(heads.map(text));
  if (!h2) return null;
  const own = heads.filter((e) => JSON.stringify(text(e)) === JSON.stringify(h2));
  const sectionOf = (e) => { let at = null; for (let n = e; n && n !== document.body && n.tagName !== 'MAIN'; n = n.parentElement) if (n.getBoundingClientRect().width >= vw - 2) at = n; return at; };
  const counts = new Map(); for (const h of heads) { const s = h.closest('section, article') || document.body; counts.set(s, (counts.get(s) || 0) + 1); }
  const bands = [...new Set(own.map(sectionOf).filter(Boolean))];
  // the content column: from the heading outwards, the widest box still narrower than the screen
  const column = (h) => { let w = 0; for (let n = h.parentElement; n && n !== document.body; n = n.parentElement) { const r = n.getBoundingClientRect(); const cs = getComputedStyle(n); const inner = r.width - num(cs.paddingLeft) - num(cs.paddingRight); if (inner < vw - 8) w = Math.max(w, Math.round(inner)); } return w; };
  // better evidence, where a section has it: its widest centred box that really is at its own max-width
  const capped = bands.map((b) => Math.max(0, ...[...b.querySelectorAll('*')].slice(0, 400).map((e) => { const w = Math.round(e.getBoundingClientRect().width); const cs = getComputedStyle(e); const max = num(cs.maxWidth); if (!/px$/.test(cs.maxWidth) || w < 600 || w > vw - 40 || Math.abs(w - max) > 2) return 0; const r = e.getBoundingClientRect(); return Math.abs(r.left - (vw - r.right)) <= 4 ? w - Math.round(num(cs.paddingLeft) + num(cs.paddingRight)) : 0; }))).filter(Boolean);
  const pad = bands.map((b) => Math.round(num(getComputedStyle(b).paddingTop))).filter((v) => v >= 24);

  // The brand colour (its filled buttons) and the band colour the page alternates with. The band is offered only where the new block would sit between two plain sections.
  const rgb = (c) => (/^rgba\(.*, 0\)$|transparent/.test(c) ? null : (c.match(/[\d.]+/g) || []).slice(0, 3).map(Number));
  const lum = (c) => { const [r, g, b] = c.map((v) => { const x = v / 255; return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const accent = mode([...document.body.querySelectorAll('a, button')].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 60 && r.height > 24 && !mine(e); }).map((e) => rgb(getComputedStyle(e).backgroundColor)).filter((c) => c && Math.max(...c) - Math.min(...c) > 60));
  // small text in the brand colour on its own pale tint must be readable: darkened a little if that is enough, else the heading colour is used
  const pale = accent && accent.map((v) => 255 - (255 - v) * 0.08);
  const readable = (c) => (lum(pale) + 0.05) / (lum(c) + 0.05) >= 4.5;
  const darker = accent && [1, 0.97, 0.94, 0.91, 0.88].map((k) => accent.map((v) => Math.round(v * k))).find(readable);
  const accentText = accent ? (darker ? `rgb(${darker.join(', ')})` : h2.color) : null;
  const flow = all('section, main > div').filter((e) => e.getBoundingClientRect().width >= vw - 2 && !e.parentElement.closest('section'));
  const paint = (e) => { const c = e && rgb(getComputedStyle(e).backgroundColor); return c ? c.join() : null; };
  const base = (rgb(getComputedStyle(document.body).backgroundColor) || [255, 255, 255]).join();
  const plain = (e) => { const c = paint(e); return !c || c === base; };
  const tints = flow.map(paint).filter((c) => c && c !== base && lum(c.split(',').map(Number)) > 0.85);
  const faqAt = flow.findIndex((e) => /faq/i.test(`${e.id} ${e.className}`) || /frequently asked|^questions/i.test(e.querySelector('h2')?.textContent || ''));
  const tint = faqAt > 0 && plain(flow[faqAt]) && plain(flow[faqAt - 1]) ? mode(tints) : null;

  // a card: rounded or outlined box holding a small title and its text
  const cards = all('div, article, li, a').filter((e) => {
    const r = e.getBoundingClientRect(); const cs = getComputedStyle(e);
    if (r.width < Math.min(200, vw * 0.4) || r.width > Math.max(760, vw * 0.95) || r.height > 900 || num(cs.borderTopLeftRadius) === 0) return false;
    return (cs.boxShadow !== 'none' || num(cs.borderTopWidth) > 0) && e.querySelectorAll('h3, h4').length === 1 && [...e.querySelectorAll('p')].some(long);
  });
  const box = mode(cards.map((e) => { const cs = getComputedStyle(e); return { radius: num(cs.borderTopLeftRadius), shadow: cs.boxShadow === 'none' ? null : cs.boxShadow, border: num(cs.borderTopWidth) ? `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}` : null, background: /^rgba\(.*, 0\)$|transparent/.test(cs.backgroundColor) ? null : cs.backgroundColor }; }));
  const titles = cards.map((e) => e.querySelector('h3, h4')); const small = (e) => num(getComputedStyle(e).fontSize) <= h2.fontSize * 0.75;
  const inHead = own.map((h) => (h.parentElement.querySelector(':scope > p') || h.parentElement.parentElement?.querySelector('p'))).filter((p) => p && ok(p) && long(p));
  return {
    h2, h3: mode((titles.filter(small).length ? titles : all('h3, h4')).filter(small).map(text)),
    p: mode((inHead.length ? inHead : all('p').filter(long)).map(text)),
    card: box, containerWidth: mode(capped) || mode(own.map(column).filter(Boolean)), sectionPad: mode(pad),
    sectionLine: mode(bands.map((b) => { const cs = getComputedStyle(b); return num(cs.borderTopWidth) ? `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}` : null; })),
    align: mode(own.map((h) => (getComputedStyle(h).textAlign === 'center' ? 'center' : 'left'))),
    accent, accentText, tint: tint ? `rgb(${tint.split(',').join(', ')})` : null,
    stacksHeadings: [...counts.values()].some((n) => n > 1),
  };
}
/* eslint-enable no-undef */

/** The page's look, or null: the page did not open, shows no section heading to copy, or is itself a run of headings (an article), where added sections stay plain sections. Never throws. */
export async function measurePageLook(pageUrl, { launchBrowserFn = launchBrowser } = {}) {
  let browser = null;
  try {
    browser = await launchBrowserFn();
    const read = async (v) => {
      const page = await (await browser.newContext({ viewport: { width: v.width, height: v.height } })).newPage();
      await page.goto(pageUrl, { waitUntil: 'domcontentloaded', timeout: 20_000 });
      await page.waitForLoadState('load', { timeout: 8000 }).catch(() => {});
      return page.evaluate(readLookInPage);
    };
    const [desktop, mobile] = await Promise.all([read(DESKTOP_VIEWPORT), read(MOBILE_VIEWPORT)]);
    return desktop?.h2 && desktop.p && !desktop.stacksHeadings ? { desktop, mobile } : null;
  } catch (err) { console.warn(`[page-look] ${pageUrl}: ${err.message}`); return null; } finally { await browser?.close().catch(() => {}); }
}
