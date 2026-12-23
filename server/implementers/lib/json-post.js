// JSON BLOG POSTS (a site whose blog is one JSON file per post, e.g. Zennly's src/content/business-blog/<slug>.json), written in the client's OWN format.
//
// The site's build reads each file, validates it against its own schema (src/lib/business-blog/posts.ts `postSchema`) and SKIPS a file that fails: a post that
// breaks the schema is silently absent from the site. So nothing is written unless it passes the same rules here (`validateJsonPost`, a mirror of that schema).
// The body is content only (p h2 h3 ul ol li a strong em br blockquote): design, listing, sitemap, feed and schema.org all come from the site's template.
//
// Like njk-post.js nothing customer-facing is invented: every value is the draft's own text, or is taken from a real post of THIS site (same category), or
// the draft is refused with what a person must supply. Opt-in by target shape (extension .json); no other client's target matches it.
import { looksLikeMarketplace, marketplaceProblems, renderMarketplacePost } from './marketplace-post.js';
import { chooseCategory, renderHtmlBody, readSiblingPosts as readPosts, stripMd, firstSentences, isoDay } from './njk-post.js';

export const isJsonPostTarget = (cfg) => Boolean(cfg) && String(cfg.extension || '').toLowerCase() === '.json' && cfg.mode !== 'clone-sibling' && !cfg.filename;

const notReady = (error) => ({ ok: false, reason: 'draft-not-ready', error });

