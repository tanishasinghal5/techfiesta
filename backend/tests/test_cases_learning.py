"""Saved cases, the audit trail and learning from analyst verdicts (v1.3)."""

from __future__ import annotations

import json
import sqlite3
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.config import Settings, settings
from app.data import train_model as tm
from app.main import create_app
from app.services import learning
from app.services.case_store import CaseStore, dataset_fingerprint
from app.services.csv_loader import load_transactions
from app.services.learning import decide

PRESETS = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
TRUTH = json.loads((PRESETS / "ground_truth.json").read_text(encoding="utf-8"))


@pytest.fixture
def file_settings(test_settings: Settings, tmp_path: Path) -> Settings:
    return replace(test_settings, db_path=str(tmp_path / "sub" / "cases.db"))


@pytest.fixture
def api(file_settings: Settings) -> Iterator[TestClient]:
    with TestClient(create_app(file_settings)) as c:
        yield c


def analyse(c: TestClient, preset: str = "combined_demo", **thresholds: float) -> dict[str, Any]:
    r = c.post("/api/analyze", json={"preset_id": preset, "thresholds": thresholds or None})
    assert r.status_code == 200, r.text
    return r.json()


def give(c: TestClient, sid: str, account: str, verdict: str) -> None:
    r = c.post(f"/api/sessions/{sid}/feedback", json={"account_id": account, "verdict": verdict})
    assert r.status_code == 200, r.text


def status_of(result: dict[str, Any], account: str) -> str:
    return next(n["analyst_status"] for n in result["nodes"] if n["id"] == account)


# --------------------------------------------------------------------------- persistence


def test_cases_and_verdicts_survive_a_server_restart(file_settings: Settings) -> None:
    with TestClient(create_app(file_settings)) as c:
        first = analyse(c)
        ring = first["rings"][0]
        sid = first["session_id"]
        url = f"/api/sessions/{sid}/rings/{ring['ring_id']}/case"
        assert c.post(url, json={"status": "ESCALATED"}).json()["status"] == "ESCALATED"
        saved = c.post(url, json={"notes": "Called the branch"}).json()
        assert (saved["status"], saved["notes"]) == ("ESCALATED", "Called the branch")
        give(c, sid, ring["account_ids"][0], "FALSE_POSITIVE")
    with TestClient(create_app(file_settings)) as c:
        again = analyse(c)
        assert status_of(again, ring["account_ids"][0]) == "FALSE_POSITIVE"
        cases = c.get(f"/api/sessions/{again['session_id']}/cases").json()["cases"]
        assert [v["notes"] for v in cases.values()] == ["Called the branch"]
        assert len(c.get("/api/cases").json()) == 1


def test_an_upload_of_the_same_transactions_finds_the_same_case(api: TestClient) -> None:
    demo = analyse(api)
    ring = demo["rings"][0]
    api.post(
        f"/api/sessions/{demo['session_id']}/rings/{ring['ring_id']}/case", json={"notes": "x"}
    )

    def cases_for(name: str, data: bytes) -> dict[str, Any]:
        up = api.post("/api/upload", files={"file": (name, data, "text/csv")}).json()
        return api.get(f"/api/sessions/{up['session_id']}/cases").json()["cases"]

    same = (PRESETS / "combined_demo.csv").read_bytes()
    assert list(cases_for("renamed.csv", same)) == [ring["ring_id"]]
    other = (PRESETS / "preset_smurfing.csv").read_bytes()
    assert cases_for("combined_demo.csv", other) == {}


def test_a_case_follows_its_accounts_not_the_ring_letter() -> None:
    store = CaseStore(":memory:")
    ring = {"ring_id": "RING-A", "label": "Ring A", "pattern_type": "MIXED", "total_volume": 1.0}
    members = ("a", "b", "c", "d")
    saved = store.save_case(
        "ds", "Data", None, {**ring, "account_ids": members}, [("RING-A", members)], None, "note"
    )
    # Other thresholds: the letters moved and the ring lost one account.
    rings = [("RING-A", ("x", "y", "z")), ("RING-B", ("a", "b", "c"))]
    assert {k: v["case_id"] for k, v in store.match_cases("ds", rings).items()} == {
        "RING-B": saved["case_id"]
    }
    assert store.match_cases("ds", [("RING-A", ("a", "x", "y", "z"))]) == {}
    # A ring that split in two: the bigger share keeps the case, the other one starts empty.
    split = [("RING-A", ("a", "b")), ("RING-B", ("a", "b", "c", "e"))]
    assert set(store.match_cases("ds", split)) == {"RING-B"}


