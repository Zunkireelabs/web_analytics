-- SRANK-49. Migration number 284 is NOT yet claimed in Plane (see 283); claim it before this is applied.
-- Per-issue RECOVERY HISTORY. One row per case of "something failed or was blocked, and the system tried to repair it": the original failure, the root cause, what was investigated,
-- what repair was made, which files it touched, how it was validated, how many times the original item was retried, and how it ended (or exactly what a person must do).
-- The step list is append-only inside `steps`; the columns hold the current summary so the dashboard and the next pass can read a case without replaying it.
-- Additive and idempotent. No data statements. Rollback: docs/migrations-rollback/283-284.sql.
CREATE TABLE IF NOT EXISTS recovery_cases (
  id                    SERIAL PRIMARY KEY,
  site_id               INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  kind                  TEXT NOT NULL CHECK (kind IN ('generator','missing-mapping','stale-mapping','template','repeat-failure','other')),
  recommendation_id     INTEGER,
  generator_id          TEXT,
  page                  TEXT,
  original_failure      TEXT NOT NULL,
  root_cause            TEXT,
  steps                 JSONB NOT NULL DEFAULT '[]',   -- [{at, step: 'investigate'|'repair'|'validate'|'retry'|'note', detail, ok}]
  affected_files        TEXT[] NOT NULL DEFAULT '{}',
  validation            JSONB,                         -- {passed, checks:[{name, ok, detail}]}
  retries               INTEGER NOT NULL DEFAULT 0,
  status                TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','repaired','validated','retried','resolved','needs-intervention','abandoned')),
  final_outcome         TEXT,
  required_intervention TEXT,
  opened_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at             TIMESTAMPTZ
);

-- At most one OPEN case per issue: a repeat failure adds to the open case instead of starting a second one.
CREATE UNIQUE INDEX IF NOT EXISTS recovery_cases_one_open
  ON recovery_cases (site_id, kind, COALESCE(recommendation_id, 0), COALESCE(generator_id, ''), COALESCE(page, ''))
  WHERE closed_at IS NULL;
CREATE INDEX IF NOT EXISTS recovery_cases_site_recent ON recovery_cases (site_id, updated_at DESC);
