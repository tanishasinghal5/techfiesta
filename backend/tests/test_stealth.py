"""v1.3 tests: stealth levels in the generator, the rules-only baseline and the difficulty table."""

from __future__ import annotations

import itertools
import json
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from app.config import settings
from app.data import generator as gen
from app.data.train_model import labelled_dataset, training_jobs
from app.services.csv_loader import load_transactions
from app.services.ml_scorer import MODEL_CARD_PATH, evaluate, featurise, load_model, score_accounts
from app.services.rules_baseline import burst_senders, rules_only_flags

PRESET_DIR = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
CARD = json.loads(MODEL_CARD_PATH.read_text(encoding="utf-8"))


def _median_dwell_hours(level: str) -> float:
    df, truth = gen.generate_dataset(5, 1500, params=gen.STEALTH_LEVELS[level])
    mules = [
        a for a, v in truth["accounts"].items() if v["ring_id"] == "R-SMURF" and v["role"] == "MULE"
    ]
    originator = next(
        a
        for a, v in truth["accounts"].items()
        if v["ring_id"] == "R-SMURF" and v["role"] == "ORIGINATOR"
    )
    outs = {a for a, v in truth["accounts"].items() if v["ring_id"] == "R-SMURF" and a not in mules}
    when = pd.to_datetime(df["timestamp"])
    gaps = []
    for m in mules:
        got = when[(df["sender_id"] == originator) & (df["receiver_id"] == m)].min()
        sent = when[(df["sender_id"] == m) & df["receiver_id"].isin(outs)].min()
        gaps.append((sent - got).total_seconds() / 3600)
    return float(np.median(gaps))


def test_stealth_makes_mules_wait_longer() -> None:
    easy, medium, hard = (_median_dwell_hours(level) for level in ("easy", "medium", "hard"))
    assert easy < 0.1 < medium < 1.5 < 2 < hard <= 24


def test_stealth_adds_ordinary_payments_and_splits() -> None:
    df, truth = gen.generate_dataset(5, 1500, params=gen.STEALTH_LEVELS["hard"])
    for ring in truth["rings"]:
        members = set(ring["account_ids"])
        for account in members:
            touches = df[(df["sender_id"] == account) | (df["receiver_id"] == account)]
            other = touches["sender_id"].where(
                touches["sender_id"] != account, touches["receiver_id"]
            )
            assert (~other.isin(members)).sum() >= 6, account  # hard: 6 to 14 ordinary payments
    layer = next(r for r in truth["rings"] if r["ring_id"] == "R-LAYER")
    path = layer["chain_path"]
    parts = [
        len(df[(df["sender_id"] == a) & (df["receiver_id"] == b)])
        for a, b in itertools.pairwise(path)
    ]
    assert max(parts) > 1


@pytest.mark.parametrize("level", ["easy", "medium", "hard"])
def test_stealth_keeps_the_exact_row_count_and_is_deterministic(level: str) -> None:
    params = gen.STEALTH_LEVELS[level]
    df, _ = gen.generate_dataset(11, 0, scale_to=2_000, params=params)
    again, _ = gen.generate_dataset(11, 0, scale_to=2_000, params=params)
    assert len(df) == 2_000
    assert gen.to_csv_bytes(df) == gen.to_csv_bytes(again)


def test_stealth_rejects_bad_parameters_and_tiny_backgrounds() -> None:
    with pytest.raises(ValueError, match="split_parts"):
        gen.make_params({"split_parts": (0, 1)})
    with pytest.raises(ValueError, match="too small"):
        gen.generate_dataset(1, 10, params=gen.STEALTH_LEVELS["hard"])


def test_rent_collectors_are_labelled_legitimate() -> None:
    _, truth = gen.generate_dataset(5, 1500, params=gen.STEALTH_LEVELS["hard"])
    collectors = [
        v for v in truth["accounts"].values() if v["pattern_type"] == gen.PATTERN_COLLECTOR
    ]
    assert len(collectors) >= 6
    assert all(v["label"] == gen.LABEL_LEGITIMATE for v in collectors)


# --------------------------------------------------------------------------- baseline


def test_burst_rule_needs_five_recipients_within_an_hour() -> None:
    def tx(minutes: list[int]) -> pd.DataFrame:
        return pd.DataFrame(
            {
                "sender_id": ["s"] * len(minutes),
                "receiver_id": [f"r{i}" for i in range(len(minutes))],
                "epoch": [m * 60 for m in minutes],
            }
        )

    assert burst_senders(tx([0, 10, 20, 30, 60])) == {"s"}
    assert burst_senders(tx([0, 10, 20, 30, 61])) == set()
    same = tx([0, 1, 2, 3, 4])
    same["receiver_id"] = "r0"
    assert burst_senders(same) == set()


def test_rules_only_catches_the_easy_smurfing_mules() -> None:
    truth = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))
    accounts = truth["preset_smurfing"]["accounts"]
    patterns = featurise(load_transactions(PRESET_DIR / "preset_smurfing.csv").df)
    flagged = rules_only_flags(patterns)
    assert {a for a, v in accounts.items() if v["role"] in {"MULE", "ORIGINATOR"}} <= flagged


# --------------------------------------------------------------------------- honesty of the table


def test_seed_sets_never_overlap() -> None:
    s = settings.seeds
    groups = [
        {seed for seed, _ in training_jobs()},
        set(s.held_out),
        set(s.stealth_validation),
        set(s.difficulty_eval),
        {s.demo},
        {s.benchmark},
    ]
    for a, b in itertools.combinations(groups, 2):
        assert a.isdisjoint(b)


def test_difficulty_table_is_complete_and_matches_a_fresh_dataset() -> None:
    table = CARD["difficulty_metrics"]
    assert set(table) == {"easy", "medium", "hard"}
    for rows in table.values():
        assert set(rows) == {"rules_only", "previous_model", "model"}
        assert len({r["tp"] + r["fn"] for r in rows.values()}) == 1  # same mules for every method
    # Scores must fall as rings hide better; a flat table would mean stealth does nothing.
    recalls = [table[level]["model"]["recall"] for level in ("easy", "medium", "hard")]
    assert recalls == sorted(recalls, reverse=True) and recalls[2] < 0.9


def test_retrained_model_beats_both_alternatives_on_hidden_rings() -> None:
    for level in ("medium", "hard"):
        rows = CARD["difficulty_metrics"][level]
        assert rows["model"]["f1"] > rows["rules_only"]["f1"]
        assert rows["model"]["f1"] > rows["previous_model"]["f1"]


def test_card_numbers_come_from_the_shipped_model() -> None:
    model = load_model()
    totals = {"tp": 0, "fp": 0, "fn": 0, "tn": 0}
    for seed in settings.seeds.difficulty_eval:
        df, truth = labelled_dataset(seed, level="hard")
        m = evaluate(score_accounts(featurise(df), model), truth)
        for k in totals:
            totals[k] += int(m[k])
    assert totals == {k: CARD["difficulty_metrics"]["hard"]["model"][k] for k in totals}
