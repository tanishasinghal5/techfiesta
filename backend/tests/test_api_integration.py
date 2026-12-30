"""Step 3.1 tests: presets, analyze, upload, re-score, LRU sessions and the response contract."""

from __future__ import annotations

import json
import threading
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.models.schemas import AnalysisResult
from app.services import pipeline
from app.services.session_store import SessionState, SessionStore

PRESET_DIR = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
HEADER = "transaction_id,sender_id,receiver_id,amount,timestamp,device_id,ip_hash,channel\n"
STAGES = {
    "csv_load",
    "graph_build",
    "base_features",
    "communities",
    "cycle_detection",
    "pattern_detection",
    "ml_scoring",
    "choke_points",
    "serialisation",
}


def _envelope(resp: Any, status: int, code: str) -> dict[str, Any]:
    assert resp.status_code == status, resp.text
    body = resp.json()
    assert set(body) == {"error"}
    assert set(body["error"]) == {"code", "message", "details"}
    assert body["error"]["code"] == code
    return body["error"]


def _analyze(client: TestClient, **body: Any) -> dict[str, Any]:
    resp = client.post("/api/analyze", json=body)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _small_csv(n: int = 12) -> bytes:
    rows = [
        f"T{i},acct{i % 4}@upi,acct{(i + 1) % 4}@upi,{100 + i}.00,2026-11-01T00:{i:02d}:00Z,"
        f"D{i % 4},IP{i % 4},UPI"
        for i in range(n)
    ]
    return (HEADER + "\n".join(rows) + "\n").encode()


@pytest.fixture(scope="module")
def demo(client_module: TestClient) -> dict[str, Any]:
    return _analyze(client_module, preset_id="combined_demo")


@pytest.fixture(scope="module")
def client_module() -> Any:
    from app.config import DEFAULT_ALLOWED_ORIGINS, Limits, Settings
    from app.main import create_app

    cfg = Settings(allowed_origins=DEFAULT_ALLOWED_ORIGINS, log_level="WARNING", limits=Limits())
    with TestClient(create_app(cfg), raise_server_exceptions=False) as c:
        yield c


# --------------------------------------------------------------------------- presets / analyze


def test_ac1_presets_listed(client: TestClient) -> None:
    resp = client.get("/api/presets")
    assert resp.status_code == 200
    presets = resp.json()
    assert [p["id"] for p in presets] == [
        "combined_demo",
        "preset_smurfing",
        "preset_layering_cycle",
        "preset_shared_device",
        "preset_hidden_rings",
        "preset_delivery_riders",
    ]
    for p in presets:
        assert set(p) == {"id", "name", "description", "transaction_count"}
        assert p["name"] and p["description"]
        lines = (PRESET_DIR / f"{p['id']}.csv").read_text().count("\n") - 1
        assert p["transaction_count"] == lines


def test_ac1_combined_demo_has_three_rings_and_full_contract(demo: dict[str, Any]) -> None:
    assert demo["summary"]["detected_rings"] >= 3
    assert len(demo["rings"]) == demo["summary"]["detected_rings"]
    assert {r["pattern_type"] for r in demo["rings"]} == {
        "SMURFING",
        "CIRCULAR_LAYERING",
        "SHARED_DEVICE_SYNDICATE",
    }
    s = demo["summary"]
    assert s["total_transactions"] == 1790 == len(demo["edges"])
    assert s["total_accounts"] == len(demo["nodes"])
    assert s["flagged_accounts"] == sum(n["risk_tier"] != "LOW" for n in demo["nodes"])
    assert set(s["stage_timings_ms"]) == STAGES
    assert s["processing_time_ms"] == pytest.approx(sum(s["stage_timings_ms"].values()), abs=0.05)
    assert s["thresholds"] == {
        "risk_threshold": 75.0,
        "dwell_threshold_mins": 10.0,
        "pass_through_threshold": 0.85,
    }
    assert s["model_version"] == "mule-xgb-3.0.0"
    assert s["time_bounds"]["min_epoch"] <= s["time_bounds"]["max_epoch"]
    for ring in demo["rings"]:
        assert len(ring["choke_point_ids"]) == 2
        assert set(ring["choke_point_ids"]) <= set(ring["account_ids"])


