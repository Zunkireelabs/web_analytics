"""Predictive alert delivery — pushes currently-active, unresolved
forecast_risk insights through the Node app's notification channels via the
push_predictive_alert MCP tool. Detection already happens in
insights/engine.py::_forecast_risk_insights; this only handles delivery,
kept as its own module since it's a genuinely separate concern (the Node
app owns real delivery infra — email/in-app — this side just calls out to
it, same "never build a parallel system" choice as everywhere else this
service talks to the Node app).

Re-alerts every night a forecast_risk insight is still active and
unresolved (see insights/engine.py::_replace_insight — a resolved
Recommendation freezes its Insight in place instead of regenerating it, so
once staff resolves one, delivery stops for it automatically, same
"resolved" check dashboard.py/alerts.py already use). This is a deliberate
"keep reminding while the risk is real and unactioned" choice, not a bug —
the alternative (alert once, then go silent even though the risk is still
live) is worse for a predictive-risk feature.

Requires the client's MCP token to hold at least 'ai_actions' permission —
a client still on 'read_only' (the default) is skipped, not an error,
since that's a deployment/provisioning fact this code can't fix."""
import logging

from datetime import datetime, timedelta, timezone

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import settings
from app.metrics.direction import lower_is_better
from app.predict.calibration import issue_disclosure
from app.predict.run import _resolved_pairs
from app.db.models import Client, Insight, MetricCatalog, AnalystRecommendations
from app.db.session import SessionLocal
from app.mcp_client.client import McpAuthError, McpToolError
from app.mcp_client.token import require_mcp
from app.mcp_client.tools import push_predictive_alert
from app.analysis.scope import active_clients

logger = logging.getLogger(__name__)

ALERT_SEVERITIES = ("high", "medium")
# An insight the pipeline hasn't regenerated in this long is a leftover, not a live warning: it stays in the table but is never pushed.
ALERT_MAX_AGE_DAYS = 7


async def deliver_predictive_alerts() -> None:
    async with SessionLocal() as session:
        clients = await active_clients(session)

    for client in clients:
        async with SessionLocal() as session:
            alerts = await _active_alerts(session, client.id)
        if not alerts:
            continue

        mcp = require_mcp(client, "deliver_predictive_alerts")
        if mcp is None:
            continue
        try:
            await push_predictive_alert(mcp, alerts)
        except McpAuthError as e:
            logger.warning("deliver_predictive_alerts: client %s auth failed, skipping: %s", client.id, e)
        except McpToolError as e:
            # Covers both a real tool failure AND insufficient permission
            # (a read_only-tier token) — either way, this client's alerts
            # just don't go out tonight; never blocks any other client.
            logger.warning("deliver_predictive_alerts: client %s alert push failed, skipping: %s", client.id, e)
        except httpx.TimeoutException:
            # The app may still be sending, so it is not retried (that could email twice); the next client goes ahead.
            logger.warning("deliver_predictive_alerts: client %s alert push not confirmed in time", client.id)


async def _active_alerts(session: AsyncSession, client_id: int) -> list[dict]:
    query = (
        select(Insight, AnalystRecommendations, MetricCatalog)
        .join(MetricCatalog, MetricCatalog.metric_key == Insight.metric_key)
        .outerjoin(AnalystRecommendations, AnalystRecommendations.insight_id == Insight.id)
        .where(
            Insight.client_id == client_id, Insight.insight_type == "forecast_risk",
            Insight.severity.in_(ALERT_SEVERITIES),
            Insight.generated_at >= datetime.now(timezone.utc) - timedelta(days=ALERT_MAX_AGE_DAYS),
        )
    )
    if not settings.predictions_enabled:
        # Page-decline predictions (app/predict/run.py tags them source="predict") must not reach a client while predictions are off.
        query = query.where(Insight.evidence["source"].astext.is_distinct_from("predict"))
    rows = (await session.execute(query)).all()

    resolved = None
    alerts = []
    for insight, rec, metric in rows:
        if rec is not None and rec.status == "resolved":
            continue
        e = insight.evidence
        if e.get("kind") == "impression_decline":
            continue  # work for the Action Center, not yet a client-facing warning
        if e.get("source") == "predict":
            # A page-decline prediction reaches a client only once that likelihood band is calibrated on THIS client's own resolved
            # outcomes (same rule as the Outlook/Fixes pages, app/predict/calibration.py); its -N% is the model's threshold, not a projection.
            if resolved is None:
                resolved = await _resolved_pairs(session, client_id)
            d = issue_disclosure(float(e.get("likelihood") or 0), resolved)
            if not d["trusted"]:
                continue
            alerts.append({
                "severity": insight.severity,
                "title": f"{insight.dimension_value} — predicted decline",
                "body": (rec.recommendation_text if rec else None) or (
                    f"At risk of falling at least {abs(e.get('decline_threshold_pct', 20)):.0f}% below its recent weekly clicks in the week of "
                    f"{e.get('predicted_date')}. Predictions like this came true {d['likelihoodPct']}% of the time for this site "
                    f"({d['bandResolved']} checked)."),
            })
            continue
        default_body = (
            # a ranking worsens by RISING (position 3 -> 8), so "decline N%" would read backwards for it; every other metric's
            # wording is unchanged
            f"Forecast to worsen by {abs(e.get('pct_projected_change', 0)):.1f}% (a higher position number is a lower ranking) by "
            f"{e.get('predicted_date')} if the current trend continues."
            if lower_is_better(insight.metric_key) else
            f"Forecast to decline {abs(e.get('pct_projected_change', 0)):.1f}% by "
            f"{e.get('predicted_date')} if the current trend continues."
        )
        alerts.append({
            "severity": insight.severity,
            "title": f"{metric.display_name} — predicted decline",
            "body": (rec.recommendation_text if rec else None) or default_body,
        })
    return alerts
