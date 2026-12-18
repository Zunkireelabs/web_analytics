// Draft -> approval -> GitHub for Zennly's business blog (one JSON file per post), on the REAL roster policy, Quality Gate, approval flow, frontend implementer and a real
// Postgres. Only GitHub is replaced: reads serve a fixture repo of posts in the site's real shape, and every push records the exact file bytes it would send.
// Whether the SITE then discovers and serves that file is a separate check against the real Zennly checkout (reported in the session, not repeatable here).
//   DATABASE_URL=postgres://postgres:verify@127.0.0.1:55433/verify_audience DB_SSL=off node --experimental-test-module-mocks --test server/routes/zennly-json-publish.db.test.js
import { test, describe, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { query, pool } from '../db.js';

const roster = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url), 'utf8'));
const policy = roster.clients.find((c) => c.siteId === 8872).sitePolicy; // exactly what the roster says, hold and all
const pushes = []; const prs = [];
const cta = (h) => ({ heading: h, text: 'Book a 20-minute demo.' });
const sibling = (over = {}) => ({ title: 'Salon billing | Zennly', h1: 'Salon billing', description: 'About billing.', published: '2026-11-01', updated: '2026-11-02', category: 'Operations', categoryAnchor: 'operations', readTime: '4 min read', subtitle: 'Sub.', excerpt: 'Excerpt.', image: '/businesses/assets/images/a.png', imageAlt: 'Alt', sidebarCta: cta('Running a salon?'), bottomCta: cta('Running a salon?'), body: '<p>Hello</p>', faq: [{ question: 'Q?', answer: 'A.' }], related: [{ url: '/businesses/pricing', label: 'Pricing' }], keepReading: [], ...over });
const FILES = { 'src/content/business-blog/salon-billing.json': sibling(), 'src/content/business-blog/gym-billing.json': sibling({ category: 'Gym & Fitness', categoryAnchor: 'gym-fitness', published: '2026-10-01' }) };
const mkt = (over = {}) => ({ image: '/images/a.jpg', slug: 'x', title: 'Lash lift price in Kathmandu', description: 'Lash lift price in Kathmandu from listed studio prices, what is included, how long it lasts and when to book a refill with a studio.', h1: 'Lash lift price', keyword: 'lash lift price', category: 'Lashes & Brows', published: '2026-12-01', readMinutes: 3, answer: 'A lash lift in Kathmandu costs about NPR 2,500 to 4,000 at listed studios.', intro: ['A lash lift curls natural lashes.'], sections: [{ h2: 'Price', body: ['Listed prices vary.'], table: { head: ['', 'Price'], rows: [['Lift', 'NPR 3,000']] } }], faq: [{ q: 'a?', a: 'b' }, { q: 'c?', a: 'd' }, { q: 'e?', a: 'f' }], studios: [], related: [], sources: [], ...over });
Object.assign(FILES, { 'src/content/blog/lash-lift-price.json': mkt({ slug: 'lash-lift-price' }), 'src/content/blog/brow-tint.json': mkt({ slug: 'brow-tint', category: 'Lashes & Brows', published: '2026-11-20', image: '/images/b.jpg' }), 'src/content/blog/spa-day.json': mkt({ slug: 'spa-day', category: 'Spa', published: '2026-11-01' }) });
// Optional real-site run: ZENNLY_REPO=<a checkout> serves that checkout's real posts as the GitHub reads, and ZENNLY_DUMP=<dir> receives the exact files that would be pushed.
const REPO = process.env.ZENNLY_REPO; const DUMP = process.env.ZENNLY_DUMP;
if (REPO) { for (const k of Object.keys(FILES)) delete FILES[k]; for (const d of ['src/content/blog', 'src/content/business-blog']) for (const f of readdirSync(`${REPO}/${d}`)) if (f.endsWith('.json')) FILES[`${d}/${f}`] = JSON.parse(readFileSync(`${REPO}/${d}/${f}`, 'utf8')); }
const real = {};
for (const m of ['../implementers/lib/github-ops.js', '../github/client.js', '../implementers/lib/rendering-gate.js']) real[m] = await import(m);
const stub = (path, over) => mock.module(new URL(path, import.meta.url).href, { namedExports: { ...real[path], ...over } });
stub('../implementers/lib/github-ops.js', {
  resolveBatchBranch: async () => ({ batchInfo: { exists: false, conflicted: false } }),
  pushDraftBranch: async (site, draft, files) => { if (DUMP) for (const f of files) { mkdirSync(`${DUMP}/${f.path.replace(/\/[^/]*$/, '')}`, { recursive: true }); writeFileSync(`${DUMP}/${f.path}`, f.content); } pushes.push({ draftId: draft.id, files: files.map((f) => ({ path: f.path, content: f.content, contentFormat: f.contentFormat })) }); return { ok: true, branchName: `auto/${draft.id}`, commitSha: 'abc', files: files.map((f) => f.path) }; },
  openPrForBranch: async (site, draft, branch) => { prs.push({ draftId: draft.id, branch }); return { ok: true, prNumber: 7, prUrl: 'https://example.test/pull/7' }; },
});
stub('../github/client.js', { getFileContent: async (s, p) => (FILES[p] ? { content: JSON.stringify(FILES[p], null, 2) + '\n' } : null), getRepoTree: async () => ({ files: Object.keys(FILES), truncated: false }) });
stub('../implementers/lib/rendering-gate.js', { validateRendering: async () => ({ ok: true, markdownCapable: true }) });
process.env.LIVE_DESIGN_VALIDATION = 'false';
const { approveAndPublishDraft } = await import('./action-center.js');
const { resolveTargetAndBody } = await import('../implementers/frontend.js');
const { postProblems } = await import('../implementers/lib/json-post.js');
const { marketplaceProblems } = await import('../implementers/lib/marketplace-post.js'); // after the stubs: an earlier import would load the real GitHub client

