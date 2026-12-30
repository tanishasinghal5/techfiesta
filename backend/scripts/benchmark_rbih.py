"""External test: the app's scores on RBI Innovation Hub accounts no model was trained on.

Prepare the dataset with ``python -m app.data.rbih`` first (its docstring has the rules), then from
``backend/``::

    python -m scripts.benchmark_rbih --work /path/to/scratch

Scores the test groups exactly as the app would, with the current model, the one shipped up to v1.5
and the graph neural network. Writes ``docs/rbih.json`` and ``frontend/src/generated/rbih.json``.
"""

from __future__ import annotations

import argparse
import json
import pickle
from collections.abc import Sequence
from concurrent.futures import ProcessPoolExecutor
from functools import partial
from pathlib import Path
from typing import Any, Final

import numpy as np
import pandas as pd
from sklearn.metrics import average_precision_score, roc_auc_score

from app.config import settings
from app.data import rbih
from app.data.train_model import load_v2_model
from app.services.gnn import get_gnn, graph_input
from app.services.ml_scorer import get_model, score_accounts

ROOT: Final[Path] = Path(__file__).resolve().parents[2]
OUTPUTS: Final[tuple[Path, ...]] = (
    ROOT / "docs" / "rbih.json",
    ROOT / "frontend" / "src" / "generated" / "rbih.json",
)
FLAG_SCORE: Final[float] = settings.thresholds.medium_threshold


def score_group(job: rbih.Home, trimmed: Path, labels: pd.Series) -> dict[str, np.ndarray]:
    """Labels and scores of one group's labelled accounts."""
    patterns, bank = rbih.group_patterns(job, trimmed)
    graph = graph_input(patterns)
    accounts = list(graph.accounts)
    y = rbih.known_labels(accounts, bank, labels)

    def risk(model: Any) -> np.ndarray:
        return score_accounts(patterns, model).nodes["risk_score"].reindex(accounts).to_numpy()

    columns = {
        "y": y,
        "previous_score": risk(load_v2_model()),
        "score": risk(get_model()),
        "gnn": get_gnn().predict_proba(graph),
    }
    return {name: values[y >= 0] for name, values in columns.items()}


def metrics(p: np.ndarray, y: np.ndarray, threshold: float) -> dict[str, float | int | list[float]]:
    flagged = p >= threshold
    tp = int((flagged & (y == 1)).sum())
    rng = np.random.default_rng(1)
    draws = (rng.integers(0, len(y), len(y)) for _ in range(300))
    spread = np.percentile([average_precision_score(y[i], p[i]) for i in draws], [2.5, 97.5])
    return {
        "auc": round(float(roc_auc_score(y, p)), 4),
        "average_precision": round(float(average_precision_score(y, p)), 4),
        "average_precision_95": [round(float(v), 4) for v in spread],
        "flagged": int(flagged.sum()),
        "tp": tp,
        "recall": round(tp / int(y.sum()), 4),
        "precision": round(tp / max(1, int(flagged.sum())), 4),
        "fpr": round(float((flagged & (y == 0)).sum() / (y == 0).sum()), 4),
    }


def main(argv: Sequence[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description="Test on the RBI Innovation Hub dataset.")
    parser.add_argument("--work", type=Path, required=True, help="scratch folder of app.data.rbih")
    parser.add_argument("--jobs", type=int, default=3)
    args = parser.parse_args(argv)
    homes, labels = pickle.loads((args.work / "homes.pkl").read_bytes())  # noqa: S301 - our own
    _, _, test = rbih.split(homes)
    with ProcessPoolExecutor(args.jobs) as pool:
        score = partial(score_group, trimmed=args.work / "trimmed", labels=labels)
        parts = list(pool.map(score, test))
    column = {name: np.concatenate([p[name] for p in parts]) for name in parts[0]}
    y = column["y"]
    report = {
        "dataset": "kaggle.com/datasets/abhyudayrbih/rbih-nfpc-phase-2",
        "history_days": rbih.HISTORY_DAYS,
        "accounts": {"labelled": len(y), "mules": int(y.sum())},
        "model_version": get_model().version,
        "previous_version": load_v2_model().version,
        "gnn_version": get_gnn().version,
        "methods": {
            "previous_score": metrics(column["previous_score"], y, FLAG_SCORE),
            "score": metrics(column["score"], y, FLAG_SCORE),
            "gnn": metrics(column["gnn"], y, get_gnn().threshold),
        },
    }
    for path in OUTPUTS:
        path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
