import {
  getDueImpactMeasurements, recordImpactOutcome, getPageSearchTotals, getSiteSearchTotals, getOverlappingDraftIds, getControlSearchTotals,
  IMPACT_WINDOW_DAYS,
} from '../../store/fix-impact.js';
import { recordOutcome } from './generator-learning.js';
import { getDeploymentById, deploymentGraceElapsed } from '../../store/deployments.js';
import { suppressFix, isMaterialRegression, MIN_REGRESSION_CLICKS, MIN_REGRESSION_SHARE } from '../../store/fix-suppressions.js';

// Measures what a merged fix actually did to real Search Console numbers, which
// is the one thing this system has never checked about its own work. Every
// expectedImpact it produces (opportunity.js's estimatedTrafficGain,
// growth-projection.js's trajectories) is a forecast that has never been
// compared against an outcome.
//
// Sibling of fix-verification.js, answering a different question about the same
// merged draft: that module re-checks the live page 48h later to confirm the
// ISSUE is gone (correctness), this one compares 28 days of before/after search
// performance (impact). Both are due-driven sweeps over their own table rather
// than per-site loops, because due-ness is per-row.
//
// The house rule this module exists under: every number is computed in plain JS
// from real stored data, never asked of a model, and a window with no data
// reports insufficient-data rather than a fabricated zero.

// Days to skip immediately after the merge. A change needs to be crawled and
// re-indexed before its effect can appear at all, and the days either side of a
// deploy are the noisiest in the whole series — including them would measure
// the deploy, not the fix.
const SETTLE_DAYS = 3;

function isoDay(d) {
  return d.toISOString().slice(0, 10);
}

function shiftDays(date, days) {
  const d = new Date(date);
  d.setUTCDate(d.getUTCDate() + days);
  return d;
}

// before = the WINDOW_DAYS ending the day before the merge.
// after  = the WINDOW_DAYS starting SETTLE_DAYS after the merge.
// Equal-length windows, so the comparison is not distorted by one side simply
// covering more days than the other.
export function measurementWindows(mergedAt, windowDays = IMPACT_WINDOW_DAYS) {
  const merged = new Date(mergedAt);
  const beforeEnd = shiftDays(merged, -1);
  const beforeStart = shiftDays(beforeEnd, -(windowDays - 1));
  const afterStart = shiftDays(merged, SETTLE_DAYS);
  const afterEnd = shiftDays(afterStart, windowDays - 1);
  return {
    before: { start: isoDay(beforeStart), end: isoDay(beforeEnd) },
    after: { start: isoDay(afterStart), end: isoDay(afterEnd) },
  };
}

function pctChange(before, after) {
  if (before == null || after == null || before === 0) return null;
  return Number((((after - before) / before) * 100).toFixed(1));
}

// Position is the one metric where LOWER is better, so its delta is reported as
// (before - after): a positive number means the page moved UP the results. Every
// other delta is (after - before). Getting this backwards is the classic bug in
// SEO reporting, hence the explicit naming below.
export function computeDelta(before, after) {
  return {
    clicks: after.clicks - before.clicks,
    clicksPct: pctChange(before.clicks, after.clicks),
    impressions: after.impressions - before.impressions,
    impressionsPct: pctChange(before.impressions, after.impressions),
    ctr: before.ctr == null || after.ctr == null ? null : Number((after.ctr - before.ctr).toFixed(5)),
    // Positive = improved (moved closer to position 1).
    avgPosition: before.avgPosition == null || after.avgPosition == null
      ? null
      : Number((before.avgPosition - after.avgPosition).toFixed(2)),
    basis: 'observed',
    // Carried in the stored row itself, not just in a doc comment, so anything
    // that renders this cannot present it as proof the fix caused the change.
    caveat: 'Observed change over equal before/after windows. Search performance moves for many reasons (seasonality, algorithm updates, competitors, other changes shipped in the same period) — this is correlation, not attribution.',
  };
}

