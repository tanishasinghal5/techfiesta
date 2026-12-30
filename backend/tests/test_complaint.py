"""v1.5 tests: tracing a victim's complaint forward and choosing the accounts to hold."""

from __future__ import annotations

from typing import Any

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.services import pipeline
from app.services.complaint import (
    GROUPS,
    UnknownTransactionError,
    follow,
    trace_complaint,
)
from app.services.session_store import SessionState

# The largest payment into the shared-device ring of combined_demo from an outside account.
NOAH = "TXN000420000731"


def _tx(rows: list[tuple[str, str, float, int]]) -> pd.DataFrame:
    df = pd.DataFrame(rows, columns=["sender_id", "receiver_id", "amount", "epoch"])
    df["transaction_id"] = [f"T{i}" for i in range(len(df))]
    df["channel"] = "UPI"
    return df


@pytest.fixture(scope="module")
def combined() -> SessionState:
    loaded, _ = pipeline.load_preset("combined_demo")
    return pipeline.run_analysis(loaded.df)


def _total(part: dict[str, Any]) -> float:
    return sum(part[g] for g in GROUPS)


# --------------------------------------------------------------------------- following the money


def test_stolen_money_leaves_first_and_never_more_than_arrived() -> None:
    df = _tx(
        [
            ("x", "mule", 500.0, 0),  # the mule's other money, before the fraud
            ("victim", "mule", 100.0, 10),
            ("mule", "a", 60.0, 20),
            ("mule", "b", 300.0, 30),  # only 40 of the victim's money is left to carry
            ("mule", "c", 50.0, 40),  # carries none
            ("a", "shop", 10.0, 50),
        ]
    )
    _, moves = follow(df, "T1")
    assert [(m.target, m.carried, m.hop) for m in moves] == [
        ("a", 60.0, 2),
        ("b", 40.0, 2),
        ("shop", 10.0, 3),
    ]


def test_transfers_before_the_complaint_are_ignored() -> None:
    df = _tx([("mule", "a", 80.0, 0), ("victim", "mule", 100.0, 10)])
    assert follow(df, "T1")[1] == []


def test_a_loop_ends_and_keeps_the_amount() -> None:
    df = _tx(
        [("v", "a", 100.0, 0)]
        + [(s, t, 100.0, 1 + i) for i, (s, t) in enumerate([("a", "b"), ("b", "a")] * 50)]
    )
    _, moves = follow(df, "T0")
    assert len(moves) == 100
    assert all(m.carried == 100.0 for m in moves)


def test_unknown_transaction() -> None:
    with pytest.raises(UnknownTransactionError):
        follow(_tx([("v", "a", 1.0, 0)]), "nope")


# --------------------------------------------------------------------------- the report


def test_early_report_finds_all_the_money_and_a_late_one_does_not(combined: SessionState) -> None:
    early = trace_complaint(combined, NOAH, 5)
    late = trace_complaint(combined, NOAH, 15)
    assert early["within_reach"] == early["amount"] == 20436.99
    assert [h["group"] for h in early["holders"]] == ["within_reach"]
    assert early["holders"][0]["leaves_after_secs"] < 60
    assert late["cash_out"] > 0.9 * late["amount"]
    assert late["holders"][0]["role"] == "CASH_OUT"
    assert early["half_gone_after_secs"] == late["half_gone_after_secs"]
    assert 5 * 60 < early["half_gone_after_secs"] <= 15 * 60


@pytest.mark.parametrize("preset", ["combined_demo", "preset_hidden_rings", "preset_smurfing"])
def test_the_parts_always_add_up_to_the_reported_amount(preset: str) -> None:
    loaded, _ = pipeline.load_preset(preset)
    state = pipeline.run_analysis(loaded.df)
    ids = loaded.df["transaction_id"].tolist()
    for tx in ids[:: max(1, len(ids) // 40)]:
        for mins in (0, 60, 1440, None):
            out = trace_complaint(state, tx, mins)
            assert _total(out) == pytest.approx(out["amount"], abs=0.05)
            for p in out["timeline"]:
                assert _total(p) == pytest.approx(out["amount"], abs=0.05)
            assert sum(h["held"] for h in out["holders"]) == pytest.approx(out["amount"], abs=0.5)
            for g in GROUPS:
                held = sum(h["held"] for h in out["holders"] if h["group"] == g)
                assert held == pytest.approx(out[g], abs=0.5)


def test_accounts_that_are_not_flagged_come_last_and_the_rest_by_amount(
    combined: SessionState,
) -> None:
    ids = combined.df["transaction_id"].tolist()
    seen_unflagged = False
    for tx in [*ids[::60], NOAH]:
        holders = trace_complaint(combined, tx, None)["holders"]
        flagged = [h for h in holders if h["group"] in ("within_reach", "cash_out")]
        assert holders[: len(flagged)] == flagged
        assert [h["held"] for h in flagged] == sorted((h["held"] for h in flagged), reverse=True)
        assert all(h["risk_tier"] != "LOW" for h in flagged)
        seen_unflagged |= len(holders) > len(flagged)
    assert seen_unflagged


def test_a_report_does_not_use_later_transfers(combined: SessionState) -> None:
    """What the report says is held must not change when the data stops at the report."""
    full = trace_complaint(combined, NOAH, 15)
    cut = combined.df[combined.df["epoch"] <= full["report_epoch"]]
    held: dict[str, float] = {full["first_account_id"]: full["amount"]}
    for m in follow(cut, NOAH)[1]:
        held[m.source] -= m.carried
        held[m.target] = held.get(m.target, 0.0) + m.carried
    assert {h["account_id"]: h["held"] for h in full["holders"]} == pytest.approx(
        {a: round(v, 2) for a, v in held.items() if v >= 0.01}
    )


# --------------------------------------------------------------------------- API


def test_api_complaint(client: TestClient) -> None:
    sid = client.post("/api/analyze", json={"preset_id": "combined_demo"}).json()["session_id"]
    url = f"/api/sessions/{sid}/complaint"
    ok = client.get(url, params={"transaction_id": NOAH, "reported_after_mins": 5})
    assert ok.status_code == 200
    assert ok.json()["within_reach"] == 20436.99
    missing = client.get(url, params={"transaction_id": "nope"})
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "TRANSACTION_NOT_FOUND"
    assert (
        client.get(url, params={"transaction_id": NOAH, "reported_after_mins": -1}).status_code
        == 422
    )
