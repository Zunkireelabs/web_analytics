// RENDER content into a stored component: slot substitution only. No class is interpreted, no style is invented; every value is HTML-escaped and every URL
// is checked. A component that lacks something the content needs (an image, a link) is NOT filled with a placeholder: it returns { ok:false, reason }.
// `probe: true` keeps the data-vrole markers the browser verifier pairs with the original; real output never carries them.
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const safeUrl = (u) => (typeof u === 'string' && /^(https?:\/\/|\/|#|mailto:|tel:)/i.test(u.trim()) ? esc(u.trim()) : null);
const safeImage = (u) => (typeof u === 'string' && /^data:image\/(png|jpe?g|gif|webp|avif|svg\+xml)[;,]/i.test(u.trim()) ? esc(u.trim()) : safeUrl(u));
const fill = (t, vars) => Object.entries(vars).reduce((s, [k, v]) => s.split(`{{${k}}}`).join(v), t);
const strip = (h) => h.replace(/ data-vrole="[^"]*"/g, '');
const nonEmpty = (v) => typeof v === 'string' && v.trim().length > 0;

// Behaviour for a JS-driven accordion (aria-expanded button + panel), delivered as ONE inline onclick on the block's container (event delegation), never as a <script>.
// Why: the implementer puts blocks into Next.js/JSX pages through dangerouslySetInnerHTML, and a browser does not run a <script> set through innerHTML, which is how React
// writes that prop on every client-side render/navigation: a script would work on the first server-rendered load and die after the first <Link> click. An inline handler
// attribute works on all three (server HTML, hydration, innerHTML). The state changes are the ones OBSERVED on the site's own component (component-verify.js
// captureAccordionInPage): per element, classes added/removed when open, attributes, aria-expanded and the inline height. Plain ES5, single quotes only (it lives in an attribute).
export const ACCORDION_HANDLER = "var b=event.target.closest('[aria-expanded]');if(!b)return;var r=this,i=b.closest('[data-seoai-acc-item]');if(!i)return;var c=JSON.parse(r.getAttribute('data-seoai-acc')),o=b.getAttribute('aria-expanded')!=='true';function els(x){return [x].concat([].slice.call(x.querySelectorAll('*')))}function set(x,o){var e=els(x);c.d.forEach(function(d){var n=e[d.i];if(!n)return;(o?d.a:d.r).forEach(function(k){n.classList.add(k)});(o?d.r:d.a).forEach(function(k){n.classList.remove(k)});if(d.x)n.setAttribute('aria-expanded',o?'true':'false');if(d.t)Object.keys(d.t).forEach(function(k){var v=d.t[k][o?1:0];if(v===null)n.removeAttribute(k);else n.setAttribute(k,v)});if(d.h)n.style.height=o?n.scrollHeight+'px':'0';else if(d.s)n.setAttribute('style',d.s[o?1:0])})}if(o){if(c.single)[].forEach.call(r.querySelectorAll('[data-seoai-acc-item]'),function(x){if(x!==i)set(x,false)})}set(i,o)";

/** @returns {{ok:true, html:string} | {ok:false, reason:string}} */
export function renderComponent(kind, rec, content, { probe = false } = {}) {
  // the original's coloured band, carried with it (inline, from the client's own measured section); never during verification, which compares the bare component
  const b = !probe && rec?.band && (rec.band.bg || rec.band.image) ? rec.band : null;
  const TAG = (t) => (['div', 'section', 'article'].includes(t) ? t : 'div'); const CLS = (c) => (c ? ` class="${esc(c)}"` : '');
  const band = (h) => {
    if (!b) return h;
    const st = [b.bg && `background-color:${b.bg}`, b.image && `background-image:${b.image}`, b.color && `color:${b.color}`, b.padTop && `padding-top:${b.padTop}px`, b.padBottom && `padding-bottom:${b.padBottom}px`].filter(Boolean).join(';').replace(/"/g, "'");
    const mids = (b.mids || []).map((m) => [`<${TAG(m.tag)}${CLS(m.cls)}>`, `</${TAG(m.tag)}>`]);
    return `<${TAG(b.tag)}${CLS(b.cls)} style="${st}">${mids.map((m) => m[0]).join('')}${h}${mids.reverse().map((m) => m[1]).join('')}</${TAG(b.tag)}>`;
  };
  const done = (h) => ({ ok: true, html: probe ? h : band(strip(h)) });
  const no = (reason) => ({ ok: false, reason });
  if (!rec || !rec.wrapper) return no('no-component');
  const heading = (w) => { if (!w.includes('{{HEADING}}')) return { w }; return nonEmpty(content?.heading) ? { w: fill(w, { HEADING: esc(content.heading) }) } : { err: 'needs-heading' }; };

  if (kind === 'faq') {
    const items = content?.items;
    if (!Array.isArray(items) || !items.length || items.some((i) => !nonEmpty(i.question) || !nonEmpty(i.answer))) return no('needs-question-and-answer');
    const rows = items.map((i, n) => fill(rec.row, { QUESTION: esc(i.question), ANSWER: esc(i.answer), N: String(n + 1) })).join('\n');
    const acc = rec.behaviour ? esc(JSON.stringify(rec.behaviour)) : '';
    return done(fill(rec.wrapper, { ROWS: rows, ACC: acc, ONCLICK: rec.behaviour ? esc(ACCORDION_HANDLER) : '' }));
  }
  if (kind === 'cards' || kind === 'related-links') {
    const items = content?.items;
    if (!Array.isArray(items) || !items.length) return no('needs-items');
    const rows = [];
    for (const i of items) {
      if (!nonEmpty(i.title)) return no('needs-title');
      if (rec.row.includes('{{TEXT}}') && !nonEmpty(i.text)) return no('needs-text');
      const url = rec.row.includes('{{URL}}') ? safeUrl(i.url) : ''; if (url === null) return no('needs-valid-url');
      const img = rec.row.includes('{{IMAGE}}') ? safeImage(i.image) : ''; if (img === null) return no('needs-image');
      rows.push(fill(rec.row, { TITLE: esc(i.title), TEXT: esc(i.text), URL: url, IMAGE: img }));
    }
    const h = heading(rec.wrapper); if (h.err) return no(h.err);
    return done(fill(h.w, { ROWS: rows.join('\n') }));
  }
  if (kind === 'table') {
    const { headers, rows } = content || {};
    if (!Array.isArray(headers) || !Array.isArray(rows) || !rows.length || headers.length < 2 || rows.some((r) => !Array.isArray(r) || r.length !== headers.length)) return no('needs-headers-and-equal-rows');
    const cell = (tpls, i, v) => fill(tpls[i === 0 ? 0 : 1], { CELL: esc(v) });
    const head = headers.map((v, i) => cell(rec.cells.head, i, v)).join('');
    const body = rows.map((r) => fill(rec.row, { CELLS: r.map((v, i) => cell(rec.cells.body, i, v)).join('') })).join('\n');
    return done(fill(rec.wrapper, { HEAD: head, ROWS: body }));
  }
  if (kind === 'cta') {
    const c = content || {};
    if (!nonEmpty(c.heading) || !nonEmpty(c.text) || (rec.wrapper.includes('{{LINK_TEXT}}') && !nonEmpty(c.linkText))) return no('needs-heading-text-and-link-text');
    const url = safeUrl(c.linkUrl); if (!url) return no('needs-valid-url');
    return done(fill(rec.wrapper, { HEADING: esc(c.heading), TEXT: esc(c.text), LINK_TEXT: esc(c.linkText), LINK_URL: url }));
  }
  if (kind === 'content-section') {
    const c = content || {};
    // paragraphsHtml: the caller already escaped them (inline <strong>/<em> only); paragraphs: plain text, escaped here
    const paras = Array.isArray(c.paragraphsHtml) ? c.paragraphsHtml : Array.isArray(c.paragraphs) ? c.paragraphs.map(esc) : null;
    if (!nonEmpty(c.heading) || !paras || !paras.length || paras.some((p) => !nonEmpty(p))) return no('needs-heading-and-paragraphs');
    return done(fill(rec.wrapper, { HEADING: esc(c.heading), BODY: paras.map((p) => fill(rec.row, { TEXT: p })).join('\n') }));
  }
  if (kind === 'section-group') {
    const [first, ...rest] = Array.isArray(content?.sections) ? content.sections : [];
    if (content?.stacked) { // bodies are the caller's own finished markup
      if (!first || [first, ...rest].some((s) => !nonEmpty(s.heading) || !nonEmpty(s.bodyHtml))) return no('needs-sections-with-text');
      return done(fill(rec.stack, { HEADING: esc(first.heading), INTRO: first.bodyHtml, ROWS: rest.map((s) => fill(rec.block, { TITLE: esc(s.heading), BODY: s.bodyHtml })).join('\n') }));
    }
    if (!rest.length || [first, ...rest].some((s) => !nonEmpty(s.heading) || !s.paragraphsHtml?.length)) return no('needs-two-sections-with-text');
    // a panel on some cards only looks unfinished, so it is drawn on all of them or none
    const panels = rest.every((s) => s.points?.length);
    const panel = (s) => (panels ? fill(rec.panel, { POINTS: s.points.map((p) => fill(rec.point, { LABEL: esc(p.label), VALUE: esc(p.value) })).join('') }) : '');
    const body = (s) => s.paragraphsHtml.map((p) => fill(rec.para, { TEXT: p })).join('');
    return done(fill(rec.wrapper, { HEADING: esc(first.heading), INTRO: body(first), ROWS: rest.map((s, i) => fill(rec.row, { PANEL: panel(s), N: String(i + 1).padStart(2, '0'), TITLE: esc(s.heading), BODY: body(s) })).join('\n') }));
  }
  return no('unknown-kind');
}

/** Sample content for verification: the original's own shapes with obviously-synthetic text, so leaked original text is detectable. */
// Verification-only picture for a native card that has an image slot: without one the card could never be rendered and its native reference was lost as 'needs-image' (never shipped).
const PROBE_IMAGE = 'data:image/svg+xml;charset=utf-8,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22 width=%22600%22 height=%22400%22%3E%3Crect width=%22600%22 height=%22400%22 fill=%22%23cccccc%22/%3E%3C/svg%3E';
export function verificationContent(kind, rec) {
  const T = 'Verification title for the design check'; const P = 'Verification paragraph text that is long enough to wrap onto a second line so size, colour and spacing can be compared properly.';
  const s = rec.sample || {};
  if (kind === 'faq') return { items: [{ question: 'Verification question for the design check?', answer: P }, { question: 'Second verification question?', answer: P }] };
  if (kind === 'cards') return { heading: 'Verification heading', items: [1, 2, 3].map((n) => ({ title: `${T} ${n}`, text: P, url: '/verification', image: safeImage(s.image) ? s.image : (String(rec.row || '').includes('{{IMAGE}}') ? PROBE_IMAGE : undefined) })) }; // the original's own picture only when it is a URL a generated block may carry: a page-relative path (../../images/b1.jpg) is not one
  if (kind === 'related-links') return { heading: 'Related verification guides', items: [1, 2, 3].map((n) => ({ title: `${T} ${n}`, url: '/verification' })) };
  if (kind === 'table') { const cols = rec.columns || 2; return { headers: Array.from({ length: cols }, (_, i) => `Verify head ${i + 1}`), rows: [1, 2].map((r) => Array.from({ length: cols }, (_, i) => `Verify cell ${r}.${i + 1}`)) }; }
  if (kind === 'cta') return { heading: 'Verification call to action', text: P, linkText: 'Verify link', linkUrl: '/verification' };
  if (kind === 'content-section') return { heading: 'Verification section heading', paragraphs: [P, `${P} Second paragraph.`] };
  return null;
}
