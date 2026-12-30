"""The external test's data handling: cut-offs, split histories, transfer direction, the report."""

from __future__ import annotations

import json

import numpy as np
import pandas as pd

from app.data import rbih
from app.services.gnn import get_gnn
from app.services.graph_engine import FEATURE_COLUMNS
from app.services.ml_scorer import get_model
from scripts import benchmark_rbih as bench


def test_mules_are_cut_off_the_day_before_their_flag_date() -> None:
    accounts = pd.Series([f"A{i}" for i in range(50)])
    labels = pd.DataFrame(
        {"is_mule": [1, 1, 0], "mule_flag_date": ["2023-05-10", "2026-01-02", None]},
        index=pd.Index(["A1", "A2", "A3"]),
    )
    cut = rbih.cutoffs(accounts, labels)
    assert cut["A1"] == pd.Timestamp("2023-05-09")
    assert cut["A2"] == rbih.DATA_END  # flagged after the data ends
    assert set(cut) == {cut["A1"], cut["A2"]}  # the others share the mules' dates


def test_split_histories_come_back_to_one_group() -> None:
    homes = rbih.assign_homes(
        [
            ("part_0001", ["A1", "A2"]),
            ("part_0002", ["A2", "A5"]),
            ("part_0003", ["A1", "A3", "A6"]),  # the last file only adds to the others
        ]
    )
    placed = {h: set().union(*holds.values()) for h, holds in homes.items()}
    assert placed == {"part_0001": {"A1", "A2"}, "part_0002": {"A3", "A5", "A6"}}
    assert homes["part_0001"]["part_0003"] == {"A1"}


def test_credits_flow_in_and_debits_flow_out() -> None:
    rows = pd.DataFrame(
        {
            "transaction_id": ["T2", "T1"],
            "account_id": ["A", "A"],
            "channel": ["UPD", "UPC"],
            "amount": [90, 100],
            "txn_type": ["D", "C"],
            "counterparty_id": ["CP2", "CP1"],
            "ts": pd.to_datetime(["2024-01-01T10:05:00", "2024-01-01T10:00:00"]),
        }
    )
    out = rbih.to_transfers(rows)
    assert list(zip(out["sender_id"], out["receiver_id"], strict=True)) == [
        ("CP1", "A"),
        ("A", "CP2"),
    ]
    assert out["epoch"].diff().iloc[1] == 300


def test_metrics_count_flags() -> None:
    m = bench.metrics(np.array([0.9, 0.8, 0.2, 0.1]), np.array([1, 0, 1, 0]), 0.5)
    assert (m["flagged"], m["tp"], m["recall"], m["precision"], m["fpr"]) == (2, 1, 0.5, 0.5, 0.5)


def test_report_is_for_the_shipped_models_and_both_copies_match() -> None:
    copies = [json.loads(p.read_text(encoding="utf-8")) for p in bench.OUTPUTS]
    assert copies[0] == copies[1]
    report = copies[0]
    assert report["model_version"] == get_model().version
    assert report["gnn_version"] == get_gnn().version
    mules = report["accounts"]["mules"]
    for row in report["methods"].values():
        assert row["recall"] == round(row["tp"] / mules, 4)
        assert row["precision"] == round(row["tp"] / row["flagged"], 4)


def test_training_extract_has_the_model_inputs_and_no_test_groups() -> None:
    x, y = rbih.load_training()
    assert x.shape == (len(y), len(FEATURE_COLUMNS))
    assert set(np.unique(y)) == {0, 1}
    groups = [f"g{i}" for i in range(40)]
    train, validation, test = (set(part) for part in rbih.split(groups))
    assert train | validation | test == set(groups)
    assert not train & validation and not train & test and not validation & test
