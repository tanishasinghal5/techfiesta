"""v1.3 tests: live detection (causal checks, alerts while a ring forms, money still in reach)."""

from __future__ import annotations

from typing import Any

import numpy as np
import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.services import live, pipeline
from app.services.live import advance, check_points, snapshot, start_run


@pytest.fixture(scope="module")
def smurfing() -> tuple[live.LiveRun, list[dict[str, Any]]]:
    loaded, _ = pipeline.load_preset("preset_smurfing")
    run = start_run(pipeline.run_analysis(loaded.df))
    return run, [advance(run, i) for i in range(1, len(run.ends) + 1)]


def _tx(rows: list[tuple[str, str, float, int]]) -> pd.DataFrame:
    return pd.DataFrame(rows, columns=["sender_id", "receiver_id", "amount", "epoch"])


# --------------------------------------------------------------------------- when checks run


def test_checks_run_per_batch_and_at_once_in_a_burst() -> None:
    slow = np.arange(100) * 3600
    assert check_points(slow, batch_size=20, warmup=30) == (30, 50, 70, 90, 100)
    burst = slow.copy()
    burst[36:] += 7 * 3600
    burst[36:41] = burst[36] + np.arange(5) * 10  # five transfers inside 40 seconds
    assert 41 in check_points(burst, batch_size=20, warmup=30)


def test_checks_never_depend_on_later_transfers() -> None:
    rng = np.random.default_rng(3)
    epochs = np.sort(rng.integers(0, 40_000, size=400))
    full = check_points(epochs, 20, 50)
    for cut in (120, 200, 333):
        early = [e for e in check_points(epochs[:cut], 20, 50) if e < cut]
        assert early == [e for e in full if e < cut]


# --------------------------------------------------------------------------- money


def test_snapshot_counts_money_in_the_ring_and_one_step_outside() -> None:
    df = _tx(
        [
            ("victim", "a", 100.0, 0),
            ("a", "b", 100.0, 10),  # a is empty again
            ("b", "x", 60.0, 20),  # b keeps 40, x receives 60 from the ring
            ("x", "shop", 25.0, 30),  # x spends 25 of it
        ]
    )
    s, first = snapshot(df, frozenset({"a", "b"}))
    assert first == 10
    assert (s.accounts, s.transfers, s.moved) == (2, 1, 100.0)
    assert s.held_outside == 35.0
    assert s.held == 75.0  # 40 with b, 35 with x


def test_snapshot_before_any_transfer_inside_the_ring() -> None:
    s, first = snapshot(_tx([("p", "q", 5.0, 1)]), frozenset({"a", "b"}))
    assert first is None and s.moved == s.held == 0.0


# --------------------------------------------------------------------------- the replay


def test_the_alert_fires_while_the_smurfing_ring_is_still_moving(
    smurfing: tuple[live.LiveRun, list[dict[str, Any]]],
) -> None:
    run, ticks = smurfing
    card = ticks[-1]["scorecard"]
    ring = card["rings"][0]
    assert ring["pattern_type"] == "SMURFING" and ring["alert_id"]
    assert 0 < ring["transfers_before_alert"] < ring["transfers_total"]
    assert ring["moved_after_alert"] > 0
    # Since v1.6 the alert fires after 15 of 24 transfers, not 20: less has arrived to be held, but
    # a quarter of the ring's money has yet to move (it was 16% before).
    assert ring["held_at_alert"] > 0
    assert ring["moved_after_alert"] > 0.25 * ring["total_volume"]
    alert = next(a for a in ticks[-1]["alerts"] if a["alert_id"] == ring["alert_id"])
    assert ticks[alert["fired_step"] - 1]["alerts"][-1]["alert_id"] == alert["alert_id"]
    assert not any(t["alerts"] for t in ticks[: alert["fired_step"] - 1])
    assert run.step == len(run.ends)


def test_every_transfer_arrives_once_and_in_time_order(
    smurfing: tuple[live.LiveRun, list[dict[str, Any]]],
) -> None:
    run, ticks = smurfing
    arrived = [t for tick in ticks for t in tick["new_transfers"]]
    assert [t["id"] for t in arrived] == run.df["transaction_id"].tolist()
    epochs = [t["epoch"] for t in arrived]
    assert epochs == sorted(epochs)
    assert [t["done"] for t in ticks] == [False] * (len(ticks) - 1) + [True]
    assert all(t["scorecard"] is None for t in ticks[:-1])


def test_a_check_sees_only_what_has_arrived(
    smurfing: tuple[live.LiveRun, list[dict[str, Any]]],
) -> None:
    """Cutting the future off the dataset must not change any earlier check."""
    run, ticks = smurfing
    cut = run.ends[7]
    loaded, _ = pipeline.load_preset("preset_smurfing")
    ordered = loaded.df.sort_values("epoch", kind="stable").reset_index(drop=True)
    short = start_run(pipeline.run_analysis(ordered.iloc[:cut]))
    for i in range(1, 9):
        a, b = advance(short, i), ticks[i - 1]
        assert (a["processed"], a["flagged_accounts"]) == (b["processed"], b["flagged_accounts"])
        assert [x["at_alert"] for x in a["alerts"]] == [x["at_alert"] for x in b["alerts"]]


def test_the_last_check_matches_the_full_analysis(
    smurfing: tuple[live.LiveRun, list[dict[str, Any]]],
) -> None:
    _, ticks = smurfing
    loaded, _ = pipeline.load_preset("preset_smurfing")
    full = pipeline.run_analysis(loaded.df)
    assert ticks[-1]["flagged_accounts"] == int((full.scored.nodes["risk_tier"] != "LOW").sum())
    assert len(ticks[-1]["scorecard"]["rings"]) == len(full.scored.rings)


# --------------------------------------------------------------------------- endpoints


def test_live_endpoints_step_in_order_and_retry_safely(client: TestClient) -> None:
    sid = client.post("/api/analyze", json={"preset_id": "preset_smurfing"}).json()["session_id"]
    start = client.post("/api/live", json={"session_id": sid}).json()
    url = f"/api/live/{start['run_id']}/step"
    first = client.post(url, json={"step": 1})
    assert first.status_code == 200
    assert client.post(url, json={"step": 1}).json() == first.json()  # a retry changes nothing
    skipped = client.post(url, json={"step": 3})
    assert skipped.status_code == 409 and skipped.json()["error"]["code"] == "STEP_CONFLICT"
    assert client.post(url, json={"step": 2}).json()["step"] == 2
    assert client.post("/api/live/nope/step", json={"step": 1}).status_code == 404
    assert client.post("/api/live", json={"session_id": "nope"}).status_code == 404


def test_live_rejects_tiny_datasets(client: TestClient) -> None:
    rows = "\n".join(f"T{i},a{i}@x,b{i}@x,100,2026-11-01T0{i}:00:00Z,,,UPI" for i in range(10))
    header = "transaction_id,sender_id,receiver_id,amount,timestamp,device_id,ip_hash,channel\n"
    up = client.post("/api/upload", files={"file": ("t.csv", header + rows, "text/csv")}).json()
    resp = client.post("/api/live", json={"session_id": up["session_id"]})
    assert resp.status_code == 422
    assert resp.json()["error"]["code"] == "LIVE_NOT_AVAILABLE"
