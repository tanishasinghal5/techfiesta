"""Step 2.2 tests: cycles, chronological trails, Louvain and risk propagation (FR-02/03/04/06)."""

from __future__ import annotations

import itertools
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
from app.services.graph_engine import DeviceLink, GraphArtifacts, build_graph
from app.services.pattern_detector import (
    cycle_counts,
    detect_circular_transactions,
    detect_communities,
    enrich_node_features,
    max_chain_depths,
    propagate_risk,
    trace_multihop_trail,
)

PRESET_DIR = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
TRUTH = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))
T0 = pd.Timestamp("2026-11-01T00:00:00Z")


def _preset(preset_id: str) -> GraphArtifacts:
    return build_graph(load_transactions(PRESET_DIR / f"{preset_id}.csv").df)


def _txns(rows: list[tuple[str, str, float, float]]) -> pd.DataFrame:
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
            "device_id": [f"D-{r[0]}" for r in rows],
            "ip_hash": [f"IP-{r[0]}" for r in rows],
            "channel": ["UPI"] * len(rows),
        }
    )


def _digraph(edges: list[tuple[str, str]]) -> nx.DiGraph:
    g = nx.DiGraph()
    g.add_edges_from(
        (u, v, {"amount": 1.0, "count": 1, "first_epoch": 0, "last_epoch": 0}) for u, v in edges
    )
    return g


# --------------------------------------------------------------------------- cycles


def test_fr02_planted_four_node_cycle_is_found() -> None:
    artifacts = _preset("preset_layering_cycle")
    planted = TRUTH["preset_layering_cycle"]["rings"][0]["cycle_paths"][0]
    start = planted.index(min(planted))
    expected = tuple(planted[start:] + planted[:start])
    cycles = detect_circular_transactions(artifacts.agg, multi=artifacts.multi)
    match = [c for c in cycles if c.nodes == expected]
    assert len(match) == 1
    assert match[0].time_consistent
    assert match[0].length == 4
    assert match[0].total_volume > 0
    counts = cycle_counts(cycles, artifacts.multi)
    assert all(counts[a] >= 1 for a in planted)


def test_fr02_reciprocal_bill_splitting_does_not_count() -> None:
    # A pays B, B pays A back half two days later: a 2-cycle, but not a laundering loop.
    artifacts = build_graph(_txns([("a", "b", 1000, 0), ("b", "a", 500, 2 * 24 * 60)]))
    cycles = detect_circular_transactions(artifacts.agg, multi=artifacts.multi)
    assert [c.nodes for c in cycles] == [("a", "b")]
    assert cycle_counts(cycles, artifacts.multi) == {}
    enriched = enrich_node_features(artifacts).artifacts.node_features
    assert (enriched["cycle_count"] == 0).all()


def test_fr02_quick_matching_two_cycle_counts() -> None:
    artifacts = build_graph(_txns([("a", "b", 1000, 0), ("b", "a", 960, 60)]))
    cycles = detect_circular_transactions(artifacts.agg, multi=artifacts.multi)
    assert cycle_counts(cycles, artifacts.multi) == {"a": 1, "b": 1}
    # Within 24 h but amounts 20 % apart: not counted.
    other = build_graph(_txns([("a", "b", 1000, 0), ("b", "a", 800, 60)]))
    assert (
        cycle_counts(detect_circular_transactions(other.agg, multi=other.multi), other.multi) == {}
    )


def test_fr02_time_consistency_flag() -> None:
    forward = build_graph(_txns([("a", "b", 10, 0), ("b", "c", 10, 5), ("c", "a", 10, 9)]))
    (cycle,) = detect_circular_transactions(forward.agg, multi=forward.multi)
    assert cycle.time_consistent
    # Each leg happens before the previous one: no rotation is time-ordered.
    backward = build_graph(_txns([("a", "b", 10, 9), ("b", "c", 10, 5), ("c", "a", 10, 0)]))
    (cycle,) = detect_circular_transactions(backward.agg, multi=backward.multi)
    assert not cycle.time_consistent
    # Same check from aggregated first/last epochs only.
    (agg_only,) = detect_circular_transactions(forward.agg)
    assert agg_only.time_consistent


