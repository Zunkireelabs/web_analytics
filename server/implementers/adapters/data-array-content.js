import { getFileContent } from '../../github/client.js';
import { analyzePageUrl } from '../../agents/lib/page-content.js';
import { pushDraftBranch, getOrInitBatchBranch, baseBranch, batchBranchConflictError } from '../lib/github-ops.js';
import { resolveAdapter } from '../lib/url-file-map.js';
import { buildMergeValues } from '../lib/marker-merge.js';
import {
  findObjectRange, findArrayFieldRange, findRootArrayBounds, spliceMarkedArray, insertNewArrayField,
  assertValidContent, dedupeAndValidateFaqItems, diffFaqItems, parseManagedFaqItems,
  findScalarFieldRange, spliceScalarField, insertNewScalarField, findObjectFieldRange, spliceObjectField, insertNewObjectField,
} from './lib/js-data-splice.js';
import { openPrWithSnapshot, rollbackFromSnapshot } from './lib/data-file-writer.js';
import { buildEdit as buildContentIntegrityEdit } from '../lib/content-integrity-inject.js';
import { applyExactMatchPatches, describePatchFailure } from '../lib/exact-match-patch.js';
import { readDataEntries, faqShapes } from '../../discovery/content-sources.js';

// Generic, config-driven writer for "array of objects, one per URL"
// content files (Eleventy pagination data, a plain JSON collection,
// anything with the same shape) — the file path, id field, items field,
// and format all come from the tenant's OWN url_file_map config
// (lib/url-file-map.js's resolveAdapter), never hardcoded here. Replaces
// this session's earlier per-site locations-faq.js/compare-faq.js/
// glossary-faq.js — those each hardcoded one tenant's exact file path and
// field names; this one adapter serves any tenant whose content matches
// this shape, purely through config, same principle backend.js/
// frontend.js already follow for template-file content.
//
// Config shape (see resolveAdapter's doc comment): { id: 'data-array-content',
// format: 'js-export-array' | 'json-array', dataFile: 'src/_data/x.js',
// idField?: 'id', itemsField: 'faqs' }.
//
// `shape: 'flat-array'` is a second, simpler config shape for a data file
// whose root array already IS the item list (e.g. zunkireelabs-web's
// faq.json/aboutFaq.json — a bare `[{question,answer}, ...]`), as opposed
// to the default shape above (an array of parent objects, one per URL,
// each holding its own `itemsField`). In this mode `idField` must be
// absent (there's no parent object to match by id — see the guard in
// computeChange) and `itemsField` is optional/cosmetic only (used solely
// to label the diff, since the root array itself is the target).
//
// `fields` is a THIRD, unrelated config shape — for meta-title (title +
// meta description), not FAQ items: { id: 'data-array-content', format,
// dataFile, idField?, fields: { title: 'title', metaDescription:
// 'description' } }. Maps a meta-title draft's own value keys (fixed:
// 'title' from content.selectedTitle, 'metaDescription' from
// content.metaDescription — see marker-merge.js's buildMergeValues, same
// convention) to the matched object's own plain string field names. Used
// when a page's title/description live as data fields on an Eleventy
// pagination entry (locations.js, comparisons.js) rather than in the page's
// own template — see computeScalarFieldChange below. Deliberately a
// separate code path from the itemsField splice above: only ever writes an
// EXISTING plain string field (findScalarFieldRange in js-data-splice.js
// refuses a template literal or missing field rather than guessing), never
// touches the object's other fields, and carries none of the FAQ-specific
// validation/diffing this array path needs.
//
// `nestedField` is an OPTIONAL addition to either of the two shapes above —
// for a URL that maps to a sub-object nested one level deeper than the
// normal id-matched parent object, e.g. zunkireelabs-web's own
// /locations/<location>/<service>/ pages: the location is matched by
// idField as usual, but the real per-service content lives at
// `services.<serviceId>` on that location object — a plain KEYED object
// (the service id IS the property name), not another id-matched array
// entry. { id: 'data-array-content', format, dataFile, idField, nestedField:
// 'services', fields: {...} } (or itemsField instead of fields). When set,
// the id used to match idField comes from the URL's SECOND-TO-LAST path
// segment instead of the last one, and the last segment becomes the nested
// object's own key (see nestedIdsFromPageUrl/resolveNestedObjectRange
// below) — honestly fails (no-insertion-marker) rather than guessing when
// that nested key doesn't exist, which is the real, correct outcome for a
// parent with no unique content for that specific sub-section yet.
//
// `itemsParentField` is a SEPARATE, unrelated optional addition — for
// `itemsField` content that sits one level deeper under a FIXED, non-URL-
// derived object key on the SAME matched entry (as opposed to `nestedField`
// above, which derives a second id from the URL itself). Real case: web-
// zenly's features.json objection-handling FAQ content lives at
// `objections.items` on each feature entry, not a top-level `faq` array the
// way solutions.json already has it — `objections` is always the same fixed
// key, never derived from the page URL. { id: 'data-array-content', format,
// dataFile, idField, itemsParentField: 'objections', itemsField: 'items' }.
// Purely additive: omitted, behavior is byte-identical to before this was
// added (an existing config with only `itemsField` keeps splicing the
// top-level array exactly as it always has — solutions.json's own `faq`
// config is unaffected). When set, both computeChange and isDataReady first
// narrow to the `itemsParentField` object (findObjectFieldRange) before
// looking for `itemsField` inside it, and honestly fail
// (no-insertion-marker) rather than guess if that parent object itself
// doesn't exist on a given entry — same fails-closed posture as
// `nestedField`. Can combine with `nestedField` (nestedField narrows to a
// URL-derived sub-object first, itemsParentField narrows further into a
// fixed key on that sub-object), though no real tenant needs that
// combination yet.
export const meta = {
  id: 'data-array-content',
  description: 'Config-driven writer for array-of-objects content files (Eleventy data arrays, JSON collections) — file path/id field/items field/format all come from the tenant\'s own url_file_map config.',
};

