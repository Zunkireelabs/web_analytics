import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runAnalystSyncForAllSites, runAnalystFusionForAllSites } from './job.js';

// The nightly analyst sync and the fusion job must not turn findings into recommendations unless the analyst confirmed a complete
// analysis that covers the site (agents/lib/analyst-findings-gate.js). The analyst service itself must not even be called.
const sites = [{ id: 1, name: 'Zunkiree' }, { id: 8871, name: 'SuperRank' }];
const failIfFetched = () => { throw new Error('the analyst service must not be called for a blocked site'); };

describe('findings gate on the analyst jobs', () => {
  test('sync: with no confirmed analysis every site is blocked and the analyst is never queried', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = failIfFetched;
    try {
      const totals = await runAnalystSyncForAllSites({ listSites: async () => sites, gate: { state: 'missing', reason: 'the analyst has never confirmed a complete analysis' } });
      assert.equal(totals.blocked, 2);
      assert.equal(totals.created, 0);
    } finally { globalThis.fetch = original; }
  });

  test('sync: a site the latest complete analysis did not cover is blocked while a covered site is allowed through the gate', async () => {
    const original = globalThis.fetch;
    const queried = [];
    globalThis.fetch = async (url) => { queried.push(String(url)); return { ok: true, json: async () => ({ insights: [] }) }; };
    process.env.DATA_ANALYST_AGENT_ADMIN_KEY = 'k';
    try {
      const gate = { state: 'complete', covered: new Set([1]), excluded: { 8871: 'run_predictions: page_query is 55 day(s) old' } };
      const totals = await runAnalystSyncForAllSites({ listSites: async () => sites, gate });
      assert.equal(totals.blocked, 1);                                                  // SuperRank blocked
      assert.equal(queried.some((u) => u.includes('/clients/8871/')), false);           // never queried
      assert.equal(queried.some((u) => u.includes('/clients/1/insights')), true);       // Zunkiree was
    } finally { globalThis.fetch = original; delete process.env.DATA_ANALYST_AGENT_ADMIN_KEY; }
  });

  test('fusion: a blocked site still gets the app\'s OWN fusion (no Python findings); an allowed site gets the full one', async () => {
    const fused = [];
    const totals = await runAnalystFusionForAllSites({
      listSites: async () => sites,
      gate: { state: 'complete', covered: new Set([8871]), excluded: {} },
      fuse: async (id, opts) => { fused.push([id, opts.appDataOnly === true]); return { created: 1, monitored: 0, freshness: { verdict: 'fresh' } }; },
    });
    assert.equal(fused.length, 2);
    assert.deepEqual(fused.filter(([id]) => id === 8871), [[8871, false]]);
    assert.equal(fused.filter(([, appOnly]) => appOnly).length, 1);
    assert.equal(totals.blocked, 1);
    assert.equal(totals.appDataOnly, 1);
    assert.equal(totals.created, 2);
  });

  test('fusion: a failed analysis (marker not completed) blocks the Python findings for every site, but each still runs on its own data only', async () => {
    const fused = [];
    const totals = await runAnalystFusionForAllSites({
      listSites: async () => sites,
      gate: { state: 'incomplete', reason: "the analyst's latest analysis did not complete: findings incomplete: run_insight_engine: failed" },
      fuse: async (id, opts) => { fused.push([id, opts.appDataOnly === true]); return { created: 0, monitored: 0 }; },
    });
    assert.equal(fused.length, 2);
    assert.ok(fused.every(([, appOnly]) => appOnly === true), 'no Python signal may be used when the findings are unconfirmed');
    assert.equal(totals.blocked, 2);
  });
});

// The forecast skill gate on the plain nightly sync (agents/lib/analyst-forecast-skill.js).
describe('forecast skill gate on the nightly sync', () => {
  const today = new Date().toISOString().slice(0, 10);
  const mk = (insight_type, metric_key) => ({ insight_type, metric_key, dimension_type: 'page', dimension_value: `/${metric_key}`, period_start: today, generated_at: new Date().toISOString(), evidence: {} });
  const insights = [mk('forecast_risk', 'bad'), mk('forecast_risk', 'good'), mk('anomaly', 'bad')];
  const skill = { available: true, byMetric: { bad: { verdict: 'worse', reason: 'r' }, good: { verdict: 'proven', reason: 'r' } } };

  test('a forecast that loses to the baseline is withheld before sync; the rest pass, annotated', async () => {
    let received;
    const totals = await runAnalystSyncForAllSites({
      listSites: async () => [{ id: 1, name: 'Zunkiree' }],
      gate: null, loadSkill: async () => skill, fetchInsights: async () => insights,
      sync: async (id, list) => { received = list; return { created: list.length, skipped: 0, ineligible: 0 }; },
    });
    assert.equal(totals.forecastsWithheld, 1);
    assert.deepEqual(received.map((i) => `${i.insight_type}:${i.metric_key}`), ['forecast_risk:good', 'anomaly:bad']);
    assert.equal(received[0].forecastSkill, 'proven');
  });

  test('an unreachable scorecard does not stop the sync: forecasts pass as unproven', async () => {
    let received;
    await runAnalystSyncForAllSites({
      listSites: async () => [{ id: 1, name: 'Zunkiree' }],
      gate: null, loadSkill: async () => ({ available: false, byMetric: {} }), fetchInsights: async () => [mk('forecast_risk', 'good')],
      sync: async (id, list) => { received = list; return { created: 1, skipped: 0, ineligible: 0 }; },
    });
    assert.equal(received[0].forecastSkill, 'unproven');
  });
});


describe('the analyst going silent is recorded with its reason', () => {
  test('a site skipped by the findings gate, a stale site and a failing site each leave a record', async () => {
    const recorded = [];
    await runAnalystFusionForAllSites({
      listSites: async () => [{ id: 1, name: 'A' }, { id: 2, name: 'B' }, { id: 3, name: 'C' }],
      gate: { state: 'complete', covered: new Set([2, 3]), excluded: { 1: 'run_predictions: page_query is 55 day(s) old' } },
      fuse: async (id) => { if (id === 3) throw new Error('boom'); return { created: 0, monitored: 1, freshness: { verdict: 'stale' } }; },
      recordFailure: async (step, err) => { recorded.push({ step, message: err.message }); },
    });
    assert.deepEqual(recorded.map((r) => r.step), ['analyst fusion site 1', 'analyst fusion site 2', 'analyst fusion site 3']);
    assert.match(recorded[0].message, /findings gate.*55 day/);
    assert.match(recorded[1].message, /stale/);
    assert.match(recorded[2].message, /failed: boom/);
  });
  test('a recording that throws never breaks the run', async () => {
    const totals = await runAnalystFusionForAllSites({
      listSites: async () => [{ id: 2, name: 'B' }],
      gate: { state: 'complete', covered: new Set([2]), excluded: {} },
      fuse: async () => ({ created: 0, monitored: 1, freshness: { verdict: 'stale' } }),
      recordFailure: async () => { throw new Error('db down'); },
    });
    assert.equal(totals.stale, 1);
  });
});
