import asyncio
import time
from datetime import date, timedelta

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.collectors.registry import get_enabled_collectors
from app.config import settings
from app.db.models import Client, IngestionRun, MetricObservation
from app.db.session import SessionLocal
from app.mcp_client.client import McpAuthError, McpToolError, NoMcpTokenError
from app.mcp_client.datasource import DataSource
from app.mcp_client.token import build_mcp_client


async def run_nightly(today: date | None = None) -> None:
    today = today or date.today()
    window_start = today - timedelta(days=settings.ingest_lookback_days)

    async with SessionLocal() as session:
        clients = (
            await session.execute(select(Client).where(Client.status == "active"))
        ).scalars().all()
        collectors = await get_enabled_collectors(session)

    await _run_clients(clients, collectors, window_start, today)


async def _run_clients(clients, collectors, window_start: date, today: date) -> None:
    """Clients run side by side (each has its own Google quota), a client's collectors one after another. Run back to back the night took
    4-5 hours against a 90-minute deadline, so every night was cancelled part-way and later clients lost their data.
    `_run_one` records its own failure and never raises, so one client cannot stop another."""
    gate = asyncio.Semaphore(max(1, settings.ingest_client_concurrency))

    async def one_client(client) -> None:
        async with gate:
            for collector in collectors:
                try:
                    await _run_one(client, collector, window_start, today)
                except Exception as exc:  # noqa: BLE001 — _run_one records its own failures; this is only its last step (the ingestion_runs insert)
                    # failing. Without this, that one failure escaped through gather() and ended the whole night for every other client.
                    print(f"[run_nightly] could not finish collector {collector.collector_id} for client {client.id}: {_describe(exc)}", flush=True)

    await asyncio.gather(*(one_client(c) for c in clients))


def _describe(exc: BaseException) -> str:
    """Never returns an empty string.

    `str(exc)` alone hid a twelve-day production outage. Every MCP-backed
    collector failed nightly from 2026-08-23 onward because the standalone
    MCP server (mcp-server/index.js, port 3003) was not running, and httpx's
    connect/timeout exceptions carry an EMPTY message — so `str(e)` wrote
    `error = ''` into ingestion_runs on all eleven of them. The rows said
    'error' with nothing beside it, `metric_observations` silently stopped at
    2026-08-21, and the forecast/anomaly/insight engines downstream kept
    running and kept publishing confident output computed from data that had
    stopped moving. The anomaly detector looked broken; its input was dead.

    Falling back to the exception's type name guarantees a failure always
    names itself, which is the difference between a bad night and a fortnight
    of nobody noticing.
    """
    if isinstance(exc, NoMcpTokenError):
        # Already starts with its reason code ("no_mcp_token: ..."), which is what a reader and a query look for.
        return str(exc).strip()
    message = str(exc).strip()
    if message:
        return f"{type(exc).__name__}: {message}"
    # httpx.ConnectError / ConnectTimeout / ReadTimeout land here.
    cause = exc.__cause__ or exc.__context__
    if cause is not None and str(cause).strip():
        return f"{type(exc).__name__} (via {type(cause).__name__}: {str(cause).strip()})"
    return f"{type(exc).__name__} (no message)"


async def _run_one(client: Client, collector, window_start: date, window_end: date) -> None:
    """Isolated per (client, collector) — one failure never blocks any other
    client or collector. Errors are recorded, never raised further."""
    started = time.monotonic()
    status, error = "ok", None
    source = None
    fallback_notes: list[str] = []

    try:
        async with SessionLocal() as session:
            # MCP stays the preferred source; DataSource only reaches for the
            # shared database when MCP is unreachable or rejects the token AND
            # the tool has a real Node-side table behind it. Passing the same
            # session the collector writes through means the fallback reads
            # inside the collector's own transaction.
            mcp = None
            if collector.requires_mcp:
                # Never an McpClient from the "(none)" placeholder: a project without a token runs database-only, and a
                # collector with no database equivalent records no_mcp_token (see app/mcp_client/token.py).
                mcp_client, mcp_reason = build_mcp_client(client)
                mcp = DataSource(client_id=client.id, session=session, mcp=mcp_client, mcp_reason=mcp_reason)
            observations = await collector.collect(
                session=session, client=client, mcp=mcp,
                window_start=window_start, window_end=window_end,
            )
            if mcp is not None:
                source = mcp.provenance
                fallback_notes = mcp.fallback_reasons
            if collector.writes_own_storage:
                # Already persisted directly within collect() using the
                # passed session — an empty return here is expected, not a
                # failure signal (the collector would have raised on a real
                # MCP failure).
                status = "ok"
            elif not observations:
                status = "insufficient-data"
            else:
                await _upsert_observations(session, client.id, observations)
            await session.commit()
    except McpAuthError as e:
        status, error = "insufficient-data", _describe(e)
    except McpToolError as e:
        status, error = "error", _describe(e)
    except Exception as e:  # noqa: BLE001 — deliberately broad: this must never propagate
        status, error = "error", _describe(e)

    if status == "error":
        # Loud on the way out as well as recorded. A collector that fails
        # every night for twelve days (see _describe) produced no log line
        # anyone was reading and no alert — the only trace was a row in
        # ingestion_runs nobody queries.
        print(f"[run_nightly] collector {collector.collector_id} FAILED for client {client.id}: {error}", flush=True)

    if fallback_notes:
        # A degraded-but-working night must be as visible as a failing one.
        # The row records it too (source), but this is what a human tailing
        # logs actually sees.
        print(
            f"[run_nightly] collector {collector.collector_id} for client {client.id} "
            f"fell back to the database: {'; '.join(fallback_notes)}",
            flush=True,
        )

    took_ms = int((time.monotonic() - started) * 1000)
    async with SessionLocal() as session:
        session.add(IngestionRun(
            client_id=client.id, collector_id=collector.collector_id,
            run_date=window_end, status=status, error=error, took_ms=took_ms,
            source=source,
        ))
        await session.commit()


# 5 bound values per row plus client_id: well under Postgres' 32767-parameter limit.
_UPSERT_BATCH = 1000
_OBSERVATION_KEY = ["client_id", "metric_key", "dimension_type", "dimension_value", "period_start"]


async def _upsert_observations(session: AsyncSession, client_id: int, observations: list) -> None:
    """Multi-row upserts: at one round trip per row (185 ms in production) a 2,800-row collector took 8 minutes and the night hit its
    90-minute deadline. De-duplicated first (last wins): one statement may not update the same row twice."""
    rows = {
        (o.metric_key, o.dimension_type, o.dimension_value, o.period_start): {
            "client_id": client_id, "metric_key": o.metric_key, "dimension_type": o.dimension_type,
            "dimension_value": o.dimension_value, "period_start": o.period_start, "value": o.value,
        }
        for o in observations
    }
    values = list(rows.values())
    for i in range(0, len(values), _UPSERT_BATCH):
        stmt = pg_insert(MetricObservation).values(values[i:i + _UPSERT_BATCH])
        await session.execute(stmt.on_conflict_do_update(index_elements=_OBSERVATION_KEY, set_={"value": stmt.excluded.value}))


if __name__ == "__main__":
    asyncio.run(run_nightly())
