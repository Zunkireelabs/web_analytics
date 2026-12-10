// LANDING PAGES FOR A "CONVERTED" STATIC SITE (real case: MOBILISE, Eleventy), in the three layouts the owner approved on 2026-12-09:
//   offer      the Services page look: dark hero + 3-5 stacked coloured cards            (reference page: src/services/index.njk)
//   guide      the location-page look: outlined-word hero, fact tiles, numbered rows,
//              service pills, related reading                                              (reference page: src/locations/<city>/index.njk)
//   checklist  the Compare-page look: outlined-word hero, 6 numbered check cards, stat band (reference page: src/compare/index.njk)
// All three end in ONE identical call-to-action (.landing-cta), added as a small block of rules to the page's head file because the site's three
// page families each ship their own stylesheet and none of them carries the same CTA rules.
//
// Like converted-blog-page.js, a page is made by COPYING a real page of the site (its front matter, nav/footer, scripts, head file) and replacing only
// what belongs to the new page: everything inside <main>, the title/description/address and the head file's tags. Every relative address in the copy is
// re-based from the reference page's folder to the new page's folder (a /services/ page copied to /solutions/<slug>/ is one level deeper, so
// "style.css" must become "../../services/style.css"). Pure string work; the caller reads the reference files and writes the results.
// Safety: refuses (nothing written) when the reference lacks the shape relied on, and when any distinctive text of the reference is left in the result.

import { fmValue, setFmValue } from './converted-blog-page.js';

export const LANDING_LAYOUTS = Object.freeze(['offer', 'guide', 'checklist']);
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const jsonStr = (s) => JSON.stringify(String(s));
const fail = (reason, error) => ({ ok: false, reason, error });
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** The one call-to-action all three layouts share. `main section...` and !important beat the services sheet's own `section` padding on phones. */
export const LANDING_CTA_CSS = `<style id="landing-cta">
.landing-quote{margin:0;padding:28px 0 28px 30px;border-left:5px solid var(--teal);color:var(--black);font-size:clamp(22px,3vw,32px);font-weight:700;letter-spacing:-.025em;line-height:1.35}
main section.landing-cta{padding:60px 0 100px!important;background:#fff}
.landing-cta .blog-cta{max-width:1104px;margin:0 auto;padding:64px 8%;background:var(--black);color:#fff;border-radius:32px;text-align:center}
.landing-cta .blog-cta h2{font-size:var(--size-h1);font-weight:800;letter-spacing:-1px;line-height:var(--lh-display);margin:0 0 16px;color:#fff}
.landing-cta .blog-cta h2 span{color:transparent;-webkit-text-stroke:1.5px #fff}
.landing-cta .blog-cta p{color:#bbb;font-size:var(--size-p);line-height:var(--lh-p);margin:0 0 28px}
.landing-cta .blog-cta .btn-main{margin-top:0;display:inline-block;padding:18px 36px;border-radius:999px;background:var(--teal);color:#fff;font-weight:800;text-decoration:none;font-size:13.6px;letter-spacing:1px;text-transform:uppercase}
@media (max-width:768px){.landing-cta .blog-cta{margin:0 5%;padding:40px 6%;border-radius:24px}.landing-cta .blog-cta h2{font-size:clamp(40px,8vw,56px)}.landing-cta .blog-cta p{font-size:16px}}
</style>`;

const ctaBlock = (base) => `<section class="landing-cta">
            <div class="blog-cta"><h2>Ready to <span>MOBILISE?</span></h2><p>Talk to the team about strategy, creative and execution for your next campaign.</p><a href="${base}contact/" class="btn-main">Connect with our team</a></div>
        </section>`;

const faqBlock = (items, wrapClass, sectionClass) => items.length ? `<section class="faq-sec ${sectionClass}" id="faq">
            <div class="${wrapClass}">
                <span class="eyebrow">FAQ</span>
                <h2>Frequently asked questions</h2>${items.map((i) => `<details><summary>${esc(i.question)}</summary><p>${esc(i.answer)}</p></details>`).join('')}
            </div>
        </section>` : '';

