import { test, describe, mock } from 'node:test';
import assert from 'node:assert/strict';
const resolve = (p) => new URL(p, import.meta.url).href;
process.env.DATABASE_URL ||= 'postgres://test:test@localhost:5432/test';

let llm; let analysis;
mock.module(resolve('../llm.js'), { namedExports: { callLLM: async () => '', callLLMForJson: async () => llm } });
mock.module(resolve('../agents/lib/page-content.js'), { namedExports: {
  analyzePageUrl: async () => ({ ok: true, analysis }),
  requireGroundedContent: () => {},
} });
const T = await import('./table.js'); const C = await import('./cta.js'); const { getGenerator } = await import('./registry.js');

const BODY = 'Basic costs 10 dollars and includes one mover for 2 hours. Pro costs 30 dollars and includes a full crew for 8 hours. '.repeat(3);
analysis = { title: 'Pricing', bodyText: BODY, tableCount: 0 };

describe('table generator: its own action type, grounded', () => {
  test('is registered on its own', async () => { assert.equal((await getGenerator('table')).meta.id, 'table'); assert.equal((await getGenerator('cta')).meta.id, 'cta'); });
  test('a grounded table passes through', async () => {
    llm = { headers: ['Plan', 'Price', 'Hours'], rows: [['Basic', '10', '2'], ['Pro', '30', '8']] };
    const r = await T.generate({ siteId: 1, params: { page: 'https://x.test/p' } });
    assert.deepEqual(r.content.headers, ['Plan', 'Price', 'Hours']); assert.equal(r.content.rows.length, 2);
  });
  test('an invented figure is refused, not shipped', async () => {
    llm = { headers: ['Plan', 'Price'], rows: [['Basic', '10'], ['Pro', '99']] };
    await assert.rejects(() => T.generate({ siteId: 1, params: { page: 'https://x.test/p' } }), /figures not in the page text: 99/);
  });
  test('shape: ragged rows, one column, empty cells, and missing page are refused', async () => {
    for (const bad of [{ headers: ['a', 'b'], rows: [['1'], ['2', '3']] }, { headers: ['a'], rows: [['1'], ['2']] }, { headers: ['a', 'b'], rows: [['x', ''], ['y', 'z']] }, 'nope']) assert.equal(T.validateTable(bad, BODY).ok, false);
    await assert.rejects(() => T.generate({ siteId: 1, params: {} }), /page is required/);
  });
  test('verifyCurrentState: a page with its own table is already resolved', async () => {
    analysis = { ...analysis, tableCount: 1 }; assert.equal((await T.verifyCurrentState({ params: { page: 'https://x.test/p' } })).decision, 'already_resolved');
    analysis = { ...analysis, tableCount: 0 }; assert.equal((await T.verifyCurrentState({ params: { page: 'https://x.test/p' } })).decision, 'still_valid');
  });
});

describe('CTA generator: its own action type, a real link, no invented claims', () => {
  const ok = { heading: 'Ready to book your move', text: 'Pro includes a full crew for 8 hours.', linkText: 'Get a quote' };
  test('a grounded CTA with a real link passes through', async () => {
    llm = ok; const r = await C.generate({ siteId: 1, params: { page: 'https://x.test/p', linkUrl: '/contact' } });
    assert.deepEqual([r.content.heading, r.content.linkUrl], ['Ready to book your move', '/contact']);
  });
  test('an invented discount, an unsafe link and a missing link are refused', async () => {
    llm = { ...ok, text: 'Save 25 percent today.' };
    await assert.rejects(() => C.generate({ siteId: 1, params: { page: 'https://x.test/p', linkUrl: '/contact' } }), /figures not in the page text: 25/);
    for (const u of ['javascript:alert(1)', '//evil.test', '', undefined]) await assert.rejects(() => C.generate({ siteId: 1, params: { page: 'https://x.test/p', linkUrl: u } }), /linkUrl is required/);
  });
  test('over-long fields are refused', () => { assert.equal(C.validateCta({ ...ok, heading: 'x'.repeat(71) }, '/c', BODY).ok, false); });
});
