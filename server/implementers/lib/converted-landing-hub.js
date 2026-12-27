// THE LISTING PAGE FOR LANDING PAGES ("/solutions/") on a converted static site (MOBILISE). Made by copying the site's own hub page (src/locations/index.njk: hero, card grid,
// call-to-action) and its head file, so it looks like the site's other hubs. The first approved landing page creates it; each later one adds its card. Pure string work: the caller
// reads the files and writes the results. Configured as newContentTargets["landing-page"].hub:
//   { path: "src/solutions/index.njk", referencePage: "src/locations/index.njk", title, description, eyebrow, headline, subheadline, linkLabel? }
// The reference hub must sit at the same folder depth as the new hub (both are one level under the site root), so ../ addresses hold; a file beside the reference (its style.css) is re-based.

import { fmValue, setFmValue } from './converted-blog-page.js';
import { rebaseRelative } from './converted-landing-page.js';

const FRONT = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const fail = (reason, error) => ({ ok: false, reason, error });
const GRID_END = /<\/article><\/div>\s*<\/div>\s*<\/section>/; // end of the last card, the grid, the wrap and the section

/** "Dark social <span>attribution</span>": the site's outlined last word. */
const outlined = (t) => { const w = clean(t).split(' '); if (w.length < 2) return esc(t); const last = w.pop(); return `${esc(w.join(' '))}<br><span>${esc(last)}</span>`; };

const cardHtml = ({ title, description, slug }, label) => `<article class="hub-card"><span class="hub-badge">${esc(label || 'Solution')}</span><h3>${esc(title)}</h3><p>${esc(clean(description).slice(0, 180))}</p><a class="hub-link" href="${esc(slug)}/">${esc(title)}</a></article>`;

/** Adds one card to a hub that already exists. Idempotent: a page already listed is left alone. */
export function addHubCard(hubPage, page, label) {
  if (String(hubPage).includes(`href="${page.slug}/"`)) return { ok: true, content: hubPage, already: true };
  const m = GRID_END.exec(hubPage);
  if (!m) return fail('no-grid', 'The hub page has no card grid to add to.');
  const cut = m.index + '</article>'.length; // after the last card, inside the grid
  return { ok: true, content: `${hubPage.slice(0, cut)}${cardHtml(page, label)}${hubPage.slice(cut)}` };
}

/**
 * Builds the hub from the reference hub, with `page` as its first card.
 * @returns { ok, page, head, headIncludePath } | { ok:false, reason, error }
 */
