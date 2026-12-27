from datetime import date
from types import SimpleNamespace

import numpy as np
import pandas as pd
import pytest

from app.predict.keywords import FLAG_AT, backtest, examples, grew, task_gate
from app.predict.run import _resolve_keywords


def _data(hit_if_flagged: float, n=40):
    flagged = [("2026-11-02", 0.8, False, int(i < n * hit_if_flagged)) for i in range(n)]
    others = [("2026-11-02", 0.3, i % 2 == 0, int(i < 10)) for i in range(100)]
    return flagged + others


def test_the_gate_opens_only_when_flags_beat_the_naive_guesses():
    assert backtest(_data(0.9))["champion"] == "hand_score"
    assert backtest(_data(0.15))["champion"] is None
    assert backtest(_data(0.9, n=5))["champion"] is None          # too few past flags measure nothing
    assert backtest([])["champion"] is None


def test_a_poor_live_record_stops_the_client():
    good = backtest(_data(0.9))
    assert task_gate(good, [])[0]
    assert not task_gate(good, [(0.8, False)] * 20)[0]
    assert task_gate(good, [(0.3, False)] * 20)[0]                # unflagged predictions are not what becomes a task
    assert not task_gate(None, [])[0] and 0.8 >= FLAG_AT


def test_grew_needs_a_better_position_without_losing_demand():
    pos, imp = np.array([12.0, 12.0]), np.array([100.0, 100.0])
    assert grew(pos, imp, 10.5, 100)
    assert not grew(pos, imp, 11.5, 100)
    assert not grew(pos, imp, 9.0, 40)


def test_examples_use_only_the_weeks_before():
    idx = pd.date_range("2026-09-07", periods=7, freq="W-MON")
    f = pd.DataFrame({"clicks": 2.0, "impressions": [300, 320, 340, 380, 420, 460, 500.0], "position": [14, 13.5, 13, 12, 11, 10, 8.0]}, index=idx)
    out = examples(f)
    assert [e[0] for e in out] == ["2026-10-05", "2026-10-12", "2026-10-19"] and out[-1][3] == 1


@pytest.mark.asyncio
async def test_past_predictions_are_scored_once_their_week_has_landed():
    idx = pd.date_range("2026-10-05", periods=4, freq="W-MON")          # data up to the week of 26 Oct
    frame = pd.DataFrame({"clicks": 1.0, "impressions": 100.0, "position": [12, 12, 12, 9.0]}, index=idx)
    rows = [SimpleNamespace(keyword=k, target_week=w, outcome=None)
            for k, w in (("up", date(2026, 10, 26)), ("gone", date(2026, 10, 19)), ("fresh-gap", date(2026, 10, 26)))]

    class _Session:
        async def execute(self, _q):
            return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: rows))

    await _resolve_keywords(_Session(), 1, date(2026, 11, 2), {"up": frame})
    assert [r.outcome for r in rows] == ["happened", "did_not_happen", None]