// The one already-computed, already-signed number this module uses to
// classify a measured outcome for the learning loop (see
// generator-learning.js's impactConfidence bucket): clicks is the most
// directly interpretable "did this help traffic" figure of the four in
// delta, it is never null when status is 'measured' (both windows have
// real impressions by construction), and computeDelta already documents
// its sign convention (positive = improved) — reused as-is, not a new
// formula. Deliberately NOT a weighted blend of clicks/impressions/
// position/ctr — that would be exactly the kind of invented business rule
// this system avoids; impressions/position/ctr remain visible in the
// stored delta for human review, just not used to derive this label.
export function classifyImpact(delta) {
  if (delta.clicks > 0) return 'impact-positive';
  if (delta.clicks < 0) return 'impact-negative';
  return 'impact-neutral';
}

// WHAT THE LEARNING LOOP IS ALLOWED TO CONCLUDE (Phase 2).
//
// classifyImpact above calls any change in clicks a result. That is fine for showing a human the numbers and wrong for
// teaching the system, because these labels are averaged into impactConfidence, which moves a generator's ranking
// score and can withhold a keyword-gap boost. A page going 12 -> 13 clicks, or 400 -> 320 in the same week the whole
// site dropped 20%, would have been recorded as a lesson about the generator.
//
// A label is only given when the evidence supports it:
//   1. the change is material: at least MIN_REGRESSION_CLICKS clicks and MIN_REGRESSION_SHARE of the page's own
//      baseline (the floors fix-suppressions.js already uses, not new numbers);
//   2. it is outside ordinary noise: two equal windows of counts b and a differ by more than 2*sqrt(a+b) about 95% of
//      the time by chance alone under a Poisson null, so a smaller gap says nothing;
//   3. it is not just the site moving: the page's relative change, minus the whole site's relative change over the SAME
//      two windows, still clears MIN_REGRESSION_SHARE in the same direction.
// Anything else is 'impact-inconclusive' with the reason that stopped it, and records no positive or negative lesson.
// This still shows correlation, not cause: another change shipped in the same weeks cannot be ruled out here.
export const NOISE_Z = 2;

export function classifyImpactEvidence(delta, before, control = null) {
  const out = (verdict, reason, extra = {}) => ({
    verdict, reason,
    evidence: {
      pageClicksBefore: before?.clicks ?? null,
      pageClicksAfter: before && delta ? before.clicks + delta.clicks : null,
      pageChangePct: extra.pageChange == null ? null : Number((extra.pageChange * 100).toFixed(1)),
      siteChangePct: extra.siteChange == null ? null : Number((extra.siteChange * 100).toFixed(1)),
      adjustedChangePct: extra.adjusted == null ? null : Number((extra.adjusted * 100).toFixed(1)),
      noiseBandClicks: extra.noiseBand == null ? null : Number(extra.noiseBand.toFixed(1)),
      minClicks: MIN_REGRESSION_CLICKS, minShare: MIN_REGRESSION_SHARE,
    },
  });

  if (!delta || !before) return out('impact-inconclusive', 'no-measurement');
  const b = Number(before.clicks ?? 0);
  const change = Number(delta.clicks ?? 0);
  const a = b + change;
  if (!(b > 0)) return out('impact-inconclusive', 'no-baseline-clicks');

  const pageChange = change / b;
  const noiseBand = NOISE_Z * Math.sqrt(a + b);
  const material = Math.abs(change) >= MIN_REGRESSION_CLICKS && Math.abs(pageChange) >= MIN_REGRESSION_SHARE;
  if (!material) return out('impact-inconclusive', 'below-material-change', { pageChange, noiseBand });
  if (Math.abs(change) < noiseBand) return out('impact-inconclusive', 'within-noise', { pageChange, noiseBand });

  const cb = Number(control?.before?.clicks ?? 0);
  const ca = Number(control?.after?.clicks ?? NaN);
  if (!(cb > 0) || Number.isNaN(ca)) return out('impact-inconclusive', 'no-site-control', { pageChange, noiseBand });
  const siteChange = (ca - cb) / cb;
  const adjusted = pageChange - siteChange;
  const sameDirection = Math.sign(adjusted) === Math.sign(change);
  if (!sameDirection || Math.abs(adjusted) < MIN_REGRESSION_SHARE) {
    return out('impact-inconclusive', 'moved-with-site', { pageChange, siteChange, adjusted, noiseBand });
  }
  return out(change > 0 ? 'impact-positive' : 'impact-negative', 'supported', { pageChange, siteChange, adjusted, noiseBand });
}

