"""Step 2.1 tests: graph builder, device/IP linker and 8 base features (FR-01, NFR-01, AC-7)."""

from __future__ import annotations

import json
import statistics
import time
from pathlib import Path

import networkx as nx
import numpy as np
import pandas as pd
import pytest

from app.config import settings
from app.services.csv_loader import load_transactions
from app.services.graph_engine import (
    FEATURE_COLUMNS,
    PATTERN_FEATURES,
    GraphArtifacts,
    build_graph,
    compute_avg_dwell_mins,
    compute_downstream_relay_ratio,
    hash_shared_value,
    link_shared_devices,
)

PRESET_DIR = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
TRUTH = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))
T0 = pd.Timestamp("2026-11-01T00:00:00Z")


def _preset(preset_id: str) -> GraphArtifacts:
    return build_graph(load_transactions(PRESET_DIR / f"{preset_id}.csv").df)


def _accounts(preset_id: str, *, role: str | None = None, pattern: str | None = None) -> list[str]:
    accounts = TRUTH[preset_id]["accounts"]
    return sorted(
        a
        for a, v in accounts.items()
        if (role is None or v["role"] == role) and (pattern is None or v["pattern_type"] == pattern)
    )


def _txns(rows: list[tuple[str, str, float, int]], device: str = "", ip: str = "") -> pd.DataFrame:
    """rows: (sender, receiver, amount, minutes after T0)."""
    ts = [T0 + pd.Timedelta(minutes=m) for *_, m in rows]
    return pd.DataFrame(
        {
            "transaction_id": [f"T{i}" for i in range(len(rows))],
            "sender_id": [r[0] for r in rows],
            "receiver_id": [r[1] for r in rows],
            "amount": [float(r[2]) for r in rows],
            "timestamp": pd.to_datetime(ts, utc=True),
            "epoch": [int(t.timestamp()) for t in ts],
            "device_id": [device or f"D-{r[0]}" for r in rows],
            "ip_hash": [ip or f"IP-{r[0]}" for r in rows],
            "channel": ["UPI"] * len(rows),
        }
    )


def test_fr01_smurfing_mules_have_short_dwell_and_high_pass_through() -> None:
    features = _preset("preset_smurfing").node_features
    mules = _accounts("preset_smurfing", role="MULE")
    assert len(mules) == 12
    assert (features.loc[mules, "avg_dwell_mins"] < 10).all()
    assert (features.loc[mules, "pass_through_ratio"] > 0.85).all()


def test_fr01_merchants_have_long_dwell() -> None:
    features = _preset("combined_demo").node_features
    merchants = _accounts("combined_demo", pattern="LEGITIMATE_MERCHANT")
    assert len(merchants) == 5
    assert (features.loc[merchants, "avg_dwell_mins"] > 60).all()
    assert (features.loc[merchants, "in_degree"] >= 25).all()


def test_fr01_graph_structure_matches_transactions() -> None:
    artifacts = _preset("combined_demo")
    df = artifacts.transactions
    assert artifacts.multi.number_of_edges() == len(df)
    assert artifacts.agg.number_of_edges() == len(df.groupby(["sender_id", "receiver_id"]))
    row = df.iloc[0]
    edge = artifacts.multi.edges[row["sender_id"], row["receiver_id"], row["transaction_id"]]
    assert edge["amount"] == row["amount"]
    assert edge["epoch"] == row["epoch"]
    assert edge["timestamp"].endswith("Z")
    assert edge["channel"] == row["channel"]
    total = sum(d["amount"] for *_, d in artifacts.agg.edges(data=True))
    assert total == pytest.approx(df["amount"].sum())
    assert artifacts.time_bounds == (int(df["epoch"].min()), int(df["epoch"].max()))
    assert set(artifacts.node_features.index) == set(artifacts.agg.nodes)
    assert list(artifacts.node_features.columns) == list(FEATURE_COLUMNS)


def test_fr01_agg_edge_attributes() -> None:
    df = _txns([("a", "b", 100, 0), ("a", "b", 50, 30), ("b", "c", 140, 10)])
    agg = build_graph(df).agg
    assert agg.edges["a", "b"] == {
        "amount": 150.0,
        "count": 2,
        "first_epoch": int(T0.timestamp()),
        "last_epoch": int(T0.timestamp()) + 1800,
    }


