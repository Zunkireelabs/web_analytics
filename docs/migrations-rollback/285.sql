-- ROLLBACK for 285. Not run by the migration runner (it lives outside server/migrations on purpose). Run by hand, with approval, after a backup.
-- 285: drops design_baselines.components, the verified native component exemplars (FAQ accordion, cards, table, CTA ...) of every template.
-- Consequence: the data is lost and is rebuilt only by the next template capture (design_baselines are re-captured every 30 days or on demand).
-- Until then component-reference generation finds no native exemplar, so it falls back to the client's standard generation or refuses; protection thresholds are unchanged.
-- Roll the code back first: code that reads `components` fails on the missing column. Token/pattern data in the same rows is untouched.
ALTER TABLE design_baselines DROP COLUMN IF EXISTS components;
