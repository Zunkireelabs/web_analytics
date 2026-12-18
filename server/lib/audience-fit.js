// WHO IS THIS FOR, DECIDED FROM THE SITE'S OWN POLICY AND CHECKED ON THE FINISHED WORDS.
// Everything here reads sitePolicy.audiences (lib/site-policy.js). Nothing names a client: a site with fewer than two audiences gets
// status 'none' and no issues, so every other client behaves exactly as before.
//
//   resolveAudience  topic -> one audience, or an honest "cannot tell". Order of authority: the DESTINATION (where the page will be published: the longest
//                    matching pathPrefix) > a declared audience id > what the topic text itself says > the SOURCE page the idea came from, which is only a
//                    hint (an idea found on a /business page can still be a post for customers) and never overrides the topic text. A declared id never
//                    overrides the destination, and is dropped when the topic text points at a different reader. When nothing settles it the answer is
//                    'unresolved': the caller holds the topic instead of guessing.
//   destinationIssue where the finished post will really be published (the site's blog target) against the audience's section: a post for one reader
//                    must not go live in the other reader's section, and a post for a reader with its own section needs a destination that proves it.
//   planFor          the decisions made BEFORE writing: reader, intent, objective, tone, terminology, CTA (all from the policy), as prompt text.
//   audienceFitIssues  the finished article against that audience: wrong reader, mixed messaging, a CTA or link that belongs to the other reader.
//                    Issues are in the Quality Gate's shape ({ patternId, detail, correction, blocking }), so the existing bounded regeneration repairs them.
//
// Mode: 'off' | 'log' (reports, blocks nothing) | 'enforce' (default: only ever affects a site that declares audiences). The mode only softens the WORDING
// checks. Where a post is published (wrong or unknown section, unknown or missing stamp) is a fact, not a judgement: it blocks in every mode, and the
// implementer refuses it again at publish time (publishTargetFor).
// Per site: sitePolicy.gateModes.audience (reviewed with the roster). Global: AUDIENCE_GATE, honoured only outside production, so a stray env value on the
// server can never relax every multi-audience client at once.
import { audiencesFor, audienceForPath, gateModeFor } from './site-policy.js';

let warnedProdEnv = false;
export const audienceGateMode = (site = null, env = process.env) => {
  const raw = String(env.AUDIENCE_GATE || 'enforce').toLowerCase();
  let fallback = ['off', 'log', 'enforce'].includes(raw) ? raw : 'enforce';
  if (fallback !== 'enforce' && env.NODE_ENV === 'production') {
    if (!warnedProdEnv) { warnedProdEnv = true; console.warn(`[audience-fit] AUDIENCE_GATE=${raw} ignored in production; set sitePolicy.gateModes.audience per site instead`); }
    fallback = 'enforce';
  }
  return gateModeFor(site, 'audience', fallback);
};
// A reader needs this many distinct phrases of the other audience before its words count as a wrong or mixed reader (one stray "your business" proves nothing).
export const OTHER_MIN = 2;
export const OWN_MIN = 2;
// ...or this much weight from repeating them: one phrase said four times is a reader, even though it is only one phrase. A word in the title, a heading, the
// quick answer or the closing paragraph weighs PROMINENT, because that is where a reader decides who a page is for.
export const REPEAT_WEIGHT = 4;
export const PROMINENT = 3;

