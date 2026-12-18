import { routeRateLimit } from '../lib/route-rate-limit.js';
import { isIsoDate, isYearMonth, clampRangesToDataEnd, partialMonths } from '../lib/date-params.js';
import { brandPayload } from '../report/brand.js';
import { getGoogleConnection } from '../store/project-google.js';
import { Router } from 'express';
import {
  getSiteById, getDailySeries,
  getMonthlyTotals, getRangeTotals,
  getGscBreakdownRange, getGa4BreakdownRange, getTopMovers, getTopPagePerQuery, getTopDeviceCountryPerQuery,
  getDataRange, getScreenDataRange, getChannelsRange,
  getAiCompareCache, saveAiCompareCache,
} from '../store/read.js';
import { requireAuth } from './login.js';
import { ga4PagesHandler } from './ga4-pages-handler.js';
import { countryName } from '../util/countries.js';
import { previousWeek } from '../util/dates.js';
import { gscDailyDataAsOf } from '../store/data-freshness.js';
import { callLLM } from '../llm.js';
import { translateQuery } from '../report/translate.js';
import { buildReportSummary, buildCountryBreakdown } from '../report/summary.js';
import { buildInAppModel } from '../report/inapp-model.js';

// Precomputed A→B percent change per metric — handed to the LLM as grounded facts
// so it never has to do (and risk botching) the comparison arithmetic itself.
const pctDelta = (cur, prev) => (prev ? Math.round(((cur - prev) / prev) * 1000) / 10 : null);
function deltasAvsB(a, b, keys) {
  const out = {};
  for (const k of keys) out[k] = pctDelta(Number(b[k] || 0), Number(a[k] || 0));
  return out;
}

const router = Router();
const aiLimit = routeRateLimit({ max: Number(process.env.AI_ROUTE_RATE_MAX) || 20 });
router.use(requireAuth);

// The caller's own site only — never every row in the table. `site` is
// always derived from the authenticated session (req.siteId, set by
// requireAuth), never from client-supplied query/body params, on every
// route in this file.
router.get('/sites', async (req, res, next) => {
  try {
    const site = await getSiteById(req.siteId);
    if (!site) return res.json([]);
    // Health of the project's OWN Google sign-in, for the "Reconnect Google" strip. No token.
    const conn = await getGoogleConnection(site.id).catch(() => null);
    res.json([{ ...site, google_connection: conn ? { status: conn.status, email: conn.google_email, error: conn.status === 'ok' ? null : conn.status_error } : null }]);
  } catch (e) { next(e); }
});

// Inline report content for the dashboard's Reports page: live metrics, a
// trend chart series, query-level movers, a short recent-report-history rail,
// and the AI narrative for THIS specific period — the same narrative already
// generated for the matching Google Doc report (daily/weekly/monthly-doc.js),
// so it's always about the exact date/week/month being displayed, never a
// different period's data relabeled. No narrative is returned if the
// matching period hasn't been generated yet (periodMatches false) — an
// unrelated agent run is never substituted in, since that would show a
// narrative describing different dates than the ones on screen.
// This route only ever READS already-persisted results (the narrative
// columns) — it never triggers a run, a page-scrape, or a live LLM call.
// Plus a link to the full Doc for export. ?period=daily|weekly|monthly
router.get('/report-summary', async (req, res, next) => {
  try {
    const { period } = req.query;
    if (!['daily', 'weekly', 'monthly'].includes(period)) {
      return res.status(400).json({ error: 'period must be daily, weekly, or monthly.' });
    }
    const site = await getSiteById(req.siteId);
    if (!site) return res.status(404).json({ error: 'Site not found.' });

    const summary = await buildReportSummary(site, period);
    // The page body (headline, tiles with changes, per-day or per-week table, since-baseline, page scores) is the
    // same model the Google Doc is written from. A failure here must not take the rest of the report down.
    const body = period === 'daily' ? null : await buildInAppModel(site, period).catch(() => null);
    res.json({ ...summary, body });
  } catch (e) { next(e); }
});

// The project's own brand for the Reports page (band, tiles, bars): its colour, what to print on it, and its logo.
// See server/report/brand.js for where the colour comes from.
router.get('/report-brand', async (req, res, next) => {
  try {
    const site = await getSiteById(req.siteId);
    if (!site) return res.status(404).json({ error: 'Site not found.' });
    res.json(brandPayload(site));
  } catch (e) { next(e); }
});

