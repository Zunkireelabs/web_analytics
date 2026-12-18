"""Clients ingest side by side, a client's own collectors stay in order, and a failing collector for one client does not stop the rest."""
import asyncio

import pytest
from datetime import date

from app.config import settings
from app.ingestion import run_nightly as rn

pytestmark = pytest.mark.asyncio(loop_scope="module")


class _Client:
    def __init__(self, i): self.id = i


class _Collector:
    def __init__(self, cid): self.collector_id = cid


async def test_clients_overlap_and_each_clients_collectors_keep_their_order(monkeypatch):
    live, peak, seen = 0, 0, {}

    async def fake_run_one(client, collector, *_):
        nonlocal live, peak
        live += 1; peak = max(peak, live)
        await asyncio.sleep(0.01)
        seen.setdefault(client.id, []).append(collector.collector_id)
        live -= 1

    monkeypatch.setattr(rn, "_run_one", fake_run_one)
    monkeypatch.setattr(settings, "ingest_client_concurrency", 3)
    await rn._run_clients([_Client(i) for i in range(6)], [_Collector("a"), _Collector("b")], date(2026, 1, 1), date(2026, 1, 2))
    assert peak == 3                                                   # capped at the setting, and really parallel
    assert all(order == ["a", "b"] for order in seen.values()) and len(seen) == 6


async def test_concurrency_of_one_is_the_old_sequential_behaviour(monkeypatch):
    live, peak = 0, 0

    async def fake_run_one(*_):
        nonlocal live, peak
        live += 1; peak = max(peak, live)
        await asyncio.sleep(0.005)
        live -= 1

    monkeypatch.setattr(rn, "_run_one", fake_run_one)
    monkeypatch.setattr(settings, "ingest_client_concurrency", 1)
    await rn._run_clients([_Client(1), _Client(2)], [_Collector("a")], date(2026, 1, 1), date(2026, 1, 2))
    assert peak == 1


async def test_an_escaping_failure_for_one_collector_does_not_stop_other_clients_or_collectors(monkeypatch):
    done = []

    async def fake_run_one(client, collector, *_):
        if client.id == 1 and collector.collector_id == "a":
            raise RuntimeError("could not record the run")   # e.g. the ingestion_runs insert failing
        done.append((client.id, collector.collector_id))

    monkeypatch.setattr(rn, "_run_one", fake_run_one)
    monkeypatch.setattr(settings, "ingest_client_concurrency", 2)
    await rn._run_clients([_Client(1), _Client(2)], [_Collector("a"), _Collector("b")], date(2026, 1, 1), date(2026, 1, 2))
    assert sorted(done) == [(1, "b"), (2, "a"), (2, "b")]
