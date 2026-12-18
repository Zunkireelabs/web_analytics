"""Heavy MCP reads get a longer timeout and one retry; writes are never retried."""
import asyncio

import httpx
import pytest

from app.mcp_client import client as c
from app.security.secrets import encrypt_token


def test_reads_wait_longer_than_writes():
    assert c.timeout_for("get_gsc_breakdown") > c.timeout_for("save_keyword_gaps")


def _run(tool, behaviour, monkeypatch):
    calls = []

    class FakeHttp:
        def __init__(self, timeout): pass
        async def __aenter__(self): return self
        async def __aexit__(self, *a): return False
        async def post(self, *a, **k):
            calls.append(1)
            return behaviour(len(calls))

    monkeypatch.setattr(c.httpx, "AsyncClient", FakeHttp)
    mc = c.McpClient(encrypt_token("tok"))
    try:
        return asyncio.run(mc.call_tool(tool, {})), calls
    except httpx.TimeoutException:
        return "timeout", calls


def _ok(_n):
    return httpx.Response(200, request=httpx.Request("POST", "http://x"), json={"result": {"content": [{"type": "text", "text": "{}"}]}})


def _slow_then_ok(n):
    if n == 1:
        raise httpx.ReadTimeout("slow")
    return _ok(n)


def _always_slow(_n):
    raise httpx.ReadTimeout("slow")


def test_a_read_that_times_out_once_is_retried(monkeypatch):
    out, calls = _run("get_gsc_breakdown", _slow_then_ok, monkeypatch)
    assert out == {} and len(calls) == 2


def test_a_write_that_times_out_is_not_retried(monkeypatch):
    out, calls = _run("save_keyword_gaps", _always_slow, monkeypatch)
    assert out == "timeout" and len(calls) == 1


def test_a_read_that_keeps_timing_out_gives_up_after_one_retry(monkeypatch):
    out, calls = _run("get_gsc_breakdown", _always_slow, monkeypatch)
    assert out == "timeout" and len(calls) == 2
