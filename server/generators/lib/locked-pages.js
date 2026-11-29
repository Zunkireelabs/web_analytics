// url_file_map.siteRoot.lockedPages: pages the owner has decided are final, e.g. ['/'] for a homepage whose title and wording must never change.
// Per site, never global: a site with no list behaves exactly as before. A locked page gets no new draft and no approval/apply, from any
// generator, whoever approved it. Matching is on the URL's path only (host, query, hash and a trailing slash are ignored).

const pathOf = (u) => {
  const s = String(u ?? '').trim();
  if (!s) return null;
  let p;
  try { p = new URL(s, 'https://x.invalid').pathname; } catch { return null; }
  p = p.replace(/\/{2,}/g, '/').toLowerCase();
  return p.length > 1 ? p.replace(/\/+$/, '') : '/';
};

export function lockedPagesFor(site) {
  const list = site?.url_file_map?.siteRoot?.lockedPages;
  return Array.isArray(list) ? list.map(pathOf).filter(Boolean) : [];
}

export function isLockedPage(site, pageUrl) {
  const p = pathOf(pageUrl);
  return p != null && lockedPagesFor(site).includes(p);
}

// The page a draft/params object targets, in the same order generateDraft reads it.
export function targetPageOf(obj) {
  return [obj?.pageUrl, obj?.url, obj?.page, obj?.permalink, obj?.measurePage].find((v) => typeof v === 'string' && v) || null;
}
