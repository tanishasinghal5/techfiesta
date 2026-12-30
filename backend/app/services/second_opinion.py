"""Compares the graph neural network with the app's own flags, account by account.

The two disagree in useful ways: an account only the GNN flags sits among suspicious neighbours
without looking unusual itself, and an account only the score flags looks unusual but keeps
ordinary company. Nothing here changes a score, a tier or a ring.
"""

from __future__ import annotations

from typing import Any, Final

import numpy as np

from app.services.gnn import GnnModel, get_gnn, graph_input
from app.services.investigate import preset_truth
from app.services.ml_scorer import TIER_LOW
from app.services.session_store import SessionState

MAX_ROWS: Final[int] = 200
_CACHE_KEY: Final[str] = "gnn_probability"


def probabilities(state: SessionState, model: GnnModel | None = None) -> np.ndarray:
    """GNN probability per account in index order. Depends only on the graph, so it is cached."""
    if model is not None:
        return model.predict_proba(graph_input(state.patterns))
    cached = state.cache.get(_CACHE_KEY)
    if cached is None:
        cached = get_gnn().predict_proba(graph_input(state.patterns))
        state.cache[_CACHE_KEY] = cached
    return cached


def opinion_for(state: SessionState, account_id: str) -> dict[str, Any]:
    position = state.patterns.artifacts.node_features.index.get_loc(account_id)
    p = float(probabilities(state)[position])
    return {"gnn_probability": p, "gnn_flagged": p >= get_gnn().threshold}


def _found(flagged: np.ndarray, illicit: np.ndarray) -> dict[str, int]:
    return {
        "mules_found": int((flagged & illicit).sum()),
        "mules_missed": int((~flagged & illicit).sum()),
        "innocent_flagged": int((flagged & ~illicit).sum()),
    }


def compare(state: SessionState) -> dict[str, Any]:
    model = get_gnn()
    nodes = state.scored.nodes
    p = probabilities(state)
    by_gnn = p >= model.threshold
    by_score = (
        (nodes["risk_tier"] != TIER_LOW).to_numpy() if len(nodes) else np.zeros(0, dtype=bool)
    )
    truth = preset_truth(state.source_id)
    illicit = None
    if truth is not None:
        planted = {a for a, v in truth["accounts"].items() if v["label"] == "ILLICIT"}
        illicit = np.asarray([a in planted for a in nodes.index], dtype=bool)

    rows = []
    for i in np.flatnonzero(by_gnn != by_score).tolist():
        account = nodes.index[i]
        row = nodes.iloc[i]
        rows.append(
            {
                "account_id": account,
                "flagged_by": "GNN" if by_gnn[i] else "SCORE",
                "gnn_probability": float(p[i]),
                "risk_score": float(row["risk_score"]),
                "risk_tier": str(row["risk_tier"]),
                "ring_id": row["ring_id"],
                "analyst_status": state.feedback.get(account, "UNREVIEWED"),
                "is_mule": None if illicit is None else bool(illicit[i]),
            }
        )
    rows.sort(key=lambda r: (r["flagged_by"], -r["gnn_probability"], r["account_id"]))
    return {
        "model_version": model.version,
        "algorithm": model.card["algorithm"],
        "threshold": model.threshold,
        "layers": model.layers,
        "parameters": int(model.card["architecture"]["parameters"]),
        "both": int((by_gnn & by_score).sum()),
        "score_only": int((by_score & ~by_gnn).sum()),
        "gnn_only": int((by_gnn & ~by_score).sum()),
        "neither": int((~by_gnn & ~by_score).sum()),
        "disagreements": rows[:MAX_ROWS],
        "total_disagreements": len(rows),
        "labels": None
        if illicit is None
        else {
            "mules": int(illicit.sum()),
            "score": _found(by_score, illicit),
            "gnn": _found(by_gnn, illicit),
        },
    }


__all__ = ["compare", "opinion_for", "probabilities"]