// Available data date range (earliest, freshest-complete, latest visitor day).
router.get('/range', async (req, res, next) => {
  try {
    res.json(await getScreenDataRange(req.siteId));
  } catch (e) { next(e); }
});

// Daily combined GSC+GA4 series. ?start=YYYY-MM-DD&end=YYYY-MM-DD
router.get('/series', async (req, res, next) => {
  try {
    const { start, end } = req.query;
    res.json(await getDailySeries(req.siteId, start, end));
  } catch (e) { next(e); }
});

// Traffic by channel aggregated over a range. ?start&end
router.get('/channels', async (req, res, next) => {
  try {
    const { start, end } = req.query;
    res.json(await getChannelsRange(req.siteId, start, end));
  } catch (e) { next(e); }
});

// PostHog product metrics for a range, for the project that connected it. ?start&end
//
// Readable by ANY member of the project (a read-only client sees the Overview too), so everything here is non-secret: the
// numbers, whether PostHog is connected and working, and whether THIS person may connect it (so the page can offer a
// Connect button to an admin and a plain explanation to everyone else, without ever 403ing the request).
//
//   summary    null when there is no data in range — a normal state; `connected` tells "connected, still importing"
//              apart from "not connected". Also works for any other range, so the previous period is the same call.
//   connected  a PostHog project is chosen (signed in but not yet chosen is not connected)
//   status     'pending' | 'ok' | 'error' | null
//   canConnect project admin or platform admin
//   series     per-day points for the chart (also inside summary)
//   behaviour  the same labels, shares and takeaway the reports use (report/doc-model.js behaviourModel), so the Overview
//              card can never disagree with a report
router.get('/product', async (req, res, next) => {
  try {
    const { start, end } = req.query;
    const { getPosthogSummary, getPosthogConnectionState } = await import('../store/project-posthog.js');
    const { behaviourModel } = await import('../report/doc-model.js');
    const [summary, state, canConnect] = await Promise.all([
      getPosthogSummary(req.siteId, start, end),
      getPosthogConnectionState(req.siteId),
      canConnectPosthog(req),
    ]);
    res.json({
      summary,
      connected: state.connected,
      status: state.status,
      canConnect,
      series: summary?.series || [],
      behaviour: behaviourModel(summary, null, ''),
    });
  } catch (e) { next(e); }
});

// The same role check requireProjectRole('admin') uses on the connect routes, but answering yes/no instead of refusing.
async function canConnectPosthog(req) {
  try {
    const ws = await import('../store/workspaces.js');
    const ctx = await ws.getAccessContext(req.userId, req.siteId);
    const role = ctx && ws.siteRoleFromDecision(ws.decideSiteAccess({ ...ctx, companySiteId: Number(process.env.COMPANY_SITE_ID) }));
    return Boolean(role && ws.roleAtLeast(role, 'admin'));
  } catch { return false; }
}

// GSC breakdown (query/page/etc) aggregated over a range. ?start&end&dim&limit
router.get('/breakdown-range', async (req, res, next) => {
  try {
    const { start, end, dim, limit } = req.query;
    res.json(await getGscBreakdownRange(req.siteId, start, end, dim, Number(limit) || 10));
  } catch (e) { next(e); }
});

// Device split (GA4 sessions/users by device) over a range. ?start&end
router.get('/device', async (req, res, next) => {
  try {
    const { start, end } = req.query;
    res.json(await getGa4BreakdownRange(req.siteId, start, end, 'device', 5));
  } catch (e) { next(e); }
});

// Country breakdown — GA4 visitors (by name) + GSC search clicks (code→name). ?start&end
router.get('/country', async (req, res, next) => {
  try {
    const { start, end } = req.query;
    res.json(await buildCountryBreakdown(req.siteId, start, end));
  } catch (e) { next(e); }
});

