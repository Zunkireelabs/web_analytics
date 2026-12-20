"""One query for every series of a (client, metric, dimension type). The database is ~180 ms away, so asking once per series made
the nightly statistics, anomaly and accuracy stages take hours (2026-12-19: 74 + 48 + 30 minutes)."""
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.db.models import MetricObservation


async def load_series(session: AsyncSession, client_id: int, metric_key: str, dimension_type: str) -> dict[str, list[tuple]]:
    """{dimension_value: [(period_start, value), ...] oldest first}."""
    rows = (await session.execute(
        select(MetricObservation.dimension_value, MetricObservation.period_start, MetricObservation.value)
        .where(
            MetricObservation.client_id == client_id, MetricObservation.metric_key == metric_key,
            MetricObservation.dimension_type == dimension_type,
        )
        .order_by(MetricObservation.period_start)
    )).all()
    series: dict[str, list[tuple]] = {}
    for value_key, day, value in rows:
        series.setdefault(value_key, []).append((day, value))
    return series
