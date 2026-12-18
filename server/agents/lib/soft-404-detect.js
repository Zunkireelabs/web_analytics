import * as cheerio from 'cheerio';
import { pageIsNoindex } from './live-probe.js';

// Is this 2xx page really a "not found" page? Pure: it is handed the HTML (and, optionally, the site's homepage HTML); it fetches nothing.
// The existing checks each cover one slice (the site's own 404 fingerprint, a status code, a needle match); none inspects the page's own content.
//
// Returns { soft404: true | false | null, signals: [...] }.  null = cannot tell (no usable HTML, a non-2xx status that the caller should judge by
// status, or a client-rendered shell whose server HTML says nothing about the route). Never guess: callers treat null as "unknown", not as live.
//
// Signals. STRONG ones decide alone; WEAK ones need a second signal, because each is legitimate on its own (a thank-you page is noindex, a gallery
// page has little text, a page may canonicalise to the homepage on purpose and still be a real page with its own content).
//   strong: 'not-found-title', 'not-found-heading', 'homepage-canonical', 'homepage-duplicate'
//   weak:   'noindex', 'thin-body'
const NOT_FOUND = /\b(404|page (was )?not found|not found|doesn['’]?t exist|does not exist|no longer (available|exists)|nothing (here|to see)|couldn['’]?t find|could not find|cannot be found|can['’]?t be found)\b/i;
const THIN_WORDS = 40;
const STRONG = new Set(['not-found-title', 'not-found-heading', 'homepage-canonical', 'homepage-duplicate']);

const bodyText = ($) => {
  const c = $('body').clone();
  c.find('script, style, noscript, svg, iframe, header, nav, footer').remove();
  return c.text().replace(/\s+/g, ' ').trim();
};
const sameDoc = (a, b) => { try { const x = new URL(a); const y = new URL(b); return x.hostname.replace(/^www\./, '') === y.hostname.replace(/^www\./, '') && (x.pathname.replace(/\/+$/, '') || '/') === (y.pathname.replace(/\/+$/, '') || '/'); } catch { return false; } };
const isHomepage = (url) => { try { return (new URL(url).pathname.replace(/\/+$/, '') || '/') === '/'; } catch { return false; } };

export function detectSoft404({ html, url, status = 200, homepageHtml = null } = {}) {
  if (!html || typeof html !== 'string' || !url) return { soft404: null, signals: ['no-html'] };
  if (status < 200 || status >= 300) return { soft404: null, signals: ['not-2xx'] };
  const $ = cheerio.load(html);
  const text = bodyText($);
  const words = text ? text.split(' ').length : 0;

  // A client-rendered shell: the server HTML is the same empty mount point for every route, so it cannot say whether THIS route exists.
  // (Same reason recommendation-gates abandons the fingerprint signal on a site where a known-real page matches the fallback.)
  const hasMount = $('#root, #app, #__next, #__nuxt, [data-reactroot]').length > 0;
  if (hasMount && words < 5) return { soft404: null, signals: ['spa-shell'] };

  const signals = [];
  if (NOT_FOUND.test($('title').first().text())) signals.push('not-found-title');
  if (NOT_FOUND.test($('h1').first().text())) signals.push('not-found-heading');

  const href = $('link[rel="canonical"]').first().attr('href');
  if (href && !isHomepage(url)) { try { if (isHomepage(new URL(href, url).href) && !sameDoc(href, url)) signals.push('homepage-canonical'); } catch { /* unparseable canonical: no signal */ } }

  if (homepageHtml && !isHomepage(url) && words >= 5) {
    const home = bodyText(cheerio.load(homepageHtml));
    if (home && home === text) signals.push('homepage-duplicate');
  }
  if (pageIsNoindex($)) signals.push('noindex');
  if (words < THIN_WORDS) signals.push('thin-body');

  const strong = signals.filter((s) => STRONG.has(s)).length;
  const weak = signals.length - strong;
  return { soft404: strong >= 1 || weak >= 2, signals };
}
