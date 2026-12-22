from datetime import date
from types import SimpleNamespace

import pytest

from app.insights.engine import latest_period_rows
from app.intelligence import root_cause


def _row(dim, period_type, end, pct):
    return SimpleNamespace(metric_key="gsc_clicks", dimension_type="country", dimension_value=dim,
                           period_type=period_type, period_end=end, pct_change=pct)


def test_only_each_series_newest_period_raises_a_trend_shift():
    rows = [_row("np", "wow", date(2026, 12, 18), 40), _row("np", "wow", date(2026, 12, 20), 30),
            _row("np", "mom", date(2026, 12, 19), 25), _row("uk", "wow", date(2026, 12, 1), 90)]
    kept = {(r.dimension_value, r.period_type): r.period_end for r in latest_period_rows(rows)}
    # uk's last wow row is from an older week: a series that stopped reporting is not re-raised every night
    assert kept == {("np", "wow"): date(2026, 12, 20), ("np", "mom"): date(2026, 12, 19)}


@pytest.mark.asyncio
async def test_page_query_movers_are_read_once_per_client(monkeypatch):
    calls = []

    async def movers(session, client_id, dim_type):
        calls.append(dim_type)
        return {"rows": [{"dimension_value": "/a", "clicks": 5, "prior_clicks": 10, "clicks_change": -5}]}

    monkeypatch.setattr(root_cause, "get_page_query_top_movers_data", movers)
    session = SimpleNamespace(add=lambda node: None)
    cache: dict = {}
    for run_id in range(3):
        assert await root_cause._add_page_query_leaf(session, 1, run_id, 0, cache)
    assert calls == ["page", "query"]