// The id to match within the data file is the URL's own last path
// segment — true of every real case this session (`/locations/kathmandu/`
// -> `kathmandu`, `/compare/zunkiree-vs-algolia/` -> `zunkiree-vs-algolia`,
// `/glossary/rag/` -> `rag`) and the standard shape for this kind of
// "one generated page per data-array id" URL pattern generally, so no
// per-tenant capture-group config is needed for it.
// `config.idPrefix` is for a template whose permalink wraps the data id in fixed text: chayce-properties builds
// /elderly-removals-<slug>/ from localAreas.json, so the URL's last segment is "elderly-removals-wellingborough" while the entry's own
// id is "wellingborough". With the prefix set it is stripped; a URL that does not start with it yields no id at all (never a guess).
function idFromPageUrl(pageUrl, config = null) {
  let path;
  try { path = new URL(pageUrl).pathname; } catch { return null; }
  const segments = path.replace(/\/+$/, '').split('/').filter(Boolean);
  const last = segments.length ? segments[segments.length - 1] : null;
  const prefix = config?.idPrefix;
  if (!prefix || !last) return last;
  return last.startsWith(prefix) && last.length > prefix.length ? last.slice(prefix.length) : null;
}

// Two-level counterpart to idFromPageUrl, used ONLY when config.nestedField
// is set (e.g. zunkireelabs-web's /locations/<location>/<service>/ pages —
// a location matched by idField as usual, then its own `services.<service>`
// sub-object, a plain KEYED object rather than another id-matched array —
// see findObjectFieldRange). Real, confirmed shape: outer id is the
// second-to-last path segment, inner id is the last. Requires at least two
// path segments; anything shorter honestly returns nulls rather than
// guessing which single segment means what.
export function nestedIdsFromPageUrl(pageUrl) {
  let path;
  try { path = new URL(pageUrl).pathname; } catch { return { id: null, nestedId: null }; }
  const segments = path.replace(/\/+$/, '').split('/').filter(Boolean);
  if (segments.length < 2) return { id: null, nestedId: null };
  return { id: segments[segments.length - 2], nestedId: segments[segments.length - 1] };
}

// Narrows an already-found parent objRange down to its own
// `nestedField.nestedId` sub-object (e.g. a location's `services.aeo-seo`)
// — two findObjectFieldRange calls, since nestedField itself is a keyed
// object property (not an array), same as the id-keyed sub-object inside
// it. Returns null (honest "no match", never a guess) if either level is
// absent — correctly the case for a location with no unique content for
// that service at all (e.g. zunkireelabs-web's non-headquarters locations
// without a `services` object), not a bug to route around.
function resolveNestedObjectRange(content, objRange, config, nestedId) {
  if (!config.nestedField) return objRange;
  const nestedFieldRange = findObjectFieldRange(content, objRange, config.nestedField, config.format || 'js-export-array');
  if (!nestedFieldRange) return null;
  return findObjectFieldRange(content, nestedFieldRange, nestedId, config.format || 'js-export-array');
}

// Cheap, read-only readiness check: does this adapter's own data actually
// have the entry (or nested entry) this page needs, or would every draft
// for it be doomed to fail the same "has no ... entry" error computeChange/
// computeScalarFieldChange discover only at apply time? Exposed so
// agents/lib/recommendations.js's pre-flight filter (isPageMapped today
// only confirms a ROUTE exists, not that the routed adapter's DATA is
// actually there) can stop resurfacing a recommendation that can never
// succeed, instead of it reappearing every refresh until someone notices
// the same failed draft repeatedly. Reuses the exact same lookup helpers
// apply() itself uses — one evidence path, not a second guess at it.
export async function isDataReady(site, page, config, fetchFile = getFileContent, beforeRef = baseBranch(site)) {
  const idField = config.idField || 'id';
  const { id, nestedId } = config.nestedField ? nestedIdsFromPageUrl(page) : { id: idFromPageUrl(page, config), nestedId: null };
  if (!id || (config.nestedField && !nestedId)) return false;

  const file = await fetchFile(site, config.dataFile, beforeRef);
  if (!file) return false;

  const format = config.format || 'js-export-array';
  const objRange = findObjectRange(file.content, idField, id, format);
  if (!objRange) return false;
  if (config.nestedField) return !!resolveNestedObjectRange(file.content, objRange, config, nestedId);
  if (config.itemsParentField) return !!findObjectFieldRange(file.content, objRange, config.itemsParentField, format);
  return true;
}

