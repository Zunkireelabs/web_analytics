import { withSummaryContext } from './lib/run-summary.js';
import { getAgent } from './registry.js';
import { saveAgentRun } from '../store/agent-runs.js';
import { emitAgentStart, emitAgentDone } from './lib/activity-bus.js';
import { safeMessage } from '../lib/errors.js';
import { getSiteById } from '../store/read.js';
import { hasRequiredCapabilities } from '../lib/site-capabilities.js';
import { runAsDryRun } from './lib/dry-run-context.js';
import { providerFailureCount } from '../lib/provider-health.js';

// The one place that invokes an agent, times it, and persists the result —
// agents themselves never touch agent_runs. Set persist:false for in-process
// composition (see executive-report.js, via orchestrator.js's runOrchestration),
// which still calls runAgent() (so it still goes through here and still fires
// the live activity events below) but skips writing N redundant history rows.
//
// Also the single place that emits real start/done activity events (see
// lib/activity-bus.js) — every real run, whether triggered by a manual click,
// the nightly cron, or the orchestrator's fan-out, passes through here, so
// this is the one spot that can honestly say "an agent actually started/
// finished" for the orchestration page's live diagram.
// lib/browser-slots.js throws BrowserCapacityError (code BROWSER_CAPACITY, transient: true) when all global browser slots stay busy
// for the whole wait. It is the one error the runner treats as "try again later" and not as a failed run.
export const isBrowserBusyError = (err) => err?.code === 'BROWSER_CAPACITY' || err?.name === 'BrowserCapacityError';

// An insufficient-data run stores why in `error` (readers key off `status`, so this is not read as a failure).
export const insufficientDataReason = (output) =>
  output?.status === 'insufficient-data' ? (output.message || 'insufficient data, no reason given') : null;

export async function runAgent(id, input, { persist = true, dryRun = false } = {}) {
  const agent = await getAgent(id);
  if (!agent) {
    const err = new Error(`Unknown agent "${id}"`);
    err.status = 404;
    throw err;
  }

  // Capability gate: an agent whose meta.requiresCapabilities aren't met by
  // this site is not scheduled at all — never run-then-insufficient-data
  // (see the Universal Product Growth mode plan). No agent_runs row is
  // written and no activity event fires, so a capability-ineligible agent
  // stays silent rather than noisy in the Command Center.
  if (agent.meta.requiresCapabilities?.length) {
    const site = await getSiteById(input.siteId);
    if (!hasRequiredCapabilities(site, agent.meta.requiresCapabilities)) {
      return {
        status: 'skipped',
        facts: null,
        narrative: null,
        message: `Skipped — this site doesn't have: ${agent.meta.requiresCapabilities.join(', ')}`,
        generatedAt: new Date().toISOString(),
        tookMs: 0,
      };
    }
  }

  const startedAt = Date.now();
  const providerFailuresBefore = providerFailureCount();
  emitAgentStart(input.siteId, agent.meta.id);
  let output;
  let pendingSummary = null;
  try {
    // `dryRun` (NOT `persist`) is what makes a run side-effect free: persist:false
    // only skips the agent_runs row and is used by real runs too (bulk-audit
    // chunks, the on-demand re-check). The agent sees it as an input flag, and
    // shared store helpers see it through the dry-run context. `input` itself
    // stays untouched so the stored run input is exactly what the caller asked for.
    ({ output, pendingSummary } = await withSummaryContext(() => (dryRun
      ? runAsDryRun(() => agent.run({ ...input, dryRun: true }))
      : agent.run(input))));
  } catch (err) {
    const tookMs = Date.now() - startedAt;
    // A browser agent that found every browser slot busy did nothing wrong and nothing is broken: it is recorded as skipped, so it
    // is not counted as an agent error (the readiness check and the dashboards read 'error') and runs again on the next pass.
    const busy = isBrowserBusyError(err);
    emitAgentDone(input.siteId, agent.meta.id, { status: busy ? 'skipped' : 'error', tookMs });
    if (persist) {
      const { message } = busy
        ? { message: 'Skipped — every browser slot was busy. It runs again on the next pass.' }
        : safeMessage(`runner.runAgent:${id}`, err, 'this run did not complete');
      await saveAgentRun({
        siteId: input.siteId, agentId: agent.meta.id, agentVersion: agent.meta.version,
        input, status: busy ? 'skipped' : 'error', facts: null, narrative: null,
        error: message, tookMs,
      }).catch((e) => console.error(`[agents] failed to log error run for "${id}":`, e.message));
    }
    throw err;
  }

  const tookMs = Date.now() - startedAt;
  // A model call failed because the provider was unavailable while this agent ran. The run still says "ok", but whatever the agent asks
  // the model for may be missing from its findings. Recorded on the run so the issue auto-close (store/recommendations.js
  // closeStaleRecommendations) never reads that silence as "fixed". Concurrent runs can mark this one too, which only errs toward
  // keeping an issue open one more day.
  const providerFailures = providerFailureCount() - providerFailuresBefore;
  if (providerFailures > 0 && output?.facts && typeof output.facts === 'object') {
    output.facts.degraded = { reason: 'ai-provider-unavailable', providerFailures };
  }
  emitAgentDone(input.siteId, agent.meta.id, {
    status: output.status || 'ok',
    findingsCount: Array.isArray(output.facts?.findings) ? output.facts.findings.length : 0,
    tookMs,
  });
  if (persist) {
    await saveAgentRun({
      siteId: input.siteId, agentId: agent.meta.id, agentVersion: agent.meta.version,
      input: pendingSummary ? { ...input, pendingSummary } : input, status: output.status || 'ok', facts: output.facts ?? null,
      narrative: output.narrative ?? null, error: insufficientDataReason(output), tookMs,
    }).catch((e) => console.error(`[agents] failed to persist run for "${id}":`, e.message));
  }

  return { ...output, tookMs };
}
