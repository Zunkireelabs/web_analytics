-- AI usage ledger: one row per AI call, with the project it was for, so usage can be seen and limited per project.
--
-- Recorded from the day this ships; nothing is backfilled (older calls were never measured per project).
-- provider: 'claude-worker' (the Claude Code worker on the laptop), 'openai', 'anthropic', 'perplexity'.
-- source:   'api' (a normal call), 'stream' (the streamed chat), 'probe' (an AI-visibility probe), 'worker'.
-- Tokens are what the provider reported for the call. cost_usd is an ESTIMATE from the price table in llm.js (cost_basis 'estimated'), or the figure
-- Claude Code itself printed for a worker call (cost_basis 'reported': a notional figure, the plan is flat-rate). An unknown model stores NULL, never a guess.
-- site_id is NULL for platform-level calls that belong to no project; a deleted project keeps its rows (SET NULL) so history stays intact.
--
-- Additive and idempotent, like every file here; no data statements.
CREATE TABLE IF NOT EXISTS llm_usage (
  id                    BIGSERIAL     PRIMARY KEY,
  site_id               INTEGER       REFERENCES sites(id) ON DELETE SET NULL,
  provider              TEXT          NOT NULL,
  model                 TEXT,
  source                TEXT          NOT NULL DEFAULT 'api',
  generator_id          TEXT,
  task                  TEXT,
  input_tokens          INTEGER       NOT NULL DEFAULT 0,
  output_tokens         INTEGER       NOT NULL DEFAULT 0,
  cache_read_tokens     INTEGER       NOT NULL DEFAULT 0,
  cache_creation_tokens INTEGER       NOT NULL DEFAULT 0,
  cost_usd              NUMERIC(12,6) CHECK (cost_usd IS NULL OR cost_usd >= 0),
  cost_basis            TEXT,
  fallback              BOOLEAN       NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ   NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS llm_usage_site_month_idx ON llm_usage (site_id, provider, created_at DESC);
CREATE INDEX IF NOT EXISTS llm_usage_created_idx ON llm_usage (created_at DESC);

-- Same state as every other table in this schema (see 225): RLS on, no policies; the app connects as a role that bypasses it.
ALTER TABLE llm_usage ENABLE ROW LEVEL SECURITY;
