import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

describe('unmeasurableReason', () => {
  test('every unmeasurable change says why; a measurable one has no reason', async () => {
    const { unmeasurableReason } = await import('./fix-impact.js');
    assert.match(unmeasurableReason('robots-fix', '/'), /whole site/);
    assert.match(unmeasurableReason('meta-title', null), /No page URL/);
    assert.equal(unmeasurableReason('meta-title', '/pricing'), null);
  });
});
