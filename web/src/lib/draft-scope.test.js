import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTENT_GENERATOR_IDS, inDraftScope } from './draft-scope.js';
import * as server from '../../../server/lib/draft-scope.js';

test('the dashboard and the server agree on which generators are content (the comment says "keep in step"; this enforces it)', () => {
  assert.deepEqual([...CONTENT_GENERATOR_IDS].sort(), [...(server.CONTENT_GENERATOR_IDS || [])].sort());
  for (const g of [...CONTENT_GENERATOR_IDS, 'meta-description', 'faq', 'schema']) for (const scope of ['content', 'fixes', undefined]) assert.equal(inDraftScope(g, scope), server.inDraftScope(g, scope), `${g}/${scope}`);
});

test('content and fixes split every generator exactly once; no scope shows everything', () => {
  for (const g of ['blog-outline', 'landing-page', 'meta-description', 'faq']) assert.notEqual(inDraftScope(g, 'content'), inDraftScope(g, 'fixes'), g);
  assert.equal(inDraftScope('anything', undefined), true);
});
