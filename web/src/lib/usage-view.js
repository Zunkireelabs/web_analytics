// What the AI usage card and settings panel show, decided in one place so the wording and colours are tested. Pure. The server does the counting (server/lib/usage-pace.js).

/** 1_204_000 -> "1.20M", 940_000 -> "940k", 512 -> "512". */
export function formatTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e4) return `${Math.round(v / 1e3)}k`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}k`;
  return String(Math.round(v));
}

/** The pill: label and Badge tone for a project's state. */
export function statePill(p) {
  switch (p?.state) {
    case 'reached': return { label: 'Limit reached', tone: 'red' };
    case 'ahead': return { label: 'Ahead of pace', tone: 'amber' };
    case 'on-pace': return { label: 'On pace', tone: 'green' };
    case 'not-enough-data': return { label: 'Too early to tell', tone: 'grey' };
    default: return { label: 'No limit set', tone: 'grey' };
  }
}

/** The ring's colour and fill (0-100). No allowance means no ring fill: never a fake 0%. */
export function ringOf(p) {
  if (p?.percent == null) return { percent: 0, color: 'var(--border-canvas)', text: '' };
  const color = p.state === 'reached' ? '#b42318' : p.state === 'ahead' ? '#d97706' : '#1a7f4b';
  return { percent: Math.max(0, Math.min(100, p.percent)), color, text: `${p.percent}%` };
}

/** The plain rows under the title, in order. */
export function cardRows(p) {
  const rows = [{ label: 'Used this month', value: `${formatTokens(p?.used)} tokens` }];
  rows.push({ label: 'Allowance', value: p?.allowance == null ? 'Not set' : formatTokens(p.allowance) });
  if (p?.state === 'ahead' && p.reachedLabel) rows.push({ label: 'Reached at this pace', value: p.reachedLabel });
  if (p?.state === 'reached') rows.push({ label: 'Over by', value: formatTokens(p.used - p.allowance) });
  return rows;
}

/** Month label for the header, "December 2026". */
export function monthLabel(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || ''));
  if (!m) return '';
  return `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][Number(m[2]) - 1]} ${m[1]}`;
}

/** What to tell an admin when nothing is recorded yet (usage is only counted from the day recording started). */
export function emptyNote(projects) {
  const any = (projects || []).some((p) => p.used > 0 || p.monthTotal > 0);
  return any ? null : 'No usage has been recorded for this month yet. Recording started when this feature shipped, so earlier months stay empty.';
}

/** The allowance text box value -> a whole number, null for empty (no limit), or { error }. */
export function parseAllowanceInput(text) {
  const t = String(text ?? '').replace(/[,\s_]/g, '').toLowerCase();
  if (t === '') return { value: null };
  const m = /^(\d+(?:\.\d+)?)([km]?)$/.exec(t);
  if (!m) return { error: 'Type a whole number of tokens, for example 2,000,000 or 2m.' };
  const n = Math.round(Number(m[1]) * (m[2] === 'm' ? 1e6 : m[2] === 'k' ? 1e3 : 1));
  if (!Number.isFinite(n) || n > 1e12) return { error: 'That number is too large.' };
  return { value: n };
}

/** Projects ordered for the list: those needing attention first, then by use; "No project" last. */
export function orderProjects(projects) {
  const rank = { reached: 0, ahead: 1, 'on-pace': 2, 'not-enough-data': 3, 'no-limit': 4 };
  return [...(projects || [])].sort((a, b) => (a.siteId == null) - (b.siteId == null) || (rank[a.state] ?? 9) - (rank[b.state] ?? 9) || b.used - a.used);
}

export const resetNote = 'Starts a fresh count from now for this project, for example after you raise the cap. Nothing is deleted: the earlier usage stays in the history and the month total still includes it.';

// The worker runs on the laptop's Claude subscription; the Anthropic API is a paid service. They are different money, so they are never added together.
const PROVIDER_LABELS = { 'claude-worker': 'Claude worker', anthropic: 'Claude API (Anthropic)', openai: 'OpenAI', perplexity: 'Perplexity' };
/** The AI behind a provider id, in plain words. */
export const providerLabel = (id) => PROVIDER_LABELS[id] || String(id || 'Other');

/** The given projects' usage added up per AI (Claude worker, Claude API, OpenAI, ...): { provider, label, tokens, calls }, biggest first. */
export function usageByProvider(projects) {
  const m = new Map();
  for (const p of projects || []) for (const r of p.providers || []) {
    const id = r.provider;
    const e = m.get(id) || { provider: id, label: providerLabel(r.provider), tokens: 0, calls: 0 };
    e.tokens += (Number(r.input) || 0) + (Number(r.output) || 0);
    e.calls += Number(r.calls) || 0;
    m.set(id, e);
  }
  // These three always show, even at zero: "how much of each" is the question this answers.
  for (const id of ['claude-worker', 'anthropic', 'openai']) if (!m.has(id)) m.set(id, { provider: id, label: providerLabel(id), tokens: 0, calls: 0 });
  return [...m.values()].sort((a, b) => b.tokens - a.tokens);
}