def test_nfr05_response_has_no_nan_and_round_trips(demo: dict[str, Any]) -> None:
    text = json.dumps(demo, allow_nan=False)
    parsed = AnalysisResult.model_validate_json(text)
    assert json.loads(parsed.model_dump_json()) == demo


def test_ac1_nodes_edges_and_links_follow_the_contract(demo: dict[str, Any]) -> None:
    nodes = {n["id"]: n for n in demo["nodes"]}
    flagged = {a for a, n in nodes.items() if n["risk_tier"] != "LOW"}
    for n in demo["nodes"]:
        assert 1 <= len(n["shap_reasons"]) <= 3
        impacts = [abs(r["impact"]) for r in n["shap_reasons"]]
        assert impacts == sorted(impacts, reverse=True)
        assert n["analyst_status"] == "UNREVIEWED"
        if n["ring_id"] is not None:
            assert n["id"] in flagged  # rings are built from flagged accounts only
    tainted = 0.0
    for e in demo["edges"]:
        assert e["is_suspicious"] == (e["source"] in flagged and e["target"] in flagged)
        tainted += e["amount"] if e["is_suspicious"] else 0.0
        assert e["timestamp"].endswith("Z")
        if e["edge_type"] in {"RING", "CYCLE"}:
            assert nodes[e["source"]]["ring_id"] is not None
    assert demo["summary"]["total_tainted_volume"] == pytest.approx(tainted, abs=0.01)
    assert any(e["edge_type"] == "CYCLE" for e in demo["edges"])
    chokes = {a for r in demo["rings"] for a in r["choke_point_ids"]}
    assert chokes == {a for a, n in nodes.items() if n["is_choke_point"]}
    for link in demo["device_links"]:
        assert link["shared_type"] in {"DEVICE", "IP"}
        assert len(link["shared_value"]) == 16  # hashed, never the raw id
        assert link["source"] in nodes and link["target"] in nodes


# --------------------------------------------------------------------------- upload