def test_fingerprint_depends_on_content_only() -> None:
    df = load_transactions(PRESETS / "preset_smurfing.csv").df
    assert dataset_fingerprint(df) == dataset_fingerprint(df.copy())
    changed = df.copy()
    changed.loc[changed.index[0], "amount"] += 1
    assert dataset_fingerprint(changed) != dataset_fingerprint(df)


# --------------------------------------------------------------------------- audit


def test_every_change_is_audited_once_and_reversals_are_kept(api: TestClient) -> None:
    demo = analyse(api)
    sid, ring = demo["session_id"], demo["rings"][0]
    url = f"/api/sessions/{sid}/rings/{ring['ring_id']}/case"
    for body in ({"status": "UNDER_REVIEW"}, {"status": "UNDER_REVIEW"}, {"notes": "n1"}):
        api.post(url, json=body)
    account = ring["account_ids"][0]
    for verdict in ("CONFIRMED_FRAUD", "CONFIRMED_FRAUD", "FALSE_POSITIVE"):
        give(api, sid, account, verdict)
    audit = api.get("/api/audit").json()
    assert [e["action"] for e in reversed(audit)] == [
        "CASE_OPENED",
        "STATUS_CHANGED",
        "NOTES_CHANGED",
        "VERDICT_GIVEN",
        "VERDICT_WITHDRAWN",
    ]
    assert audit[0]["detail"]["from"] == "CONFIRMED_FRAUD"
    case_id = api.get("/api/cases").json()[0]["case_id"]
    assert len(api.get("/api/audit", params={"case_id": case_id}).json()) == 3


def test_the_audit_trail_cannot_be_edited(api: TestClient, file_settings: Settings) -> None:
    demo = analyse(api)
    give(api, demo["session_id"], demo["nodes"][0]["id"], "FALSE_POSITIVE")
    conn = sqlite3.connect(file_settings.db_path)
    for sql in ("DELETE FROM audit", "UPDATE audit SET actor = 'someone else'"):
        with pytest.raises(sqlite3.IntegrityError, match="append-only"):
            conn.execute(sql)
    conn.close()


def test_start_fresh_clears_this_dataset_only_and_keeps_the_audit(api: TestClient) -> None:
    demo, other = analyse(api), analyse(api, "preset_smurfing")
    for r in (demo, other):
        ring = r["rings"][0]
        api.post(
            f"/api/sessions/{r['session_id']}/rings/{ring['ring_id']}/case", json={"notes": "x"}
        )
        give(api, r["session_id"], ring["account_ids"][0], "CONFIRMED_FRAUD")
    before = len(api.get("/api/audit").json())
    counts = api.post(f"/api/sessions/{demo['session_id']}/start-fresh").json()
    assert counts == {"cases": 1, "verdicts": 1}
    assert [c["dataset_name"] for c in api.get("/api/cases").json()] == ["Smurfing ring"]
    assert status_of(analyse(api), demo["rings"][0]["account_ids"][0]) == "UNREVIEWED"
    account = other["rings"][0]["account_ids"][0]
    assert status_of(analyse(api, "preset_smurfing"), account) == "CONFIRMED_FRAUD"
    assert len(api.get("/api/audit").json()) == before + 1


def test_bad_case_requests_are_rejected(api: TestClient) -> None:
    sid = analyse(api)["session_id"]
    assert api.post(f"/api/sessions/{sid}/rings/RING-Z/case", json={}).status_code == 404
    bad = api.post(f"/api/sessions/{sid}/rings/RING-A/case", json={"status": "DONE"})
    assert bad.status_code == 422
    assert api.get("/api/cases").json() == []


# --------------------------------------------------------------------------- learning

GOOD = {"f1": 0.8, "fpr": 0.005, "fp": 40}


@pytest.mark.parametrize(
    ("loss", "candidate", "promoted", "reason"),
    [
        ((0.3, 0.2), {}, True, "Better on unseen"),
        ((0.3, 0.3), {}, False, "did not predict unseen"),
        ((5.8, 5.4), {}, False, "contradict the current model"),
        ((0.3, 0.2), {"f1": 0.79}, False, "Worse on general data"),
        ((0.3, 0.2), {"fpr": 0.006, "fp": 48}, False, "More false alarms"),
    ],
)
def test_the_promotion_rule(
    loss: tuple[float, float], candidate: dict[str, float], promoted: bool, reason: str
) -> None:
    result = decide(
        {"current": loss[0], "candidate": loss[1]},
        {"current": GOOD, "candidate": {**GOOD, **candidate}},
    )
    assert result[0] is promoted
    assert reason in result[1]


def test_the_gate_datasets_are_used_for_nothing_else() -> None:
    s = settings.seeds
    others = {
        *(seed for seed, _ in tm.training_jobs()),
        *s.stealth_validation,
        *s.held_out,
        *s.difficulty_eval,
        s.demo,
        s.benchmark,
    }
    assert not others & set(s.learning_gate)


