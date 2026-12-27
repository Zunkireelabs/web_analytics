import { test } from 'node:test';
import assert from 'node:assert/strict';
import { requeueStaleVerdicts } from './fix-verification.js';

test('old verdicts are looked at again; one that is still uncheckable is stamped, not requeued', async () => {
  const rows = [
    { verification_id: 1, outcome: 'still-present', method: 'links-present', page_url: 'https://a.test/p', expected: { links: [] }, action_type: 'internal-links' },
    { verification_id: 2, outcome: 'unverifiable', method: 'unverifiable', action_type: 'blog-image', content: { filePath: 'content/p.md' } },
    { verification_id: 3, outcome: 'unverifiable', method: 'unverifiable', action_type: 'geo-audit' },
  ];
  const writes = [];
  const db = { query: async (sql, params) => (sql.trimStart().startsWith('SELECT') ? { rows } : (writes.push({ sql, params }), { rows: [] })) };
  assert.equal(await requeueStaleVerdicts({ db, getSite: async () => ({}) }), 3);
  assert.match(writes[0].sql, /outcome = 'pending'/);
  assert.equal(writes[1].params[1], 'repo-file');
  assert.doesNotMatch(writes[2].sql, /outcome = 'pending'/);
});
