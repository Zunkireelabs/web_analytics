import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promptBacklogOpen } from './ai-visibility-ship.js';

const store = (open, fail = false) => ({
  listPromptsWithRuns: async () => { if (fail) throw new Error('db down'); return { prompts: [], runs: [] }; },
  listPromptIdsWithRecommendation: async () => new Set(),
  countOpenPromptRecommendations: async () => open,
});

test('new prompts wait while more than a few are still unwritten, and are added again once clear', async () => {
  assert.equal(await promptBacklogOpen(1, store(40)), true);
  assert.equal(await promptBacklogOpen(1, store(10)), false);
  assert.equal(await promptBacklogOpen(1, store(0, true)), false);
});
