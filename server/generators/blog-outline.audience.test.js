import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generate } from './blog-outline.js';
import { query, pool } from '../db.js';
process.env.BLOG_SOURCES = 'off';
process.env.BLOG_SERP_BRIEF = 'off';

// Real-Postgres test (a local DATABASE_URL, see package.json "test"), model call stubbed. Covers what generate() does about WHO a post is for:
// a topic nobody can place is refused, a post that would be published in the other reader's section is refused, and a placed topic is stamped.
const roster = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url), 'utf8'));
const noTargets = (p) => ({ ...p, audiences: p.audiences.map(({ blogTarget, ...a }) => a) }); // these suites build their own blog targets; the roster's real Zennly one is asserted in client-roster.test.js
const policy = noTargets(roster.clients.find((c) => c.siteId === 8872).sitePolicy);
const prose = (n) => Array(n).fill('word').join(' ');
const reply = () => new Response(JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model: 'claude-haiku-4-5', stop_reason: 'end_turn', usage: {}, content: [{ type: 'text', text: JSON.stringify({ title: 'T', metaDescription: 'D', suggestedFaqTopics: [], suggestedInternalLinks: [], sections: Array.from({ length: 4 }, (_, i) => ({ heading: `Part ${i}`, body: prose(220) })) }) }] }), { status: 200, headers: { 'content-type': 'application/json' } });

describe('blog-outline generator — audience', () => {
  const sites = {};
  let realFetch; let prompts; let calls;
  const env = {};
  before(async () => {
    const mk = async (name, ufm) => (await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, url_file_map) VALUES ($1, $2, 'test-ga4', $3) RETURNING *`, [name, `sc-domain:${name.replace(/\W+/g, '-')}.example`, JSON.stringify(ufm)])).rows[0];
    const target = (urlPattern) => ({ 'blog-outline': { dir: 'src/blog', extension: '.md', ...(urlPattern ? { urlPattern } : {}) } });
    sites.shared = await mk('Audience Test Shared Blog', { sitePolicy: policy, newContentTargets: target('/blog/{slug}') });
    sites.split = await mk('Audience Test Business Blog', { sitePolicy: policy, newContentTargets: target('/businesses/blog/{slug}') });
    sites.perAudience = await mk('Audience Test Per Audience Targets', { sitePolicy: { ...policy, audiences: policy.audiences.map((a) => (a.id === 'business' ? { ...a, blogTarget: { dir: 'src/business/blog', extension: '.md', urlPattern: '/businesses/blog/{slug}' } } : a)) }, newContentTargets: target('/blog/{slug}') });
    sites.plain = await mk('Audience Test No Audiences', { newContentTargets: target('/blog/{slug}') });
  });
  after(async () => {
    for (const s of Object.values(sites)) await query('DELETE FROM sites WHERE id = $1', [s.id]);
    await pool.end();
  });
  const arm = () => {
    realFetch = globalThis.fetch; prompts = []; calls = 0;
    for (const k of ['REPORT_PROVIDER', 'ANTHROPIC_API_KEY', 'PEXELS_API_KEY', 'BLOG_IMAGES_ENABLED', 'AUDIENCE_GATE']) env[k] = process.env[k];
    process.env.REPORT_PROVIDER = 'anthropic'; process.env.ANTHROPIC_API_KEY = 'test-key'; delete process.env.PEXELS_API_KEY; delete process.env.BLOG_IMAGES_ENABLED; delete process.env.AUDIENCE_GATE;
    globalThis.fetch = async (_u, init) => { calls += 1; prompts.push(String(init?.body || '')); return reply(); };
  };
  const disarm = () => { globalThis.fetch = realFetch; for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };

  test('a topic nobody can place is refused before any model call', async () => {
    arm();
    try {
      await assert.rejects(generate({ siteId: sites.shared.id, params: { topic: 'Seasonal trends' } }), (e) => e.refusal === true && e.reason === 'audience-unresolved');
      assert.equal(calls, 0);
    } finally { disarm(); }
  });

  test('a post for a reader whose section the blog target is not in is refused before any model call', async () => {
    arm();
    try {
      await assert.rejects(generate({ siteId: sites.shared.id, params: { topic: 'How to reduce no-shows for your clients' } }), (e) => e.refusal === true && e.reason === 'audience-destination' && /\/blog\//.test(e.message));
      assert.equal(calls, 0);
    } finally { disarm(); }
  });

  test('a source page in the other section does not decide the audience: the topic does, and the post is stamped', async () => {
    arm();
    try {
      const { content } = await generate({ siteId: sites.shared.id, params: { topic: 'How to find a salon near me', page: '/businesses/pricing' } });
      assert.equal(content.audience.id, 'marketplace'); assert.equal(content.audience.source, 'topic-text');
      assert.ok(calls >= 1); assert.match(prompts[0], /AUDIENCE PLAN/);
    } finally { disarm(); }
  });

  test('the business reader is written for when the blog target is inside its section', async () => {
    arm();
    try {
      const { content } = await generate({ siteId: sites.split.id, params: { topic: 'How to reduce no-shows for your clients' } });
      assert.equal(content.audience.id, 'business');
      assert.match(prompts[0], /Business readers only/);
    } finally { disarm(); }
  });

  test('a site with no audience split is unchanged: no plan, no stamp', async () => {
    arm();
    try {
      const { content } = await generate({ siteId: sites.plain.id, params: { topic: 'Seasonal trends', page: '/businesses/pricing' } });
      assert.equal(content.audience, undefined); assert.doesNotMatch(prompts[0], /AUDIENCE PLAN/);
    } finally { disarm(); }
  });

  test('AUDIENCE_GATE=log does not relax WHERE a post goes: a business post for a /blog destination is still refused', async () => {
    arm(); process.env.AUDIENCE_GATE = 'log';
    try {
      await assert.rejects(generate({ siteId: sites.shared.id, params: { topic: 'How to reduce no-shows for your clients' } }), (e) => e.reason === 'audience-destination');
      assert.equal(calls, 0, 'nothing was written');
    } finally { disarm(); }
  });

  test('AUDIENCE_GATE=log still writes where the destination is the reader\'s own section', async () => {
    arm(); process.env.AUDIENCE_GATE = 'log';
    try {
      const { content } = await generate({ siteId: sites.split.id, params: { topic: 'How to reduce no-shows for your clients' } });
      assert.equal(content.audience.id, 'business'); assert.equal(calls >= 1, true);
    } finally { disarm(); }
  });

  test('a per-audience blog target lets the business reader be written for on a site whose shared blog is /blog', async () => {
    arm();
    try {
      const { content } = await generate({ siteId: sites.perAudience.id, params: { topic: 'How to reduce no-shows for your clients' } });
      assert.equal(content.audience.id, 'business'); assert.match(prompts[0], /Business readers only/);
    } finally { disarm(); }
  });
});
