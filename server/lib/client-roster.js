import { readFileSync } from 'node:fs';
import { policyProblems } from './site-policy.js';

// The roster declares, per client, the platform config that used to live in one-off scripts. It only ever touches the keys below, on the sites it lists.
//   sitePolicy                         whole block (lib/site-policy.js)
//   renderCapabilities.generator       the framework the site really builds with; a value a person already recorded is never overwritten
//   trustedSourceDomains               official hosts a blog post may cite as a source, added to newContentTargets['blog-outline'] (never creates the target, never removes one)
//   siteRoot.neverSayPhrases / visibleClaimBans   string lists (generators/lib/visible-claim-guard.js)
const LIST_KEYS = ['neverSayPhrases', 'visibleClaimBans'];
export const loadRoster = (path = new URL('../config/client-roster.json', import.meta.url)) => JSON.parse(readFileSync(path, 'utf8'));

export function rosterProblems(roster) {
  const out = []; const seen = new Set();
  if (!Array.isArray(roster?.clients)) return ['roster.clients must be an array'];
  for (const c of roster.clients) {
    const tag = `site ${c?.siteId}`;
    if (!Number.isInteger(c?.siteId) || c.siteId < 1) out.push(`${tag}: siteId must be a positive integer`);
    else if (seen.has(c.siteId)) out.push(`${tag}: listed twice`);
    seen.add(c?.siteId);
    if (typeof c?.name !== 'string' || !c.name.trim()) out.push(`${tag}: name is required`);
    for (const p of policyProblems(c?.sitePolicy)) out.push(`${tag}: ${p}`);
    const rc = c?.renderCapabilities;
    if (rc !== undefined && (typeof rc?.generator !== 'string' || !rc.generator || Object.keys(rc).length !== 1)) out.push(`${tag}: renderCapabilities may only set "generator"`);
    const td = c?.trustedSourceDomains;
    if (td !== undefined && !(Array.isArray(td) && td.every((d) => typeof d === 'string' && /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(d)))) out.push(`${tag}: trustedSourceDomains must be a list of bare host names (example.org)`);
    for (const k of LIST_KEYS) {
      const v = c?.siteRoot?.[k];
      if (v !== undefined && !(Array.isArray(v) && v.every((s) => typeof s === 'string' && s.trim()))) out.push(`${tag}: siteRoot.${k} must be a list of phrases`);
    }
    for (const k of Object.keys(c?.siteRoot || {})) if (!LIST_KEYS.includes(k)) out.push(`${tag}: siteRoot.${k} is not a roster key`);
    for (const k of Object.keys(c || {})) if (!['siteId', 'name', 'sitePolicy', 'renderCapabilities', 'siteRoot', 'trustedSourceDomains'].includes(k)) out.push(`${tag}: unknown key "${k}"`);
  }
  return out;
}

// Key order is ignored: Postgres jsonb stores keys in its own order, so a plain JSON.stringify compare reports a change after every apply.
const sortKeys = (v) => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));

/** Pure. { next, changes[], conflicts[] } for one client against its current url_file_map. `next` is null when nothing changes. Never touches another key. */
export function planClient(entry, current) {
  const cur = current || {}; const next = JSON.parse(JSON.stringify(cur)); const changes = []; const conflicts = [];
  if (entry.sitePolicy !== undefined && !same(cur.sitePolicy, entry.sitePolicy)) { next.sitePolicy = entry.sitePolicy; changes.push('sitePolicy'); }
  const gen = entry.renderCapabilities?.generator;
  if (gen) {
    const have = cur.renderCapabilities?.generator;
    if (have && have !== gen) conflicts.push(`renderCapabilities.generator is "${have}" (a person's value stands; roster says "${gen}")`);
    else if (!have) { next.renderCapabilities = { ...(cur.renderCapabilities || {}), generator: gen }; changes.push('renderCapabilities.generator'); }
  }
  for (const k of LIST_KEYS) {
    const want = entry.siteRoot?.[k];
    if (want && !same(cur.siteRoot?.[k], want)) { next.siteRoot = { ...(next.siteRoot || {}), [k]: want }; changes.push(`siteRoot.${k}`); }
  }
  const want = entry.trustedSourceDomains;
  const tgt = cur.newContentTargets?.['blog-outline'];
  if (want?.length && tgt) {
    const merged = [...new Set([...(tgt.trustedSourceDomains || []), ...want])];
    if (merged.length !== (tgt.trustedSourceDomains || []).length) { next.newContentTargets['blog-outline'].trustedSourceDomains = merged; changes.push('trustedSourceDomains'); }
  }
  return { next: changes.length ? next : null, changes, conflicts };
}