// The draft value keys this adapter knows how to write into a plain string
// field (config.fields), and where each one comes from. meta-title is kept
// as its own literal extraction (exact original behavior/error text,
// unchanged) since it's the long-established, already-live path. Every
// other type (internal-links, expand-content, qa-content, and any future
// one buildMergeValues grows) is delegated straight to marker-merge.js's
// buildMergeValues — the SAME rendering used for a per-file template's
// marker splice — so a pagination-generated page (no per-file template to
// marker-splice into) gets byte-identical rendered HTML written into its
// own data-array entry instead, using the site's own captured
// componentTemplates for visual parity, not a second, divergent renderer.
function scalarValuesFromDraft(actionType, content, componentTemplates, designProfile, page, siteId = null) {
  if (actionType === 'meta-title') {
    if (!content?.selectedTitle) {
      return { ok: false, error: 'No title has been selected for this draft yet — pick one of the title proposals first.' };
    }
    const values = { title: content.selectedTitle };
    if (content.metaDescription) values.metaDescription = content.metaDescription;
    return { ok: true, values };
  }
  const result = buildMergeValues(actionType, content || {}, 'visible', componentTemplates, designProfile, { page, siteId });
  // marker-merge.js's buildMergeValues can return an object-shaped value
  // ({block, line}) for a field with a front-matter LINE fallback (currently
  // just `canonical` — see LINE_HEAD_FALLBACK_KEY there) — that choice is
  // resolved against a page's real template FILE at splice time, which this
  // adapter has no equivalent of: it writes straight into a data-array
  // entry's own plain field, always the same "full tag" shape this path has
  // always written. Unwrap to `.block` so that stays true regardless of
  // which fields marker-merge.js grows this shape for in the future.
  if (result.ok && result.values) {
    for (const [key, value] of Object.entries(result.values)) {
      if (value && typeof value === 'object' && !Array.isArray(value)) result.values[key] = value.block;
    }
  }
  return result;
}

// Writes a draft's rendered value(s) into an existing object's own plain
// string field(s) (config.fields) — inserting the field if it doesn't exist
// yet on this entry (same "insert if missing, once; splice thereafter"
// posture computeSchemaFieldChange already uses for schemaField), never
// guessing WHICH field to use, only whether it already exists. A separate
// function from computeChange's FAQ/items array path below: different edit
// primitive (scalar splice/insert, not array splice), and a plain
// changedRegions diff with no FAQ-specific renderMode/faqDiff fields that
// would be meaningless here.
async function computeScalarFieldChange(site, draft, fetchFile, beforeRef, config) {
  const page = draft.content?.page || draft.input?.page;
  const componentTemplates = site?.url_file_map?.siteRoot?.componentTemplates || {};
  const designProfile = site?.url_file_map?.siteRoot?.designProfile || null;
  const valuesResult = scalarValuesFromDraft(draft.action_type, draft.content, componentTemplates, designProfile, page, site?.id);
  if (!valuesResult.ok) {
    return { ok: false, reason: 'draft-not-ready', error: valuesResult.error };
  }
  const values = valuesResult.values;

  const idField = config.idField || 'id';
  const { id, nestedId } = config.nestedField ? nestedIdsFromPageUrl(page) : { id: idFromPageUrl(page, config), nestedId: null };
  if (!id || (config.nestedField && !nestedId)) return { ok: false, reason: 'no-file-mapping', error: `Could not derive ${config.nestedField ? 'a location + service id pair' : 'an id'} from "${page || '(no page)'}".` };

  const file = await fetchFile(site, config.dataFile, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${config.dataFile} does not exist on branch "${beforeRef}".` };

  const format = config.format || 'js-export-array';
  let objRange = findObjectRange(file.content, idField, id, format);
  if (!objRange) {
    return { ok: false, reason: 'no-insertion-marker', error: `Could not find one unambiguous entry for ${idField} "${id}" in ${config.dataFile}.` };
  }
  if (config.nestedField) {
    objRange = resolveNestedObjectRange(file.content, objRange, config, nestedId);
    if (!objRange) {
      return { ok: false, reason: 'no-insertion-marker', error: `"${id}" has no "${config.nestedField}.${nestedId}" entry in ${config.dataFile} — this page has no unique content for that section yet.` };
    }
  }

  let content = file.content;
  const changedRegions = [];
  for (const [valueKey, fieldName] of Object.entries(config.fields)) {
    const newValue = values[valueKey];
    if (newValue == null) continue;
    const before = findScalarFieldRange(content, objRange, fieldName, format);
    const beforeValue = before ? content.slice(before.valueStart, before.valueEnd) : '(none)';
    const spliced = before
      ? spliceScalarField(content, objRange, fieldName, newValue, format)
      : insertNewScalarField(content, objRange, fieldName, newValue, format);
    // objRange's end shifts as the object's own content grows/shrinks with
    // each field written — start never moves (the object's own opening
    // brace, always before any field inside it).
    objRange = { start: objRange.start, end: objRange.end + (spliced.length - content.length) };
    content = spliced;
    changedRegions.push({ field: valueKey, markerName: fieldName, before: beforeValue, after: JSON.stringify(newValue) });
  }

  const check = assertValidContent(content, format);
  if (!check.ok) {
    return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${config.dataFile}'s syntax (${check.error}) — refused to apply.` };
  }

  return { ok: true, filePath: config.dataFile, oldContent: file.content, newContent: content, changedRegions };
}

