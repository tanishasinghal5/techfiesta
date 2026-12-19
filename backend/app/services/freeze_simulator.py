"""Freeze simulation and greedy choke-point selection (Step 2.4, FR-08, spec Section 2.4).

For each Fraud Ring we take its suspicious edges: every transaction between two ring members (all
ring members are flagged). Entry nodes are members with no inbound ring edge (originators).
Freezing a set F of accounts

* severs every ring edge touching F, and
* starves every remaining ring edge whose sender can no longer be reached from an unfrozen entry
  node over the remaining edges.

A ring with no entry node (a pure loop) is broken by freezing any member: its whole volume is
blocked. ``flow_blocked_pct = 100 x (severed + starved volume) / total ring volume``. Freezing more
accounts never blocks less (severed and unreachable sets only grow), so greedy selection by
marginal blocked volume is well defined.
"""

from __future__ import annotations

from collections import deque
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, replace
from typing import Final

import numpy as np
import pandas as pd

from app.config import RingParams, settings
from app.services.graph_engine import GraphArtifacts
from app.services.ml_scorer import Ring, ScoringResult

_EPS: Final[float] = 1e-9


class FreezeValidationError(ValueError):
    """The freeze request is malformed (wrong number of ids)."""


class UnknownAccountError(KeyError):
    """A requested account does not exist in the analysed graph."""

    def __init__(self, account_ids: Sequence[str]) -> None:
        super().__init__(", ".join(account_ids))
        self.account_ids = tuple(account_ids)


@dataclass(frozen=True, slots=True)
class RingFlow:
    """A ring's suspicious transactions, precomputed for repeated freeze queries."""

    ring_id: str
    label: str
    members: frozenset[str]
    entry_nodes: tuple[str, ...]
    edge_ids: tuple[str, ...]
    sources: tuple[str, ...]
    targets: tuple[str, ...]
    amounts: np.ndarray
    total_volume: float


@dataclass(frozen=True, slots=True)
class RingFreeze:
    ring_id: str
    label: str
    frozen_member_ids: tuple[str, ...]
    flow_blocked_pct: float
    blocked_volume: float
    total_volume: float


@dataclass(frozen=True, slots=True)
class FreezeResult:
    frozen_ids: tuple[str, ...]
    flow_blocked_pct: float
    blocked_volume: float
    total_volume: float
    severed_edge_ids: tuple[str, ...]
    starved_edge_ids: tuple[str, ...]
    per_ring: tuple[RingFreeze, ...]


def ring_flows(artifacts: GraphArtifacts, rings: Iterable[Ring]) -> tuple[RingFlow, ...]:
    """Collect each ring's internal transactions (sorted by transaction id for determinism)."""
    flows: list[RingFlow] = []
    multi = artifacts.multi
    for ring in rings:
        members = frozenset(ring.account_ids)
        edges = sorted(
            (k, u, v, float(d["amount"]))
            for u, v, k, d in multi.subgraph(members).edges(keys=True, data=True)
            if u != v
        )
        has_inbound = {v for _, _, v, _ in edges}
        entries = tuple(sorted(members - has_inbound))
        amounts = np.asarray([e[3] for e in edges], dtype=np.float64)
        flows.append(
            RingFlow(
                ring_id=ring.ring_id,
                label=ring.label,
                members=members,
                entry_nodes=entries,
                edge_ids=tuple(e[0] for e in edges),
                sources=tuple(e[1] for e in edges),
                targets=tuple(e[2] for e in edges),
                amounts=amounts,
                total_volume=float(amounts.sum()),
            )
        )
    return tuple(flows)


def _freeze_ring(flow: RingFlow, frozen: frozenset[str]) -> tuple[list[int], list[int]]:
    """Indices of severed and starved edges of one ring for the frozen set."""
    hit = frozen & flow.members
    n = len(flow.edge_ids)
    if not hit or n == 0:
        return [], []
    severed = [i for i in range(n) if flow.sources[i] in hit or flow.targets[i] in hit]
    if not flow.entry_nodes:
        # Pure loop: any frozen member breaks it; everything not severed is starved.
        cut = set(severed)
        return severed, [i for i in range(n) if i not in cut]
    cut = set(severed)
    adjacency: dict[str, list[str]] = {}
    for i in range(n):
        if i not in cut:
            adjacency.setdefault(flow.sources[i], []).append(flow.targets[i])
    reached = {e for e in flow.entry_nodes if e not in hit}
    queue = deque(reached)
    while queue:
        node = queue.popleft()
        for nxt in adjacency.get(node, ()):
            if nxt not in reached:
                reached.add(nxt)
                queue.append(nxt)
    starved = [i for i in range(n) if i not in cut and flow.sources[i] not in reached]
    return severed, starved


def _blocked_volume(flow: RingFlow, frozen: frozenset[str]) -> float:
    severed, starved = _freeze_ring(flow, frozen)
    if not severed and not starved:
        return 0.0
    return float(flow.amounts[severed].sum() + flow.amounts[starved].sum())


def _pct(blocked: float, total: float) -> float:
    # Clamped: summing severed + starved volumes can exceed the total by float rounding.
    return min(100.0, max(0.0, 100.0 * blocked / total)) if total > _EPS else 0.0


