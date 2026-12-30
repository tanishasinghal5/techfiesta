"""Train the XGBoost mule classifier and write the model card (Step 2.3, spec Section 2.9).

Training corpus: seeds 101-112 and 601-636 (easy), 201-212 and 637-672 (medium), 213-230 and
673-726 (hard), each a dataset with
randomised ring sizes, timings, amounts and fees; see ``STEALTH_LEVELS``. Since v3 also the
training accounts of the RBI Innovation Hub dataset (``app/data/rbih.py``). The amount and channel
signals are learned from those alone: in our own datasets they are shuffled. Held-out evaluation:
seeds 7, 8, 9 and the combined_demo preset, plus seeds 301-310 at every difficulty level, where
the model is compared with a rules-only baseline and with the v1 model (easy data only). Model
settings were chosen on seeds 401-406, so the reported seeds stayed unseen until the end.
Run from ``backend/``::

    python -m app.data.train_model

Writes ``app/data/xgb_mule_model.json``, ``app/data/model_card.json`` and the training corpus
``app/data/training_corpus.npz``.
"""

from __future__ import annotations

import argparse
import json
import multiprocessing
import os
import platform
import sys
from collections.abc import Iterable, Sequence
from concurrent.futures import ProcessPoolExecutor
from importlib import metadata
from pathlib import Path
from typing import Any, Final

import numpy as np
import pandas as pd
import xgboost as xgb

from app.config import settings
from app.data import rbih
from app.data.generator import STEALTH_LEVELS, generate_dataset, to_csv_bytes
from app.services.csv_loader import load_transactions
from app.services.graph_engine import FEATURE_COLUMNS, MOVEMENT_FEATURES, PAYMENT_FEATURES
from app.services.ml_scorer import (
    MODEL_CARD_PATH,
    MODEL_PATH,
    MuleModel,
    evaluate,
    featurise,
    isolation_scores,
    score_accounts,
)
from app.services.pattern_detector import PatternResults
from app.services.rules_baseline import rules_only_flags

MODEL_VERSION: Final[str] = "mule-xgb-3.0.0"
# The model shipped up to v1.2, trained on easy data only. Kept for the difficulty comparison.
V1_MODEL_PATH: Final[Path] = Path(__file__).resolve().parent / "xgb_mule_model_v1.json"
# Shipped in v1.3 to v1.5: our own data only, no amounts or channels. Kept for the external test.
V2_MODEL_PATH: Final[Path] = Path(__file__).resolve().parent / "xgb_mule_model_v2.json"
CORPUS_PATH: Final[Path] = Path(__file__).resolve().parent / "training_corpus.npz"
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


def labelled_dataset(
    seed: int, training: bool = False, level: str = "easy"
) -> tuple[pd.DataFrame, dict[str, Any]]:
    """A randomised dataset for ``seed`` loaded through the real CSV path, with ground truth."""
    n_background, params = randomised_params(seed)
    params = {**params, **STEALTH_LEVELS[level]}
    if training:
        n_background = training_background_size(seed, n_background)
    df, truth = generate_dataset(seed, n_background, params=params)
    return load_transactions(to_csv_bytes(df)).df, truth


def features_and_labels(df: pd.DataFrame, truth: dict[str, Any]) -> tuple[pd.DataFrame, np.ndarray]:
    features = featurise(df).artifacts.node_features
    illicit = {a for a, v in truth["accounts"].items() if v["label"] == "ILLICIT"}
    labels = np.asarray([a in illicit for a in features.index], dtype=np.int64)
    return features, labels


def shuffle_payments(features: pd.DataFrame, seed: int) -> pd.DataFrame:
    """Hand each account the amounts and channels of a random account of the same dataset.

    The generator gives planted rings larger sums and IMPS transfers. Trained on that, XGBoost finds
    97% of the hard mules on our data and does no better than guessing on anyone else's. Shuffled,
    these signals keep realistic values but say nothing about who is a mule.
    """
    out = features.copy()
    order = np.random.default_rng(40_000 + seed).permutation(len(features))
    columns = list(PAYMENT_FEATURES)
    out[columns] = features[columns].to_numpy()[order]
    return out


def training_jobs() -> list[tuple[int, str]]:
    """(seed, difficulty level) of every training dataset."""
    s = settings.seeds
    return [
        *((seed, "easy") for seed in s.training),
        *((seed, "medium") for seed in s.stealth_training_medium),
        *((seed, "hard") for seed in s.stealth_training_hard),
        *((seed, "easy") for seed in s.extra_training_easy),
        *((seed, "medium") for seed in s.extra_training_medium),
        *((seed, "hard") for seed in s.extra_training_hard),
    ]