// Writes a schema draft's JSON-LD onto an existing object's own field
// (config.schemaField) as a real object literal — the object counterpart to
// computeScalarFieldChange's string-field write above, for a schema.js
// draft targeting a data-driven page (a locations.js service entry, a
// comparisons.js entry) with no per-page template file of its own to
// marker-splice into. That's not an oversight — a marker splice targets a
// SHARED pagination template (see lib/url-file-map.js's resolveAdapter doc
// comment), so a naive splice there would apply one page's schema to every
// page using that template; writing into this specific entry's own field in
// the data array is the safe, real per-page equivalent, mirroring how
// `fields` above already does this for meta-title. The corresponding
// template (e.g. location-service.njk) must itself render this field as a
// JSON-LD script tag for the write to actually surface on the live page —
// this only writes the data half.
//
// Same "don't auto-publish an unverified guess" rule lib/marker-merge.js's
// buildMergeValues enforces for the marker-merge schema path applies here
// too: a draft with any unresolved placeholder field refuses, not just a
// missing jsonLd outright.
async function computeSchemaFieldChange(site, draft, fetchFile, beforeRef, config, analyzePage = analyzePageUrl) {
  const page = draft.content?.page || draft.input?.page;
  if (!draft.content?.jsonLd) {
    return { ok: false, reason: 'draft-not-ready', error: 'This schema draft has no JSON-LD to apply.' };
  }
  if (draft.content.placeholderFields?.length) {
    return {
      ok: false, reason: 'draft-not-ready',
      error: `This schema draft has ${draft.content.placeholderFields.length} unverified placeholder field(s) (${draft.content.placeholderFields.join(', ')}) — the model couldn't confirm these from the real page text. Fill them in manually (edit the draft) before this can be applied.`,
    };
  }

  const idField = config.idField || 'id';
  const { id, nestedId } = config.nestedField ? nestedIdsFromPageUrl(page) : { id: idFromPageUrl(page, config), nestedId: null };
  if (!id || (config.nestedField && !nestedId)) return { ok: false, reason: 'no-file-mapping', error: `Could not derive ${config.nestedField ? 'a location + service id pair' : 'an id'} from "${page || '(no page)'}".` };

  const file = await fetchFile(site, config.dataFile, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${config.dataFile} does not exist on branch "${beforeRef}".` };

  const format = config.format || 'js-export-array';
  let objRange = findObjectRange(file.content, idField, id, format);
  if (!objRange) {
    return { ok: false, reason: 'no-insertion-marker', error: `Could not find one unambiguous entry for ${idField} "${id}" in ${config.dataFile}.` };
  }
  if (config.nestedField) {
    objRange = resolveNestedObjectRange(file.content, objRange, config, nestedId);
    if (!objRange) {
      return { ok: false, reason: 'no-insertion-marker', error: `"${id}" has no "${config.nestedField}.${nestedId}" entry in ${config.dataFile} — this page has no unique content for that section yet.` };
    }
  }

  const fieldName = config.schemaField;
  const existingRange = findObjectFieldRange(file.content, objRange, fieldName, format);

  // Only a brand-new schemaField can create a NEW duplicate — splicing an
  // existing one just rewrites the same field this adapter already owns.
  // Re-check the real live page (not just this data file) for the type
  // we're about to insert: the type this entry needs may already be
  // rendered by the page's own template (e.g. a pagination template's
  // shared schema block), and this adapter has no other way to see that —
  // it only ever reads config.dataFile, never the rendered page. Same
  // guard/error shape as generators/schema.js's draft-time check; this is
  // the apply-time counterpart, for drafts created before that check
  // existed or against a page that changed since the draft was made.
  if (!existingRange) {
    const draftType = draft.content.jsonLd['@type'];
    const fetched = await analyzePage(page);
    if (fetched.ok && draftType && fetched.analysis.schemaTypes.includes(draftType)) {
      return {
        ok: false, reason: 'would-duplicate-schema',
        error: `This page already has real "${draftType}" schema — inserting another via ${fieldName} would duplicate it, not fix a gap.`,
      };
    }
  }

  const before = existingRange ? file.content.slice(existingRange.start, existingRange.end + 1) : '(none)';
  const newContent = existingRange
    ? spliceObjectField(file.content, objRange, fieldName, draft.content.jsonLd, format)
    : insertNewObjectField(file.content, objRange, fieldName, draft.content.jsonLd, format);

  const check = assertValidContent(newContent, format);
  if (!check.ok) {
    return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${config.dataFile}'s syntax (${check.error}) — refused to apply.` };
  }

  return {
    ok: true, filePath: config.dataFile, oldContent: file.content, newContent,
    changedRegions: [{ field: 'schema', markerName: fieldName, before, after: JSON.stringify(draft.content.jsonLd) }],
  };
}

