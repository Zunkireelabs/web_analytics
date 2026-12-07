-- ROLLBACK for 283 and 284. Not run by the migration runner (it lives outside server/migrations on purpose). Run by hand, with approval, after a backup.
-- 284: drops the recovery history. Everything in it is lost; nothing else reads it, so no other feature breaks.
DROP TABLE IF EXISTS recovery_cases;
-- 283: the 'repair-validated' rows must go BEFORE the old constraint can be put back (it would reject them).
-- Consequence: every generator whose demotion was cleared by a validated repair counts its old failures again, so it can be demoted again on the next pass.
DELETE FROM generator_outcomes WHERE outcome = 'repair-validated';
ALTER TABLE generator_outcomes DROP CONSTRAINT IF EXISTS generator_outcomes_outcome_check;
ALTER TABLE generator_outcomes ADD CONSTRAINT generator_outcomes_outcome_check
  CHECK (outcome IN ('shipped', 'failed', 'refused', 'merged', 'rejected', 'infra', 'impact-positive', 'impact-negative', 'impact-neutral'));
