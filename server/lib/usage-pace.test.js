import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { monthBounds, periodStart, paceOf, shortDate, MIN_DAYS } from './usage-pace.js';

const NOW = new Date('2026-12-12T06:00:00Z');
describe('usage pace', () => {
  test('the month is counted in Nepal time: it starts at 00:00 Nepal, 18:15 UTC the evening before', () => {
    const b = monthBounds(null, NOW);
    assert.equal(b.label, '2026-12');
    assert.equal(b.start.toISOString(), '2026-11-30T18:15:00.000Z');
    assert.equal(b.end.toISOString(), '2026-12-31T18:15:00.000Z');
    assert.equal(monthBounds('2026-02', NOW).label, '2026-02');
    assert.equal(monthBounds('nonsense', NOW).label, '2026-12');
  });
  test('a late-evening UTC moment already belongs to the NEXT Nepal day and month', () => {
    assert.equal(monthBounds(null, new Date('2026-11-30T19:00:00Z')).label, '2026-12');
  });
  test('a reset inside the month moves the start; one outside it is ignored', () => {
    const b = monthBounds(null, NOW);
    const r = new Date('2026-12-05T00:00:00Z');
    assert.equal(periodStart(b, r).getTime(), r.getTime());
    assert.equal(periodStart(b, new Date('2026-10-01T00:00:00Z')).getTime(), b.start.getTime());
    assert.equal(periodStart(b, new Date('2027-01-20T00:00:00Z')).getTime(), b.start.getTime());
    assert.equal(periodStart(b, null).getTime(), b.start.getTime());
  });
  test('no allowance: usage shows, no percentage and no projection (never a fake 0%)', () => {
    const b = monthBounds(null, NOW);
    const p = paceOf({ used: 900000, allowance: null, start: b.start, end: b.end, now: NOW });
    assert.deepEqual([p.state, p.percent, p.projected], ['no-limit', null, null]);
    assert.equal(paceOf({ used: 5, allowance: 0, start: b.start, end: b.end, now: NOW }).state, 'no-limit');
  });
  test('ahead of pace: 60% used by day 12 projects past the allowance and names the date', () => {
    const b = monthBounds(null, NOW);
    const p = paceOf({ used: 1200000, allowance: 2000000, start: b.start, end: b.end, now: NOW });
    assert.deepEqual([p.state, p.percent], ['ahead', 60]);
    assert.ok(p.projected > 2000000);
    assert.ok(p.reachedAt > NOW && p.reachedAt < b.end);
    assert.match(shortDate(p.reachedAt), /^\d{1,2} Dec$/);
  });
  test('on pace: well under the line projects inside the allowance', () => {
    const b = monthBounds(null, NOW);
    const p = paceOf({ used: 400000, allowance: 2000000, start: b.start, end: b.end, now: NOW });
    assert.deepEqual([p.state, p.reachedAt], ['on-pace', null]);
  });
  test('reached: at or over the allowance is reached whatever the date', () => {
    const b = monthBounds(null, NOW);
    assert.equal(paceOf({ used: 2000000, allowance: 2000000, start: b.start, end: b.end, now: NOW }).state, 'reached');
    assert.equal(paceOf({ used: 2100000, allowance: 2000000, start: b.start, end: b.end, now: new Date('2026-12-01T01:00:00Z') }).state, 'reached');
  });
  test(`under ${MIN_DAYS} days of data no projection is made (it would be noise)`, () => {
    const b = monthBounds(null, NOW);
    assert.equal(paceOf({ used: 300000, allowance: 2000000, start: b.start, end: b.end, now: new Date('2026-12-02T06:00:00Z') }).state, 'not-enough-data');
    assert.equal(paceOf({ used: 0, allowance: 2000000, start: b.start, end: b.end, now: NOW }).state, 'not-enough-data');
  });
});
