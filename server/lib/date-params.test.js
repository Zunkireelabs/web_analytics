import test from 'node:test';
import assert from 'node:assert/strict';
import { isIsoDate, isYearMonth, clampRangesToDataEnd, partialMonths } from './date-params.js';

test('isIsoDate accepts real dates only', () => {
  assert.equal(isIsoDate('2026-12-15'), true);
  for (const bad of [undefined, '', '2026-13-01', '2026-12-1', 'abc', '2026-02-30x', 20261215]) assert.equal(isIsoDate(bad), false, String(bad));
});
test('isYearMonth accepts YYYY-MM only', () => {
  assert.equal(isYearMonth('2026-12'), true);
  for (const bad of [undefined, '2026-00', '2026-13', '2026-1', '2026-12-01']) assert.equal(isYearMonth(bad), false, String(bad));
});

test('clampRangesToDataEnd cuts at data end and equalises the two periods', () => {
  const r = clampRangesToDataEnd({ start: '2026-12-01', end: '2026-12-07' }, { start: '2026-12-08', end: '2026-12-14' }, '2026-12-11');
  assert.deepEqual(r.b, { start: '2026-12-08', end: '2026-12-11' });
  assert.deepEqual(r.a, { start: '2026-12-01', end: '2026-12-04' });
  assert.equal(r.clamped, true);
  assert.ok(r.note.includes('2026-12-11'));
});
test('clampRangesToDataEnd leaves complete ranges and missing data alone', () => {
  const a = { start: '2026-12-01', end: '2026-12-07' }; const b = { start: '2026-12-08', end: '2026-12-14' };
  assert.equal(clampRangesToDataEnd(a, b, '2026-12-20').clamped, false);
  assert.deepEqual(clampRangesToDataEnd(a, b, null).b, b);
});

test('partialMonths flags months the data has not finished', () => {
  assert.deepEqual(partialMonths(['2026-11', '2026-12'], '2026-12-11'), ['2026-12']);
  assert.deepEqual(partialMonths(['2026-11', '2026-12'], '2026-12-31'), []);
  assert.deepEqual(partialMonths(['2027-01'], '2026-12-11'), ['2027-01']);
  assert.deepEqual(partialMonths(['2026-12'], null), []);
});

test('clampRangesToDataEnd: a period wholly after the data end is reported empty, not compared as zero', () => {
  const a = { start: '2026-12-07', end: '2026-12-13' }; const b = { start: '2026-12-14', end: '2026-12-20' };
  const r = clampRangesToDataEnd(a, b, '2026-12-11');
  assert.equal(r.empty, true); assert.deepEqual([r.a, r.b], [a, b]);
  assert.match(r.note, /2026-12-14 to 2026-12-20.*2026-12-11/);
});
