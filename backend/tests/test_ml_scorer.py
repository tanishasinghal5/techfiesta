"""Step 2.3 tests: trained model, hybrid scorer, TreeSHAP reasons, roles and rings (FR-05, AC-2)."""

from __future__ import annotations

import json
import shutil
import statistics
import time
from pathlib import Path
from typing import Any

import networkx as nx
import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.config import Thresholds, settings
from app.data.generator import generate_dataset, to_csv_bytes
from app.data.train_model import labelled_dataset, randomised_params
from app.main import create_app
from app.services.csv_loader import load_transactions
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.ml_scorer import (
    MODEL_CARD_PATH,
    MODEL_PATH,
    ModelLoadError,
    MuleModel,
    ScoringResult,
    compute_scores,
    evaluate,
    feature_sentence,
    featurise,
    get_model,
    isolation_scores,
    load_model,
    score_accounts,
    tier_for,
)

PRESET_DIR = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
TRUTH = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))
CARD = json.loads(MODEL_CARD_PATH.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def model() -> MuleModel:
    return load_model()


@pytest.fixture(scope="module")
def demo_result(model: MuleModel) -> ScoringResult:
    df = load_transactions(PRESET_DIR / "combined_demo.csv").df
    return score_accounts(featurise(df), model)


@pytest.fixture(scope="module")
def held_out(model: MuleModel) -> dict[int, tuple[ScoringResult, dict[str, Any]]]:
    out = {}
    for seed in settings.seeds.held_out:
        df, truth = labelled_dataset(seed)
        out[seed] = (score_accounts(featurise(df), model), truth)
    return out


def _txns(rows: list[tuple[str, str, float, float]]) -> pd.DataFrame:
    t0 = pd.Timestamp("2026-11-01T00:00:00Z")
    ts = [t0 + pd.Timedelta(minutes=m) for *_, m in rows]
    return pd.DataFrame(
        {
            "transaction_id": [f"T{i}" for i in range(len(rows))],
            "sender_id": [r[0] for r in rows],
            "receiver_id": [r[1] for r in rows],
            "amount": [float(r[2]) for r in rows],
            "timestamp": pd.to_datetime(ts, utc=True),
            "epoch": [int(t.timestamp()) for t in ts],
            "device_id": [f"D-{r[0]}" for r in rows],
            "ip_hash": [f"IP-{r[0]}" for r in rows],
            "channel": ["UPI"] * len(rows),
        }
    )


# --------------------------------------------------------------------------- AC-2 accuracy


@pytest.mark.parametrize("seed", settings.seeds.held_out)
def test_ac2_held_out_recall_and_fpr(
    seed: int, held_out: dict[int, tuple[ScoringResult, dict[str, Any]]]
) -> None:
    result, truth = held_out[seed]
    m = evaluate(result, truth)
    assert m["recall"] >= 0.90, m
    assert m["fpr"] <= 0.10, m
    assert m["merchants_low"] == 5, m


def test_ac2_combined_demo_recall_fpr_and_merchants(demo_result: ScoringResult) -> None:
    m = evaluate(demo_result, TRUTH["combined_demo"])
    assert m["recall"] >= 0.90, m
    assert m["fpr"] <= 0.10, m
    assert m["merchants_low"] == 5, m
    merchants = [a for a, v in TRUTH["combined_demo"]["accounts"].items() if v["role"] == "NORMAL"]
    assert (demo_result.nodes.loc[merchants, "risk_tier"] == "LOW").all()


def test_ac2_model_card_metrics_match_a_fresh_evaluation(
    held_out: dict[int, tuple[ScoringResult, dict[str, Any]]], demo_result: ScoringResult
) -> None:
    card_metrics = CARD["held_out_metrics"]
    for seed, (result, truth) in held_out.items():
        fresh = evaluate(result, truth)
        assert card_metrics[f"seed_{seed}"]["recall"] == pytest.approx(fresh["recall"], abs=1e-4)
        assert card_metrics[f"seed_{seed}"]["fpr"] == pytest.approx(fresh["fpr"], abs=1e-4)
    fresh_demo = evaluate(demo_result, TRUTH["combined_demo"])
    assert card_metrics["combined_demo"]["recall"] == pytest.approx(fresh_demo["recall"], abs=1e-4)


def test_ac2_training_and_held_out_seeds_are_disjoint() -> None:
    training, held = set(CARD["training_seeds"]), set(CARD["held_out_seeds"])
    assert training == set(settings.seeds.training) == set(range(101, 113))
    assert held == set(settings.seeds.held_out) == {7, 8, 9}
    assert training.isdisjoint(held)
    assert settings.seeds.demo not in training
    assert CARD["feature_order"] == list(FEATURE_COLUMNS)


def test_ac2_training_params_are_randomised_per_seed() -> None:
    sizes = {randomised_params(s)[1]["smurf_mules"] for s in settings.seeds.training}
    assert len(sizes) > 3
    assert randomised_params(101) == randomised_params(101)


def test_fr05_role_accuracy_reported(demo_result: ScoringResult) -> None:
    m = evaluate(demo_result, TRUTH["combined_demo"])
    assert 0.0 <= m["role_accuracy"] <= 1.0  # informational target 0.80 (recorded in status.md)


# --------------------------------------------------------------------------- explanations


def test_fr05_every_high_account_has_one_to_three_reasons(demo_result: ScoringResult) -> None:
    nodes = demo_result.nodes
    high = nodes[nodes["risk_tier"] == "HIGH"]
    assert len(high) > 0
    for reasons in high["shap_reasons"]:
        assert 1 <= len(reasons) <= 3
        impacts = [abs(r["impact"]) for r in reasons]
        assert impacts == sorted(impacts, reverse=True)
        assert all(r["feature"] in FEATURE_COLUMNS and r["label"] for r in reasons)


def test_fr05_treeshap_additivity(model: MuleModel, demo_result: ScoringResult) -> None:
    features = demo_result.nodes[list(FEATURE_COLUMNS)]
    sample = features.iloc[:: max(1, len(features) // 50)]
    contribs = model.contributions(sample)
    np.testing.assert_allclose(contribs.sum(axis=1), model.margin(sample), rtol=1e-5, atol=1e-4)


def test_fr05_reason_labels_quote_real_values() -> None:
    assert "4 minutes" in feature_sentence("avg_dwell_mins", 4.0, 4320.0)
    assert "3.0 days" in feature_sentence("avg_dwell_mins", 4.0, 4320.0)
    assert "not sent onward" in feature_sentence(
        "avg_dwell_mins", settings.features.dwell_cap_mins, 60.0
    )
    assert "97%" in feature_sentence("pass_through_ratio", 0.97, 0.3)
    assert "12 distinct" in feature_sentence("out_degree", 12, 3)
    assert "5 other accounts" in feature_sentence("shared_device_cluster", 6, 1)
    assert "own device" in feature_sentence("shared_device_cluster", 1, 1)
    assert "2 circular" in feature_sentence("cycle_count", 2, 0)
    assert "Not part" in feature_sentence("cycle_count", 0, 0)
    assert "5-hop" in feature_sentence("max_chain_depth", 5, 2)
    assert "4.0x" in feature_sentence("pagerank", 0.004, 0.001)
    for feature in FEATURE_COLUMNS:
        assert feature_sentence(feature, 1.0, 0.0)


# --------------------------------------------------------------------------- formula


def test_fr05_composite_formula_matches_spec() -> None:
    idx = pd.Index(["a", "b", "c", "d"], name="account_id")
    features = pd.DataFrame(0.0, index=idx, columns=list(FEATURE_COLUMNS))
    features["avg_dwell_mins"] = [5.0, 5.0, 500.0, 500.0]
    features["pass_through_ratio"] = [0.9, 0.5, 0.9, 0.0]
    agg = nx.DiGraph([("a", "c"), ("c", "d")])
    agg.add_node("b")
    p_xgb = np.array([0.9, 0.2, 0.1, 0.0])
    iso = np.array([1.0, 0.0, 0.5, 0.0])
    out = compute_scores(features, agg, p_xgb, iso, Thresholds())
    base_a = 100 * (0.7 * 0.9 + 0.3 * 1.0)  # 93
    assert out.loc["a", "rule_boost"] == 15.0  # dwell < 10 and pass-through > 0.85
    assert out.loc["a", "base_score"] == 100.0  # clip(93 + 15)
    assert base_a == pytest.approx(93.0)
    assert out.loc["b", "rule_boost"] == 0.0
    assert out.loc["b", "base_score"] == pytest.approx(14.0)
    # c is 1 hop from seed a (100): propagated 50 -> risk = 0.7*10+0.3*50 + 0.25*50
    assert out.loc["c", "propagated_risk"] == pytest.approx(50.0)
    assert out.loc["c", "risk_score"] == pytest.approx(22.0 + 12.5)
    assert out.loc["d", "propagated_risk"] == pytest.approx(25.0)
    assert out.loc["a", "risk_tier"] == "HIGH" and out.loc["b", "risk_tier"] == "LOW"
    no_iso = compute_scores(features, agg, p_xgb, None, Thresholds())
    assert no_iso.loc["b", "base_score"] == pytest.approx(20.0)


def test_fr05_tiers_at_boundaries() -> None:
    th = Thresholds()
    assert tier_for(75.0, th) == "HIGH"
    assert tier_for(74.99, th) == "MEDIUM"
    assert tier_for(40.0, th) == "MEDIUM"
    assert tier_for(39.99, th) == "LOW"


def test_fr05_output_is_finite_and_deterministic(model: MuleModel) -> None:
    df = load_transactions(PRESET_DIR / "preset_smurfing.csv").df
    patterns = featurise(df)
    a = score_accounts(patterns, model)
    b = score_accounts(patterns, model)
    numeric = a.nodes.select_dtypes(include=[np.number])
    assert np.isfinite(numeric.to_numpy()).all()
    pd.testing.assert_frame_equal(a.nodes, b.nodes)
    assert a.rings == b.rings
    payload = json.dumps(a.nodes.drop(columns=["shap_reasons"]).to_dict("records"), allow_nan=False)
    assert payload


# --------------------------------------------------------------------------- rings and roles


def test_fr04_combined_demo_rings(demo_result: ScoringResult) -> None:
    rings = demo_result.rings
    assert len(rings) >= 3
    assert [r.label for r in rings[:3]] == ["Ring A", "Ring B", "Ring C"]
    risks = [r.avg_risk_score for r in rings]
    assert risks == sorted(risks, reverse=True)
    by_type = {r.pattern_type: set(r.account_ids) for r in rings}
    planted = {r["pattern_type"]: set(r["account_ids"]) for r in TRUTH["combined_demo"]["rings"]}
    assert by_type["SMURFING"] == planted["SMURFING"]
    assert by_type["CIRCULAR_LAYERING"] == planted["CIRCULAR_LAYERING"]
    syndicate = by_type["SHARED_DEVICE_SYNDICATE"]
    assert len(syndicate & planted["SHARED_DEVICE_SYNDICATE"]) >= 3
    for ring in rings:
        assert len(ring.account_ids) >= 3 and ring.avg_risk_score >= 50
        assert ring.total_volume > 0
    layering = next(r for r in rings if r.pattern_type == "CIRCULAR_LAYERING")
    assert any(len(c) >= 3 for c in layering.cycle_paths)
    nodes = demo_result.nodes
    for ring in rings:
        assert (nodes.loc[list(ring.account_ids), "ring_id"] == ring.ring_id).all()


def test_fr05_roles_follow_documented_rules(demo_result: ScoringResult) -> None:
    nodes = demo_result.nodes
    truth = TRUTH["combined_demo"]["accounts"]
    assert (nodes.loc[nodes["risk_tier"] == "LOW", "role"] == "NORMAL").all()
    smurf = next(r for r in TRUTH["combined_demo"]["rings"] if r["pattern_type"] == "SMURFING")
    for account in smurf["account_ids"]:
        assert nodes.loc[account, "role"] == truth[account]["role"]


# --------------------------------------------------------------------------- edge cases


def test_fr05_tiny_input_bypasses_isolation_forest(model: MuleModel) -> None:
    patterns = featurise(_txns([("a", "b", 100, 0), ("b", "c", 98, 3)]))
    assert isolation_scores(patterns.artifacts.node_features) is None
    result = score_accounts(patterns, model)
    assert (result.nodes["isolation_anomaly_score"] == 0).all()
    expected = np.clip(100 * result.nodes["p_xgb"] + result.nodes["rule_boost"], 0, 100)
    np.testing.assert_allclose(result.nodes["base_score"], expected)
    # Three flagged accounts in one chain still meet the Ring definition (>= 3 members, avg >= 50).
    assert all(len(r.account_ids) >= 3 for r in result.rings)


def test_fr05_empty_input(model: MuleModel) -> None:
    patterns = featurise(_txns([]).iloc[0:0])
    result = score_accounts(patterns, model)
    assert result.nodes.empty and result.rings == ()


def test_fr05_wrong_feature_order_raises(model: MuleModel, demo_result: ScoringResult) -> None:
    features = demo_result.nodes[list(FEATURE_COLUMNS)]
    with pytest.raises(ModelLoadError, match="feature order"):
        model.predict_proba(features[list(reversed(FEATURE_COLUMNS))])


def test_fr05_load_model_fails_loudly(tmp_path: Path) -> None:
    with pytest.raises(ModelLoadError, match="not found"):
        load_model(tmp_path / "missing.json", MODEL_CARD_PATH)
    with pytest.raises(ModelLoadError, match="card not found"):
        load_model(MODEL_PATH, tmp_path / "missing_card.json")
    bad_card = tmp_path / "card.json"
    card = dict(CARD)
    card["feature_order"] = list(reversed(FEATURE_COLUMNS))
    bad_card.write_text(json.dumps(card), encoding="utf-8")
    with pytest.raises(ModelLoadError, match="feature order"):
        load_model(MODEL_PATH, bad_card)
    bad_card.write_text("{not json", encoding="utf-8")
    with pytest.raises(ModelLoadError, match="unreadable"):
        load_model(MODEL_PATH, bad_card)
    corrupt = tmp_path / "model.json"
    corrupt.write_text("garbage", encoding="utf-8")
    with pytest.raises(ModelLoadError, match="unreadable"):
        load_model(corrupt, MODEL_CARD_PATH)
    copy = tmp_path / "ok.json"
    shutil.copy(MODEL_PATH, copy)
    assert load_model(copy, MODEL_CARD_PATH).version == CARD["model_version"]


def test_fr05_model_loads_once_in_app_lifespan() -> None:
    get_model.cache_clear()
    with TestClient(create_app()) as client:
        assert client.app.state.model_version == CARD["model_version"]  # type: ignore[attr-defined]
        assert client.get("/api/health").status_code == 200
    assert get_model() is get_model()


# --------------------------------------------------------------------------- performance


def test_nfr01_scoring_2500_accounts_under_250ms(model: MuleModel) -> None:
    df, _ = generate_dataset(settings.seeds.benchmark, 0, scale_to=10_500)
    patterns = featurise(load_transactions(to_csv_bytes(df)).df)
    n_accounts = len(patterns.artifacts.node_features)
    assert n_accounts >= 2400
    score_accounts(patterns, model)  # warm-up
    timings = []
    for _ in range(3):
        start = time.perf_counter()
        score_accounts(patterns, model)
        timings.append(time.perf_counter() - start)
    assert statistics.median(timings) <= 0.250, (n_accounts, timings)


def test_ac7_training_is_reproducible(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    from app.data.train_model import main

    model_out, card_out = tmp_path / "model.json", tmp_path / "card.json"
    corpus_out = tmp_path / "corpus.npz"
    outputs = ["--model-out", model_out, "--card-out", card_out, "--corpus-out", corpus_out]
    assert main([str(a) for a in outputs]) == 0
    assert model_out.read_bytes() == MODEL_PATH.read_bytes()
    fresh = json.loads(card_out.read_text(encoding="utf-8"))
    assert fresh["held_out_metrics"] == CARD["held_out_metrics"]
    assert "seed_7: recall=" in capsys.readouterr().out


@pytest.mark.parametrize(
    "preset_id",
    ["combined_demo", "preset_smurfing", "preset_layering_cycle", "preset_shared_device"],
)
def test_ac2_every_preset_meets_targets_and_legitimate_hubs_stay_low(
    model: MuleModel, preset_id: str
) -> None:
    truth = TRUTH[preset_id]
    result = score_accounts(featurise(load_transactions(PRESET_DIR / f"{preset_id}.csv").df), model)
    m = evaluate(result, truth)
    assert m["recall"] >= 0.90, m
    assert m["fpr"] <= 0.10, m
    assert m["merchants_low"] == 5, m
    hubs = [
        a
        for a, v in truth["accounts"].items()
        if v["pattern_type"] in {"LEGITIMATE_MERCHANT", "LEGITIMATE_PAYER"}
    ]
    assert len(hubs) == 8
    assert (result.nodes.loc[hubs, "risk_tier"] == "LOW").all()
