// One item added to a file that lists many (the blog list, a post index, a landing-page hub, the sitemap). The batch keeps these next to the whole file it
// staged, so when the file has changed by delivery time the item is added to the CURRENT file. Admizz PR #170 (2026-12-25): a list staged from an older copy
// was pushed whole, which dropped two live posts and three posts of the same day.
import { findRootArrayBounds, spliceMarkedArray, assertValidContent } from '../adapters/lib/js-data-splice.js';
import { addHubCard, addSitemapUrl, addNavLink } from './converted-landing-hub.js';

/** Adds (or replaces, by slug) one platform-written entry in a JSON array of posts. Hand-written entries are never touched. */
export function addManifestEntry(content, manifestPath, entry) {
  const arrayRange = findRootArrayBounds(content, 'json-array');
  if (!arrayRange) {
    return { ok: false, reason: 'invalid-edit', error: `${manifestPath} does not contain a valid top-level JSON array — refusing to guess its shape.` };
  }
  const interior = content.slice(arrayRange.start, arrayRange.end);
  let existing;
  try { existing = interior.trim() ? JSON.parse(`[${interior}]`) : []; } catch {
    return { ok: false, reason: 'invalid-edit', error: `${manifestPath} is not valid JSON — refusing to guess its shape.` };
  }
  if (existing.some((it) => it && !it._aiManaged && it.slug === entry.slug)) {
    return { ok: false, reason: 'slug-conflict', error: `${manifestPath} already has a hand-authored post "${entry.slug}" — refusing to overwrite or duplicate it.` };
  }
  const nextSet = [...existing.filter((it) => it && it._aiManaged && it.slug !== entry.slug), entry];
  const newContent = spliceMarkedArray(content, arrayRange, nextSet, 'json-array');
  const check = assertValidContent(newContent, 'json-array');
  if (!check.ok) {
    return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${manifestPath}'s syntax (${check.error}) — refused to apply.` };
  }
  return { ok: true, content: newContent };
}

/** Pure. The post index text with one slug added. */
export function addOrderSlug(text, slug, of) {
  let arr; try { arr = JSON.parse(text); } catch { return { ok: false, reason: 'invalid-edit', error: `${of.path} is not valid JSON; refusing to guess its shape.` }; }
  if (!Array.isArray(arr) || arr.some((x) => typeof x !== 'string')) return { ok: false, reason: 'invalid-edit', error: `${of.path} is not a JSON array of slugs; refusing to guess its shape.` };
  if (arr.includes(slug)) return { ok: true, content: text, unchanged: true };
  const open = text.indexOf('['); const close = text.lastIndexOf(']');
  const m = /\n([ \t]*)"/.exec(text.slice(open)); const indent = m ? m[1] : ' ';
  const top = (of.position || 'top') !== 'bottom';
  let next;
  if (!arr.length) next = `${text.slice(0, open + 1)}\n${indent}${JSON.stringify(slug)}\n${text.slice(close)}`;
  else if (top) next = `${text.slice(0, open + 1)}\n${indent}${JSON.stringify(slug)},${text.slice(open + 1)}`;
  else { const lastQuote = text.lastIndexOf('"', close); next = `${text.slice(0, lastQuote + 1)},\n${indent}${JSON.stringify(slug)}${text.slice(lastQuote + 1)}`; }
  try { const check = JSON.parse(next); if (check.length !== arr.length + 1 || check[top ? 0 : check.length - 1] !== slug) throw new Error('shape'); } catch { return { ok: false, reason: 'invalid-edit', error: `Adding "${slug}" to ${of.path} would not produce a valid index; refused.` }; }
  return { ok: true, content: next };
}

const KINDS = {
  manifest: (text, a, path) => addManifestEntry(text, path, a.entry),
  order: (text, a, path) => addOrderSlug(text, a.slug, { path, position: a.position }),
  hub: (text, a) => addHubCard(text, a.card, a.linkLabel),
  sitemap: (text, a) => addSitemapUrl(text, a.url),
  nav: (text, a) => addNavLink(text, a.nav),
};

/** Applies every add to `text`. Returns the new text, or null when one cannot be added (the caller then treats the file as changed underneath it). */
export function applyListAdds(text, adds, path) {
  let out = text;
  for (const a of adds) {
    const r = KINDS[a.kind]?.(out, a, path);
    if (!r?.ok) return null;
    out = r.content;
  }
  return out;
}
