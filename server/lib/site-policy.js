// ONE reader for per-site platform policy: sites.url_file_map.sitePolicy. Per site, never global: a site with no sitePolicy behaves exactly as it
// did before this file existed (every accessor falls back to today's default), so adding a client's policy can never change another client.
//
//   sitePolicy: {
//     gateModes: { designProtection: 'off'|'log'|'enforce', designGate: 'off'|'log'|'enforce', audience: 'off'|'log'|'enforce' },   // overrides the env switch for THIS site only
//     schedule:  { blogGapDays: 1..30 },                                                              // the ship calendar itself stays one calendar for all clients (owner, 2026-11-27)
//     ownerRules:{ keepLoadMore: true, stagingOnly: true }                                           // rules the platform enforces, not people
//     keepTopics:["companies in Nepal"]                                                              // subjects the owner keeps although their readers are not buyers
//   }
//
// Writing it is a url_file_map write (see db.js patchUrlFileMap); this module only reads.
export const GATE_MODES = Object.freeze(['off', 'log', 'enforce']);
export const GATES = Object.freeze(['designProtection', 'designGate', 'audience']);

export const sitePolicyOf = (site) => {
  const p = site?.url_file_map?.sitePolicy;
  return p && typeof p === 'object' && !Array.isArray(p) ? p : {};
};

// The site's own mode for `gate`, else `fallback` (the env-derived global mode the caller already computed). An unknown gate or mode is ignored.
export function gateModeFor(site, gate, fallback) {
  const m = String(sitePolicyOf(site).gateModes?.[gate] ?? '').toLowerCase();
  return GATES.includes(gate) && GATE_MODES.includes(m) ? m : fallback;
}

// Days between blog posts: the site's policy, else its blog_min_gap_days column, else the default.
export function blogGapDaysFor(site, fallback) {
  const n = Number(sitePolicyOf(site).schedule?.blogGapDays);
  return Number.isInteger(n) && n >= 1 && n <= 30 ? n : (site?.blog_min_gap_days ?? fallback);
}

export const ownerRulesFor = (site) => {
  const r = sitePolicyOf(site).ownerRules || {};
  return { keepLoadMore: r.keepLoadMore === true, stagingOnly: r.stagingOnly === true };
};

// Subjects the owner wants written about even though their readers are not buyers (Zunkiree's "top companies in Nepal", owner 2026-12-27). A topic holding every
// main word of one of these phrases is not refused as irrelevant; every other check (duplicates, wording, facts) still applies.
export const keepTopicsFor = (site) => { const k = sitePolicyOf(site).keepTopics; return Array.isArray(k) ? k.filter((x) => typeof x === 'string' && x.trim()) : []; };

