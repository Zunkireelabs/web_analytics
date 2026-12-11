// REPAIR, NOT RE-ROLL. When every generation attempt fails the Quality Gate, the draft is usually nearly right: one unsupported statistic, one section that lists
// competitors, a meta description two characters too long. Throwing it away (the old end of the loop) cost the whole item, and on 2026-12-01 these refusals were most of why
// a client reached 19 of its 60 a day. This asks the Claude worker to fix ONLY the named issues in the last draft, then the caller runs the SAME gate again: a repaired draft
// is accepted only if it passes it, so no standard is lowered.
//
// What it will not do: invent a fact, add a statistic or a source, or change anything the issues do not name. Fields it must keep are carried over from the draft, not
// from the model's answer. Only issues a TEXT edit can fix are sent; anything else (a design mismatch, a missing capability) is left to its own repair path.
import { callLLMForJson } from '../../llm.js';

export const REPAIRABLE_PATTERNS = new Set([
  'blog-unsupported-statistics', 'competitor-directory', 'competitor-outweighs-brand', 'competitor-headline',
  'duplicate-paragraph', 'blog-meta-description-length', 'blog-title-length',
  'positioning-mismatch', // a landing page naming an offering the client does not have: its fix names the verified ones (positioning-guard.js)
]);
// The fields the repair may rewrite. Everything else on the draft (image, sources, dates, category, links the generator verified) is kept exactly as it was.
export const REPAIRABLE_FIELDS = ['title', 'metaDescription', 'excerpt', 'quickAnswer', 'sections', 'faqItems', 'headline', 'subheadline', 'cta'];
// Landing-page fields: rewritten only when the draft already has them, never added to a draft that does not (a blog has no CTA).
const ONLY_IF_PRESENT = new Set(['headline', 'subheadline', 'cta']);

export const gateRepairMode = (env = process.env) => (String(env.GATE_REPAIR || 'on').toLowerCase() === 'off' ? 'off' : 'on');

/** Pure. The issues a text edit can fix, blocking ones only. */
export const repairableIssues = (issues) => (issues || []).filter((i) => i && i.blocking !== false && REPAIRABLE_PATTERNS.has(i.patternId));

const SYSTEM = 'You are an editor fixing a finished blog or landing-page draft that failed a quality check. Fix ONLY the problems listed, with the smallest edit that solves each one. '
  + 'Never add a fact, number, statistic, name, quote or link that is not already in the draft. To fix an unsupported statistic, remove the number or rewrite the sentence without it. '
  + 'To fix a positioning problem, describe only the verified offerings the fix names (naming one of them is allowed) and make the headline and CTA match it. '
  + 'To fix a section that lists or profiles competitors, rewrite it around the client and keep any comparison brief and fair, without a directory of rivals. '
  + 'Keep the meaning, the voice, the headings that are not at fault, and the length (never shorter than a section needs). Respond with ONLY a JSON object containing the fields you changed, '
  + 'using the same field names and shapes as the draft. A field you do not change must be left out.';

/** Pure. Merge the model's answer onto the draft: only the allowed fields, and only when the type matches what the draft had. */
export function mergeRepair(content, answer) {
  if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
  const next = { ...content };
  let changed = false;
  for (const key of REPAIRABLE_FIELDS) {
    if (!(key in answer) || answer[key] == null) continue;
    const before = content[key]; const after = answer[key];
    if (before === undefined && ONLY_IF_PRESENT.has(key)) continue;
    if (before !== undefined && Array.isArray(before) !== Array.isArray(after)) continue;   // same shape as the draft, or the field is ignored
    if (before !== undefined && typeof before !== typeof after) continue;
    if (Array.isArray(after) && after.length === 0) continue;                              // an emptied list is a deletion, not a repair
    if (JSON.stringify(before) === JSON.stringify(after)) continue;
    next[key] = after; changed = true;
  }
  return changed ? next : null;
}

/**
 * @returns {Promise<{ content: object, repaired: string[] } | null>} the repaired draft, or null when nothing was repairable or the model gave nothing usable.
 * The caller re-runs the Quality Gate on `content`; this never decides that the draft is good.
 */
export async function repairDraftForGate({ content, issues, generatorId, siteId, callLLM = callLLMForJson, env = process.env }) {
  if (gateRepairMode(env) === 'off') return null;
  const fixable = repairableIssues(issues);
  if (!fixable.length || !content || typeof content !== 'object') return null;
  const problems = fixable.map((i, n) => `${n + 1}. [${i.patternId}] ${String(i.detail || '').slice(0, 400)}${i.snippet ? ` | text: "${String(i.snippet).slice(0, 200)}"` : ''}${i.correction ? ` | fix: ${String(i.correction).slice(0, 400)}` : ''}`).join('\n');
  const draft = {};
  for (const k of REPAIRABLE_FIELDS) if (content[k] !== undefined) draft[k] = content[k];
  let answer;
  try {
    answer = await callLLM(SYSTEM, `PROBLEMS TO FIX:\n${problems}\n\nDRAFT (JSON):\n${JSON.stringify(draft).slice(0, 24000)}`,
      { task: 'content', maxTokens: 6000, generatorId, siteId, workerWaitMs: 8 * 60_000 });
  } catch { return null; }
  const next = mergeRepair(content, answer);
  return next ? { content: next, repaired: [...new Set(fixable.map((i) => i.patternId))] } : null;
}