// Creates the missing EMPTY `services.<serviceId>` container on an existing
// location — never any real content (see agents/lib/location-service-gap.js's
// doc comment: this only ever runs once that module has already confirmed a
// safe recovery, and even then it writes nothing but `{}`). Once this lands,
// the location×service page is indistinguishable from one that always had
// content there — computeScalarFieldChange/computeSchemaFieldChange's own
// "insert if missing, once" field-level logic (already exercised by every
// other location×service page in this file) does the real, grounded content
// writing on the very next normal draft for this page.
//
// `draft.content.baseConfig` is the SAME data-array-content adapter config
// already resolved (by recommendation-gates.js) for whichever real generator
// first hit `adapter-data-not-ready` on this page — carried through rather
// than re-resolved here so this needs no adapter config of its own keyed on
// the literal 'location-service-bootstrap' action type (see
// implementers/resolve.js's matching special case for why that lookup is
// skipped for this one action type).
async function computeLocationServiceBootstrapChange(site, draft, fetchFile, beforeRef) {
  const page = draft.content?.page || draft.input?.page;
  const config = draft.content?.baseConfig;
  if (!config?.dataFile || !config?.nestedField) {
    return { ok: false, reason: 'invalid-config', error: 'location-service-bootstrap draft is missing its base adapter config (dataFile/nestedField).' };
  }
  const { id, nestedId } = nestedIdsFromPageUrl(page);
  if (!id || !nestedId) return { ok: false, reason: 'no-file-mapping', error: `Could not derive a location + service id pair from "${page || '(no page)'}".` };

  const file = await fetchFile(site, config.dataFile, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${config.dataFile} does not exist on branch "${beforeRef}".` };

  const format = config.format || 'js-export-array';
  const idField = config.idField || 'id';
  let objRange = findObjectRange(file.content, idField, id, format);
  if (!objRange) return { ok: false, reason: 'no-insertion-marker', error: `Could not find one unambiguous entry for ${idField} "${id}" in ${config.dataFile}.` };

  let content = file.content;
  let servicesRange = findObjectFieldRange(content, objRange, config.nestedField, format);
  if (servicesRange && findObjectFieldRange(content, servicesRange, nestedId, format)) {
    return { ok: false, reason: 'already-exists', error: `"${id}" already has a "${config.nestedField}.${nestedId}" entry in ${config.dataFile} — nothing to bootstrap.` };
  }

  if (!servicesRange) {
    content = insertNewObjectField(content, objRange, config.nestedField, {}, format);
    objRange = { start: objRange.start, end: objRange.end + (content.length - file.content.length) };
    servicesRange = findObjectFieldRange(content, objRange, config.nestedField, format);
  }
  content = insertNewObjectField(content, servicesRange, nestedId, {}, format);

  const check = assertValidContent(content, format);
  if (!check.ok) {
    return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${config.dataFile}'s syntax (${check.error}) — refused to apply.` };
  }

  return {
    ok: true, filePath: config.dataFile, oldContent: file.content, newContent: content,
    changedRegions: [{ field: 'bootstrap', markerName: `${config.nestedField}.${nestedId}`, before: '(none)', after: '{}' }],
    // Distinct purely for callers that want to confirm this was a
    // structural bootstrap rather than a content write, without string-
    // matching `changedRegions`.
    bootstrap: true,
  };
}

