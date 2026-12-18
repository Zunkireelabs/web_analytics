"""PREDICTIONS_ENABLED: off (the default), nothing predicted, nothing served, no prediction-sourced alert delivered.
The real functions are called; the database is replaced by objects that fail the test if touched, so no DB is needed."""
import pytest

from app.alerts import deliver
from app.api.routes import outlook
from app.config import Settings, settings
from app.predict import run as predict_run


class _Boom:
    def __getattr__(self, name):
        raise AssertionError(f"the database was touched ({name}) while predictions are switched off")


def test_predictions_are_off_by_default():
    assert Settings.model_fields["predictions_enabled"].default is False


@pytest.fixture
def off(monkeypatch):
    monkeypatch.setattr(settings, "predictions_enabled", False)


@pytest.fixture
def on(monkeypatch):
    monkeypatch.setattr(settings, "predictions_enabled", True)


@pytest.mark.asyncio
async def test_run_predictions_off_does_not_open_a_session(off, monkeypatch):
    monkeypatch.setattr(predict_run, "SessionLocal", _Boom())
    assert await predict_run.run_predictions() is None


@pytest.mark.asyncio
async def test_outlook_and_predicted_issues_off_serve_nothing(off):
    assert (await outlook.get_predicted_issues(weeks=3, client=_Boom(), session=_Boom())) == {"issues": []}
    got = await outlook.get_outlook(client=_Boom(), session=_Boom())
    assert got["status"] == "not-ready" and "switched off" in got["message"]


class _Session:
    def __init__(self):
        self.stmt = None

    async def execute(self, stmt):
        self.stmt = stmt

        class _R:
            def all(self):
                return []
        return _R()


@pytest.mark.asyncio
@pytest.mark.parametrize("flag,excluded", [(False, True), (True, False)])
async def test_alerts_exclude_prediction_sourced_insights_only_while_off(monkeypatch, flag, excluded):
    monkeypatch.setattr(settings, "predictions_enabled", flag)
    s = _Session()
    await deliver._active_alerts(s, 1)
    sql = str(s.stmt.compile(compile_kwargs={"literal_binds": True}))
    assert ("IS DISTINCT FROM 'predict'" in sql) is excluded
