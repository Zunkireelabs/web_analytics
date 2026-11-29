import test from 'node:test';
import assert from 'node:assert/strict';
import { checkContentAgainstExpectation } from './fix-verification.js';
import { verificationMethodFor, VERIFICATION_METHOD } from '../../store/fix-verifications.js';

// broken-link-fix previews the files it edits, so there is no page text to check. It used to crash with
// "Cannot read properties of undefined (reading 'includes')" and every such draft was abandoned before approval.
test('a preview without page text is "not checkable here", never a crash, for every content method', () => {
  for (const method of Object.values(VERIFICATION_METHOD)) {
    assert.doesNotThrow(() => checkContentAgainstExpectation(method, { href: 'https://x.test/a', files: ['a.tsx'], needle: 'n' }, undefined, 'https://x.test/'), method);
  }
  assert.deepEqual(checkContentAgainstExpectation(VERIFICATION_METHOD.PAGE_ABSENCE, { href: 'https://x.test/a' }, undefined), { checkable: false });
});

test('a broken-link-fix draft maps to a content check that is skipped when the preview has no page text', () => {
  const spec = verificationMethodFor({ action_type: 'broken-link-fix', content: { page: 'https://x.test/p', href: 'https://x.test/dead' } }, { siteOrigin: 'https://x.test' });
  assert.doesNotThrow(() => checkContentAgainstExpectation(spec.method, spec.expected, undefined, spec.target));
});