def test_fr01_device_links_connect_whole_syndicate() -> None:
    artifacts = _preset("preset_shared_device")
    syndicate = TRUTH["preset_shared_device"]["rings"][0]
    members = [
        a for a in syndicate["account_ids"] if a in _accounts("preset_shared_device", role="MULE")
    ]
    linked = nx.Graph()
    linked.add_edges_from((link.source, link.target) for link in artifacts.device_links)
    assert nx.is_connected(linked.subgraph(members))
    features = artifacts.node_features
    assert (features.loc[members, "shared_device_cluster"] >= 6).all()
    types = {link.shared_type for link in artifacts.device_links if link.source in members}
    assert types == {"DEVICE", "IP"}
    # Raw identifiers never leave the engine: shared_value is a 16-hex hash.
    raw = set(artifacts.transactions["device_id"]) | set(artifacts.transactions["ip_hash"])
    assert all(link.shared_value not in raw for link in artifacts.device_links)
    assert all(len(link.shared_value) == 16 for link in artifacts.device_links)


def test_fr01_value_shared_by_30_accounts_is_ignored() -> None:
    rows = [(f"user{i}", "shop", 10.0, i) for i in range(30)]
    df = _txns(rows, ip="cafe-wifi")
    links, ignored = link_shared_devices(df)
    assert all(link.shared_type != "IP" for link in links)
    assert ignored[0].shared_type == "IP"
    assert ignored[0].account_count == 30
    assert ignored[0].shared_value == hash_shared_value("IP", "cafe-wifi")
    features = build_graph(df).node_features
    assert (features["shared_device_cluster"] == 1).all()


