"""Learning from analyst verdicts: train a candidate model, test it, replace the current one only
if it is better.

The candidate uses the shipped recipe and the shipped synthetic corpus plus every saved verdict,
each weighted as ``verdict_weight`` synthetic accounts. It must pass three tests:

1. General data: on the gate datasets (seeds 501-506 at every difficulty level, used for nothing
   else) its F1 may not be lower and its false positive rate may not be higher.
2. Verdicts: its log loss on verdicts it was not trained on must be lower. Whole groups (a ring,
   or a single account outside any ring) are held out in turn, because accounts of one ring look
   alike. The current model gets the same treatment: verdicts it has learned from are held out
   of a retrained copy of it, so neither side is judged on its own training data.
3. Agreement: the current model must predict those verdicts better than a coin flip. Verdicts that
   contradict it more than that are more likely wrong than right, and on the large corpus of v1.6
   a few wrong ones no longer show up in test 1.

A rejected candidate is recorded with its numbers and the reason, and is not kept.
"""

from __future__ import annotations

import json
import logging
import threading
from collections.abc import Sequence
from dataclasses import replace
from typing import Any, Final

import numpy as np
import pandas as pd
import xgboost as xgb

from app.config import settings
from app.data import train_model as tm
from app.services.case_store import CaseStore
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.ml_scorer import (
    VERDICT_CONFIRMED,
    MuleModel,
    evaluate,
    featurise,
    isolation_scores,
    score_accounts,
)
from app.services.pattern_detector import PatternResults

logger = logging.getLogger("muletrace")

_EPS: Final[float] = 1e-6
_COIN_FLIP_LOSS: Final[float] = float(np.log(2))
Row = dict[str, Any]


class LearningError(ValueError):
    """Training cannot start; the message says why."""


def _training_row(verdict: Row) -> Row:
    return {
        "account": f"{verdict['dataset']}/{verdict['account_id']}",
        "dataset": verdict["dataset"],
        "group": f"{verdict['dataset']}/{verdict['grouping']}",
        "label": int(verdict["verdict"] == VERDICT_CONFIRMED),
        # Verdicts saved before v1.6 have no amounts or channels; XGBoost treats NaN as unknown.
        "features": [float(verdict["features"].get(c, "nan")) for c in FEATURE_COLUMNS],
    }


def _matrix(rows: Sequence[Row]) -> np.ndarray:
    return np.asarray([r["features"] for r in rows], dtype=np.float32).reshape(
        -1, len(FEATURE_COLUMNS)
    )


def fit_with_verdicts(
    corpus: tuple[np.ndarray, np.ndarray], rows: Sequence[Row], version: str
) -> MuleModel:
    """The shipped recipe on the shipped corpus plus weighted verdict rows."""
    x, y = corpus
    labels = np.asarray([r["label"] for r in rows], dtype=np.int64)
    weight = np.concatenate([np.ones(len(y)), np.full(len(rows), settings.learning.verdict_weight)])
    clf = tm.fit(np.vstack([x, _matrix(rows)]), np.concatenate([y, labels]), weight)
    return tm.wrap(clf, version)


def _folds(rows: Sequence[Row]) -> list[set[str]]:
    """Groups of accounts to hold out together, spread over at most ``max_folds`` folds."""
    sizes: dict[str, int] = {}
    for r in rows:
        sizes[r["group"]] = sizes.get(r["group"], 0) + 1
    n = min(settings.learning.max_folds, len(sizes))
    folds: list[set[str]] = [set() for _ in range(n)]
    load = [0] * n
    for group, size in sorted(sizes.items(), key=lambda g: (-g[1], g[0])):
        i = load.index(min(load))
        folds[i].add(group)
        load[i] += size
    return folds


def _verdict_loss(model: MuleModel, rows: Sequence[Row]) -> list[float]:
    p = np.clip(
        model.predict_proba(pd.DataFrame(_matrix(rows), columns=list(FEATURE_COLUMNS))),
        _EPS,
        1 - _EPS,
    )
    return [
        float(-np.log(q if r["label"] else 1 - q)) for q, r in zip(p.tolist(), rows, strict=True)
    ]


