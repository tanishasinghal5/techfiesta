"""v1.3 tests: "What would clear this account?" re-scoring, sentences and endpoints."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from app.config import Thresholds
from app.services import pipeline
from app.services.counterfactual import (
    BEHAVIOURS,
    UPSTREAM,
    UnknownAccountError,
    explain_clearance,
    explain_ring,
)
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.session_store import SessionState


@pytest.fixture(scope="module")
def demo() -> SessionState:
    loaded, _ = pipeline.load_preset("combined_demo")
    return pipeline.run_analysis(loaded.df, source_id="combined_demo")


def test_every_model_feature_belongs_to_exactly_one_behaviour() -> None:
    used = [f for b in BEHAVIOURS for f in b.features]
    assert sorted(used) == sorted(FEATURE_COLUMNS)


def test_unchanged_accounts_reproduce_their_analysis_score(demo: SessionState) -> None:
    nodes = demo.scored.nodes
    low = nodes.index[nodes["risk_tier"] == "LOW"][:20]
    for account in [*nodes.index[nodes["risk_tier"] != "LOW"], *low]:
        out = explain_clearance(demo, account)
        assert out["model_score"] == pytest.approx(nodes.loc[account, "risk_score"], abs=1e-6)
        assert out["model_tier"] == nodes.loc[account, "risk_tier"]


def test_a_smurfing_mule_is_cleared_by_holding_money_longer(demo: SessionState) -> None:
    ring = next(r for r in demo.scored.rings if r.pattern_type == "SMURFING")
    mules = [a for a in ring.account_ids if demo.scored.nodes.loc[a, "role"] == "MULE"]
    out = explain_clearance(demo, mules[0])
    assert out["signals"][0]["id"] == "holding_time" and out["signals"][0]["clears"]
    assert out["clears_with"] == ["holding_time"]
    assert out["cleared_score"] < out["flag_line"] <= out["model_score"]
    assert "hours or longer" in out["summary"]


def test_clearing_set_is_consistent_and_signals_are_ranked(demo: SessionState) -> None:
    nodes = demo.scored.nodes
    for account in nodes.index[nodes["risk_tier"] != "LOW"]:
        out = explain_clearance(demo, account)
        drops = [s["drop"] for s in out["signals"]]
        assert drops == sorted(drops, reverse=True)
        if any(s["clears"] for s in out["signals"]):
            assert len(out["clears_with"]) == 1
        assert (out["cleared_score"] is None) == (not out["clears_with"])
        has_upstream = any(s["id"] == UPSTREAM for s in out["signals"])
        assert has_upstream == (nodes.loc[account, "propagated_risk"] > 0)


def test_unflagged_and_unknown_accounts(demo: SessionState) -> None:
    nodes = demo.scored.nodes
    out = explain_clearance(demo, nodes.index[nodes["risk_tier"] == "LOW"][0])
    assert not out["flagged"] and out["clears_with"] == []
    assert not any(s["clears"] for s in out["signals"])
    with pytest.raises(UnknownAccountError):
        explain_clearance(demo, "nobody@upi")
    assert explain_ring(demo, "RING-ZZ") is None


def test_a_verdict_does_not_change_the_explanation(demo: SessionState) -> None:
    account = demo.scored.rings[0].account_ids[0]
    pinned, _ = pipeline.apply_feedback(demo, account, "FALSE_POSITIVE")
    before, after = explain_clearance(demo, account), explain_clearance(pinned, account)
    assert after["model_score"] == pytest.approx(before["model_score"])
    assert after["flagged"]


def test_rule_boost_follows_the_session_thresholds(demo: SessionState) -> None:
    nodes = demo.scored.nodes
    strict = pipeline.rescore(demo, Thresholds(dwell_threshold_mins=1.0))
    changed = [a for a in nodes.index if nodes.loc[a, "rule_boost"] > 0]
    assert changed
    for account in changed[:5]:
        out = explain_clearance(strict, account)
        assert out["model_score"] == pytest.approx(
            strict.scored.nodes.loc[account, "risk_score"], abs=1e-6
        )


def test_tiny_graph_without_isolation_forest() -> None:
    rows = "\n".join(
        f"T{i},a{i % 3}@x,a{(i + 1) % 3}@x,{100 + i},2026-11-01T0{i % 10}:00:00Z,,,UPI"
        for i in range(10)
    )
    header = "transaction_id,sender_id,receiver_id,amount,timestamp,device_id,ip_hash,channel\n"
    loaded, _ = pipeline.load_upload((header + rows).encode())
    state = pipeline.run_analysis(loaded.df)
    out = explain_clearance(state, "a0@x")
    assert out["model_score"] == pytest.approx(state.scored.nodes.loc["a0@x", "risk_score"])


def test_clearance_endpoints(client: TestClient) -> None:
    body = client.post("/api/analyze", json={"preset_id": "preset_smurfing"}).json()
    sid, ring = body["session_id"], body["rings"][0]
    one = client.get(f"/api/sessions/{sid}/accounts/{ring['account_ids'][0]}/clearance")
    assert one.status_code == 200 and one.json()["summary"].endswith(".")
    many = client.get(f"/api/sessions/{sid}/rings/{ring['ring_id']}/clearance").json()
    assert {a["account_id"] for a in many["accounts"]} == set(ring["account_ids"])
    assert client.get(f"/api/sessions/{sid}/accounts/nope/clearance").status_code == 404
    missing = client.get(f"/api/sessions/{sid}/rings/RING-ZZ/clearance")
    assert missing.json()["error"]["code"] == "RING_NOT_FOUND"
