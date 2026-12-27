import logging
from datetime import date, datetime, timedelta, timezone

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger
from apscheduler.triggers.date import DateTrigger

from app.analysis.ledger import SCHEDULER, find_resumable_pass, recover_interrupted_runs
from app.analysis.pass_runner import PassIncomplete
from app.analysis.run_pass import run_analysis_pass
from app.config import settings
from app.ingestion.deadline import DeadlineExceeded, run_with_deadline
from app.ingestion.run_nightly import run_nightly
from app.activity.log import run_in_progress
from app.insights.recommendations import run_recommendation_engine
from app.investigations.reasoning import run_investigation_reasoning
from app.llm import worker_queue

logger = logging.getLogger(__name__)

_scheduler: AsyncIOScheduler | None = None
_wording_done_on: date | None = None  # per process: after a restart it runs once more, which only continues the backlog


def start_scheduler() -> None:
    """Starts the in-process nightly crons. Without this, run_nightly() only
    ever runs when someone execs it manually inside the container — there was
    previously no scheduled trigger anywhere (no cron container, no GitHub
    Action, nothing in main.py).

    Two jobs, because ingestion and analysis were previously scheduled by two
    different mechanisms: ingestion here, analysis only via a host-level
    crontab line. Both now deploy with the container. Either job can be
    disabled independently via settings if one needs to be run by hand during
    an incident.

    THAT CRONTAB LINE IS REAL AND IS INSTALLED. An earlier version of this
    docstring said "nothing in this repo installs" it; that was true when
    written and is no longer. .github/workflows/deploy-staging.yml installs it
    on every staging deploy, at 22:00 UTC, running the wider
    scripts/run_nightly_pipeline (which also sends alerts and briefings that
    app/analysis/run_pass.py deliberately excludes).

    So on staging these two mechanisms overlapped and the whole pipeline ran
    twice a day, uncoordinated. Staging now sets INGEST_SCHEDULE_ENABLED and
    ANALYSIS_SCHEDULE_ENABLED to false so the crontab is the single
    authoritative path there; production installs no crontab and runs this
    scheduler instead. Exactly one of the two is live in any environment —
    before changing either, check which one that environment uses, because the
    defaults here are enabled and a new environment inherits them."""
    global _scheduler
    if _scheduler is not None:
        return
    if not settings.ingest_schedule_enabled and not settings.analysis_schedule_enabled:
        return

    _scheduler = AsyncIOScheduler(timezone="UTC")

    if settings.ingest_schedule_enabled:
        _scheduler.add_job(
            _run_ingestion_and_log,
            CronTrigger(hour=settings.ingest_schedule_hour_utc, minute=0),
            id="nightly-ingestion",
            max_instances=1,
            coalesce=True,
            misfire_grace_time=3600,
        )
        logger.info("Nightly ingestion scheduled: daily at %02d:00 UTC", settings.ingest_schedule_hour_utc)

    if settings.analysis_schedule_enabled:
        _scheduler.add_job(
            _run_analysis_and_log,
            CronTrigger(hour=settings.analysis_schedule_hour_utc, minute=0),
            id="nightly-analysis",
            max_instances=1,
            coalesce=True,
            misfire_grace_time=3600,
        )
        logger.info("Nightly analysis scheduled: daily at %02d:00 UTC", settings.analysis_schedule_hour_utc)

        # The night pass runs while the laptop is closed, so its AI wording (causes, summaries) never got written. Hourly at :15 through the worker's
        # day (11:00 to 17:00 Nepal) until one run gets through.
        _scheduler.add_job(
            _write_pending_wording, CronTrigger(hour="5-11", minute=15), id="daytime-wording", max_instances=1, coalesce=True, misfire_grace_time=600,
        )

    _scheduler.start()
    if settings.analysis_schedule_enabled:
        # One-off recovery shortly after start; not a change to any scheduled time.
        _scheduler.add_job(
            _recover_after_start, DateTrigger(run_date=datetime.now(timezone.utc) + timedelta(seconds=settings.analysis_resume_delay_seconds)),
            id="analysis-recover-after-start", max_instances=1,
        )


