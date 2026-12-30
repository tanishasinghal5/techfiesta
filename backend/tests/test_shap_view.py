"""v1.4 tests: the full SHAP breakdown adds up and agrees with the shap library."""

from __future__ import annotations

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.config import Thresholds
from app.services import pipeline, shap_view
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.ml_scorer import get_model
from app.services.session_store import SessionState


@pytest.fixture(scope="module")
def demo() -> SessionState:
    loaded, _ = pipeline.load_preset("combined_demo")
    return pipeline.run_analysis(loaded.df, source_id="combined_demo")


def _check(state: SessionState, account: str) -> None:
    out = shap_view.explain_account(state, account)
    assert {c["feature"] for c in out["contributions"]} == set(FEATURE_COLUMNS)
    total = out["base_value"] + sum(c["impact"] for c in out["contributions"])
    assert total == pytest.approx(out["output"], abs=1e-6)
    row = state.scored.nodes.loc[account]
    assert out["probability"] == pytest.approx(row["p_xgb"], abs=1e-5)
    assert sum(s["points"] for s in out["score_steps"]) == pytest.approx(
        row["risk_score"], abs=1e-3
    )


def test_every_account_adds_up(demo: SessionState) -> None:
    for account in demo.scored.nodes.index:
        _check(demo, account)


def test_it_still_adds_up_after_verdicts_and_new_thresholds(demo: SessionState) -> None:
    nodes = demo.scored.nodes
    high = nodes.index[nodes["risk_tier"] == "HIGH"][0]
    low = nodes.index[nodes["risk_tier"] == "LOW"][0]
    state, _ = pipeline.apply_feedback(demo, high, "FALSE_POSITIVE")
    state, _ = pipeline.apply_feedback(state, low, "CONFIRMED_FRAUD")
    state = pipeline.rescore(state, Thresholds(risk_threshold=60.0, dwell_threshold_mins=45.0))
    for account in [high, low, *nodes.index[:40]]:
        _check(state, account)
    steps = shap_view.explain_account(state, high)["score_steps"]
    assert steps[-1]["label"] == "Analyst verdict" and steps[-1]["points"] < 0


def test_top_reasons_are_the_top_of_the_full_list(demo: SessionState) -> None:
    for account in demo.scored.nodes.index[:50]:
        reasons = demo.scored.nodes.loc[account, "shap_reasons"]
        full = shap_view.explain_account(demo, account)["contributions"]
        assert [r["label"] for r in reasons] == [c["label"] for c in full[: len(reasons)]]


def test_values_match_the_shap_library(demo: SessionState) -> None:
    shap = pytest.importorskip("shap")
    features = demo.patterns.artifacts.node_features
    model = get_model()
    reference = shap.TreeExplainer(model.booster).shap_values(features)
    np.testing.assert_allclose(model.contributions(features)[:, :-1], reference, atol=1e-3)


def test_endpoints(client: TestClient) -> None:
    result = client.post("/api/analyze", json={"preset_id": "preset_smurfing"}).json()
    sid = result["session_id"]
    account = result["rings"][0]["account_ids"][0]
    assert client.get(f"/api/sessions/{sid}/accounts/{account}/shap").status_code == 200
    assert client.get(f"/api/sessions/{sid}/accounts/nobody/shap").status_code == 404
    summary = client.get(f"/api/sessions/{sid}/shap").json()
    assert summary["flagged_accounts"] == result["summary"]["flagged_accounts"]
    sizes = [f["flagged"] for f in summary["features"]]
    assert len(sizes) == 21 and sizes == sorted(sizes, reverse=True)
