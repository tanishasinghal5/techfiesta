"""Train the XGBoost mule classifier and write the model card (Step 2.3, spec Section 2.9).

Training corpus: seeds 101-112, each a dataset with randomised ring sizes, timings, amounts and
fees. Held-out evaluation: seeds 7, 8, 9 (never used in training) and the combined_demo preset.
Run from ``backend/``::

    python -m app.data.train_model

Writes ``app/data/xgb_mule_model.json`` and ``app/data/model_card.json``.
"""

from __future__ import annotations

import argparse
import json
import platform
import sys
from collections.abc import Sequence
from importlib import metadata
from pathlib import Path
from typing import Any, Final

import numpy as np
import pandas as pd
import xgboost as xgb

from app.config import settings
from app.data.generator import generate_dataset, to_csv_bytes
from app.services.csv_loader import load_transactions
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.ml_scorer import (
    MODEL_CARD_PATH,
    MODEL_PATH,
    MuleModel,
    evaluate,
    featurise,
    score_accounts,
)

MODEL_VERSION: Final[str] = "mule-xgb-1.0.0"
PRESET_DIR: Final[Path] = Path(__file__).resolve().parent / "presets"
_LIBRARIES: Final[tuple[str, ...]] = (
    "xgboost",
    "scikit-learn",
    "networkx",
    "pandas",
    "numpy",
    "scipy",
    "faker",
)


def randomised_params(seed: int) -> tuple[int, dict[str, Any]]:
    """Background size and generator overrides drawn from ``seed`` (ring sizes, timings, fees)."""
    rng = np.random.default_rng(10_000 + seed)
    fee_lo = float(rng.uniform(0.005, 0.02))
    dwell_lo = int(rng.integers(30, 121))
    gap_lo = int(rng.integers(3, 11))
    syn_fee_lo = float(rng.uniform(0.005, 0.02))
    params: dict[str, Any] = {
        "smurf_mules": int(rng.integers(6, 17)),
        "smurf_cash_outs": int(rng.integers(1, 4)),
        "smurf_total_range": (float(rng.uniform(2e5, 6e5)), float(rng.uniform(6e5, 1.5e6))),
        "smurf_fee_range": (fee_lo, fee_lo + float(rng.uniform(0.005, 0.02))),
        "smurf_dwell_s": (dwell_lo, dwell_lo + int(rng.integers(120, 400))),
        "layering_cycle_size": int(rng.integers(3, 6)),
        "layering_chain_hops": int(rng.integers(3, 7)),
        "layering_amount_range": (float(rng.uniform(1e5, 3e5)), float(rng.uniform(3e5, 9e5))),
        "layering_fee": float(rng.uniform(0.01, 0.03)),
        "layering_gap_mins": (gap_lo, gap_lo + int(rng.integers(15, 36))),
        "syndicate_pairs": int(rng.integers(2, 5)),
        "syndicate_victims_per_pair": int(rng.integers(2, 5)),
        "syndicate_amount_range": (float(rng.uniform(2e3, 8e3)), float(rng.uniform(1.5e4, 4e4))),
        "syndicate_fee_range": (syn_fee_lo, syn_fee_lo + float(rng.uniform(0.005, 0.02))),
        "background_amount_median": float(rng.uniform(800, 2000)),
        "merchant_payments": int(rng.integers(30, 51)),
    }
    return int(rng.integers(800, 2501)), params


def training_background_size(seed: int, default: int) -> int:
    """Training-only size variety: odd training seeds use a small background (300-800 rows).

    Several features (community_density above all) depend on dataset size, and the demo presets
    have only 400 background rows. Training only on 800-2,500-row backgrounds left those presets
    out of distribution (Step 2.4 fix, logged in status.md). Held-out seeds are unaffected.
    """
    if seed not in settings.seeds.training or seed % 2 == 0:
        return default
    return int(np.random.default_rng(30_000 + seed).integers(300, 801))


def labelled_dataset(seed: int, training: bool = False) -> tuple[pd.DataFrame, dict[str, Any]]:
    """A randomised dataset for ``seed`` loaded through the real CSV path, with ground truth."""
    n_background, params = randomised_params(seed)
    if training:
        n_background = training_background_size(seed, n_background)
    df, truth = generate_dataset(seed, n_background, params=params)
    return load_transactions(to_csv_bytes(df)).df, truth


def features_and_labels(df: pd.DataFrame, truth: dict[str, Any]) -> tuple[pd.DataFrame, np.ndarray]:
    features = featurise(df).artifacts.node_features
    illicit = {a for a, v in truth["accounts"].items() if v["label"] == "ILLICIT"}
    labels = np.asarray([a in illicit for a in features.index], dtype=np.int64)
    return features, labels


