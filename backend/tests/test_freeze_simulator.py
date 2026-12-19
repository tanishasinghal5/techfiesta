"""Step 2.4 tests: freeze simulation and greedy choke points (FR-08, Section 2.4)."""

from __future__ import annotations

import itertools
import json
import time
from pathlib import Path

import networkx as nx
import numpy as np
import pytest

from app.services.csv_loader import load_transactions
from app.services.freeze_simulator import (
    FreezeValidationError,
    RingFlow,
    UnknownAccountError,
    auto_select,
    identify_choke_points,
    ring_flows,
    simulate_account_freeze,
)
from app.services.graph_engine import GraphArtifacts
from app.services.ml_scorer import ScoringResult, featurise, load_model, score_accounts

PRESET_DIR = Path(__file__).resolve().parents[1] / "app" / "data" / "presets"
TRUTH = json.loads((PRESET_DIR / "ground_truth.json").read_text(encoding="utf-8"))


def _analyse(preset_id: str) -> tuple[GraphArtifacts, ScoringResult]:
    patterns = featurise(load_transactions(PRESET_DIR / f"{preset_id}.csv").df)
    scored = identify_choke_points(patterns.artifacts, score_accounts(patterns, load_model()))
    return patterns.artifacts, scored


@pytest.fixture(scope="module")
def smurfing() -> tuple[GraphArtifacts, ScoringResult]:
    return _analyse("preset_smurfing")


@pytest.fixture(scope="module")
def layering() -> tuple[GraphArtifacts, ScoringResult]:
    return _analyse("preset_layering_cycle")


@pytest.fixture(scope="module")
def combined() -> tuple[GraphArtifacts, ScoringResult]:
    return _analyse("combined_demo")


def _ring_for(scored: ScoringResult, account: str) -> str:
    return next(r.ring_id for r in scored.rings if account in r.account_ids)


def _pct(result, ring_id: str) -> float:  # type: ignore[no-untyped-def]
    return next(r.flow_blocked_pct for r in result.per_ring if r.ring_id == ring_id)


def _planted(preset_id: str, pattern: str) -> dict:  # type: ignore[type-arg]
    return next(r for r in TRUTH[preset_id]["rings"] if r["pattern_type"] == pattern)


def _independent_starved(flow: RingFlow, frozen: set[str]) -> set[str]:
    """Reference implementation using networkx reachability (not the code under test)."""
    g = nx.MultiDiGraph()
    g.add_nodes_from(flow.members)
    live_edges = [
        (u, v, k)
        for k, u, v in zip(flow.edge_ids, flow.sources, flow.targets, strict=True)
        if u not in frozen and v not in frozen
    ]
    for u, v, k in live_edges:
        g.add_edge(u, v, key=k)
    entries = [e for e in flow.entry_nodes if e not in frozen]
    if not flow.entry_nodes:
        return {k for _, _, k in live_edges} if frozen & flow.members else set()
    reached: set[str] = set()
    for e in entries:
        reached |= {e} | nx.descendants(g, e)
    return {k for u, _, k in live_edges if u not in reached}


# --------------------------------------------------------------------------- spec gates


def test_fr08_smurfing_freeze_originator_blocks_99pct(smurfing) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = smurfing
    ring = _planted("preset_smurfing", "SMURFING")
    originator = next(
        a
        for a in ring["account_ids"]
        if TRUTH["preset_smurfing"]["accounts"][a]["role"] == "ORIGINATOR"
    )
    result = simulate_account_freeze(artifacts, scored, [originator])
    assert _pct(result, _ring_for(scored, originator)) >= 99.0


def test_fr08_smurfing_greedy_top2_blocks_75pct(smurfing) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = smurfing
    ring = next(r for r in scored.rings if r.pattern_type == "SMURFING")
    assert len(ring.choke_point_ids) == 2
    result = simulate_account_freeze(artifacts, scored, ring.choke_point_ids)
    assert _pct(result, ring.ring_id) >= 75.0
    assert scored.nodes.loc[list(ring.choke_point_ids), "is_choke_point"].all()


def test_fr08_layering_freeze_one_cycle_member_blocks_whole_loop(layering) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = layering
    planted = _planted("preset_layering_cycle", "CIRCULAR_LAYERING")
    cycle = planted["cycle_paths"][0]
    for member in cycle:
        ring_id = _ring_for(scored, member)
        result = simulate_account_freeze(artifacts, scored, [member])
        assert _pct(result, ring_id) == pytest.approx(100.0)
        cycle_edges = {
            k
            for u, v in itertools.pairwise([*cycle, cycle[0]])
            for k in artifacts.multi.get_edge_data(u, v)
        }
        blocked = set(result.severed_edge_ids) | set(result.starved_edge_ids)
        assert cycle_edges <= blocked


def test_fr08_layering_greedy_top2_blocks_75pct_of_chain(layering) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = layering
    planted = _planted("preset_layering_cycle", "CIRCULAR_LAYERING")
    chain = planted["chain_path"]
    ring = next(r for r in scored.rings if chain[1] in r.account_ids)
    result = simulate_account_freeze(artifacts, scored, ring.choke_point_ids)
    chain_edges = {
        k for u, v in itertools.pairwise(chain) for k in artifacts.multi.get_edge_data(u, v)
    }
    amounts = {
        k: artifacts.multi.get_edge_data(u, v)[k]["amount"]
        for u, v in itertools.pairwise(chain)
        for k in artifacts.multi.get_edge_data(u, v)
    }
    blocked = (set(result.severed_edge_ids) | set(result.starved_edge_ids)) & chain_edges
    assert sum(amounts[k] for k in blocked) / sum(amounts.values()) >= 0.75


