"""Falls in weekly IMPRESSIONS per page (2026-12-27 audit: too few pages get enough clicks to judge).

Nothing here becomes a task until a walk-forward backtest on past weeks shows that the flags it would have raised came true more often
than the simple baselines: any page at random (the base rate) and "it fell last week, it will fall again". Pure; rows are anonymous
numbers, so they may be pooled across clients (see features.py)."""
from __future__ import annotations

import math

import numpy as np

from app.predict.features import DECLINE_FRACTION, MIN_WEEKS_PAGE, feature_row
from app.predict.issues import baseline_likelihood, to_matrix

KIND = "impression_decline"
MIN_IMPRESSIONS = 50.0    # typical weekly impressions below this swing 20% by chance
FLAG_AT = 0.6             # likelihood at which a page is flagged; the backtest measures exactly this flag
TEST_WEEKS = 8
MIN_FLAGS = 20            # fewer past flags than this measures nothing
MIN_PRECISION = 0.5
MIN_TRAIN_ROWS, MIN_POSITIVES = 100, 15


def base_level(impressions: np.ndarray) -> float | None:
    """The page's typical week: the MEDIAN of the last MIN_WEEKS_PAGE, so a spike fading back is not called a fall."""
    if len(impressions) < MIN_WEEKS_PAGE:
        return None
    base = float(np.median(impressions[-MIN_WEEKS_PAGE:]))
    return base if base >= MIN_IMPRESSIONS else None


def row_for(impressions: np.ndarray, position: np.ndarray) -> dict | None:
    return None if base_level(impressions) is None else feature_row(impressions, impressions, position)


def examples(frame) -> list[tuple[str, dict, int]]:
    """(week, features as of the week before, fell) for every past week of ONE page."""
    imp, pos = frame["impressions"].values, frame["position"].values
    out = []
    for t in range(MIN_WEEKS_PAGE, len(frame)):
        row = row_for(imp[:t], pos[:t])
        if row is not None:
            out.append((frame.index[t].date().isoformat(), row, int(imp[t] < DECLINE_FRACTION * base_level(imp[:t]))))
    return out


def _fit(rows: list[dict], labels: list[int]):
    if len(rows) < MIN_TRAIN_ROWS or min(sum(labels), len(labels) - sum(labels)) < MIN_POSITIVES:
        return None
    from sklearn.linear_model import LogisticRegression
    from sklearn.pipeline import make_pipeline
    from sklearn.preprocessing import StandardScaler
    return make_pipeline(StandardScaler(), LogisticRegression(max_iter=500)).fit(to_matrix(rows), labels)


def score(model, rows: list[dict]) -> list[float]:
    """model: a fitted classifier, or None for the hand-set score."""
    if model is None:
        return [baseline_likelihood(r) for r in rows]
    return [float(p) for p in model.predict_proba(to_matrix(rows))[:, 1]]


def _wilson_low(hits: int, n: int, z: float = 1.28) -> float:
    p = hits / n
    return (p + z * z / (2 * n) - z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n))) / (1 + z * z / n)


def backtest(data: list[tuple[str, dict, int]]) -> dict:
    """Replays the last TEST_WEEKS weeks, each predicted only from the weeks before it. champion is None unless a predictor's flags
    beat every simple baseline with room for chance.
    shortcut: rows of one page are not independent, so the bound is somewhat generous; bootstrap by page if live hit rates fall short."""
    weeks = sorted({w for w, _, _ in data})[-TEST_WEEKS:]
    flags = {"hand_score": [], "logistic": [], "fell_last_week": []}
    seen: list[int] = []
    for week in weeks:
        test = [(r, y) for w, r, y in data if w == week]
        train = [(r, y) for w, r, y in data if w < week]
        rows, ys = [r for r, _ in test], [y for _, y in test]
        seen += ys
        flags["hand_score"] += [y for p, y in zip(score(None, rows), ys) if p >= FLAG_AT]
        flags["fell_last_week"] += [y for r, y in test if r["ratio_last_vs_prev3"] < DECLINE_FRACTION]
        model = _fit([r for r, _ in train], [y for _, y in train])
        if model is not None:
            flags["logistic"] += [y for p, y in zip(score(model, rows), ys) if p >= FLAG_AT]
    measured = {k: {"flags": len(v), "hits": sum(v), "precision": round(sum(v) / len(v), 3) if v else None} for k, v in flags.items()}
    base_rate = round(sum(seen) / len(seen), 3) if seen else None
    persist = measured["fell_last_week"]
    bar = max(base_rate or 0.0, persist["precision"] if persist["flags"] >= MIN_FLAGS else 0.0)
    passing = [(m["precision"], name) for name, m in measured.items()
               if name != "fell_last_week" and m["flags"] >= MIN_FLAGS and m["precision"] >= MIN_PRECISION and _wilson_low(m["hits"], m["flags"]) > bar]
    champion = max(passing)[1] if passing else None
    return {"champion": champion, "precision": measured[champion]["precision"] if champion else None,
            "base_rate": base_rate, "bar": round(bar, 3), "predictors": measured, "rows": len(data), "test_weeks": len(weeks)}


def champion_model(result: dict, data: list[tuple[str, dict, int]]):
    """The fitted champion for this week (None = the hand-set score)."""
    return _fit([r for _, r, _ in data], [y for _, _, y in data]) if result["champion"] == "logistic" else None
