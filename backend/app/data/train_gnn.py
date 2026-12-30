"""Train the graph neural network with PyTorch Geometric and write its weights and card.

Same data discipline as ``train_model.py``: trained on seeds 101-112 and 201-230 (amounts and
channels shuffled) and on the training graphs of the RBI Innovation Hub dataset. The stopping epoch
and the flag threshold are chosen on seeds 401-406 and that dataset's validation graphs, both
counting equally. Seeds 301-310, the presets and the RBI test graphs are only reported on.

Training needs the extra packages in ``requirements-gnn.txt``; running the app does not. From
``backend/``::

    python -m app.data.rbih --data /path/to/dataset --work /path/to/scratch
    python -m app.data.train_gnn --rbih /path/to/scratch
"""

from __future__ import annotations

import argparse
import copy
import itertools
import json
import platform
import sys
from collections.abc import Sequence
from dataclasses import replace
from importlib import metadata
from pathlib import Path
from typing import Any, Final

import numpy as np
import torch
from torch import Tensor, nn
from torch_geometric.data import Batch, Data
from torch_geometric.nn import SAGEConv

from app.config import settings
from app.data import rbih
from app.data.generator import STEALTH_LEVELS
from app.data.train_model import (
    PRESET_DIR,
    labelled_dataset,
    pooled,
    shuffle_payments,
    training_jobs,
    worker_pool,
)
from app.services.csv_loader import load_transactions
from app.services.gnn import (
    GNN_CARD_PATH,
    GNN_FEATURES,
    GNN_PATH,
    RELATIONS,
    GnnModel,
    GraphInput,
    graph_input,
)
from app.services.ml_scorer import featurise

MODEL_VERSION: Final[str] = "mule-sage-2.0.0"
HIDDEN: Final[int] = 64
LAYERS: Final[int] = 3
DROPOUT: Final[float] = 0.3
LEARNING_RATE: Final[float] = 3e-3
WEIGHT_DECAY: Final[float] = 1e-4
# Each epoch now has 444 graphs instead of 42.
EPOCHS: Final[int] = 24
GRAPHS_PER_BATCH: Final[int] = 4
# Networks trained from different random starts; the one with the best validation score ships.
RESTARTS: Final[tuple[int, ...]] = (0, 1, 2)

# A graph and its labels: 1 mule, 0 not a mule, -1 unknown (used as a neighbour, never scored).
Example = tuple[GraphInput, np.ndarray]


class MuleSage(nn.Module):
    """GraphSAGE with one mean aggregator per relation and residual layers."""

    def __init__(self, hidden: int = HIDDEN, layers: int = LAYERS, dropout: float = DROPOUT):
        super().__init__()
        self.lin_in = nn.Linear(len(GNN_FEATURES), hidden)
        self.norm_in = nn.LayerNorm(hidden)
        self.own = nn.ModuleList(nn.Linear(hidden, hidden) for _ in range(layers))
        self.rel = nn.ModuleList(
            nn.ModuleDict(
                {
                    r: SAGEConv(hidden, hidden, aggr="mean", root_weight=False, bias=False)
                    for r in RELATIONS
                }
            )
            for _ in range(layers)
        )
        self.norm = nn.ModuleList(nn.LayerNorm(hidden) for _ in range(layers))
        self.out = nn.Linear(hidden * (layers + 1), 1)
        self.dropout = nn.Dropout(dropout)

    def forward(self, x: Tensor, edges: dict[str, Tensor]) -> Tensor:
        h = torch.relu(self.norm_in(self.lin_in(x)))
        states = [h]
        for own, rel, norm in zip(self.own, self.rel, self.norm, strict=True):
            message = own(h)
            for r in RELATIONS:
                message = message + rel[r](h, edges[r])
            h = h + self.dropout(torch.relu(norm(message)))
            states.append(h)
        return self.out(torch.cat(states, dim=1))[:, 0]

    def arrays(self) -> dict[str, np.ndarray]:
        """The weights under the names ``app.services.gnn`` reads."""
        out = {}
        for name, value in self.state_dict().items():
            key = name.replace("own.", "self.").replace(".lin_l.weight", ".weight")
            out[key] = value.detach().cpu().numpy().astype(np.float32)
        return out


def _example(job: tuple[int, str, bool]) -> Example:
    seed, level, training = job
    df, truth = labelled_dataset(seed, training=training, level=level)
    patterns = featurise(df)
    if training:
        arts = patterns.artifacts
        arts = replace(arts, node_features=shuffle_payments(arts.node_features, seed))
        patterns = replace(patterns, artifacts=arts)
    graph = graph_input(patterns)
    illicit = {a for a, v in truth["accounts"].items() if v["label"] == "ILLICIT"}
    return graph, np.asarray([a in illicit for a in graph.accounts], dtype=np.int64)