// Audiences: one project, one repo, one GSC property, but different readers by section of the site (Zennly: zennly.io is the marketplace for customers who
// book, zennly.io/business is for businesses). sitePolicy.audiences = [{ id, label, pathPrefix?, who, goal, voice? }]; at most one entry has no pathPrefix (the default section).
// Optional, per audience: intent (what the reader is trying to do), terms (words and phrases that belong to this reader), ctas (calls to action that belong to this reader).
// lib/audience-fit.js reads them to plan and to check content; an audience without them is never rejected on a guess.
// Optional: blogTarget, laid over newContentTargets['blog-outline'] for this audience's posts only ({ dir, urlPattern, ... }); its urlPattern must be in its own section.
const AUDIENCE_KEYS = ['id', 'label', 'pathPrefix', 'who', 'goal', 'voice', 'intent', 'terms', 'ctas', 'blogTarget'];
const LIST_AUDIENCE_KEYS = ['terms', 'ctas'];
const prefixOf = (p) => { const t = String(p ?? '').trim().split(/[?#]/)[0].replace(/\/+$/, ''); return t && t !== '/' ? (t.startsWith('/') ? t : `/${t}`) : null; };

export const audiencesFor = (site) => {
  const a = sitePolicyOf(site).audiences;
  return Array.isArray(a) ? a.filter((x) => x && typeof x.id === 'string' && x.id && typeof x.who === 'string' && x.who).map((x) => ({ ...x, pathPrefix: prefixOf(x.pathPrefix) })) : [];
};

// The audience a URL path belongs to: the longest matching pathPrefix, else the default (no-prefix) audience, else null (site has no audiences).
export function audienceForPath(site, path) {
  const list = audiencesFor(site);
  const p = String(path ?? '').split(/[?#]/)[0].replace(/\/+$/, '') || '/';
  const hit = list.filter((a) => a.pathPrefix && (p === a.pathPrefix || p.startsWith(`${a.pathPrefix}/`))).sort((a, b) => b.pathPrefix.length - a.pathPrefix.length)[0];
  return hit || list.find((a) => !a.pathPrefix) || null;
}

// Prompt text telling an agent BOTH audiences and that every piece of work is for exactly one. '' for a site with fewer than two audiences.
export function audienceNoteFor(site) {
  const list = audiencesFor(site);
  if (list.length < 2) return '';
  const where = (a) => (a.pathPrefix ? `the ${a.pathPrefix} section` : 'everything else on the site');
  const lines = list.map((a) => `- ${a.label || a.id} (${where(a)}): written for ${a.who}. Goal: ${a.goal || 'serve them'}.${a.voice ? ` Voice: ${a.voice}.` : ''}`);
  return `This one site serves ${list.length} different audiences, by section:\n${lines.join('\n')}\n` +
    'Decide which audience a topic, page or recommendation is for, from the section it belongs to or its subject, and write only for that audience: its words, its goal, its next step. ' +
    'Never write business-owner material for the customer audience, or customer material for the business audience, and never mix the two in one piece.';
}

// The client's own wording rules (url_file_map.siteRoot), as prompt text. The guards in generators/lib/visible-claim-guard.js still enforce them on the finished
// words; this tells an agent BEFORE it proposes something the client has ruled out. '' for a site with no rules.
export function wordingRulesNoteFor(site) {
  const root = site?.url_file_map?.siteRoot || {};
  const list = (k) => (Array.isArray(root[k]) ? root[k] : []).filter((x) => typeof x === 'string' && x.trim()).map((x) => `"${x.trim()}"`);
  const everywhere = list('bannedWords');
  const claims = [...new Set([...list('neverSayPhrases'), ...list('visibleClaimBans'), ...list('titleClaimBans')])];
  return [
    everywhere.length ? `Client wording rule, everywhere: never use ${everywhere.join(', ')}.` : '',
    claims.length ? `Client wording rule for its general pages and their titles (its articles have their own rules): do not describe the company with ${claims.join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

// A blogTarget must say where the file goes (dir) and where it goes live (urlPattern with {slug}, site-root-relative), inside its own audience's section and
// in no other audience's own section.
function blogTargetProblems(bt, all, i) {
  if (!bt || typeof bt !== 'object' || Array.isArray(bt)) return ['must be an object'];
  const out = [];
  if (typeof bt.dir !== 'string' || !bt.dir.trim() || bt.dir.includes('..')) out.push('dir is required (a repo folder)');
  const u = typeof bt.urlPattern === 'string' && bt.urlPattern.includes('{slug}') && bt.urlPattern.startsWith('/') && !bt.urlPattern.includes('..') && !bt.urlPattern.includes('//') ? bt.urlPattern.replace('{slug}', 'post') : null;
  if (bt.holdReason !== undefined && (typeof bt.holdReason !== 'string' || !bt.holdReason.trim())) out.push('holdReason must be a sentence saying why posts are held');
  if (!u) return [...out, 'urlPattern is required, like /business/blog/{slug}'];
  const own = prefixOf(all[i]?.pathPrefix);
  if (own && !(u === own || u.startsWith(`${own}/`))) out.push(`urlPattern ${bt.urlPattern} is outside this audience's section ${own}`);
  const into = all.find((o, j) => j !== i && o && prefixOf(o.pathPrefix) && (!own || prefixOf(o.pathPrefix).length > own.length) && (u === prefixOf(o.pathPrefix) || u.startsWith(`${prefixOf(o.pathPrefix)}/`)));
  if (into) out.push(`urlPattern ${bt.urlPattern} is in the "${into.id}" audience's section`);
  return out;
}

// Reasons a policy block is malformed (for the roster validator); [] = fine.
export function policyProblems(policy) {
  const out = [];
  if (policy == null) return out;
  if (typeof policy !== 'object' || Array.isArray(policy)) return ['sitePolicy must be an object'];
  for (const [g, m] of Object.entries(policy.gateModes || {})) {
    if (!GATES.includes(g)) out.push(`unknown gate "${g}"`);
    else if (!GATE_MODES.includes(m)) out.push(`gate "${g}": mode must be one of ${GATE_MODES.join('/')}`);
  }
  const gap = policy.schedule?.blogGapDays;
  if (gap !== undefined && !(Number.isInteger(gap) && gap >= 1 && gap <= 30)) out.push('schedule.blogGapDays must be a whole number 1-30');
  for (const k of Object.keys(policy.ownerRules || {})) if (!['keepLoadMore', 'stagingOnly'].includes(k)) out.push(`unknown owner rule "${k}"`);
  if (policy.audiences !== undefined) {
    const a = policy.audiences;
    if (!Array.isArray(a)) out.push('audiences must be a list');
    else {
      const ids = new Set();
      a.forEach((x, i) => {
        const t = `audiences[${i}]`;
        if (!x || typeof x !== 'object') return out.push(`${t} must be an object`);
        if (!x.id || typeof x.id !== 'string') out.push(`${t}: id is required`); else if (ids.has(x.id)) out.push(`${t}: id "${x.id}" listed twice`); else ids.add(x.id);
        if (!x.who || typeof x.who !== 'string') out.push(`${t}: who (the reader) is required`);
        if (x.pathPrefix !== undefined && !prefixOf(x.pathPrefix)) out.push(`${t}: pathPrefix must be a real path like /business`);
        for (const k of Object.keys(x)) if (!AUDIENCE_KEYS.includes(k)) out.push(`${t}: unknown key "${k}"`);
        for (const k of LIST_AUDIENCE_KEYS) if (x[k] !== undefined && !(Array.isArray(x[k]) && x[k].every((v) => typeof v === 'string' && v.trim()))) out.push(`${t}: ${k} must be a list of phrases`);
        if (x.blogTarget !== undefined) out.push(...blogTargetProblems(x.blogTarget, a, i).map((m) => `${t}.blogTarget: ${m}`));
      });
      if (a.filter((x) => x && !prefixOf(x.pathPrefix)).length > 1) out.push('audiences: only one may be the default (no pathPrefix)');
    }
  }
  if (policy.keepTopics !== undefined && !(Array.isArray(policy.keepTopics) && policy.keepTopics.length && policy.keepTopics.every((x) => typeof x === 'string' && x.trim().split(/\s+/).length >= 2))) out.push('keepTopics must be a list of phrases of two or more words');
  for (const k of Object.keys(policy)) if (!['gateModes', 'schedule', 'ownerRules', 'audiences', 'keepTopics'].includes(k)) out.push(`unknown key "${k}"`);
  return out;
}
