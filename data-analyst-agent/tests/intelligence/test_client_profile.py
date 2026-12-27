"""The client's own business profile reaches the analyst's prompts, for that client only."""
import asyncio

from app.intelligence import client_profile as cp
from app.intelligence import keyword_clustering as ic

GUESS = {"industry": "wellness", "main_topics": ["spa"], "site_type": "service"}
BUSINESS = {"industry": "Software (SaaS)", "offers": ["Booking software"], "topics": ["No-shows", "Booking software"], "markets": ["Nepal"], "about": "Zennly sells booking software."}


def test_the_clients_own_profile_replaces_the_guess_from_search_queries():
    p = ic.with_business_profile(GUESS, BUSINESS)
    assert (p["industry"], p["main_topics"], p["site_type"]) == ("Software (SaaS)", ["No-shows", "Booking software"], "service")
    assert ic.with_business_profile(None, BUSINESS)["industry"] == "Software (SaaS)"   # the guess failed: the profile still carries the run


def test_without_a_usable_profile_the_guess_is_unchanged():
    assert ic.with_business_profile(GUESS, None) is GUESS
    assert ic.with_business_profile(GUESS, {"industry": "x"}) is GUESS
    assert ic.with_business_profile(None, None) is None


def test_research_is_held_to_the_clients_markets(monkeypatch):
    seen = []

    async def fake(system, user, max_tokens=0):
        seen.append((system, user))
        return {"keywords": []}
    monkeypatch.setattr(ic, "call_json", fake)
    asyncio.run(ic.research_topic_keywords("service", "Removals", "packing", about="Chayce moves older people.", markets=["United Kingdom"]))
    asyncio.run(ic.research_topic_keywords("service", "Removals", "packing"))
    assert "sells in United Kingdom" in seen[0][0] and "global audience" not in seen[0][0] and "Chayce moves older people." in seen[0][1]
    assert "global audience" in seen[1][0]


def test_each_client_gets_only_its_own_profile_and_a_failure_changes_nothing(monkeypatch):
    calls = []

    async def load(client_id):
        calls.append(client_id)
        if client_id == 3:
            raise RuntimeError("app down")
        return {1: "About one.", 2: "About two."}[client_id]
    monkeypatch.setattr(cp, "_load", load)
    monkeypatch.setattr(cp, "_cache", {})

    async def go():
        return [await cp.with_client_profile("SYS", i) for i in (1, 2, 1, 3)]
    one, two, again, failed = asyncio.run(go())
    assert "About one." in one and "About two." not in one and "About two." in two and again == one
    assert failed == "SYS"
    assert calls == [1, 2, 3]