// ───────────────────────────── the schema (mirror of the site's postSchema; keep in step with it) ─────────────────────────────
export const REQUIRED_KEYS = ['title', 'h1', 'description', 'published', 'updated', 'category', 'categoryAnchor', 'readTime', 'subtitle', 'excerpt', 'image', 'imageAlt', 'sidebarCta', 'bottomCta', 'body', 'faq', 'related'];
export const OPTIONAL_KEYS = ['cardImage', 'keepReading'];
const BODY_TAGS = new Set(['p', 'h2', 'h3', 'ul', 'ol', 'li', 'a', 'strong', 'em', 'br', 'blockquote']);
const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const text = (v) => typeof v === 'string' && v.trim().length > 0;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const LINK = /^(\/(?!\/)|https:\/\/|#)/;
const IMAGE = /^(\/(?!\/)|https:\/\/)[^"<>\s]+$/;
const exact = (o, keys) => isObj(o) && Object.keys(o).every((k) => keys.includes(k)) && keys.every((k) => k in o);

/** Every reason this object would be rejected by the site's schema ([] = valid). Pure. */
export function postProblems(p) {
  const out = [];
  if (!isObj(p)) return ['the post is not an object'];
  for (const k of Object.keys(p)) if (![...REQUIRED_KEYS, ...OPTIONAL_KEYS].includes(k)) out.push(`unknown field "${k}"`);
  for (const k of REQUIRED_KEYS) if (!(k in p)) out.push(`missing field "${k}"`);
  for (const k of ['title', 'h1', 'description', 'category', 'readTime', 'subtitle', 'excerpt', 'imageAlt', 'body']) if (k in p && !text(p[k])) out.push(`"${k}" must be non-empty text`);
  for (const k of ['published', 'updated']) if (k in p && !(typeof p[k] === 'string' && DATE.test(p[k]) && !Number.isNaN(Date.parse(p[k])))) out.push(`"${k}" must be a YYYY-MM-DD date`);
  if ('categoryAnchor' in p && !(typeof p.categoryAnchor === 'string' && /^[a-z0-9-]+$/.test(p.categoryAnchor))) out.push('"categoryAnchor" must be lowercase letters, numbers and dashes');
  for (const k of ['image', 'cardImage']) if (k in p && !(typeof p[k] === 'string' && IMAGE.test(p[k]))) out.push(`"${k}" must be a path on the site or an https:// address`);
  for (const k of ['sidebarCta', 'bottomCta']) if (k in p && !(exact(p[k], ['heading', 'text']) && text(p[k].heading) && text(p[k].text))) out.push(`"${k}" must be exactly { heading, text }, both non-empty`);
  if ('faq' in p && !(Array.isArray(p.faq) && p.faq.every((f) => exact(f, ['question', 'answer']) && text(f.question) && text(f.answer)))) out.push('"faq" must be a list of { question, answer }');
  if ('related' in p && !(Array.isArray(p.related) && p.related.every((r) => exact(r, ['url', 'label']) && typeof r.url === 'string' && LINK.test(r.url) && text(r.label)))) out.push('"related" must be a list of { url, label } with site or https links');
  if ('keepReading' in p && !(Array.isArray(p.keepReading) && p.keepReading.every((r) => exact(r, ['url', 'image', 'tag', 'title', 'readTime', 'tone']) && LINK.test(r.url) && IMAGE.test(r.image) && text(r.tag) && text(r.title) && text(r.readTime) && Number.isInteger(r.tone)))) out.push('"keepReading" must be a list of { url, image, tag, title, readTime, tone }');
  if (typeof p.body === 'string') {
    for (const [tag, name, attrs] of p.body.matchAll(/<\/?([a-zA-Z!][^\s>/]*)([^>]*)>/g)) {
      if (!BODY_TAGS.has(name.toLowerCase())) out.push(`tag not allowed: ${tag}`);
      const rest = attrs.replace(/\s(href|target|rel)="(?!\s*javascript:)[^"]*"|\sdata-trial-open(="")?|\s*\/$/gi, '');
      if (rest.trim()) out.push(`attribute not allowed: ${tag}`);
    }
  }
  return out;
}

/** The file text as it will be written, checked: valid JSON, valid post, a published description length. Run before every write, prepared body included. */
// The 160 limit on a business post's description is ours, not the site's: an edit that leaves a live post's own description alone passes `checkDescription: false`.
export function checkJsonPost(raw, { checkDescription = true } = {}) {
  let data; try { data = JSON.parse(raw); } catch { return notReady('The post file is not valid JSON; nothing was written.'); }
  if (looksLikeMarketplace(data)) { const mp = marketplaceProblems(data); return mp.length ? notReady(`This post would not pass the site's own blog rules, so the site would leave it out: ${mp.slice(0, 6).join('; ')}. Nothing was written.`) : { ok: true, data }; }
  const problems = postProblems(data);
  if (checkDescription && typeof data?.description === 'string' && data.description.length > 160) problems.push('"description" is over 160 characters');
  return problems.length ? notReady(`This post would not pass the site's own blog rules, so the site would leave it out: ${problems.slice(0, 6).join('; ')}. Nothing was written.`) : { ok: true, data };
}

/** Reads one sibling file into the shape readSiblingPosts wants; anything that is not a valid post is not used as a model. */
export const parseJsonPost = (raw) => { try { const data = JSON.parse(raw); return (looksLikeMarketplace(data) ? marketplaceProblems(data) : postProblems(data)).length ? null : { data, order: Object.keys(data), markers: {} }; } catch { return null; } };
export const readJsonSiblings = (site, cfg, deps = {}) => readPosts(site, cfg, { ...deps, parse: parseJsonPost });

// ───────────────────────────── the post ─────────────────────────────
/** @returns {{ok:true, body:string, category:string, exemplar:string} | {ok:false, reason:string, error:string}} */
export function renderJsonPost(content, site, { posts = [], slug = null, today = new Date() } = {}) {
  if (!posts.length) return notReady('No existing post of this site could be read, so there is no format to follow. Nothing was written.');
  if (looksLikeMarketplace(posts[0].data)) return renderMarketplacePost(content, site, { posts, slug, today });
  if (slug && posts.some((p) => p.slug === slug)) return notReady(`A post already exists at this address (${slug}); a new post never replaces a published one. Nothing was written.`);
  const html = renderHtmlBody(content); if (!html.ok) return html;
  // The generator's own pick (content.categories[0], validated against this site's real categories) is used; title matching is only the fallback for older drafts.
  const picked = content?.category || content?.categories?.[0]?.title;
  const chosen = chooseCategory(posts, picked ? { ...content, category: picked } : content); if (!chosen.ok) return chosen;
  const { category, cats } = chosen;
  const exemplar = newest(cats.get(category));

  const title = stripMd(content?.title || content?.topic || '');
  if (!title) return notReady('The draft has no title.');
  const brand = (() => { const sfx = posts.map((p) => /\|\s*([^|]+)$/.exec(String(p.data.title || ''))?.[1]?.trim()).filter(Boolean); const top = sfx.sort((a, b) => sfx.filter((x) => x === b).length - sfx.filter((x) => x === a).length)[0]; return top && sfx.length >= posts.length * 0.9 ? top : null; })();
  const h1 = brand ? title.replace(new RegExp(`\\s*\\|\\s*${brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`), '') : title;
  const description = stripMd(content?.metaDescription || firstSentences(content?.quickAnswer || '', 155));
  if (!description) return notReady('The draft has no meta description or quick answer to take one from.');
  const day = isoDay(content?.publishedAt || today);

  // Cover: an existing image of this site only (the human's choice if given and known, else the same-category post's own).
  const covers = new Map(posts.map((p) => [p.data.image, p.data.imageAlt]));
  if (content?.coverImage && !covers.has(content.coverImage)) return notReady(`"${content.coverImage}" is not an image this site's posts already use. A person must choose an existing one.`);
  const faq = (Array.isArray(content?.faqItems) ? content.faqItems : []).filter((x) => x?.question && x?.answer).map((x) => ({ question: stripMd(x.question), answer: stripMd(x.answer) }));
  if (!faq.length && posts.every((p) => p.data.faq?.length)) return notReady('This site\'s posts all carry FAQ items and the draft has none. A person must supply them.');

  const post = {
    title: brand && !new RegExp(`\\|\\s*${brand}$`).test(title) ? `${title} | ${brand}` : title,
    h1, description, published: day, updated: day,
    category, categoryAnchor: exemplar.data.categoryAnchor,
    readTime: `${Math.max(1, Math.round(html.words / 200))} min read`,
    subtitle: firstSentences(content?.quickAnswer || content?.metaDescription || ''),
    excerpt: description,
    image: content?.coverImage || exemplar.data.image,
    imageAlt: content?.coverImage ? (content.coverAlt || covers.get(content.coverImage)) : exemplar.data.imageAlt,
    // Calls to action, related reading and "keep reading": the same-category post's own (real wording, real links). Never invented.
    sidebarCta: exemplar.data.sidebarCta, bottomCta: exemplar.data.bottomCta,
    body: html.html, faq, related: exemplar.data.related, keepReading: exemplar.data.keepReading ?? [],
  };
  const raw = `${JSON.stringify(post, null, 2)}\n`;
  const checked = checkJsonPost(raw); if (!checked.ok) return checked;
  return { ok: true, body: raw, category, exemplar: exemplar.slug };
}

const newest = (list) => [...list].sort((a, b) => String(b.data.published || '').localeCompare(String(a.data.published || '')))[0];
