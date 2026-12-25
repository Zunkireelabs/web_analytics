// What the site's own pages already say about a topic, for the blog writer. It used to see only their addresses, so it linked to Admizz's COMPEX guide
// ("does not cover medicine") from a post saying COMPEX covers MBBS (2026-12-23).
import { analyzePageUrl, hasSufficientGroundingContent } from '../../agents/lib/page-content.js';
import { stripFurniture, withholdResultStats } from './content-fit-guard.js';
import { untrustedPageText } from './untrusted-text.js';
import { tokens, stem } from './site-structure.js';
import { detectMarkets } from '../../agents/lib/keyword-coverage.js';
import { otherCountry } from '../../lib/content-index/check.js';

const EXCERPT_CHARS = 2500;

/**
 * Pure. The site's own pages closest to a topic, best first. Rare words count most ("fulbright" on 1 page, not "students" on 60), and a page about another
 * country is left out. rows: page_inventory rows ({ page, orphaned }).
 */
export function closestPages(rows, topic, { limit = 4 } = {}) {
  const words = (url) => { try { return new URL(url).pathname.replace(/[-_/]+/g, ' ').trim(); } catch { return ''; } };
  const pages = (rows || []).filter((r) => r?.page && !r.orphaned && words(r.page)).map((r) => ({ page: r.page, text: words(r.page) }));
  const seen = new Map();
  for (const p of pages) { p.words = new Set(tokens(p.text).map(stem)); for (const w of p.words) seen.set(w, (seen.get(w) || 0) + 1); }
  const want = [...new Set(tokens(topic).map(stem))].filter((w) => seen.has(w));
  const markets = detectMarkets(topic);
  return pages.filter((p) => !otherCountry(markets, detectMarkets(p.text)))
    .map((p) => ({ page: p.page, score: want.reduce((n, w) => n + (p.words.has(w) ? Math.log(1 + pages.length / seen.get(w)) : 0), 0) }))
    .filter((p) => p.score > 0)
    .sort((a, b) => b.score - a.score || a.page.localeCompare(b.page)).slice(0, limit).map((p) => p.page);
}

/** [{ page, text }] for the pages that could be read. A page that fails to load is left out, never a reason to stop a post. */
export async function readExistingPages(pages, { analyze = analyzePageUrl } = {}) {
  const read = await Promise.all((pages || []).map(async (page) => {
    const r = await analyze(page).catch(() => null);
    if (!r?.ok || !hasSufficientGroundingContent(r.analysis)) return null;
    return { page, text: withholdResultStats(stripFurniture(r.analysis.bodyText)).slice(0, EXCERPT_CHARS) };
  }));
  return read.filter(Boolean);
}

/** The prompt block; '' when nothing was read. */
export function existingFactsPrompt(read) {
  if (!read?.length) return '';
  return 'What this site\'s own live pages already say on this topic. Never contradict them: where your post touches the same facts (who can apply, what is covered, ' +
    'dates, fees, rules), state the same thing or leave it out. Link to the page instead of repeating it.\n' +
    read.map((r) => `${r.page}\n${untrustedPageText(r.text)}`).join('\n\n');
}
