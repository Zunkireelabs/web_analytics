// DESIGN_PROTECTION_MODE: 'off' runs nothing; 'log' (the default) runs every check, records what WOULD have been held, and lets the change through (the
// existing gates keep enforcing meanwhile); 'enforce' holds. Same three-state rollout as DESIGN_GATE_MODE, so the log-only period produces the table
// (protectionSummary) that says whether enforcing would take a client's output to zero BEFORE it is allowed to.
export const designProtectionMode = (env = process.env) => {
  const v = String(env.DESIGN_PROTECTION_MODE || 'log').toLowerCase();
  return ['off', 'log', 'enforce'].includes(v) ? v : 'log';
};
// Bounded repair: how many times a failing change may be repaired and re-checked before it is quarantined.
export const designRepairAttempts = (env = process.env) => Math.max(0, Math.min(Number(env.DESIGN_PROTECTION_REPAIR_ATTEMPTS ?? 2) || 0, 3));
// DESIGN_NATIVE_STRICT=on enforces design PRESERVATION, it never blocks generation of a missing component:
//   - the site's own component exists but cannot carry the draft  -> stop and say why (never a generic or projected look in its place)
//   - the site shows no such component                            -> the standard one, styled from this site's measured tokens (standard-component.js)
//   - no reliable tokens to style it from                         -> stop and say so (a look is never invented)
// Off (default): today's fallbacks (the site's design-profile projections) remain for the kinds that have them. Turning it on changes which drafts can ship: the owner's call.
// DESIGN_NATIVE_STRICT_SITES="8864,8862" turns it on for those sites only (the rollout path: clients whose design data is good first). A call that does not say which site it is for
// (no siteId) only ever sees the all-sites switch, so a caller that has not been given the site can never turn strict on for a site not on the list.
export const designNativeStrict = (env = process.env, siteId = null) => {
  if (['on', '1', 'true'].includes(String(env.DESIGN_NATIVE_STRICT || '').toLowerCase())) return true;
  const only = String(env.DESIGN_NATIVE_STRICT_SITES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return siteId != null && only.includes(String(siteId));
};
