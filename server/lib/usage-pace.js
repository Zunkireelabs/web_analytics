// The numbers the AI usage panel shows: where a project stands against its allowance and whether it is on pace. Pure (no database, no clock of its own), so every rule is tested.
//
// The month is counted in Nepal time (the owner's clock). A reset starts a fresh count: usage is measured from the later of the month's start and the reset, and the pace is
// measured over what is left of that period. Below MIN_DAYS of data a projection is noise, so none is made.

export const USAGE_TZ = 'Asia/Kathmandu';
const OFFSET_MIN = 5 * 60 + 45; // Nepal is UTC+5:45 all year (no daylight saving)
export const MIN_DAYS = 3;
const DAY_MS = 86_400_000;

/** The month's bounds in Nepal time as real instants: { start, end, label: 'YYYY-MM' }. `month` is 'YYYY-MM' or omitted (the month containing `now`). */
export function monthBounds(month, now = new Date()) {
  let y; let m;
  if (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || ''))) { y = Number(month.slice(0, 4)); m = Number(month.slice(5, 7)) - 1; } else {
    const local = new Date(now.getTime() + OFFSET_MIN * 60_000);
    y = local.getUTCFullYear(); m = local.getUTCMonth();
  }
  const start = new Date(Date.UTC(y, m, 1) - OFFSET_MIN * 60_000);
  const end = new Date(Date.UTC(y, m + 1, 1) - OFFSET_MIN * 60_000);
  return { start, end, label: `${y}-${String(m + 1).padStart(2, '0')}` };
}

/** The instant usage is counted from: the month start, or the reset when it falls inside this month. */
export const periodStart = (bounds, resetAt) => {
  const r = resetAt ? new Date(resetAt) : null;
  return r && r > bounds.start && r < bounds.end ? r : bounds.start;
};

/**
 * @param {{used:number, allowance:number|null, start:Date, end:Date, now?:Date}} p
 * @returns {{state:'no-limit'|'on-pace'|'ahead'|'reached'|'not-enough-data', percent:number|null, expectedPercent:number|null, projected:number|null, reachedAt:Date|null}}
 */
export function paceOf({ used, allowance, start, end, now = new Date() }) {
  const out = { state: 'no-limit', percent: null, expectedPercent: null, projected: null, reachedAt: null };
  if (allowance == null || !(allowance > 0)) return out;
  out.percent = Math.round((used / allowance) * 100);
  if (used >= allowance) return { ...out, state: 'reached' };
  const total = end - start;
  const elapsed = Math.min(Math.max(now - start, 0), total);
  out.expectedPercent = total > 0 ? Math.round((elapsed / total) * 100) : null;
  if (elapsed < MIN_DAYS * DAY_MS || used <= 0) return { ...out, state: 'not-enough-data' };
  const rate = used / elapsed;                       // tokens per ms so far
  out.projected = Math.round(rate * total);
  if (out.projected > allowance) {
    out.state = 'ahead';
    out.reachedAt = new Date(start.getTime() + allowance / rate);
    if (out.reachedAt >= end) out.reachedAt = null;
  } else out.state = 'on-pace';
  return out;
}

/** "19 Dec" for a date, in Nepal time. */
export function shortDate(d) {
  if (!d) return null;
  const local = new Date(new Date(d).getTime() + OFFSET_MIN * 60_000);
  return `${local.getUTCDate()} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][local.getUTCMonth()]}`;
}
