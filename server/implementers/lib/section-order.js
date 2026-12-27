// THE STANDARD PAGE ORDER for generated blocks, applied the same way on every site that opts in:
//
//   main content  ->  expanded content  ->  FAQ  ->  related guides  ->  final call to action  ->  footer
//
// - Expanded content goes just above the FAQ, also when other sections follow that FAQ. A page with no FAQ puts it just above the call to action instead.
//   A blog post or legal page (article) keeps its own rule: only a FAQ that ends the page counts (owner, 2026-12-27: blogs are right as they are).
// - A new FAQ or Q&A goes just above the call to action, never under it (superrank.si/customer-stories, 2026-12-27).
// - Related guides go just after the FAQ and before the call to action. With no FAQ they sit just before the call to action.
// - A page with neither FAQ nor call to action is left exactly as the engine placed the marker.
//
// ON by default for every site. A site (or one area of a site) is held back with url_file_map.siteRoot.sectionOrder = "off", for example while its
// own owner is still reviewing how generated blocks look there. The rule only ever decides where NEW content goes: a marker that already holds
// content is never moved (an empty one for expanded content is), and a page whose sections cannot be told apart is left exactly as the engine placed the marker.
export const STANDARD_SECTION_ORDER = Object.freeze(['content', 'expand-content', 'faq', 'related-guides', 'cta']);

export function usesStandardSectionOrder(site) {
  return site?.url_file_map?.siteRoot?.sectionOrder !== 'off';
}

/** The placement instruction for a marker field, or null when the site is held back (sectionOrder "off") or the field has no ordering rule. */
export function standardPlacementFor(site, actionType, field, { article = false } = {}) {
  if (!site || !usesStandardSectionOrder(site) || !field) return null;
  if (actionType === 'expand-content' || actionType === 'refresh-content') return { field, mode: 'before-trailing', beforeRoles: ['faq', 'cta'], ...(article ? {} : { aboveFaq: true }) };
  if (actionType === 'faq' || actionType === 'qa-content') return { field, mode: 'before-trailing', beforeRoles: ['cta'] };
  if (actionType === 'internal-links') return { field, mode: 'related-guides' };
  return null;
}