// Top movers — query-clicks change, previous full week vs the week before.
router.get('/movers', async (req, res, next) => {
  try {
    const site = req.siteId;
    const { start, end } = req.query;
    const shift = (ymd, days) => {
      const d = new Date(`${ymd}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + days);
      return d.toISOString().slice(0, 10);
    };
    let recent;
    if (start && end) {
      // Caller (Insights page) picked a real range — compare it against the
      // immediately preceding period of the same length, not a fixed week.
      recent = { start, end };
    } else {
      const siteRow = await getSiteById(site);
      const tz = siteRow?.timezone || 'Asia/Kolkata';
      recent = previousWeek(tz);
    }
    const spanDays = Math.round((new Date(`${recent.end}T00:00:00Z`) - new Date(`${recent.start}T00:00:00Z`)) / 86400000) + 1;
    const prior = { start: shift(recent.start, -spanDays), end: shift(recent.end, -spanDays) };
    const [movers, topPages, topDeviceCountry] = await Promise.all([
      getTopMovers(site, recent, prior, 50),
      getTopPagePerQuery(site, recent.start, recent.end),
      getTopDeviceCountryPerQuery(site, recent.start, recent.end),
    ]);
    const pageByQuery = new Map(topPages.map((r) => [r.query, r.page]));
    const dcByQuery = new Map(topDeviceCountry.map((r) => [r.query, r]));
    const withPage = (rows) => rows.map((r) => {
      const dc = dcByQuery.get(r.query);
      return {
        ...r,
        page: pageByQuery.get(r.query) || null,
        device: dc?.device || null,
        country: dc?.country ? countryName(dc.country) : null,
      };
    });
    res.json({
      recent, prior,
      gainers: withPage(movers.gainers),
      droppers: withPage(movers.droppers),
    });
  } catch (e) { next(e); }
});

// On-demand translation for a single query string. ?query=...
router.get('/translate', async (req, res, next) => {
  try {
    const q = req.query.query;
    if (!q || !String(q).trim()) return res.status(400).json({ error: 'query is required.' });
    res.json(await translateQuery(String(q)));
  } catch (e) { next(e); }
});

// AI action plan for a month-over-month comparison. POST { a, b }
router.post('/ai-compare', aiLimit, async (req, res, next) => {
  try {
    const { a, b } = req.body || {};
    if (!a || !b) return res.status(400).json({ error: 'Two months required.' });
    const site = req.siteId;
    const [ay, am] = String(a).split('-').map(Number);
    const [by, bm] = String(b).split('-').map(Number);
    const [da, db] = await Promise.all([
      getMonthlyTotals(site, ay, am),
      getMonthlyTotals(site, by, bm),
    ]);
    const deltaKeys = ['clicks', 'impressions', 'users', 'sessions', 'conversions'];
    const vsAtoBPct = deltasAvsB(da, db, deltaKeys);
    const dataSignature = { a: da, b: db, vsAtoBPct };
    const paramsKey = `${a}|${b}`;

    const cached = await getAiCompareCache(site, 'month', paramsKey);
    if (cached && JSON.stringify(cached.data_signature) === JSON.stringify(dataSignature)) {
      return res.json({ plan: cached.plan });
    }

    const system = 'You are an SEO & web-analytics strategist writing for a non-technical site owner. ' +
      'Given two months of metrics (A = earlier, B = later), write a short, specific recovery & growth action plan: ' +
      '4–6 sentences of concrete actions, prioritising the biggest drops. A lower average Search position is BETTER. ' +
      'If you cite a percent change, use ONLY the precomputed vsAtoBPct values given (A→B, negative = drop) — ' +
      'never calculate your own percentage. null means no baseline to compare. Plain text, no markdown, no bullet symbols.';
    const user = `Compare month ${a} (A) vs ${b} (B).\nA: ${JSON.stringify(da)}\nB: ${JSON.stringify(db)}\nvsAtoBPct: ${JSON.stringify(vsAtoBPct)}`;
    const plan = await callLLM(system, user, { maxTokens: 450 });
    await saveAiCompareCache(site, 'month', paramsKey, dataSignature, plan);
    res.json({ plan });
  } catch (e) { next(e); }
});

// Range comparison (week mode). ?a_start=YYYY-MM-DD&a_end=...&b_start=...&b_end=...
router.get('/compare-range', async (req, res, next) => {
  try {
    const site = req.siteId;
    const { a_start, a_end, b_start, b_end } = req.query;
    if (![a_start, a_end, b_start, b_end].every(isIsoDate)) return res.status(400).json({ error: 'a_start, a_end, b_start and b_end must be YYYY-MM-DD dates.' });
    const fit = clampRangesToDataEnd({ start: a_start, end: a_end }, { start: b_start, end: b_end }, (await gscDailyDataAsOf(site)).as_of);
    const [a, b] = await Promise.all([
      getRangeTotals(site, fit.a.start, fit.a.end),
      getRangeTotals(site, fit.b.start, fit.b.end),
    ]);
    res.json({ a: { ...fit.a, ...a }, b: { ...fit.b, ...b }, clamped: fit.clamped, empty: !!fit.empty, note: fit.note });
  } catch (e) { next(e); }
});

// AI action plan for a range comparison. POST { a_start, a_end, b_start, b_end }
router.post('/ai-compare-range', aiLimit, async (req, res, next) => {
  try {
    const { a_start, a_end, b_start, b_end } = req.body || {};
    if (![a_start, a_end, b_start, b_end].every(isIsoDate)) return res.status(400).json({ error: 'Two date ranges required (YYYY-MM-DD).' });
    const site = req.siteId;
    const fit = clampRangesToDataEnd({ start: a_start, end: a_end }, { start: b_start, end: b_end }, (await gscDailyDataAsOf(site)).as_of);
    if (fit.empty) return res.json({ plan: null, note: fit.note }); // nothing to compare, so no model call
    const [da, db] = await Promise.all([
      getRangeTotals(site, fit.a.start, fit.a.end),
      getRangeTotals(site, fit.b.start, fit.b.end),
    ]);
    const deltaKeys = ['clicks', 'impressions', 'users', 'sessions', 'conversions'];
    const vsAtoBPct = deltasAvsB(da, db, deltaKeys);
    const dataSignature = { a: da, b: db, vsAtoBPct };
    const paramsKey = `${fit.a.start}|${fit.a.end}|${fit.b.start}|${fit.b.end}`;

    const cached = await getAiCompareCache(site, 'range', paramsKey);
    if (cached && JSON.stringify(cached.data_signature) === JSON.stringify(dataSignature)) {
      return res.json({ plan: cached.plan, note: fit.note });
    }

    const system = 'You are an SEO & web-analytics strategist writing for a non-technical site owner. ' +
      'Given two weeks of metrics (A = earlier, B = later), write a short, specific recovery & growth action plan: ' +
      '4–6 sentences of concrete actions, prioritising the biggest drops. A lower average Search position is BETTER. ' +
      'If you cite a percent change, use ONLY the precomputed vsAtoBPct values given (A→B, negative = drop) — ' +
      'never calculate your own percentage. null means no baseline to compare. Plain text, no markdown, no bullet symbols.';
    const user = `Compare period ${fit.a.start}–${fit.a.end} (A) vs ${fit.b.start}–${fit.b.end} (B).\nA: ${JSON.stringify(da)}\nB: ${JSON.stringify(db)}\nvsAtoBPct: ${JSON.stringify(vsAtoBPct)}`;
    const plan = await callLLM(system, user, { maxTokens: 450 });
    await saveAiCompareCache(site, 'range', paramsKey, dataSignature, plan);
    res.json({ plan, note: fit.note });
  } catch (e) { next(e); }
});

// Month-over-month comparison. ?a=YYYY-MM&b=YYYY-MM
router.get('/compare', async (req, res, next) => {
  try {
    if (!isYearMonth(req.query.a) || !isYearMonth(req.query.b)) return res.status(400).json({ error: 'a and b month params required (YYYY-MM).' });
    const site = req.siteId;
    const [ay, am] = req.query.a.split('-').map(Number);
    const [by, bm] = req.query.b.split('-').map(Number);
    const [a, b] = await Promise.all([
      getMonthlyTotals(site, ay, am),
      getMonthlyTotals(site, by, bm),
    ]);
    // Monthly totals can't be cut to a day count, so a month the data hasn't finished is said to be partial instead.
    const asOf = (await gscDailyDataAsOf(site)).as_of;
    const partial = partialMonths([req.query.a, req.query.b], asOf);
    const note = partial.length ? `Search Console data ends ${asOf}, so ${partial.join(' and ')} ${partial.length > 1 ? 'are' : 'is'} incomplete. Totals are not a like-for-like comparison.` : null;
    res.json({ a: { month: req.query.a, ...a }, b: { month: req.query.b, ...b }, partial: partial.length > 0, note });
  } catch (e) { next(e); }
});
// GA4 "Views by page title" for the Overview's Visitors tab ("Top pages"). Contract and validation: ga4-pages-handler.js.
router.get('/ga4-pages', ga4PagesHandler());
export default router;
