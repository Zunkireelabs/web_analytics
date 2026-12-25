import test from 'node:test';
import assert from 'node:assert/strict';

process.env.DATABASE_URL ||= 'postgres://unused:unused@127.0.0.1:1/unused';
const { isRewritableRefusal, refusedAlreadyToday } = await import('./auto-remediation.js');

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

test('a page check that could not run is not a fault of the text', () => {
  for (const reason of ['unreachable', 'check-crashed', 'browser-unavailable']) assert.equal(isRewritableRefusal('faq', { refusal: true, userFacing: true, status: 422, reason }), false, reason);
});

test('an item refused for its own fault waits for tomorrow; an outage, or a refusal from before the last deploy, does not hold it', () => {
  const since = Date.now() - 3_600_000;
  const row = (id, detail, o = {}) => ({ recommendation_id: String(id), outcome: 'refused', detail, created_at: new Date(), ...o });
  const held = refusedAlreadyToday([
    row(1, 'quality-gate-exhausted'), row(2, null), row(3, 'check-crashed'), row(4, 'unreachable'),
    row(5, 'quality-gate-exhausted', { created_at: new Date(since - 1000) }), row(6, 'x', { outcome: 'infra' }), row(7, 'no-file-mapping'),
  ], since);
  assert.deepEqual([...held].sort(), [1, 2, 3]);
});

test('a refusal of the LOOK of a FAQ or Q&A is not rewritten (their text cannot change it); expand-content still is', () => {
  for (const reason of ['style-fidelity-failed', 'page-design-integrity-failed']) {
    const err = { refusal: true, userFacing: true, status: 422, reason };
    assert.equal(isRewritableRefusal('faq', err), false); assert.equal(isRewritableRefusal('qa-content', err), false);
    assert.equal(isRewritableRefusal('expand-content', err), true, reason);
  }
});
