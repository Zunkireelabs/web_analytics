from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str
    token_encryption_key: str
    mcp_base_url: str
    admin_api_key: str
    openai_api_key: str

    # Public path prefix this service is reverse-proxied under (e.g.
    # "/data-agent" — see the main Node app's server/routes/data-agent.js).
    # Empty by default so running uvicorn directly for local dev, with no
    # proxy in front, still serves /docs and openapi.json at the root as
    # expected — only set this in the deployed .env, matching the proxy path.
    root_path: str = ""

    ingest_lookback_days: int = 400
    z_score_threshold: float = 3.0
    iqr_multiplier: float = 1.5
    forecast_horizon_days: int = 14
    min_history_days_for_forecast: int = 30
    forecast_horizon_weeks: int = 8
    min_history_weeks_for_forecast: int = 8
    forecast_horizon_months: int = 3
    min_history_months_for_forecast: int = 3

    # In-process nightly ingestion cron (app/ingestion/scheduler.py) — mirrors
    # the main Node app's in-process node-cron pattern (server/cron.js), no
    # separate worker/queue container. Runs after the Node app's own ~01:30 UTC
    # (07:00 Asia/Kolkata) daily GSC/GA4 pull so this service's MCP calls see
    # fresh upstream data rather than racing it.
    ingest_schedule_enabled: bool = True
    ingest_schedule_hour_utc: int = 3

    # In-process analysis cron (app/ingestion/scheduler.py) — stats, anomalies,
    # forecasts, insights and recommendations. Previously this ran ONLY via a
    # host-level crontab line, so on any machine where nobody added that line
    # by hand no forecast or forecast_risk insight was ever generated and the
    # Analyst dashboard's early-warning list was empty by construction.
    # Scheduling it in-process, next to ingestion above, makes it deploy with
    # the container instead of depending on undocumented host state.
    #
    # These defaults are True, and that is a trap worth knowing about: staging
    # DOES install that crontab (.github/workflows/deploy-staging.yml, 22:00
    # UTC), so inheriting these defaults there meant the entire pipeline ran
    # twice a day from two uncoordinated schedulers. Staging now sets both
    # flags false in its own .env. Any new environment that installs the
    # crontab must do the same — see scheduler.py's docstring.
    #
    # Runs an hour after ingestion so that day's observations are already
    # written — the forecast models read what run_nightly() just collected.
    analysis_schedule_enabled: bool = True
    analysis_schedule_hour_utc: int = 4

    # Recovery of an analysis pass a deploy or crash interrupted (app/analysis/ledger.py). At start-up the scheduler closes the
    # rows its previous process left "running" as interrupted, and, if that pass has no completed findings marker, is recent
    # enough and has attempts left, runs only its unfinished stages once, shortly after start. It never adds or moves a scheduled
    # time. Set ANALYSIS_RESUME_ON_START=false to turn the resume off (the interrupted rows are still closed and recorded).
    analysis_resume_on_start: bool = True
    analysis_resume_window_hours: int = 20
    analysis_resume_max_attempts: int = 3
    analysis_resume_delay_seconds: int = 120

    # Next-week predictions (app/predict/run.py::run_predictions: page-decline, keyword growth, weekly forecast). OFF until their client-facing
    # label and gating are shipped and tested (Phase 0.5) and the owner approves turning them on: set PREDICTIONS_ENABLED=true to enable.
    # Off, the pass skips them, the read routes return nothing, and no prediction-sourced alert is delivered. The pooled model still trains.
    predictions_enabled: bool = False

    # A deadline for each nightly job (app/ingestion/deadline.py). The jobs run with max_instances=1, so a job that never finishes blocks every later night until the
    # container restarts (2026-11-26: five nights lost). 0 turns a deadline off. Analysis starts at 22:00 UTC and the Node app wants its findings by the morning.
    analysis_pass_timeout_seconds: int = 5 * 3600
    ingest_job_timeout_seconds: int = 90 * 60
    # How many clients ingest at once. Measured 2026-12-07..12: one client's collectors take 0.7-1.2 hours, all six in sequence 4-5 hours.
    ingest_client_concurrency: int = 6
    # Per-statement database timeout (app/db/session.py). The heaviest analysis queries are well under this. 0 turns it off.
    db_command_timeout_seconds: int = 600


settings = Settings()
