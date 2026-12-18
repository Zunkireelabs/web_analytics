import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { fmtDay, fmtRange, fmtSignedPct } from './format.js';

describe('format', () => {
  test('fmtDay: full date, MM-DD, and unparseable input returned unchanged', () => {
    assert.equal(fmtDay('2026-10-18'), '18 Oct');
    assert.equal(fmtDay('10-18'), '18 Oct');
    assert.equal(fmtDay('2026-13-01'), '2026-13-01');
    assert.equal(fmtDay(''), '');
  });
  test('fmtRange: same month, across months, same day, missing end', () => {
    assert.equal(fmtRange('2026-10-18', '2026-10-21'), '18–21 Oct');
    assert.equal(fmtRange('2026-09-28', '2026-10-03'), '28 Sep – 3 Oct');
    assert.equal(fmtRange('2026-10-18', '2026-10-18'), '18 Oct');
    assert.equal(fmtRange('2026-10-18', null), '');
  });
  test('fmtSignedPct: sign, U+2212 minus, null', () => {
    assert.equal(fmtSignedPct(83), '+83%');
    assert.equal(fmtSignedPct(-82.3), '−82.3%');
    assert.equal(fmtSignedPct(0), '0%');
    assert.equal(fmtSignedPct(null), null);
  });
});
