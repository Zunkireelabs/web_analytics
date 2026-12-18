import { analyzePageUrl, requireGroundedContent } from '../agents/lib/page-content.js';
import { callLLMForJson } from '../llm.js';
import { withDesignCorrections } from './lib/design-corrections.js';
import { llmFailure } from './lib/llm-error.js';
import { untrustedPageText } from './lib/untrusted-text.js';

// A standalone TABLE: its own action type, its own marker (TABLE), no prose section or other block needed beside it.
export const meta = {
  id: 'table',
  name: 'Table Generator',
  description: 'Drafts one data table (headers + rows) from facts the page already states, rendered in the site\'s own table design or, where the site shows none, the standard table styled from its measured design.',
  recommendationTags: ['Missing comparison table', 'Add data table'],
};

const SYSTEM = 'You are a content strategist. Given a page\'s real body text, draft ONE table that organises facts the page text ALREADY states ' +
  '(plans, options, specifications, steps, prices): 2-5 columns, 2-10 rows, short cells. Use ONLY facts, names and numbers present in the page text; ' +
  'never invent a price, figure, feature or policy. Respond with ONLY JSON: {"headers": ["..."], "rows": [["...", "..."], ...]}';

const norm = (s) => String(s ?? '').toLowerCase().replace(/\s+/g, ' ');
const numbers = (s) => String(s ?? '').match(/\d[\d.,]*/g) || [];

/** Pure. { ok, table } or { ok:false, reason }. Shape, size, and every number in a cell must appear in the page text (the model is never trusted to have stayed grounded). */
export function validateTable(raw, pageText) {
  const headers = raw?.headers; const rows = raw?.rows;
  if (!Array.isArray(headers) || !Array.isArray(rows)) return { ok: false, reason: 'not a table object' };
  const cell = (v) => (typeof v === 'string' || typeof v === 'number' ? String(v).trim() : null);
  const h = headers.map(cell);
  if (h.length < 2 || h.length > 5 || h.some((x) => !x)) return { ok: false, reason: 'needs 2-5 non-empty headers' };
  const r = rows.map((row) => (Array.isArray(row) ? row.map(cell) : null));
  if (r.length < 2 || r.length > 10 || r.some((row) => !row || row.length !== h.length || row.some((x) => !x || x.length > 140))) return { ok: false, reason: 'needs 2-10 rows of equal length with non-empty short cells' };
  const text = norm(pageText);
  const ungrounded = r.flat().flatMap(numbers).filter((n) => !text.includes(n.toLowerCase()));
  if (ungrounded.length) return { ok: false, reason: `figures not in the page text: ${[...new Set(ungrounded)].slice(0, 4).join(', ')}` };
  return { ok: true, table: { headers: h, rows: r } };
}

// params: { page: string, query?: string }
export async function generate({ siteId, params }) {
  const { page, query } = params || {};
  if (!page) throw Object.assign(new Error('page is required'), { status: 400 });
  const fetched = await analyzePageUrl(page);
  if (!fetched.ok) throw Object.assign(new Error(`Could not fetch page: ${fetched.error}`), { status: 400 });
  requireGroundedContent(fetched.analysis, { generatorId: meta.id });
  const pageText = fetched.analysis.bodyText.slice(0, 4000);
  const user = withDesignCorrections(`Query: ${query || ''}\nPage title: ${fetched.analysis.title}\nPage text: ${untrustedPageText(pageText)}`, params);
  let raw;
  try { raw = await callLLMForJson(SYSTEM, user, { task: 'content', maxTokens: 1200, generatorId: meta.id, siteId, pageUrl: page }); } catch (err) {
    throw llmFailure(err, 'Table generation failed: model did not return valid JSON', { status: 400 });
  }
  const v = validateTable(raw, fetched.analysis.bodyText);
  if (!v.ok) throw Object.assign(new Error(`Table draft refused: ${v.reason}`), { status: 400 });
  return { content: { page, query: query || null, ...v.table }, summary: `${v.table.rows.length}-row table for ${page}` };
}

// Already resolved when the page shows a real data table of its own.
export async function verifyCurrentState(rec) {
  const page = rec.params?.page || rec.page;
  if (!page || !/^https?:\/\//i.test(page)) return { decision: 'still_valid', reason: 'missing-params', evidence: null };
  const fetched = await analyzePageUrl(page);
  if (!fetched.ok) return { decision: 'still_valid', reason: 'unreachable', evidence: { page, error: fetched.error } };
  const has = (fetched.analysis.tableCount || 0) > 0;
  return has ? { decision: 'already_resolved', reason: 'table-present', evidence: { page, tableCount: fetched.analysis.tableCount } } : { decision: 'still_valid', reason: 'table-absent', evidence: { page } };
}
