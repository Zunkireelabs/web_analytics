// STANDARD COMPONENTS: the one universal structure for each component kind, used ONLY when the client's own site shows no such component.
//
//   client has the component  -> its own verified, stored record is reproduced (component-reference.js); nothing here is used
//   client lacks it           -> this module returns a record of the SAME shape (wrapper/row/cells with the same slots), so renderComponent fills it identically
//
// The structure and behaviour are the same for every client; the look is NOT. Every colour, family, size, weight, line height, radius and the container width come from THIS
// client's measured template tokens (design_baselines.tokens, one viewport) and from nothing else: no default palette, no other client's values. Without usable tokens
// there is no standard component either ({ null }), because inventing a look is exactly what the design rules forbid.
// Sizes are px from the measurement, so the protection gate's comparison against the same tokens is exact at both viewports.

const esc = (s) => String(s).replace(/"/g, '&quot;');
const px = (n, d = 0) => `${Math.round((Number(n) || d) * 100) / 100}px`;
const has = (t) => t && (t.p || t.h2) && (t.p?.fontSize || t.h2?.fontSize);

const VW = { mobile: 390, desktop: 1440 }; // the two widths the protection gate measures at

/** A size that is exactly the client's mobile value at 390px and its desktop value at 1440px, and interpolates between (inline styles cannot carry a media query). */
const size = (d, m) => {
  const D = Number(d) || 0; const M = Number(m) || D;
  if (!M || Math.abs(D - M) < 0.5) return px(D);
  return `clamp(${px(Math.min(D, M))},calc(${px(M)} + ${Math.round((D - M) * 100) / 100} * (100vw - ${VW.mobile}px) / ${VW.desktop - VW.mobile}),${px(Math.max(D, M))})`;
};

/** A radius that is exactly the client's mobile value at 390px and its desktop value at 1440px (a radius may legitimately be 0 at one width; `size` cannot say that). */
const rsize = (d, m) => { const D = Number(d) || 0; const M = m == null || !Number.isFinite(Number(m)) ? D : Number(m); return Math.abs(D - M) < 0.5 ? px(D) : `clamp(${px(Math.min(D, M))},calc(${px(M)} + ${Math.round((D - M) * 100) / 100} * (100vw - ${VW.mobile}px) / ${VW.desktop - VW.mobile}),${px(Math.max(D, M))})`; };

/**
 * Pure. The style vocabulary of one client, from its measured tokens: `{ desktop, mobile }` (design_baselines.tokens). Colours, family, weight, radius and container come
 * from desktop; font sizes follow desktop->mobile exactly. null when the tokens cannot carry a look.
 */
export function styleFromTokens(tokens) {
  const d = tokens?.desktop || null; const m = tokens?.mobile || null;
  if (!has(d)) return null;
  const pick = (t) => t || d.p || d.h2; const dp = pick(d.p);
  const text = (k) => {
    const t = d[k] || dp; const mt = m?.[k] || m?.p || null;
    return `font-family:${esc(t.family || dp.family || 'inherit')};font-size:${size(t.fontSize || dp.fontSize, mt?.fontSize)};font-weight:${t.fontWeight || dp.fontWeight || 400};line-height:${t.lineHeightRatio || dp.lineHeightRatio || 1.5};${t.letterSpacingEm ? `letter-spacing:${t.letterSpacingEm}em;` : ''}color:${esc(t.color || dp.color || 'inherit')};margin:0`;
  };
  const em = Number(dp.fontSize) || 16;
  const radius = (d.radii || []).find((r) => r > 0) || 0;
  const mRadius = (m?.radii || []).find((r) => r > 0) || 0;
  // a title inside a card: the client's h3 when it really is smaller than its section headings, else its body text in bold
  const cardTitle = d.h3 && d.h2 && d.h3.fontSize <= d.h2.fontSize * 0.75 ? text('h3') : `${text('p')};font-weight:600;color:${esc((d.h2 || dp).color || 'inherit')}`;
  return {
    cardTitle, p: text('p'), h2: text('h2'), h3: d.h3 ? text('h3') : text('h2'), linkColor: `color:${esc(d.link?.color || dp.color || 'inherit')}`, link: `color:${esc(d.link?.color || dp.color || 'inherit')};text-decoration:underline`,
    // per-role shapes from the client's own measured button / card (tokens.button / tokens.card); the single body radius is only the fallback when none was measured
    // radii follow the client's own value AT EACH WIDTH (its card is 12px on desktop and 8px on a phone: the gate measures both)
    cardRadius: d.card ? `border-radius:${rsize(d.card.radius, m?.card ? m.card.radius : (m ? mRadius : null))};` : (radius ? `border-radius:${rsize(radius, m ? mRadius : null)};` : 'border-radius:0;'),
    cardBox: d.card ? `${d.card.background ? `background:${esc(d.card.background)};` : ''}${d.card.shadow ? `box-shadow:${esc(d.card.shadow)};` : ''}` : '',
    button: d.button ? `display:inline-block;text-decoration:none;background:${esc(d.button.background)};color:${esc(d.button.color)};border-radius:${rsize(d.button.radius, m?.button ? m.button.radius : null)};padding:${px(d.button.padY)} ${px(d.button.padX)};font-weight:${d.button.fontWeight};font-size:${size(d.button.fontSize, m?.button?.fontSize || d.button.fontSize)};font-family:${esc(d.button.family || dp.family || 'inherit')};${d.button.border ? `border:${esc(d.button.border)};` : 'border:0;'}` : null,
    radius: radius ? `border-radius:${rsize(radius, m ? mRadius : null)};` : 'border-radius:0;', // stated even when the client uses none: its global CSS may round tables, cards and boxes
    line: `1px solid color-mix(in srgb, ${esc(dp.color || 'currentColor')} 18%, transparent)`, // a hairline in the client's own text colour
    container: d.containerWidth ? `max-width:${px(d.containerWidth)};margin-left:auto;margin-right:auto;` : '',
    cellPad: `${px(Math.max(6, em * 0.6))} ${px(Math.max(8, em * 0.8))}`, gap: px(Math.max(12, em * 1.25)),
  };
}

const section = (st, inner) => `<section style="padding:${st.gap} 0;${st.container}box-sizing:border-box;max-width:100%">${inner}</section>`;

const BUILD = {
  // no heading of its own: the page supplies one in its own language, exactly as the previous default FAQ did
  faq: (st) => ({
    wrapper: section(st, `<div>{{ROWS}}</div>`),
    row: `<details style="border-bottom:${st.line};padding:${px(parseFloat(st.gap) / 2)} 0"><summary style="${st.h3};cursor:pointer">{{QUESTION}}</summary><p style="${st.p};margin-top:${px(parseFloat(st.gap) / 2)}">{{ANSWER}}</p></details>`,
  }),
  cards: (st) => ({
    wrapper: section(st, `<h2 style="${st.h2};margin-bottom:${st.gap}">{{HEADING}}</h2><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,260px),1fr));gap:${st.gap}">{{ROWS}}</div>`),
    row: `<a href="{{URL}}" style="display:block;text-decoration:none;${st.linkColor};border:${st.line};${st.cardRadius}${st.cardBox}padding:${st.gap};box-sizing:border-box"><h3 style="${st.h3};margin-bottom:${px(parseFloat(st.gap) / 3)}">{{TITLE}}</h3><p style="${st.p}">{{TEXT}}</p></a>`,
  }),
  'related-links': (st) => ({
    wrapper: section(st, `<h2 style="${st.h2};margin-bottom:${st.gap}">{{HEADING}}</h2><ul style="list-style:none;margin:0;padding:0">{{ROWS}}</ul>`),
    row: `<li style="padding:${px(parseFloat(st.gap) / 4)} 0"><a href="{{URL}}" style="${st.p};${st.link}">{{TITLE}}</a></li>`,
  }),
  table: (st) => ({
    // the scroll wrapper is what keeps a wide table inside the screen at 390px
    wrapper: `<div style="overflow-x:auto;max-width:100%;${st.container}-webkit-overflow-scrolling:touch;${st.radius}"><table style="border-collapse:collapse;width:100%;${st.radius}"><thead><tr style="border-bottom:${st.line}">{{HEAD}}</tr></thead><tbody>{{ROWS}}</tbody></table></div>`,
    row: `<tr style="border-bottom:${st.line}">{{CELLS}}</tr>`,
    cells: {
      head: [`<th scope="col" style="${st.p};font-weight:700;text-align:left;padding:${st.cellPad};${st.radius}">{{CELL}}</th>`, `<th scope="col" style="${st.p};font-weight:700;text-align:left;padding:${st.cellPad};${st.radius}">{{CELL}}</th>`],
      body: [`<th scope="row" style="${st.p};font-weight:600;text-align:left;padding:${st.cellPad};${st.radius}">{{CELL}}</th>`, `<td style="${st.p};text-align:left;padding:${st.cellPad};${st.radius}">{{CELL}}</td>`],
    },
  }),
  cta: (st) => ({
    wrapper: section(st, `<div style="border:${st.line};${st.cardRadius}${st.cardBox}padding:${st.gap};box-sizing:border-box"><h2 style="${st.h2};margin-bottom:${px(parseFloat(st.gap) / 2)}">{{HEADING}}</h2><p style="${st.p};margin-bottom:${st.gap}">{{TEXT}}</p><a href="{{LINK_URL}}" style="${st.button ? st.button : `${st.p};${st.link};font-weight:700`}">{{LINK_TEXT}}</a></div>`),
  }),
  // Several added sections as ONE section of the page: one heading with its text, the rest as cards with small titles (owner, 2026-12-27: three full-size headings in a row broke the
  // design of superrank.si and a Chayce city page). The width keeps a phone margin when the block is not inside a padded container, and adds none when it is.
  // Styled from the page itself (page-look.js), not from the site-wide tokens.
  'section-group': (st, tokens) => {
    const d = tokens.desktop; const m = tokens.mobile || {}; const gap = parseFloat(st.gap); const pad = d.sectionPad || gap * 2;
    const card = d.card ? `border:${esc(d.card.border || 'none')};${st.cardRadius}${st.cardBox}` : `border:${st.line};${st.cardRadius}`;
    const a = d.accent; const soft = (o) => `rgba(${a.join(', ')}, ${o})`; const inner = esc(d.card?.background || 'transparent');
    const pill = a ? `color:${esc(d.accentText || 'inherit')};background:${soft(0.08)}` : `color:inherit;border:${st.line}`;
    const small = (r) => `font-size:${px(Math.max(12, Math.round(((d.p && d.p.fontSize) || 16) * r)))};line-height:1.4`;
    const gutter = Math.max(16, m.containerWidth ? Math.round((VW.mobile - m.containerWidth) / 2) : 0);
    // under full-size text a heading may not be smaller than that text (a card title may)
    const title = (d.h3?.fontSize || 0) < (d.p?.fontSize || 0) ? `${st.p};font-weight:600;color:${esc((d.h2 || d.p).color || 'inherit')}` : st.cardTitle;
    const band = (inner, intro) => `<section style="${d.tint ? `background:${esc(d.tint)};` : ''}padding:${size(pad, m.sectionPad)} 0;${d.sectionLine ? `border-top:${esc(d.sectionLine)};` : ''}"><div style="${st.container || 'margin-left:auto;margin-right:auto;'}width:min(100%,calc(100vw - ${gutter * 2}px));box-sizing:border-box"><div style="max-width:760px${d.align === 'center' ? `;margin-left:auto;margin-right:auto${intro}` : ''}"><h2 style="${st.h2}${d.align === 'center' ? ';text-align:center' : ''}">{{HEADING}}</h2>{{INTRO}}${inner}</div></section>`;
    return {
      wrapper: band(`</div><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr));gap:${st.gap};margin-top:${px(gap * 2)}">{{ROWS}}</div>`, ';text-align:center'),
      stack: band('{{ROWS}}</div>', ''),
      block: `<div style="margin-top:${px(gap * 1.5)}"><h3 style="${title}">{{TITLE}}</h3>{{BODY}}</div>`,
      panel: `<ul style="list-style:none;margin:0 0 ${st.gap};padding:0;border:${st.line};${st.cardRadius}background:${inner};overflow:hidden">{{POINTS}}</ul>`,
      point: `<li style="${st.p};${small(0.85)};display:flex;justify-content:space-between;align-items:center;gap:12px;margin:0;padding:10px 14px;border-bottom:${st.line}"><span>{{LABEL}}</span><span style="${small(0.8)};flex:none;padding:2px 8px;border-radius:6px;font-weight:600;${pill}">{{VALUE}}</span></li>`,
      row: `<div style="${card}padding:${px(gap * 1.4)};box-sizing:border-box">{{PANEL}}${a ? `<span style="${st.p};${small(0.8)};display:inline-block;margin:0 0 ${px(gap / 2)};padding:4px 8px;border-radius:8px;font-weight:600;${pill}">{{N}}</span>` : ''}<h3 style="${st.cardTitle}">{{TITLE}}</h3>{{BODY}}</div>`,
      para: `<p style="${st.p};margin-top:${px(gap / 2)}">{{TEXT}}</p>`,
    };
  },
  'content-section': (st) => ({
    wrapper: section(st, `<h2 style="${st.h2};margin-bottom:${st.gap}">{{HEADING}}</h2>{{BODY}}`),
    row: `<p style="${st.p};margin-bottom:${px(parseFloat(st.gap) / 1.5)}">{{TEXT}}</p>`,
  }),
};

/** Pure. The universal component of `kind` styled from `tokens` ({ desktop, mobile }), as a record renderComponent can fill. null when the kind is unknown or the tokens carry no look. */
export function standardComponent(kind, tokens) {
  const st = styleFromTokens(tokens);
  if (!st || !BUILD[kind]) return null;
  return { status: 'standard', source: 'standard', kind, behaviour: null, ...BUILD[kind](st, tokens), ...(kind === 'table' ? { columns: null } : {}) };
}

/**
 * Pure. The component to render `kind` with, and where it came from. The client's own verified one ALWAYS wins; the standard one is used only when there is none.
 * @returns {{ rec:object, via:'native'|'standard' } | null}
 */
export function resolveComponent(kind, stored, tokens) {
  if (stored?.wrapper) return { rec: stored, via: 'native' };
  const rec = standardComponent(kind, tokens);
  return rec ? { rec, via: 'standard' } : null;
}