// content-integrity-repair's own generator (generators/content-integrity-repair.js)
// already produces a uniform array of {anchor, replacement} edits for every
// fix shape (malformed-table/raw-text-table/duplicate-faq/font-size-override/
// table-style-drift/typography-drift's anchorHtml+replacement,
// faq-schema-mismatch's originalRaw+jsonLd, and faq-topic-mismatch/
// faq-cross-page-inconsistency's anchorHtml+replacement plus an optional
// second schema-resync edit) via buildContentIntegrityEdit —
// the SAME function implementers/lib/content-integrity-inject.js uses for a
// normal single-file page. The only thing this adapter adds is WHERE that
// edit gets applied: a pagination-generated page (/locations/*, /compare/*)
// has no per-page template file — content-integrity-inject.js's resolveFile
// call fails closed there ('no-file-mapping'), which is exactly the
// "Configure a data-array-content adapter for this route, or fix it by
// hand" dead end this closes. Anchor uniqueness is checked ONLY within the
// matched entry's own byte range (never the whole data file), so identical
// markup shared by a templated sibling entry (the same broken-table shape
// repeated across many locations, say) can never read as ambiguous, and a
// patch can never land on the wrong entry.
async function computeContentIntegrityChange(site, draft, fetchFile, beforeRef, config) {
  const page = draft.content?.page || draft.input?.page;
  const edits = buildContentIntegrityEdit(draft.content || {});
  if (!edits) return { ok: false, reason: 'draft-not-ready', error: `Unknown fix type "${draft.content?.fixType}" on this draft.` };

  const idField = config.idField || 'id';
  const { id, nestedId } = config.nestedField ? nestedIdsFromPageUrl(page) : { id: idFromPageUrl(page, config), nestedId: null };
  if (!id || (config.nestedField && !nestedId)) return { ok: false, reason: 'no-file-mapping', error: `Could not derive ${config.nestedField ? 'a location + service id pair' : 'an id'} from "${page || '(no page)'}".` };

  const file = await fetchFile(site, config.dataFile, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${config.dataFile} does not exist on branch "${beforeRef}".` };

  const format = config.format || 'js-export-array';
  let objRange = findObjectRange(file.content, idField, id, format);
  if (!objRange) {
    return { ok: false, reason: 'no-insertion-marker', error: `Could not find one unambiguous entry for ${idField} "${id}" in ${config.dataFile}.` };
  }
  if (config.nestedField) {
    objRange = resolveNestedObjectRange(file.content, objRange, config, nestedId);
    if (!objRange) {
      return { ok: false, reason: 'no-insertion-marker', error: `"${id}" has no "${config.nestedField}.${nestedId}" entry in ${config.dataFile} — this page has no unique content for that section yet.` };
    }
  }

  const objectContent = file.content.slice(objRange.start, objRange.end);
  const patched = applyExactMatchPatches(objectContent, edits);
  if (!patched.ok) {
    return { ok: false, reason: 'source-anchor-not-found', error: describePatchFailure(config.dataFile, patched) };
  }
  const newContent = file.content.slice(0, objRange.start) + patched.content + file.content.slice(objRange.end);

  const check = assertValidContent(newContent, format);
  if (!check.ok) {
    return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${config.dataFile}'s syntax (${check.error}) — refused to apply.` };
  }

  return {
    ok: true, filePath: config.dataFile, oldContent: file.content, newContent,
    changedRegions: [{ field: draft.content?.fixType || 'content-integrity-repair', before: objectContent, after: patched.content }],
  };
}

const IDENT_KEY_RE = /^[A-Za-z_$][\w$]*$/;
// `itemKeys` names the two properties each list item carries in the data file ({ question, answer } -> { q, a } for a FAQ,
// { title, href } for a related-posts list). Validated as plain identifiers; absent means the defaults.
function readItemKeys(config, first, second) {
  const given = config?.itemKeys;
  if (given === undefined) return { keys: first === 'question' ? undefined : { question: first, answer: second } };
  const a = given?.[first]; const b = given?.[second];
  if (typeof a !== 'string' || typeof b !== 'string' || !IDENT_KEY_RE.test(a) || !IDENT_KEY_RE.test(b) || a === b) {
    return { error: `"itemKeys" must name two different plain properties, e.g. { "${first}": "...", "${second}": "..." }.` };
  }
  return { keys: { question: a, answer: b } };
}

function pathOfUrl(u) {
  if (typeof u !== 'string' || !u.trim()) return null;
  try { return new URL(u).pathname || null; } catch { return u.startsWith('/') ? u : null; }
}

// internal-links as a STRUCTURED LIST: the agent's suggestions ({ anchorText, targetUrl, targetTitle }) become `{ title, href }` items in the
// entry's `itemsField` (e.g. relatedPosts) — never HTML. The site's own template draws every card from each post's own data, so the layout
// is identical for every page and an href that is not a real post draws nothing. Same AI-managed region as the FAQ path: hand-written
// items are never touched. Config: { id, dataFile, idField, itemsField, format, itemKeys?: { title, href }, maxItems? (default 3), idPrefix? }.
async function computeRelatedPostsChange(site, draft, fetchFile, beforeRef, config) {
  const page = draft.content?.page || draft.input?.page;
  if (!config.dataFile || !config.idField) return { ok: false, reason: 'invalid-config', error: 'internal-links as a related-posts list needs "dataFile", "idField" and "itemsField".' };
  if (config.shape === 'flat-array' || config.nestedField || config.itemsParentField) return { ok: false, reason: 'invalid-config', error: 'A related-posts list is written into one entry found by "idField"; flat-array, nestedField and itemsParentField are not supported for it.' };
  const itemKeys = readItemKeys(config, 'title', 'href');
  if (itemKeys.error) return { ok: false, reason: 'invalid-config', error: itemKeys.error };
  const keys = itemKeys.keys;
  const format = config.format || 'js-export-array';
  if (format !== 'json-array' && !keys) return { ok: false, reason: 'invalid-config', error: 'For a JS data file a related-posts list needs "itemKeys" (e.g. { "title": "title", "href": "href" }).' };

  const seen = new Set(); const items = [];
  for (const sug of Array.isArray(draft.content?.suggestions) ? draft.content.suggestions : []) {
    const href = pathOfUrl(sug?.targetUrl); const title = String(sug?.targetTitle || sug?.anchorText || '').trim();
    if (!href || !title || seen.has(href)) continue;
    seen.add(href); items.push({ title, href });
  }
  const max = Number.isInteger(config.maxItems) && config.maxItems > 0 ? config.maxItems : 3;
  const chosen = items.slice(0, max);
  if (!chosen.length) return { ok: false, reason: 'draft-not-ready', error: 'This internal-links draft has no usable suggestion (each needs a target URL and a title).' };

  const file = await fetchFile(site, config.dataFile, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${config.dataFile} does not exist on branch "${beforeRef}".` };
  const id = idFromPageUrl(page, config);
  if (!id) return { ok: false, reason: 'no-file-mapping', error: `Could not derive an id from ${page}.` };
  const objRange = findObjectRange(file.content, config.idField, id, format);
  if (!objRange) return { ok: false, reason: 'no-insertion-marker', error: `Could not find one unambiguous entry for ${config.idField} "${id}" in ${config.dataFile}.` };
  const arrayRange = findArrayFieldRange(file.content, objRange, config.itemsField, format);

  // Items are carried as { question, answer } through the shared splice and renamed to the data file's own keys on the way out.
  const carried = chosen.map((i) => ({ question: i.title, answer: i.href }));
  const k = keys || undefined;
  const newContent = arrayRange
    ? spliceMarkedArray(file.content, arrayRange, carried, format, k)
    : insertNewArrayField(file.content, objRange, config.itemsField, carried, format, k);
  const check = assertValidContent(newContent, format);
  if (!check.ok) return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${config.dataFile}'s syntax (${check.error}) — refused to apply.` };

  return {
    ok: true, filePath: config.dataFile, oldContent: file.content, newContent,
    changedRegions: [{ field: config.itemsField, markerName: 'AI-managed', before: arrayRange ? '(previously AI-added items)' : '(none)', after: JSON.stringify(chosen) }],
    relatedPosts: chosen,
  };
}