def stop_scheduler() -> None:
    global _scheduler
    if _scheduler is not None:
        _scheduler.shutdown(wait=False)
        _scheduler = None


async def _run_ingestion_and_log() -> None:
    logger.info("Nightly ingestion run starting")
    try:
        await run_with_deadline(run_nightly(), settings.ingest_job_timeout_seconds, "Nightly ingestion run")
        logger.info("Nightly ingestion run finished")
    except DeadlineExceeded:
        pass  # already logged by run_with_deadline; the next night runs normally
    except Exception:  # noqa: BLE001 — a bad run must never kill the scheduler itself
        logger.exception("Nightly ingestion run failed")


async def _run_analysis_and_log() -> None:
    logger.info("Nightly analysis run starting")
    try:
        await run_with_deadline(run_analysis_pass(owner=SCHEDULER), settings.analysis_pass_timeout_seconds, "Nightly analysis run")
        logger.info("Nightly analysis run finished")
    except DeadlineExceeded:
        # The cancelled pass left its stage rows "running"; close them as interrupted so nothing looks live and the resume logic can see the pass.
        try:
            await recover_interrupted_runs(scheduler_owned_only=True)
        except Exception:  # noqa: BLE001
            logger.exception("closing the rows of the timed-out analysis pass failed")
    except PassIncomplete as exc:
        # Everything is already recorded (stage outcomes, the failed findings marker); this is the log line that agrees with them.
        logger.error("Nightly analysis run did NOT complete: %s", exc)
    except Exception:  # noqa: BLE001 — same rule as ingestion above
        logger.exception("Nightly analysis run failed")


async def _write_pending_wording() -> None:
    """The night pass's AI wording, once a day while the worker is connected. The two stages retry only what is still unwritten, one call at a time
    (one of the worker's lanes) and at most 20 of each per client. Never raises."""
    global _wording_done_on
    today = datetime.now(timezone.utc).date()
    try:
        if _wording_done_on == today or not worker_queue.worker_mode_on() or not await worker_queue.worker_online():
            return
        if await run_in_progress() is not None:
            return  # a pass is writing the same rows; the next hour tries again
        await run_with_deadline(_wording_stages(), 2 * 3600, "Daytime analyst wording")
        if await worker_queue.worker_online():  # it went away half-way: the rest is tried again next hour
            _wording_done_on = today
    except DeadlineExceeded:
        _wording_done_on = today  # two hours of a worker lane is enough for one day
    except Exception:  # noqa: BLE001
        logger.exception("daytime analyst wording failed")


async def _wording_stages() -> None:
    await run_recommendation_engine()
    await run_investigation_reasoning()


async def _recover_after_start() -> None:
    """A deploy replaces this container and kills a pass in progress. Close what the dead process left "running" (recorded as
    interrupted, never completed) and, if allowed, finish the pass's unfinished stages once. Never raises."""
    try:
        await recover_interrupted_runs(scheduler_owned_only=True)
        if not settings.analysis_resume_on_start:
            return
        found = await find_resumable_pass(
            window_hours=settings.analysis_resume_window_hours, max_attempts=settings.analysis_resume_max_attempts,
        )
        if found is None:
            return
        pass_id, attempts = found
        logger.warning("resuming interrupted analysis pass %s (attempt %s of %s): only its unfinished stages run", pass_id, attempts + 1, settings.analysis_resume_max_attempts)
        # Same deadline as the nightly pass: without one, a resumed pass ran 20+ hours (2026-12-20) and overlapped the next night's.
        await run_with_deadline(run_analysis_pass(owner=SCHEDULER, resume_pass_id=pass_id), settings.analysis_pass_timeout_seconds, "Resumed analysis run")
    except DeadlineExceeded:
        try:
            await recover_interrupted_runs(scheduler_owned_only=True)
        except Exception:  # noqa: BLE001
            logger.exception("closing the rows of the timed-out resumed analysis pass failed")
    except PassIncomplete as exc:
        logger.error("Resumed analysis pass did NOT complete: %s", exc)
    except Exception:  # noqa: BLE001
        logger.exception("analysis recovery after start failed")
