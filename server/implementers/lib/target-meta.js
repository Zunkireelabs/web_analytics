import * as cheerio from 'cheerio';
import { gradientCoverSvg, palettesFor } from '../../generators/lib/gradient-cover.js';

// What a related-guides card needs to know about the page it links to: its real title, description and image, read from that page's own tags.
// Nothing is invented: a lookup that fails, or a page that has no such tag, simply leaves that part out of the card.
// The fetch is injectable (and the production default goes through the free audit's SSRF-guarded fetcher, never a bare fetch of a model-supplied URL).

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** The article's own cover, as its structured data names it: what a site's cards show. og:image is often one site-wide picture. */
function articleImage($) {
  for (const el of $('script[type="application/ld+json"]').toArray()) {
    try {
      const data = JSON.parse($(el).text());
      for (const node of [data, ...(data?.['@graph'] || [])].flat()) {
        if (!/Article|BlogPosting/.test(String(node?.['@type']))) continue;
        const img = [node.image].flat()[0];
        const src = typeof img === 'string' ? img : img?.url;
        if (src) return src;
      }
    } catch { /* a broken block names no image */ }
  }
  return '';
}

export function parseTargetMeta(html, pageUrl) {
  const $ = cheerio.load(html || '');
  const meta = (sel) => clean($(sel).attr('content'));
  let title = meta('meta[property="og:title"]') || clean($('title').first().text());
  title = title.replace(/\s+[|–—-]\s+[^|–—-]{1,40}$/, '').trim() || title; // drop a trailing " | Site name"
  const description = meta('meta[property="og:description"]') || meta('meta[name="description"]');
  let image = articleImage($) || meta('meta[property="og:image"]');
  image = image.replaceAll('&amp;', '&'); // some JSON-LD carries HTML entities, which the card would escape a second time
  if (image) { try { image = new URL(image, pageUrl).href; } catch { image = ''; } }
  return { title: title || null, description: description || null, image: image || null };
}

async function guardedFetchHtml(url) {
  const { fetchMainPage, normalizeUrl } = await import('../../free-audit/fetchPage.js');
  const r = await fetchMainPage(normalizeUrl(url));
  return r.html ?? r.body ?? '';
}

// The site-wide share picture (a logo tile) says nothing about the article and looks broken as a card cover.
const SHARE_DEFAULT = /\/(og[-_]?(image|default)|default[-_](og|share|social))[^/]*$/i;

/** A card with no picture of its own gets the SITE'S OWN gradient (never another tenant's colours); with no palette the card has no picture. */
export function cardImage(site, image, targetUrl) {
  if (image && !SHARE_DEFAULT.test(image.split('?')[0])) return image;
  const palettes = palettesFor(site);
  return palettes ? `data:image/svg+xml,${encodeURIComponent(gradientCoverSvg(targetUrl, { palettes }).trim())}` : null;
}

/** Adds `meta` to each suggestion that has a resolvable target. Never throws: a lookup that fails twice leaves that suggestion without meta. */
export async function enrichSuggestionsWithMeta(site, suggestions, { fetchHtml = guardedFetchHtml, origin = null, retryMs = 1500 } = {}) {
  const base = origin || (site?.website_domain ? (/^https?:\/\//i.test(site.website_domain) ? site.website_domain : `https://${site.website_domain}`) : null);
  return Promise.all((suggestions || []).map(async (s) => {
    if (!s?.targetUrl) return s;
    try {
      const abs = new URL(s.targetUrl, base || undefined).href;
      const html = await fetchHtml(abs).catch(() => new Promise((r) => { setTimeout(r, retryMs); }).then(() => fetchHtml(abs)));
      const meta = parseTargetMeta(html, abs);
      return { ...s, meta: { ...meta, image: cardImage(site, meta.image, abs) } };
    } catch { return s; }
  }));
}
