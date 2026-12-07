// Recovery path for a stalled design-baseline queue (new clients wait on it in enforce mode). The queue normally runs on the server cron (every 30 min, 07:00-16:30, off when
// DESIGN_PROTECTION_MODE=off); if that is not running, requests sit as 'requested' and the items behind them wait.
//   node server/scripts/capture-requested-baselines.js                 report only: every request, its age, whether it is overdue (read only)
//   node server/scripts/capture-requested-baselines.js --run [--site N] [--limit N]    capture them now (GETs the client's live pages; writes design_baselines rows only)
// It writes to whatever DATABASE_URL points at, so --run refuses a non-local database unless --i-have-approval is also given. Nothing else is touched.
import { pathToFileURL } from 'node:url';

/** Pure given its store: what is waiting, how long, and which are overdue. */
export async function reportQueue({ store, now = new Date(), site = null } = {}) {
  const rows = (await store.listRequestedBaselines({ limit: 200 })).filter((r) => site == null || r.site_id === site);
  const overdueMs = store.BASELINE_OVERDUE_HOURS() * 3_600_000;
  return rows.map((r) => { const ageMs = now - new Date(r.requested_at); return { siteId: r.site_id, templateKey: r.template_key, requestedHoursAgo: Math.round(ageMs / 3_600_000), overdue: ageMs >= overdueMs }; });
}

/** Runs the production queue for the requested rows (optionally one site), through the same function the cron calls. */
export async function runNow({ store, run, site = null, limit = 8 }) {
  const waiting = await reportQueue({ store, site });
  if (!waiting.length) return { ran: [], waiting };
  // runProtectionBaselineQueue takes the oldest requests first; a site filter is applied by narrowing the store it reads
  const scoped = site == null ? store : { ...store, listRequestedBaselines: async (o) => (await store.listRequestedBaselines({ limit: 200 })).filter((r) => r.site_id === site).slice(0, o?.limit ?? limit) };
  return { ran: await run({ limit, deps: { store: scoped } }), waiting };
}

const isLocalDb = (u = process.env.DATABASE_URL || '') => /@(localhost|127\.0\.0\.1)[:/]/.test(u);
if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? null : process.argv[i + 1]; };
  const store = await import('../lib/design-protection/store.js');
  const doRun = process.argv.includes('--run'); const site = arg('site') ? Number(arg('site')) : null;
  if (doRun && !isLocalDb() && !process.argv.includes('--i-have-approval')) { console.error('Refusing --run: DATABASE_URL is not a local database. It would write design_baselines rows. Re-run with --i-have-approval only when the owner has said so.'); process.exit(2); }
  if (!doRun) console.log(JSON.stringify(await reportQueue({ store, site }), null, 1));
  else { const { runProtectionBaselineQueue } = await import('../design-agent/protection/capture-baseline.js'); console.log(JSON.stringify(await runNow({ store, run: runProtectionBaselineQueue, site, limit: Number(arg('limit')) || 8 }), null, 1)); }
  process.exit(0);
}
