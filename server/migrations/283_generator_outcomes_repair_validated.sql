-- SRANK-49. Migration number 283 is NOT yet claimed in Plane (the plane tools were unavailable when this was drafted); claim it in the SRANK-49 ticket before this is applied.
-- Adds one outcome value, 'repair-validated': written when a generator that was demoted has been repaired (a code-repair PR for it landed) AND real attempts after the repair
-- succeeded (generator-learning.js restoreGeneratorIfValidated). From then on the failures and rejections recorded BEFORE that row no longer count toward the generator's demotion;
-- anything it does wrong afterwards counts as usual. The row itself is neither a success nor a failure in the ratio.
-- Additive and idempotent (DROP-then-ADD, like 117 and 140). No data statements. Rollback: docs/migrations-rollback/283-284.sql.
ALTER TABLE generator_outcomes DROP CONSTRAINT IF EXISTS generator_outcomes_outcome_check;

ALTER TABLE generator_outcomes ADD CONSTRAINT generator_outcomes_outcome_check
  CHECK (outcome IN ('shipped', 'failed', 'refused', 'merged', 'rejected', 'infra',
                     'impact-positive', 'impact-negative', 'impact-neutral', 'repair-validated'));
