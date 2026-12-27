import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskBrief, briefHoldReason } from './task-brief.js';
import { itemContext } from './design-shots.js';

const site = { name: 'Acme', repo_owner: 'o', repo_name: 'r', domain: 'a.example', url_file_map: { pages: { '/p': { file: 'src/p.astro' } }, newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md' } } } };
const rec = { recommendation_type: 'faq', issue: 'No FAQ', reason: 'searchers ask questions', priority: 'high', detecting_agents: ['content-gap'], params: { page: 'https://a.example/p' } };

test('every field is filled and reaches the worker prompt', () => {
  const b = buildTaskBrief(site, rec);
  assert.deepEqual(Object.entries(b).filter(([, v]) => !v), []);
  assert.equal(b.files, 'src/p.astro');
  const { note } = itemContext(site, rec, null);
  for (const part of [/Client: Acme/, /Repository: o\/r/, /Relevant files: src\/p\.astro/, /Acceptance criteria:/, /How it is validated:/]) assert.match(note, part);
});

test('only a page change with no page is held; new and site-wide work is not', () => {
  assert.match(briefHoldReason({ recommendation_type: 'faq', params: {}, page: '' }), /names no affected page/);
  assert.equal(briefHoldReason(rec), null);
  assert.equal(briefHoldReason({ recommendation_type: 'faq', params: {}, page: '/p' }), null);
  for (const t of ['blog-outline', 'sitemap', 'analytics-install']) assert.equal(briefHoldReason({ recommendation_type: t, params: {} }), null);
  assert.equal(buildTaskBrief(site, { recommendation_type: 'blog-outline', issue: 'x' }).files, 'new file under src/blog/');
});
