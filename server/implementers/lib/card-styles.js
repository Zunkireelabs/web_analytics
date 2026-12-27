import * as cheerio from 'cheerio';
import { publicFetch } from '../../lib/public-fetch.js';
import { defaultMeasure } from './related-guides-derive.js';

// A saved related-guides card is the site's own markup, but its look lives in the stylesheet of the page it was copied from. Zennly, 2026-12-25: the blog's `zb-*` card was put on
// About us, whose stylesheet has no `zb-*` rule, and rendered as bare text (which inherits the page's font and sizes, so the style check passed it).

const defaultGet = async (url) => { try { const r = await publicFetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 superrank-design-capture' }, signal: AbortSignal.timeout(25000) }); return r.ok ? await r.text() : null; } catch { return null; } };

const classesIn = (html) => { const $ = cheerio.load(html || '', null, false); return new Set($('[class]').toArray().flatMap((el) => $(el).attr('class').split(/\s+/)).filter(Boolean)); };

/** Every class name the page's stylesheets have a rule for; null when the page or one of its own stylesheets could not be read. */
async function styledClasses(url, get) {
  const html = await get(url);
  if (!html) return null;
  const $ = cheerio.load(html);
  const base = new URL($('base[href]').attr('href') || url, url);
  const sheets = await Promise.all($('link[rel~="stylesheet"][href]').toArray().map((el) => new URL($(el).attr('href'), base).href)
    .filter((href) => !href.startsWith('https://fonts.googleapis.com/')).map((href) => get(href)));
  if (sheets.includes(null)) return null;
  const css = [...$('style').toArray().map((el) => $(el).text()), ...sheets].join('\n');
  return new Set([...css.matchAll(/\.((?:\\[0-9a-f]{1,6}\s?|\\.|[\w-]|[^\x00-\x7f])+)/gi)]
    .map((m) => m[1].replace(/\\([0-9a-f]{1,6})\s?|\\(.)/gi, (_, hex, ch) => (hex ? String.fromCodePoint(parseInt(hex, 16)) : ch))));
}

/**
 * The related-guides templates that may be used on this page. The saved card stays when every class styled where it was copied from is styled here too; otherwise it gives way to
 * the standard card built from THIS page's measured look. { ok: false } when that cannot be known now: the draft waits.
 */
export async function relatedTemplatesFor(pageUrl, templates, { get = defaultGet, measure = defaultMeasure } = {}) {
  const card = templates?.relatedGuidesCard;
  if (!card?.card || !card.section || card.source === pageUrl) return { ok: true, templates };
  const wait = { ok: false, reason: 'target-page-unreadable', error: 'This page\'s styles could not be read just now, so it is not known whether the site\'s related card would look right here. Nothing was written. Try again in a moment.' };
  const [here, there] = await Promise.all([styledClasses(pageUrl, get), card.source ? styledClasses(card.source, get) : null]);
  if (!here) return wait;
  const used = [...classesIn(card.card + card.section)];
  // With the source page gone there is nothing to compare: the card is kept only if this page styles some of it.
  const fits = there ? used.every((c) => here.has(c) || !there.has(c)) : !used.length || used.some((c) => here.has(c));
  if (fits) return { ok: true, templates };
  const look = await measure(pageUrl);
  if (!look) return wait;
  const { relatedGuidesCard, ...rest } = templates;
  return { ok: true, replaced: true, templates: { ...rest, relatedGuidesStandard: look } };
}
