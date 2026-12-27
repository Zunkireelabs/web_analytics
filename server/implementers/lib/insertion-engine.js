import { ensureMarkers, hasMarker, isHeadScopedField, isLineConventionField, isAttrFile, explainAttrGap, explainLineGap } from './marker-merge.js';
import { detectHeadRegion, isJsxFile, wrapRootWithMarker } from './structural-detect.js';
import { getOrDetectStrategy } from './strategy-registry.js';
import { isLegalPageFile, legalPolicyApproved } from './legal-page-policy.js';
import { refineMarkerPlacement, refineRelatedGuidesPlacement } from './expand-placement.js';

// The universal insertion engine's single entry point: "make sure every
// marker in markerMap exists in fileContent," without the caller
// (backend.js's computeMarkerMerge) knowing or caring whether that took a
// front-matter rewrite, a nested HEAD-region field, or real structural
// detection of the page's rendered body. Splicing the actual VALUES in is
// still spliceMarkers' job (marker-merge.js) — unchanged, called by the
// caller afterward with whatever content this returns.
//
// Per the agreed no-second-PR design: every marker this resolves is created
// as part of the SAME file diff the real content change lands in — the
// existing daily batch branch/PR, never a separate bootstrap branch/PR. A
// field that genuinely can't be resolved is reported in `unresolved` and
// must never be spliced with real content and must never reach a PR (see
// backend.js/routes/action-center.js) — but it never blocks any OTHER
// field on this same file, or any OTHER draft in the batch, either.

function markerComment(markerName, filePath) {
  return isJsxFile(filePath)
    ? { start: `{/* SEOAI:${markerName}:START */}`, end: `{/* SEOAI:${markerName}:END */}` }
    : { start: `<!-- SEOAI:${markerName}:START -->`, end: `<!-- SEOAI:${markerName}:END -->` };
}

function insertMarkerAt(fileContent, filePath, markerName, offset) {
  const { start, end } = markerComment(markerName, filePath);
  return fileContent.slice(0, offset) + `\n${start}${end}\n` + fileContent.slice(offset);
}

// Body-scoped marker creation for ANY field that isn't LINE/HEAD-scoped
// (marker-merge.js's ensureMarkers already handles those two safely,
// without ever needing structural detection). Learned-strategy-first via
// the Strategy Registry (strategy-registry.js) — a page sharing a template
// identity with an already-resolved page inherits that answer immediately;
// otherwise real fresh detection runs and its result is persisted for the
// next page/call to reuse.
async function ensureBodyMarker(site, fileContent, filePath, markerName, opts = {}) {
  const detection = await getOrDetectStrategy(site, filePath, fileContent, opts);
  // A JSON-LD schema block is invisible, so a page whose only content is one self-closing component can still take it: the root is wrapped in a fragment, the marker goes
  // before it, and nothing on the page moves (Admizz's breadcrumb schema on its city pages, 8 held on 2026-11-26). Visible blocks (a FAQ, expanded text) keep refusing.
  if (!detection.ok && detection.reason === 'self-closing-root-no-body' && detection.wrap && isJsxFile(filePath) && /SCHEMA$/.test(markerName)) {
    const { start, end } = markerComment(markerName, filePath);
    return { ok: true, content: wrapRootWithMarker(fileContent, detection.wrap, `${start}${end}`) };
  }
  if (!detection.ok) return { ok: false, reason: detection.reason, error: detection.error };
  return { ok: true, content: insertMarkerAt(fileContent, filePath, markerName, detection.insertBeforeOffset) };
}

// Auto-creates the SEOAI:HEAD region itself when a head-scoped field is
// missing solely because that region doesn't exist yet — real <head>
// detection (structural-detect.js's detectHeadRegion), not a guess.
function ensureHeadRegion(fileContent, filePath) {
  const detection = detectHeadRegion(fileContent);
  if (!detection.ok) return detection;
  return { ok: true, content: insertMarkerAt(fileContent, filePath, 'HEAD', detection.insertBeforeOffset) };
}