// CLICK RATE (title and description fixes). Clicks alone cannot judge a title change on a page that had no clicks before,
// and they mix two things: how often the page is shown and how often it is chosen. The click rate is the second one, which
// is what a title changes. Same evidence rules as clicks, in proportion form:
//   1. enough exposure: at least MIN_CTR_IMPRESSIONS impressions in EACH window;
//   2. outside noise: a two-proportion z-test, |z| >= NOISE_Z;
//   3. not just the site: the page's relative CTR change minus the whole site's still clears MIN_REGRESSION_SHARE, same sign.
// Stored next to the click verdict for people and reports. It does not feed the learning loop or the undo, which stay on clicks.
export const MIN_CTR_IMPRESSIONS = 100;

export function classifyCtrEvidence(before, after, control = null) {
  const out = (verdict, reason, extra = {}) => ({ verdict, reason, ...extra });
  if (!before || !after) return out('ctr-inconclusive', 'no-measurement');
  const nb = Number(before.impressions || 0); const na = Number(after.impressions || 0);
  if (nb < MIN_CTR_IMPRESSIONS || na < MIN_CTR_IMPRESSIONS) return out('ctr-inconclusive', 'too-few-impressions');
  const pb = Number(before.clicks || 0) / nb; const pa = Number(after.clicks || 0) / na;
  const pooled = (Number(before.clicks || 0) + Number(after.clicks || 0)) / (nb + na);
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / nb + 1 / na));
  const z = se > 0 ? (pa - pb) / se : 0;
  const base = { ctrBefore: Number(pb.toFixed(5)), ctrAfter: Number(pa.toFixed(5)), z: Number(z.toFixed(2)) };
  if (Math.abs(z) < NOISE_Z) return out('ctr-inconclusive', 'within-noise', base);
  const cb = control?.before; const ca = control?.after;
  const sb = cb && cb.impressions ? cb.clicks / cb.impressions : null;
  const sa = ca && ca.impressions ? ca.clicks / ca.impressions : null;
  if (!(sb > 0) || sa == null) return out('ctr-inconclusive', 'no-site-control', base);
  const pageChange = pb > 0 ? (pa - pb) / pb : (pa > 0 ? Infinity : 0);
  const siteChange = (sa - sb) / sb;
  const adjusted = pageChange - siteChange;
  const extra = { ...base, sitePctChange: Number((siteChange * 100).toFixed(1)), adjustedPctChange: Number.isFinite(adjusted) ? Number((adjusted * 100).toFixed(1)) : null };
  if (Math.sign(adjusted) !== Math.sign(pa - pb) || Math.abs(adjusted) < MIN_REGRESSION_SHARE) return out('ctr-inconclusive', 'moved-with-site', extra);
  return out(pa > pb ? 'ctr-up' : 'ctr-down', 'supported', extra);
}

// VISIBILITY (pages Google was not showing at all). A page with no impressions before has no baseline for clicks or click
// rate; the question is simply whether it is now being shown. MIN_VISIBLE_IMPRESSIONS keeps a stray impression or two from
// counting. Reported, not learned from: one page appearing says little about the generator in general.
export const MIN_VISIBLE_IMPRESSIONS = 10;
export function classifyVisibility(before, after) {
  const b = Number(before?.impressions || 0); const a = Number(after?.impressions || 0);
  if (b > 0) return null; // had a baseline: judged by clicks and click rate instead
  return a >= MIN_VISIBLE_IMPRESSIONS
    ? { verdict: 'now-visible', impressionsAfter: a }
    : { verdict: 'still-invisible', impressionsAfter: a };
}

