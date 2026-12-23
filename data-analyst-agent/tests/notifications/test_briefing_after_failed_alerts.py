from contextlib import asynccontextmanager

import pytest

import app.notifications.nightly as nightly


@pytest.mark.asyncio
async def test_the_briefing_is_written_even_when_alert_delivery_fails(monkeypatch):
    done = []

    async def not_sent():
        return False

    async def broken():
        raise TimeoutError("app did not answer")

    async def briefing():
        done.append("briefing")

    @asynccontextmanager
    async def fake_track(_task):
        yield

    monkeypatch.setattr(nightly, "notifications_sent_today", not_sent)
    monkeypatch.setattr(nightly, "deliver_predictive_alerts", broken)
    monkeypatch.setattr(nightly, "generate_morning_briefing", briefing)
    monkeypatch.setattr(nightly, "track", fake_track)
    with pytest.raises(TimeoutError):
        await nightly.send_nightly_notifications()
    assert done == ["briefing"]
