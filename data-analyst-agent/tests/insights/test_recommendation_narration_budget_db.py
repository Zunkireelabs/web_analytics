"""The nightly recommendation stage narrates at most NARRATIONS_PER_CLIENT_RUN insights per client, commits each one, and creates nothing
for leftovers of earlier periods: 2026-12-21 it had 17,066 insights to narrate (~45 s each) inside one client transaction. Real Postgres, opt-in like
tests/alerts/test_stale_alerts_db.py."""
from datetime import date

import pytest
import pytest_asyncio
from sqlalchemy import delete, select

from app.config import settings

LOCAL_SCRATCH = "127.0.0.1:55432/analyst_stage1_test"
pytestmark = [
    pytest.mark.skipif(LOCAL_SCRATCH not in settings.database_url, reason="opt-in: needs the local scratch analyst database"),
    pytest.mark.asyncio(loop_scope="module"),
]

from app.db.models import AnalystRecommendations, Client, Insight  # noqa: E402
from app.db.session import SessionLocal  # noqa: E402
from app.insights import recommendations as rec  # noqa: E402
from app.security.secrets import encrypt_token  # noqa: E402

CID = 990003


@pytest_asyncio.fixture(autouse=True, loop_scope="module")
async def _clean():
    async def wipe():
        async with SessionLocal() as s:
            await s.execute(delete(Client).where(Client.id == CID))
            await s.commit()
    await wipe()
    yield
    await wipe()


async def test_only_the_newest_insights_are_narrated_each_night_and_the_rest_wait_as_pending(monkeypatch):
    async with SessionLocal() as s:
        s.add(Client(id=CID, name="narration-itest", status="active", timezone="UTC", mcp_token_ciphertext=encrypt_token(""),
                     mcp_token_prefix="(none)", mcp_permission_level="read_only"))
        await s.flush()
        for n in range(5):
            s.add(Insight(client_id=CID, metric_key="gsc_clicks", dimension_type="site", dimension_value=f"v{n}",
                          period_start=date(2026, 12, 1), insight_type="trend_shift", severity="medium",
                          evidence={"period_type": "wow", "current_value": 5.0, "prior_value": 10.0, "pct_change": -50.0}))
        # a leftover from an earlier period of the same kind gets no recommendation at all
        s.add(Insight(client_id=CID, metric_key="gsc_clicks", dimension_type="site", dimension_value="old",
                      period_start=date(2026, 11, 1), insight_type="trend_shift", severity="medium",
                      evidence={"period_type": "wow", "current_value": 5.0, "prior_value": 10.0, "pct_change": -50.0}))
        await s.commit()

    async def only_this_client(session):
        return [c for c in await real_active(session) if c.id == CID]
    real_active = rec.active_clients
    monkeypatch.setattr(rec, "active_clients", only_this_client)
    narrated = []

    async def fake_llm(insight, metric):
        narrated.append(insight.dimension_value)
        return "rc", "tailored", None
    monkeypatch.setattr(rec, "_generate_llm", fake_llm)
    monkeypatch.setattr(rec, "NARRATIONS_PER_CLIENT_RUN", 2)

    await rec.run_recommendation_engine()
    assert len(narrated) == 2                                          # within the budget
    async with SessionLocal() as s:
        statuses = sorted(r.narration_status for r in (await s.execute(
            select(AnalystRecommendations).where(AnalystRecommendations.client_id == CID))).scalars())
    assert statuses == ["ok", "ok", "pending", "pending", "pending"]   # every current insight has its template recommendation, the old one none

    first = set(narrated)
    narrated.clear()
    await rec.run_recommendation_engine()                               # the next night carries on with the waiting ones
    assert len(narrated) == 2 and not first & set(narrated)