// Deployment → production-verification gap (2026-09 lifecycle-gap audit,
// finding #2): scheduleImpactMeasurement used to assume a human's merge WAS
// a live deploy — "the merge is the only moment we know a fix is genuinely
// live" (routes/action-center.js's finalizeImplemented, an explicit stated
// assumption). deployments.js (migration 153) already tracks the real
// signal — fix-verification.js's live page re-check actually confirming the
// shipped content is present — this just consults it before trusting the
// merge date, rather than building a second live-check mechanism.
//
// Returns null when it's safe to proceed with measurement (deployed,
// confirmed by a real re-check, or no deployment tracked for this row at
// all — unchanged pre-existing behavior). Returns a status string
// ('await' | 'insufficient-data') otherwise.
async function resolveDeploymentGate(row) {
  if (!row.deployment_id) return null; // nothing tracked — measure exactly as before this existed
  const deployment = await getDeploymentById(row.deployment_id);
  if (!deployment || deployment.status === 'deployed') return null;
  // Still within the grace window fix-verification.js itself uses — not yet
  // confirmed live, but not proven absent either. 'await', not
  // insufficient-data: this row keeps its existing measure_after untouched,
  // so runDueImpactMeasurements' own daily sweep naturally re-checks it
  // tomorrow — the same deploy-aware "wait, don't guess" pattern
  // AWAIT_RECHECK_HOURS uses in fix-verification.js, without needing a
  // second reschedule mechanism here.
  if (!deploymentGraceElapsed(deployment)) return 'await';
  return 'insufficient-data';
}

