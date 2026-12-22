"""Real-Postgres check: an unchanged finding keeps its row (and so its recommendation); a changed one is replaced."""
from datetime import date

import pytest
from sqlalchemy import select

from app.config import settings
from app.db.models import Client, Insight, MetricCatalog
from app.db.session import SessionLocal
from app.insights.engine import _replace_insight

LOCAL_SCRATCH = "127.0.0.1:55432/analyst_stage1_test"
pytestmark = [
    pytest.mark.skipif(LOCAL_SCRATCH not in settings.database_url, reason="opt-in: needs the local scratch analyst database"),
    pytest.mark.asyncio(loop_scope="module"),
]


async def test_unchanged_finding_keeps_its_id_and_a_changed_one_gets_a_new_id():
    async with SessionLocal() as session:
        session.add(Client(id=990002, name="replace probe", mcp_token_ciphertext=b"x", mcp_token_prefix="x"))  # rolled back below
        session.add(MetricCatalog(metric_key="replace_probe", display_name="p", category="p", source="gsc", unit="count", cadence="daily", aggregation_strategy="sum"))
        await session.flush()

        async def run(value):
            await _replace_insight(session, client_id=990002, metric_key="replace_probe", dimension_type="site", dimension_value="__site__",
                                   period_start=date(2026, 1, 1), insight_type="anomaly", severity="low", evidence={"value": value, "other": [1.5]})
            await session.flush()
            return (await session.execute(select(Insight.id).where(Insight.client_id == 990002))).scalars().all()

        first = await run(1.0)
        assert await run(1.0) == first
        changed = await run(2.0)
        assert len(changed) == 1 and changed != first
        await session.rollback()
