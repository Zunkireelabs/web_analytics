import { test, describe, after, before } from 'node:test';
import assert from 'node:assert/strict';
import { pool, query } from '../../db.js';
import { getGeneratorTrackRecord } from '../../store/analyst-evidence.js';

// Real database: a client's track record is built from ITS OWN measured fixes only. Two sites, the same generator, opposite histories.
const sites = {};

async function addSite(label) {
  const stamp = `${label}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const { rows } = await query(
    `INSERT INTO sites (name, gsc_property, ga4_property_id, timezone, website_domain) VALUES ('analyst-track-record.db.test.js fixture', $1, $2, 'UTC', $3) RETURNING *`,
    [stamp, stamp, `${label}.track-record-test.example`]);
  return rows[0];
}

// One measured fix for `generator` on `site`. improved: true | false | null (no clear answer). `ctr`: the clear answer is in the click rate only.
async function measured(site, generator, n, improved, { ctr = false } = {}) {
  const page = `https://${site.website_domain}/p${n}`;
  const { rows: [draft] } = await query(
    `INSERT INTO drafts (site_id, action_type, source, input, content, status) VALUES ($1, $2, 'test', $3, '{}', 'implemented') RETURNING id`, [site.id, generator, JSON.stringify({ page })]);
  const none = 'impact-inconclusive';
  const delta = improved == null ? { verdict: none, ctrVerdict: { verdict: 'ctr-inconclusive' } }
    : ctr ? { verdict: none, ctrVerdict: { verdict: improved ? 'ctr-up' : 'ctr-down' } }
      : { verdict: improved ? 'impact-positive' : 'impact-negative' };
  await query(
    `INSERT INTO fix_impact (site_id, draft_id, page_url, generator_id, merged_at, measure_after, status, delta) VALUES ($1, $2, $3, $4, now(), now(), 'measured', $5)`,
    [site.id, draft.id, page, generator, JSON.stringify(delta)]);
}

before(async () => { sites.good = await addSite('good'); sites.bad = await addSite('bad'); });
after(async () => {
  for (const s of Object.values(sites)) {
    await query('DELETE FROM fix_impact WHERE site_id = $1', [s.id]);
    await query('DELETE FROM drafts WHERE site_id = $1', [s.id]);
    await query('DELETE FROM sites WHERE id = $1', [s.id]);
  }
  await pool.end();
});

describe('getGeneratorTrackRecord', () => {
  test('counts only this site, per generator, and leaves out outcomes with no readable direction', async () => {
    for (let i = 0; i < 6; i++) await measured(sites.good, 'meta-title', i, true);      // good site: meta-title always worked
    for (let i = 0; i < 6; i++) await measured(sites.bad, 'meta-title', i, i === 0);    // bad site: it worked 1 time in 6
    await measured(sites.good, 'meta-title', 99, null);                                  // unknown direction: not a miss, not counted
    await measured(sites.good, 'expand-content', 0, false);
    await measured(sites.good, 'expand-content', 1, true, { ctr: true });                // clicks unclear, click rate clearly up

    const good = Object.fromEntries((await getGeneratorTrackRecord(sites.good.id)).map((r) => [r.generator_id, r]));
    const bad = Object.fromEntries((await getGeneratorTrackRecord(sites.bad.id)).map((r) => [r.generator_id, r]));
    assert.deepEqual([good['meta-title'].measured, good['meta-title'].improved], [6, 6]);
    assert.deepEqual([good['expand-content'].measured, good['expand-content'].improved], [2, 1]);
    assert.deepEqual([bad['meta-title'].measured, bad['meta-title'].improved], [6, 1], 'the other client\'s successes never lift this one');
    assert.equal(bad['expand-content'], undefined);
  });

  test('a site with no measured fixes has an empty record', async () => {
    const empty = await addSite('empty');
    try { assert.deepEqual(await getGeneratorTrackRecord(empty.id), []); }
    finally { await query('DELETE FROM sites WHERE id = $1', [empty.id]); }
  });
});