export async function measureOne(row) {
  const gate = await resolveDeploymentGate(row);
  if (gate === 'await') return null; // left pending, unchanged — re-checked on the next daily sweep
  if (gate === 'insufficient-data') {
    // The grace window elapsed with no live confirmation — this merge may
    // never have actually deployed. Measuring real GSC data against an
    // assumed-live date would silently attribute a change this system never
    // actually confirmed shipped. Same honest status already used for "no
    // GSC data in the window" — no outcome is logged for the learning loop
    // either, "we don't know" must never read as neutral/negative.
    return recordImpactOutcome(row.id, {
      status: 'insufficient-data',
      beforeWindow: { reason: 'deployment-not-detected', deploymentId: row.deployment_id },
      afterWindow: null, delta: null,
    });
  }

  const windows = measurementWindows(row.merged_at);
  const [before, after] = await Promise.all([
    getPageSearchTotals(row.site_id, row.page_url, windows.before.start, windows.before.end),
    getPageSearchTotals(row.site_id, row.page_url, windows.after.start, windows.after.end),
  ]);

  // A page with no impressions before the fix has no baseline to compare
  // against, and one with none after may simply not have been re-crawled yet.
  // Either way there is no honest comparison to report — and reporting "+0%"
  // would read as "the fix did nothing", which is a different and unearned
  // claim. No outcome is logged for the learning loop either — "we don't
  // know" must never be recorded as a neutral/negative signal.
  // A page that had NO impressions before (one Google was not showing) and has some now: no click baseline exists, but
  // "is it shown now" is a real, honest answer, so it is recorded as measured with a visibility verdict. No learning
  // outcome is logged for it (see classifyVisibility).
  if (!before && after) {
    const visibility = classifyVisibility(null, after);
    return recordImpactOutcome(row.id, {
      status: 'measured', beforeWindow: { ...windows.before, clicks: 0, impressions: 0, ctr: null, avgPosition: null }, afterWindow: after,
      delta: { ...computeDelta({ clicks: 0, impressions: 0, ctr: null, avgPosition: null }, after), verdict: 'impact-inconclusive', verdictReason: 'no-baseline-impressions', visibility },
    });
  }
  if (!before || !after) {
    return recordImpactOutcome(row.id, {
      status: 'insufficient-data',
      beforeWindow: before, afterWindow: after, delta: null,
    });
  }

  // Not caught: if overlap cannot be checked, the row stays pending for the next sweep rather than being attributed blind.
  const overlapping = await getOverlappingDraftIds(row.site_id, row.page_url, row.draft_id, windows.before.start, windows.after.end);

  // The control: the site's other, unchanged pages over the same two windows; the whole-site series when there is no
  // page-level data for them. A failed or empty read is just "no control", which the classifier treats as inconclusive.
  let control = await getControlSearchTotals(row.site_id, row.page_url, windows).catch(() => null);
  const controlBasis = control ? 'unchanged-pages' : 'whole-site';
  if (!control) {
    const [siteBefore, siteAfter] = await Promise.all([
      getSiteSearchTotals(row.site_id, windows.before.start, windows.before.end).catch(() => null),
      getSiteSearchTotals(row.site_id, windows.after.start, windows.after.end).catch(() => null),
    ]);
    control = siteBefore && siteAfter ? { before: siteBefore, after: siteAfter } : null;
  }
  const baseDelta = computeDelta(before, after);
  const overlapped = overlapping.length > 0;
  let assessment = classifyImpactEvidence(baseDelta, before, control);
  if (overlapped) assessment = { ...assessment, verdict: 'impact-inconclusive', reason: 'overlapping-changes' };
  // Kept inside the existing delta jsonb, so the evidence behind every label is stored with the measurement itself and
  // no schema change is needed. Rows measured before this carry no `verdict` and are read as legacy.
  const delta = {
    ...baseDelta, verdict: assessment.verdict, verdictReason: assessment.reason,
    evidence: { ...assessment.evidence, controlBasis: control ? controlBasis : null },
    ctrVerdict: overlapped ? { verdict: 'ctr-inconclusive', reason: 'overlapping-changes' } : classifyCtrEvidence(before, after, control),
    ...(overlapped ? { overlap: { draftIds: overlapping } } : {}),
  };
  const updated = await recordImpactOutcome(row.id, { status: 'measured', beforeWindow: before, afterWindow: after, delta });

  // A title changed automatically on a protected page is kept, or put back, on this measurement (protected-title-trials.js).
  if (row.generator_id === 'meta-title') {
    const { onTrialMeasured } = await import('./protected-title-trials.js');
    const follow = await onTrialMeasured(row.draft_id, assessment.verdict);
    if (follow.action === 'restore-queued') console.log(`[fix-impact] draft ${row.draft_id}: protected-page title cost clicks; restore queued (recommendation ${follow.recommendationId}).`);
  }

  // The design lessons that came from this draft get the page's real before
  // and after: the lesson was recorded with the pre-fix baseline, and this is
  // the measured result, so a design fix that helped is distinguishable from
  // one that only validated. Never allowed to fail the measurement.
  try {
    const { attachImpactToLessons } = await import('../../store/design-knowledge.js');
    await attachImpactToLessons(row.site_id, row.draft_id, {
      before, after, delta, windowDays: IMPACT_WINDOW_DAYS, measuredAt: new Date().toISOString(),
    });
  } catch (err) {
    console.warn(`[fix-impact] design-lesson impact not attached for draft ${row.draft_id}: ${err.message}`);
  }

  // Distinct from the technical shipped/failed/merged/rejected signal
  // (generator-learning.js keeps them in separate buckets) — this is
  // "did the fix move the metric", logged into the same existing
  // outcome/confidence mechanism rather than a new one.
  //
  // Phase 2: only an evidence-supported verdict becomes a positive or negative lesson. An inconclusive one is logged
  // as 'impact-neutral', which the scorer already leaves out of the ratio, with the reason in the detail: it must not
  // count for or against the generator, and it must not vanish either.
  const clicksText = `clicks ${delta.clicks >= 0 ? '+' : ''}${delta.clicks} over ${IMPACT_WINDOW_DAYS}d post-merge`;
  if (assessment.verdict === 'impact-inconclusive') {
    await recordOutcome(row.site_id, row.generator_id, 'impact-neutral', {
      draftId: row.draft_id, detail: `inconclusive (${assessment.reason}): ${clicksText}`,
    });
  } else {
    const e = assessment.evidence;
    await recordOutcome(row.site_id, row.generator_id, assessment.verdict, {
      draftId: row.draft_id, detail: `${clicksText}; ${e.adjustedChangePct >= 0 ? '+' : ''}${e.adjustedChangePct}% relative to the site's own trend`,
    });
  }

  // recordOutcome above moves this generator's confidence for the whole
  // SITE, which is the right granularity for "this generator is unreliable"
  // and cannot express "this generator is fine, but it is wrong for THIS
  // page". Until now a measurably harmful fix changed nothing on the page it
  // harmed: the recommendation was re-detected, re-drafted and re-shipped,
  // and no failure cap ever tripped because the fix did not fail — it applied
  // cleanly and made things worse.
  //
  // Deliberately stricter than classifyImpact's own 'impact-negative', which
  // fires on a single lost click. See isMaterialRegression for why.
  //
  // Never allowed to fail the measurement: the impact row is the valuable
  // record here, and a suppression that could not be written is recoverable
  // on the next measurement, while a lost measurement is not.
  // Not counted against the generator when other changes shared the windows, or when the unchanged pages fell with it.
  const attributable = !overlapped && assessment.reason !== 'moved-with-site';
  if (attributable && isMaterialRegression(delta, before)) {
    await suppressFix(row.site_id, {
      scope: 'page', scopeKey: row.page_url, generatorId: row.generator_id,
      reason: 'measured-regression',
      evidence: { draftId: row.draft_id, before, after, delta, windowDays: IMPACT_WINDOW_DAYS },
    }).catch((err) => console.error(`[fix-impact] could not suppress ${row.generator_id} on ${row.page_url}:`, err.message));
  }

  // Close the Decision Engine's loop (166/184). THIS is the moment a
  // decision's outcome is actually known: a real before/after Search Console
  // comparison now exists, which is a far stronger statement than "it
  // shipped".
  //
  // 'verified' and 'failed' here mean what the MEASUREMENT says, not whether
  // the mechanics worked. A fix that applied cleanly and lost real traffic is
  // a failed decision, and recording it as verified because the PR merged is
  // exactly the self-congratulatory bookkeeping that would make the engine's
  // own history worthless to learn from. The bar is isMaterialRegression —
  // the same stricter threshold the suppression above uses, deliberately not
  // classifyImpact's single-lost-click one.
  //
  // outcome_ref is the forward link migration 166's own comment promised and
  // nothing ever wrote.
  // An overlapped measurement says nothing about this one decision, in either direction.
  if (!overlapped) {
    await recordDecisionOutcome(row, attributable && isMaterialRegression(delta, before))
      .catch((err) => console.warn(`[fix-impact] could not record a decision outcome for draft ${row.draft_id}: ${err.message}`));
  }

  if (assessment.verdict === 'impact-negative' && process.env.FIX_REGRESSION_REVERT_QUEUE === 'true') {
    await queueRevertForReview(row, assessment.evidence)
      .catch((err) => console.error(`[fix-impact] could not queue a revert for review for draft ${row.draft_id}: ${err.message}`));
  }

  return updated;
}