def test_fr02_matches_networkx_simple_cycles() -> None:
    for seed in range(15):
        g = nx.gnp_random_graph(20, 0.15, seed=seed, directed=True)
        g = _digraph([(f"n{u:02d}", f"n{v:02d}") for u, v in g.edges])
        ours = {c.nodes for c in detect_circular_transactions(g, length_bound=5, max_cycles=10**9)}
        ref = set()
        for c in nx.simple_cycles(g, length_bound=5):
            i = c.index(min(c))
            ref.add(tuple(c[i:] + c[:i]))
        assert ours == ref, seed


def test_fr02_dense_clique_is_capped_and_fast() -> None:
    nodes = [f"n{i:02d}" for i in range(50)]
    g = _digraph([(u, v) for u, v in itertools.permutations(nodes, 2)])
    detect_circular_transactions(g)  # warm-up
    start = time.perf_counter()
    cycles = detect_circular_transactions(g)
    elapsed = time.perf_counter() - start
    assert len(cycles) == settings.patterns.max_cycles_per_scc
    assert all(2 <= c.length <= settings.patterns.cycle_length_bound for c in cycles)
    assert elapsed < 0.200, elapsed


def test_fr02_cap_applies_per_scc_and_output_is_deterministic() -> None:
    a = [f"a{i}" for i in range(8)]
    b = [f"b{i}" for i in range(8)]
    g = _digraph([*itertools.permutations(a, 2), *itertools.permutations(b, 2)])
    cycles = detect_circular_transactions(g, max_cycles=10)
    assert len(cycles) == 20
    assert cycles == detect_circular_transactions(g, max_cycles=10)
    assert detect_circular_transactions(g, length_bound=1) == []
    assert detect_circular_transactions(nx.DiGraph()) == []


# --------------------------------------------------------------------------- trails


def test_fr03_planted_chain_gives_deep_monotonic_trail() -> None:
    artifacts = _preset("preset_layering_cycle")
    chain = TRUTH["preset_layering_cycle"]["rings"][0]["chain_path"]
    trails = trace_multihop_trail(artifacts.multi, chain[0], "downstream")
    assert 1 <= len(trails) <= 25
    top = trails[0]
    assert top.depth >= 4
    assert tuple(chain) == top.accounts
    assert all(b > a for a, b in itertools.pairwise(top.epochs))  # strictly increasing here
    assert len(set(top.accounts)) == len(top.accounts)
    upstream = trace_multihop_trail(artifacts.multi, chain[-1], "upstream")
    assert upstream[0].accounts[-1] == chain[-1]
    assert upstream[0].depth >= 4
    assert all(b >= a for a, b in itertools.pairwise(upstream[0].epochs))


def test_fr03_trail_rules_window_order_and_distinct_accounts() -> None:
    rows = [
        ("a", "b", 100, 0),
        ("b", "c", 98, 10),
        ("c", "a", 96, 20),  # would revisit a: not allowed
        ("c", "d", 95, 30),
        ("b", "e", 50, -5),  # earlier than a->b: not chronological downstream
        ("d", "f", 90, 49 * 60),  # outside 48 h of the first edge
    ]
    multi = build_graph(_txns(rows)).multi
    trails = trace_multihop_trail(multi, "a", "downstream")
    assert [t.accounts for t in trails] == [("a", "b", "c", "d")]
    assert trails[0].transaction_ids == ("T0", "T1", "T3")
    assert trace_multihop_trail(multi, "a", "downstream", window_hours=50)[0].accounts[-1] == "f"
    assert trace_multihop_trail(multi, "a", "downstream", max_depth=1)[0].accounts == ("a", "b")


