import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as dbm from '../../db.js';
import { syncGrowthLinks, linkTargets } from './link-growth.js';
import { recoverPostAddresses } from './fix-impact.js';

const { query } = dbm; const created = [];
after(async () => { for (const id of created) await query('DELETE FROM sites WHERE id = $1', [id]).catch(() => {}); await dbm.pool.end(); });
const day = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

async function newSite() {
  const d = `g${crypto.randomBytes(4).toString('hex')}.test`;
  const site = await dbm.createClientSite({ name: `link-growth-${d}`, websiteDomain: d, timezone: 'UTC', propertyType: 'website' });
  created.push(site.id);
  const gsc = (path, q, { clicks = 0, impressions = 50, position, ago = 5 }) => query(
    `INSERT INTO gsc_query_page (site_id, date, query, page, clicks, impressions, ctr, position) VALUES ($1,$2,$3,$4,$5,$6,0,$7)`, [site.id, day(ago), q, `https://${d}${path}`, clicks, impressions, position]);
  const recs = async () => (await query('SELECT * FROM recommendations WHERE site_id = $1 ORDER BY id', [site.id])).rows;
  return { site, d, gsc, recs };
}

test('declining pages come first, then the most shown; other hosts, legal pages and repeats are left out', () => {
  const t = linkTargets({
    domain: 'a.test',
    declines: new Map([['https://a.test/x', { reasons: ['r'], impressionsLost: 5 }], ['https://a.test/y', { reasons: ['r'], impressionsLost: 50 }]]),
    close: [{ page: 'https://a.test/small', impressions: 11, position: 12 }, { page: 'https://a.test/x/', impressions: 99, position: 12 }, { page: 'https://a.test/big', impressions: 80, position: 15 },
      { page: 'https://other.test/z', impressions: 80, position: 15 }, { page: 'https://a.test/privacy', impressions: 80, position: 15 }],
  });
  assert.deepEqual(t.map((x) => x.page.replace('https://a.test', '')), ['/y', '/x', '/big', '/small']);
});

describe('syncGrowthLinks on a real database', () => {
  test('fills only the room left, from pages Google shows, once per page', async () => {
    const { site, gsc, recs, d } = await newSite();
    await gsc('/blog/close', 'near', { position: 14 });
    await gsc('/blog/far', 'far', { position: 55 });
    await gsc('/blog/first', 'top', { position: 3, clicks: 9 });
    await gsc('/blog/shown', 'top2', { position: 4 });
    assert.equal((await syncGrowthLinks(site.id, { site, limit: 0 })).created, 0, 'a full day gets nothing extra');
    assert.equal((await syncGrowthLinks(site.id, { site })).created, 1);
    const [r] = await recs();
    assert.equal(r.params.mustLinkTo, `https://${d}/blog/close`);
    assert.equal(r.page, `https://${d}/blog/first`, 'a page that earns clicks is preferred');
    assert.equal(r.priority, 'low');
    assert.equal((await syncGrowthLinks(site.id, { site })).created, 0, 'not queued twice');
  });

  test('a link stuck on a page that cannot be edited is moved to another page', async () => {
    const { site, gsc, recs, d } = await newSite();
    await gsc('/blog/close', 'near', { position: 14 });
    await gsc('/blog/stuck', 'top', { position: 3, clicks: 9 });
    await gsc('/blog/other', 'top2', { position: 4, clicks: 1 });
    await syncGrowthLinks(site.id, { site });
    await query(`UPDATE recommendations SET blocked_reason = 'no place for a link', risk_tier = 'manual' WHERE site_id = $1`, [site.id]);
    assert.equal((await syncGrowthLinks(site.id, { site })).created, 1);
    assert.deepEqual((await recs()).map((r) => [r.page.replace(`https://${d}`, ''), r.status]), [['/blog/stuck', 'superseded'], ['/blog/other', 'open']]);
  });

  test('a falling page is supported the same day', async () => {
    const { site, gsc, recs, d } = await newSite();
    await gsc('/blog/falling', 'q', { position: 3, impressions: 400, clicks: 20, ago: 13 });
    await gsc('/blog/falling', 'q', { position: 8, impressions: 90, clicks: 1, ago: 5 });
    for (const ago of [13, 5]) await gsc('/blog/steady', 's', { position: 3, impressions: 300, clicks: 15, ago });
    await syncGrowthLinks(site.id, { site });
    const [r] = await recs();
    assert.equal(r.params.mustLinkTo, `https://${d}/blog/falling`);
    assert.equal(r.priority, 'high');
  });
});

test('a published post whose address was never recorded becomes measurable; one with no provable address stays as it was', async () => {
  const { site, d } = await newSite();
  await query(`UPDATE sites SET url_file_map = $2 WHERE id = $1`, [site.id, JSON.stringify({ _rev: 0, newContentTargets: { 'blog-outline': { dir: 'content/blog', extension: '.md', urlPattern: '/blog/{slug}' } } })]);
  const add = async (path) => {
    const { rows: [dr] } = await query(`INSERT INTO drafts (site_id, action_type, source, input, content, status, target_file_path) VALUES ($1, 'blog-outline', 'test', '{}', '{}', 'implemented', $2) RETURNING id`, [site.id, path]);
    return (await query(`INSERT INTO fix_impact (site_id, draft_id, generator_id, merged_at, measure_after, status) VALUES ($1, $2, 'blog-outline', now(), now() + interval '31 days', 'unmeasurable') RETURNING id`, [site.id, dr.id])).rows[0].id;
  };
  const ok = await add('content/blog/a-post.md'); const no = await add('elsewhere/a-post.md');
  await recoverPostAddresses();
  const get = async (id) => { const { rows: [r] } = await query('SELECT page_url, status FROM fix_impact WHERE id = $1', [id]); return [r.page_url, r.status]; };
  assert.deepEqual(await get(ok), [`https://${d}/blog/a-post`, 'pending']);
  assert.deepEqual(await get(no), [null, 'unmeasurable']);
});
