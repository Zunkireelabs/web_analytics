// Runs one source (GSC, GA4) over a list of dates so that ONE bad day or source cannot stop the others.
//
// Before this, the date loops in job.js had no try/catch: the first throw on any date ended that source for every later date, skipped the
// other source entirely, and (because the caller did not catch it either) skipped the narrative, the email and the agents for the project.
//
// Each date ends as one of: 'ok', 'empty' (the API answered with nothing), 'truncated' (the API returned exactly the row cap, so rows were
// probably cut off), 'error' (fetch or write threw). The outcome is recorded per (project, source, date) through `record`, which is
// best-effort: a failing recorder never fails the ingest.
export async function ingestDates({ source, siteId, dates, fetchDay, writeDay, record = async () => {}, log = console }) {
  const days = [];
  const errors = [];
  for (const date of dates) {
    let entry;
    try {
      const data = await fetchDay(date);
      const written = (await writeDay(data)) || {};
      const meta = data?.meta || {};
      const status = written.skipped ? 'empty' : meta.status || 'ok';
      entry = { date, status, rowCount: meta.rowCount ?? null, rowLimit: meta.rowLimit ?? null, truncated: meta.truncated || [], data };
    } catch (err) {
      const message = err?.message || String(err);
      entry = { date, status: 'error', error: message, truncated: [] };
      errors.push({ source, date, error: message });
      log.error(`[${source}] site ${siteId} ${date} failed: ${message}`);
    }
    days.push(entry);
    await Promise.resolve(record(siteId, { source, ...entry, data: undefined })).catch(() => {});
  }
  return { source, days, errors, failed: errors.length, ok: days.length - errors.length };
}

// One line a person can read in Integration Health: which source failed and on how many days.
export function summarizeIngest(runs) {
  const parts = [];
  for (const r of runs) {
    if (r.failed) {
      const first = r.errors[0];
      parts.push(`${r.source}: ${r.failed} of ${r.days.length} day(s) failed (first: ${first.date} — ${first.error})`);
    }
    const trunc = r.days.filter((d) => d.status === 'truncated').length;
    if (trunc) parts.push(`${r.source}: ${trunc} day(s) hit the row cap, so some rows are missing`);
    const empty = r.days.filter((d) => d.status === 'empty').length;
    if (empty) parts.push(`${r.source}: ${empty} day(s) came back empty`);
  }
  return parts.join('; ') || null;
}