def test_shipped_corpus_reproduces_the_shipped_model() -> None:
    clf, stats = tm.train(*tm.load_corpus())
    model = tm.wrap(clf)
    shipped = learning.tm.MODEL_PATH.read_bytes()
    assert bytes(model.booster.save_raw("json")) == shipped
    assert stats["rows"] == 133_452


def test_training_needs_enough_verdicts_from_more_than_one_ring(api: TestClient) -> None:
    demo = analyse(api)
    members = demo["rings"][0]["account_ids"]
    for account in members[:4]:
        give(api, demo["session_id"], account, "CONFIRMED_FRAUD")
    r = api.post("/api/learning/train")
    assert r.status_code == 409
    assert "at least 5 verdicts" in r.json()["error"]["message"]
    give(api, demo["session_id"], members[4], "CONFIRMED_FRAUD")
    r = api.post("/api/learning/train")
    assert (r.status_code, "one ring" in r.json()["error"]["message"]) == (409, True)


def review_all_flagged(c: TestClient, preset: str) -> dict[str, Any]:
    """An analyst who judges every flagged account correctly."""
    result = analyse(c, preset)
    accounts = TRUTH[preset]["accounts"]
    for n in result["nodes"]:
        if n["risk_tier"] != "LOW":
            illicit = accounts.get(n["id"], {}).get("label") == "ILLICIT"
            verdict = "CONFIRMED_FRAUD" if illicit else "FALSE_POSITIVE"
            give(c, result["session_id"], n["id"], verdict)
    return result


def test_a_better_candidate_replaces_the_model_and_can_be_reverted(
    file_settings: Settings,
) -> None:
    app = create_app(file_settings)
    with TestClient(app) as c:
        review_all_flagged(c, "preset_delivery_riders")
        old_session = analyse(c)["session_id"]
        assert c.post("/api/learning/train").status_code == 202
        app.state.learning.wait(120)
        status = c.get("/api/learning").json()
        assert status["error"] is None
        run = status["runs"][0]
        assert run["promoted"], run["report"]
        report = run["report"]
        assert report["verdict_loss"]["candidate"] < report["verdict_loss"]["current"]
        assert report["gate"]["candidate"]["f1"] >= report["gate"]["current"]["f1"]
        assert status["active_version"] == run["version"] != status["shipped_version"]
        assert "already learned" in status["blocked_reason"]
        card = c.get("/api/model").json()
        assert card["model_version"] == run["version"]
        assert card["learned_from_verdicts"] == report["verdicts"]
        # The dataset it learned from is no longer a fair test; another one still is.
        riders = analyse(c, "preset_delivery_riders")["session_id"]
        assert c.get(f"/api/sessions/{riders}/evaluation").json()["held_out"] is False
        demo = analyse(c)["session_id"]
        assert c.get(f"/api/sessions/{demo}/evaluation").json()["held_out"] is True
        # A session opened before the switch keeps its own model when it is re-scored.
        c.post(
            "/api/analyze",
            json={"session_id": old_session, "thresholds": {"risk_threshold": 70}},
        )
        state = app.state.sessions.get(old_session)
        assert state.scored.model_version == status["shipped_version"]
    with TestClient(create_app(file_settings)) as c:
        assert c.get("/api/learning").json()["active_version"] == run["version"]
        assert c.post("/api/learning/revert").json()["active_version"] == status["shipped_version"]
        assert c.get("/api/model").json()["learned_from_verdicts"] == 0
        actions = [e["action"] for e in c.get("/api/audit", params={"limit": 2}).json()]
        assert actions == ["MODEL_REVERTED", "MODEL_PROMOTED"]


def test_a_worse_candidate_is_recorded_and_not_used(
    file_settings: Settings,
) -> None:
    """Every verdict is wrong here, so the candidate must fail the tests."""
    app = create_app(file_settings)
    with TestClient(app) as c:
        result = analyse(c)
        for n in result["nodes"]:
            if n["risk_tier"] == "HIGH":
                give(c, result["session_id"], n["id"], "FALSE_POSITIVE")
        c.post("/api/learning/train")
        app.state.learning.wait(120)
        status = c.get("/api/learning").json()
        assert status["error"] is None
        assert status["runs"][0]["promoted"] is False
        assert status["active_version"] == status["shipped_version"]


def test_evaluation_ignores_verdicts(api: TestClient) -> None:
    demo = analyse(api)
    url = f"/api/sessions/{demo['session_id']}/evaluation"
    before = api.get(url).json()["metrics"]
    for account in demo["rings"][0]["account_ids"][:3]:
        give(api, demo["session_id"], account, "FALSE_POSITIVE")
    assert api.get(url).json()["metrics"] == before
