// Blog days. Every Nth day is a shared blog day for all projects: that day's queue writes the blogs first, then the normal fixes.
// The other days hold no blog and run the normal fixes. That keeps blog writing (the heaviest requests) to one day in three and
// the other days lighter. Off unless BLOG_DAY_EVERY_N_DAYS is set to 2 or more (the plan is 3): with it unset, 0 or 1 a blog is queued daily exactly as before, so
// deploying this code changes nothing by itself.
const DAY_MS = 86_400_000;
const BLOG = 'blog-outline';

export function blogDayEvery(env = process.env) {
  const n = Number(env.BLOG_DAY_EVERY_N_DAYS ?? 0);
  return Number.isInteger(n) && n > 1 ? n : 0;
}

// BLOG_DAY_START (YYYY-MM-DD, UTC) makes that date the first blog day, then every Nth day after it. Unset: the days are counted from 1970-01-01, which is arbitrary
// but the same for every project. The owner starts the rule on a chosen day (2026-11-25), so it is set in the deploy.
const startDay = (env) => {
  const t = /^\d{4}-\d{2}-\d{2}$/.test(String(env.BLOG_DAY_START || '')) ? Date.parse(`${env.BLOG_DAY_START}T00:00:00Z`) : NaN;
  return Number.isFinite(t) ? Math.floor(t / DAY_MS) : 0;
};

/** @returns {'off'|'blog'|'normal'} deterministic for a given calendar day (UTC), the same for every project. */
export function blogDayMode({ now = Date.now(), env = process.env } = {}) {
  const n = blogDayEvery(env);
  if (!n) return 'off';
  const since = Math.floor(now / DAY_MS) - startDay(env);
  return ((since % n) + n) % n === 0 ? 'blog' : 'normal';
}

// How many blogs one project ships on a blog day (owner's rule, 2026-11-24: 5 to 6). BLOG_DAY_MAX_BLOGS, default 6, at most 12.
export function blogDayMax(env = process.env) {
  const n = Number(env.BLOG_DAY_MAX_BLOGS ?? 6);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 12) : 6;
}

// PROMPT DAYS (owner, 2026-12-07): the AI-visibility prompt blogs run on their own 3-day rhythm, offset from the blog days (a prompt day never falls on a blog day), each prompt day
// shipping a fresh batch. Off unless PROMPT_DAY_EVERY_N_DAYS is 1 (every day, to clear a backlog) or more: unset, prompt blogs are ordinary blogs and ship on blog days like any other.
export const PROMPT_FINDING_PREFIX = 'ai-visibility:prompt:';
export const isPromptBlog = (r) => r?.recommendation_type === BLOG && (r.finding_ids || []).some((f) => String(f).startsWith(PROMPT_FINDING_PREFIX));

export function promptDayEvery(env = process.env) {
  const n = Number(env.PROMPT_DAY_EVERY_N_DAYS ?? 0);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/** @returns {'off'|'prompt'|'normal'} PROMPT_DAY_START (YYYY-MM-DD, UTC) is the first prompt day, then every Nth day after it. */
export function promptDayMode({ now = Date.now(), env = process.env } = {}) {
  const n = promptDayEvery(env);
  if (!n) return 'off';
  const t = /^\d{4}-\d{2}-\d{2}$/.test(String(env.PROMPT_DAY_START || '')) ? Date.parse(`${env.PROMPT_DAY_START}T00:00:00Z`) : NaN;
  const since = Math.floor(now / DAY_MS) - (Number.isFinite(t) ? Math.floor(t / DAY_MS) : 0);
  return ((since % n) + n) % n === 0 ? 'prompt' : 'normal';
}

// How many prompt blogs one project ships on a prompt day. PROMPT_DAY_MAX, default 5 (owner, 2026-12-07), at most 100 (owner, 2026-12-25).
export function promptDayMax(env = process.env) {
  const n = Number(env.PROMPT_DAY_MAX ?? 5);
  return Number.isInteger(n) && n >= 1 ? Math.min(n, 100) : 5;
}

// PROMPT ADDITIONS (owner, 2026-12-27): a prompt answered ON an existing page (prompt-route.js: an FAQ or a section) is outside the daily 60 and has
// its own limit, PROMPT_ADD_DAY_MAX a project a day (default 100). A prompt that needs a new post is a blog and counts in the 60 like any other.
const ADDITION_TYPES = ['faq', 'expand-content'];
export const isPromptAdditionDraft = (actionType, findingId) => ADDITION_TYPES.includes(actionType) && String(findingId || '').startsWith(PROMPT_FINDING_PREFIX);
export const isPromptAddition = (r) => isPromptAdditionDraft(r?.recommendation_type, r?.finding_ids?.[0]);
/** The same test in SQL, on a drafts row. */
export const PROMPT_ADDITION_SQL = `(action_type IN ('faq', 'expand-content') AND COALESCE(finding_id, '') LIKE '${PROMPT_FINDING_PREFIX}%')`;

export function promptAddMax(env = process.env) {
  const n = Number(env.PROMPT_ADD_DAY_MAX ?? 100);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, 100) : 100;
}

export function applyBlogDay(candidates, mode, promptMode = 'off') {
  if (!Array.isArray(candidates)) return candidates;
  if (mode === 'off' || !mode) return promptMode === 'off' ? candidates : candidates.filter((r) => !isPromptBlog(r) || promptMode === 'prompt');
  // A blog day writes the blogs FIRST and then runs the day's fixes (owner's rule, 2026-12-01). It used to drop every non-high fix, which read as "30 eligible, taking 0".
  // The blogs already run first (placeReservedContentEarly, and the blog-first order in the run loop), so nothing is filtered here.
  // A prompt blog has its own day: it is kept on a prompt day only (and is no part of a blog day's batch), whatever kind of day it is for everything else.
  const keepOnThisDay = (r) => (isPromptBlog(r) && promptMode !== 'off' ? promptMode === 'prompt' : mode === 'blog' || r?.recommendation_type !== BLOG);
  return candidates.filter(keepOnThisDay);
}
