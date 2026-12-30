"""Amount and channel signals (v1.6): their values, and that our own data cannot teach them."""

from __future__ import annotations

import numpy as np
import pandas as pd
import pytest

from app.data import train_model as tm
from app.services import learning, pipeline
from app.services.graph_engine import (
    FEATURE_COLUMNS,
    MOVEMENT_FEATURES,
    PAYMENT_FEATURES,
    compute_payment_features,
)
from app.services.ml_scorer import get_model


def test_values_count_both_directions() -> None:
    df = pd.DataFrame(
        [
            ("a", "b", 49_500.0, "UPI"),
            ("b", "c", 1_000.0, "IMPS"),
            ("c", "b", 777.0, "NEFT"),
        ],
        columns=["sender_id", "receiver_id", "amount", "channel"],
    )
    b = compute_payment_features(df, ["a", "b", "c", "alone"]).loc["b"]
    assert (b["median_amount"], b["largest_amount"]) == (1_000.0, 49_500.0)
    assert b["just_below_50k_share"] == pytest.approx(1 / 3)
    assert [b[f"{c}_share"] for c in ("upi", "imps", "neft")] == pytest.approx([1 / 3] * 3)


def test_an_account_without_transfers_has_finite_or_missing_values() -> None:
    df = pd.DataFrame(
        {"sender_id": ["a"], "receiver_id": ["b"], "amount": [5.0], "channel": ["UPI"]}
    )
    row = compute_payment_features(df, ["a", "b", "alone"]).loc["alone"].to_numpy(dtype=float)
    assert not np.isinf(row).any()


def test_shuffling_moves_payments_only_and_keeps_each_row_together() -> None:
    rng = np.random.default_rng(0)
    features = pd.DataFrame(rng.random((200, len(FEATURE_COLUMNS))), columns=list(FEATURE_COLUMNS))
    out = tm.shuffle_payments(features, 1)
    pd.testing.assert_frame_equal(out[list(MOVEMENT_FEATURES)], features[list(MOVEMENT_FEATURES)])
    before = {tuple(r) for r in features[list(PAYMENT_FEATURES)].to_numpy()}
    after = [tuple(r) for r in out[list(PAYMENT_FEATURES)].to_numpy()]
    assert set(after) == before
    assert not np.array_equal(out[list(PAYMENT_FEATURES)], features[list(PAYMENT_FEATURES)])
    pd.testing.assert_frame_equal(out, tm.shuffle_payments(features, 1))


def test_older_models_read_only_the_signals_they_know() -> None:
    old = tm.load_v2_model()
    assert old.feature_order == MOVEMENT_FEATURES
    state = pipeline.run_analysis(pipeline.load_preset("preset_smurfing")[0].df, model=old)
    assert (state.scored.nodes["risk_tier"] != "LOW").any()
    assert get_model().feature_order == FEATURE_COLUMNS


def test_a_verdict_saved_before_v16_has_unknown_payments() -> None:
    verdict = {
        "dataset": "d",
        "account_id": "a",
        "grouping": "g",
        "verdict": "CONFIRMED_FRAUD",
        "features": {name: 1.0 for name in MOVEMENT_FEATURES},
    }
    values = learning._matrix([learning._training_row(verdict)])[0]
    known = np.isin(FEATURE_COLUMNS, MOVEMENT_FEATURES)
    assert not np.isnan(values[known]).any()
    assert np.isnan(values[~known]).all()
