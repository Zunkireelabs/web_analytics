// LEGAL PAGES ARE NOT PLACES FOR GENERATED BLOCKS BY DEFAULT. Privacy, terms and cookie pages are commitments a company makes; an FAQ, expanded copy or link
// block written by the platform on top of them changes what the company has said, with nobody having approved the wording. This gate holds every NEW body block
// on such a page until the site carries an explicit approved policy (url_file_map.contentPolicy.legalPages.approved === true, set by a person after review).
// Markers already in the file are untouched: someone put them there on purpose. The legal generators (privacy-policy, terms-of-service, cookie-policy) draft whole pages
// through their own reviewed route and do not pass through here.

const LEGAL_NAMES = new Set(['privacy', 'privacy-policy', 'privacy-notice', 'terms', 'terms-of-service', 'terms-of-use', 'terms-and-conditions', 'tos', 'cookie', 'cookies', 'cookie-policy', 'cookie-notice', 'legal', 'disclaimer', 'gdpr', 'refund-policy', 'return-policy']);
const CONTENT_DIRS = new Set(['blog', 'blogs', 'posts', 'post', 'articles', 'article', 'news', 'content', 'resources', 'guides']);

/** Pure. True when a repo file path is a site's legal page itself (privacy.astro, terms/index.html, legal/privacy-policy.njk), not a blog post ABOUT privacy. */
export function isLegalPageFile(filePath) {
  const parts = String(filePath || '').toLowerCase().split('/').filter(Boolean);
  if (!parts.length) return false;
  const base = parts[parts.length - 1].replace(/\.[a-z0-9]+$/, '');
  const name = base === 'index' ? parts[parts.length - 2] : base;
  if (!name || !LEGAL_NAMES.has(name)) return false;
  return !parts.slice(0, -1).some((p) => CONTENT_DIRS.has(p));
}

/** Pure. True only on an explicit, boolean approval stored on the site. */
export function legalPolicyApproved(site) {
  return site?.url_file_map?.contentPolicy?.legalPages?.approved === true;
}