def simulate_account_freeze(
    artifacts: GraphArtifacts,
    scored: ScoringResult,
    frozen_ids: Sequence[str],
    params: RingParams | None = None,
    flows: Sequence[RingFlow] | None = None,
) -> FreezeResult:
    """What share of every ring's flow freezing ``frozen_ids`` (1-5 accounts) would block.

    Raises:
        FreezeValidationError: fewer than 1 or more than 5 distinct ids.
        UnknownAccountError: an id is not an account in the analysed graph.
    """
    p = params or settings.rings
    ids = tuple(dict.fromkeys(str(a).strip() for a in frozen_ids))  # dedupe, keep order
    if not p.freeze_min_ids <= len(ids) <= p.freeze_max_ids:
        raise FreezeValidationError(
            f"freeze between {p.freeze_min_ids} and {p.freeze_max_ids} accounts, got {len(ids)}"
        )
    unknown = [a for a in ids if a not in artifacts.agg]
    if unknown:
        raise UnknownAccountError(unknown)
    ring_list = flows if flows is not None else ring_flows(artifacts, scored.rings)
    frozen = frozenset(ids)
    severed_ids: list[str] = []
    starved_ids: list[str] = []
    per_ring: list[RingFreeze] = []
    blocked_total = 0.0
    volume_total = 0.0
    for flow in ring_list:
        severed, starved = _freeze_ring(flow, frozen)
        blocked = (
            float(flow.amounts[severed].sum() + flow.amounts[starved].sum())
            if flow.edge_ids
            else 0.0
        )
        severed_ids.extend(flow.edge_ids[i] for i in severed)
        starved_ids.extend(flow.edge_ids[i] for i in starved)
        blocked_total += blocked
        volume_total += flow.total_volume
        per_ring.append(
            RingFreeze(
                ring_id=flow.ring_id,
                label=flow.label,
                frozen_member_ids=tuple(a for a in ids if a in flow.members),
                flow_blocked_pct=_pct(blocked, flow.total_volume),
                blocked_volume=blocked,
                total_volume=flow.total_volume,
            )
        )
    return FreezeResult(
        frozen_ids=ids,
        flow_blocked_pct=_pct(blocked_total, volume_total),
        blocked_volume=blocked_total,
        total_volume=volume_total,
        severed_edge_ids=tuple(sorted(severed_ids)),
        starved_edge_ids=tuple(sorted(starved_ids)),
        per_ring=tuple(per_ring),
    )


def _candidates(flow: RingFlow, risk: Mapping[str, float], cap: int) -> list[str]:
    degree: dict[str, int] = dict.fromkeys(flow.members, 0)
    for u, v in zip(flow.sources, flow.targets, strict=True):
        degree[u] += 1
        degree[v] += 1
    ranked = sorted(flow.members, key=lambda a: (-degree[a] * risk.get(a, 0.0), a))
    return ranked[:cap]


def _greedy(
    flows: Sequence[RingFlow],
    candidates: Sequence[str],
    k: int,
    risk: Mapping[str, float],
    betweenness: Mapping[str, float],
) -> list[str]:
    """Pick up to ``k`` accounts maximising marginal blocked volume over ``flows``.

    Ties: higher risk, then higher betweenness, then account id.
    """
    chosen: list[str] = []
    current = 0.0
    pool = list(candidates)
    while pool and len(chosen) < k:
        best_key: tuple[float, float, float, str] | None = None
        best_value = current
        for c in pool:
            trial = frozenset([*chosen, c])
            value = sum(_blocked_volume(f, trial) for f in flows)
            key = (-(value - current), -risk.get(c, 0.0), -betweenness.get(c, 0.0), c)
            if best_key is None or key < best_key:
                best_key, best_value = key, value
        if best_key is None:  # pragma: no cover - pool is non-empty inside the loop
            break
        chosen.append(best_key[3])
        pool.remove(best_key[3])
        current = best_value
    return chosen


def identify_choke_points(
    artifacts: GraphArtifacts,
    scored: ScoringResult,
    k: int = 5,
    params: RingParams | None = None,
) -> ScoringResult:
    """Greedy choke points per ring; sets ``is_choke_point`` and each ring's top-2 ids.

    Candidates are the ring's members, capped at the ``max_choke_candidates`` highest by
    (ring degree x risk) for very large rings. Returns a new ScoringResult (no mutation).
    """
    p = params or settings.rings
    nodes = scored.nodes.copy()
    nodes["is_choke_point"] = False
    if nodes.empty or not scored.rings:
        return replace(scored, nodes=nodes)
    risk = nodes["risk_score"].to_dict()
    betweenness = nodes["betweenness"].to_dict()
    flows = ring_flows(artifacts, scored.rings)
    updated: list[Ring] = []
    for ring, flow in zip(scored.rings, flows, strict=True):
        cands = _candidates(flow, risk, p.max_choke_candidates)
        picks = _greedy([flow], cands, k, risk, betweenness)
        top = tuple(picks[: p.choke_points_per_ring])
        nodes.loc[list(top), "is_choke_point"] = True
        updated.append(replace(ring, choke_point_ids=top))
    return replace(scored, nodes=nodes, rings=tuple(updated))


def auto_select(
    artifacts: GraphArtifacts, scored: ScoringResult, k: int, params: RingParams | None = None
) -> tuple[str, ...]:
    """``auto_k``: greedy across all rings at once by total blocked volume (logged decision)."""
    p = params or settings.rings
    if not p.freeze_min_ids <= k <= p.freeze_max_ids:
        raise FreezeValidationError(
            f"auto_k must be {p.freeze_min_ids}-{p.freeze_max_ids}, got {k}"
        )
    if not scored.rings:
        return ()
    nodes: pd.DataFrame = scored.nodes
    risk = nodes["risk_score"].to_dict()
    betweenness = nodes["betweenness"].to_dict()
    flows = ring_flows(artifacts, scored.rings)
    pool: list[str] = []
    for flow in flows:
        pool.extend(_candidates(flow, risk, p.max_choke_candidates))
    return tuple(_greedy(flows, sorted(set(pool)), k, risk, betweenness))
