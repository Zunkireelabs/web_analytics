// MARKETPLACE BLOG POSTS (Zennly's src/content/blog/<slug>.json, schema src/lib/blog/types.ts): plain text only, no HTML or Markdown, answer-first.
// `marketplaceProblems` mirrors that type plus src/lib/blog/posts.test.ts (title <= 62, description 120-160, answer > 60, >= 3 FAQ, no competitor names or "#1");
// nothing is written unless it passes. As with json-post.js nothing is invented: values are the draft's own text or come from a real post of THIS site
// (cover image, related posts of the same category). Studios and sources are never generated (a person supplies them), so both are [].
import { chooseCategory, stripMd, firstSentences, isoDay } from './njk-post.js';

const notReady = (error) => ({ ok: false, reason: 'draft-not-ready', error });
const KEYS = ['slug', 'title', 'description', 'h1', 'keyword', 'category', 'published', 'updated', 'readMinutes', 'image', 'answer', 'intro', 'sections', 'faq', 'studios', 'related', 'sources'];
const REQUIRED = KEYS.filter((k) => !['updated', 'image'].includes(k));
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.trim().length > 0;
const strings = (v) => Array.isArray(v) && v.every(text);
const IMAGE = /^(\/(?!\/)|https:\/\/)[^"<>\s]+$/;

/** True for the marketplace shape (answer-first posts with h2 sections); how a sibling file is told apart from a business post. */
export const looksLikeMarketplace = (p) => isObj(p) && 'answer' in p && Array.isArray(p.sections);

/** Every reason the site (its types, its tests) would reject this post ([] = valid). Pure. */
export function marketplaceProblems(p) {
  const out = [];
  if (!isObj(p)) return ['the post is not an object'];
  for (const k of Object.keys(p)) if (!KEYS.includes(k)) out.push(`unknown field "${k}"`);
  for (const k of REQUIRED) if (!(k in p)) out.push(`missing field "${k}"`);
  for (const k of ['slug', 'title', 'description', 'h1', 'keyword', 'category', 'answer']) if (k in p && !text(p[k])) out.push(`"${k}" must be non-empty text`);
  if (text(p.title) && p.title.length > 62) out.push('"title" is over 62 characters');
  if (text(p.description) && (p.description.length < 120 || p.description.length > 160)) out.push('"description" must be 120 to 160 characters');
  if (text(p.answer) && p.answer.length <= 60) out.push('"answer" must be longer than 60 characters');
  for (const k of ['published', 'updated']) if (k in p && !(typeof p[k] === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(p[k]))) out.push(`"${k}" must be a YYYY-MM-DD date`);
  if ('readMinutes' in p && !(Number.isInteger(p.readMinutes) && p.readMinutes > 0)) out.push('"readMinutes" must be a whole number of minutes');
  if ('image' in p && !(typeof p.image === 'string' && IMAGE.test(p.image))) out.push('"image" must be a path on the site or an https:// address');
  if ('intro' in p && !(strings(p.intro) && p.intro.length)) out.push('"intro" must be a non-empty list of paragraphs');
  if ('sections' in p && !(Array.isArray(p.sections) && p.sections.length && p.sections.every((s) => isObj(s) && text(s.h2) && (Array.isArray(s.body) && s.body.every(text)) && (s.bullets === undefined || strings(s.bullets)) && (s.table === undefined || (isObj(s.table) && (Array.isArray(s.table.head) && s.table.head.every((h) => typeof h === 'string')) && Array.isArray(s.table.rows) && s.table.rows.every(strings))) && Object.keys(s).every((k) => ['h2', 'body', 'bullets', 'table'].includes(k))))) out.push('"sections" must be a list of { h2, body[], bullets?, table? }');
  if ('faq' in p && !(Array.isArray(p.faq) && p.faq.length >= 3 && p.faq.every((f) => isObj(f) && text(f.q) && text(f.a)))) out.push('"faq" must be at least 3 { q, a }');
  if ('studios' in p && !strings(p.studios) && !(Array.isArray(p.studios) && !p.studios.length)) out.push('"studios" must be a list of studio slugs');
  if ('related' in p && !(Array.isArray(p.related) && p.related.every(text))) out.push('"related" must be a list of post slugs');
  if ('sources' in p && !(Array.isArray(p.sources) && p.sources.every((s) => isObj(s) && text(s.label) && typeof s.url === 'string' && /^https:\/\//.test(s.url)))) out.push('"sources" must be a list of { label, url } with https links');
  if (/fresha|booksy|zenoti|vagaro|#1/i.test(JSON.stringify(p))) out.push('a competitor name or a "#1" claim is never allowed');
  return out;
}

/** The draft's Markdown body as plain-text paragraphs and one bullet list; anything else (tables, code, headings, a second list) is refused, not flattened. */
export function plainSection(heading, body) {
  const paras = []; let bullets = [];
  for (const block of String(body || '').split(/\n\s*\n/).map((b) => b.trim()).filter(Boolean)) {
    const lines = block.split('\n').map((l) => l.trim());
    if (lines.every((l) => /^[-*]\s+/.test(l))) { if (bullets.length) return { error: `"${heading}" has more than one list; this site's posts have one list per section` }; bullets = lines.map((l) => stripMd(l.replace(/^[-*]\s+/, ''))); }
    else if (/^(#{1,6}\s|\||```|\d+\.\s|>)/.test(block) || lines.some((l) => /^(\||```)/.test(l))) return { error: `"${heading}" contains a table, code, heading, numbered list or quote, which this site's posts do not use` };
    else paras.push(stripMd(block));
  }
  return { h2: stripMd(heading), body: paras, ...(bullets.length ? { bullets } : {}) };
}

/** @returns {{ok:true, body:string, category:string, exemplar:string} | {ok:false, reason:string, error:string}} */
export function renderMarketplacePost(content, site, { posts = [], slug = null, today = new Date() } = {}) {
  if (!slug) return notReady('The post has no address (file name), so nothing was written.');
  if (posts.some((p) => p.slug === slug)) return notReady(`A post already exists at this address (${slug}); a new post never replaces a published one. Nothing was written.`);
  const picked = content?.category || content?.categories?.[0]?.title;
  const chosen = chooseCategory(posts, picked ? { ...content, category: picked } : content); if (!chosen.ok) return chosen;
  const { category, cats } = chosen;
  const same = [...cats.get(category)].sort((a, b) => String(b.data.published).localeCompare(String(a.data.published)));
  const exemplar = same[0];
  const title = stripMd(content?.title || content?.topic || ''); if (!title) return notReady('The draft has no title.');
  const description = stripMd(content?.metaDescription || '');
  const answer = stripMd(content?.quickAnswer || '');
  if (!answer) return notReady('This site\'s posts open with a direct answer and the draft has none. A person must supply it.');
  const faq = (Array.isArray(content?.faqItems) ? content.faqItems : []).filter((x) => x?.question && x?.answer).map((x) => ({ q: stripMd(x.question), a: stripMd(x.answer) }));
  const secs = []; for (const s of content?.sections || []) { if (!s?.heading) continue; const r = plainSection(s.heading, s.body); if (r.error) return notReady(`${r.error}. Nothing was written.`); secs.push(r); }
  if (!secs.length) return notReady('The draft has no sections.');
  // The intro is the first paragraph of the first section (the draft's own words), taken out of it so it is not said twice; a one-paragraph first section keeps it.
  let intro = [];
  if (secs[0].body.length > 1) intro = [secs[0].body.shift()]; else intro = [firstSentences(description || answer, 200)];
  const words = (JSON.stringify([intro, secs, answer]).match(/[A-Za-z0-9']+/g) || []).length;
  const covers = new Set(posts.map((p) => p.data.image).filter(Boolean));
  if (content?.coverImage && !covers.has(content.coverImage)) return notReady(`"${content.coverImage}" is not an image this site's posts already use. A person must choose an existing one.`);
  const day = isoDay(content?.publishedAt || today);
  const image = content?.coverImage || exemplar.data.image;
  const post = {
    ...(image ? { image } : {}), slug, title, description, h1: stripMd(content?.h1 || title), keyword: stripMd(content?.keyword || content?.topic || title).toLowerCase(),
    category, published: day, readMinutes: Math.max(1, Math.round(words / 200)), answer, intro, sections: secs, faq,
    studios: [], related: same.slice(0, 3).map((p) => p.slug), sources: [], // related = real posts of the same category; studios and sources are a person's to add
  };
  const problems = marketplaceProblems(post);
  if (problems.length) return notReady(`This post would not pass the site's own blog rules, so it was not written: ${problems.slice(0, 6).join('; ')}.`);
  return { ok: true, body: `${JSON.stringify(post, null, 2)}\n`, category, exemplar: exemplar.slug };
}
