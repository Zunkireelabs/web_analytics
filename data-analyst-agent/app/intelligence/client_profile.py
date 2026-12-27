"""The client's own business profile, for the prompts that explain its numbers (app/insights, app/investigations, app/briefings).

Looked up by the client id of the row being explained, never from "the current client", so one client's profile cannot reach another
client's text. Without a usable profile, or when the app cannot be reached, the prompt is unchanged."""
import logging
import time

from app.db.models import Client
from app.db.session import SessionLocal
from app.mcp_client.token import build_mcp_client
from app.mcp_client.tools import get_site_profile

logger = logging.getLogger(__name__)

TTL_S = 6 * 3600
_cache: dict[int, tuple[float, str]] = {}


async def _load(client_id: int) -> str:
    async with SessionLocal() as session:
        client = await session.get(Client, client_id)
    mcp = build_mcp_client(client)[0] if client is not None else None
    profile = await get_site_profile(mcp) if mcp else None
    return ((profile or {}).get("business") or {}).get("about") or ""


async def with_client_profile(system: str, client_id: int) -> str:
    hit = _cache.get(client_id)
    if hit is None or time.monotonic() - hit[0] > TTL_S:
        try:
            about = await _load(client_id)
        except Exception as e:  # noqa: BLE001 — a missing profile must never cost the explanation itself
            logger.warning("client %s: business profile unavailable (%s); explaining without it", client_id, type(e).__name__)
            about = ""
        hit = _cache[client_id] = (time.monotonic(), about)
    if not hit[1]:
        return system
    return (f"{system}\n\nThe company this data belongs to (background for wording and priorities, not evidence: never use it to explain why a "
            f"number moved):\n{hit[1]}")
