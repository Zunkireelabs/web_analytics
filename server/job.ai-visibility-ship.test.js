import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runAiVisibilityShipForAllSites } from './job.js';

// Injectable-deps surface only, same reason as job.keyword-gap-ship-cycle.test.js.
describe('runAiVisibilityShipForAllSites', () => {
  test('drafts every awaiting prompt for each site and counts them', async () => {
    const shipped = [];
    const t = await runAiVisibilityShipForAllSites({
      listAllSites: async () => [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
      listAwaiting: async (siteId) => (siteId === 1 ? [{ id: 10 }, { id: 11 }] : []),
      ship: async (siteId, p) => { shipped.push([siteId, p.id]); return { ok: true }; },
      autoQueue: async () => 0,
    });
    assert.deepEqual(shipped, [[1, 10], [1, 11]]);
    assert.deepEqual(t, { sites: 1, drafted: 2, failed: 0, queued: 0 });
  });

  test('a failed prompt is counted, and one failing site does not stop the next', async () => {
    const t = await runAiVisibilityShipForAllSites({
      listAllSites: async () => [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
      listAwaiting: async (siteId) => { if (siteId === 1) throw new Error('db down'); return [{ id: 20 }, { id: 21 }]; },
      ship: async (siteId, p) => ({ ok: p.id === 20 }),
      autoQueue: async () => 0,
    });
    assert.deepEqual(t, { sites: 1, drafted: 1, failed: 1, queued: 0 });
  });

  test('asks for at most perSiteLimit prompts per site', async () => {
    let asked;
    await runAiVisibilityShipForAllSites({
      listAllSites: async () => [{ id: 1, name: 'A' }],
      listAwaiting: async (siteId, limit) => { asked = limit; return []; },
      ship: async () => ({ ok: true }),
      perSiteLimit: 3,
      autoQueue: async () => 0,
    });
    assert.equal(asked, 3);
  });

  test('queues missing prompts on its own for every site, then drafts them (nobody has to tick them)', async () => {
    const asked = [];
    const t = await runAiVisibilityShipForAllSites({
      listAllSites: async () => [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
      autoQueue: async (siteId, limit, maxOpen) => { asked.push([siteId, limit, maxOpen]); return siteId === 1 ? 3 : 0; },
      listAwaiting: async () => [],
      ship: async () => ({ ok: true }),
      autoQueueLimit: 3,
      maxOpenBlogDrafts: 8,
    });
    assert.deepEqual(asked, [[1, 3, 8], [2, 3, 8]]);
    assert.equal(t.queued, 3);
  });

  test('a failing auto-queue is logged and does not stop the site or the next one', async () => {
    const shipped = [];
    const t = await runAiVisibilityShipForAllSites({
      listAllSites: async () => [{ id: 1, name: 'A' }, { id: 2, name: 'B' }],
      autoQueue: async (siteId) => { if (siteId === 1) throw new Error('db down'); return 1; },
      listAwaiting: async () => [{ id: 5 }],
      ship: async (siteId, p) => { shipped.push(siteId); return { ok: true }; },
    });
    assert.deepEqual(shipped, [1, 2]);
    assert.equal(t.queued, 1);
  });

  test('AI_VISIBILITY_AUTO_QUEUE_PER_RUN=0 switches the automatic queueing off', async () => {
    let called = 0;
    await runAiVisibilityShipForAllSites({
      listAllSites: async () => [{ id: 1, name: 'A' }],
      autoQueue: async () => { called++; return 1; },
      listAwaiting: async () => [],
      autoQueueLimit: 0,
    });
    assert.equal(called, 0);
  });
});
