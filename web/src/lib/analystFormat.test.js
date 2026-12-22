import { test } from 'node:test';
import assert from 'node:assert/strict';
import { horizonChange, isLowerBetter, horizonUnit, diagnosisText, evidenceBullets } from './analystFormat.js';

const ok = (pts, extra = {}) => ({ status: 'ok', horizon_periods: 14, points: pts.map((p) => ({ point_estimate: p })), ...extra });

test('horizonChange: the percentage is computed against the last real reading, and withheld (not zeroed) when there is no baseline', () => {
  assert.deepEqual(horizonChange({ latest_value: 100, forecast: ok([110, 120]) }), { endValue: 120, baseline: 100, deltaPct: 20, horizon: 14 });
  assert.equal(horizonChange({ latest_value: 200, forecast: ok([100]) }).deltaPct, -50);
  assert.equal(horizonChange({ latest_value: -50, forecast: ok([-25]) }).deltaPct, 50, 'a negative baseline uses its magnitude');
  for (const latest_value of [null, 0, undefined]) { const r = horizonChange({ latest_value, forecast: ok([5]) }); assert.deepEqual([r.baseline, r.deltaPct, r.endValue], [null, null, 5]); }
});

test('horizonChange: no usable forecast means no change at all', () => {
  assert.equal(horizonChange(null), null); assert.equal(horizonChange({}), null);
  assert.equal(horizonChange({ latest_value: 1, forecast: { status: 'insufficient-data', points: [{ point_estimate: 1 }] } }), null);
  assert.equal(horizonChange({ latest_value: 1, forecast: ok([]) }), null);
});

test('isLowerBetter: only a rank metric (Average Position) improves by going down', () => {
  assert.equal(isLowerBetter({ unit: 'rank' }), true);
  for (const m of [{ unit: 'count' }, { unit: 'percent' }, {}, null, undefined]) assert.equal(isLowerBetter(m), false);
});

test('horizonUnit: a period means days, weeks or months by cadence; unknown falls back to days', () => {
  assert.deepEqual(['daily', 'weekly', 'monthly', 'hourly', undefined].map((cadence) => horizonUnit({ cadence })), ['d', 'w', 'mo', 'd', 'd']);
  assert.equal(horizonUnit(null), 'd');
});

test('a page-decline prediction states its threshold, never a "projected change", and shows odds only once calibrated', () => {
  const metric = { display_name: 'Clicks', unit: 'count' };
  const e = { source: 'predict', model: 'baseline', decline_threshold_pct: 20, pct_projected_change: -20, predicted_date: '2026-12-21',
    confidence: 0.65, confidence_basis: 'uncalibrated_model_likelihood', horizon_periods: 1 };
  const early = diagnosisText({ insight_type: 'forecast_risk', evidence: e }, metric);
  assert.match(early, /at least 20% below its recent weekly clicks in the week of 2026-12-21/);
  assert.match(early, /early estimate/);
  assert.doesNotMatch(early, /projected|65%/);
  const calibrated = diagnosisText({ insight_type: 'forecast_risk', evidence: { ...e, confidence: 0.7, confidence_basis: 'observed_hit_rate:12_resolved_outcomes' } }, metric);
  assert.match(calibrated, /70% of similar past predictions came true/);
  assert.match(evidenceBullets({ insight_type: 'forecast_risk', evidence: e }, metric).join(' '), /1-week horizon/);
});
