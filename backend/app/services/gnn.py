"""Graph neural network (GraphSAGE) as a second opinion beside XGBoost.

XGBoost sees one row per account. The GNN also sees the neighbours: in each of its layers an
account's state is updated from the accounts it pays, the accounts that pay it and the accounts
it shares a device or IP with::

    h0      = relu(LayerNorm(W_in x))
    h(k+1)  = h(k) + relu(LayerNorm(W_self h(k) + b + sum over r of W_r mean_{u in N_r(v)} h_u(k)))
    p       = sigmoid(w . [h0, h1, ..., hK] + c)

It is trained with PyTorch Geometric (``app/data/train_gnn.py``) and the weights are stored as
plain arrays. This module runs the same network with NumPy and SciPy, so the app needs neither
PyTorch nor a GPU; a test checks that both give the same numbers.

The GNN never changes the risk score, the tiers or the rings.
"""

from __future__ import annotations

import functools
import json
from collections.abc import Mapping
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

import networkx as nx
import numpy as np
import pandas as pd
import scipy.sparse as sp

from app.services.graph_engine import FEATURE_COLUMNS
from app.services.pattern_detector import PatternResults

DATA_DIR: Final[Path] = Path(__file__).resolve().parents[1] / "data"
GNN_PATH: Final[Path] = DATA_DIR / "gnn_mule_model.npz"
GNN_CARD_PATH: Final[Path] = DATA_DIR / "gnn_card.json"

RELATIONS: Final[tuple[str, ...]] = ("pays", "paid_by", "shares_device")
# The same inputs as XGBoost, so the comparison is about the graph and nothing else.
GNN_FEATURES: Final[tuple[str, ...]] = FEATURE_COLUMNS
# Heavy-tailed inputs, compressed with log(1 + x) before standardising.
_LOG_FEATURES: Final[frozenset[str]] = frozenset(
    {
        "in_degree",
        "out_degree",
        "fan_ratio",
        "avg_dwell_mins",
        "shared_device_cluster",
        "cycle_count",
        "median_amount",
        "largest_amount",
    }
)
_LAYER_NORM_EPS: Final[float] = 1e-5  # PyTorch's default


class GnnLoadError(RuntimeError):
    """The GNN weights or card are missing or inconsistent with this version of the code."""


@dataclass(frozen=True, slots=True)
class GraphInput:
    """One transaction graph as arrays. ``edges[r]`` holds (from, to) rows: ``to`` listens."""

    accounts: tuple[str, ...]
    x: np.ndarray
    edges: Mapping[str, np.ndarray]


def _edge_array(pairs: list[tuple[int, int]]) -> np.ndarray:
    return np.asarray(sorted(set(pairs)), dtype=np.int64).reshape(-1, 2).T


def graph_input(patterns: PatternResults) -> GraphInput:
    """The GNN's view of an analysed dataset (the graph and features already built for it)."""
    arts = patterns.artifacts
    agg: nx.DiGraph = arts.agg
    features: pd.DataFrame = arts.node_features
    accounts = tuple(features.index)
    row = {a: i for i, a in enumerate(accounts)}
    transfers = [(row[u], row[v]) for u, v in agg.edges() if u != v]
    shared = [(row[link.source], row[link.target]) for link in arts.device_links]
    raw = features[list(GNN_FEATURES)].to_numpy(dtype=np.float64, copy=True)
    for k, name in enumerate(GNN_FEATURES):
        if name in _LOG_FEATURES:
            raw[:, k] = np.log1p(raw[:, k])
    return GraphInput(
        accounts,
        raw,
        {
            "pays": _edge_array([(j, i) for i, j in transfers]),
            "paid_by": _edge_array(transfers),
            "shares_device": _edge_array([*shared, *((j, i) for i, j in shared)]),
        },
    )


def _mean_matrix(edges: np.ndarray, n: int) -> sp.csr_matrix:
    """Row v averages the states of v's neighbours; a row without neighbours is zero."""
    source, target = edges
    degree = np.bincount(target, minlength=n)
    weight = 1.0 / degree[target]
    return sp.csr_matrix((weight, (target, source)), shape=(n, n))


@dataclass(frozen=True, slots=True)
class GnnModel:
    weights: Mapping[str, np.ndarray]
    version: str
    threshold: float
    card: Mapping[str, Any] = field(default_factory=dict)

    @property
    def layers(self) -> int:
        return int(self.card["architecture"]["layers"])

    def _norm(self, name: str, h: np.ndarray) -> np.ndarray:
        centred = h - h.mean(axis=1, keepdims=True)
        spread = np.sqrt(h.var(axis=1, keepdims=True) + _LAYER_NORM_EPS)
        return centred / spread * self.weights[f"{name}.weight"] + self.weights[f"{name}.bias"]

    def _linear(self, name: str, h: np.ndarray) -> np.ndarray:
        return h @ self.weights[f"{name}.weight"].T + self.weights[f"{name}.bias"]

    def predict_proba(self, graph: GraphInput) -> np.ndarray:
        """Mule probability per account, in ``graph.accounts`` order."""
        n = len(graph.accounts)
        if n == 0:
            return np.zeros(0)
        means = {r: _mean_matrix(graph.edges[r], n) for r in RELATIONS}
        x = (graph.x - self.weights["mean"]) / self.weights["std"]
        h = np.maximum(self._norm("norm_in", self._linear("lin_in", x)), 0.0)
        states = [h]
        for k in range(self.layers):
            message = self._linear(f"self.{k}", h)
            for r in RELATIONS:
                message = message + (means[r] @ h) @ self.weights[f"rel.{k}.{r}.weight"].T
            h = h + np.maximum(self._norm(f"norm.{k}", message), 0.0)
            states.append(h)
        logit = self._linear("out", np.hstack(states))[:, 0]
        return 1.0 / (1.0 + np.exp(-logit))


def load_gnn(weights_path: Path = GNN_PATH, card_path: Path = GNN_CARD_PATH) -> GnnModel:
    """Load weights and card; fail loudly when they do not fit this version of the code."""
    if not weights_path.is_file() or not card_path.is_file():
        raise GnnLoadError(f"GNN files not found: {weights_path}, {card_path}")
    try:
        card = json.loads(card_path.read_text(encoding="utf-8"))
        with np.load(weights_path) as data:
            weights = {k: data[k].astype(np.float64) for k in data.files}
    except (OSError, ValueError) as exc:
        raise GnnLoadError(f"GNN files unreadable: {exc}") from exc
    if tuple(card.get("feature_order", ())) != GNN_FEATURES:
        raise GnnLoadError("GNN card feature order does not match the config")
    if tuple(card.get("relations", ())) != RELATIONS:
        raise GnnLoadError("GNN card relations do not match the code")
    return GnnModel(weights, str(card["model_version"]), float(card["threshold"]), card)


@functools.cache
def get_gnn() -> GnnModel:
    """Process-wide singleton (loaded once in the FastAPI lifespan)."""
    return load_gnn()


__all__ = [
    "GNN_FEATURES",
    "RELATIONS",
    "GnnLoadError",
    "GnnModel",
    "GraphInput",
    "get_gnn",
    "graph_input",
    "load_gnn",
]