def build_examples(jobs: Sequence[tuple[int, str, bool]]) -> list[Example]:
    with worker_pool() as pool:
        return list(pool.map(_example, jobs))


def _to_data(example: Example, mean: np.ndarray, std: np.ndarray) -> Data:
    graph, y = example
    data = Data(
        x=torch.tensor((graph.x - mean) / std, dtype=torch.float32),
        y=torch.tensor(y, dtype=torch.float32),
    )
    for r in RELATIONS:
        data[f"{r}_edge_index"] = torch.tensor(graph.edges[r], dtype=torch.long)
    return data


def _edges(data: Data) -> dict[str, Tensor]:
    return {r: data[f"{r}_edge_index"] for r in RELATIONS}


def counts(p: np.ndarray, y: np.ndarray, threshold: float) -> dict[str, int]:
    flagged = p >= threshold
    return {
        "tp": int((flagged & (y == 1)).sum()),
        "fp": int((flagged & (y == 0)).sum()),
        "fn": int((~flagged & (y == 1)).sum()),
        "tn": int((~flagged & (y == 0)).sum()),
    }


def average_precision(p: np.ndarray, y: np.ndarray) -> float:
    order = np.argsort(-p, kind="stable")
    hits = y[order]
    precision = np.cumsum(hits) / np.arange(1, len(hits) + 1)
    return float((precision * hits).sum() / max(1, hits.sum()))


def best_threshold(scored: Sequence[tuple[np.ndarray, np.ndarray]]) -> float:
    """The cut with the best mean F1 over the validation sets."""
    grid = np.round(np.arange(0.05, 0.96, 0.01), 2)
    return float(
        max(grid, key=lambda t: sum(pooled([counts(p, y, float(t))])["f1"] for p, y in scored))
    )


def fit(
    train: Sequence[Example], validations: Sequence[Sequence[Example]], restart: int
) -> tuple[MuleSage, np.ndarray, np.ndarray, dict[str, Any]]:
    """Train one network; keep the epoch with the best mean average precision over the
    validation sets."""
    torch.manual_seed(settings.seeds.global_seed + restart)
    rng = np.random.default_rng(settings.seeds.global_seed + restart)
    x_all = np.vstack([g.x for g, _ in train])
    mean, std = x_all.mean(axis=0), x_all.std(axis=0)
    std[std == 0] = 1.0
    data = [_to_data(e, mean, std) for e in train]
    held = [Batch.from_data_list([_to_data(e, mean, std) for e in v]) for v in validations]
    net = MuleSage()
    optimiser = torch.optim.AdamW(net.parameters(), lr=LEARNING_RATE, weight_decay=WEIGHT_DECAY)
    schedule = torch.optim.lr_scheduler.CosineAnnealingLR(optimiser, EPOCHS)
    loss_fn = nn.BCEWithLogitsLoss()
    best: dict[str, Any] = {"average_precision": -1.0}
    state = copy.deepcopy(net.state_dict())
    for epoch in range(1, EPOCHS + 1):
        net.train()
        order = rng.permutation(len(data))
        for start in range(0, len(order), GRAPHS_PER_BATCH):
            batch = Batch.from_data_list([data[i] for i in order[start : start + GRAPHS_PER_BATCH]])
            optimiser.zero_grad()
            known = batch.y >= 0
            loss_fn(net(batch.x, _edges(batch))[known], batch.y[known]).backward()
            nn.utils.clip_grad_norm_(net.parameters(), 1.0)
            optimiser.step()
        schedule.step()
        net.eval()
        with torch.no_grad():
            scored = [
                (torch.sigmoid(net(b.x, _edges(b)))[b.y >= 0].numpy(), b.y[b.y >= 0].numpy())
                for b in held
            ]
        each = [average_precision(p, y) for p, y in scored]
        score = float(np.mean(each))
        print(f"restart {restart} epoch {epoch}: {[round(v, 4) for v in each]}", flush=True)
        if score > best["average_precision"]:
            best = {"average_precision": score, "each": each, "epoch": epoch, "restart": restart}
            best["threshold"] = best_threshold(scored)
            state = copy.deepcopy(net.state_dict())
    net.load_state_dict(state)
    net.eval()
    return net, mean, std, best


def torch_proba(net: MuleSage, example: Example, mean: np.ndarray, std: np.ndarray) -> np.ndarray:
    data = _to_data(example, mean, std)
    with torch.no_grad():
        return torch.sigmoid(net(data.x, _edges(data))).numpy().astype(np.float64)


def _fit_job(args: tuple[Sequence[Example], Sequence[Sequence[Example]], int]) -> Any:
    torch.set_num_threads(1)
    torch.use_deterministic_algorithms(True)
    return fit(*args)