// Returns `{content, unresolved}`. `unresolved` is a per-field list of
// `{field, markerName, reason, error}` for anything that could not be
// safely resolved this call.
//
// `options.placement` ({ field, beforeRoles }) is the opt-in expand-content
// placement rule: a marker CREATED IN THIS CALL for that field is moved above
// the page's trailing FAQ/CTA sections (expand-placement.js). Absent for every
// other caller and every tenant that has not opted in, in which case nothing
// here changes.
export async function resolveInsertion(site, fileContent, filePath, markerMap, options = {}) {
  // Pass 1: today's safe, structural-detection-free self-heals — LINE
  // (front-matter) fields, and HEAD-scoped fields when the HEAD region
  // already exists.
  let content = ensureMarkers(fileContent, markerMap, filePath, { lineKeys: options.lineKeys }).content;

  const stillMissingHeadScoped = Object.entries(markerMap)
    .filter(([field, markerName]) => isHeadScopedField(field) && !hasMarker(content, markerName));

  // Pass 2: a HEAD-scoped field is still missing only because the
  // SEOAI:HEAD region itself doesn't exist — detect a real <head> and
  // create it once, then re-run ensureMarkers so every head-scoped field
  // (not just the one currently being applied) nests into it in one shot.
  if (stillMissingHeadScoped.length) {
    const headResult = ensureHeadRegion(content, filePath);
    if (headResult.ok) content = ensureMarkers(headResult.content, markerMap, filePath, { lineKeys: options.lineKeys }).content;
  }

  // Pass 3: every field still missing at this point falls into exactly one
  // of three categories — reported explicitly and honestly either way, per
  // this platform's daily-batch contract (never silently skipped, never
  // recorded as resolved when nothing was actually inserted):
  //   - head-scoped: the auto-created HEAD region attempt above still
  //     didn't produce a real <head> to anchor to.
  //   - LINE-convention (front matter): ensureMarkers' own narrow, safe
  //     rewrite (pass 1) already tried and couldn't find a safe front-matter
  //     value to annotate — never routed through structural detection,
  //     which has nothing to do with a YAML/front-matter value.
  //   - everything else: a genuine body-content BLOCK field — real
  //     structural detection, never a blind end-of-file append on a
  //     component-shaped file.
  const unresolved = [];
  for (const [field, markerName] of Object.entries(markerMap)) {
    if (hasMarker(content, markerName)) continue;
    if (isHeadScopedField(field)) {
      unresolved.push({ field, markerName, reason: 'no-head-region', error: `No real <head> element could be found in ${filePath} to auto-create a SEOAI:HEAD region.` });
      continue;
    }
    if (isLineConventionField(field)) {
      // An Astro page has no front matter to hold the value: say what stopped the attribute marker (title is an expression, no layout tag, ...).
      const reason = (isAttrFile(filePath) && explainAttrGap(content, field)) || explainLineGap(content, options.lineKeys?.[field] || field);
      unresolved.push({ field, markerName, reason, error: `No safe place for "${field}" could be found/annotated in ${filePath} (${reason}).` });
      continue;
    }
    if (isLegalPageFile(filePath) && !legalPolicyApproved(site)) {
      unresolved.push({ field, markerName, reason: 'legal-page-needs-policy', error: `${filePath} is a legal page. A generated block is held until a person approves a content policy for legal pages (url_file_map.contentPolicy.legalPages.approved).` });
      continue;
    }
    const result = await ensureBodyMarker(site, content, filePath, markerName, { layoutSlotsContent: options.layoutSlotsContent === true, persist: options.persist }); // persist:false = a dry run that writes nothing (template-preparer.js)
    if (result.ok) { content = result.content; continue; }
    unresolved.push({ field, markerName, reason: result.reason, error: result.error });
  }

  const placement = options.placement;
  if (placement?.field && markerMap[placement.field] && hasMarker(content, markerMap[placement.field])) {
    const markerWasPresent = hasMarker(fileContent, markerMap[placement.field]);
    const moved = placement.mode === 'related-guides'
      ? refineRelatedGuidesPlacement(content, filePath, markerMap[placement.field], { markerWasPresent, signals: options.signals || null })
      : refineMarkerPlacement(content, filePath, markerMap[placement.field], placement.beforeRoles, { markerWasPresent, signals: options.signals || null, aboveFaq: placement.aboveFaq === true });
    content = moved.content;
  }

  return { content, unresolved };
}

// The per-draft terminal-state contract (acceptance criteria §1/§2/§6 in
// this feature's design): turns `resolveInsertion`'s `unresolved` list and
// spliceMarkers' own `missingMarkers` into ONE honest, named failure — never
// a generic "add this marker manually" message, and never silently dropped.
// Pulled out of backend.js's computeMarkerMerge as its own pure function
// (no GitHub/DB access — just the two already-computed results) specifically
// so this exact contract has direct, fast unit coverage independent of the
// live-repo network calls the rest of computeMarkerMerge needs (see this
// module's test file for why: this repo has no convention for mocking
// GitHub network calls, so the surrounding fetch/push logic isn't unit-
// tested anywhere — this is the one piece of that pipeline that CAN be,
// because it's pure).
//
// `spliced` is spliceMarkers' return value (`{ok, missingMarkers}` or
// `{ok:true, ...}`); `unresolved` is resolveInsertion's own list. Returns
// `null` when there is genuinely nothing to report (both succeeded) — the
// caller applies the change and reaches the PR; otherwise the same
// `{ok:false, reason, error, unresolved}` shape computeMarkerMerge returns
// today, with `unresolved` preserved verbatim (not just summarized into the
// message string) so a future UI — or any other caller, e.g. an API
// response — can render accurate per-field status even before it's wired
// up to show it.
export function buildUnresolvedInsertionFailure(filePath, spliced, unresolved) {
  if (spliced.ok && !unresolved.length) return null;

  const allMissing = new Set([...(spliced.missingMarkers || []), ...unresolved.map((u) => u.markerName)]);
  const names = [...allMissing].map((m) => `SEOAI:${m}`).join(', ');
  const reasons = unresolved.map((u) => `${u.field} (${u.reason}): ${u.error}`).join(' ');
  return {
    ok: false, reason: 'no-confident-insertion-point',
    error: `Could not safely resolve marker(s) in ${filePath}: ${names}.${reasons ? ` ${reasons}` : ''}`,
    unresolved,
  };
}
