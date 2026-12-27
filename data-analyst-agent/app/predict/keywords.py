"""Keywords that can grow: queries sitting just off page one with rising demand.

Gain is an estimate of extra clicks a month if the query reached position 7, using a generic
click-through curve by position (stated as an estimate wherever it is shown); likelihood
comes from the query's own trend, not a promise."""
from __future__ import annotations

import math

import numpy as np
import pandas as pd

from app.predict.calibration import MIN_PER_BAND
from app.predict.impressions import MIN_FLAGS, MIN_PRECISION, TEST_WEEKS, _wilson_low

# Rough average click-through rate by Google position. Generic published-style averages, used only
# to size an *estimate*; never presented as a measured value.
CTR_BY_POS = {1: 0.28, 2: 0.15, 3: 0.10, 4: 0.07, 5: 0.05, 6: 0.04, 7: 0.03, 8: 0.025, 9: 0.02, 10: 0.018,
              12: 0.012, 15: 0.008, 20: 0.004, 30: 0.0015}
TARGET_POSITION = 7
MIN_WEEKLY_IMPRESSIONS = 20
MIN_WEEKS = 4
KIND = "keyword_growth"
FLAG_AT = 0.6             # likelihood at which a keyword may become a task; the backtest and the live record measure exactly this flag
GAIN_PLACES = 1.0


def expected_ctr(position: float) -> float:
    keys = sorted(CTR_BY_POS)
    if position <= keys[0]:
        return CTR_BY_POS[keys[0]]
    if position >= keys[-1]:
        return CTR_BY_POS[keys[-1]]
    for lo, hi in zip(keys, keys[1:]):
        if lo <= position <= hi:
            w = (position - lo) / (hi - lo)
            return CTR_BY_POS[lo] * (1 - w) + CTR_BY_POS[hi] * w
    return CTR_BY_POS[keys[-1]]


def growth_candidate(clicks: np.ndarray, impressions: np.ndarray, position: np.ndarray) -> dict | None:
    """One query's weekly arrays -> {position, gainClicks, likelihood} or None when it does not qualify."""
    if len(impressions) < MIN_WEEKS:
        return None
    pos = float(np.mean(position[-2:]))
    impr = float(np.mean(impressions[-2:]))
    if not (4.0 <= pos <= 20.0) or impr < MIN_WEEKLY_IMPRESSIONS:
        return None
    prev = float(np.mean(impressions[-4:-2])) if len(impressions) >= 4 else impr
    impr_trend = (impr - prev) / prev if prev > 0 else 0.0
    pos_trend = float(np.mean(position[-4:-2]) - np.mean(position[-2:])) if len(position) >= 4 else 0.0  # + = improving
    current_ctr = float(np.sum(clicks[-2:]) / max(np.sum(impressions[-2:]), 1.0))
    uplift = max(expected_ctr(TARGET_POSITION) - max(current_ctr, expected_ctr(pos) * 0.5), 0.0)
    gain = impr / 2 * 4.345 * uplift  # weekly impressions (2-week mean) -> per month
    if gain < 5:
        return None
    # Closer to page one, rising demand and an improving position all raise the chance.
    z = -1.0 + 0.9 * math.tanh(impr_trend * 2) + 0.35 * max(min(pos_trend, 4), -4) + 0.12 * (12 - pos)
    return {"position": round(pos, 1), "gainClicks": int(round(gain)), "likelihood": round(1 / (1 + math.exp(-z)), 2)}


def grew(position: np.ndarray, impressions: np.ndarray, position_now: float, impressions_now: float) -> bool:
    """Did the query grow in the target week? At least GAIN_PLACES closer to the top than its last two weeks, without losing demand."""
    return bool(np.mean(position[-2:]) - position_now >= GAIN_PLACES and impressions_now >= 0.8 * np.mean(impressions[-2:]))


def examples(frame: pd.DataFrame) -> list[tuple[str, float, bool, int]]:
    """(week, likelihood, rose the week before, grew) for every past week in which ONE query qualified."""
    c, i, p = frame["clicks"].values, frame["impressions"].values, frame["position"].values
    out = []
    for t in range(MIN_WEEKS, len(frame)):
        cand = growth_candidate(c[:t], i[:t], p[:t])
        if cand:
            out.append((frame.index[t].date().isoformat(), cand["likelihood"], bool(p[t - 2] - p[t - 1] >= GAIN_PLACES),
                        int(grew(p[:t], i[:t], p[t], i[t]))))
    return out


def backtest(data: list[tuple[str, float, bool, int]]) -> dict:
    """The last TEST_WEEKS weeks: the score's flags must beat both "any candidate" and "it rose last week, it will rise again",
    with room for chance. The score is hand-set, so nothing is trained and no past week sees its own answer."""
    weeks = set(sorted({d[0] for d in data})[-TEST_WEEKS:])
    test = [d for d in data if d[0] in weeks]
    flags = [y for _, lk, _, y in test if lk >= FLAG_AT]
    rose = [y for _, _, r, y in test if r]
    base_rate = sum(d[3] for d in test) / len(test) if test else None
    bar = max(base_rate or 0.0, sum(rose) / len(rose) if len(rose) >= MIN_FLAGS else 0.0)
    precision = sum(flags) / len(flags) if flags else None
    passed = len(flags) >= MIN_FLAGS and precision >= MIN_PRECISION and _wilson_low(sum(flags), len(flags)) > bar
    return {"champion": "hand_score" if passed else None, "precision": None if precision is None else round(precision, 3),
            "flags": len(flags), "base_rate": None if base_rate is None else round(base_rate, 3), "bar": round(bar, 3),
            "rows": len(data), "test_weeks": len(weeks)}


def task_gate(verdict: dict | None, resolved: list[tuple[float, bool]]) -> tuple[bool, str]:
    """May this client's predicted keywords become tasks? resolved: the client's OWN scored (likelihood, grew) pairs."""
    if not verdict or not verdict.get("champion"):
        return False, "the backtest on past weeks has not beaten the simple guesses"
    mine = [h for lk, h in resolved if lk >= FLAG_AT]
    if len(mine) >= MIN_PER_BAND and sum(mine) / len(mine) <= verdict["base_rate"]:
        return False, f"this site's own record is no better than chance ({sum(mine)} of {len(mine)} grew)"
    return True, "beats the simple guesses on past weeks"