const sentences = (n) => Array.from({ length: n }, (_, i) => `Short clear sentences help readers. Point ${i}.`).join(' ');
const BIZ = 'Your clients forget appointments, and no-show cost your business revenue. Booking software lets your staff fill the calendar.';
const bizPost = (extra = {}) => ({
  title: 'How to cut no-shows in your salon operations', topic: 'How to cut no-shows in your salon operations', category: 'Operations',
  metaDescription: 'Your clients forget appointments and no-show cost your business revenue. Booking software lets your staff fill the calendar, with a short guide for owners.',
  quickAnswer: 'Reduce no-shows with reminders and a booking system your staff can run.',
  featuredImage: { url: 'https://images.pexels.com/photos/1/a.jpg', alt: 'A salon chair' },
  faqItems: [{ question: 'Do reminders cut no-shows?', answer: 'They remove forgetting, the most common cause.' }],
  sections: [{ heading: 'Remind your clients', body: `${BIZ} ${sentences(15)} See [the business guide](/businesses/blog/reminders).` }, { heading: 'Plan your calendar', body: sentences(25) }],
  audience: { id: 'business' }, ...extra,
});

describe('Zennly business blog: approval writes a JSON post the site accepts', () => {
  const RUN = Date.now(); let site; const made = [];
  before(async () => {
    const ufm = { sitePolicy: { ...policy, gateModes: { designProtection: 'off', designGate: 'off' } }, siteRoot: { inlineProse: 'layout' }, newContentTargets: { 'blog-outline': { dir: 'src/content/blog', extension: '.json', urlPattern: '/blogs/{slug}' } } };
    site = (await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, repo_owner, repo_name, url_file_map) VALUES ($1, $2, 'test-ga4', 'acme', 'web', $3) RETURNING *`, [`Zennly Json ${RUN}`, `sc-domain:zennly-json-${RUN}.example`, JSON.stringify(ufm)])).rows[0];
  });
  after(async () => { await query('DELETE FROM drafts WHERE site_id = $1', [site.id]); await query('DELETE FROM sites WHERE id = $1', [site.id]).catch(() => {}); });
  const draftFor = async (c, { rendered = null, path = null } = {}) => { const r = await query(`INSERT INTO drafts (site_id, action_type, status, input, content, rendered_body, target_file_path) VALUES ($1, 'blog-outline', 'submitted_for_approval', '{}', $2, $3, $4) RETURNING *`, [site.id, JSON.stringify(c), rendered, path]); made.push(r.rows[0].id); return r.rows[0]; };
  const attempt = async (d) => { pushes.length = 0; prs.length = 0; try { return { ok: true, out: await approveAndPublishDraft(site.id, d.id, { userId: null }) }; } catch (e) { return { ok: false, err: e }; } };

  test('an approved business draft pushes exactly one new .json file, valid against the site schema, and opens the PR', async () => {
    const d = await draftFor(bizPost());
    const r = await attempt(d);
    assert.equal(r.ok, true, r.err?.message);
    assert.equal(pushes.length, 1); assert.equal(prs.length, 1);
    assert.deepEqual(pushes[0].files.map((f) => f.path), ['src/content/business-blog/how-to-cut-no-shows-in-your-salon-operations.json']); // one file, no .md, no index to edit
    const f = pushes[0].files[0]; assert.equal(f.contentFormat, 'json');
    const post = JSON.parse(f.content); assert.deepEqual(postProblems(post), []);
    assert.ok(f.content.endsWith('}\n')); assert.equal(post.category, 'Operations'); assert.deepEqual(post.sidebarCta, cta('Running a salon?')); // the site's own CTA wording
    assert.match(post.body, /<h2>Remind your clients<\/h2>/); assert.doesNotMatch(f.content, /pexels|utm_|<script/); // a stock photo is not used: only an image the site already has
  });

  test('the file prepared at generation time is the file that is pushed, and it is checked again at approval', async () => {
    const prepared = await resolveTargetAndBody({ ...site, url_file_map: site.url_file_map }, { action_type: 'blog-outline', content: bizPost({ title: 'Cutting no-shows with reminders and operations' }) });
    assert.equal(prepared.ok, true, prepared.error);
    const d = await draftFor(bizPost({ title: 'Cutting no-shows with reminders and operations' }), { rendered: prepared.body, path: prepared.filePath });
    const r = await attempt(d); assert.equal(r.ok, true, r.err?.message); assert.equal(pushes[0].files[0].content, prepared.body);
    // tampered after generation: the schema check stops it before any push
    const bad = await draftFor(bizPost(), { rendered: JSON.stringify({ ...JSON.parse(prepared.body), body: '<div>x</div>' }), path: 'src/content/business-blog/tampered.json' });
    const rb = await attempt(bad); assert.equal(rb.ok, false); assert.equal(pushes.length, 0); assert.equal(prs.length, 0);
  });

  test('refusals send nothing: markup the site cannot show, an unknown category, an address that already exists', async () => {
    for (const [label, c, why] of [
      ['a table in a section', bizPost({ sections: [{ heading: 'Prices', body: `${BIZ} ${sentences(15)}\n\n| a | b |\n|---|---|\n| 1 | 2 |` }, { heading: 'Plan', body: sentences(25) }] }), /table/i],
      ['a category the site does not have', bizPost({ category: 'Astrology' }), /not one of this site's existing blog categories/],
      ['an address that already exists', bizPost({ title: 'Salon billing', topic: 'Salon billing' }), /already exists/],
    ]) {
      const r = await attempt(await draftFor(c));
      assert.equal(r.ok, false, label); assert.match(String(r.err?.message), why, label); assert.equal(pushes.length, 0, label); assert.equal(prs.length, 0, label);
    }
  });

  test('a marketplace post is still held and sends nothing', async () => {
    const r = await attempt(await draftFor(bizPost({ audience: { id: 'marketplace' }, title: 'Find a salon near you', topic: 'Find a salon near you' })));
    assert.equal(r.ok, false); assert.equal(pushes.length, 0);
  });
});

describe('Zennly marketplace blog: the whole workflow works, and the real roster still holds it', () => {
  const RUN = Date.now() + 1; let site; let held;
  const mktPolicy = (() => { const p = structuredClone(policy); const a = p.audiences.find((x) => x.id === 'marketplace'); delete a.blogTarget.holdReason; return p; })();
  const make = async (pol, n) => (await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, repo_owner, repo_name, url_file_map) VALUES ($1, $2, 'test-ga4', 'acme', 'web', $3) RETURNING *`, [`Zennly Mkt ${RUN} ${n}`, `sc-domain:zennly-mkt-${RUN}-${n}.example`, JSON.stringify({ sitePolicy: { ...pol, gateModes: { designProtection: 'off', designGate: 'off' } }, siteRoot: { inlineProse: 'layout' }, newContentTargets: { 'blog-outline': { dir: 'src/content/blog', extension: '.json', urlPattern: '/blogs/{slug}' } } })])).rows[0];
  before(async () => { site = await make(mktPolicy, 'open'); held = await make(policy, 'held'); });
  after(async () => { for (const x of [site, held]) { await query('DELETE FROM drafts WHERE site_id = $1', [x.id]); await query('DELETE FROM sites WHERE id = $1', [x.id]).catch(() => {}); } });
  const draft = async (st, c) => (await query(`INSERT INTO drafts (site_id, action_type, status, input, content) VALUES ($1, 'blog-outline', 'submitted_for_approval', '{}', $2) RETURNING *`, [st.id, JSON.stringify(c)])).rows[0];
  const post = (extra = {}) => ({
    title: 'Lash lift aftercare in Kathmandu', topic: 'Lash lift aftercare in Kathmandu', categories: [{ title: 'Lashes & Brows', slug: 'lashes-brows' }],
    metaDescription: 'Lash lift aftercare in Kathmandu: what to avoid for the first day, how long a lift lasts and when to book a refill with your studio, in plain steps.',
    quickAnswer: 'After a lash lift, keep lashes dry for 24 hours and skip heavy mascara for two days.',
    faqItems: [{ question: 'Can I wash my face?', answer: 'Yes, avoid the eye area for a day.' }, { question: 'How long does it last?', answer: 'A lift usually lasts about six weeks.' }, { question: 'Mascara?', answer: 'Skip heavy mascara for two days.' }],
    sections: [{ heading: 'First 24 hours', body: `Customers book a lash lift for the look. ${sentences(10)}\n\n${sentences(12)}\n\n- keep dry\n- no rubbing` }, { heading: 'Refills', body: `${sentences(25)} See [lash prices](/blogs/lash-lift-price).` }],
    featuredImage: { url: 'https://images.pexels.com/photos/1/a.jpg', alt: 'A lash lift' }, audience: { id: 'marketplace' }, ...extra,
  });

  test('with its hold lifted, an approved marketplace draft pushes one valid .json file in the site\'s own shape and opens the PR', async () => {
    pushes.length = 0; prs.length = 0;
    await approveAndPublishDraft(site.id, (await draft(site, post())).id, { userId: null });
    assert.equal(pushes.length, 1); assert.equal(prs.length, 1);
    assert.deepEqual(pushes[0].files.map((f) => f.path), ['src/content/blog/lash-lift-aftercare-in-kathmandu.json']); // no posts.ts edit: the site's prebuild lists the file
    const out = JSON.parse(pushes[0].files[0].content);
    assert.deepEqual(marketplaceProblems(out), []); assert.equal(out.category, 'Lashes & Brows'); assert.deepEqual(out.related, ['lash-lift-price', 'brow-tint']);
    assert.deepEqual(out.studios, []); assert.deepEqual(out.sources, []); assert.equal(out.slug, 'lash-lift-aftercare-in-kathmandu');
    assert.doesNotMatch(pushes[0].files[0].content, /<|\*\*|\]\(/); // plain text only
  });

  test('refusals send nothing: unknown category, existing address, a table', async () => {
    for (const [c, why] of [[post({ categories: [{ title: 'Astrology' }] }), /not one of this site's existing blog categories/], [post({ title: 'Lash lift price', topic: 'Lash lift price' }), /already exists/], [post({ sections: [{ heading: 'P', body: `${sentences(15)}\n\n| a | b |\n|---|---|\n| 1 | 2 |` }, { heading: 'Q', body: sentences(25) }] }), /table/i]]) {
      pushes.length = 0; prs.length = 0;
      await assert.rejects(approveAndPublishDraft(site.id, (await draft(site, c)).id, { userId: null }), why);
      assert.equal(pushes.length, 0); assert.equal(prs.length, 0);
    }
  });

  test('the REAL roster still holds marketplace posts: nothing is sent', async () => {
    pushes.length = 0; prs.length = 0;
    await assert.rejects(approveAndPublishDraft(held.id, (await draft(held, post())).id, { userId: null }));
    assert.equal(pushes.length, 0); assert.equal(prs.length, 0);
  });
});

after(async () => { await pool.end(); });
