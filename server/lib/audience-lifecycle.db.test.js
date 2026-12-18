import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { query, pool } from '../db.js';
import { runQualityGate } from '../generators/lib/quality-gate.js';
import { mergeRepair } from '../generators/lib/gate-repair.js';
import { editDraftContent, editableFields } from './draft-content-edit.js';
import { evaluateApprovalGate } from '../routes/lib/approval-gate.js';

// content.audience from the generator to the approval decision, on the REAL Quality Gate and the real approval-gate composition (Postgres, no network).
// The checks that run at generation, after a repair, on every edit, at approval and in the unattended ship are all runQualityGate on the stored draft content,
// so what fails here cannot be approved.
const roster = JSON.parse(readFileSync(new URL('../config/client-roster.json', import.meta.url), 'utf8'));
const noTargets = (p) => ({ ...p, audiences: p.audiences.map(({ blogTarget, ...a }) => a) }); // these suites build their own blog targets; the roster's real Zennly one is asserted in client-roster.test.js
const policy = noTargets(roster.clients.find((c) => c.siteId === 8872).sitePolicy);
const prose = (n, w = 'plain') => Array(n).fill(w).join(' ');
const MARKET = 'Looking for a haircut near me? Find a salon, read reviews and book online. Here is what to expect on your first visit.';
const BIZ = 'Your clients forget appointments, and no-shows cost your business revenue. Booking software lets your staff fill the calendar.';
const post = (body, extra = {}) => ({ title: 'Choosing a salon', topic: 'Choosing a salon', metaDescription: 'A guide.', sections: [{ heading: 'One', body: `${body} ${prose(120)}` }, { heading: 'Two', body: prose(120) }], ...extra });
const audienceIssues = (r) => r.issues.filter((i) => i.patternId.startsWith('audience-'));

describe('content.audience, draft to approval', () => {
  const sites = {};
  before(async () => {
    const mk = async (name, target) => (await query(`INSERT INTO sites (name, gsc_property, ga4_property_id, url_file_map) VALUES ($1, $2, 'test-ga4', $3) RETURNING *`, [name, `sc-domain:${name.replace(/\W+/g, '-')}.example`, JSON.stringify({ sitePolicy: policy, newContentTargets: { 'blog-outline': { dir: 'src/blog', extension: '.md', urlPattern: target } } })])).rows[0];
    sites.market = await mk('Audience Lifecycle Marketplace Blog', '/blog/{slug}');
    sites.biz = await mk('Audience Lifecycle Business Blog', '/businesses/blog/{slug}');
  });
  after(async () => { for (const s of Object.values(sites)) await query('DELETE FROM sites WHERE id = $1', [s.id]); await pool.end(); });
  const gate = (site, content) => runQualityGate(content, 'blog-outline', site.id, { site });
  const approval = async (site, content) => { const g = await gate(site, content); return { g, a: evaluateApprovalGate({ qualityGate: { ok: g.clean, issues: g.issues } }) }; };

  test('a post for the right reader, in the right section, raises no audience issue', async () => {
    assert.deepEqual(audienceIssues(await gate(sites.market, post(MARKET, { audience: { id: 'marketplace' } }))), []);
    assert.deepEqual(audienceIssues(await gate(sites.biz, post(BIZ, { audience: { id: 'business' }, title: 'Fewer no-shows', topic: 'Fewer no-shows' }))), []);
  });

  test('wrong-reader wording is blocked at the gate AND at the approval decision', async () => {
    const { g, a } = await approval(sites.market, post(BIZ, { audience: { id: 'marketplace' } }));
    assert.equal(g.clean, false); assert.ok(audienceIssues(g).some((i) => i.blocking));
    assert.equal(a.ok, false); assert.equal(a.blockingCheck, 'qualityGate'); assert.match(a.blockingError, /audience-/);
  });

  test('a post that would be published in the other reader\'s section is blocked even when its words are right', async () => {
    const { g, a } = await approval(sites.market, post(BIZ, { audience: { id: 'business' }, title: 'Fewer no-shows', topic: 'Fewer no-shows' }));
    assert.ok(audienceIssues(g).some((i) => i.patternId === 'audience-wrong-destination'));
    assert.equal(a.ok, false);
  });

  test('a draft with no stamp (older drafts, other writers) is placed from its own topic or held', async () => {
    const held = await gate(sites.market, post(MARKET, { topic: 'Seasonal trends', title: 'Seasonal trends' }));
    assert.ok(audienceIssues(held).some((i) => i.patternId === 'audience-unresolved' && i.blocking));
    const placed = await gate(sites.market, post(BIZ, { topic: 'How to find a salon near me', title: 'How to find a salon near me' }));
    assert.ok(audienceIssues(placed).some((i) => i.patternId === 'audience-wrong-reader' || i.patternId === 'audience-mixed-messaging'));
  });

  test('a stamp for an audience the site no longer has is held', async () => {
    assert.ok(audienceIssues(await gate(sites.market, post(MARKET, { audience: { id: 'retired' } }))).some((i) => i.patternId === 'audience-unresolved' && i.blocking));
  });

  test('an edit that brings in the other reader is refused, and a clean edit keeps the stamp', async () => {
    const draft = { status: 'draft', action_type: 'blog-outline', content: post(MARKET, { audience: { id: 'marketplace', label: 'Marketplace', source: 'topic-text', section: 'default' } }) };
    const runGate = (c) => gate(sites.market, c);
    const path = editableFields(draft.content, 'blog-outline').find((f) => f.path === 'sections.1.body').path;
    assert.ok(!editableFields(draft.content, 'blog-outline').some((f) => f.path.startsWith('audience')), 'the stamp is not an editable field');
    let saved = null;
    const bad = await editDraftContent(sites.market, draft, { [path]: `${BIZ} Own a salon? List your business and request a demo.` }, { runGate, save: async (c) => { saved = c; return { ...draft, content: c }; } });
    assert.equal(bad.ok, false); assert.equal(bad.reason, 'quality-gate'); assert.equal(saved, null);
    const good = await editDraftContent(sites.market, draft, { [path]: `${MARKET} Compare prices and choose a stylist.` }, { runGate, save: async (c) => { saved = c; return { ...draft, content: c }; } });
    assert.equal(good.ok, true); assert.equal(saved.audience.id, 'marketplace');
  });

  test('the repair step keeps the stamp and cannot rewrite it', () => {
    const c = post(MARKET, { audience: { id: 'marketplace' } });
    const m = mergeRepair(c, { title: 'A better title', audience: { id: 'business' } });
    assert.equal(m.title, 'A better title'); assert.equal(m.audience.id, 'marketplace');
  });

  test('log mode reports but does not block; off is silent; both are explicit and never the default', async () => {
    const prev = process.env.AUDIENCE_GATE;
    try {
      process.env.AUDIENCE_GATE = 'log';
      const r = audienceIssues(await gate(sites.market, post(BIZ, { audience: { id: 'marketplace' } })));
      assert.ok(r.length && r.every((i) => i.blocking === false));
      process.env.AUDIENCE_GATE = 'off';
      assert.deepEqual(audienceIssues(await gate(sites.market, post(BIZ, { audience: { id: 'marketplace' } }))), []);
    } finally { if (prev === undefined) delete process.env.AUDIENCE_GATE; else process.env.AUDIENCE_GATE = prev; }
  });
});
