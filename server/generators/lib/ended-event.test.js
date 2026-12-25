import { test } from 'node:test';
import assert from 'node:assert/strict';
import { endedEvent, refuseEndedEvent, todayNote } from './ended-event.js';

const NOW = Date.parse('2026-12-25T00:00:00Z');
const page = (...nodes) => ({ isRootPage: false, schemaScriptBlocks: nodes.map((n) => ({ raw: JSON.stringify(n) })) });
const worldCup = { '@type': 'Event', name: 'FIFA World Cup 2026', endDate: '2026-07-19T23:59:59-04:00' };

test('a page about one event that is over is ended', () => {
  assert.equal(endedEvent(page(worldCup), NOW).name, 'FIFA World Cup 2026');
  assert.ok(endedEvent(page({ '@graph': [{ '@type': ['SportsEvent'], endDate: '2026-07-19' }] }), NOW));
});
test('upcoming, undated, same-day, listing, home and broken pages are not', () => {
  assert.equal(endedEvent(page({ ...worldCup, endDate: '2027-01-10' }), NOW), null);
  assert.equal(endedEvent(page({ '@type': 'Event', startDate: '2026-01-01' }), NOW), null);
  assert.equal(endedEvent(page({ ...worldCup, endDate: '2026-12-24' }), NOW), null);
  assert.equal(endedEvent(page(worldCup, worldCup), NOW), null);
  assert.equal(endedEvent({ ...page(worldCup), isRootPage: true }, NOW), null);
  assert.equal(endedEvent({ schemaScriptBlocks: [{ raw: '{bad' }] }, NOW), null);
});
test('refuses as already resolved, so the recommendation closes', () => {
  const ended = { ok: true, analysis: page({ ...worldCup, endDate: '2020-07-19' }) };
  assert.throws(() => refuseEndedEvent(ended, 'https://x.com/wc'), (e) => e.refusal && e.alreadyResolved && e.reason === 'event-ended');
  assert.doesNotThrow(() => refuseEndedEvent({ ok: false }, 'https://x.com/wc'));
  assert.match(todayNote(new Date(NOW)), /2026-12-25/);
});
