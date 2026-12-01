-- The day's batch of changes, held until the 16:00 delivery (owner, 2026-12-01: "commit wait till 4 pm").
-- The autonomous passes stage each client's files for the day's single commit in memory (implementers/lib/github-ops.js), which a restart or a second pass loses,
-- and they pushed that commit at the end of every pass. Before the delivery time the staged files are now saved here instead of pushed; the next pass reloads them,
-- and the 16:00 delivery pushes ONE commit per client from this table (lib/batch-pr-recovery.js flushes it), then deletes the row.
-- Additive and idempotent. No data statements.
CREATE TABLE IF NOT EXISTS batch_staging (
  site_id     INTEGER     NOT NULL,
  branch_name TEXT        NOT NULL,
  files       JSONB       NOT NULL DEFAULT '[]'::jsonb,   -- [{ path, content }]
  entries     JSONB       NOT NULL DEFAULT '[]'::jsonb,   -- the commit-message lines, one per draft
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (site_id, branch_name)
);