def test_fr03_trail_caps_paths_and_ranks_by_depth_then_volume() -> None:
    rows = [("hub", f"m{i}", 10 + i, i) for i in range(40)]
    rows += [("m0", "deep", 5, 100)]
    multi = build_graph(_txns(rows)).multi
    trails = trace_multihop_trail(multi, "hub", "downstream")
    assert len(trails) == 25
    assert trails[0].accounts == ("hub", "m0", "deep")
    assert trails[1].accounts == ("hub", "m39")  # then by volume
    assert all(t.depth <= 5 for t in trails)


def test_fr03_trail_errors_and_isolated_account() -> None:
    multi = build_graph(_txns([("a", "b", 10, 0)])).multi
    with pytest.raises(KeyError):
        trace_multihop_trail(multi, "zzz", "downstream")
    with pytest.raises(ValueError):
        trace_multihop_trail(multi, "a", "sideways")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        trace_multihop_trail(multi, "a", "downstream", max_depth=0)
    assert trace_multihop_trail(multi, "a", "upstream") == []


# --------------------------------------------------------------------------- communities


def test_fr04_louvain_is_deterministic_and_finds_planted_groups() -> None:
    artifacts = _preset("combined_demo")
    first = detect_communities(artifacts.agg, artifacts.device_links)
    second = detect_communities(artifacts.agg, artifacts.device_links)
    assert first == second
    for ring in TRUTH["combined_demo"]["rings"]:
        ids = {first.membership[a] for a in ring["account_ids"]}
        assert len(ids) == 1, ring["ring_id"]  # each planted ring lands in one community
    assert all(0.0 <= d <= 1.0 for d in first.density.values())


def test_fr04_density_and_subset_and_device_links() -> None:
    g = _digraph([("a", "b"), ("b", "c"), ("c", "a"), ("x", "y")])
    links = [DeviceLink("y", "z", "DEVICE", "h")]
    g.add_node("z")
    res = detect_communities(g, links)  # 5 nodes -> Louvain
    assert res.membership["a"] == res.membership["b"] == res.membership["c"]
    assert res.density[res.membership["a"]] == 1.0
    sub = detect_communities(g, links, nodes=["a", "b", "x"])
    assert set(sub.membership) == {"a", "b", "x"}
    assert sub.density[sub.membership["x"]] == 0.0  # singleton


def test_fr04_empty_and_tiny_inputs_are_safe() -> None:
    assert detect_communities(nx.DiGraph(), []).membership == {}
    tiny = detect_communities(_digraph([("a", "b"), ("c", "d")]), [])
    assert tiny.membership["a"] == tiny.membership["b"] != tiny.membership["c"]
    lonely = nx.DiGraph()
    lonely.add_nodes_from(["p", "q", "r", "s", "t", "u"])
    res = detect_communities(lonely, [])
    assert len(res.members) == 6 and set(res.density.values()) == {0.0}


# --------------------------------------------------------------------------- propagation


def test_fr06_propagation_decays_by_half_per_hop() -> None:
    g = _digraph([("s", "a"), ("a", "b"), ("b", "c"), ("c", "d")])
    out = propagate_risk(g, {"s": 90.0})
    assert out == {"a": 45.0, "b": 22.5, "c": 11.25}  # d beyond 3 hops gets nothing
    assert "s" not in out


def test_fr06_two_seeds_take_max_not_sum() -> None:
    g = _digraph([("s1", "x"), ("s2", "x"), ("s1", "s2")])
    out = propagate_risk(g, {"s1": 80.0, "s2": 60.0})
    assert out["x"] == 40.0  # max(80*0.5, 60*0.5), not 70
    assert out["s2"] == 40.0  # a seed can receive from another seed
    assert propagate_risk(g, {"missing": 99.0, "s1": 0.0}) == {}


