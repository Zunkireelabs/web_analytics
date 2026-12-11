import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { repairableIssues, mergeRepair, repairDraftForGate, gateRepairMode, REPAIRABLE_FIELDS } from './gate-repair.js';

const draft = () => ({
  title: 'A post', metaDescription: 'x'.repeat(200), sections: [{ heading: 'One', body: 'Sales rose 73% last year.' }, { heading: 'Two', body: 'Fine text.' }],
  featuredImage: 'https://example.com/i.jpg', sources: [{ label: 'S', url: 'https://gov.uk/x' }], publishedAt: '2026-12-01T00:00:00Z', category: 'Insights',
});
const issue = (patternId, over = {}) => ({ path: 'content', patternId, detail: 'd', snippet: 's', blocking: true, ...over });

describe('which issues are sent for repair', () => {
  test('only text issues a rewrite can fix, and only blocking ones', () => {
    const out = repairableIssues([issue('blog-unsupported-statistics'), issue('design-role-mismatch'), issue('duplicate-paragraph', { blocking: false }), issue('competitor-directory')]);
    assert.deepEqual(out.map((i) => i.patternId), ['blog-unsupported-statistics', 'competitor-directory']);
  });
});

describe('mergeRepair keeps everything the issues do not name', () => {
  test('image, sources, dates and category come from the draft, never from the model', () => {
    const next = mergeRepair(draft(), { sections: [{ heading: 'One', body: 'Sales rose.' }, { heading: 'Two', body: 'Fine text.' }], featuredImage: 'https://evil/x.jpg', sources: [], category: 'Other', publishedAt: 'x' });
    assert.equal(next.sections[0].body, 'Sales rose.');
    assert.equal(next.featuredImage, 'https://example.com/i.jpg'); assert.equal(next.category, 'Insights'); assert.equal(next.sources.length, 1); assert.equal(next.publishedAt, '2026-12-01T00:00:00Z');
  });
  test('a field with the wrong shape, an emptied list, or no change is ignored', () => {
    assert.equal(mergeRepair(draft(), { sections: 'text' }), null);
    assert.equal(mergeRepair(draft(), { sections: [] }), null);
    assert.equal(mergeRepair(draft(), { title: 'A post' }), null);
    assert.equal(mergeRepair(draft(), null), null);
  });
  test('only the repairable fields are ever taken', () => assert.ok(!REPAIRABLE_FIELDS.includes('featuredImage') && !REPAIRABLE_FIELDS.includes('sources')));
});

describe('repairDraftForGate', () => {
  test('asks for exactly the named problems and returns the merged draft', async () => {
    let seen;
    const out = await repairDraftForGate({
      content: draft(), generatorId: 'blog-outline', siteId: 1, issues: [issue('blog-unsupported-statistics', { detail: 'unsupported "73%"', snippet: '73%' })],
      callLLM: async (system, user, opts) => { seen = { system, user, opts }; return { sections: [{ heading: 'One', body: 'Sales rose.' }, { heading: 'Two', body: 'Fine text.' }] }; },
    });
    assert.deepEqual(out.repaired, ['blog-unsupported-statistics']);
    assert.match(seen.user, /blog-unsupported-statistics/); assert.match(seen.user, /73%/);
    assert.match(seen.system, /Never add a fact/);
    assert.doesNotMatch(seen.user, /featuredImage/, 'fields outside the repairable set are not even sent');
    assert.equal(out.content.sections[0].body, 'Sales rose.');
  });
  test('nothing repairable -> no model call', async () => {
    let called = 0;
    assert.equal(await repairDraftForGate({ content: draft(), issues: [issue('design-role-mismatch')], callLLM: async () => { called++; return {}; } }), null);
    assert.equal(called, 0);
  });
  test('a model failure or an unusable answer returns null, never throws', async () => {
    assert.equal(await repairDraftForGate({ content: draft(), issues: [issue('duplicate-paragraph')], callLLM: async () => { throw new Error('worker offline'); } }), null);
    assert.equal(await repairDraftForGate({ content: draft(), issues: [issue('duplicate-paragraph')], callLLM: async () => 'not json' }), null);
  });
  test('GATE_REPAIR=off disables it', async () => {
    assert.equal(gateRepairMode({ GATE_REPAIR: 'off' }), 'off');
    assert.equal(await repairDraftForGate({ content: draft(), issues: [issue('duplicate-paragraph')], env: { GATE_REPAIR: 'off' }, callLLM: async () => ({ title: 'x' }) }), null);
  });
});

describe('SRANK-49: a landing page with a positioning mismatch is repaired, never added fields it did not have', () => {
  const landing = () => ({ headline: 'Storage for seniors', subheadline: 'We store it all', cta: 'Book storage', sections: [{ heading: 'A', body: 'b' }], target: { slug: 'x' } });
  test('headline, subheadline and CTA may be rewritten on a landing page; other fields are kept', () => {
    const next = mergeRepair(landing(), { headline: 'Packing & Removals for seniors', cta: 'Book Packing & Removals', target: { slug: 'evil' } });
    assert.equal(next.headline, 'Packing & Removals for seniors');
    assert.equal(next.cta, 'Book Packing & Removals');
    assert.deepEqual(next.target, { slug: 'x' }, 'not a repairable field');
  });
  test('a blog draft never gains a CTA or headline from a repair', () => {
    assert.equal(mergeRepair(draft(), { cta: 'Buy now', headline: 'H' }), null);
  });
  test('repairDraftForGate sends the positioning fix to the model and returns only a changed draft', async () => {
    let sent = '';
    const callLLM = async (_s, user) => { sent = user; return { cta: 'Book Packing & Removals' }; };
    const out = await repairDraftForGate({ content: landing(), issues: [issue('positioning-mismatch', { correction: 'Describe only these verified offerings (Packing & Removals)' })], generatorId: 'landing-page', siteId: 8864, callLLM, env: {} });
    assert.deepEqual(out.repaired, ['positioning-mismatch']);
    assert.equal(out.content.cta, 'Book Packing & Removals');
    assert.match(sent, /fix: Describe only these verified offerings/);
  });
  test('a failing model leaves nothing repaired (the caller refuses as before)', async () => {
    const out = await repairDraftForGate({ content: landing(), issues: [issue('positioning-mismatch')], generatorId: 'landing-page', siteId: 8864, callLLM: async () => { throw new Error('down'); }, env: {} });
    assert.equal(out, null);
  });
});
