-- PHASE 2 RELIABILITY: a record of every report/alert email (so a failed send is retried, not forgotten) and of every ingest day (so a failed,
-- empty or truncated day is visible, not silent). Additive, idempotent, no data statements; nothing reads either table until the code ships,
-- and the code tolerates the tables being absent (it logs once and carries on).
--
-- email_deliveries: one row per (project, kind, period/dedupe key). `status`: pending -> sent | failed (retried with backoff until
--   `attempts` reaches the cap, then abandoned) | skipped (nothing to send: no recipient, notifications suppressed). `payload` holds the alert
--   events a retry must re-send (the same text already stored in notifications); report emails are re-generated from their own data, so theirs is NULL.
--   No recipient address is stored: it is resolved from the project at send time.
-- ingest_source_runs: one row per (project, source, date): 'ok' | 'empty' (the API answered with nothing) | 'truncated' (the row cap was reached)
--   | 'error'. integration_health holds one row per project, so a per-day state cannot live there.
CREATE TABLE IF NOT EXISTS email_deliveries (
  id            BIGSERIAL PRIMARY KEY,
  site_id       INTEGER REFERENCES sites(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL,
  dedupe_key    TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'sent', 'failed', 'skipped', 'abandoned')),
  skip_reason   TEXT,
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_retry_at TIMESTAMPTZ,
  last_error    TEXT,
  payload       JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at       TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS email_deliveries_uniq ON email_deliveries (COALESCE(site_id, -1), kind, dedupe_key);
CREATE INDEX IF NOT EXISTS email_deliveries_retry ON email_deliveries (next_retry_at) WHERE status = 'failed';

CREATE TABLE IF NOT EXISTS ingest_source_runs (
  site_id    INTEGER NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  source     TEXT NOT NULL,
  date       DATE NOT NULL,
  status     TEXT NOT NULL CHECK (status IN ('ok', 'empty', 'truncated', 'error')),
  row_count  INTEGER,
  row_limit  INTEGER,
  error      TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (site_id, source, date)
);