def train(seeds: Sequence[int]) -> tuple[xgb.XGBClassifier, dict[str, Any]]:
    frames: list[pd.DataFrame] = []
    labels: list[np.ndarray] = []
    for seed in seeds:
        df, truth = labelled_dataset(seed, training=True)
        x, y = features_and_labels(df, truth)
        frames.append(x)
        labels.append(y)
    x_train = pd.concat(frames, axis=0, ignore_index=True)[list(FEATURE_COLUMNS)]
    y_train = np.concatenate(labels)
    n_pos = int(y_train.sum())
    n_neg = int(len(y_train) - n_pos)
    if n_pos == 0 or n_neg == 0:
        raise RuntimeError("training corpus needs both classes")
    p = settings.scoring
    clf = xgb.XGBClassifier(
        n_estimators=p.xgb_n_estimators,
        max_depth=p.xgb_max_depth,
        learning_rate=p.xgb_learning_rate,
        tree_method=p.xgb_tree_method,
        n_jobs=p.n_jobs,
        random_state=settings.seeds.global_seed,
        scale_pos_weight=n_neg / n_pos,
        eval_metric="logloss",
    )
    clf.fit(x_train, y_train)
    stats = {"rows": len(y_train), "positives": n_pos, "negatives": n_neg}
    return clf, stats


def _wrap(clf: xgb.XGBClassifier) -> MuleModel:
    booster = clf.get_booster()
    booster.feature_names = list(FEATURE_COLUMNS)
    return MuleModel(booster, tuple(FEATURE_COLUMNS), MODEL_VERSION)


def held_out_metrics(model: MuleModel) -> dict[str, dict[str, float | int]]:
    """AC-2 metrics on held-out seeds and on the committed combined_demo preset."""
    results: dict[str, dict[str, float | int]] = {}
    for seed in settings.seeds.held_out:
        df, truth = labelled_dataset(seed)
        results[f"seed_{seed}"] = evaluate(score_accounts(featurise(df), model), truth)
    gt = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))
    demo = load_transactions(PRESET_DIR / "combined_demo.csv").df
    results["combined_demo"] = evaluate(score_accounts(featurise(demo), model), gt["combined_demo"])
    return results


def _versions() -> dict[str, str]:
    versions = {"python": platform.python_version()}
    for lib in _LIBRARIES:
        versions[lib] = metadata.version(lib)
    return versions


def _round(metrics: dict[str, dict[str, float | int]]) -> dict[str, dict[str, float | int]]:
    return {
        k: {m: (round(v, 4) if isinstance(v, float) else v) for m, v in vals.items()}
        for k, vals in metrics.items()
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train the MuleTrace AI XGBoost model.")
    parser.add_argument("--model-out", type=Path, default=MODEL_PATH)
    parser.add_argument("--card-out", type=Path, default=MODEL_CARD_PATH)
    args = parser.parse_args(argv)

    training = settings.seeds.training
    held_out = settings.seeds.held_out
    if set(training) & set(held_out):
        raise RuntimeError("training and held-out seeds overlap")
    clf, stats = train(training)
    model = _wrap(clf)
    metrics = _round(held_out_metrics(model))

    p = settings.scoring
    card = {
        "model_version": MODEL_VERSION,
        "feature_order": list(FEATURE_COLUMNS),
        "training_seeds": list(training),
        "held_out_seeds": list(held_out),
        "demo_seed": settings.seeds.demo,
        "training_corpus": stats,
        "xgboost_params": {
            "n_estimators": p.xgb_n_estimators,
            "max_depth": p.xgb_max_depth,
            "learning_rate": p.xgb_learning_rate,
            "tree_method": p.xgb_tree_method,
            "n_jobs": p.n_jobs,
            "random_state": settings.seeds.global_seed,
            "scale_pos_weight": round(stats["negatives"] / stats["positives"], 6),
        },
        "score_weights": {
            "xgb_weight": p.xgb_weight,
            "iso_weight": p.iso_weight,
            "rule_boost": p.rule_boost,
            "propagation_weight": p.propagation_weight,
        },
        "thresholds": {
            "risk_threshold": settings.thresholds.risk_threshold,
            "medium_threshold": settings.thresholds.medium_threshold,
            "dwell_threshold_mins": settings.thresholds.dwell_threshold_mins,
            "pass_through_threshold": settings.thresholds.pass_through_threshold,
        },
        "library_versions": _versions(),
        "held_out_metrics": metrics,
        "note": "Synthetic data only: metrics show the method on planted patterns, "
        "not performance on real UPI or bank data.",
    }
    args.model_out.parent.mkdir(parents=True, exist_ok=True)
    model.booster.save_model(str(args.model_out))
    args.card_out.write_text(json.dumps(card, indent=2) + "\n", encoding="utf-8")
    for name, m in metrics.items():
        print(
            f"{name}: recall={m['recall']:.3f} fpr={m['fpr']:.3f} precision={m['precision']:.3f} "
            f"auc={m['auc']:.3f} merch_low={m['merchants_low']} roles={m['role_accuracy']:.3f}"
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
