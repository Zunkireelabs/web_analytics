-- Per-project AI usage settings, set by a platform admin (the AI usage panel).
--
-- monthly_tokens: the project's monthly allowance in tokens (input + output). NULL = no limit set; the panel then shows usage with no percentage.
-- at_limit:       what should happen when the allowance is reached. Only 'warn' is acted on today (the panel shows it, nothing stops); 'pause-blogs' and
--                 'pause-all' are stored for when enforcement is built, so a choice made now is not lost.
-- reset_at:       "start a fresh count from now". Usage is counted from the later of the month start and this time. Nothing in llm_usage is ever deleted or
--                 changed by a reset: the earlier rows stay, and the project's total for the month still includes them.
--
-- Additive and idempotent, like every file here; no data statements.
CREATE TABLE IF NOT EXISTS llm_usage_limits (
  site_id        INTEGER      PRIMARY KEY REFERENCES sites(id) ON DELETE CASCADE,
  monthly_tokens BIGINT       CHECK (monthly_tokens IS NULL OR monthly_tokens >= 0),
  at_limit       TEXT         NOT NULL DEFAULT 'warn' CHECK (at_limit IN ('warn', 'pause-blogs', 'pause-all')),
  reset_at       TIMESTAMPTZ,
  updated_by     TEXT,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Same state as every other table in this schema (see 225): RLS on, no policies; the app connects as a role that bypasses it.
ALTER TABLE llm_usage_limits ENABLE ROW LEVEL SECURITY;
