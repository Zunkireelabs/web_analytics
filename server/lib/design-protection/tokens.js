// In-browser measurers for design protection. Every function here runs INSIDE the page (page.evaluate serialises it), so each is fully self-contained:
// no imports, no closures over module scope. They return plain data; all judgement lives in compare.js / decide.js (pure, tested without a browser).
// The body region is the one body-measure.js's measureBodyInPage already finds and marks (`data-gate-region`): that function is reused, not copied.

/* eslint-disable no-undef */

/** Removes what must never count as "the site's design": platform-written SEOAI marker content and cookie/consent/overlay UI. Our own tab only. */
export function prepareForBaselineInPage() {
  let markerNodes = 0; let overlays = 0;
  // 1. content between <!-- SEOAI:X:START --> and <!-- SEOAI:X:END -->
  const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_COMMENT);
  const starts = []; let n = walker.nextNode();
  while (n) { const t = n.data.trim(); const m = t.match(/^SEOAI:([A-Z0-9_-]+):(START|END)$/i); if (m) starts.push({ node: n, name: m[1].toUpperCase(), kind: m[2].toUpperCase() }); n = walker.nextNode(); }
  for (let i = 0; i < starts.length; i++) {
    const s = starts[i]; if (s.kind !== 'START') continue;
    const e = starts.slice(i + 1).find((x) => x.kind === 'END' && x.name === s.name); if (!e) continue;
    let cur = s.node.nextSibling;
    while (cur && cur !== e.node) { const next = cur.nextSibling; cur.remove(); markerNodes++; cur = next; }
  }
  // 2. cookie banners, consent dialogs and fixed overlays (a cookie banner recorded as the page "hero" is what mis-captured Zennly, 2026-11-25)
  const sel = '[id*="cookie" i],[class*="cookie" i],[id*="consent" i],[class*="consent" i],[aria-label*="cookie" i],[aria-label*="consent" i],[role="dialog"],[class*="gdpr" i],[id*="gdpr" i],[class*="onetrust" i],[id*="onetrust" i]';
  for (const el of [...document.querySelectorAll(sel)]) { if (el !== document.body && el !== document.documentElement && !el.contains(document.querySelector('main, article'))) { el.remove(); overlays++; } }
  for (const el of [...document.querySelectorAll('body *')]) {
    const cs = getComputedStyle(el);
    if (cs.position === 'fixed' && el.getBoundingClientRect().width >= window.innerWidth * 0.8 && el.getBoundingClientRect().height < window.innerHeight * 0.5 && !/^(header|nav)$/i.test(el.tagName) && !el.querySelector('nav')) { el.remove(); overlays++; }
  }
  return { markerNodes, overlays };
}

