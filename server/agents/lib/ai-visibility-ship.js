import { buildBoard } from './ai-visibility-board.js';

// Turns one missing prompt into the same blog-outline draft the ai-recommendation agent's
// "Cover this topic" finding asks for. Shared by the page's "Ship now" button and the daily
// run (job.js runAiVisibilityShipForAllSites) so both do exactly the same thing.
// Deps are injected so this stays unit-testable without a DB or an LLM.
export async function shipPromptDraft(siteId, prompt, { findDraftByTopic, setPromptDraft, setPromptShipError, generate, queueRecommendation = null, clearPromptShipRequest = null } = {}) {
  try {
    // Never a second post on a question something already covers.
    const existing = await findDraftByTopic(siteId, prompt.prompt_text);
    if (existing) { await setPromptDraft(siteId, prompt.id, existing); return { ok: true, draftId: existing, reused: true }; }
    // Sites that ship unattended: the prompt becomes an open blog recommendation and rides the normal blog lane. A site that needs approval (queueRecommendation not given) gets a draft to approve.
    if (queueRecommendation) {
      const q = await queueRecommendation(prompt);
      if (!q.ok) { await setPromptShipError(siteId, prompt.id, q.error).catch(() => {}); return { ok: false, error: q.error }; }
      await clearPromptShipRequest(siteId, prompt.id);
      return { ok: true, recommendationId: q.recommendationId, queued: true };
    }
    const gen = generate || (await import('../../routes/action-center.js')).generateDraft;
    const draft = await gen(siteId, {
      generatorId: 'blog-outline',
      params: { topic: prompt.prompt_text, context: `A buyer-style prompt people ask AI engines, where this company is not named (source: ${prompt.source}).` },
      source: 'ai-visibility',
      findingOrigin: 'ai-recommendation',
      findingId: `ai-visibility:prompt:${prompt.id}`,
    });
    await setPromptDraft(siteId, prompt.id, draft.id);
    return { ok: true, draftId: draft.id };
  } catch (err) {
    await setPromptShipError(siteId, prompt.id, err.message).catch(() => {});
    return { ok: false, error: err.message };
  }
}

// THE AUTOMATIC PART (owner, 2026-12-07: "this to be automatically drafted"). Until now a missing prompt was only ever drafted when a person ticked it on the AI visibility
// page, so a client nobody opened it for never got a draft. The daily run now queues the most worth-covering prompts itself: the ones no AI engine names the company for,
// those with the most competitors named first (the board's own order), skipping anything already queued or drafted. A small number per run, so one site cannot flood
// Action Center; the draft is the same blog-outline draft the button makes and goes through the same gates and approval rules.
export function pickMissingPrompts({ prompts, runs }, limit = 3, exclude = new Set()) {
  const board = buildBoard({ prompts: prompts || [], runs: runs || [], pages: [] });
  return board.missing.filter((row) => !row.ship && !exclude.has(row.id)).slice(0, Math.max(0, limit)).map((row) => row.id);
}

// PUBLISH WHAT WE HAVE BEFORE ADDING MORE (owner, 2026-12-25): while a project still has prompts not yet written, no new prompts are added. Never throws; unreadable means "add as before".
// shortcut: a few prompts are refused forever, so "clear" is BACKLOG_CLEAR or fewer, not zero; lower it if the stuck ones get fixed.
const BACKLOG_CLEAR = 10;
export async function promptBacklogOpen(siteId, deps = null) {
  try {
    const store = deps || await import('../../store/ai-recommendation.js');
    const waiting = pickMissingPrompts(await store.listPromptsWithRuns(siteId), Infinity, await store.listPromptIdsWithRecommendation(siteId)).length;
    return waiting + await store.countOpenPromptRecommendations(siteId) > BACKLOG_CLEAR;
  } catch { return false; }
}
