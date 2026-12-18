// Content fit for blog posts: performance figures and page furniture.
//
// A client's own homepage can carry an untraced result ("45% faster response times"). Fed in as grounding it is repeated in post after post, and
// claim-grounding-guard.js passes it precisely because it IS in the grounding. So it is withheld on the way in, and refused on the way out when the
// post has no verified source.

const PCT = String.raw`\d{1,3}(?:\.\d+)?\s?(?:%|per\s?cent\b|percent\b)`;
const OUTCOME_AFTER = String.raw`(?:faster|quicker|slower|cheaper|more|less|fewer|higher|lower|increase|decrease|reduction|improvement|growth|boost|uplift|savings?)\b`;
const OUTCOME_BEFORE = String.raw`(?:reduc|increas|improv|boost|cut|grew|grow|rais|lower|sav)\w*\b[^.!?\n]{0,60}?\bby\s+(?:up to\s+|over\s+|about\s+)?`;
const resultStatRe = () => new RegExp(`(?:${OUTCOME_BEFORE}${PCT}|\\b${PCT}\\s+(?:${OUTCOME_AFTER}))`, 'gi');

/** Pure. Drops runs of symbol-only tokens ("+ + + +", "• • •", "→ →") that decorative markup leaves in extracted page text. */
export function stripFurniture(text) {
  return String(text || '').replace(/(?:(?<=^|\s)[^\p{L}\p{N}\s]+(?:\s+|$)){3,}/gu, '').trim();
}

/** Pure. Removes performance figures from text that is about to ground a draft. Other numbers (prices, years, addresses) are untouched. */
export function withholdResultStats(text) {
  return String(text || '').replace(resultStatRe(), (m) => m.replace(new RegExp(PCT, 'i'), '').replace(/\s+/g, ' '));
}

function proseOf(content) {
  return [content?.title, content?.metaDescription, content?.quickAnswer,
    ...(content?.sections || []).flatMap((s) => [s?.heading, s?.body]),
    ...(content?.faqItems || []).flatMap((f) => [f?.question, f?.answer]),
  ].filter(Boolean).join('\n');
}

const figuresIn = (text) => [...new Set((String(text).match(resultStatRe()) || [])
  .map((m) => m.match(new RegExp(PCT, 'i'))[0].toLowerCase().replace(/\s?(?:per\s?cent|percent)/, '%').replace(/\s/g, '')))];

// shortcut: a figure is matched by its number alone ("45%"), so two unrelated 45% results count as the same one; add the outcome word if that over-blocks.
export const REPEATED_STAT_CAP = 2;

/** Pure. otherPosts: content objects of this site's other recent posts. */
export function validateResultStats(content, otherPosts = []) {
  const figures = figuresIn(proseOf(content));
  const issues = [];
  const add = (patternId, detail, correction) => issues.push({ path: 'content', patternId, snippet: '', detail, correction, blocking: true });
  if (!figures.length) return issues;
  if (!(Array.isArray(content?.sources) && content.sources.length)) {
    add('unsourced-result-statistic', `This post states performance figure(s) ${figures.join(', ')} and has no verified source.`,
      `Remove ${figures.join(', ')} everywhere in the post (title, meta description, quick answer, sections, FAQ) and describe the benefit in words, with no number.`);
  }
  const others = otherPosts.map((p) => new Set(figuresIn(proseOf(p))));
  for (const f of figures) {
    const n = others.filter((s) => s.has(f)).length;
    if (n >= REPEATED_STAT_CAP) add('repeated-statistic', `The figure ${f} already appears in ${n} other recent posts on this site.`, `Remove ${f} from this post and make the point with a different, specific example.`);
  }
  return issues;
}

async function recentPosts(siteId, topic) {
  const { query } = await import('../../db.js');
  const { rows } = await query(
    `SELECT content FROM drafts
      WHERE site_id = $1 AND action_type = 'blog-outline' AND status <> 'abandoned' AND created_at > now() - interval '90 days'
        AND lower(coalesce(input->>'topic', '')) <> lower($2)
      ORDER BY id DESC LIMIT 100`, [siteId, topic]);
  return rows.map((r) => r.content);
}

/** The Quality Gate hook. Blog posts only. A failed read skips only the repeat cap. */
export async function findContentFitIssues(generatorId, content, siteId, { getPosts = recentPosts } = {}) {
  if (generatorId !== 'blog-outline' || !figuresIn(proseOf(content)).length) return [];
  let posts = [];
  if (siteId != null) { try { posts = await getPosts(siteId, String(content?.topic || '')); } catch { posts = []; } }
  return validateResultStats(content, posts);
}
