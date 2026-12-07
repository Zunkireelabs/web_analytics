// A generated block (expanded content, FAQ, Q&A, plain link list) must look like the page it lands on, on every client. The block is built from a stored template or a
// design-profile projection: snapshots that can be generic, stale, or from a different page theme (zunkireelabs.com/products/orca/ is a DARK page; the block came out in navy text
// on navy, in a narrow indented hero-subtitle column, inside a second nested container). The page itself is the truth, and its colours often live in the LAYOUT, not the page source,
// so the evidence is the LIVE page (any file content is the fallback). Per heading / paragraph / list item the block keeps only classes the page itself uses on that tag and takes the
// page's own text colour; wrapper elements lose container/padding/width classes when the marker already sits inside a container.
// No evidence for a tag means that tag is left exactly as built. The block is edited as a string, never re-serialised.
import * as cheerio from 'cheerio';

const TAGS = ['h2', 'h3', 'p', 'li'];
const CHROME = 'header, nav, footer, aside, form, [role="navigation"], [role="banner"], [role="contentinfo"]';
const COLOR = /^(?:[a-z]+:)*text-(?:white|black|transparent|current|inherit|(?:[a-z]+-\d{2,3})|\[#[0-9a-f]{3,8}\]|\[rgba?\([^\]]*\]|(?:white|black)\/\d+)$/i;
const LAYOUT = /^(?:[a-z]+:)*(?:container(?:-custom)?|mx-auto|m[xlr]-.+|max-w-.+|w-.+|px-.+|py-.+|pt-.+|pb-.+|text-balance|text-left|text-center|text-right)$/i;
const MARKER_RE = /<!--\s*SEOAI:([A-Z0-9_]+):START\s*-->[\s\S]*?<!--\s*SEOAI:\1:END\s*-->/g;
const split = (s) => String(s || '').split(/\s+/).filter(Boolean);

/** Pure. { h2:{tokens:Set, color}, ... } from the sections around the marker (two before, two after) - the whole page is a mix of themes (a dark page with light widgets), the neighbours are
 *  what this block must sit beside. Our own SEOAI blocks, chrome and the hero are never evidence. Without a marker or neighbouring sections it falls back to the whole page. */
export function pageConventions(html) {
  const out = {};
  if (!html || typeof html !== 'string') return out;
  let $;
  try { $ = cheerio.load(html.replace(MARKER_RE, (m) => (m.includes('SEOAI:EXPANDEDCONTENT') || m.includes('SEOAI:FAQ') || m.includes('SEOAI:QACONTENT') || m.includes('SEOAI:INTERNALLINKS') ? '<i data-seoai-host></i>' : '')), null, false); } catch { return out; }
  $('script, style, noscript, svg').remove();
  const host = $('i[data-seoai-host]').first().closest('section');
  const scope = host.length ? host.prevAll('section').slice(0, 2).add(host.nextAll('section').slice(0, 2)) : null;
  const root = scope && scope.length ? scope : $.root();
  const hero = $('h1').first().closest('section, header');
  for (const tag of TAGS) {
    const tokens = new Set(); const colors = new Map();
    root.find(tag).addBack(tag).each((_, el) => {
      const $el = $(el);
      const cls = ($el.attr('class') || '').trim();
      if (!cls || $el.closest(CHROME).length || (hero.length && $el.closest(hero).length) || /[{}]/.test(cls)) return;
      for (const t of split(cls)) { tokens.add(t); if (COLOR.test(t) && !t.includes(':')) colors.set(t, (colors.get(t) || 0) + 1); }
    });
    if (tokens.size) out[tag] = { tokens, color: [...colors.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null };
  }
  return out;
}

/** Pure. True when the marker's own ancestors in the page already form a container (max-w-*, container, mx-auto), so the block should not bring its own. */
export function markerInsideContainer(html, markerName) {
  if (!html || !markerName) return false;
  const at = html.search(new RegExp(`<!--\\s*SEOAI:${markerName}:START\\s*-->`));
  if (at < 0) return false;
  const before = html.slice(Math.max(0, at - 1500), at);
  const open = [...before.matchAll(/<(div|section|main|article)\b[^>]*\bclass="([^"]*)"/gi)].slice(-3);
  return open.some((m) => split(m[2]).some((t) => /^(?:container(?:-custom)?|mx-auto|max-w-.+)$/.test(t)));
}

/** Pure. Returns { html, changes:[{tag, from, to}] }; html is unchanged when nothing needs grounding. */
export function groundBlockInPage(blockHtml, pageHtml, { markerName = null } = {}) {
  const conv = pageConventions(pageHtml);
  const changes = [];
  if (!blockHtml || !Object.keys(conv).length) return { html: blockHtml, changes };
  const hosted = markerInsideContainer(pageHtml, markerName);
  const rewrite = (cls, keep, label, tag) => {
    const next = keep(split(cls)).join(' ');
    if (next !== cls.trim()) changes.push({ tag, from: cls || '(no class)', to: next || '(no class)' });
    return next;
  };
  const html = String(blockHtml).replace(/<(h2|h3|p|li|div|section)\b([^>]*)>/gi, (whole, rawTag, attrs) => {
    const tag = rawTag.toLowerCase();
    const m = attrs.match(/\bclass\s*=\s*"([^"]*)"/i);
    const have = m ? m[1] : '';
    let next;
    if (TAGS.includes(tag)) {
      const c = conv[tag];
      if (!c) return whole;
      next = rewrite(have, (toks) => {
        const kept = toks.filter((t) => c.tokens.has(t) && !(COLOR.test(t) && c.color && t !== c.color));
        if (c.color && !kept.includes(c.color)) kept.push(c.color);
        return kept.length ? kept : toks;
      }, '', tag);
    } else {
      if (!hosted || !have) return whole;
      next = rewrite(have, (toks) => toks.filter((t) => !LAYOUT.test(t)), '', tag);
    }
    if (next === have.trim()) return whole;
    const attrsOut = m ? attrs.replace(m[0], next ? `class="${next}"` : '') : ` class="${next}"${attrs}`;
    return `<${rawTag}${attrsOut}>`;
  });
  return { html, changes };
}
