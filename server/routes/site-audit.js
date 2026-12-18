import { routeRateLimit } from '../lib/route-rate-limit.js';
import { Router } from 'express';
import { requireAuth } from './login.js';
import { startFullSiteAudit } from '../agents/lib/bulk-audit.js';
import { getAuditRun, listAuditRuns, getAuditPageFindings, requestAuditRunCancel } from '../store/audit-runs.js';

// Full Site Audit — manual trigger + history/report view (Website
// Intelligence plan, Phase 6). Internal-only, same gate as Action Center/
// Command Center: this is a company-only capability, not part of the
// client-facing product.
const MAX_PAGES_CAP = 2000; // same as bulk-audit's default ceiling
const router = Router();
const auditLimit = routeRateLimit({ max: Number(process.env.SITE_AUDIT_RATE_MAX) || 5 });
router.use(requireAuth);

// Kicks off a Full Site Audit in the background and returns immediately with
// the new audit_runs id — a full audit can take from seconds to over an
// hour depending on site size, far longer than an HTTP request should block
// for. The frontend polls GET /site-audit/runs/:id for completion.
router.post('/site-audit/run', auditLimit, async (req, res, next) => {
  try {
    const { maxPages } = req.body || {};
    // Clamp: an unbounded or NaN value would crawl without limit (or slice(0, NaN) to nothing).
    const pages = Math.min(Math.max(Math.floor(Number(maxPages)), 1), MAX_PAGES_CAP);
    const auditRunId = await startFullSiteAudit(req.siteId, {
      triggeredBy: 'manual',
      ...(Number.isFinite(pages) ? { maxPages: pages } : {}),
    });
    res.json({ auditRunId, status: 'running' });
  } catch (e) { next(e); }
});

// Stop Audit — cooperative, not forcible (see bulk-audit.js's own comment):
// flags the run so it stops itself at its next agent/chunk checkpoint,
// rather than sitting "running" for however long the rest of the crawl
// would have taken. Site-scoped like every other route here, so one
// tenant can never cancel another tenant's run by guessing an id.
router.post('/site-audit/runs/:id/cancel', async (req, res, next) => {
  try {
    const run = await getAuditRun(Number(req.params.id));
    if (!run || run.site_id !== req.siteId) return res.status(404).json({ error: 'not found' });
    const updated = await requestAuditRunCancel(run.id);
    res.json(updated || run);
  } catch (e) { next(e); }
});

router.get('/site-audit/runs', async (req, res, next) => {
  try {
    res.json(await listAuditRuns(req.siteId));
  } catch (e) { next(e); }
});

// Findings are fetched regardless of status — checkpointed writes mean a
// still-running audit already has real partial findings worth showing, not
// just a spinner until the whole thing finishes.
router.get('/site-audit/runs/:id', async (req, res, next) => {
  try {
    const run = await getAuditRun(Number(req.params.id));
    if (!run || run.site_id !== req.siteId) return res.status(404).json({ error: 'not found' });
    const findings = await getAuditPageFindings(run.id);
    res.json({ ...run, findings });
  } catch (e) { next(e); }
});

export default router;
