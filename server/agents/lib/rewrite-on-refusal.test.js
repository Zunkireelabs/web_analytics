import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
const { isRewritableRefusal } = await import('./auto-remediation.js');

test('refused content is rewritten; missing inputs, stale pages, outages and exhausted layout repair are not', () => {
  const refusal = (extra) => Object.assign(new Error('refused'), { refusal: true, ...extra });
  assert.equal(isRewritableRefusal('faq', refusal()), true);
  assert.equal(isRewritableRefusal('landing-page', { userFacing: true, status: 422 }), true);
  assert.equal(isRewritableRefusal('faq', new Error('GitHub is down')), false);
  for (const extra of [{ needsInput: true }, { stale: true }, { temporary: true }, { reason: 'no-file-mapping' }, { diagnosis: { owner: 'design' } }]) {
    assert.equal(isRewritableRefusal('faq', refusal(extra)), false, JSON.stringify(extra));
  }
  assert.equal(isRewritableRefusal('schema', refusal()), false); // reads no correction, so a rewrite changes nothing
});
