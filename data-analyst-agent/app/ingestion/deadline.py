"""A deadline for a scheduled job.

The nightly jobs run with max_instances=1. A job that never finishes (a stage waiting for ever on a call that never answers) therefore
blocks EVERY later night until the container restarts: on 2026-11-26 the 'investigating' stage was left 'running', no pass was
recorded for the next five nights, and the Node app's findings gate (agents/lib/analyst-findings-gate.js, 36 hours) then refused every
project's findings. A deadline turns "never finishes" into "failed, recorded, and tomorrow runs".
"""
import asyncio
import logging

logger = logging.getLogger(__name__)


class DeadlineExceeded(Exception):
    """The job did not finish within its deadline and was cancelled."""


async def run_with_deadline(coro, seconds: float, label: str):
    """Await `coro`; if it takes longer than `seconds`, cancel it and raise DeadlineExceeded. A non-positive `seconds` means no deadline."""
    if not seconds or seconds <= 0:
        return await coro
    try:
        return await asyncio.wait_for(coro, timeout=seconds)
    except asyncio.TimeoutError as exc:
        logger.error("%s did not finish within %s seconds and was cancelled, so the next scheduled run is not blocked", label, int(seconds))
        raise DeadlineExceeded(f"{label} exceeded its {int(seconds)}-second deadline") from exc
