"""A page-decline percentage reaches a client only once that likelihood band has 10 of THIS client's resolved outcomes: 0 and 9 show
no number, 10 shows the observed hit rate. Real Postgres, the real route functions. Opt-in and local-only like the other *_db tests."""
from datetime import date, timedelta

import pytest
import pytest_asyncio
from sqlalchemy import delete

from app.config import settings

LOCAL_SCRATCH = "127.0.0.1:55432/analyst_stage1_test"
pytestmark = [
    pytest.mark.skipif(LOCAL_SCRATCH not in settings.database_url, reason="opt-in: needs the local scratch analyst database"),
    pytest.mark.asyncio(loop_scope="module"),
]

from app.api.routes.outlook import get_predicted_issues  # noqa: E402
from app.db.models import Client, PredictedIssue  # noqa: E402
from app.db.session import SessionLocal  # noqa: E402
from app.predict.series import week_start  # noqa: E402
from app.security.secrets import encrypt_token  # noqa: E402

CID, OTHER = 990003, 990004


@pytest.fixture(autouse=True)
def _on(monkeypatch):
    monkeypatch.setattr(settings, "predictions_enabled", True)


@pytest_asyncio.fixture(autouse=True, loop_scope="module")
async def _clean():
    async def wipe():
        async with SessionLocal() as s:
            await s.execute(delete(Client).where(Client.id.in_([CID, OTHER])))
            await s.commit()
    await wipe()
    yield
    await wipe()


async def _seed(resolved: int, hits: int, other_client_resolved: int = 0):
    """`resolved` past predictions at likelihood 0.75 (`hits` of them happened) plus one open prediction for this week."""
    this_week = week_start(date.today())
    async with SessionLocal() as s:
        for cid in (CID, OTHER):
            s.add(Client(id=cid, name=f"gate-itest-{cid}", status="active", timezone="UTC", mcp_token_ciphertext=encrypt_token(""),
                         mcp_token_prefix="(none)", mcp_permission_level="read_only"))
        await s.flush()
        for cid, n, h in ((CID, resolved, hits), (OTHER, other_client_resolved, other_client_resolved)):
            for k in range(n):
                s.add(PredictedIssue(client_id=cid, kind="page_decline", page=f"https://x.test/old{k}", target_week=this_week - timedelta(weeks=2),
                                     likelihood=0.75, expected_loss_clicks=10, reason="r", model="baseline", outcome="happened" if k < h else "held"))
        s.add(PredictedIssue(client_id=CID, kind="page_decline", page="https://x.test/now", target_week=this_week, likelihood=0.75,
                             expected_loss_clicks=42, reason="r", model="baseline"))
        await s.commit()


async def _issues():
    async with SessionLocal() as s:
        client = await s.get(Client, CID)
        return (await get_predicted_issues(weeks=1, client=client, session=s))["issues"]


async def _the_open_issue():
    return next(i for i in await _issues() if i["page"].endswith("/now"))


@pytest.mark.parametrize("resolved", [0, 9])
async def test_below_ten_outcomes_no_percentage_and_no_loss_figure(resolved):
    await _seed(resolved, hits=resolved)
    i = await _the_open_issue()
    assert i["likelihoodPct"] is None and i["expectedLossClicks"] is None
    assert i["confidenceBasis"] == "uncalibrated_model_likelihood" and i["bandResolved"] == resolved
    assert "likelihood" not in i                                       # the raw model score is not sent either


async def test_ten_outcomes_show_the_observed_hit_rate_not_the_model_score():
    await _seed(10, hits=4)
    i = await _the_open_issue()
    assert i["likelihoodPct"] == 40 and i["bandResolved"] == 10        # 4 of 10 happened, whatever the model said (75%)
    assert i["confidenceBasis"].startswith("observed_hit_rate:10")
    assert i["expectedLossClicks"] == 42


async def test_another_clients_outcomes_never_count():
    await _seed(5, hits=5, other_client_resolved=30)
    assert (await _the_open_issue())["likelihoodPct"] is None