/** What the template's body region really uses, beyond what measureBodyInPage reports. Needs `data-gate-region` (run measureBodyInPage(true) first). */
export function measureTemplateExtrasInPage() {
  const region = document.querySelector('[data-gate-region]');
  if (!region) return { found: false };
  const px = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
  const fam = (cs) => String(cs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim().toLowerCase();
  const style = (el) => { if (!el) return null; const cs = getComputedStyle(el); return { family: fam(cs), fontSize: px(cs.fontSize), fontWeight: String(cs.fontWeight), color: cs.color }; };
  const paras = [...region.querySelectorAll('p')].filter((p) => (p.textContent || '').trim().length > 40);
  const modal = (arr) => { const c = new Map(); for (const v of arr) c.set(v, (c.get(v) || 0) + 1); let best = null; let top = 0; for (const [v, k] of c) if (k > top) { best = v; top = k; } return best; };
  const pSizeModal = modal(paras.map((p) => px(getComputedStyle(p).fontSize)));
  const p = paras.find((x) => px(getComputedStyle(x).fontSize) === pSizeModal) || paras[0] || null;
  const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const b = getComputedStyle(e).backgroundColor; if (b && b !== 'rgba(0, 0, 0, 0)' && b !== 'transparent') return b; } return 'rgb(255, 255, 255)'; };
  const els = [region, ...region.querySelectorAll('*')].slice(0, 601);
  const radii = new Set(); const vocab = new Set();
  for (const el of els) {
    const r = Math.round(px(getComputedStyle(el).borderTopLeftRadius)); if (r > 0) radii.add(r);
    for (const c of (el.getAttribute('class') || '').split(/\s+/)) if (c) vocab.add(c);
  }
  const classOfMost = (selector) => { const list = [...region.querySelectorAll(selector)]; if (!list.length) return undefined; return modal(list.map((e) => (e.getAttribute('class') || '').trim())) ?? ''; };
  const elementClasses = { h2: classOfMost('h2'), h3: classOfMost('h3'), p: classOfMost('p'), ul: classOfMost('ul'), ol: classOfMost('ol'), table: classOfMost('table'), blockquote: classOfMost('blockquote'), a: classOfMost('a'), details: classOfMost('details'), summary: classOfMost('summary') };
  // Patterns the template ALREADY shows: a new block of that kind must copy one of these, never invent its own.
  const pat = (el, extra = {}) => (el ? { present: true, classes: (el.getAttribute('class') || '').trim().split(/\s+/).filter(Boolean).slice(0, 20), ...extra } : { present: false });
  const faqEl = region.querySelector('details > summary')?.closest('details')?.parentElement || [...region.querySelectorAll('[class*="faq" i], [id*="faq" i]')][0]
    || [...region.querySelectorAll('h2, h3')].find((h) => /faq|frequently asked|häufige fragen|veelgestelde/i.test(h.textContent || ''))?.parentElement || null;
  const tableEl = region.querySelector('table');
  const relatedEl = [...document.querySelectorAll('[class*="related" i], nav[aria-label*="related" i], aside ul')][0] || null;
  const crumbEl = [...document.querySelectorAll('[class*="breadcrumb" i], nav[aria-label*="breadcrumb" i], [aria-label*="breadcrumb" i]')][0] || null;
  const patterns = {
    faq: pat(faqEl, (() => { const q = region.querySelector('details > summary'); return q ? { questionStyle: style(q) } : {}; })()), table: pat(tableEl, tableEl ? { cellFontSize: px(getComputedStyle(tableEl.querySelector('td, th') || tableEl).fontSize), border: getComputedStyle(tableEl.querySelector('td, th') || tableEl).borderTopWidth } : {}),
    'related-links': pat(relatedEl), breadcrumbs: pat(crumbEl),
  };
  const headingLevels = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((h) => Number(h.tagName[1]));
  return {
    found: true,
    p: p ? style(p) : null, h1: style(document.querySelector('h1')), h2: style(region.querySelector('h2')), h3: style(region.querySelector('h3')),
    link: style(region.querySelector('a')), background: bgOf(region), containerWidth: Math.round(region.getBoundingClientRect().width),
    radii: [...radii].sort((a, b) => a - b), vocabulary: [...vocab].slice(0, 400), elementClasses, patterns, headingLevels,
    horizontalOverflow: document.documentElement.scrollWidth > window.innerWidth + 1,
  };
}

