"""Leftover daily-model forecast_risk insights (generated long ago, never refreshed) stay in the table but are never pushed; fresh
ones and every other insight type are unaffected. Real Postgres, real `_active_alerts`. Opt-in and local-only like tests/analysis/test_ledger_db.py."""
from datetime import date, datetime, timedelta, timezone

import pytest
import pytest_asyncio
from sqlalchemy import delete, select

from app.config import settings

LOCAL_SCRATCH = "127.0.0.1:55432/analyst_stage1_test"
pytestmark = [
    pytest.mark.skipif(LOCAL_SCRATCH not in settings.database_url, reason="opt-in: needs the local scratch analyst database"),
    pytest.mark.asyncio(loop_scope="module"),
]

from app.alerts.deliver import _active_alerts  # noqa: E402
from app.db.models import Client, Insight, MetricCatalog  # noqa: E402
from app.db.session import SessionLocal  # noqa: E402
from app.security.secrets import encrypt_token  # noqa: E402

CID = 990002


@pytest_asyncio.fixture(autouse=True, loop_scope="module")
async def _clean():
    async def wipe():
        async with SessionLocal() as s:
            await s.execute(delete(Client).where(Client.id == CID))
            await s.commit()
    await wipe()
    yield
    await wipe()


async def test_only_fresh_forecast_risk_is_delivered_and_old_rows_are_kept():
    now = datetime.now(timezone.utc)
    async with SessionLocal() as s:
        metric = (await s.execute(select(MetricCatalog.metric_key).limit(1))).scalar_one()
        s.add(Client(id=CID, name="alerts-itest", status="active", timezone="UTC", mcp_token_ciphertext=encrypt_token(""),
                     mcp_token_prefix="(none)", mcp_permission_level="read_only"))
        await s.flush()
        for i, (age_days, kind) in enumerate([(100, "forecast_risk"), (30, "forecast_risk"), (1, "forecast_risk"), (100, "anomaly")]):
            s.add(Insight(client_id=CID, metric_key=metric, period_start=date(2026, 1, 1) + timedelta(days=i), insight_type=kind,
                          severity="high", evidence={"pct_projected_change": -30, "predicted_date": "2026-12-20", "model": "daily"},
                          generated_at=now - timedelta(days=age_days)))
        await s.commit()
    async with SessionLocal() as s:
        alerts = await _active_alerts(s, CID)
        kept = (await s.execute(select(Insight).where(Insight.client_id == CID))).scalars().all()
    assert len(alerts) == 1                       # the 1-day-old forecast_risk only; the anomaly was never an alert type
    assert len(kept) == 4                          # nothing deleted


async def test_page_decline_prediction_reaches_a_client_only_once_its_band_is_calibrated(monkeypatch):
    from app.db.models import PredictedIssue
    monkeypatch.setattr(settings, "predictions_enabled", True)
    async with SessionLocal() as s:
        s.add(Client(id=CID, name="alerts-itest", status="active", timezone="UTC", mcp_token_ciphertext=encrypt_token(""),
                     mcp_token_prefix="(none)", mcp_permission_level="read_only"))
        await s.flush()
        s.add(Insight(client_id=CID, metric_key="gsc_clicks", dimension_type="page", dimension_value="https://x.test/a",
                      period_start=date(2026, 12, 21), insight_type="forecast_risk", severity="high",
                      evidence={"source": "predict", "likelihood": 0.65, "pct_projected_change": -20.0, "decline_threshold_pct": 20.0,
                                "predicted_date": "2026-12-21", "model": "baseline"}))
        await s.commit()
    async with SessionLocal() as s:
        assert await _active_alerts(s, CID) == []   # no resolved outcomes yet: an uncalibrated guess is never pushed

        for n in range(10):   # 10 resolved in the 0.6-0.7 band, 7 came true
            s.add(PredictedIssue(client_id=CID, kind="page_decline", page=f"/p{n}", target_week=date(2026, 11, 2), likelihood=0.62,
                                 reason="t", model="baseline", outcome="happened" if n < 7 else "did_not_happen"))
        await s.commit()
        alerts = await _active_alerts(s, CID)
    assert len(alerts) == 1
    assert "at least 20% below" in alerts[0]["body"] and "70% of the time" in alerts[0]["body"] and "projected" not in alerts[0]["body"]