export function buildHub({ reference, hub, page, origin, today = new Date().toISOString().slice(0, 10) }) {
  for (const k of ['path', 'title', 'description', 'eyebrow', 'headline', 'subheadline']) if (!clean(hub?.[k])) return fail('hub-config', `newContentTargets["landing-page"].hub.${k} is not set.`);
  const m = FRONT.exec(reference?.page || ''); if (!m) return fail('reference-shape', 'The reference hub has no front matter block.');
  const fm = m[1]; const body = reference.page.slice(m[0].length);
  const refPermalink = fmValue(fm, 'permalink'); const refHeadInclude = fmValue(fm, 'headInclude');
  if (!refPermalink || !refHeadInclude) return fail('reference-shape', 'The reference hub lacks a permalink or headInclude.');
  const refUrl = refPermalink.replace(/index\.html$/, '');
  const url = `/${hub.path.replace(/^src\//, '').replace(/index\.njk$/, '')}`;
  if (url.split('/').length !== refUrl.split('/').length) return fail('reference-shape', 'The reference hub is at a different folder depth than the new hub.');
  if (!reference.head || !reference.head.includes(`${origin}${refUrl}`)) return fail('reference-shape', 'The reference hub\'s head file does not describe the reference hub.');

  const sec = (cls) => new RegExp(`[ \\t]*<section class="${cls}"[^>]*>[\\s\\S]*?</section>\\n?`);
  const hero = `<section class="hub-hero">
            <div class="hub-wrap">
                <span class="eyebrow">${esc(hub.eyebrow)}</span>
                <h1>${outlined(hub.headline)}</h1>
                <p class="hub-sub">${esc(hub.subheadline)}</p>
            </div>
        </section>
`;
  const grid = `<section class="hub-section">
            <div class="hub-wrap">
                <span class="eyebrow">${esc(hub.eyebrow)}</span>
                <h2>${esc(hub.title.replace(/\s*\|.*$/, ''))}</h2>
                <div class="hub-grid">${cardHtml(page, hub.linkLabel)}</div>
            </div>
        </section>
`;
  let next = body;
  for (const cls of ['faq-sec hub-section', 'hub-section hub-map']) next = next.replace(sec(cls), '');
  if (!/<section class="hub-hero">/.test(next) || !/<section class="hub-section">/.test(next)) return fail('reference-shape', 'The reference hub lacks its hero or card section.');
  next = next.replace(sec('hub-hero'), `        ${hero}`).replace(sec('hub-section'), `        ${grid}`);

  const title = clean(hub.title); const description = clean(hub.description);
  let nf = fm;
  for (const [k, v] of [['permalink', `${url}index.html`], ['headInclude', refHeadInclude.replace(/[^/]+$/, `${url.split('/').filter(Boolean).join('-')}-index.njk`)], ['title', title], ['description', description]]) {
    nf = setFmValue(nf, k, v); if (nf == null) return fail('reference-shape', `Could not set "${k}" in the front matter.`);
  }
  const headIncludePath = fmValue(nf, 'headInclude');
  const newUrl = `${origin}${url}`;
  const swap = (h, attr, name, value) => h.replace(new RegExp(`(<meta\\s+${attr}="${name}"\\s+content=")[^"]*(")`, 'g'), (_m, a, b) => `${a}${esc(value)}${b}`);
  let head = rebaseRelative(reference.head, refUrl, url).split(`${origin}${refUrl}`).join(newUrl);
  head = swap(swap(head, 'property', 'og:title', title), 'name', 'twitter:title', title);
  head = swap(swap(head, 'property', 'og:description', description), 'name', 'twitter:description', description);
  head = head.replace(/(<meta\s+name="description"\s+content=")[^"]*(")/, (_m, a, b) => `${a}${esc(description)}${b}`)
    .replace(/(<title>)[\s\S]*?(<\/title>)/, (_m, a, b) => `${a}${esc(title)}${b}`)
    .replace(/(<link rel="canonical" href=")[^"]*(")/, (_m, a, b) => `${a}${newUrl}${b}`)
    .replace(/[ \t]*<script type="application\/ld\+json">[\s\S]*?<\/script>\r?\n?/g, '');
  const ld = [{ '@context': 'https://schema.org', '@type': 'CollectionPage', '@id': `${newUrl}#webpage`, url: newUrl, name: title, description, dateModified: today },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Home', item: `${origin}/` }, { '@type': 'ListItem', position: 2, name: clean(hub.eyebrow), item: newUrl }] }];
  head = `${head.replace(/\s+$/, '')}\n${ld.map((o) => `    <script type="application/ld+json">${JSON.stringify(o).replace(/</g, '\\u003c')}</script>`).join('\n')}\n`;

  const out = `---\n${nf}\n---\n${next}`;
  const refTitle = fmValue(fm, 'title'); const refDescription = fmValue(fm, 'description');
  const leftovers = [refTitle, refDescription, `${origin}${refUrl}`].filter((t) => t && t.length >= 6).filter((t) => `${out}\n${head}`.includes(t));
  if (leftovers.length) return fail('leftover', `Text of the reference hub is still present in the new hub: ${leftovers.map((t) => `"${t.slice(0, 40)}"`).join(', ')}.`);
  return { ok: true, page: out, head, headIncludePath };
}

/** Adds a <url> block to the site's hand-kept sitemap (before </urlset>), copying the layout of the file's own entries. Idempotent. */
export function addSitemapUrl(xml, { loc, today, changefreq = 'monthly', priority = '0.7' }) {
  if (String(xml).includes(`<loc>${loc}</loc>`)) return { ok: true, content: xml, already: true };
  const end = String(xml).lastIndexOf('</urlset>'); if (end < 0) return fail('no-urlset', 'The sitemap has no </urlset>.');
  const entry = `  <url>\n    <loc>${esc(loc)}</loc>\n    <lastmod>${today}</lastmod>\n    <changefreq>${changefreq}</changefreq>\n    <priority>${priority}</priority>\n  </url>\n`;
  return { ok: true, content: `${xml.slice(0, end)}${entry}${xml.slice(end)}` };
}

/**
 * Adds one link to a shared list (the footer's link column, or a navigation's desktop and mobile lists), written exactly like the link it follows: `<li><a href="{{ componentBase }}services/">Services</a></li>`
 * and `<a href="{{ componentBase }}services/">Services</a>`. `after` is the path of the link to put it behind. Idempotent; refuses when the nav has no such link.
 */
export function addNavLink(nav, { path, label, after }) {
  if (String(nav).includes(`href="{{ componentBase }}${path}"`)) return { ok: true, content: nav, already: true };
  const desk = new RegExp(`([ \\t]*)<li><a href="\\{\\{ componentBase \\}\\}${after}">[^<]*</a></li>\\r?\\n`);
  const mob = new RegExp(`([ \\t]*)<a href="\\{\\{ componentBase \\}\\}${after}">[^<]*</a>\\r?\\n`);
  const d = desk.exec(nav); const m = mob.exec(nav);
  if (!d) return fail('no-anchor', `The navigation has no "${after}" link to put the new one behind.`);
  let out = nav.replace(d[0], `${d[0]}${d[1]}<li><a href="{{ componentBase }}${path}">${esc(label)}</a></li>\n`);
  if (m) out = out.replace(m[0], `${m[0]}${m[1]}<a href="{{ componentBase }}${path}">${esc(label)}</a>\n`); // a separate mobile list exists in the navigation, not in the footer
  return { ok: true, content: out };
}
