// approveAndPublishDraft -> GitHub, for a site with two audiences and per-audience blog targets, on the REAL Quality Gate, approval flow, frontend implementer
// and a real Postgres. Only GitHub (github-ops push/PR, github client reads) and the browser-based design/render checks are replaced, and every GitHub write is
// recorded so each case can say exactly what was (not) sent. Run on the disposable database only:
//   DATABASE_URL=postgres://postgres:verify@127.0.0.1:55433/verify_audience DB_SSL=off node --experimental-test-module-mocks --test server/routes/audience-publish.db.test.js
import 'openai'; // load before mock.module() is installed: on Node 20 the mock loader breaks openai's formdata-node import (CI runs Node 20)
import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { query, pool } from '../db.js';

const roster = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url), 'utf8'));
const noTargets = (p) => ({ ...p, audiences: p.audiences.map(({ blogTarget, ...a }) => a) }); // these suites build their own blog targets; the roster's real Zennly one is asserted in client-roster.test.js
const policy = noTargets(roster.clients.find((c) => c.siteId === 8872).sitePolicy);
const pushes = []; const prs = [];
const real = {};
for (const m of ['../implementers/lib/github-ops.js', '../github/client.js', '../implementers/lib/rendering-gate.js']) real[m] = await import(m);
const stub = (path, over) => mock.module(new URL(path, import.meta.url).href, { namedExports: { ...real[path], ...over } });
stub('../implementers/lib/github-ops.js', {
  resolveBatchBranch: async () => ({ batchInfo: { exists: false, conflicted: false } }),
  pushDraftBranch: async (site, draft, files) => { pushes.push({ draftId: draft.id, files: files.map((f) => f.path) }); return { ok: true, branchName: `auto/${draft.id}`, commitSha: 'abc', files: files.map((f) => f.path) }; },
  openPrForBranch: async (site, draft, branch) => { prs.push({ draftId: draft.id, branch }); return { ok: true, prNumber: 7, prUrl: 'https://example.test/pull/7' }; },
});
stub('../github/client.js', { getFileContent: async () => null, getRepoTree: async () => ({ files: [], truncated: false }) });
stub('../implementers/lib/rendering-gate.js', { validateRendering: async () => ({ ok: true, markdownCapable: true }) });
process.env.LIVE_DESIGN_VALIDATION = 'false'; // the browser-based design stage is not what is under test
const { approveAndPublishDraft } = await import('./action-center.js');

const sentences = (n, w = 'Short clear sentences help readers.') => Array.from({ length: n }, (_, i) => `${w} Point ${i}.`).join(' ');
const MARKET = 'Looking for a haircut near me? Find a salon, read reviews and book online. Here is what to expect on your first visit.';
const BIZ = 'Your clients forget appointments, and no-show cost your business revenue. Booking software lets your staff fill the calendar.';
// A post the real Quality Gate passes on its own merits (length, meta, quick answer, links, image), so a refusal below can only be the audience's doing.
const content = (body, audience, extra = {}) => ({
  title: 'How to choose a good salon', topic: 'How to choose a good salon',
  metaDescription: 'Looking for a haircut near me? Compare salons, read reviews and book online with confidence, with a short guide to your first visit.',
  quickAnswer: 'Choose a salon by reading reviews, comparing prices and booking online.',
  featuredImage: { url: 'https://images.pexels.com/photos/1/a.jpg', alt: 'A salon chair' },
  sections: [{ heading: 'Start with reviews', body: `${body} ${sentences(15)} See [our guide](/blog/first-visit) and [prices](/blog/prices).` }, { heading: 'Compare the details', body: sentences(25) }],
  ...(audience ? { audience: { id: audience } } : {}), ...extra,
});
// The business reader's post: its own meta, quick answer and links, like a real generated post (the marketplace wording must not leak into it).
const bizPost = (extra = {}) => content(BIZ, 'business', { title: 'How to cut no-shows', topic: 'How to cut no-shows', metaDescription: 'Your clients forget appointments and no-show cost your business revenue. Booking software lets your staff fill the calendar, with a short guide for owners.', quickAnswer: 'Reduce no-shows with reminders and a booking system your staff can run.', sections: [{ heading: 'Remind your clients', body: `${BIZ} ${sentences(15)} See [the business guide](/businesses/blog/reminders).` }, { heading: 'Plan your calendar', body: sentences(25) }], ...extra });
// What generation stores for a post: the finished file, carrying the post's own title and text.
const fileOf = (c) => `---\ntitle: "${c.title}"\n---\n\n${c.sections.map((x) => `## ${x.heading}\n\n${x.body}`).join('\n\n')}\n`;
const BIZ_T = { dir: 'src/business/blog', extension: '.md', urlPattern: '/businesses/blog/{slug}' };
const MARKET_T = { dir: 'src/blog', extension: '.md', urlPattern: '/blog/{slug}' };