def _without_giveaways(patterns: PatternResults, seed: int) -> PatternResults:
    """Shuffled amounts and channels: spotting our generator's habits must not win promotion."""
    arts = patterns.artifacts
    features = tm.shuffle_payments(arts.node_features, seed)
    return replace(patterns, artifacts=replace(arts, node_features=features))


class LearningService:
    """Owns the active model and runs at most one retraining at a time, in the background."""

    def __init__(self, store: CaseStore, shipped: MuleModel) -> None:
        self._store = store
        self._shipped = shipped
        self._lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._stage: str | None = None
        self._error: str | None = None
        self._gate_data: list[tuple[Any, np.ndarray | None, Row]] | None = None
        self._active, self._learned = self._load()

    def _load(self) -> tuple[MuleModel, list[Row]]:
        saved = self._store.active_model()
        if saved is None:
            return self._shipped, []
        if saved["base_version"] != self._shipped.version:
            logger.warning(
                "Ignoring saved model %s: it was built on %s, this release ships %s",
                saved["version"],
                saved["base_version"],
                self._shipped.version,
            )
            return self._shipped, []
        booster = xgb.Booster()
        booster.load_model(bytearray(saved["booster"]))
        model = MuleModel(booster, tuple(FEATURE_COLUMNS), saved["version"], saved["card"])
        return model, saved["training"]

    @property
    def active(self) -> MuleModel:
        return self._active

    def learned_from(self, dataset: str) -> int:
        """How many verdicts of this dataset the active model was trained on."""
        return sum(r["dataset"] == dataset for r in self._learned)

    # ----------------------------------------------------------------------- status

    def blocked_reason(self) -> str | None:
        """Why retraining cannot start now, or None."""
        rows = [_training_row(v) for v in self._store.all_verdicts()]
        p = settings.learning
        if len(rows) < p.min_verdicts:
            return f"Needs at least {p.min_verdicts} verdicts, {len(rows)} saved so far."
        if len({r["group"] for r in rows}) < p.min_groups:
            return "All verdicts are about one ring. Review an account outside it too."
        if self._keys(rows) == self._keys(self._learned):
            return "The current model has already learned from these verdicts."
        return None

    @staticmethod
    def _keys(rows: Sequence[Row]) -> set[tuple[str, int]]:
        return {(r["account"], r["label"]) for r in rows}

    def status(self) -> dict[str, Any]:
        verdicts = self._store.all_verdicts()
        confirmed = sum(v["verdict"] == VERDICT_CONFIRMED for v in verdicts)
        stage = self._stage
        return {
            "active_version": self._active.version,
            "shipped_version": self._shipped.version,
            "confirmed_fraud": confirmed,
            "false_positives": len(verdicts) - confirmed,
            "min_verdicts": settings.learning.min_verdicts,
            "running": stage is not None,
            "stage": stage,
            "error": self._error,
            "blocked_reason": self.blocked_reason(),
            "runs": self._store.model_runs(),
        }

    # ----------------------------------------------------------------------- training

    def start(self) -> None:
        with self._lock:
            if self._stage is not None:
                raise LearningError("A retraining is already running.")
            reason = self.blocked_reason()
            if reason:
                raise LearningError(reason)
            self._stage, self._error = "Training the candidate", None
            self._thread = threading.Thread(target=self._run, name="learning", daemon=True)
            self._thread.start()

    def wait(self, timeout: float | None = None) -> None:
        if self._thread is not None:
            self._thread.join(timeout)

    def _run(self) -> None:
        try:
            self._train()
        except Exception:
            # The thread has no caller to raise to; the UI shows this and the log has the cause.
            logger.exception("Retraining failed")
            self._error = "Retraining failed. The current model is unchanged."
        finally:
            self._stage = None

    def _train(self) -> None:
        rows = [_training_row(v) for v in self._store.all_verdicts()]
        run_id = self._store.next_run_id()
        version = f"{self._shipped.version}+verdicts.{run_id}"
        corpus = tm.load_corpus()
        candidate = fit_with_verdicts(corpus, rows, version)
        self._stage = "Testing on verdicts it has not seen"
        loss = self._cross_check(corpus, rows)
        self._stage = "Testing on general data"
        gate = {
            "current": self.gate_metrics(self._active),
            "candidate": self.gate_metrics(candidate),
        }
        promoted, reason = decide(loss, gate)
        report = {
            "verdicts": len(rows),
            "confirmed_fraud": sum(r["label"] for r in rows),
            "groups": len({r["group"] for r in rows}),
            "compared_with": self._active.version,
            "verdict_loss": loss,
            "gate": gate,
            "gate_seeds": list(settings.seeds.learning_gate),
            "reason": reason,
        }
        if not promoted:
            self._store.add_model_run(
                run_id, version, self._shipped.version, False, report, rows, None, None
            )
            return
        self._stage = "Writing its model card"
        card = self._card(candidate, version, len(rows))
        booster = bytes(candidate.booster.save_raw("ubj"))
        self._store.add_model_run(
            run_id, version, self._shipped.version, True, report, rows, card, booster
        )
        self._active = MuleModel(candidate.booster, candidate.feature_order, version, card)
        self._learned = rows

    def _cross_check(
        self, corpus: tuple[np.ndarray, np.ndarray], rows: list[Row]
    ) -> dict[str, float]:
        """Mean log loss of both recipes on held-out verdict groups."""
        current: list[float] = []
        candidate: list[float] = []
        for held in _folds(rows):
            test = [r for r in rows if r["group"] in held]
            tested = {r["account"] for r in test}
            rest = [r for r in rows if r["group"] not in held]
            known = [
                r for r in self._learned if r["group"] not in held and r["account"] not in tested
            ]
            if len(known) == len(self._learned):
                before = self._active
            else:
                before = fit_with_verdicts(corpus, known, "check") if known else self._shipped
            current += _verdict_loss(before, test)
            candidate += _verdict_loss(fit_with_verdicts(corpus, rest, "check"), test)
        return {"current": float(np.mean(current)), "candidate": float(np.mean(candidate))}

    def gate_metrics(self, model: MuleModel) -> dict[str, Any]:
        if self._gate_data is None:
            data = []
            for level in tm.STEALTH_LEVELS:
                for seed in settings.seeds.learning_gate:
                    df, truth = tm.labelled_dataset(seed, level=level)
                    patterns = _without_giveaways(featurise(df), seed)
                    data.append(
                        (patterns, isolation_scores(patterns.artifacts.node_features), truth)
                    )
            self._gate_data = data
        return tm.pooled(
            [
                evaluate(score_accounts(p, model, iso_norm=iso, reuse_iso=True), truth)
                for p, iso, truth in self._gate_data
            ]
        )

    def _card(self, model: MuleModel, version: str, verdicts: int) -> dict[str, Any]:
        """The shipped card with every measured number measured again for this model."""
        difficulty = tm.difficulty_metrics(
            {"previous_model": self._shipped, "model": model}, parallel=False
        )
        card = {
            **self._shipped.card,
            "model_version": version,
            "held_out_metrics": tm.rounded(tm.held_out_metrics(model)),
            "difficulty_metrics": {k: tm.rounded(v) for k, v in difficulty.items()},
            "learned_from_verdicts": verdicts,
        }
        return json.loads(json.dumps(card))

    def revert(self) -> None:
        """Go back to the shipped model. Saved verdicts and past runs stay."""
        with self._lock:
            if self._stage is not None:
                raise LearningError("Wait until the retraining has finished.")
            self._store.use_shipped_model(self._shipped.version)
            self._active, self._learned = self._shipped, []


def decide(loss: dict[str, float], gate: dict[str, dict[str, Any]]) -> tuple[bool, str]:
    """The promotion rule, with its reason in one sentence."""
    old, new = gate["current"], gate["candidate"]
    if new["f1"] < old["f1"] - _EPS:
        return False, (f"Worse on general data: F1 fell from {old['f1']:.4f} to {new['f1']:.4f}.")
    if new["fpr"] > old["fpr"] + _EPS:
        return False, (
            "More false alarms on general data: "
            f"{old['fp']} innocent accounts flagged before, {new['fp']} now."
        )
    if loss["current"] > _COIN_FLIP_LOSS:
        return False, (
            "The verdicts mostly contradict the current model. Have a second person check them, "
            "and judge the accounts it gets right too."
        )
    if loss["candidate"] >= loss["current"] - _EPS:
        return False, "It did not predict unseen verdicts better than the current model."
    return True, "Better on unseen verdicts and no worse on general data."


__all__ = ["LearningError", "LearningService", "decide", "fit_with_verdicts"]