const norm = (s) => String(s ?? '').toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');
// Whole words only, with hyphens, punctuation and a plural "s" ignored on both sides: "no-shows" = "no shows" = "No-show"; "near me" is not "near media".
const stem = (w) => (w.length > 3 ? w.replace(/s$/, '') : w);
const words = (s) => norm(s).replace(/'s\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim().split(' ').filter(Boolean).map(stem);
// Distinct phrases (distinct by their words, so "your client" and "your clients" are one), original wording kept for messages.
const phrases = (list) => { const seen = new Map(); for (const t of (Array.isArray(list) ? list : []).map((x) => String(x ?? '').trim())) { const k = words(t).join(' '); if (k && !seen.has(k)) seen.set(k, norm(t)); } return [...seen.values()]; };
/** Which of `list` appear in `regions` ([{ tokens, w }]), and how much they weigh (every occurrence counts, by the weight of the region it is in). */
function tally(regions, list) {
  const hits = new Set(); let weight = 0;
  for (const ph of phrases(list)) {
    const p = words(ph);
    for (const { tokens, w } of regions) for (let i = 0; i + p.length <= tokens.length; i++) if (p.every((x, j) => tokens[i + j] === x)) { hits.add(ph); weight += w; }
  }
  return { phrases: [...hits], weight };
}
const found = (text, list) => tally([{ tokens: words(text), w: 1 }], list).phrases;
const hasSignals = (a) => phrases(a?.terms).length + phrases(a?.ctas).length > 0;
const pathOf = (u) => { const s = String(u ?? '').trim(); if (!s) return null; try { return s.startsWith('/') ? s : new URL(s).pathname; } catch { return null; } };

/** The audience the words in `text` point at: { id|null, scores } where id is set only when exactly one audience has hits. */
export function audienceFromText(site, text) {
  const t = norm(text);
  const scores = Object.fromEntries(audiencesFor(site).map((a) => [a.id, found(t, [...phrases(a.terms), ...phrases(a.ctas)]).length]));
  const hit = Object.entries(scores).filter(([, n]) => n > 0);
  return { id: hit.length === 1 ? hit[0][0] : null, scores };
}

/**
 * Pure. @returns {{ status: 'none'|'resolved'|'unresolved', audience?, source?, conflict?, reason? }}
 * 'none' = this site has no audience split (nothing to do). 'unresolved' = not enough evidence: abstain, do not guess.
 */
export function resolveAudience(site, { declared = null, path = null, sourcePath = null, text = '' } = {}) {
  const list = audiencesFor(site);
  if (list.length < 2) return { status: 'none' };
  const byId = (id) => list.find((a) => a.id === id) || null;
  const decl = byId(typeof declared === 'string' ? declared : declared?.id);
  const p = pathOf(path);
  if (p) {
    const section = audienceForPath(site, p);
    if (section) return { status: 'resolved', audience: section, source: 'section', ...(decl && decl.id !== section.id ? { conflict: `declared "${decl.id}" overridden by the ${section.pathPrefix || 'default'} section` } : {}) };
  }
  const fromText = audienceFromText(site, text);
  if (decl) {
    if (fromText.id && fromText.id !== decl.id) return { status: 'unresolved', reason: `declared audience "${decl.id}" but the topic reads as "${fromText.id}"` };
    return { status: 'resolved', audience: decl, source: 'declared' };
  }
  if (fromText.id) {
    const hint = sectionOfSource(site, sourcePath);
    return { status: 'resolved', audience: byId(fromText.id), source: 'topic-text', ...(hint && hint.id !== fromText.id ? { conflict: `the source page is in the ${hint.pathPrefix} section but the topic reads as "${fromText.id}"` } : {}) };
  }
  // Nothing in the topic: the section the idea came from is a hint worth following, and only a real section (the default "everything else" says nothing).
  const hint = sectionOfSource(site, sourcePath);
  if (hint) return { status: 'resolved', audience: hint, source: 'source-page' };
  return { status: 'unresolved', reason: 'no destination, no declared audience, the topic text does not point at one reader and the source page is not in a section of its own' };
}
// The audience whose OWN section (a pathPrefix) a source page sits in; null for the default section, which is no evidence of anything.
const sectionOfSource = (site, sourcePath) => { const p = pathOf(sourcePath); const a = p ? audienceForPath(site, p) : null; return a?.pathPrefix ? a : null; };

/**
 * The recommendation's own evidence for resolveAudience (params only: nothing is read from a model's free text).
 * `targetPath`/`targetUrl` say where the page will be PUBLISHED. `page`/`pages` is the existing page the idea was found on (a source), not a destination.
 */
export const evidenceOfRec = (rec) => {
  const p = rec?.params || {};
  return { declared: p.audience ?? null, path: p.targetPath || p.targetUrl || null, sourcePath: p.page || (Array.isArray(p.pages) ? p.pages[0] : null) || null, text: `${p.topic || p.keyword || rec?.issue || ''} ${p.context || ''}` };
};

/** What the stamped record carries from topic to shipping decision. */
export const stampOf = (r) => (r?.status === 'resolved' ? { id: r.audience.id, label: r.audience.label || r.audience.id, source: r.source, section: r.audience.pathPrefix || 'default' } : null);

/** Prompt text: the decisions made before writing, from the policy. '' when the site has no audience split. */
export function planFor(site, resolution, { topic = '', purpose = 'blog article' } = {}) {
  if (resolution?.status !== 'resolved') return '';
  const a = resolution.audience;
  const others = audiencesFor(site).filter((x) => x.id !== a.id);
  const line = (k, v) => (v ? `\n- ${k}: ${v}` : '');
  const avoidTerms = phrases(others.flatMap((o) => o.terms));
  const avoidCtas = phrases(others.flatMap((o) => o.ctas));
  return `AUDIENCE PLAN (fixed by the site's own policy; do not change it): this ${purpose} is for ${a.label || a.id} readers only.` +
    line('Reader', a.who) + line('What they are trying to do', a.intent) + line('Objective of the page', a.goal) + line('Tone', a.voice) +
    line('Use their language, for example', phrases(a.terms).slice(0, 8).join('; ')) + line('Calls to action that fit', phrases(a.ctas).slice(0, 5).join('; ')) +
    line('Never use the other readers\' language', avoidTerms.slice(0, 8).join('; ')) + line('Never use the other readers\' calls to action', avoidCtas.slice(0, 5).join('; ')) +
    `\n- Topic: ${topic}. Frame it through this reader's problem, never as material for ${others.map((o) => o.label || o.id).join(' or ')}.`;
}

const proseOf = (c) => [c?.title, c?.metaDescription, c?.quickAnswer, ...(c?.sections || []).flatMap((s) => [s?.heading, s?.body]), ...(c?.faqItems || []).flatMap((f) => [f?.question, f?.answer])].filter(Boolean).join('\n');
const linkPaths = (c) => [...proseOf(c).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => pathOf(m[1])).filter(Boolean);
// The words of a post in two weights: where a reader decides who it is for (title, description, quick answer, headings, FAQ questions, the closing paragraph) and the rest.
function regionsOf(c) {
  const secs = c?.sections || [];
  const lastBody = String(secs[secs.length - 1]?.body || '');
  const closing = lastBody.slice(-300); // counted once, as prominent
  const top = [c?.title, c?.metaDescription, c?.quickAnswer, ...secs.map((s) => s?.heading), ...(c?.faqItems || []).map((f) => f?.question), closing].filter(Boolean).join('\n');
  const rest = [...secs.map((s, i) => (i === secs.length - 1 ? lastBody.slice(0, Math.max(0, lastBody.length - 300)) : s?.body)), ...(c?.faqItems || []).map((f) => f?.answer)].filter(Boolean).join('\n');
  return [{ tokens: words(top), w: PROMINENT }, { tokens: words(rest), w: 1 }];
}

/**
 * Pure. The finished content against one audience of this site.
 * Phrases are whole words (plural and hyphen tolerant), repeats count, and the other reader's weight is compared with this reader's own: a post whose
 * language belongs more to the other reader is the wrong reader's post whatever else it says.
 * @returns {{ issues: Array, abstained: boolean }} abstained = the policy gives no wording to check against, so nothing is judged (never a guess).
 */
export function audienceFitIssues(site, content, audienceId) {
  const list = audiencesFor(site);
  const own = list.find((a) => a.id === audienceId);
  if (list.length < 2 || !own) return { issues: [], abstained: false };
  const others = list.filter((a) => a.id !== own.id);
  const issues = [];
  const add = (patternId, detail, correction, blocking, snippet = '') => issues.push({ path: 'content', patternId, snippet: String(snippet).slice(0, 200), detail, correction, blocking });
  if (!hasSignals(own) || !others.some(hasSignals)) {
    add('audience-unverifiable', `The policy gives no wording to check this ${own.label || own.id} piece against, so its audience was not verified.`, 'Add terms and ctas to the audiences in the site policy.', false);
    return { issues, abstained: true };
  }
  const regions = regionsOf(content);
  const mine = new Set([...phrases(own.terms), ...phrases(own.ctas)]);
  const ownScore = tally(regions, [...mine]);
  const fix = (extra) => `Rewrite this piece only for ${own.label || own.id} readers (${own.who}). ${extra} Keep to: ${own.voice || own.goal || 'their goal'}.`;
  for (const o of others) {
    const wrongCtas = tally(regions, phrases(o.ctas).filter((c) => !mine.has(c))).phrases;
    const wrong = tally(regions, phrases(o.terms).filter((t) => !mine.has(t)));
    if (wrongCtas.length) add('audience-wrong-cta', `A call to action for ${o.label || o.id} readers appears in ${own.label || own.id} content: ${wrongCtas.map((c) => `"${c}"`).join(', ')}.`, fix(`Remove or replace: ${wrongCtas.join('; ')}. End with a next step that fits ${own.label || own.id} readers${own.ctas?.length ? `, such as: ${phrases(own.ctas).slice(0, 3).join('; ')}` : ''}.`), true, wrongCtas[0]);
    const wrongLink = o.pathPrefix && !own.pathPrefix ? linkPaths(content).find((l) => audienceForPath(site, l)?.id === o.id) : null;
    if (wrongLink) add('audience-wrong-cta', `This ${own.label || own.id} piece links into the ${o.label || o.id} section (${wrongLink}).`, fix(`Remove the link to ${wrongLink}; link only to pages for ${own.label || own.id} readers.`), true, wrongLink);
    if (wrong.phrases.length >= OTHER_MIN || wrong.weight >= REPEAT_WEIGHT) {
      const shown = wrong.phrases.slice(0, 4).map((t) => `"${t}"`).join(', ');
      // Mixed = both readers are addressed and this reader still leads; otherwise the post belongs to the other reader.
      if (ownScore.phrases.length >= OWN_MIN && ownScore.weight >= wrong.weight) add('audience-mixed-messaging', `${own.label || own.id} content also speaks to ${o.label || o.id} readers (${shown}), so the two messages are mixed.`, fix(`Take out the ${o.label || o.id} messaging: ${wrong.phrases.slice(0, 6).join('; ')}.`), true, wrong.phrases[0]);
      else add('audience-wrong-reader', `This reads as ${o.label || o.id} content (${shown}) but the page is for ${own.label || own.id} readers.`, fix(`It is written for the wrong reader. Replace ${o.label || o.id} wording (${wrong.phrases.slice(0, 6).join('; ')}) with ${own.label || own.id} wording.`), true, wrong.phrases[0]);
    }
  }
  return { issues, abstained: false };
}

// Only the SECTION of the public address matters here, never the slug, so the blog target's urlPattern is read directly (same shape rule as
// implementers/lib/url-file-map.js resolveNewContentUrl: site-root-relative, no traversal). Not imported from there: that module pulls the whole implementer layer.
const urlOfPattern = (pattern) => {
  if (typeof pattern !== 'string' || !pattern.includes('{slug}')) return null;
  const url = pattern.replace('{slug}', 'post');
  return url.startsWith('/') && !url.includes('..') && !url.includes('//') ? url : null;
};

/**
 * Pure. The blog target an audience publishes to: the site's newContentTargets['blog-outline'], with that audience's own sitePolicy blogTarget laid
 * over it ({ dir, urlPattern, ... }). An audience with no blogTarget uses the site's one target, exactly as before.
 */
export function blogTargetFor(site, audience) {
  const base = site?.url_file_map?.newContentTargets?.['blog-outline'];
  const own = audience?.blogTarget && typeof audience.blogTarget === 'object' && !Array.isArray(audience.blogTarget) ? audience.blogTarget : null;
  return own ? { ...(base || {}), ...own } : (base || null);
}

/** Pure. The site as the publisher must see it for a post for `audienceId`: its blog target swapped for that audience's. Unchanged when nothing differs. */
export function siteForAudience(site, audienceId) {
  const own = audiencesFor(site).find((a) => a.id === audienceId);
  if (!own?.blogTarget) return site;
  const nct = site?.url_file_map?.newContentTargets || {};
  return { ...site, url_file_map: { ...site.url_file_map, newContentTargets: { ...nct, 'blog-outline': blogTargetFor(site, own) } } };
}

/**
 * Pure. Where the post will really be published (the audience's blog target) against the audience it was written for. Null when it fits, or when the
 * audience has no section of its own and its target does not point into another reader's section (nothing to prove).
 * A reader with its OWN section needs a destination that is provably inside it: an unknown destination is held, not assumed.
 * Two audiences writing into the same folder but claiming different public addresses is ambiguous (the file decides the address, not the claim): held.
 */
export function destinationIssue(site, audience) {
  const list = audiencesFor(site);
  const own = list.find((a) => a.id === (typeof audience === 'string' ? audience : audience?.id));
  if (list.length < 2 || !own) return null;
  const target = blogTargetFor(site, own);
  const url = urlOfPattern(target?.urlPattern);
  const label = own.label || own.id;
  if (!url) {
    return own.pathPrefix ? { patternId: 'audience-destination-unknown', blocking: true, snippet: '', detail: `This post is for ${label} readers, whose section is ${own.pathPrefix}, but the blog target it would publish to gives no public address, so it cannot be shown to land in that section.`, correction: `Give the ${label} audience a blogTarget (sitePolicy.audiences[].blogTarget) with a urlPattern inside ${own.pathPrefix}, or write for the readers of the section the blog really publishes in.` } : null;
  }
  const at = audienceForPath(site, url);
  if (at && at.id !== own.id) return { patternId: 'audience-wrong-destination', blocking: true, snippet: url, detail: `This post is for ${label} readers but the blog target it would publish to puts it at ${url}, in the ${at.label || at.id} section.`, correction: `Topic and wording cannot fix this: the post would go live in the wrong reader's section. Hold it until ${label} posts have a blog target of their own (sitePolicy.audiences[].blogTarget).` };
  const folder = (t) => (t?.dir ? `${String(t.dir).replace(/\/+$/, '')}|${t.filename || ''}` : null);
  const mine = folder(target);
  const clash = mine && list.find((o) => o.id !== own.id && folder(blogTargetFor(site, o)) === mine && blogTargetFor(site, o)?.urlPattern !== target.urlPattern);
  if (clash) return { patternId: 'audience-destination-ambiguous', blocking: true, snippet: target.dir, detail: `${label} posts and ${clash.label || clash.id} posts are both written into ${target.dir} but claim different public addresses, so where this post really goes live cannot be told.`, correction: 'Give each audience its own blog folder (sitePolicy.audiences[].blogTarget.dir), or one shared address.' };
  return null;
}

/**
 * The publisher's check, run at apply/preview for every blog post (implementers/frontend.js), whatever the gate mode: the draft's stamped audience must exist
 * and its destination must be its own. Returns { site } (the site as this audience publishes it) or { refusal } (nothing may be written).
 * A site with fewer than two audiences, or a draft that is not a blog post, gets the site back untouched.
 */
export function publishTargetFor(site, draft) {
  if (draft?.action_type !== 'blog-outline' || audiencesFor(site).length < 2) return { site };
  const refuse = (reason, error) => ({ refusal: { ok: false, reason, error } });
  const id = draft.content?.audience?.id;
  if (!id) return refuse('audience-unstamped', 'This site serves several audiences and this post carries no audience, so where it may be published cannot be decided. Nothing was written. Regenerate the draft so it is written for one audience.');
  if (!audiencesFor(site).some((a) => a.id === id)) return refuse('audience-unresolved', `This post is stamped for the audience "${id}", which this site does not have. Nothing was written. Regenerate it for one of the site's audiences.`);
  const dest = destinationIssue(site, id);
  if (dest) return refuse(dest.patternId, `${dest.detail} Nothing was written.`);
  // A target can say the implementer cannot yet write this audience's posts in the site's real format (holdReason): refused, never written as a file the site's build ignores.
  const hold = blogTargetFor(site, audiencesFor(site).find((a) => a.id === id))?.holdReason;
  if (hold) return refuse('audience-publishing-unsupported', `${hold} Nothing was written.`);
  return { site: siteForAudience(site, id) };
}

/**
 * The Quality Gate hook. Blog posts only. Reads the audience the generator stamped on the content (content.audience.id); a post with no stamp on a
 * multi-audience site is resolved again from its own topic, and when that cannot be settled it is held (blocking) rather than shipped unclassified.
 * A stamp that names an audience the site does not have (a policy changed since) is held too, never passed. The post's real destination is checked every time.
 * Runs wherever the Quality Gate runs: generation, repair, every edit, approval and the unattended ship, so a post that fails here cannot be approved.
 * Never throws; an internal failure holds the post. Modes 'log'/'off' soften (log) or skip (off) only the wording checks.
 */
export function findAudienceIssues(generatorId, content, site, { mode = audienceGateMode(site) } = {}) {
  if (generatorId !== 'blog-outline' || audiencesFor(site).length < 2) return [];
  const held = (patternId, detail, correction) => [{ path: 'content', patternId, snippet: '', detail, correction, blocking: true }];
  try {
    const list = audiencesFor(site);
    let id = content?.audience?.id;
    // Where it goes and who it is stamped for are facts: blocking in every mode. Only the wording checks follow the mode.
    if (id && !list.some((a) => a.id === id)) return held('audience-unresolved', `This post is stamped for the audience "${id}", which this site does not have.`, 'Choose the one reader this post is for, by the site section it belongs to.');
    if (!id) {
      const r = resolveAudience(site, { path: content?.page, text: `${content?.topic || ''} ${content?.title || ''}` });
      if (r.status !== 'resolved') return held('audience-unresolved', `This site serves several audiences and this post's audience could not be established: ${r.reason}.`, 'Choose the one reader this post is for, by the site section it belongs to.');
      id = r.audience.id;
    }
    const dest = destinationIssue(site, id);
    const wording = mode === 'off' ? [] : audienceFitIssues(site, content, id).issues.map((i) => (mode === 'enforce' ? i : { ...i, blocking: false }));
    return [...(dest ? [{ path: 'content', ...dest }] : []), ...wording];
  } catch { return held('audience-check-failed', 'The audience check could not run on this post, so it was not passed.', 'Try again; if it repeats, check the site policy audiences.'); }
}
