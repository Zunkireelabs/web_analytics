-- DESIGN COMPONENT REFERENCE: the verified native components (FAQ accordion first) of each project's template, kept ON the template baseline row.
--
-- design_baselines is already one row per project per template with its own freshness rule (30 days) and capture queue, so the component exemplars live
-- beside the tokens they were measured with instead of in a second table with a second staleness rule. Shape, per component kind:
--   { status: 'verified' | 'unsupported' | 'failed-verification', reason, source, sourceUrl, wrapper, row,
--     verified: { desktop: {...}, mobile: {...} }, verifiedAt, designFingerprint }
-- Only 'verified' is ever used to generate. 'unsupported' records WHY (for example a JS-driven accordion that a copy cannot reproduce), so the gap is visible.
-- Additive, nullable, idempotent; no data statements.
ALTER TABLE design_baselines ADD COLUMN IF NOT EXISTS components JSONB;