// `fetchFile` defaults to the real getFileContent — overridable only so
// tests can supply fixture content without a mocking library.
export async function computeChange(site, draft, fetchFile = getFileContent, beforeRef = baseBranch(site), analyzePage = analyzePageUrl) {
  const page = draft.content?.page || draft.input?.page;
  if (draft.action_type === 'location-service-bootstrap') {
    return computeLocationServiceBootstrapChange(site, draft, fetchFile, beforeRef);
  }
  const config = resolveAdapter(site, page, draft.action_type);
  if (draft.action_type === 'content-integrity-repair') {
    if (!config?.dataFile) return { ok: false, reason: 'no-file-mapping', error: `No data-array-content adapter config (dataFile) found for "${page || '(no page)'}".` };
    return computeContentIntegrityChange(site, draft, fetchFile, beforeRef, config);
  }
  if (config?.schemaField) return computeSchemaFieldChange(site, draft, fetchFile, beforeRef, config, analyzePage);
  if (config?.fields) return computeScalarFieldChange(site, draft, fetchFile, beforeRef, config);
  if (draft.action_type === 'internal-links' && config?.itemsField) return computeRelatedPostsChange(site, draft, fetchFile, beforeRef, config);
  const flatArray = config?.shape === 'flat-array';
  if (!config?.dataFile || (!flatArray && !config?.itemsField)) {
    return { ok: false, reason: 'no-file-mapping', error: `No data-array-content adapter config (dataFile/itemsField) found for "${page || '(no page)'}".` };
  }
  if (flatArray && config?.idField) {
    return { ok: false, reason: 'invalid-config', error: '"shape: flat-array" and "idField" are mutually exclusive — a flat array has no parent object to match by id.' };
  }
  const format = config.format || 'js-export-array';
  const itemsFieldLabel = config.itemsField || '(root array)';

  const validated = dedupeAndValidateFaqItems(draft.content?.items);
  if (!validated.ok) return { ok: false, reason: 'draft-not-ready', error: validated.error };

  const itemKeys = readItemKeys(config, 'question', 'answer');
  if (itemKeys.error) return { ok: false, reason: 'invalid-config', error: itemKeys.error };
  const keys = itemKeys.keys;

  const file = await fetchFile(site, config.dataFile, beforeRef);
  if (!file) return { ok: false, reason: 'file-not-found', error: `${config.dataFile} does not exist on branch "${beforeRef}".` };

  // A setting that disagrees with the file it writes ({question, answer} into a list of {q, a}, or a second FAQ field beside the real
  // one) publishes blank or invisible questions. The file's own lists are the evidence; a file with none is left to the setting.
  if (!flatArray && !config.nestedField) {
    const shapes = faqShapes(readDataEntries(config.dataFile, file.content).entries);
    const want = config.itemsParentField ? `${config.itemsParentField}.${config.itemsField}` : config.itemsField;
    const has = shapes.get(want);
    const used = keys || { question: 'question', answer: 'answer' };
    if (shapes.size && (!has || has.question !== used.question || has.answer !== used.answer)) {
      const found = [...shapes].map(([path, k]) => `${path} {${k.question}, ${k.answer}}`).join(', ');
      return { ok: false, reason: 'invalid-config', error: `The FAQ setting writes "${want}" {${used.question}, ${used.answer}}, but ${config.dataFile} keeps its FAQs as ${found}. Correct the setting before writing.` };
    }
  }

  let arrayRange;
  let objRange = null;
  if (flatArray) {
    arrayRange = findRootArrayBounds(file.content, format);
    if (!arrayRange) {
      return { ok: false, reason: 'no-insertion-marker', error: `Could not find a top-level array in ${config.dataFile}.` };
    }
  } else {
    const idField = config.idField || 'id';
    const { id, nestedId } = config.nestedField ? nestedIdsFromPageUrl(page) : { id: idFromPageUrl(page, config), nestedId: null };
    if (!id || (config.nestedField && !nestedId)) return { ok: false, reason: 'no-file-mapping', error: `Could not derive ${config.nestedField ? 'a location + service id pair' : 'an id'} from "${page || '(no page)'}".` };

    objRange = findObjectRange(file.content, idField, id, format);
    if (!objRange) {
      return { ok: false, reason: 'no-insertion-marker', error: `Could not find one unambiguous entry for ${idField} "${id}" in ${config.dataFile}.` };
    }
    if (config.nestedField) {
      objRange = resolveNestedObjectRange(file.content, objRange, config, nestedId);
      if (!objRange) {
        return { ok: false, reason: 'no-insertion-marker', error: `"${id}" has no "${config.nestedField}.${nestedId}" entry in ${config.dataFile} — this page has no unique content for that section yet.` };
      }
    }
    if (config.itemsParentField) {
      objRange = findObjectFieldRange(file.content, objRange, config.itemsParentField, format);
      if (!objRange) {
        return { ok: false, reason: 'no-insertion-marker', error: `"${id}" has no "${config.itemsParentField}" object in ${config.dataFile} — cannot locate "${config.itemsField}" inside it.` };
      }
    }
    arrayRange = findArrayFieldRange(file.content, objRange, config.itemsField, format);
  }

  const existingItems = arrayRange ? parseManagedFaqItems(file.content.slice(arrayRange.start, arrayRange.end), format, keys) : [];
  const newContent = arrayRange
    ? spliceMarkedArray(file.content, arrayRange, validated.items, format, keys)
    : insertNewArrayField(file.content, objRange, config.itemsField, validated.items, format, keys);

  const check = assertValidContent(newContent, format);
  if (!check.ok) {
    return { ok: false, reason: 'invalid-edit', error: `Auto-generated edit would break ${config.dataFile}'s syntax (${check.error}) — refused to apply.` };
  }

  return {
    ok: true, filePath: config.dataFile, oldContent: file.content, newContent,
    changedRegions: [{ field: itemsFieldLabel, markerName: 'AI-managed', before: arrayRange ? '(previously AI-added items)' : '(none)', after: JSON.stringify(validated.items) }],
    faqDiff: diffFaqItems(existingItems, validated.items),
    // Always 'visible' — resolve.js's resolveImplementerForApply only ever
    // routes a 'faq' draft to this adapter once the real render-mode
    // decision (lib/faq-render-mode.js) has already come out 'visible';
    // 'schema-only' goes through the default marker-merge implementer
    // instead (see that module's own comment). Stamping it here is what lets
    // store/drafts.js's countVisibleFaqDrafts/hasImplementedVisibleFaqForPage
    // actually see this draft — without it, drafts written by this adapter
    // were invisible to both the sitewide visible-FAQ cap and the
    // cross-mechanism duplicate guard.
    renderMode: 'visible',
  };
}