// A confirmed (supported, non-overlapped) regression asks a person to look at reverting it. This only raises a
// notification linking to the draft, where the Rollback button opens the revert PR: nothing is pushed or merged here.
async function queueRevertForReview(row, evidence) {
  const [{ getDraft }, { saveNotification }] = await Promise.all([
    import('../../store/drafts.js'), import('../../store/notifications.js'),
  ]);
  const draft = await getDraft(row.site_id, row.draft_id);
  if (!draft?.rollback_snapshot || draft.rolled_back_at) return;
  await saveNotification(row.site_id, {
    type: 'revert-review', severity: 'warning',
    title: 'A published change lost clicks: review a revert',
    body: `Draft #${row.draft_id} (${row.generator_id}) on ${row.page_url} lost clicks over the ${IMPACT_WINDOW_DAYS} days after it was merged `
      + `(${evidence.pageChangePct}% on the page, ${evidence.siteChangePct}% on the comparison pages), with no other tracked change to the page. `
      + 'Open the draft and use Rollback if you want a revert pull request. Nothing has been changed.',
    findingIds: draft.finding_id ? [draft.finding_id] : [],
  });
}

// Imported lazily and wrapped: a decision is an optional annotation on a
// recommendation (only DEFAULT-bucket findings get one, migration 173), so
// for almost every measurement this is one indexed lookup that finds
// nothing. It must never be able to fail a measurement.
async function recordDecisionOutcome(row, regressed) {
  const [{ getDecisionIdForDraft }, { advanceDecision, outcomeRefForFixImpact }] = await Promise.all([
    import('../../store/decisions.js'),
    import('./decision-lifecycle.js'),
  ]);
  const decisionId = await getDecisionIdForDraft(row.site_id, row.draft_id);
  if (!decisionId) return null;
  return advanceDecision(decisionId, regressed ? 'failed' : 'verified', {
    outcomeRef: outcomeRefForFixImpact(row.id),
  });
}

