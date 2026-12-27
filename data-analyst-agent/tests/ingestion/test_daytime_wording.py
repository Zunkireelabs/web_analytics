"""The night pass runs with the laptop closed; its AI wording is written during the worker's day, once."""
import asyncio

import pytest

from app.ingestion import scheduler as s


@pytest.fixture
def ran(monkeypatch):
    calls = []

    async def rec():
        calls.append("recommendations")

    async def reason():
        calls.append("reasoning")

    async def idle():
        return None

    monkeypatch.setattr(s, "_wording_done_on", None)
    monkeypatch.setattr(s, "run_recommendation_engine", rec)
    monkeypatch.setattr(s, "run_investigation_reasoning", reason)
    monkeypatch.setattr(s, "run_in_progress", idle)
    monkeypatch.setattr(s.worker_queue, "worker_mode_on", lambda: True)
    return calls


def _online(monkeypatch, *answers):
    seq = list(answers)

    async def online():
        return seq.pop(0) if len(seq) > 1 else seq[0]

    monkeypatch.setattr(s.worker_queue, "worker_online", online)


def test_runs_once_a_day_when_the_worker_is_there(ran, monkeypatch):
    _online(monkeypatch, True)
    asyncio.run(s._write_pending_wording())
    asyncio.run(s._write_pending_wording())
    assert ran == ["recommendations", "reasoning"]


def test_waits_for_the_worker(ran, monkeypatch):
    _online(monkeypatch, False)
    asyncio.run(s._write_pending_wording())
    assert ran == []


def test_tried_again_when_the_worker_left_half_way(ran, monkeypatch):
    _online(monkeypatch, True, False, True)
    asyncio.run(s._write_pending_wording())
    asyncio.run(s._write_pending_wording())
    assert len(ran) == 4


def test_not_beside_a_running_pass(ran, monkeypatch):
    async def busy():
        return "2026-12-27"

    _online(monkeypatch, True)
    monkeypatch.setattr(s, "run_in_progress", busy)
    asyncio.run(s._write_pending_wording())
    assert ran == []
