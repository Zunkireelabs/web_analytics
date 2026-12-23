from contextlib import asynccontextmanager
from types import SimpleNamespace

import httpx
import pytest

import app.alerts.deliver as deliver
from app.mcp_client.client import DEFAULT_TIMEOUT_S, READ_TIMEOUT_S, timeout_for


@pytest.mark.asyncio
async def test_one_clients_timeout_does_not_stop_the_next_clients_alerts(monkeypatch):
    pushed = []

    @asynccontextmanager
    async def session():
        yield None

    async def clients(_s):
        return [SimpleNamespace(id=1), SimpleNamespace(id=2)]

    async def alerts(_s, client_id):
        return [client_id]

    async def push(_mcp, items):
        if items == [1]:
            raise httpx.ReadTimeout("slow")
        pushed.append(items)

    monkeypatch.setattr(deliver, "SessionLocal", session)
    monkeypatch.setattr(deliver, "active_clients", clients)
    monkeypatch.setattr(deliver, "_active_alerts", alerts)
    monkeypatch.setattr(deliver, "require_mcp", lambda *_a: object())
    monkeypatch.setattr(deliver, "push_predictive_alert", push)
    await deliver.deliver_predictive_alerts()
    assert pushed == [[2]]


def test_the_alert_push_waits_as_long_as_a_read():
    assert timeout_for("push_predictive_alert") == READ_TIMEOUT_S
    assert timeout_for("update_keyword_gap_status") == DEFAULT_TIMEOUT_S
