"""The impression-fall predictor emits nothing until its own backtest beats the simple baselines."""
import numpy as np
import pandas as pd

from app.predict import impressions


def _frame(values, position=8.0):
    idx = pd.date_range("2026-06-01", periods=len(values), freq="W-MON")
    return pd.DataFrame({"impressions": values, "position": position, "clicks": 0.0}, index=idx)


def _data(series):
    return [e for s in series for e in impressions.examples(_frame(s))]


def test_random_noise_never_opens_the_gate():
    rng = np.random.RandomState(1)
    r = impressions.backtest(_data([rng.poisson(200, 24).astype(float) * rng.uniform(0.6, 1.4, 24) for _ in range(40)]))
    assert r["rows"] > 100 and r["champion"] is None


def _slip_then_fall(i):
    """Google position slips one week, impressions drop the next: something last week's impressions alone cannot show."""
    rng = np.random.RandomState(i)
    imp, pos = rng.normal(500, 10, 24), np.full(24, 8.0)
    for t in range(7 + i % 4, 23, 5):
        pos[t], imp[t + 1] = 14.0, 250.0
    return _frame(imp, pos)


def test_a_predictor_that_beats_the_baselines_on_past_weeks_opens_the_gate():
    r = impressions.backtest([e for i in range(60) for e in impressions.examples(_slip_then_fall(i))])
    assert r["champion"] == "logistic" and r["precision"] > r["bar"] >= r["base_rate"]


def test_small_pages_and_fading_spikes_are_not_falls():
    assert _data([[10.0] * 20]) == []
    spike = [200.0] * 8 + [900.0] + [200.0] * 3
    assert not any(fell for _, _, fell in _data([spike]))


def test_too_few_past_flags_keeps_the_gate_shut():
    assert impressions.backtest(_data([[500.0] * 9 + [200.0] * 3]))["champion"] is None