export async function preview(site, draft) {
  const batchInfo = await getOrInitBatchBranch(site);
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  const beforeRef = batchInfo.exists ? batchInfo.branchName : baseBranch(site);
  return computeChange(site, draft, getFileContent, beforeRef);
}

export async function apply(site, draft) {
  const batchInfo = await getOrInitBatchBranch(site);
  if (batchInfo.conflicted) return batchBranchConflictError(site, batchInfo);
  const beforeRef = batchInfo.exists ? batchInfo.branchName : baseBranch(site);
  const computed = await computeChange(site, draft, getFileContent, beforeRef);
  if (!computed.ok) return computed;
  return pushDraftBranch(site, draft, [{ path: computed.filePath, content: computed.newContent }], batchInfo);
}

// 'location-service-bootstrap' carries its own base config (see
// computeLocationServiceBootstrapChange's doc comment) rather than one
// resolveAdapter can find under its own literal action type — same fallback
// resolve.js's resolveImplementerForApply already applies for routing.
function resolveDataArrayConfig(site, page, draft) {
  if (draft.action_type === 'location-service-bootstrap') return draft.content?.baseConfig || null;
  return resolveAdapter(site, page, draft.action_type);
}

export async function mergeToStage(site, draft) {
  const page = draft.content?.page || draft.input?.page;
  const config = resolveDataArrayConfig(site, page, draft);
  return openPrWithSnapshot(site, draft, config?.dataFile);
}

export async function rollback(site, draft) {
  const page = draft.content?.page || draft.input?.page;
  const config = resolveDataArrayConfig(site, page, draft);
  return rollbackFromSnapshot(site, draft, config?.dataFile, config?.format || 'js-export-array');
}