def _metrics(model: GnnModel, examples: Sequence[Example]) -> dict[str, Any]:
    rows = [(model.predict_proba(g), y) for g, y in examples]
    out: dict[str, Any] = pooled([counts(p, y, model.threshold) for p, y in rows])
    out["average_precision"] = average_precision(
        np.concatenate([p for p, _ in rows]), np.concatenate([y for _, y in rows])
    )
    return {k: round(v, 4) if isinstance(v, float) else v for k, v in out.items()}


def _preset_metrics(model: GnnModel) -> dict[str, dict[str, Any]]:
    truth = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))
    out = {}
    for name, labels in truth.items():
        graph = graph_input(featurise(load_transactions(PRESET_DIR / f"{name}.csv").df))
        illicit = {a for a, v in labels["accounts"].items() if v["label"] == "ILLICIT"}
        out[name] = _metrics(
            model, [(graph, np.asarray([a in illicit for a in graph.accounts], dtype=np.int64))]
        )
    return out


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train the MuleTrace AI graph neural network.")
    parser.add_argument("--weights-out", type=Path, default=GNN_PATH)
    parser.add_argument("--card-out", type=Path, default=GNN_CARD_PATH)
    parser.add_argument("--rbih", type=Path, required=True, help="scratch folder of app.data.rbih")
    args = parser.parse_args(argv)

    s = settings.seeds
    levels = list(STEALTH_LEVELS)
    train_jobs = [(seed, level, True) for seed, level in training_jobs()]
    val_jobs = [(seed, level, False) for level in levels for seed in s.stealth_validation]
    report_jobs = [(seed, level, False) for level in levels for seed in s.difficulty_eval]
    seeds = [{seed for seed, _, _ in jobs} for jobs in (train_jobs, val_jobs, report_jobs)]
    if any(a & b for a, b in itertools.combinations(seeds, 2)):
        raise RuntimeError("training, validation and reported seeds overlap")

    examples = build_examples([*train_jobs, *val_jobs, *report_jobs])
    train = examples[: len(train_jobs)]
    validation = examples[len(train_jobs) : len(train_jobs) + len(val_jobs)]
    reported = examples[len(train_jobs) + len(val_jobs) :]
    rbih_train, rbih_val, _ = (
        [(g.graph, g.y) for g in part] for part in rbih.load_groups(args.rbih)
    )
    both, validations = [*train, *rbih_train], [validation, rbih_val]
    with worker_pool() as pool:
        fitted = list(pool.map(_fit_job, [(both, validations, r) for r in RESTARTS]))
    net, mean, std, best = max(fitted, key=lambda f: f[3]["average_precision"])

    weights = {**net.arrays(), "mean": mean, "std": std}
    card: dict[str, Any] = {
        "model_version": MODEL_VERSION,
        "algorithm": "GraphSAGE, mean aggregation per relation (PyTorch Geometric)",
        "feature_order": list(GNN_FEATURES),
        "relations": list(RELATIONS),
        "architecture": {
            "layers": LAYERS,
            "hidden": HIDDEN,
            "parameters": sum(p.numel() for p in net.parameters()),
        },
        "training": {
            "optimiser": "AdamW",
            "learning_rate": LEARNING_RATE,
            "weight_decay": WEIGHT_DECAY,
            "dropout": DROPOUT,
            "epochs": EPOCHS,
            "graphs": len(train),
            "accounts": sum(len(y) for _, y in train),
            "mules": int(sum(y.sum() for _, y in train)),
            "rbih_graphs": len(rbih_train),
            "rbih_accounts": int(sum((y >= 0).sum() for _, y in rbih_train)),
            "rbih_mules": int(sum((y == 1).sum() for _, y in rbih_train)),
        },
        "threshold": best["threshold"],
        "validation": {
            "seeds": list(s.stealth_validation),
            "chosen_epoch": best["epoch"],
            # Our own validation seeds, then the RBI dataset's validation graphs.
            "average_precision_per_restart": [[round(v, 4) for v in f[3]["each"]] for f in fitted],
        },
        "library_versions": {
            "python": platform.python_version(),
            **{lib: metadata.version(lib) for lib in ("torch", "torch-geometric", "numpy")},
        },
    }
    model = GnnModel(
        {k: v.astype(np.float64) for k, v in weights.items()},
        MODEL_VERSION,
        best["threshold"],
        card,
    )
    n = len(s.difficulty_eval)
    card["difficulty_seeds"] = list(s.difficulty_eval)
    card["difficulty_metrics"] = {
        level: _metrics(model, reported[i * n : (i + 1) * n]) for i, level in enumerate(levels)
    }
    card["preset_metrics"] = _preset_metrics(model)
    np.savez_compressed(args.weights_out, **weights)
    args.card_out.write_text(json.dumps(card, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: card[k] for k in ("validation", "threshold", "difficulty_metrics")}))
    print(json.dumps(card["preset_metrics"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
