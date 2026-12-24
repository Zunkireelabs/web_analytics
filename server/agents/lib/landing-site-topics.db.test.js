import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as dbm from '../../db.js';
import { getSiteById } from '../../store/read.js';
import { docHash, docTag } from './client-topics.js';
import { runKeywordScheduleForSite } from './keyword-schedule.js';
import { runAiVisibilityShipForAllSites } from '../../job.js';

const { query } = dbm; let siteId;
after(async () => { await query('DELETE FROM sites WHERE id = $1', [siteId]).catch(() => {}); await dbm.pool.end(); });

// MOBILISE, 2026-12-24: topics marked as our own research and prompts drafted as blogs produced nothing for weeks.
test('on a landing-page site a lost client topic and an AI prompt both become landing pages, never blogs, and only once', async () => {
  const d = `l${crypto.randomBytes(4).toString('hex')}.test`;
  siteId = (await dbm.createClientSite({ name: `landing-${d}`, websiteDomain: d, timezone: 'UTC', propertyType: 'website' })).id;
  await query('UPDATE sites SET url_file_map = $2 WHERE id = $1', [siteId, JSON.stringify({ _rev: 0, newContentTargets: {
    'blog-outline': { topicsOnly: true }, 'landing-page': { dir: 'src/solutions', mode: 'clone-sibling', topicsAsLandingPages: true, urlPattern: '/solutions/{slug}/' } } })]);
  await query(`INSERT INTO brand_documents (site_id, name, content) VALUES ($1, 'Topics', 'x')`, [siteId]);
  const { rows: [doc] } = await query('SELECT id FROM brand_documents WHERE site_id = $1', [siteId]);
  const gap = (topic, status, reason) => query(
    `INSERT INTO keyword_gaps (site_id, topic, reason, status, source, search_intent, product_relevance, coverage_status, coverage_checked_at) VALUES ($1,$2,$3,$4,'claude_research','informational','supporting','opportunity',now())`, [siteId, topic, reason, status]);
  const tag = docTag(doc.id, await docHash('x'));
  await gap('What your price is saying', 'pending_review', `${tag} Angle: a`);
  await gap('What marketing should refuse to automate', 'accepted', `${tag} Angle: b`);
  for (const p of ['B2B marketing agency in Seattle', 'best B2B marketing agencies in Seattle']) {
    await query(`INSERT INTO ai_tracked_prompts (site_id, prompt_text, source, active, ship_requested_at) VALUES ($1,$2,'service',true,now())`, [siteId, p]);
  }
  const run = async () => {
    const site = await getSiteById(siteId);
    await runKeywordScheduleForSite(siteId, site, { now: new Date('2026-12-25T06:00:00Z'), deps: { aiAllowedNow: async () => true } });
    await runAiVisibilityShipForAllSites({ listAllSites: async () => [site], autoQueueLimit: 0 });
  };
  await run(); await run();
  const { rows } = await query(`SELECT recommendation_type AS type, params->>'topic' AS topic FROM recommendations WHERE site_id = $1 ORDER BY 2`, [siteId]);
  assert.deepEqual(rows.map((r) => r.type), ['landing-page', 'landing-page', 'landing-page'], JSON.stringify(rows));
  assert.deepEqual(rows.filter((r) => r.topic.startsWith('What')).length, 2);
  assert.equal((await query('SELECT 1 FROM drafts WHERE site_id = $1', [siteId])).rows.length, 0, 'drafting is left to the worker');
});