/** "Dark social attribution" -> `Dark social <span>attribution</span>`: the site's outlined last word. */
function outlined(title) {
  const words = clean(title).split(' '); if (words.length < 2) return esc(title);
  const last = words.pop(); return `${esc(words.join(' '))} <span>${esc(last)}</span>`;
}
/** Break a card heading after about half its words, like the site's own ("Full Service <br>Marketing"). */
function cardHeading(h) {
  const w = clean(h).split(' '); if (w.length < 2) return esc(h);
  const at = Math.ceil(w.length / 2); return `${esc(w.slice(0, at).join(' '))} <br>${esc(w.slice(at).join(' '))}`;
}
const CARD_CLASSES = ['white-card', 'gray-card', 'teal-card', 'black-card', 'white-card']; // the site's own cycle; colours come from :nth-child
const slugOf = (s) => clean(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

// ---- the three layouts. Each returns the inside of <main>.
const LAYOUT = {
  offer(c, base, ref) {
    const cards = c.sections.map((s, i) => {
      const white = i === 2 || i === 3 ? ' class="white-text"' : '';
      const bullets = (s.bullets || []).length ? `\n                        <ul class="service-points">${s.bullets.map((b) => `\n                            <li>${esc(b)}</li>`).join('')}\n                        </ul>` : '';
      return `                <article class="s-card ${CARD_CLASSES[i]}" id="${esc(slugOf(s.heading))}">
                    <div class="card-inner">
                        <span class="c-num">0${i + 1}</span>
                        <h2${white}>${cardHeading(s.heading)}</h2>
                        <p${white}>${esc(s.body)}</p>${bullets}
                    </div>
                </article>`;
    }).join('\n\n');
    return `
        <section class="services-hero">
            <div class="container">
                <h1 class="hero-title"><span>${esc(c.headline)}</span></h1>
                <p class="hero-sub">${esc(c.subheadline)}</p>
            </div>
        </section>

        <section class="stack-section">
            <div class="stack-cards">

${cards}
            </div>
        </section>

        ${ref.keep.where || ''}
        ${faqBlock(c.faqItems, 'container', '')}

        ${ctaBlock(base)}
    `;
  },
  guide(c, base) {
    // Two looks so neighbouring essays differ: the headline's checksum picks the at-a-glance tiles or the blog's teal pull-quote (only when the draft carries one).
    const quoted = !!c.pullQuote && [...String(c.headline)].reduce((a, ch) => a + ch.charCodeAt(0), 0) % 2 === 1;
    const tiles = quoted ? '' : (c.tiles || []).slice(0, 4).map((t) => `<div class="city-tile"><span class="eyebrow">${esc(t.label)}</span><p>${esc(t.text)}</p></div>`).join('\n                    ');
    const rows = c.sections.map((s, i) => `<div class="city-row"><div class="city-row-head"><span class="eyebrow">0${i + 1}</span><h3>${esc(s.heading)}</h3></div><p>${esc(s.body)}</p></div>`).join('\n                ');
    const pills = (c.relatedServices || []).map((x) => `<a class="studio-pill outline" href="${base}services/">${esc(x)}</a>`).join('');
    const related = (c.related || []).slice(0, 2).map((r) => `<a class="hub-card city-rel" href="${base}${esc(String(r.href).replace(/^\/+/, ''))}"><span class="hub-badge">Insight</span><h3>${esc(r.title)}</h3><span class="hub-link">Read the article</span></a>`).join('');
    return `
        <section class="hub-hero">
            <div class="hub-wrap">
                <span class="eyebrow">${esc(c.eyebrow || 'Insights')}</span>
                <h1>${outlined(c.headline)}</h1>
                <p class="hub-sub">${esc(c.subheadline)}</p>
            </div>
        </section>
${quoted ? `
        <section class="hub-section city-info">
            <div class="hub-wrap">
                <blockquote class="landing-quote">${esc(c.pullQuote)}</blockquote>
            </div>
        </section>
` : ''}${tiles ? `
        <section class="hub-section city-info">
            <div class="hub-wrap">
                <div class="city-tiles">${tiles}</div>
            </div>
        </section>
` : ''}
        <section class="hub-section city-about">
            <div class="hub-wrap">
                <span class="eyebrow">${esc(c.sectionEyebrow || 'The topic')}</span>
                <h2>${esc(c.sectionHeading || c.headline)}</h2>
                <div class="city-rows">${rows}</div>
            </div>
        </section>
${pills ? `
        <section class="hub-section hub-map">
            <div class="hub-wrap">
                <span class="eyebrow">Services</span>
                <h2>How MOBILISE can help</h2>
                <div class="studio-links">${pills}</div>
            </div>
        </section>
` : ''}${related ? `
        <section class="hub-section">
            <div class="hub-wrap">
                <span class="eyebrow">Related reading</span>
                <h2>More to read</h2>
                <div class="hub-grid">${related}</div>
            </div>
        </section>
` : ''}
        ${faqBlock(c.faqItems, 'hub-wrap', 'hub-section')}

        ${ctaBlock(base)}
    `;
  },
  checklist(c, base, ref) {
    const cards = c.sections.map((s, i) => `<article class="crit-card"><span class="eyebrow">0${i + 1}</span><h3>${esc(s.heading)}</h3><p>${esc(s.body)}</p></article>`).join('');
    return `
        <section class="cmp-hero">
            <div class="cmp-wrap">
                <span class="eyebrow">${esc(c.eyebrow || 'Checklist')}</span>
                <h1>${outlined(c.headline)}</h1>
                <p class="cmp-sub">${esc(c.subheadline)}</p>
            </div>
        </section>

        <section class="cmp-section">
            <div class="cmp-wrap">
                <span class="eyebrow">${esc(c.sectionEyebrow || 'What to check')}</span>
                <h2>${esc(c.sectionHeading || 'The checks')}</h2>
                <div class="crit-grid">${cards}</div>
            </div>
        </section>

        ${ref.keep.facts || ''}
        ${faqBlock(c.faqItems, 'cmp-wrap', 'cmp-section')}

        ${ctaBlock(base)}
    `;
  },
};

/** The inside of <main> for a draft, with its relative links written for a page whose root is `base`. `keep` = the reference's own kept blocks (where-sec, facts). Used by the build and by the draft preview. */
export const renderLandingMain = (content, base, keep = {}) => LAYOUT[content.layout](content, base, { keep });

const COUNTS = { offer: [3, 5], guide: [3, 5], checklist: [4, 8] };

/** What a landing page must carry, per layout. Returns an error string or null. */
export function landingContentProblem(c) {
  if (!c || !LANDING_LAYOUTS.includes(c.layout)) return `layout must be one of ${LANDING_LAYOUTS.join(', ')}`;
  if (!clean(c.headline) || !clean(c.subheadline)) return 'a headline and a subheadline are required';
  const [min, max] = COUNTS[c.layout]; const n = (c.sections || []).filter((s) => clean(s?.heading) && clean(s?.body)).length;
  if (n < min || n > max || n !== (c.sections || []).length) return `${c.layout} needs ${min}-${max} sections, each with a heading and a body (got ${(c.sections || []).length})`;
  if (!clean(c.metaTitle) || !clean(c.metaDescription)) return 'a metaTitle and metaDescription are required';
  return null;
}

/** Re-bases every relative href/src/data-path in `html` from the folder of the reference page to the folder of the new page. */
export function rebaseRelative(html, fromUrl, toUrl, origin = 'https://x.invalid') {
  const re = /\b(href|src|data-path)="([^"]*)"/g;
  return String(html).replace(re, (m, attr, val) => {
    if (!val || /^(?:[a-z][a-z0-9+.-]*:|\/\/|#|\{|\/)/i.test(val)) return m;   // absolute, protocol, anchor, template tag, root-relative
    const abs = new URL(val, origin + fromUrl);
    const from = abs.pathname.split('/'); const to = toUrl.split('/');
    // relative path from the new page's folder to the target
    const toDir = to.slice(0, -1); const target = from; let i = 0;
    while (i < toDir.length && i < target.length - 1 && toDir[i] === target[i]) i += 1;
    const up = toDir.length - i; const rest = target.slice(i).join('/');
    return `${attr}="${'../'.repeat(up)}${rest}${abs.search}${abs.hash}"`;
  });
}

const swapMeta = (h, attr, name, value) => h.replace(new RegExp(`(<meta\\s+${attr}="${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s+content=")[^"]*(")`, 'g'), (_m, a, b) => `${a}${esc(value)}${b}`);

/**
 * @param reference { page, head }  the reference page (front matter + body) and its head file, as read from the repo
 * @param content   { layout, headline, eyebrow?, subheadline, sections[{heading, body, bullets?}], tiles?, relatedServices?, related?, faqItems[], metaTitle, metaDescription, sectionHeading? }
 * @param target    { slug, urlPattern: '/solutions/{slug}/' }
 */
export function buildConvertedLandingPage({ reference, content, target, origin, today = new Date().toISOString().slice(0, 10) }) {
  const problem = landingContentProblem(content); if (problem) return fail('no-content', problem);
  const m = FRONT.exec(reference?.page || ''); if (!m) return fail('reference-shape', 'The reference page has no front matter block.');
  const fm = m[1]; const body = reference.page.slice(m[0].length);
  const missing = ['layout', 'permalink', 'headInclude', 'title', 'description', 'componentBase', 'documentStart'].filter((k) => fmValue(fm, k) == null);
  if (missing.length) return fail('reference-shape', `The reference page's front matter lacks: ${missing.join(', ')}.`);
  const refPermalink = fmValue(fm, 'permalink'); const refUrl = refPermalink.replace(/index\.html$/, '');
  const mainOpen = /<main\b[^>]*>/.exec(body); const mainEnd = body.lastIndexOf('</main>');
  if (!mainOpen || mainEnd < mainOpen.index) return fail('reference-shape', 'The reference page has no <main> element.');
  if (!reference.head || !reference.head.includes(`${origin}${refUrl}`)) return fail('reference-shape', 'The reference page\'s head file does not describe the reference page.');

  const url = String(target.urlPattern || '/solutions/{slug}/').replace('{slug}', target.slug);
  const newBase = '../'.repeat(url.split('/').filter(Boolean).length);
  const refInner = body.slice(mainOpen.index + mainOpen[0].length, mainEnd);
  // Blocks of the reference kept as they are (the site's own "where we work" strip, its stat band), so the page still looks like the site's own.
  const keep = {
    where: (/<section class="where-sec"[\s\S]*?<\/section>/.exec(refInner) || [''])[0],
    facts: (/<section class="cmp-facts">[\s\S]*?<\/section>/.exec(refInner) || [''])[0],
  };
  // The kept blocks' own relative links are re-based; the generated markup is already relative to the new page.
  const inner = LAYOUT[content.layout](content, newBase, { keep: { where: rebaseRelative(keep.where, refUrl, url), facts: rebaseRelative(keep.facts, refUrl, url) } });

  // ---- front matter
  const permalink = `${url}index.html`; const headInclude = fmValue(fm, 'headInclude').replace(/[^/]+$/, `solution-${target.slug}-index.njk`);
  const title = clean(content.metaTitle).includes('MOBILISE') ? clean(content.metaTitle) : `${clean(content.metaTitle)} | MOBILISE`;
  let nf = fm;
  for (const [k, v] of [['permalink', permalink], ['headInclude', headInclude], ['title', title], ['description', clean(content.metaDescription)], ['componentBase', newBase]]) {
    nf = setFmValue(nf, k, v); if (nf == null) return fail('reference-shape', `Could not set "${k}" in the front matter.`);
  }

  // ---- page: the reference's shell with its relative addresses re-based, the new inner
  const before = rebaseRelative(body.slice(0, mainOpen.index), refUrl, url);
  const after = rebaseRelative(body.slice(mainEnd), refUrl, url);
  const page = `---\n${nf}\n---\n${before}${mainOpen[0]}${inner}${after}`;

  // ---- head file: re-based, new address/title/description, the reference's own structured data replaced by this page's
  const newUrl = `${origin}${url}`;
  let head = rebaseRelative(reference.head, refUrl, url).split(`${origin}${refUrl}`).join(newUrl);
  head = swapMeta(head, 'property', 'og:title', title); head = swapMeta(head, 'name', 'twitter:title', title);
  head = swapMeta(head, 'property', 'og:description', clean(content.metaDescription)); head = swapMeta(head, 'name', 'twitter:description', clean(content.metaDescription));
  head = head.replace(/(<meta\s+name="description"\s+content=")[^"]*(")/, (_m, a, b) => `${a}${esc(clean(content.metaDescription))}${b}`);
  head = head.replace(/(<title>)[\s\S]*?(<\/title>)/, (_m, a, b) => `${a}${esc(title)}${b}`);
  head = head.replace(/(<link rel="canonical" href=")[^"]*(")/, (_m, a, b) => `${a}${newUrl}${b}`);
  head = head.replace(/[ \t]*<script type="application\/ld\+json">[\s\S]*?<\/script>\r?\n?/g, '');
  const ld = [{ '@context': 'https://schema.org', '@type': 'WebPage', '@id': `${newUrl}#webpage`, url: newUrl, name: title, description: clean(content.metaDescription), dateModified: today },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home', item: `${origin}/` }, { '@type': 'ListItem', position: 2, name: clean(content.headline), item: newUrl }] },
    ...(content.faqItems?.length ? [{ '@context': 'https://schema.org', '@type': 'FAQPage', '@id': `${newUrl}#faq`, mainEntity: content.faqItems.map((q) => ({ '@type': 'Question', name: clean(q.question), acceptedAnswer: { '@type': 'Answer', text: clean(q.answer) } })) }] : [])];
  head = `${head.replace(/\s+$/, '')}\n${ld.map((o) => `    <script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`).join('\n')}\n    ${LANDING_CTA_CSS}\n`;

  // ---- nothing of the reference page may be left in what we made
  const refH1 = clean((/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(refInner) || [, ''])[1].replace(/<[^>]+>/g, ''));
  const refTitle = fmValue(fm, 'title'); const refDescription = fmValue(fm, 'description');
  const leftovers = [refH1, refTitle, refDescription, `${origin}${refUrl}`].filter((t) => t && t.length >= 6).filter((t) => `${nf}\n${inner}\n${head}`.includes(t));
  if (leftovers.length) return fail('leftover', `Text of the reference page is still present in the new page: ${leftovers.map((t) => `"${t.slice(0, 40)}"`).join(', ')}.`);

  return { ok: true, page, head, headIncludePath: headInclude, url, permalink };
}
