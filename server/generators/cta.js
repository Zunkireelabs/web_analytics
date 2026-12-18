import { analyzePageUrl, requireGroundedContent } from '../agents/lib/page-content.js';
import { callLLMForJson } from '../llm.js';
import { withDesignCorrections } from './lib/design-corrections.js';
import { llmFailure } from './lib/llm-error.js';
import { untrustedPageText } from './lib/untrusted-text.js';

// A standalone CTA: its own action type, its own marker (CTA), no prose section or other block needed beside it.
export const meta = {
  id: 'cta',
  name: 'CTA Generator',
  description: 'Drafts one call-to-action block (heading, short text, one link) for a page, rendered in the site\'s own CTA design or, where the site shows none, the standard CTA styled from its measured design.',
  recommendationTags: ['Missing call to action', 'Add call to action'],
};

const SYSTEM = 'You are a conversion copywriter. Given a page\'s real body text, draft ONE call-to-action: a heading (max 70 chars), one or two sentences of text (max 200 chars), ' +
  'and a short link label (max 30 chars) for the action the page already leads to. Promise only what the page text already says: never invent a price, discount, guarantee, ' +
  'deadline or claim. Respond with ONLY JSON: {"heading": "...", "text": "...", "linkText": "..."}';

const numbers = (s) => String(s ?? '').match(/\d[\d.,]*/g) || [];
// the link must go somewhere real: a site-relative path, or an http(s) URL; nothing executable
const safeLink = (u) => typeof u === 'string' && /^(\/(?!\/)|https?:\/\/)/i.test(u.trim());

/** Pure. { ok, cta } or { ok:false, reason }. Lengths, a real link, and no figure that is not already in the page text. */
export function validateCta(raw, linkUrl, pageText) {
  const t = (v, max) => (typeof v === 'string' && v.trim() && v.trim().length <= max ? v.trim() : null);
  const heading = t(raw?.heading, 70); const text = t(raw?.text, 200); const linkText = t(raw?.linkText, 30);
  if (!heading || !text || !linkText) return { ok: false, reason: 'needs a heading (70), text (200) and link label (30) within length' };
  if (!safeLink(linkUrl)) return { ok: false, reason: 'needs a real link target (a site path or an http(s) URL)' };
  const body = String(pageText ?? '').toLowerCase();
  const ungrounded = [heading, text, linkText].flatMap(numbers).filter((n) => !body.includes(n.toLowerCase()));
  if (ungrounded.length) return { ok: false, reason: `figures not in the page text: ${[...new Set(ungrounded)].slice(0, 4).join(', ')}` };
  return { ok: true, cta: { heading, text, linkText, linkUrl: linkUrl.trim() } };
}

// params: { page: string, linkUrl: string, query?: string }
export async function generate({ siteId, params }) {
  const { page, linkUrl, query } = params || {};
  if (!page) throw Object.assign(new Error('page is required'), { status: 400 });
  if (!safeLink(linkUrl)) throw Object.assign(new Error('linkUrl is required: the page the call to action leads to'), { status: 400 });
  const fetched = await analyzePageUrl(page);
  if (!fetched.ok) throw Object.assign(new Error(`Could not fetch page: ${fetched.error}`), { status: 400 });
  requireGroundedContent(fetched.analysis, { generatorId: meta.id });
  const user = withDesignCorrections(`Query: ${query || ''}\nLink goes to: ${linkUrl}\nPage title: ${fetched.analysis.title}\nPage text: ${untrustedPageText(fetched.analysis.bodyText.slice(0, 3000))}`, params);
  let raw;
  try { raw = await callLLMForJson(SYSTEM, user, { task: 'content', maxTokens: 500, generatorId: meta.id, siteId, pageUrl: page }); } catch (err) {
    throw llmFailure(err, 'CTA generation failed: model did not return valid JSON', { status: 400 });
  }
  const v = validateCta(raw, linkUrl, fetched.analysis.bodyText);
  if (!v.ok) throw Object.assign(new Error(`CTA draft refused: ${v.reason}`), { status: 400 });
  return { content: { page, query: query || null, ...v.cta }, summary: `CTA "${v.cta.linkText}" for ${page}` };
}
