// Projects that must receive NO notification of any kind: no client email, no staff email about them, no in-app notification (bell).
// Their analysis, ship_mode (review-first) and manual-merge flow are not touched by this; only delivery is.
//
// MOBILISE (8874) is suppressed by default. NOTIFICATIONS_SUPPRESSED_SITE_IDS (comma list) replaces the default, '' lifts it.
// shortcut: a code/env list, not a sites column. Move it to a column (migration) when more than a couple of projects need it.
const DEFAULT_SUPPRESSED = '8874';

export function suppressedSiteIds(env = process.env) {
  const raw = env.NOTIFICATIONS_SUPPRESSED_SITE_IDS;
  const list = String(raw === undefined ? DEFAULT_SUPPRESSED : raw).split(',').map((s) => s.trim()).filter(Boolean).map(Number).filter(Number.isInteger);
  return new Set(list);
}

// Accepts a site row, a bare id, or null. null / unknown is never suppressed (a missing id must not silence real projects).
export function isNotificationSuppressed(siteOrId, env = process.env) {
  const id = typeof siteOrId === 'object' && siteOrId !== null ? siteOrId.id : siteOrId;
  return id != null && suppressedSiteIds(env).has(Number(id));
}
