"""v1.4 tests: graph neural network inference, its card, and the second-opinion comparison."""

from __future__ import annotations

import dataclasses
import json
from pathlib import Path

import numpy as np
import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.data.generator import STEALTH_LEVELS
from app.data.train_model import labelled_dataset
from app.services import pipeline, second_opinion
from app.services.gnn import (
    GNN_CARD_PATH,
    GNN_FEATURES,
    GNN_PATH,
    RELATIONS,
    GnnLoadError,
    GraphInput,
    get_gnn,
    graph_input,
    load_gnn,
)
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.ml_scorer import featurise
from app.services.session_store import SessionState


@pytest.fixture(scope="module")
def demo() -> SessionState:
    loaded, _ = pipeline.load_preset("combined_demo")
    return pipeline.run_analysis(loaded.df, source_id="combined_demo")


@pytest.fixture(scope="module")
def graph(demo: SessionState) -> GraphInput:
    return graph_input(demo.patterns)


def test_gnn_sees_exactly_the_inputs_xgboost_sees() -> None:
    """Total money moved would give planted rings away, so it must not creep back in."""
    assert GNN_FEATURES == FEATURE_COLUMNS


def test_relations_point_from_the_neighbour_to_the_listener(
    demo: SessionState, graph: GraphInput
) -> None:
    agg = demo.patterns.artifacts.agg
    names = graph.accounts
    pays = {(names[t], names[s]) for s, t in graph.edges["pays"].T.tolist()}
    paid_by = {(names[s], names[t]) for s, t in graph.edges["paid_by"].T.tolist()}
    assert pays == paid_by == {(u, v) for u, v in agg.edges() if u != v}
    shared = {(names[s], names[t]) for s, t in graph.edges["shares_device"].T.tolist()}
    assert shared == {(b, a) for a, b in shared} and shared


def test_account_order_does_not_change_the_answer(graph: GraphInput) -> None:
    order = np.random.default_rng(0).permutation(len(graph.accounts))
    place = np.argsort(order)
    shuffled = GraphInput(
        tuple(graph.accounts[i] for i in order),
        graph.x[order],
        {r: place[e] for r, e in graph.edges.items()},
    )
    before = get_gnn().predict_proba(graph)
    np.testing.assert_allclose(get_gnn().predict_proba(shuffled), before[order], atol=1e-9)


def test_neighbours_matter(graph: GraphInput) -> None:
    alone = dataclasses.replace(
        graph, edges={r: np.zeros((2, 0), dtype=np.int64) for r in RELATIONS}
    )
    p, q = get_gnn().predict_proba(graph), get_gnn().predict_proba(alone)
    assert np.isfinite(q).all() and np.abs(p - q).max() > 0.5


def test_numpy_inference_matches_pytorch_geometric(graph: GraphInput) -> None:
    pytest.importorskip("torch_geometric", reason="needs requirements-gnn.txt")
    import torch

    from app.data.train_gnn import MuleSage, torch_proba

    model = get_gnn()
    net = MuleSage()
    state = {}
    for name in net.state_dict():
        key = name.replace("own.", "self.").replace(".lin_l.weight", ".weight")
        state[name] = torch.tensor(model.weights[key], dtype=torch.float32)
    net.load_state_dict(state)
    net.eval()
    labels = np.zeros(len(graph.accounts), dtype=np.int64)
    p = torch_proba(net, (graph, labels), model.weights["mean"], model.weights["std"])
    np.testing.assert_allclose(model.predict_proba(graph), p, atol=1e-5)


def test_card_keeps_training_validation_and_reported_seeds_apart() -> None:
    card = get_gnn().card
    s = settings.seeds
    trained = {*s.training, *s.stealth_training_medium, *s.stealth_training_hard}
    assert card["validation"]["seeds"] == list(s.stealth_validation)
    assert card["difficulty_seeds"] == list(s.difficulty_eval)
    assert not trained & {*s.stealth_validation, *s.difficulty_eval}


@pytest.mark.parametrize("level", list(STEALTH_LEVELS))
def test_card_numbers_can_be_reproduced(level: str) -> None:
    tp = fp = fn = 0
    for seed in settings.seeds.difficulty_eval:
        df, truth = labelled_dataset(seed, level=level)
        g = graph_input(featurise(df))
        illicit = np.asarray(
            [truth["accounts"].get(a, {}).get("label") == "ILLICIT" for a in g.accounts]
        )
        flagged = get_gnn().predict_proba(g) >= get_gnn().threshold
        tp += int((flagged & illicit).sum())
        fp += int((flagged & ~illicit).sum())
        fn += int((~flagged & illicit).sum())
    recorded = get_gnn().card["difficulty_metrics"][level]
    assert (tp, fp, fn) == (recorded["tp"], recorded["fp"], recorded["fn"])


def test_tiny_graphs_are_safe() -> None:
    empty = GraphInput((), np.zeros((0, 12)), {r: np.zeros((2, 0), int) for r in RELATIONS})
    assert get_gnn().predict_proba(empty).shape == (0,)


def test_loading_fails_loudly(tmp_path: Path) -> None:
    with pytest.raises(GnnLoadError, match="not found"):
        load_gnn(tmp_path / "none.npz")
    card = json.loads(GNN_CARD_PATH.read_text(encoding="utf-8"))
    card["feature_order"] = card["feature_order"][::-1]
    bad = tmp_path / "card.json"
    bad.write_text(json.dumps(card), encoding="utf-8")
    with pytest.raises(GnnLoadError, match="feature order"):
        load_gnn(GNN_PATH, bad)


def test_comparison_adds_up_and_changes_no_score(demo: SessionState) -> None:
    before = demo.scored.nodes["risk_score"].copy()
    out = second_opinion.compare(demo)
    nodes = demo.scored.nodes
    assert (nodes["risk_score"] == before).all()
    assert out["both"] + out["score_only"] + out["gnn_only"] + out["neither"] == len(nodes)
    assert out["both"] + out["score_only"] == (nodes["risk_tier"] != "LOW").sum()
    assert len(out["disagreements"]) == out["score_only"] + out["gnn_only"]
    labels = out["labels"]
    for found in (labels["score"], labels["gnn"]):
        assert found["mules_found"] + found["mules_missed"] == labels["mules"]


def test_uploads_have_no_labels(demo: SessionState) -> None:
    out = second_opinion.compare(dataclasses.replace(demo, source_id=None))
    assert out["labels"] is None
    assert all(d["is_mule"] is None for d in out["disagreements"])


def test_endpoints(client: TestClient) -> None:
    sid = client.post("/api/analyze", json={"preset_id": "preset_hidden_rings"}).json()[
        "session_id"
    ]
    out = client.get(f"/api/sessions/{sid}/second-opinion")
    assert out.status_code == 200
    row = out.json()["disagreements"][0]
    detail = client.get(f"/api/sessions/{sid}/accounts/{row['account_id']}").json()
    assert detail["gnn_probability"] == pytest.approx(row["gnn_probability"])
    assert detail["gnn_flagged"] == (row["flagged_by"] == "GNN")
    assert client.get("/api/sessions/none/second-opinion").status_code == 404
    model = client.get("/api/model").json()
    assert model["gnn_version"] == get_gnn().version
    assert {"rules_only", "model", "gnn"} <= set(model["difficulty_metrics"]["hard"])
