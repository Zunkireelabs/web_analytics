-- Adds the 'unverifiable' outcome to capability_repairs.
-- server/implementers/lib/stale-mapping-repair.js records 'unverifiable' when a replacement page file could not be confirmed (a template file listed in the repo
-- tree could not be read). Migration 126's check constraint does not list it, so every such audit insert failed with
-- 'violates check constraint "capability_repairs_outcome_check"' (production, 2026-11-30: 5 in one day, site 1). recordCapabilityRepair swallows that failure by design,
-- so nothing broke, but the audit trail for these pages was empty and the log said "AUDIT NOT RECORDED".
-- Additive and idempotent: the same values as migration 126 plus 'unverifiable'. No data statements.
ALTER TABLE capability_repairs DROP CONSTRAINT IF EXISTS capability_repairs_outcome_check;
ALTER TABLE capability_repairs ADD CONSTRAINT capability_repairs_outcome_check
  CHECK (outcome IN ('repaired', 'ambiguous', 'foreign-domain', 'not-found', 'failed', 'unverifiable'));