def test_ac1_valid_upload_returns_200_and_a_session(client: TestClient) -> None:
    data = (PRESET_DIR / "preset_smurfing.csv").read_bytes()
    resp = client.post(
        "/api/upload",
        files={"file": ("smurf.csv", data, "text/csv")},
        data={"risk_threshold": "80"},
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["summary"]["total_transactions"] == 654
    assert body["summary"]["thresholds"]["risk_threshold"] == 80.0
    assert body["summary"]["stage_timings_ms"]["csv_load"] > 0
    again = _analyze(client, session_id=body["session_id"])
    assert again["session_id"] == body["session_id"]


def test_ac1_tiny_upload_with_few_accounts_is_safe(client: TestClient) -> None:
    resp = client.post("/api/upload", files={"file": ("t.csv", _small_csv(), "text/csv")})
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["summary"]["total_accounts"] == 4
    json.dumps(body, allow_nan=False)


def test_nfr02_corrupt_csv_returns_422_with_row_details(client: TestClient) -> None:
    bad = _small_csv().replace(b"105.00", b"-5", 1).replace(b"107.00", b"abc", 1)
    err = _envelope(
        client.post("/api/upload", files={"file": ("bad.csv", bad, "text/csv")}),
        422,
        "CSV_INVALID",
    )
    assert 1 <= len(err["details"]) <= 20
    assert all("row" in d for d in err["details"])


def test_nfr02_wrong_header_returns_422(client: TestClient) -> None:
    resp = client.post("/api/upload", files={"file": ("x.csv", b"a,b,c\n1,2,3\n", "text/csv")})
    _envelope(resp, 422, "CSV_HEADER")


def test_nfr02_oversize_upload_returns_413(client: TestClient) -> None:
    big = HEADER.encode() + b"x" * (10 * 1024 * 1024)
    err = _envelope(
        client.post("/api/upload", files={"file": ("big.csv", big, "text/csv")}),
        413,
        "CSV_TOO_LARGE",
    )
    assert err["details"] == [{"max_bytes": 10 * 1024 * 1024}]


def test_nfr02_upload_without_file_or_bad_threshold_is_422(client: TestClient) -> None:
    _envelope(client.post("/api/upload"), 422, "VALIDATION_ERROR")
    resp = client.post(
        "/api/upload",
        files={"file": ("t.csv", _small_csv(), "text/csv")},
        data={"dwell_threshold_mins": "0.5"},
    )
    err = _envelope(resp, 422, "VALIDATION_ERROR")
    assert err["details"][0]["loc"] == ["dwell_threshold_mins"]


# --------------------------------------------------------------------------- re-score


def test_ac1_rescore_changes_tiers_without_rebuilding_graph(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls = {"n": 0}
    real = pipeline.build_graph

    def spy(*args: Any, **kwargs: Any) -> Any:
        calls["n"] += 1
        return real(*args, **kwargs)

    monkeypatch.setattr(pipeline, "build_graph", spy)
    first = _analyze(client, preset_id="combined_demo")
    assert calls["n"] == 1
    second = _analyze(
        client,
        session_id=first["session_id"],
        thresholds={"risk_threshold": 95, "dwell_threshold_mins": 1},
    )
    assert calls["n"] == 1  # no rebuild
    assert second["session_id"] == first["session_id"]
    assert set(second["summary"]["stage_timings_ms"]) == {
        "ml_scoring",
        "choke_points",
        "serialisation",
    }
    high = lambda r: {n["id"] for n in r["nodes"] if n["risk_tier"] == "HIGH"}  # noqa: E731
    assert high(second) < high(first)
    assert second["summary"]["thresholds"] == {
        "risk_threshold": 95.0,
        "dwell_threshold_mins": 1.0,
        "pass_through_threshold": 0.85,
    }
    # Omitted thresholds keep the session's current values.
    third = _analyze(client, session_id=first["session_id"], thresholds={"risk_threshold": 75})
    assert third["summary"]["thresholds"]["dwell_threshold_mins"] == 1.0
    assert calls["n"] == 1


# --------------------------------------------------------------------------- validation


@pytest.mark.parametrize(
    ("body", "code"),
    [
        ({"preset_id": "combined_demo", "session_id": "abc"}, "VALIDATION_ERROR"),
        ({}, "VALIDATION_ERROR"),
        ({"preset_id": "combined_demo", "extra": 1}, "VALIDATION_ERROR"),
        ({"preset_id": "combined_demo", "thresholds": {"risk_threshold": 30}}, "VALIDATION_ERROR"),
        (
            {"preset_id": "combined_demo", "thresholds": {"pass_through_threshold": 1.5}},
            "VALIDATION_ERROR",
        ),
        (
            {"preset_id": "combined_demo", "thresholds": {"risk_threshold": "80"}},
            "VALIDATION_ERROR",
        ),
        ({"preset_id": "combined_demo", "thresholds": {"bogus": 1}}, "VALIDATION_ERROR"),
        ({"preset_id": 5}, "VALIDATION_ERROR"),
    ],
)
def test_nfr02_invalid_analyze_body_is_422(
    client: TestClient, body: dict[str, Any], code: str
) -> None:
    _envelope(client.post("/api/analyze", json=body), 422, code)


def test_nfr02_unknown_preset_and_session_are_404(client: TestClient) -> None:
    _envelope(client.post("/api/analyze", json={"preset_id": "nope"}), 404, "PRESET_NOT_FOUND")
    _envelope(client.post("/api/analyze", json={"session_id": "nope"}), 404, "SESSION_NOT_FOUND")


def test_nfr02_malformed_json_is_422(client: TestClient) -> None:
    resp = client.post(
        "/api/analyze", content=b"{not json", headers={"Content-Type": "application/json"}
    )
    _envelope(resp, 422, "VALIDATION_ERROR")


# --------------------------------------------------------------------------- sessions


def test_nfr03_sixth_session_evicts_the_first(client: TestClient) -> None:
    ids = [_analyze(client, preset_id="preset_smurfing")["session_id"] for _ in range(6)]
    assert len(set(ids)) == 6
    _envelope(client.post("/api/analyze", json={"session_id": ids[0]}), 404, "SESSION_NOT_FOUND")
    for sid in ids[1:]:
        assert _analyze(client, session_id=sid)["session_id"] == sid


def _state(sid: str) -> SessionState:
    return SessionState(
        session_id=sid,
        df=None,  # type: ignore[arg-type]
        patterns=None,  # type: ignore[arg-type]
        iso_norm=None,
        scored=None,  # type: ignore[arg-type]
        thresholds=None,  # type: ignore[arg-type]
    )


def test_nfr03_lru_order_get_refreshes_and_delete() -> None:
    store = SessionStore(max_size=2)
    store.put(_state("a"))
    store.put(_state("b"))
    assert store.get("a") is not None  # a is now most recent
    assert store.put(_state("c")) == ["b"]
    assert store.ids() == ["a", "c"]
    assert store.delete("a") and not store.delete("a")
    assert len(store) == 1
    with pytest.raises(ValueError, match="max_size"):
        SessionStore(max_size=0)


def test_nfr03_concurrent_put_and_get_is_safe() -> None:
    store = SessionStore(max_size=5)
    errors: list[BaseException] = []

    def worker(n: int) -> None:
        try:
            for i in range(300):
                sid = f"{n}-{i}"
                store.put(_state(sid))
                got = store.get(sid)
                assert got is None or got.session_id == sid
                assert len(store) <= 5
        except BaseException as exc:
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(n,)) for n in range(8)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert len(store) == 5
    assert len(set(store.ids())) == 5


# --------------------------------------------------------------------------- Step 3.2: trail


@pytest.fixture
def session(client: TestClient) -> dict[str, Any]:
    return _analyze(client, preset_id="combined_demo")


def _ring(result: dict[str, Any], pattern: str) -> dict[str, Any]:
    return next(r for r in result["rings"] if r["pattern_type"] == pattern)


def _check_trails(trails: list[dict[str, Any]], account: str, max_depth: int, up: bool) -> None:
    assert len(trails) <= 25
    window = 48 * 3600
    for t in trails:
        assert 1 <= t["depth"] <= max_depth
        assert len(t["accounts"]) == t["depth"] + 1 == len(t["epochs"]) + 1
        assert len(set(t["accounts"])) == len(t["accounts"])
        assert t["epochs"] == sorted(t["epochs"])
        assert t["epochs"][-1] - t["epochs"][0] <= window
        assert t["volume"] == pytest.approx(sum(t["amounts"]))
        assert (t["accounts"][-1] if up else t["accounts"][0]) == account


def test_fr03_trail_endpoint_returns_chronological_paths(
    client: TestClient, session: dict[str, Any]
) -> None:
    sid = session["session_id"]
    layering = _ring(session, "CIRCULAR_LAYERING")
    for account in layering["account_ids"]:
        for depth in (5, 2):
            resp = client.get(f"/api/sessions/{sid}/nodes/{account}/trail?max_depth={depth}")
            assert resp.status_code == 200, resp.text
            body = resp.json()
            assert body["account_id"] == account
            _check_trails(body["upstream"], account, depth, up=True)
            _check_trails(body["downstream"], account, depth, up=False)
    origin = _ring(session, "SMURFING")["choke_point_ids"]
    deepest = max(
        t["depth"]
        for a in origin
        for t in client.get(f"/api/sessions/{sid}/nodes/{a}/trail").json()["downstream"]
    )
    assert deepest >= 2


@pytest.mark.parametrize("depth", ["0", "6", "x"])
def test_fr03_trail_depth_outside_1_to_5_is_422(
    client: TestClient, session: dict[str, Any], depth: str
) -> None:
    account = session["nodes"][0]["id"]
    resp = client.get(
        f"/api/sessions/{session['session_id']}/nodes/{account}/trail?max_depth={depth}"
    )
    _envelope(resp, 422, "VALIDATION_ERROR")


def test_fr03_trail_unknown_session_or_account_is_404(
    client: TestClient, session: dict[str, Any]
) -> None:
    account = session["nodes"][0]["id"]
    _envelope(client.get(f"/api/sessions/nope/nodes/{account}/trail"), 404, "SESSION_NOT_FOUND")
    _envelope(
        client.get(f"/api/sessions/{session['session_id']}/nodes/ghost@upi/trail"),
        404,
        "ACCOUNT_NOT_FOUND",
    )


# --------------------------------------------------------------------------- Step 3.2: freeze


def test_fr08_freeze_choke_points_blocks_flow(client: TestClient, session: dict[str, Any]) -> None:
    sid = session["session_id"]
    smurf = _ring(session, "SMURFING")
    resp = client.post(
        f"/api/sessions/{sid}/simulate-freeze", json={"account_ids": smurf["choke_point_ids"]}
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["frozen_ids"] == smurf["choke_point_ids"]
    assert body["flow_blocked_pct"] > 0
    assert body["severed_edge_ids"]
    per = {r["ring_id"]: r for r in body["per_ring"]}
    assert per[smurf["ring_id"]]["flow_blocked_pct"] >= 75.0
    assert len(per) == len(session["rings"])
    edge_ids = {e["id"] for e in session["edges"]}
    assert set(body["severed_edge_ids"]) | set(body["starved_edge_ids"]) <= edge_ids
    assert not set(body["severed_edge_ids"]) & set(body["starved_edge_ids"])
    json.dumps(body, allow_nan=False)


def test_fr08_freeze_auto_k(client: TestClient, session: dict[str, Any]) -> None:
    sid = session["session_id"]
    body = client.post(f"/api/sessions/{sid}/simulate-freeze", json={"auto_k": 2}).json()
    assert len(body["frozen_ids"]) == 2
    assert body["flow_blocked_pct"] > 0


@pytest.mark.parametrize(
    "body",
    [
        {"account_ids": [f"a{i}" for i in range(6)]},
        {"account_ids": []},
        {"auto_k": 0},
        {"auto_k": 6},
        {"auto_k": 2, "account_ids": ["a"]},
        {},
        {"account_ids": ["a"], "extra": True},
    ],
)
def test_fr08_freeze_invalid_body_is_422(
    client: TestClient, session: dict[str, Any], body: dict[str, Any]
) -> None:
    resp = client.post(f"/api/sessions/{session['session_id']}/simulate-freeze", json=body)
    _envelope(resp, 422, "VALIDATION_ERROR")


def test_fr08_freeze_unknown_session_or_account_is_404(
    client: TestClient, session: dict[str, Any]
) -> None:
    body = {"account_ids": ["ghost@upi"]}
    _envelope(
        client.post("/api/sessions/nope/simulate-freeze", json=body), 404, "SESSION_NOT_FOUND"
    )
    err = _envelope(
        client.post(f"/api/sessions/{session['session_id']}/simulate-freeze", json=body),
        404,
        "ACCOUNT_NOT_FOUND",
    )
    assert err["details"] == [{"account_id": "ghost@upi"}]


# --------------------------------------------------------------------------- Step 3.2: feedback


def _feedback(client: TestClient, sid: str, account: str, verdict: str) -> dict[str, Any]:
    resp = client.post(
        f"/api/sessions/{sid}/feedback", json={"account_id": account, "verdict": verdict}
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def _children(result: dict[str, Any]) -> dict[str, set[str]]:
    out: dict[str, set[str]] = {}
    for e in result["edges"]:
        out.setdefault(e["source"], set()).add(e["target"])
    return out


def _scores(client: TestClient, sid: str) -> dict[str, dict[str, Any]]:
    return {n["id"]: n for n in _analyze(client, session_id=sid)["nodes"]}


def test_fr08_confirmed_fraud_pins_and_propagates(
    client: TestClient, session: dict[str, Any]
) -> None:
    sid = session["session_id"]
    nodes = {n["id"]: n for n in session["nodes"]}
    children = _children(session)
    account, child = next(
        (a, c)
        for a, n in nodes.items()
        if n["risk_tier"] == "LOW"
        for c in sorted(children.get(a, ()))
        if nodes[c]["metrics"]["propagated_risk"] < 40
    )
    body = _feedback(client, sid, account, "CONFIRMED_FRAUD")
    updated = {n["id"]: n for n in body["updated_nodes"]}
    assert updated[account]["risk_score"] >= 95
    assert updated[account]["analyst_status"] == "CONFIRMED_FRAUD"
    assert updated[account]["risk_tier"] == "HIGH"
    assert updated[child]["metrics"]["propagated_risk"] > nodes[child]["metrics"]["propagated_risk"]
    assert body["summary"]["flagged_accounts"] == session["summary"]["flagged_accounts"] + 1
    assert set(body["summary"]["stage_timings_ms"]) == {"feedback", "serialisation"}
    # Idempotent: the same verdict again changes nothing.
    again = _feedback(client, sid, account, "CONFIRMED_FRAUD")
    assert again["updated_nodes"] == []
    assert again["summary"]["flagged_accounts"] == body["summary"]["flagged_accounts"]
    # The pin survives a threshold re-score.
    rescored = _scores(client, sid)
    assert rescored[account]["risk_score"] >= 95
    assert rescored[account]["analyst_status"] == "CONFIRMED_FRAUD"
    # The opposite verdict reverses the pin and restores every original score.
    _feedback(client, sid, account, "FALSE_POSITIVE")
    restored = _scores(client, sid)
    for a, n in nodes.items():
        assert restored[a]["risk_score"] == pytest.approx(n["risk_score"])
        assert restored[a]["metrics"]["propagated_risk"] == pytest.approx(
            n["metrics"]["propagated_risk"]
        )
    assert restored[account]["analyst_status"] == "UNREVIEWED"


def test_fr08_false_positive_drops_score_and_removes_propagation(
    client: TestClient, session: dict[str, Any]
) -> None:
    sid = session["session_id"]
    nodes = {n["id"]: n for n in session["nodes"]}
    smurf = _ring(session, "SMURFING")
    origin = next(a for a in smurf["account_ids"] if nodes[a]["role"] == "ORIGINATOR")
    assert nodes[origin]["risk_tier"] == "HIGH"
    mules = sorted(_children(session)[origin])
    body = _feedback(client, sid, origin, "FALSE_POSITIVE")
    updated = {n["id"]: n for n in body["updated_nodes"]}
    assert updated[origin]["risk_score"] <= 25
    assert updated[origin]["risk_tier"] == "LOW"
    assert updated[origin]["analyst_status"] == "FALSE_POSITIVE"
    for mule in mules:
        before = nodes[mule]["metrics"]["propagated_risk"]
        assert before > 0
        assert updated[mule]["metrics"]["propagated_risk"] < before
    after = _analyze(client, session_id=sid)
    ring = next(r for r in after["rings"] if r["ring_id"] == smurf["ring_id"])
    assert ring["avg_risk_score"] < smurf["avg_risk_score"]
    _feedback(client, sid, origin, "CONFIRMED_FRAUD")  # opposite verdict restores
    assert _scores(client, sid)[origin]["risk_score"] == pytest.approx(nodes[origin]["risk_score"])


def test_fr08_feedback_validation_and_404(client: TestClient, session: dict[str, Any]) -> None:
    sid = session["session_id"]
    account = session["nodes"][0]["id"]
    url = f"/api/sessions/{sid}/feedback"
    _envelope(
        client.post(url, json={"account_id": account, "verdict": "MAYBE"}), 422, "VALIDATION_ERROR"
    )
    _envelope(client.post(url, json={"account_id": account}), 422, "VALIDATION_ERROR")
    _envelope(
        client.post(url, json={"account_id": "ghost@upi", "verdict": "CONFIRMED_FRAUD"}),
        404,
        "ACCOUNT_NOT_FOUND",
    )
    _envelope(
        client.post(
            "/api/sessions/nope/feedback", json={"account_id": account, "verdict": "FALSE_POSITIVE"}
        ),
        404,
        "SESSION_NOT_FOUND",
    )


# --------------------------------------------------------------------------- Step 3.2: latency


def test_nfr01_interactive_endpoints_under_250ms_warm(
    client: TestClient, session: dict[str, Any]
) -> None:
    import statistics
    import time

    sid = session["session_id"]
    smurf = _ring(session, "SMURFING")
    account = smurf["choke_point_ids"][0]
    calls = {
        "trail": lambda: client.get(f"/api/sessions/{sid}/nodes/{account}/trail"),
        "freeze": lambda: client.post(
            f"/api/sessions/{sid}/simulate-freeze", json={"account_ids": smurf["choke_point_ids"]}
        ),
        "feedback": lambda: client.post(
            f"/api/sessions/{sid}/feedback",
            json={"account_id": account, "verdict": "CONFIRMED_FRAUD"},
        ),
    }
    for name, call in calls.items():
        call()
        times = []
        for _ in range(5):
            start = time.perf_counter()
            assert call().status_code == 200
            times.append((time.perf_counter() - start) * 1000)
        assert statistics.median(times) < 250, (name, times)


# --------------------------------------------------------------------------- contract freeze


def test_contract_openapi_matches_frozen_docs(client: TestClient) -> None:
    frozen = Path(__file__).resolve().parents[2] / "docs" / "openapi.json"
    live = client.get("/openapi.json").json()
    assert json.loads(frozen.read_text(encoding="utf-8")) == live, (
        "API contract changed: run `python -m app.export_openapi` and log the change in status.md"
    )


def test_contract_export_writes_the_live_schema(tmp_path: Path, client: TestClient) -> None:
    from app.export_openapi import main

    out = tmp_path / "openapi.json"
    assert main(["--out", str(out)]) == 0
    assert json.loads(out.read_text(encoding="utf-8")) == client.get("/openapi.json").json()


@pytest.mark.parametrize(
    ("score", "verdict", "expected"),
    [
        (50.0, "CONFIRMED_FRAUD", 95.0),
        (90.0, "CONFIRMED_FRAUD", 100.0),
        (90.0, "FALSE_POSITIVE", 25.0),
        (55.0, "FALSE_POSITIVE", 15.0),
        (30.0, "FALSE_POSITIVE", 0.0),
    ],
)
def test_fr08_pin_formula_matches_spec(score: float, verdict: str, expected: float) -> None:
    from app.services.ml_scorer import apply_pin

    assert apply_pin(score, verdict) == pytest.approx(expected)


def test_fr08_unknown_verdict_raises() -> None:
    from app.services.ml_scorer import apply_pin

    with pytest.raises(ValueError, match="verdict"):
        apply_pin(50.0, "MAYBE")


def test_fr02_detected_cycles_counts_only_fully_flagged_loops(client: TestClient) -> None:
    layering = _analyze(client, preset_id="preset_layering_cycle")
    smurfing = _analyze(client, preset_id="preset_smurfing")
    assert layering["summary"]["detected_cycles"] >= 1
    assert smurfing["summary"]["detected_cycles"] == 0
    flagged = {n["id"] for n in layering["nodes"] if n["risk_tier"] != "LOW"}
    for ring in layering["rings"]:
        for path in ring["cycle_paths"]:
            assert set(path) <= flagged
