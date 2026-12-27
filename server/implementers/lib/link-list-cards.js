// Internal-links blocks shipped before cards became mandatory are still bare lists on live pages. Rebuilds each one as cards in the site's own
// design with the same targets. A block is left exactly as it was when a target's title cannot be read, no card design can be built, or the file's page
// is not known (the site's card may have no styles there: Zennly About us).
import * as cheerio from 'cheerio';
import { buildMergeValues } from './marker-merge.js';
import { enrichSuggestionsWithMeta } from './target-meta.js';
import { liveRelatedGuidesTemplate } from './related-guides-derive.js';
import { relatedTemplatesFor } from './card-styles.js';
import { outOfProse } from './related-guides-card.js';
import { addRelated, relatedEntries } from './related-front-matter.js';

const BLOCK = /(<!-- SEOAI:INTERNALLINKS:START -->)([\s\S]*?)(<!-- SEOAI:INTERNALLINKS:END -->)/g;
const isPlainList = (html) => /^<ul[\s>]/i.test(html) && !/<(img|h[1-6])[\s>]/i.test(html);

// shortcut: a site with areas and no site-wide card template is skipped (a file path does not say which area's design applies); map files to pages if one needs it.
export async function upgradeLinkLists(site, content, { templates = {}, live = liveRelatedGuidesTemplate, enrich = enrichSuggestionsWithMeta, pageUrl = null, fit = relatedTemplatesFor, usesRelated = relatedEntries(content) !== null } = {}) {
  // Blog posts with a `related:` list: every block's targets move into it and the block is left empty, so the next run can still find it.
  if (usesRelated) {
    const urls = [...content.matchAll(BLOCK)].flatMap(([, , inner]) => [...inner.matchAll(/href="([^"]+)"|\]\(([^)\s]+)\)/g)].map((m) => m[1] || m[2]));
    const added = urls.length ? addRelated(content, urls) : null;
    if (added) return added.replace(BLOCK, '$1$3');
  }
  let out = content;
  for (const [whole, start, inner, end] of content.matchAll(BLOCK)) {
    if (!isPlainList(inner.trim())) {
      // Cards shipped without the opt-out are restyled by the article around them.
      if (/^<section[\s>]/i.test(inner.trim())) out = out.replace(whole, () => `${start}${outOfProse(inner.trim())}${end}`);
      continue;
    }
    const $ = cheerio.load(inner, null, false);
    const links = $('a[href]').toArray().map((a) => ({ targetUrl: $(a).attr('href'), anchorText: $(a).text().trim() }));
    if (!links.length) continue;
    const saved = templates.relatedGuidesCard || templates.relatedGuidesStandard ? templates : { ...templates, ...(await live(site)) };
    const checked = !saved.relatedGuidesCard ? { ok: true, templates: saved } : pageUrl ? await fit(pageUrl, saved) : { ok: false };
    if (!checked.ok) continue;
    const own = checked.templates;
    // The card shows the target's own title. anchorText is only what the link guard judges, and it judges against the URL, so it is taken from the URL.
    const slug = (u) => u.replace(/[?#].*$/, '').split('/').filter(Boolean).pop().replace(/-/g, ' ');
    const suggestions = (await enrich(site, links)).map((s) => ({ ...s, anchorText: slug(s.targetUrl) }));
    if (!suggestions.every((s) => s.meta?.title)) continue;
    const built = buildMergeValues('internal-links', { suggestions }, 'visible', own, site.url_file_map?.siteRoot?.designProfile, { cardsOnly: true, siteId: site.id, pageHtml: content });
    if (!built.ok || isPlainList(built.values.links.trim())) continue;
    // A blank line would end the HTML block in a Markdown file and print the rest as text.
    out = out.replace(whole, () => `${start}${built.values.links.replace(/\n\s*\n/g, '\n')}${end}`);
  }
  return out;
}
