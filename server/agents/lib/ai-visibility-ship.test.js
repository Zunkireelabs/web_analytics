import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { shipPromptDraft, pickMissingPrompts } from './ai-visibility-ship.js';

const prompt = { id: 5, prompt_text: 'best seo tool for agencies', source: 'top-query' };
const deps = (over = {}) => {
  const calls = { draft: [], error: [] };
  return {
    calls,
    findDraftByTopic: async () => null,
    setPromptDraft: async (siteId, id, draftId) => { calls.draft.push([siteId, id, draftId]); },
    setPromptShipError: async (siteId, id, msg) => { calls.error.push([siteId, id, msg]); },
    generate: async () => ({ id: 42 }),
    ...over,
  };
};

describe('shipPromptDraft on a site that ships unattended', () => {
  test('becomes an open blog recommendation, no draft is written, and the prompt leaves the daily queue', async () => {
    const d = deps({ generate: async () => { throw new Error('must not draft'); } });
    const cleared = [];
    const r = await shipPromptDraft(1, prompt, { ...d, queueRecommendation: async () => ({ ok: true, recommendationId: 77 }), clearPromptShipRequest: async (s, id) => { cleared.push([s, id]); } });
    assert.deepEqual(r, { ok: true, recommendationId: 77, queued: true });
    assert.deepEqual(cleared, [[1, 5]]);
    assert.deepEqual(d.calls.draft, []);
  });

  test('a refused recommendation records why and is reported as failed', async () => {
    const d = deps();
    const r = await shipPromptDraft(1, prompt, { ...d, queueRecommendation: async () => ({ ok: false, error: 'claimed-by-keyword-gap' }), clearPromptShipRequest: async () => { throw new Error('must not clear'); } });
    assert.equal(r.ok, false);
    assert.deepEqual(d.calls.error, [[1, 5, 'claimed-by-keyword-gap']]);
  });
});

describe('shipPromptDraft', () => {
  test('generates a blog-outline draft grounded in the prompt and links it', async () => {
    let args;
    const d = deps({ generate: async (siteId, a) => { args = a; return { id: 42 }; } });
    const r = await shipPromptDraft(1, prompt, d);
    assert.deepEqual(r, { ok: true, draftId: 42 });
    assert.equal(args.generatorId, 'blog-outline');
    assert.equal(args.params.topic, prompt.prompt_text);
    assert.equal(args.findingId, 'ai-visibility:prompt:5');
    assert.deepEqual(d.calls.draft, [[1, 5, 42]]);
  });

  test('reuses a draft that already covers the topic instead of generating a second post', async () => {
    let generated = false;
    const d = deps({ findDraftByTopic: async () => 9, generate: async () => { generated = true; return { id: 1 }; } });
    const r = await shipPromptDraft(1, prompt, d);
    assert.equal(r.reused, true);
    assert.equal(generated, false);
    assert.deepEqual(d.calls.draft, [[1, 5, 9]]);
  });

  test('a failing generator records the error on the prompt and reports failure', async () => {
    const d = deps({ generate: async () => { throw new Error('design blocked'); } });
    const r = await shipPromptDraft(1, prompt, d);
    assert.equal(r.ok, false);
    assert.deepEqual(d.calls.error, [[1, 5, 'design blocked']]);
    assert.equal(d.calls.draft.length, 0);
  });
});

describe('pickMissingPrompts: what the daily run queues without anyone ticking it', () => {
  const run = (prompt_id, mentioned, competitors = []) => ({ prompt_id, provider: 'chatgpt', mentioned, approximate_position: mentioned ? 2 : null, competitors_mentioned: competitors, run_date: '2026-12-07', created_at: '2026-12-07T01:00:00Z' });
  const prompts = [
    { id: 1, prompt_text: 'best salon software nepal', source: 'auto' },
    { id: 2, prompt_text: 'online booking system nepal', source: 'auto' },
    { id: 3, prompt_text: 'salon management software', source: 'auto' },
    { id: 4, prompt_text: 'already named', source: 'auto' },
    { id: 5, prompt_text: 'already drafted', source: 'auto', ship_draft_id: 9 },
    { id: 6, prompt_text: 'never checked', source: 'auto' },
  ];
  const runs = [run(1, false, ['A']), run(2, false, ['A', 'B', 'C']), run(3, false), run(4, true), run(5, false, ['A'])];

  test('only prompts no engine names the company for, most competitors first, never one already drafted or never checked', () => {
    assert.deepEqual(pickMissingPrompts({ prompts, runs }, 10), [2, 1, 3]);
  });
  test('takes at most `limit`, and nothing for limit 0', () => {
    assert.deepEqual(pickMissingPrompts({ prompts, runs }, 2), [2, 1]);
    assert.deepEqual(pickMissingPrompts({ prompts, runs }, 0), []);
  });
  test('skips a prompt that is already queued', () => {
    const queued = prompts.map((p) => (p.id === 2 ? { ...p, ship_requested_at: '2026-12-07T00:00:00Z' } : p));
    assert.deepEqual(pickMissingPrompts({ prompts: queued, runs }, 10), [1, 3]);
  });
  test('a prompt that already has a recommendation (any status) is never queued again', () => {
    assert.deepEqual(pickMissingPrompts({ prompts, runs }, 10, new Set([2])), [1, 3]);
  });
  test('an empty site gives nothing', () => {
    assert.deepEqual(pickMissingPrompts({ prompts: [], runs: [] }, 3), []);
  });
});
