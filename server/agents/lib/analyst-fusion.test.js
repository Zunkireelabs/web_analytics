import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { familiesForDecliningPage, generatorForDecliningPage, buildNarrative, MIN_CORROBORATION_TO_ACT } from './analyst-fusion.js';

// Pure signal-grouping logic — no database. Exercises acceptance scenarios
// 1 (future decline, multi-signal) and 4 (weak evidence -> monitor) directly.

describe('familiesForDecliningPage', () => {
  test('a single decline-detection reason alone is ONE family, below the act threshold', () => {
    const decline = { reasons: ['CTR 5.0% -> 3.0% (40% decay)'], impressionsLost: 0, impressionsAtRisk: 100 };
    const { families } = familiesForDecliningPage(decline, []);
    assert.equal(families.size, 1);
    assert.ok(families.size < MIN_CORROBORATION_TO_ACT, 'one signal must not clear the evidence bar on its own');
  });

  test('a single anomaly with NO decline-detection reason is still just one family', () => {
    // This is the exact failure mode the request calls out: "do not create
    // recommendations simply because an anomaly exists".
    const decline = { reasons: [], impressionsLost: 0, impressionsAtRisk: 0 };
    const insights = [{ page: '/x', insight_type: 'anomaly', evidence: { direction: 'low', method: 'zscore', score: 4.1 } }];
    const { families, signals } = familiesForDecliningPage(decline, insights);
    assert.equal(families.size, 1);
    assert.equal(signals.length, 1);
  });

  test('position erosion + impressions decline + anomaly + forecast_risk fuse into four corroborating families', () => {
    const decline = {
      reasons: [
        'position 4.0 -> 6.2 (slipped 2.2 places)',
        'impressions 2000 -> 1200 (35% below where the site-wide trend puts it)',
      ],
      impressionsLost: 800, impressionsAtRisk: 1200,
    };
    const insights = [
      { page: '/p', insight_type: 'anomaly', evidence: { direction: 'low', method: 'iqr', score: 2.1 } },
      { page: '/p', insight_type: 'forecast_risk', forecastSkill: 'proven', evidence: { confidence: 0.72, pct_projected_change: -22 } },
    ];
    const { families } = familiesForDecliningPage(decline, insights);
    assert.equal(families.size, 4);
    assert.ok(families.has('position-erosion'));
    assert.ok(families.has('impressions-decline'));
    assert.ok(families.has('anomaly'));
    assert.ok(families.has('forecast_risk'));
    assert.ok(families.size >= MIN_CORROBORATION_TO_ACT, 'four corroborating signals must clear the evidence bar');
  });

  test('a page-decline THRESHOLD warning is worded as "at least N% below the recent average", not as a projected change', () => {
    const decline = { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'], impressionsLost: 0, impressionsAtRisk: 500 };
    const threshold = { page: '/p', insight_type: 'forecast_risk', forecastSkill: 'proven', evidence: { confidence: 0.7, projection_basis: 'decline_threshold_of_the_model_label', decline_threshold_pct: 20, pct_projected_change: -20 } };
    const ordinary = { page: '/p', insight_type: 'forecast_risk', forecastSkill: 'proven', evidence: { confidence: 0.7, pct_projected_change: -22 } };
    const detailOf = (insight) => familiesForDecliningPage(decline, [insight]).signals.find((x) => x.family === 'forecast_risk').detail;
    assert.match(detailOf(threshold), /at least 20% below the recent average/);
    assert.doesNotMatch(detailOf(threshold), /projected change/);
    assert.match(detailOf(ordinary), /-22% projected change/);                 // a real point forecast keeps its wording
  });

  test('a forecast that is not PROVEN never counts as a corroborating family, so it cannot tip a page to act', () => {
    const decline = { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'], impressionsLost: 0, impressionsAtRisk: 500 };
    for (const forecastSkill of ['unproven', 'worse', undefined]) {
      const insights = [{ page: '/p', metric_key: 'gsc_clicks', insight_type: 'forecast_risk', forecastSkill, evidence: { confidence: 0.9, pct_projected_change: -40 } }];
      const { families, signals, forecastConfidence, withheldForecasts } = familiesForDecliningPage(decline, insights);
      assert.equal(families.has('forecast_risk'), false, `skill=${forecastSkill}`);
      assert.ok(families.size < MIN_CORROBORATION_TO_ACT, 'position erosion alone stays below the act bar');
      assert.equal(signals.some((x) => x.family === 'forecast_risk'), false);
      assert.equal(forecastConfidence, null, 'a withheld forecast must not lend its confidence to the conclusion');
      assert.equal(withheldForecasts.length, 1);
    }
  });

  test('a POSITIVE anomaly (direction high) is never counted as decline evidence', () => {
    const decline = { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'], impressionsLost: 0, impressionsAtRisk: 500 };
    const insights = [{ page: '/p', insight_type: 'anomaly', evidence: { direction: 'high', method: 'zscore', score: 3.5 } }];
    const { families } = familiesForDecliningPage(decline, insights);
    assert.equal(families.size, 1, 'a high-direction anomaly on a declining page is not corroborating decline evidence');
  });

  test('a rising trend_shift is excluded even though the page is otherwise declining', () => {
    const decline = { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'], impressionsLost: 0, impressionsAtRisk: 500 };
    const insights = [{ page: '/p', insight_type: 'trend_shift', evidence: { pct_change: 12 } }];
    const { families } = familiesForDecliningPage(decline, insights);
    assert.equal(families.size, 1);
  });

  test('content_decay (3 weeks down in a row and down on the month) is its own corroborating family, with a plain-language detail', () => {
    const decline = { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'], impressionsLost: 0, impressionsAtRisk: 500 };
    const insights = [{ page: '/p', insight_type: 'content_decay', evidence: { consecutive_weeks: 3, wow_pct_changes: [-12, -15, -20], mom_pct_change: -35 } }];
    const { families, signals } = familiesForDecliningPage(decline, insights);
    assert.equal(families.size, 2);
    assert.ok(families.has('content_decay'));
    assert.match(signals.find((x) => x.family === 'content_decay').detail, /3 weeks in a row and -35% month on month/);
  });

  // 2026-09 Data Analyst audit finding #2: the Python Root Cause Analysis
  // Engine's real output (store/data-analyst.js's getRecentPageInsights,
  // joined from root_cause_analysis_runs/nodes) was computed but never
  // surfaced on the Node side.
  describe('topRootCause', () => {
    test('no insight carries a topRootCause: stays null, never fabricated', () => {
      const decline = { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'], impressionsLost: 0, impressionsAtRisk: 500 };
      const insights = [{ page: '/p', insight_type: 'anomaly', evidence: { direction: 'low', method: 'zscore', score: 3 } }];
      const { topRootCause } = familiesForDecliningPage(decline, insights);
      assert.equal(topRootCause, null);
    });

    test('a single insight with a real topRootCause is surfaced as-is', () => {
      const decline = { reasons: [], impressionsLost: 0, impressionsAtRisk: 0 };
      const insights = [{
        page: '/p', insight_type: 'anomaly', evidence: { direction: 'low', method: 'zscore', score: 3 },
        topRootCause: { dimensionType: 'device', dimensionValue: 'mobile', sharePct: 62.4 },
      }];
      const { topRootCause } = familiesForDecliningPage(decline, insights);
      assert.deepEqual(topRootCause, { dimensionType: 'device', dimensionValue: 'mobile', sharePct: 62.4 });
    });

    test('multiple insights each with a topRootCause: picks the highest sharePct, not the first or last', () => {
      const decline = { reasons: [], impressionsLost: 0, impressionsAtRisk: 0 };
      const insights = [
        { page: '/p', insight_type: 'anomaly', evidence: { direction: 'low' }, topRootCause: { dimensionType: 'country', dimensionValue: 'US', sharePct: 30 } },
        { page: '/p', insight_type: 'trend_shift', evidence: { pct_change: -20 }, topRootCause: { dimensionType: 'device', dimensionValue: 'mobile', sharePct: 71 } },
      ];
      const { topRootCause } = familiesForDecliningPage(decline, insights);
      assert.deepEqual(topRootCause, { dimensionType: 'device', dimensionValue: 'mobile', sharePct: 71 });
    });

    test('an insight not counted as a decline signal never contributes its topRootCause either', () => {
      const decline = { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'], impressionsLost: 0, impressionsAtRisk: 500 };
      // Positive-direction anomaly — excluded from decline evidence entirely.
      const insights = [{ page: '/p', insight_type: 'anomaly', evidence: { direction: 'high' }, topRootCause: { dimensionType: 'device', dimensionValue: 'mobile', sharePct: 90 } }];
      const { topRootCause } = familiesForDecliningPage(decline, insights);
      assert.equal(topRootCause, null);
    });
  });
});

describe('buildNarrative — root-cause clause (preserves existing evidence/uncertainty handling)', () => {
  const base = {
    page: '/p', decline: { reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'] },
    families: new Set(['position-erosion', 'anomaly']), signals: [], forecastConfidence: null,
    mapping: {}, mappingText: 'Maps to the pricing page.', verdict: 'act', direction: 'decline-risk',
    action: { generatorId: 'qa-content', params: { page: '/p' } },
  };

  test('no topRootCause: why-text is unchanged from before this feature existed, no fabricated clause', () => {
    const narrative = buildNarrative({ ...base, topRootCause: null });
    assert.doesNotMatch(narrative.why, /independently-ranked contributor/);
  });

  test('a real topRootCause is appended to why, never overwrites cause (the product-mapping text)', () => {
    const narrative = buildNarrative({ ...base, topRootCause: { dimensionType: 'device', dimensionValue: 'mobile', sharePct: 62.4 } });
    assert.match(narrative.why, /largest independently-ranked contributor is device "mobile"/);
    assert.match(narrative.why, /~62% of the site-level baseline change/);
    assert.equal(narrative.cause, 'Maps to the pricing page.', 'cause stays the product-mapping text, untouched');
  });

  test('the root-cause clause preserves uncertainty — never claims sole causation', () => {
    const narrative = buildNarrative({ ...base, topRootCause: { dimensionType: 'country', dimensionValue: 'IN', sharePct: 40 } });
    assert.match(narrative.why, /not necessarily the sole cause/);
    assert.match(narrative.why, /evaluated independently/);
  });
});

describe('generatorForDecliningPage', () => {
  test('position erosion routes to qa-content (answer the query more directly)', () => {
    const { generatorId } = generatorForDecliningPage({ reasons: ['position 4.0 -> 6.2 (slipped 2.2 places)'] }, '/p');
    assert.equal(generatorId, 'qa-content');
  });
  test('CTR decay routes to meta-title (a presentation problem)', () => {
    const { generatorId } = generatorForDecliningPage({ reasons: ['CTR 5.0% -> 3.0% (40% decay)'] }, '/p');
    assert.equal(generatorId, 'meta-title');
  });
  test('impressions-only decline routes to expand-content (a coverage problem)', () => {
    const { generatorId } = generatorForDecliningPage({ reasons: ['impressions 2000 -> 1200 (35% below where the site-wide trend puts it)'] }, '/p');
    assert.equal(generatorId, 'expand-content');
  });
});

// A title fix needs the query it is written for; without one generators/meta-title.js throws, so the action must carry it or not exist.
import { withRequiredQuery } from './analyst-fusion.js';
test('withRequiredQuery fills the page\'s top query for a title fix, and drops the action when none is on record', async () => {
  const page = 'https://x.test/a';
  const found = await withRequiredQuery(1, { generatorId: 'meta-title', params: { page } }, [], async () => 'seo report');
  assert.deepEqual(found.params, { page, query: 'seo report' });
  assert.equal(await withRequiredQuery(1, { generatorId: 'meta-title', params: { page } }, [], async () => null), null);
  const known = await withRequiredQuery(1, { generatorId: 'meta-title', params: { page } }, ['known q'], async (s, p, k) => k[0]);
  assert.equal(known.params.query, 'known q');
  const other = { generatorId: 'expand-content', params: { page } };
  assert.equal(await withRequiredQuery(1, other, [], async () => { throw new Error('must not look up'); }), other);
});