/** The block that was injected inside <div data-dp-block style="display:contents">. */
export function measureInsertedBlockInPage() {
  const wrap = document.querySelector('[data-dp-block]');
  if (!wrap) return { found: false };
  const px = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
  const fam = (cs) => String(cs.fontFamily || '').split(',')[0].replace(/["']/g, '').trim().toLowerCase();
  const all = [...wrap.querySelectorAll('*')];
  const sty = (el) => { const cs = getComputedStyle(el); const fs = px(cs.fontSize); const lh = cs.lineHeight === 'normal' ? fs * 1.2 : px(cs.lineHeight); return { family: fam(cs), fontSize: fs, fontWeight: String(cs.fontWeight), color: cs.color, lineHeightRatio: fs ? Math.round((lh / fs) * 100) / 100 : 0 }; };
  const modal = (arr) => { const c = new Map(); for (const v of arr) c.set(JSON.stringify(v), (c.get(JSON.stringify(v)) || 0) + 1); let best = null; let top = 0; for (const [v, k] of c) if (k > top) { best = v; top = k; } return best ? JSON.parse(best) : null; };
  // Only elements that ARE the text: a card <li> that wraps its own <p> (and a <td> that wraps one) is a container, and its inherited style would tie with, and in document order beat, the
  // paragraphs actually read (a native card whose caption is 14px muted was measured as 16px dark from its three wrappers).
  const textEls = [...wrap.querySelectorAll('p, li, dd, td')].filter((e) => (e.textContent || '').trim().length > 1 && !e.querySelector('p, li, dd, td'));
  const q = wrap.querySelector('summary');
  const hs = {}; for (const l of [1, 2, 3, 4, 5, 6]) { const h = wrap.querySelector(`h${l}`); if (h) hs[`h${l}`] = sty(h); }
  const links = wrap.querySelector('a');
  const vw = window.innerWidth;
  const inScroller = (el) => { for (let e = el.parentElement; e && e !== wrap.parentElement; e = e.parentElement) { const ox = getComputedStyle(e).overflowX; if (ox === 'auto' || ox === 'scroll' || ox === 'hidden') return true; } return false; };
  const overflowing = all.filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > vw + 1 && !inScroller(el); }).slice(0, 5).map((el) => `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(/\s+/)[0]}` : ''}`);
  /* WCAG contrast of the block's text on the
   *  background it really sits on, and what the sections beside the block's own section look like (mixed dark/light pages: the block must match ITS section). */
  const contrastAndNeighbourOf = (wrap, textEls) => {
    const rgba = (s) => (String(s).match(/[\d.]+/g) || []).map(Number);
    const lum = (c) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
    const bgOf = (el) => { for (let e = el; e; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.backgroundImage !== 'none') return null; const c = rgba(cs.backgroundColor); if (c.length >= 3 && (c.length < 4 || c[3] > 0.5)) return c; } return [255, 255, 255]; };
    // Imagery behind a text (a picture, a video, a gradient overlay that is a sibling, not an ancestor) cannot be read from the DOM's background-color: such a text is marked
    // (data-dp-px) and measured from the rendered pixels by pixel-contrast.js, never given the white card behind the picture.
    let pxN = 0;
    const imageryBehind = (el) => {
      const r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; const cx = r.left + r.width / 2; const cy = r.top + r.height / 2;
      const scope = wrap;
      return [...scope.querySelectorAll('*'), ...[...(scope === wrap ? [] : [scope])]].some((o) => {
        if (o === el || el.contains(o) || o.contains(el) && !(getComputedStyle(o).backgroundImage !== 'none')) return false;
        const cs = getComputedStyle(o); if (!(/^(IMG|VIDEO|CANVAS|PICTURE)$/.test(o.tagName) || cs.backgroundImage !== 'none')) return false;
        const b = o.getBoundingClientRect(); return b.width > 0 && b.height > 0 && cx >= b.left && cx <= b.right && cy >= b.top && cy <= b.bottom;
      });
    };
    const ratio = (el) => {
      if (imageryBehind(el)) { el.setAttribute('data-dp-px', String(pxN++)); el.setAttribute('data-dp-px-color', getComputedStyle(el).color); return null; }
      const bg = bgOf(el); if (!bg) return null; const a = lum(rgba(getComputedStyle(el).color)); const b = lum(bg); return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
    };
    const probes = [...textEls.slice(0, 40), ...wrap.querySelectorAll('h2,h3,summary')];
    const rs = probes.map(ratio).filter((x) => x != null);
    const host = wrap.closest('section') || wrap.parentElement;
    const long = (e) => [...e.querySelectorAll('p')].filter((p) => !wrap.contains(p) && (p.textContent || '').trim().length > 40);
    // The paragraphs of the SECTION THE BLOCK LANDS IN are the evidence of what text looks like there; the sections beside it (a coloured band, a newsletter strip) are only
    // consulted when the block's own section has no prose of its own.
    let np = host ? long(host) : [];
    if (!np.length) {
      const near = [host && host.previousElementSibling, host && host.nextElementSibling].filter((e) => e && !/^(footer|nav|header)$/i.test(e.tagName) && !e.querySelector('footer'));
      np = near.flatMap(long);
    }
    // the MOST COMMON text colour among them, not whichever paragraph comes first (a lone caption or byline is not the section's text)
    const byColor = new Map(); for (const p of np) { const c = getComputedStyle(p).color; byColor.set(c, (byColor.get(c) || 0) + 1); }
    const top = [...byColor.entries()].sort((x, y) => y[1] - x[1])[0];
    const surroundBg = wrap.parentElement ? bgOf(wrap.parentElement) : null;
    const sameBg = (p) => { const b = bgOf(p); return !b || !surroundBg || b.slice(0, 3).join() === surroundBg.slice(0, 3).join(); };
    const n = top ? np.find((p) => getComputedStyle(p).color === top[0] && sameBg(p)) : null;
    // A self-contained component paints its OWN section (a dark CTA band): the background it sits on is not the neighbouring prose's, so that prose is no evidence of its text colour.
    const first = wrap.firstElementChild; const ownC = first ? rgba(getComputedStyle(first).backgroundColor) : [];
    const ownPaint = ownC.length >= 3 && (ownC.length < 4 || ownC[3] > 0.5) ? `rgb(${ownC.slice(0, 3)})` : null;
    const surround = wrap.parentElement ? bgOf(wrap.parentElement) : null;
    const ownGradient = first ? /^(linear|radial)-gradient\(/.test(getComputedStyle(first).backgroundImage) : false; // a self-painted gradient band is its own section exactly as a solid one is
    const ownSection = Boolean(ownGradient || (ownPaint && (!surround || ownPaint !== `rgb(${surround.slice(0, 3)})`)));
    return { ownSection, pixelProbes: pxN, contrast: rs.length ? Math.min(...rs) : null, hostBg: host ? (bgOf(host) ? `rgb(${bgOf(host).slice(0, 3)})` : 'image') : null,
      neighbour: n ? { color: getComputedStyle(n).color, fontSize: parseFloat(getComputedStyle(n).fontSize), family: getComputedStyle(n).fontFamily.split(',')[0].replace(/["']/g, '').trim().toLowerCase(), bg: bgOf(n) ? `rgb(${bgOf(n).slice(0, 3)})` : 'image' } : null };
  };
    const classes = new Set(); const radii = new Set();
  for (const el of all) { for (const c of (el.getAttribute('class') || '').split(/\s+/)) if (c) classes.add(c); const r = Math.round(px(getComputedStyle(el).borderTopLeftRadius)); if (r > 0) radii.add(r); }
  const table = wrap.querySelector('table'); const cell = table && table.querySelector('td, th');
  const first = wrap.firstElementChild; const rect = first ? first.getBoundingClientRect() : null;
  const prev = wrap.previousElementSibling; const gapBefore = rect && prev ? Math.round(rect.top - prev.getBoundingClientRect().bottom) : null;
  const widths = [...wrap.children].map((c) => Math.round(c.getBoundingClientRect().width));
  return {
    found: true, text: modal(textEls.map(sty)), question: q ? sty(q) : null, headings: hs, link: links ? sty(links) : null, classes: [...classes], radii: [...radii].sort((a, b) => a - b),
    headingLevels: [...wrap.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((h) => Number(h.tagName[1])), h1Count: wrap.querySelectorAll('h1').length,
    maxWidth: widths.length ? Math.max(...widths) : 0, gapBefore, overflowing,
    table: table ? { cellFontSize: px(getComputedStyle(cell || table).fontSize), border: getComputedStyle(cell || table).borderTopWidth, wrapped: inScroller(table) } : null,
    elementCount: all.length,
    // text of 40+ characters squeezed to under 12 characters a line: a layout built for a wide section that collapsed in this column (same measure as component-reference fitInColumnInPage)
    squeezed: all.filter((el) => ![...el.children].some((c) => /^(P|H[1-6]|LI|DIV|UL|OL|TABLE|SECTION)$/.test(c.tagName)) && /^(P|H[1-6]|LI|SUMMARY|TD|TH)$/.test(el.tagName)).map((el) => {
      const text = (el.textContent || '').replace(/\s+/g, ' ').trim(); if (text.length < 40) return null;
      const cs = getComputedStyle(el); const fs = px(cs.fontSize) || 16; const lh = cs.lineHeight === 'normal' ? fs * 1.2 : px(cs.lineHeight) || fs * 1.2; const r = el.getBoundingClientRect(); if (!r.width || !r.height) return null;
      const lines = Math.max(1, Math.round(r.height / lh)); return text.length / lines < 12 ? `${el.tagName.toLowerCase()} ${Math.round(r.width)}px wide, ${text.length} characters on ${lines} lines` : null;
    }).filter(Boolean).slice(0, 3),
    radiusDetail: all.map((el) => [el.tagName.toLowerCase(), String(el.getAttribute('class') || '').slice(0, 40), Math.round(px(getComputedStyle(el).borderTopLeftRadius))]).filter((x) => x[2] > 0).slice(0, 12),
    ...contrastAndNeighbourOf(wrap, textEls),
  };
}

/**
 * A signature of everything OUTSIDE the changed zone, for before/after equality. Zone = the SEOAI marker's content (marker mode), or [data-dp-block]
 * (after), or the body region's descendants (region mode). Position (top) and height are NOT compared: content below a legitimately taller block
 * moves down; what must not change is what each element IS and how it is styled.
 */
export function snapshotOutsideInPage([marker, skipRegion]) {
  const zone = [];
  if (marker) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
    let start = null; let end = null; let n = walker.nextNode();
    while (n) { const t = n.data.trim(); if (!start && t === `SEOAI:${marker}:START`) start = n; else if (start && !end && t === `SEOAI:${marker}:END`) { end = n; break; } n = walker.nextNode(); }
    if (start && end) { let cur = start.nextSibling; while (cur && cur !== end) { zone.push(cur); cur = cur.nextSibling; } }
  }
  const region = skipRegion ? document.querySelector('[data-gate-region]') : null;
  const inZone = (el) => el.closest('[data-dp-block]') || zone.some((z) => z === el || (z.nodeType === 1 && z.contains(el))) || (region && region !== el && region.contains(el));
  const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0; return h; };
  const out = [];
  for (const el of [...document.body.querySelectorAll('*')].slice(0, 4000)) {
    if (inZone(el)) continue;
    const cs = getComputedStyle(el);
    const own = [...el.childNodes].filter((c) => c.nodeType === 3).map((c) => c.data.trim()).join(' ');
    out.push([el.tagName.toLowerCase(), el.id || '', String(el.getAttribute('class') || '').slice(0, 80), cs.fontSize, cs.color, cs.backgroundColor, cs.display, cs.position, Math.round(el.getBoundingClientRect().width), hash(own)].join('|'));
  }
  // the heading levels directly around the zone: a block's own headings must neither skip a level coming from the heading before it nor leave a skip before the one after it
  let prevH = null; let nextH = null;
  // only headings in the page's reading flow count: not site chrome (header/nav/footer) and not a sidebar column (aside, or a sticky/fixed box), which sit after the article in the DOM but beside it on screen
  const inFlow = (h) => { for (let e = h; e && e !== document.body; e = e.parentElement) { if (/^(HEADER|NAV|FOOTER|ASIDE)$/.test(e.tagName) || /^(banner|navigation|contentinfo|complementary)$/.test(e.getAttribute('role') || '')) return false; const p = getComputedStyle(e).position; if (p === 'sticky' || p === 'fixed') return false; } return true; };
  const flowHeadings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(inFlow);
  const anchors = marker ? (() => { const w = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT); let st = null; let en = null; let n = w.nextNode(); while (n) { const t = n.data.trim(); if (!st && t === `SEOAI:${marker}:START`) st = n; else if (st && !en && t === `SEOAI:${marker}:END`) { en = n; break; } n = w.nextNode(); } return st && en ? [st, en] : null; })() : null;
  if (anchors || zone.length) {
    const first = anchors ? anchors[0] : zone[0]; const last = anchors ? anchors[1] : zone[zone.length - 1]; const F = Node.DOCUMENT_POSITION_FOLLOWING;
    for (const h of flowHeadings) { if (inZone(h)) continue; if (last.compareDocumentPosition(h) & F) { if (nextH == null) nextH = Number(h.tagName[1]); } else if (!(first.compareDocumentPosition(h) & F)) prevH = Number(h.tagName[1]); }
  }
  return { count: out.length, around: { prev: prevH, next: nextH }, sig: out, heading: flowHeadings.map((h) => Number(h.tagName[1])), overflow: document.documentElement.scrollWidth > window.innerWidth + 1 };
}

/** Wraps `html` in a display:contents block at the marker (replacing its content), at the end of the body region, or as the whole body region. */
export function injectBlockInPage([mode, marker, html]) {
  const wrapper = document.createElement('div'); wrapper.setAttribute('data-dp-block', '1'); wrapper.style.display = 'contents'; wrapper.innerHTML = html;
  if (mode === 'marker') {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_COMMENT);
    let start = null; let end = null; let n = walker.nextNode();
    while (n) { const t = n.data.trim(); if (!start && t === `SEOAI:${marker}:START`) start = n; else if (start && !end && t === `SEOAI:${marker}:END`) { end = n; break; } n = walker.nextNode(); }
    if (!start || !end) return false;
    let cur = start.nextSibling; while (cur && cur !== end) { const next = cur.nextSibling; cur.remove(); cur = next; }
    end.parentNode.insertBefore(wrapper, end); return true;
  }
  const region = document.querySelector('[data-gate-region]');
  if (!region) return false;
  if (mode === 'region') { region.innerHTML = ''; region.appendChild(wrapper); return true; }
  if (mode === 'append') { region.appendChild(wrapper); return true; }
  return false;
}
/* eslint-enable no-undef */

/**
 * Runs IN THE PAGE. The client's own BUTTON and CARD vocabulary, measured page-wide (header, sections, footer: a button is rarely inside the article body, which is all
 * measureTemplateExtrasInPage reads). The most common real instance wins. Without a measured instance the field is null: nothing is invented.
 * @returns {{ button: object|null, card: object|null }}
 */
export function measureVocabularyInPage() {
  const num = (v) => Math.round((parseFloat(v) || 0) * 100) / 100;
  const vis = (e) => { const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return r.width > 24 && r.height > 16 && cs.visibility !== 'hidden' && cs.display !== 'none' && parseFloat(cs.opacity) > 0.3; };
  const opaque = (c) => { const m = String(c).match(/rgba?\(([^)]+)\)/); if (!m) return false; const p = m[1].split(',').map(parseFloat); return p.length < 4 || p[3] > 0.6; };
  const modal = (list) => { const c = new Map(); for (const o of list) { const k = JSON.stringify(o); c.set(k, (c.get(k) || 0) + 1); } let best = null; let top = 0; for (const [k, n] of c) if (n > top) { best = JSON.parse(k); top = n; } return best; };
  const btns = [...document.querySelectorAll('a[class*="btn" i],a[class*="button" i],button,[role="button"],a[class*="cta" i]')].filter((e) => vis(e) && !e.closest('[hidden],[aria-hidden="true"]') && (e.textContent || '').trim().length > 1 && (e.textContent || '').trim().length < 48).filter((e) => opaque(getComputedStyle(e).backgroundColor)).slice(0, 80);
  const button = modal(btns.map((e) => { const cs = getComputedStyle(e); return { background: cs.backgroundColor, color: cs.color, radius: Math.min(num(cs.borderTopLeftRadius), 999), padY: num(cs.paddingTop), padX: num(cs.paddingLeft), fontWeight: String(cs.fontWeight), fontSize: num(cs.fontSize), family: cs.fontFamily, border: num(cs.borderTopWidth) ? `${num(cs.borderTopWidth)}px solid ${cs.borderTopColor}` : null }; }));
  const cards = [...document.querySelectorAll('[class*="card" i],article')].filter((e) => { const r = e.getBoundingClientRect(); return vis(e) && r.width > 150 && r.width < 700 && e.querySelector('h2,h3,h4') && e.querySelector('p'); }).slice(0, 60);
  const card = modal(cards.map((e) => { const cs = getComputedStyle(e); return { radius: Math.min(num(cs.borderTopLeftRadius), 999), border: num(cs.borderTopWidth) ? `${num(cs.borderTopWidth)}px solid ${cs.borderTopColor}` : null, background: opaque(cs.backgroundColor) ? cs.backgroundColor : null, pad: num(cs.paddingTop), shadow: cs.boxShadow !== 'none' ? cs.boxShadow : null }; }));
  return { button: button || null, card: card || null };
}
