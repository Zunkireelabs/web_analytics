"""The newest finding wins, an approved investigation's "before" is frozen, and nothing unchanged looks updated."""
import asyncio
from datetime import date, datetime, timedelta, timezone
from types import SimpleNamespace as NS
from unittest.mock import patch

import pytest

from app.db.models import Insight
from app.investigations import engine

OLD = datetime(2026, 1, 1, tzinfo=timezone.utc)


def _run(status, evidence):
    insights = {
        i: NS(id=i, metric_key="gsc_clicks", dimension_type="page", dimension_value="u", insight_type="trend_shift",
              period_start=date(2026, 12, i), severity="low", evidence={"current_value": i})
        for i in (1, 2)
    }
    inv = NS(id=9, status=status, updated_at=OLD, severity="low", priority="low", summary="t", root_cause_text=None,
             forecast_outlook=None, confidence=None, source_insight_id=2, evidence=evidence,
             affected_metrics=[{"metric_key": "gsc_clicks", "dimension_type": "page", "dimension_value": "u"}])
    # newest first, so row order alone would let the older one win
    recs = [NS(id=i, insight_id=i, investigation_id=9, priority="low", recommendation_text="t", root_cause_text=None, status="new") for i in (2, 1)]

    class Session:
        calls = 0

        async def execute(self, _):
            self.calls += 1
            first = self.calls == 1
            found = inv if self.calls == 2 else None
            return NS(scalars=lambda: NS(all=lambda: recs if first else []), scalar_one_or_none=lambda: found)

        async def get(self, model, key):
            return insights[key] if model is Insight else inv

    asyncio.run(engine._sync_investigations(Session(), 1))
    return inv


def test_newest_finding_wins():
    inv = _run("recommendation_generated", {"current_value": 0})
    assert inv.evidence == {"current_value": 2} and inv.updated_at > OLD


def test_unchanged_is_not_marked_updated():
    assert _run("recommendation_generated", {"current_value": 2}).updated_at == OLD


def test_approved_is_frozen():
    inv = _run("approved", {"current_value": 0})
    assert inv.evidence == {"current_value": 0} and inv.updated_at == OLD


@pytest.mark.parametrize("status,other_reports,expected", [
    ("recommendation_generated", True, "archived"),
    ("recommendation_generated", False, "recommendation_generated"),  # no newer data: silence proves nothing
    ("approved", True, "approved"),
])
def test_a_problem_that_stopped_is_archived(status, other_reports, expected):
    old, now = date.today() - timedelta(days=40), date.today()
    days = {1: old, 2: now if other_reports else old}
    insights = {i: NS(id=i, metric_key="gsc_clicks", dimension_type="page", dimension_value=f"u{i}", insight_type="trend_shift",
                      period_start=d, severity="low", evidence={}) for i, d in days.items()}
    recs = [NS(id=i, insight_id=i, investigation_id=i, priority="low", recommendation_text="t", root_cause_text=None, status="new") for i in (1, 2)]
    invs = {i: NS(id=i, status=status, updated_at=OLD) for i in (1, 2)}
    queue = [recs]

    class Session:
        async def execute(self, _):
            found = queue.pop() if queue else None
            return NS(scalars=lambda: NS(all=lambda: found), scalar_one_or_none=lambda: None)

        async def get(self, model, key):
            return insights[key] if model is Insight else invs[key]

        def add(self, _):
            pass

    async def upsert(session, *, client_id, insight, rec):
        return invs[rec.id]

    with patch.object(engine, "_upsert_investigation", upsert):
        asyncio.run(engine._sync_investigations(Session(), 1))
    assert invs[1].status == expected and invs[2].status == status
