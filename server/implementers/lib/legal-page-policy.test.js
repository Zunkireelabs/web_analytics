import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isLegalPageFile, legalPolicyApproved } from './legal-page-policy.js';

test('legal pages are recognised by file; a blog post about privacy is not one', () => {
  for (const f of ['src/pages/privacy.astro', 'src/pages/terms.astro', 'src/pages/legal/terms-of-service.njk', 'privacy/index.html', 'src/pages/Cookie-Policy.md']) assert.equal(isLegalPageFile(f), true, f);
  for (const f of ['src/content/blog/privacy.md', 'src/pages/blog/terms.astro', 'src/pages/pricing.astro', 'src/pages/privacy-tips-for-teams.astro', 'index.html', '', null]) assert.equal(isLegalPageFile(f), false, String(f));
});

test('only an explicit boolean true approves the policy', () => {
  assert.equal(legalPolicyApproved({ url_file_map: { contentPolicy: { legalPages: { approved: true } } } }), true);
  for (const v of [undefined, false, 'true', 1, {}]) assert.equal(legalPolicyApproved({ url_file_map: { contentPolicy: { legalPages: { approved: v } } } }), false);
  assert.equal(legalPolicyApproved(null), false);
});