def _training_part(job: tuple[int, str]) -> tuple[pd.DataFrame, np.ndarray]:
    features, labels = features_and_labels(*labelled_dataset(job[0], training=True, level=job[1]))
    return shuffle_payments(features, job[0]), labels


def worker_pool() -> ProcessPoolExecutor:
    """Up to 4 workers. Spawned, not forked: XGBoost's threads do not survive a fork safely."""
    workers = max(1, min(4, os.cpu_count() or 1))
    return ProcessPoolExecutor(workers, mp_context=multiprocessing.get_context("spawn"))


def build_corpus(jobs: Sequence[tuple[int, str]]) -> tuple[np.ndarray, np.ndarray]:
    """Features (float32, as XGBoost stores them) and labels of our own training accounts."""
    # Datasets are built in parallel but always joined in job order, so the result is the same.
    with worker_pool() as pool:
        parts = list(pool.map(_training_part, jobs))
    frames = [x for x, _ in parts]
    labels = [y for _, y in parts]
    x_train = pd.concat(frames, axis=0, ignore_index=True)[list(FEATURE_COLUMNS)]
    y_train = np.concatenate(labels)
    return x_train.to_numpy(dtype=np.float32), y_train


def load_corpus(path: Path = CORPUS_PATH) -> tuple[np.ndarray, np.ndarray]:
    """Everything the shipped model learned from: our own accounts, then the RBI dataset's."""
    with np.load(path) as data:
        own = data["x"], data["y"].astype(np.int64)
    return with_rbih(*own)


