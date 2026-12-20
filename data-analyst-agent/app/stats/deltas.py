"""Statistics Engine — WoW/MoM deltas. Rolling windows (7d/30d), not calendar
week/month boundaries, so this works identically regardless of a client's
onboarding date or month length. Every aggregation follows
metrics_catalog.aggregation_strategy — this is the single place the Part A
canonical-formula decision (impression-weighted CTR/position, never a raw
AVG()) gets applied inside this service. Dimension-aware: runs once per
(metric, dimension_type, dimension_value) — site-level plus any other
enabled dimension (e.g. channel) discovered from real data."""
from datetime import date, timedelta

from sqlalchemy.dialects.postgresql import insert as pg_insert

from app.db.dimension_lookup import dimension_values_for, iter_enabled_metric_dimensions
from app.db.models import Client, MetricCatalog, MetricPeriodStats
from app.db.series import load_series
from app.db.session import SessionLocal
from app.analysis.scope import active_clients

WOW_DAYS = 7
MOM_DAYS = 30


async def run_stats() -> None:
    async with SessionLocal() as session:
        clients = await active_clients(session)
        metric_dims = await iter_enabled_metric_dimensions(session)

    for client in clients:
        for md in metric_dims:
            metric = md.metric
            async with SessionLocal() as session:
                dim_values = await dimension_values_for(session, client.id, metric.metric_key, md.dimension_type)
                series = await load_series(session, client.id, metric.metric_key, md.dimension_type)
                weights = None
                if metric.aggregation_strategy == "weighted_avg" and metric.weight_metric_key:
                    weights = await load_series(session, client.id, metric.weight_metric_key, md.dimension_type)
                rows = []
                for dim_value in dim_values:
                    for period in period_stats(metric, series.get(dim_value, []), (weights or {}).get(dim_value)):
                        rows.append({"client_id": client.id, "metric_key": metric.metric_key,
                                     "dimension_type": md.dimension_type, "dimension_value": dim_value, **period})
                await _save(session, rows)
                await session.commit()


async def _save(session, rows: list[dict]) -> None:
    for i in range(0, len(rows), 500):
        stmt = pg_insert(MetricPeriodStats).values(rows[i:i + 500])
        await session.execute(stmt.on_conflict_do_update(
            index_elements=["client_id", "metric_key", "dimension_type", "dimension_value", "period_type", "period_end"],
            set_={"current_value": stmt.excluded.current_value, "prior_value": stmt.excluded.prior_value,
                  "abs_change": stmt.excluded.abs_change, "pct_change": stmt.excluded.pct_change},
        ))


def period_stats(metric: MetricCatalog, series: list[tuple], weights: list[tuple] | None = None) -> list[dict]:
    """The wow/mom rows of one series. Monthly cadence has no rolling window that reliably lands on a real snapshot date, so wow does
    not apply and mom means "against the immediately preceding real snapshot"."""
    if not series:
        return []
    latest = series[-1][0]

    if metric.cadence == "monthly":
        prior_start = next((day for day, _ in reversed(series) if day < latest), None)
        current = _aggregate(metric, series, weights, latest, latest)
        prior = _aggregate(metric, series, weights, prior_start, prior_start) if prior_start is not None else None
        return [_period("mom", latest, current, prior)]

    out = []
    for period_type, span in (("wow", WOW_DAYS), ("mom", MOM_DAYS)):
        current = _aggregate(metric, series, weights, latest - timedelta(days=span - 1), latest)
        prior = _aggregate(metric, series, weights, latest - timedelta(days=2 * span - 1), latest - timedelta(days=span))
        out.append(_period(period_type, latest, current, prior))
    return out


def _period(period_type: str, period_end: date, current: float | None, prior: float | None) -> dict:
    abs_change = (current - prior) if current is not None and prior is not None else None
    pct_change = (abs_change / prior * 100) if abs_change is not None and prior else None
    return {"period_type": period_type, "period_end": period_end, "current_value": current, "prior_value": prior,
            "abs_change": abs_change, "pct_change": pct_change}


def _aggregate(metric: MetricCatalog, series: list[tuple], weights: list[tuple] | None, start: date, end: date) -> float | None:
    """Same results as the SQL it replaced: NULL values are ignored, and no rows means None, never zero."""
    strategy = metric.aggregation_strategy

    if strategy == "last_value":
        # Most recent observation on or before `end`: monthly snapshots rarely land exactly on it.
        val = next((v for day, v in reversed(series) if day <= end), None)
        return float(val) if val is not None else None

    window = [(day, v) for day, v in series if start <= day <= end]

    if strategy in ("sum", "avg"):
        values = [v for _, v in window if v is not None]
        if not values:
            return None
        return float(sum(values) / len(values)) if strategy == "avg" else float(sum(values))

    if strategy == "weighted_avg" and weights is not None:
        by_day = dict(weights)
        pairs = [(v, by_day[day]) for day, v in window if day in by_day]
        products = [v * w for v, w in pairs if v is not None and w is not None]
        total = sum(w for _, w in pairs if w is not None)
        return float(sum(products) / total) if products and total else None

    return None
