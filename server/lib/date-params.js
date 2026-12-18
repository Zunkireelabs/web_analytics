// Query-string date validators shared by the comparison routes.
export const isIsoDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
export const isYearMonth = (v) => typeof v === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(v);

const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
const ms = (d) => Date.parse(`${d}T00:00:00Z`);

// Search Console has a lag, so a range ending after `asOf` is partly empty. Cut each range at asOf, then trim the
// earlier range to the same number of days, so a partial period is never compared with a full one.
// Returns { a:{start,end}, b:{start,end}, clamped, note, empty? }. asOf null (no data) leaves the ranges untouched.
export function clampRangesToDataEnd(a, b, asOf) {
  if (!asOf) return { a, b, clamped: false, note: null };
  const cut = (r) => ({ start: r.start, end: ms(r.end) > ms(asOf) ? asOf : r.end });
  // A period that starts after the data ends has nothing in it: say so and leave both ranges alone, rather than comparing a real period with zero.
  const empty = [a, b].filter((r) => ms(r.start) > ms(asOf));
  if (empty.length) return { a, b, clamped: true, empty: true, note: `Search Console has no data yet for ${empty.map((r) => `${r.start} to ${r.end}`).join(' or ')} (it ends ${asOf}), so there is nothing to compare.` };
  let ca = cut(a); let cb = cut(b);
  const days = (r) => Math.round((ms(r.end) - ms(r.start)) / DAY) + 1;
  const n = Math.max(1, Math.min(days(ca), days(cb)));
  const trim = (r, orig) => (days(r) === n || days(r) < n ? r : { start: r.start, end: iso(ms(r.start) + (n - 1) * DAY) });
  const changed = ca.end !== a.end || cb.end !== b.end;
  if (changed) { ca = trim(ca); cb = trim(cb); }
  const clamped = changed || ca.end !== a.end || cb.end !== b.end;
  return { a: ca, b: cb, clamped, note: clamped ? `Search Console data ends ${asOf}, so both periods were cut to ${n} days to compare like with like.` : null };
}

// Months (YYYY-MM) whose last day is after the Search Console data end, so their totals are incomplete.
export function partialMonths(months, asOf) {
  if (!asOf) return [];
  return months.filter((m) => iso(Date.UTC(+m.slice(0, 4), +m.slice(5), 0)) > asOf);
}