describe('approveAndPublishDraft with per-audience blog targets', () => {
  const sites = {};
  const made = [];
  // The browser-based design checks are switched off per site (not what is under test); the audience gate mode is left at its default.
  const RUN = Date.now(); // sites made by an approval gain child rows (jobs, lessons): a run-unique name never collides with an earlier run's leftovers
  const wipe = async () => { const ids = (await query("SELECT id FROM sites WHERE name LIKE 'Audience Publish %'")).rows.map((r) => r.id); for (const id of ids) { await query('DELETE FROM drafts WHERE site_id = $1', [id]); await query('DELETE FROM sites WHERE id = $1', [id]).catch(() => {}); } };
  before(async () => {
    const mk = async (key, ufm) => { ufm.siteRoot = { inlineProse: 'layout' }; ufm.sitePolicy = { ...(ufm.sitePolicy || {}), gateModes: { designProtection: 'off', designGate: 'off' } }; sites[key] = (await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, repo_owner, repo_name, url_file_map) VALUES ($1, $2, 'test-ga4', 'acme', 'web', $3) RETURNING *`, [`Audience Publish ${key} ${RUN}`, `sc-domain:audience-publish-${key}-${RUN}.example`, JSON.stringify(ufm)])).rows[0]; };
    const aud = (t) => policy.audiences.map((a) => (t[a.id] ? { ...a, blogTarget: t[a.id] } : a));
    await mk('both', { sitePolicy: { ...policy, audiences: aud({ business: BIZ_T }) }, newContentTargets: { 'blog-outline': MARKET_T } });
    await mk('single', { sitePolicy: { ...policy, audiences: aud({}) }, newContentTargets: { 'blog-outline': MARKET_T } });
    await mk('plain', { newContentTargets: { 'blog-outline': MARKET_T } }); // a client with no audiences at all
  });
  after(async () => { await wipe(); await pool.end(); });

  const draftFor = async (site, c, { rendered = null, path = null } = {}) => {
    const r = await query(`INSERT INTO drafts (site_id, action_type, status, input, content, rendered_body, target_file_path) VALUES ($1, 'blog-outline', 'submitted_for_approval', '{}', $2, $3, $4) RETURNING *`, [site.id, JSON.stringify(c), rendered, path]);
    made.push(r.rows[0].id); return r.rows[0];
  };
  const status = async (d) => (await query('SELECT status, apply_error FROM drafts WHERE id = $1', [d.id])).rows[0];
  const attempt = async (site, d) => { pushes.length = 0; prs.length = 0; try { return { ok: true, out: await approveAndPublishDraft(site.id, d.id, { userId: null }) }; } catch (e) { return { ok: false, err: e }; } };
  const nothingSent = () => { assert.equal(pushes.length, 0, 'no GitHub push'); assert.equal(prs.length, 0, 'no pull request'); };

  test('a business post publishes to the business folder; a marketplace post to the marketplace folder; each PR is opened', async () => {
    const b = await draftFor(sites.both, bizPost(), { rendered: fileOf(bizPost()), path: 'src/business/blog/how-to-cut-no-shows.md' });
    const rb = await attempt(sites.both, b);
    assert.equal(rb.ok, true, rb.err?.message); assert.equal(pushes.length, 1); assert.match(pushes[0].files[0], /^src\/business\/blog\//); assert.equal(prs.length, 1);
    const m = await draftFor(sites.both, content(MARKET, 'marketplace'), { rendered: fileOf(content(MARKET, 'marketplace')), path: 'src/blog/how-to-choose-a-good-salon.md' });
    const rm = await attempt(sites.both, m);
    assert.equal(rm.ok, true, rm.err?.message); assert.match(pushes[0].files[0], /^src\/blog\//);
  });

  test('wrong-reader words, a missing stamp and an unknown stamp are refused at approval, nothing is sent, and the draft stays unapproved', async () => {
    for (const [label, c, code] of [
      ['business words stamped marketplace', content(BIZ, 'marketplace'), /audience-(wrong-reader|mixed-messaging|wrong-cta)/],
      ['no stamp, topic unclear', content(MARKET, null, { topic: 'Seasonal trends', title: 'Seasonal trends' }), /audience-unresolved/],
      ['stamp for an audience the site does not have', content(MARKET, 'retired'), /audience-unresolved/],
    ]) {
      const d = await draftFor(sites.both, c);
      const r = await attempt(sites.both, d);
      assert.equal(r.ok, false, label); assert.equal(r.err.status, 422, label); assert.match(r.err.message, code, label);
      nothingSent(); assert.equal((await status(d)).status, 'submitted_for_approval', label);
    }
  });

  test('a business post on a site whose business reader has no target of its own is refused (it would go live in /blog)', async () => {
    const d = await draftFor(sites.single, bizPost());
    const r = await attempt(sites.single, d);
    assert.equal(r.ok, false); assert.match(r.err.message, /audience-wrong-destination/); nothingSent();
    assert.equal((await status(d)).status, 'submitted_for_approval');
  });

  test('a body prepared before the reader had its own target, sitting in the wrong folder, is refused even though its words pass', async () => {
    const d = await draftFor(sites.both, bizPost(), { rendered: '---\ntitle: x\n---\nbody', path: 'src/blog/how-to-cut-no-shows.md' });
    const r = await attempt(sites.both, d);
    assert.equal(r.ok, false); nothingSent();
    assert.match(String(r.err.message), /prepared file src\/blog\/how-to-cut-no-shows\.md is not in its audience's blog folder \(src\/business\/blog\)/);
  });

  test('gate modes: log and off cannot let a wrong destination or unknown stamp through', async () => {
    const prev = process.env.AUDIENCE_GATE;
    try {
      for (const mode of ['log', 'off']) {
        process.env.AUDIENCE_GATE = mode;
        const wrongPlace = await draftFor(sites.single, bizPost());
        assert.equal((await attempt(sites.single, wrongPlace)).ok, false, `${mode}: destination`); nothingSent();
        const unknown = await draftFor(sites.both, content(MARKET, 'retired'));
        assert.equal((await attempt(sites.both, unknown)).ok, false, `${mode}: stamp`); nothingSent();
      }
    } finally { if (prev === undefined) delete process.env.AUDIENCE_GATE; else process.env.AUDIENCE_GATE = prev; }
  });

  test('a client with no audiences publishes exactly as before, with or without a stamp', async () => {
    const d = await draftFor(sites.plain, content(MARKET, null), { rendered: fileOf(content(MARKET, null)), path: 'src/blog/how-to-choose-a-good-salon.md' });
    const r = await attempt(sites.plain, d);
    assert.equal(r.ok, true, r.err?.message); assert.match(pushes[0].files[0], /^src\/blog\//);
  });
});