def test_fr08_freezing_non_ring_account_blocks_nothing(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    in_ring = {a for r in scored.rings for a in r.account_ids}
    outsider = next(a for a in sorted(artifacts.agg.nodes) if a not in in_ring)
    result = simulate_account_freeze(artifacts, scored, [outsider])
    assert result.flow_blocked_pct == 0.0
    assert result.severed_edge_ids == () and result.starved_edge_ids == ()
    assert result.total_volume > 0


def test_fr08_validation_errors(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    members = list(scored.rings[0].account_ids)
    with pytest.raises(FreezeValidationError):
        simulate_account_freeze(artifacts, scored, [])
    with pytest.raises(FreezeValidationError):
        simulate_account_freeze(artifacts, scored, [*members[:3], *[f"x{i}" for i in range(3)]])
    with pytest.raises(UnknownAccountError) as info:
        simulate_account_freeze(artifacts, scored, ["nobody@upi"])
    assert info.value.account_ids == ("nobody@upi",)
    with pytest.raises(FreezeValidationError):
        auto_select(artifacts, scored, 0)
    with pytest.raises(FreezeValidationError):
        auto_select(artifacts, scored, 6)


def test_fr08_results_are_idempotent_and_deduplicated(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    ids = list(scored.rings[0].choke_point_ids)
    first = simulate_account_freeze(artifacts, scored, ids)
    second = simulate_account_freeze(artifacts, scored, ids)
    assert first == second
    doubled = simulate_account_freeze(artifacts, scored, [*ids, *ids])
    assert doubled.frozen_ids == first.frozen_ids
    assert doubled.flow_blocked_pct == first.flow_blocked_pct


def test_fr08_monotonic_adding_accounts_never_lowers_blocked(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    members = sorted({a for r in scored.rings for a in r.account_ids})
    rng = np.random.default_rng(3)
    for _ in range(40):
        picks = [str(a) for a in rng.choice(members, size=5, replace=False)]
        previous = -1.0
        for k in range(1, 6):
            pct = simulate_account_freeze(artifacts, scored, picks[:k]).flow_blocked_pct
            assert pct >= previous - 1e-9
            previous = pct


def test_fr08_severed_exact_and_starved_match_independent_reachability(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    flows = ring_flows(artifacts, scored.rings)
    members = sorted({a for r in scored.rings for a in r.account_ids})
    rng = np.random.default_rng(11)
    for _ in range(30):
        frozen = {str(a) for a in rng.choice(members, size=int(rng.integers(1, 6)), replace=False)}
        result = simulate_account_freeze(artifacts, scored, sorted(frozen))
        expected_severed = {
            k
            for f in flows
            for k, u, v in zip(f.edge_ids, f.sources, f.targets, strict=True)
            if u in frozen or v in frozen
        }
        assert set(result.severed_edge_ids) == expected_severed
        expected_starved = set().union(*(_independent_starved(f, frozen) for f in flows))
        assert set(result.starved_edge_ids) == expected_starved
        blocked = sum(
            amt
            for f in flows
            for k, amt in zip(f.edge_ids, f.amounts, strict=True)
            if k in expected_severed | expected_starved
        )
        assert result.blocked_volume == pytest.approx(blocked)
        assert result.flow_blocked_pct == pytest.approx(100 * blocked / result.total_volume)


def test_fr08_choke_points_and_auto_select(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    flagged_choke = set(scored.nodes.index[scored.nodes["is_choke_point"]])
    assert flagged_choke == {a for r in scored.rings for a in r.choke_point_ids}
    for ring in scored.rings:
        assert 1 <= len(ring.choke_point_ids) <= 2
        assert set(ring.choke_point_ids) <= set(ring.account_ids)
    auto = auto_select(artifacts, scored, 3)
    assert len(auto) == 3 == len(set(auto))
    best_single = max(
        simulate_account_freeze(artifacts, scored, [a]).blocked_volume
        for a in {a for r in scored.rings for a in r.account_ids}
    )
    assert simulate_account_freeze(artifacts, scored, auto[:1]).blocked_volume == pytest.approx(
        best_single
    )
    assert simulate_account_freeze(artifacts, scored, auto).flow_blocked_pct >= 75.0


def test_fr08_no_rings_is_safe(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    from dataclasses import replace

    empty = replace(scored, rings=())
    result = simulate_account_freeze(artifacts, empty, [next(iter(artifacts.agg.nodes))])
    assert result.flow_blocked_pct == 0.0 and result.total_volume == 0.0
    assert auto_select(artifacts, empty, 2) == ()
    assert not identify_choke_points(artifacts, empty).nodes["is_choke_point"].any()


def test_nfr01_freeze_call_under_100ms(combined) -> None:  # type: ignore[no-untyped-def]
    artifacts, scored = combined
    ids = [a for r in scored.rings for a in r.choke_point_ids][:5]
    simulate_account_freeze(artifacts, scored, ids)
    timings = []
    for _ in range(5):
        start = time.perf_counter()
        simulate_account_freeze(artifacts, scored, ids)
        timings.append(time.perf_counter() - start)
    assert sorted(timings)[2] < 0.100, timings