def test_fr06_propagation_uses_shortest_distance() -> None:
    g = _digraph([("s", "a"), ("a", "b"), ("s", "b")])
    assert propagate_risk(g, {"s": 100.0})["b"] == 50.0


# --------------------------------------------------------------------------- pattern features


def _brute_force_depth(df: pd.DataFrame, node: str, window_s: int, cap: int) -> int:
    edges = list(zip(df["sender_id"], df["receiver_id"], df["epoch"], strict=True))
    best = 0

    def walk(cur: str, start: int, last: int, depth: int, forward: bool) -> None:
        nonlocal best
        best = max(best, depth)
        if depth == cap:
            return
        for s, r, t in edges:
            if forward and s == cur and t >= last and t - start <= window_s:
                walk(r, start, t, depth + 1, True)
            if not forward and r == cur and t <= last and start - t <= window_s:
                walk(s, start, t, depth + 1, False)

    for s, r, t in edges:
        if s == node:
            walk(r, t, t, 1, True)
        if r == node:
            walk(s, t, t, 1, False)
    return best


def test_fr03_max_chain_depth_matches_brute_force() -> None:
    names = [f"n{i}" for i in range(6)]
    seen_depths: set[int] = set()
    for seed in range(6):
        rng = np.random.default_rng(seed)
        rows = []
        for _ in range(16):
            s, r = rng.choice(names, size=2, replace=False)
            rows.append((str(s), str(r), 10.0, float(rng.integers(0, 3000))))
        df = _txns(rows).sort_values("epoch").reset_index(drop=True)
        depths = max_chain_depths(df, names, window_hours=24.0)
        expected = [_brute_force_depth(df, n, 24 * 3600, 5) for n in names]
        assert depths.tolist() == expected, seed
        seen_depths.update(expected)
    assert max(seen_depths) >= 4  # the comparison exercises deep chains, not just 1-2 hops
    assert max_chain_depths(_txns([]).iloc[0:0], names).tolist() == [0] * 6
    assert settings.patterns.trail_window_hours == 48


def test_fr03_enrich_fills_pattern_features_without_mutation() -> None:
    artifacts = _preset("preset_layering_cycle")
    before = artifacts.node_features.copy()
    result = enrich_node_features(artifacts)
    pd.testing.assert_frame_equal(artifacts.node_features, before)
    f = result.artifacts.node_features
    ring = TRUTH["preset_layering_cycle"]["rings"][0]
    assert (f.loc[ring["cycle_paths"][0], "cycle_count"] >= 1).all()
    assert f.loc[ring["chain_path"][0], "max_chain_depth"] == 5
    assert f.loc[ring["chain_path"][-1], "max_chain_depth"] == 5
    assert (f.loc[ring["account_ids"], "community_density"] > 0).all()
    assert np.isfinite(f.to_numpy()).all()
    assert list(f.columns) == list(before.columns)


def test_fr03_enrich_is_deterministic_and_safe_on_empty() -> None:
    artifacts = _preset("combined_demo")
    a = enrich_node_features(artifacts)
    b = enrich_node_features(artifacts)
    pd.testing.assert_frame_equal(a.artifacts.node_features, b.artifacts.node_features)
    assert a.cycles == b.cycles
    empty = build_graph(_txns([]).iloc[0:0])
    assert enrich_node_features(empty).artifacts.node_features.empty


def test_nfr01_enrichment_fits_budget_at_5000_transactions() -> None:
    from app.data.generator import generate_dataset, to_csv_bytes

    df, _ = generate_dataset(settings.seeds.benchmark, 0, scale_to=5000)
    artifacts = build_graph(load_transactions(to_csv_bytes(df)).df)
    enrich_node_features(artifacts)  # warm-up
    timings = []
    for _ in range(3):
        start = time.perf_counter()
        enrich_node_features(artifacts)
        timings.append(time.perf_counter() - start)
    assert statistics.median(timings) < 0.300, timings
