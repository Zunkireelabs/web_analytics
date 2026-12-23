import itertools
import json
import os

import httpx

from app.config import settings
from app.security.secrets import decrypt_token

_id_counter = itertools.count(1)

# 30 s was too short for the heavy reads (keyword_clustering's 2000-row query breakdown timed out 20 times). Reads (get_*) get a longer
# limit and one retry on a timeout; writes are never retried, so a slow save cannot be applied twice.
DEFAULT_TIMEOUT_S = float(os.environ.get("MCP_TIMEOUT_SECONDS", "30"))
READ_TIMEOUT_S = float(os.environ.get("MCP_READ_TIMEOUT_SECONDS", "90"))


def timeout_for(tool_name: str) -> float:
    # push_predictive_alert is answered only after the app has sent its emails, which 30 s did not cover (2026-12-23).
    slow = tool_name.startswith("get_") or tool_name == "push_predictive_alert"
    return READ_TIMEOUT_S if slow else DEFAULT_TIMEOUT_S


class McpToolError(Exception):
    """The MCP endpoint returned isError:true for a tool call."""


class McpAuthError(Exception):
    """401/403 — revoked token or suspended site. Caller should mark the
    ingestion run as insufficient-data, never retry-loop on this."""


class NoMcpTokenError(McpAuthError):
    """This client has no usable MCP token (the "(none)" database-only placeholder, or an empty token), so no request can be
    made for it. A subclass of McpAuthError so existing handlers still treat it as "MCP unavailable for this client", but it
    carries its own code so a run records no_mcp_token rather than a vague auth failure."""

    code = "no_mcp_token"


class McpClient:
    """Thin client for the existing Node app's POST /api/mcp endpoint.
    One instance per client (per-client bearer token) — never shares a token
    across clients. This is the ONLY interface this service ever calls for
    production data; it never touches the Node app's Postgres directly."""

    def __init__(self, mcp_token_ciphertext: bytes):
        token = decrypt_token(mcp_token_ciphertext)
        if not token.strip():
            # Never build a client that would send `Authorization: Bearer ` with nothing after it.
            raise NoMcpTokenError("no_mcp_token: this client has no MCP token (database-only mode)")
        self._token = token

    async def call_tool(self, tool_name: str, arguments: dict | None = None) -> dict:
        payload = {
            "jsonrpc": "2.0",
            "id": next(_id_counter),
            "method": "tools/call",
            "params": {"name": tool_name, "arguments": arguments or {}},
        }
        headers = {
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream",
            "Authorization": f"Bearer {self._token}",
        }
        attempts = 2 if tool_name.startswith("get_") else 1
        for attempt in range(attempts):
            try:
                async with httpx.AsyncClient(timeout=timeout_for(tool_name)) as client:
                    resp = await client.post(settings.mcp_base_url, json=payload, headers=headers)
                break
            except httpx.TimeoutException:
                if attempt == attempts - 1:
                    raise

        if resp.status_code in (401, 403):
            raise McpAuthError(f"{tool_name}: {resp.status_code} — token revoked or site suspended")
        resp.raise_for_status()

        message = _parse_response_body(resp)
        if "error" in message:
            raise McpToolError(f"{tool_name}: {message['error']}")

        result = message.get("result", {})
        if result.get("isError"):
            text = _extract_text(result)
            raise McpToolError(f"{tool_name}: {text}")
        return json.loads(_extract_text(result))


def _extract_text(result: dict) -> str:
    for block in result.get("content", []):
        if block.get("type") == "text":
            return block["text"]
    return ""


def _parse_response_body(resp: httpx.Response) -> dict:
    content_type = resp.headers.get("content-type", "")
    if "text/event-stream" in content_type:
        for line in resp.text.splitlines():
            if line.startswith("data:"):
                return json.loads(line[len("data:"):].strip())
        raise McpToolError("SSE response contained no data: frame")
    return resp.json()