def with_rbih(x: np.ndarray, y: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    x_rbih, y_rbih = rbih.load_training()
    return np.vstack([x, x_rbih]), np.concatenate([y, y_rbih])


def fit(x: np.ndarray, y: np.ndarray, weight: np.ndarray | None = None) -> xgb.XGBClassifier:
    """The one training recipe, used here and when retraining on analyst verdicts."""
    p = settings.scoring
    clf = xgb.XGBClassifier(
        n_estimators=p.xgb_n_estimators,
        max_depth=p.xgb_max_depth,
        learning_rate=p.xgb_learning_rate,
        tree_method=p.xgb_tree_method,
        n_jobs=p.n_jobs,
        random_state=settings.seeds.global_seed,
        eval_metric="logloss",
    )
    clf.fit(x, y, sample_weight=weight)
    return clf


def train(x_train: np.ndarray, y_train: np.ndarray) -> tuple[xgb.XGBClassifier, dict[str, Any]]:
    n_pos = int(y_train.sum())
    n_neg = int(len(y_train) - n_pos)
    if n_pos == 0 or n_neg == 0:
        raise RuntimeError("training corpus needs both classes")
    clf = fit(x_train, y_train)
    stats = {"rows": len(y_train), "positives": n_pos, "negatives": n_neg}
    return clf, stats


def wrap(clf: xgb.XGBClassifier, version: str = MODEL_VERSION) -> MuleModel:
    booster = clf.get_booster()
    booster.feature_names = list(FEATURE_COLUMNS)
    booster.feature_types = ["float"] * len(FEATURE_COLUMNS)
    return MuleModel(booster, tuple(FEATURE_COLUMNS), version)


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


def pooled(rows: Sequence[dict[str, float | int]]) -> dict[str, float | int]:
    """Add up the confusion counts of several datasets, then compute the rates once."""
    tp, fp, fn, tn = (int(sum(r[k] for r in rows)) for k in ("tp", "fp", "fn", "tn"))
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    return {
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "tn": tn,
        "precision": precision,
        "recall": recall,
        "f1": f1,
        "fpr": fp / (fp + tn) if fp + tn else 0.0,
    }


def _flag_counts(flagged: set[str], accounts: set[str], truth: dict[str, Any]) -> dict[str, int]:
    illicit = {a for a, v in truth["accounts"].items() if v["label"] == "ILLICIT"}
    return {
        "tp": len(flagged & illicit),
        "fp": len(flagged - illicit),
        "fn": len(illicit - flagged),
        "tn": len(accounts - illicit - flagged),
    }


def _evaluation_part(
    job: tuple[int, str],
) -> tuple[str, PatternResults, np.ndarray | None, dict[str, Any]]:
    df, truth = labelled_dataset(job[0], level=job[1])
    patterns = featurise(df)
    return job[1], patterns, isolation_scores(patterns.artifacts.node_features), truth


def difficulty_metrics(
    models: dict[str, MuleModel], parallel: bool = True
) -> dict[str, dict[str, dict[str, Any]]]:
    """Pooled metrics per difficulty level for the rules-only baseline and each model.

    ``parallel=False`` stays in this process (used inside the API server).
    """
    jobs = [(seed, level) for level in STEALTH_LEVELS for seed in settings.seeds.difficulty_eval]
    parts: Iterable[tuple[str, PatternResults, np.ndarray | None, dict[str, Any]]]
    if parallel:
        with worker_pool() as pool:
            parts = list(pool.map(_evaluation_part, jobs))
    else:
        parts = map(_evaluation_part, jobs)
    rows: dict[str, dict[str, list[dict[str, Any]]]] = {
        level: {name: [] for name in ("rules_only", *models)} for level in STEALTH_LEVELS
    }
    for level, patterns, iso, truth in parts:
        accounts = set(patterns.artifacts.node_features.index)
        rows[level]["rules_only"].append(_flag_counts(rules_only_flags(patterns), accounts, truth))
        for name, model in models.items():
            scored = score_accounts(patterns, model, iso_norm=iso, reuse_iso=True)
            rows[level][name].append(evaluate(scored, truth))
    return {
        level: {name: pooled(r) for name, r in by_name.items()} for level, by_name in rows.items()
    }


def load_v1_model() -> MuleModel:
    booster = xgb.Booster()
    booster.load_model(str(V1_MODEL_PATH))
    return MuleModel(booster, MOVEMENT_FEATURES, "mule-xgb-1.0.0")


def load_v2_model() -> MuleModel:
    booster = xgb.Booster()
    booster.load_model(str(V2_MODEL_PATH))
    return MuleModel(booster, MOVEMENT_FEATURES, "mule-xgb-2.0.0")


def _versions() -> dict[str, str]:
    versions = {"python": platform.python_version()}
    for lib in _LIBRARIES:
        versions[lib] = metadata.version(lib)
    return versions


def rounded(metrics: dict[str, dict[str, float | int]]) -> dict[str, dict[str, float | int]]:
    return {
        k: {m: (round(v, 4) if isinstance(v, float) else v) for m, v in vals.items()}
        for k, vals in metrics.items()
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Train the MuleTrace AI XGBoost model.")
    parser.add_argument("--model-out", type=Path, default=MODEL_PATH)
    parser.add_argument("--corpus-out", type=Path, default=CORPUS_PATH)
    parser.add_argument("--card-out", type=Path, default=MODEL_CARD_PATH)
    args = parser.parse_args(argv)

    training = settings.seeds.training
    held_out = settings.seeds.held_out
    jobs = training_jobs()
    used = {seed for seed, _ in jobs}
    gate = set(settings.seeds.learning_gate)
    reported = {*held_out, *settings.seeds.difficulty_eval, settings.seeds.demo}
    if used & (reported | set(settings.seeds.stealth_validation) | gate):
        raise RuntimeError("training and held-out seeds overlap")
    x_own, y_own = build_corpus(jobs)
    clf, stats = train(*with_rbih(x_own, y_own))
    stats |= {
        "rbih_rows": stats["rows"] - len(y_own),
        "rbih_positives": stats["positives"] - int(y_own.sum()),
    }
    model = wrap(clf)
    metrics = rounded(held_out_metrics(model))
    difficulty = {
        level: rounded(rows)
        for level, rows in difficulty_metrics(
            {"previous_model": load_v1_model(), "model": model}
        ).items()
    }

    p = settings.scoring
    card = {
        "model_version": MODEL_VERSION,
        "feature_order": list(FEATURE_COLUMNS),
        "training_seeds": list(training),
        "stealth_training_seeds": {
            "easy": list(settings.seeds.extra_training_easy),
            "medium": [
                *settings.seeds.stealth_training_medium,
                *settings.seeds.extra_training_medium,
            ],
            "hard": [*settings.seeds.stealth_training_hard, *settings.seeds.extra_training_hard],
        },
        "validation_seeds": list(settings.seeds.stealth_validation),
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
        "difficulty_seeds": list(settings.seeds.difficulty_eval),
        "difficulty_metrics": difficulty,
        "note": "Synthetic data only, ours and the RBI Innovation Hub's: metrics show the method "
        "on planted patterns, not performance on real UPI or bank data.",
    }
    args.model_out.parent.mkdir(parents=True, exist_ok=True)
    model.booster.save_model(str(args.model_out))
    np.savez_compressed(args.corpus_out, x=x_own, y=y_own.astype(np.int8))
    args.card_out.write_text(json.dumps(card, indent=2) + "\n", encoding="utf-8")
    for name, m in metrics.items():
        print(
            f"{name}: recall={m['recall']:.3f} fpr={m['fpr']:.3f} precision={m['precision']:.3f} "
            f"auc={m['auc']:.3f} merch_low={m['merchants_low']} roles={m['role_accuracy']:.3f}"
        )
    for level, rows in difficulty.items():
        for name, m in rows.items():
            print(
                f"{level}/{name}: recall={m['recall']:.3f} precision={m['precision']:.3f} "
                f"f1={m['f1']:.3f} fpr={m['fpr']:.4f}"
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())
