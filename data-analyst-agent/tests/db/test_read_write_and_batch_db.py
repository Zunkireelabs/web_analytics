"""Real-Postgres checks: a connection left read-only by another client of the pooler can still write, and observations save in batches."""
from datetime import date

import pytest
from sqlalchemy import func, select, text

from app.collectors.base import Observation
from app.config import settings
from app.db.models import Client, MetricCatalog, MetricObservation
from app.db.session import SessionLocal
from app.ingestion.run_nightly import _upsert_observations

LOCAL_SCRATCH = "127.0.0.1:55432/analyst_stage1_test"
pytestmark = [
    pytest.mark.skipif(LOCAL_SCRATCH not in settings.database_url, reason="opt-in: needs the local scratch analyst database"),
    pytest.mark.asyncio(loop_scope="module"),
]


async def test_a_read_only_session_default_does_not_block_writes():
    async with SessionLocal() as session:
        await session.execute(text("SET default_transaction_read_only = on"))  # what a stray pooler client leaves behind
        await session.commit()
        await session.execute(text("CREATE TEMP TABLE ro_probe (n int)"))
        await session.execute(text("INSERT INTO ro_probe VALUES (1)"))
        await session.execute(text("SET default_transaction_read_only = off"))
        await session.commit()


async def test_observations_upsert_across_batches_and_last_duplicate_wins():
    async with SessionLocal() as session:
        client_id, metric = 990001, "batch_probe_metric"  # rolled back below
        session.add(Client(id=client_id, name="batch probe", mcp_token_ciphertext=b"x", mcp_token_prefix="x"))
        session.add(MetricCatalog(metric_key=metric, display_name="p", category="p", source="gsc", unit="count", cadence="daily", aggregation_strategy="sum"))
        await session.flush()
        obs = [Observation(metric, date.fromordinal(700000 + i), float(i), dimension_type="t", dimension_value="batch-probe") for i in range(2500)]
        await _upsert_observations(session, client_id, obs + [Observation(metric, date.fromordinal(700000), 99.0, dimension_type="t", dimension_value="batch-probe")])
        mine = MetricObservation.dimension_value == "batch-probe"
        assert await session.scalar(select(func.count()).select_from(MetricObservation).where(mine)) == 2500
        assert await session.scalar(select(MetricObservation.value).where(mine, MetricObservation.period_start == date.fromordinal(700000))) == 99
        await session.rollback()
