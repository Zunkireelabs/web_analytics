// A blog whose layout draws its own related-posts section takes hand-picked posts in front matter (`related:`). Links go THERE: a second related block in the
// body is a duplicate section, which the site's own build check refuses (zunkireelabs.com, 2026-12-20).
const FRONT = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/;
const KEY = /^related:[ \t]*(\[[^\]\n]*\])?[ \t]*((?:\r?\n[ \t]*-[^\n]*)*)/m;

const pathOf = (u) => { try { return new URL(u, 'https://x.invalid').pathname; } catch { return null; } };

/** The front-matter `related:` entries of a Markdown file, or null when it has no such key. */
export function relatedEntries(content) {
  const key = KEY.exec(FRONT.exec(String(content || ''))?.[1] || '');
  if (!key) return null;
  return `${key[1] || ''}${key[2] || ''}`.match(/\/[^\s,\]"']*/g) || [];
}

/** The file with these targets added to `related:` (created when missing), or null when it has no front matter. */
export function addRelated(content, urls) {
  const front = FRONT.exec(content);
  if (!front) return null;
  const all = [...new Set([...(relatedEntries(content) || []), ...urls.map(pathOf).filter(Boolean)])];
  const line = `related: [${all.map((u) => `"${u}"`).join(', ')}]`;
  const head = KEY.test(front[1]) ? front[1].replace(KEY, () => line) : `${front[1]}\n${line}`;
  return content.replace(front[1], () => head);
}