def test_fr01_device_link_bounds_25_linked_26_ignored() -> None:
    for n, expect_links in ((25, 25 * 24 // 2), (26, 0)):
        df = _txns([(f"u{i}", "shop", 5.0, i) for i in range(n)], device="family-phone")
        links, ignored = link_shared_devices(df)
        device_links = [link for link in links if link.shared_type == "DEVICE"]
        assert len(device_links) == expect_links
        assert len(ignored) == (0 if expect_links else 1)


def test_fr01_dwell_definition_matches_spec() -> None:
    # b receives at 0 and 10, sends at 4 and 30 -> dwells 4 and 20 -> 12 min.
    # c receives at 4 and 30 and never sends -> cap. a only sends -> cap.
    df = _txns([("a", "b", 100, 0), ("a", "b", 100, 10), ("b", "c", 90, 4), ("b", "c", 90, 30)])
    nodes = ["a", "b", "c"]
    dwell = compute_avg_dwell_mins(df, nodes)
    cap = settings.features.dwell_cap_mins
    assert dwell.tolist() == [cap, 12.0, cap]
    # Unmatched inbound (after the last outbound) is excluded, not counted as cap.
    df2 = _txns([("a", "b", 100, 0), ("b", "c", 90, 6), ("a", "b", 100, 50)])
    assert compute_avg_dwell_mins(df2, nodes)[1] == 6.0


def test_fr01_dwell_matches_brute_force_on_preset() -> None:
    df = load_transactions(PRESET_DIR / "preset_layering_cycle.csv").df
    nodes = sorted(set(df["sender_id"]) | set(df["receiver_id"]))
    fast = compute_avg_dwell_mins(df, nodes)
    cap = settings.features.dwell_cap_mins
    outs = df.groupby("sender_id")["epoch"].apply(lambda s: np.sort(s.to_numpy()))
    expected = []
    for node in nodes:
        inbound = df.loc[df["receiver_id"] == node, "epoch"].to_numpy()
        out = outs.get(node, np.array([], dtype=np.int64))
        dwells = [min((out[out >= t][0] - t) / 60, cap) for t in inbound if (out >= t).any()]
        expected.append(sum(dwells) / len(dwells) if dwells else cap)
    np.testing.assert_allclose(fast, expected)


def test_fr01_fan_ratio_pass_through_and_degrees() -> None:
    # hub receives from 4 distinct senders (total 400) and pays 1 receiver 380.
    rows = [(f"s{i}", "hub", 100, i) for i in range(4)] + [("hub", "out", 380, 10)]
    f = build_graph(_txns(rows)).node_features
    assert f.loc["hub", "in_degree"] == 4 and f.loc["hub", "out_degree"] == 1
    assert f.loc["hub", "fan_ratio"] == 4 / 2
    assert f.loc["hub", "pass_through_ratio"] == pytest.approx(0.95)
    assert f.loc["s0", "pass_through_ratio"] == 0.0  # sends only: no inflow
    assert f.loc["out", "pass_through_ratio"] == 0.0  # receives only
    assert np.isfinite(f.to_numpy()).all()


def test_fr01_pagerank_and_betweenness() -> None:
    f = build_graph(
        _txns([("a", "b", 100, 0), ("b", "c", 100, 1), ("c", "d", 100, 2)])
    ).node_features
    assert f["pagerank"].sum() == pytest.approx(1.0)
    assert f["pagerank"].idxmax() == "d"
    assert f.loc["a", "betweenness"] == 0 and f.loc["b", "betweenness"] > 0


def test_fr01_betweenness_sampled_above_1000_nodes() -> None:
    rows = [(f"n{i}", f"n{i + 1}", 10.0, i) for i in range(1100)]
    f1 = build_graph(_txns(rows)).node_features
    f2 = build_graph(_txns(rows)).node_features
    pd.testing.assert_series_equal(f1["betweenness"], f2["betweenness"])
    assert f1["betweenness"].max() > 0


def test_fr01_pattern_feature_placeholders_are_zero() -> None:
    f = _preset("preset_smurfing").node_features
    assert (f[list(PATTERN_FEATURES)] == 0).all().all()


def test_fr01_empty_input_does_not_raise() -> None:
    df = _txns([]).iloc[0:0]
    artifacts = build_graph(df)
    assert artifacts.multi.number_of_nodes() == 0
    assert artifacts.agg.number_of_edges() == 0
    assert artifacts.time_bounds == (0, 0)
    assert artifacts.device_links == ()
    assert list(artifacts.node_features.columns) == list(FEATURE_COLUMNS)
    assert artifacts.node_features.empty


def test_fr01_single_transaction_does_not_raise() -> None:
    artifacts = build_graph(_txns([("a", "b", 10, 0)]))
    f = artifacts.node_features
    assert list(f.index) == ["a", "b"]
    assert f.loc["a", "out_degree"] == 1 and f.loc["b", "in_degree"] == 1
    assert f.loc["a", "betweenness"] == 0.0
    assert np.isfinite(f.to_numpy()).all()


def test_fr01_duplicate_timestamps_do_not_raise() -> None:
    rows = [("a", "b", 10, 0), ("b", "c", 9, 0), ("c", "a", 8, 0), ("a", "c", 7, 0)]
    f = build_graph(_txns(rows)).node_features
    assert f.loc["b", "avg_dwell_mins"] == 0.0
    assert np.isfinite(f.to_numpy()).all()


def test_fr01_unsorted_input_is_sorted_and_missing_columns_raise() -> None:
    df = _txns([("a", "b", 10, 5), ("b", "c", 9, 1)])
    artifacts = build_graph(df.iloc[::-1].reset_index(drop=True))
    assert artifacts.transactions["epoch"].is_monotonic_increasing
    with pytest.raises(ValueError, match="missing columns"):
        build_graph(df.drop(columns=["epoch"]))


def test_ac7_two_builds_are_identical() -> None:
    df = load_transactions(PRESET_DIR / "combined_demo.csv").df
    a, b = build_graph(df), build_graph(df)
    pd.testing.assert_frame_equal(a.node_features, b.node_features)
    assert a.device_links == b.device_links
    assert list(a.multi.edges(keys=True)) == list(b.multi.edges(keys=True))


def test_nfr01_combined_demo_builds_under_400ms_warm() -> None:
    df = load_transactions(PRESET_DIR / "combined_demo.csv").df
    assert len(df) >= 1650
    build_graph(df)  # warm-up
    timings = []
    for _ in range(3):
        start = time.perf_counter()
        build_graph(df)
        timings.append(time.perf_counter() - start)
    assert statistics.median(timings) < 0.400, timings


def test_fr01_downstream_relay_ratio_separates_originator_from_payer() -> None:
    # O fans out to mules M1/M2 who forward within 5 min; P pays S1/S2 who never send on.
    # M3 is paid by O but forwards only after 2 hours (outside the 60 min window).
    df = _txns(
        [
            ("O", "M1", 1000.0, 0),
            ("O", "M2", 1000.0, 1),
            ("O", "M3", 2000.0, 2),
            ("M1", "C", 990.0, 5),
            ("M2", "C", 990.0, 6),
            ("M3", "C", 1980.0, 122),
            ("P", "S1", 500.0, 0),
            ("P", "S2", 500.0, 1),
        ]
    )
    nodes = sorted(set(df["sender_id"]) | set(df["receiver_id"]))
    ratio = dict(zip(nodes, compute_downstream_relay_ratio(df, nodes), strict=True))
    assert ratio["O"] == pytest.approx(0.5)  # 2000 of 4000 relayed within the window
    assert ratio["P"] == 0.0
    assert ratio["C"] == 0.0  # sends nothing
    assert ratio["M1"] == 0.0  # C never sends on


def test_fr01_downstream_relay_ratio_on_presets() -> None:
    art = _preset("combined_demo")
    f = art.node_features
    originators = _accounts("combined_demo", role="ORIGINATOR", pattern="SMURFING")
    payers = _accounts("combined_demo", pattern="LEGITIMATE_PAYER")
    assert originators and len(payers) == 3
    assert (f.loc[originators, "downstream_relay_ratio"] > 0.85).all()
    assert (f.loc[payers, "downstream_relay_ratio"] < 0.2).all()
