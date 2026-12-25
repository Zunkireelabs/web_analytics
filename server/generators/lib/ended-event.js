// A page about ONE event that is already over gets no new questions or sections: the page's own text still talks about it as upcoming, so anything
// grounded in that text is out of date the day it ships (Admizz's July 2026 World Cup page was given a "win a laptop" FAQ in December).
// shortcut: reads the page's Event structured data only, so an old event page without it is not caught; add a text check if one slips through.

const EVENT_TYPE = /Event$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function eventNodes(raw) {
  let data;
  try { data = JSON.parse(raw); } catch { return []; }
  return [].concat(data).flatMap((n) => [n, ...[].concat(n?.['@graph'] || [])])
    .filter((n) => n && [].concat(n['@type'] || []).some((t) => EVENT_TYPE.test(t)));
}

/** Pure. { name, endDate } when the page describes exactly one event and it has ended, else null. Home pages and event listings are never "ended". */
export function endedEvent(analysis, now = Date.now()) {
  if (!analysis || analysis.isRootPage) return null;
  const events = (analysis.schemaScriptBlocks || []).flatMap((b) => eventNodes(b.raw));
  if (events.length !== 1) return null;
  const endDate = events[0].endDate;
  const end = Date.parse(endDate || '');
  // A day's grace, so a date with no time or time zone is over everywhere.
  return Number.isFinite(end) && end + DAY_MS < now ? { name: String(events[0].name || 'This event'), endDate } : null;
}

export function refuseEndedEvent(fetched, page) {
  const ended = fetched?.ok ? endedEvent(fetched.analysis) : null;
  if (!ended) return;
  throw Object.assign(new Error(`"${page}" is about an event that ended on ${String(ended.endDate).slice(0, 10)} (${ended.name}), so nothing new was written for it.`),
    { status: 400, userFacing: true, refusal: true, alreadyResolved: true, reason: 'event-ended' });
}

export const todayNote = (now = new Date()) => `Today is ${now.toISOString().slice(0, 10)}. Never describe something that is already over as current or upcoming.`;