// Due-driven sweep, mirroring fix-verification.js's runDueVerifications. One
// row's failure never stops the rest — a single page's bad read should not
// stall every other pending measurement behind it.
// Posts merged before their address was recorded (or whose blog settings were completed later) get it now, so the system learns from them too.
export async function recoverPostAddresses() {
  const [{ getSiteById }, { newPostAddress }, { listPostsWithoutAddress, setImpactAddress }] = await Promise.all([
    import('../../store/read.js'), import('../../implementers/lib/url-file-map.js'), import('../../store/fix-impact.js'),
  ]);
  const sites = new Map(); let recovered = 0;
  for (const row of await listPostsWithoutAddress()) {
    if (!sites.has(row.site_id)) sites.set(row.site_id, await getSiteById(row.site_id));
    const url = newPostAddress(sites.get(row.site_id), row);
    if (url) { await setImpactAddress(row.id, url); recovered++; }
  }
  if (recovered) console.log(`[fix-impact] ${recovered} published post(s) can now be measured: their address was worked out from the file they were written to`);
  return recovered;
}

export async function runDueImpactMeasurements() {
  await recoverPostAddresses().catch((err) => console.error('[fix-impact] could not work out post addresses:', err.message));
  const due = await getDueImpactMeasurements();
  const results = [];
  for (const row of due) {
    try {
      const updated = await measureOne(row);
      results.push(updated);
      if (updated?.status === 'measured') {
        const d = updated.delta;
        console.log(`[fix-impact] site ${row.site_id} draft ${row.draft_id} (${row.generator_id}) ${row.page_url}: impressions ${d.impressions >= 0 ? '+' : ''}${d.impressions}, clicks ${d.clicks >= 0 ? '+' : ''}${d.clicks}, position ${d.avgPosition == null ? 'n/a' : (d.avgPosition >= 0 ? '+' : '') + d.avgPosition}`);
      }
    } catch (err) {
      console.error(`[fix-impact] could not measure draft ${row.draft_id} for site ${row.site_id}:`, err.message);
    }
  }
  if (results.length) console.log(`[fix-impact] measured ${results.filter((r) => r?.status === 'measured').length}/${due.length} due row(s)`);
  return results;
}
