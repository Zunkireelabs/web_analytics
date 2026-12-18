-- ROLLBACK for 286. Not run by the migration runner (it lives outside server/migrations on purpose). Run by hand, with approval, after a backup.
-- 286: drops email_deliveries (the retry ledger of report/alert emails) and ingest_source_runs (the per-day ingest outcome).
-- Consequence: failed emails already waiting for a retry are forgotten, and per-day ingest outcomes are lost. The data tables, notifications and
-- daily_reports are untouched, so no report or metric is lost.
-- Roll the code back first (or leave it): it logs once and carries on when either table is missing.
DROP TABLE IF EXISTS email_deliveries;
DROP TABLE IF EXISTS ingest_source_runs;
