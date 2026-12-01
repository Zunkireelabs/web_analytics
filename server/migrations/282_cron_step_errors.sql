-- A scheduled step that crashes is written to the production log only (server/cron.js), so nothing could notice it: on 2026-12-01 the worker day's keyword schedule failed with
-- "Unexpected token 'export'" (a file that did not parse) and the only trace was one log line. Every crashed step is now counted here, one row per step and error shape, so the
-- self-repair step (lib/self-repair) can raise a finding for it. Bounded: a repeat updates its row (count, last_seen), it never adds one.
-- Additive and idempotent. No data statements.
CREATE TABLE IF NOT EXISTS cron_step_errors (
  step       TEXT        NOT NULL,
  shape      TEXT        NOT NULL,
  message    TEXT        NOT NULL,
  count      INTEGER     NOT NULL DEFAULT 1,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (step, shape)
);
