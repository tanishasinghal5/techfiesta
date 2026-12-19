"""Pattern detectors: cycles, chronological trails, Louvain, risk propagation (Step 2.2).

Every function is pure (inputs in, results out) and bounded: cycles are length- and count-capped
per strongly connected component, trails are depth-, window-, path- and expansion-capped, and
propagation is hop-capped. Definitions follow spec Section 2.4 (FR-02, FR-03, FR-04, FR-06).
"""

from __future__ import annotations

import itertools
from collections.abc import Iterable, Iterator, Mapping
from dataclasses import dataclass, replace
from typing import Final, Literal

import networkx as nx
import numpy as np
import pandas as pd

from app.config import FeatureParams, PatternParams, settings
from app.services.graph_engine import DeviceLink, GraphArtifacts

Direction = Literal["upstream", "downstream"]
SECONDS_PER_HOUR: Final[int] = 3600


# --------------------------------------------------------------------------- cycles (FR-02)


@dataclass(frozen=True, slots=True)
class Cycle:
    """A simple directed cycle, rotated so its smallest account id comes first."""

    nodes: tuple[str, ...]
    total_volume: float
    time_consistent: bool

    @property
    def length(self) -> int:
        return len(self.nodes)

    @property
    def edges(self) -> tuple[tuple[str, str], ...]:
        return tuple(itertools.pairwise((*self.nodes, self.nodes[0])))


def _edge_epochs(multi: nx.MultiDiGraph, u: str, v: str) -> np.ndarray:
    data = multi.get_edge_data(u, v) or {}
    return np.sort(np.fromiter((d["epoch"] for d in data.values()), dtype=np.int64))


def _is_time_consistent(
    multi: nx.MultiDiGraph | None, agg: nx.DiGraph, nodes: tuple[str, ...]
) -> bool:
    """True if, from some starting account, money can go round the loop in time order.

    With the transaction graph the check is exact: greedily take the earliest transaction on each
    leg at or after the previous leg's time. Without it, aggregated first/last epochs are used.
    """
    edges = list(itertools.pairwise((*nodes, nodes[0])))
    for shift in range(len(edges)):
        order = edges[shift:] + edges[:shift]
        t = -1
        ok = True
        for u, v in order:
            if multi is not None:
                epochs = _edge_epochs(multi, u, v)
                idx = int(np.searchsorted(epochs, t, side="left"))
                if idx >= len(epochs):
                    ok = False
                    break
                t = int(epochs[idx])
            else:
                data = agg.edges[u, v]
                if data["last_epoch"] < t:
                    ok = False
                    break
                t = max(t, int(data["first_epoch"]))
        if ok:
            return True
    return False


def _bounded_cycles(
    adj: Mapping[str, list[str]], component: list[str], bound: int
) -> Iterator[list[str]]:
    """Yield simple cycles of length 2..``bound`` inside one SCC, each exactly once.

    Each cycle is reported from its smallest account (start ``s``) using only accounts greater
    than ``s``, so no rotation is produced twice. A reverse BFS from ``s`` gives every account's
    hop distance back to ``s``; the DFS never enters an account that cannot close the loop within
    the bound. Starts and neighbours are visited in sorted order, so the output order (and thus a
    capped prefix of it) is deterministic.
    """
    radj: dict[str, list[str]] = {n: [] for n in component}
    for u in component:
        for v in adj[u]:
            radj[v].append(u)
    for s in component:  # component is sorted
        # Hop distance from each allowed node back to s (reverse BFS, nodes > s only).
        dist = {s: 0}
        frontier = [s]
        for d in range(1, bound):
            nxt: list[str] = []
            for node in frontier:
                for pred in radj[node]:
                    if pred > s and pred not in dist:
                        dist[pred] = d
                        nxt.append(pred)
            frontier = nxt
            if not frontier:
                break
        if len(dist) == 1:
            continue
        path = [s]
        on_path = {s}
        stack: list[Iterator[str]] = [iter(adj[s])]
        while stack:
            nbr = next(stack[-1], None)
            if nbr is None:
                stack.pop()
                on_path.discard(path.pop())
                continue
            if nbr == s:
                if len(path) >= 2:
                    yield list(path)
                continue
            if nbr < s or nbr in on_path or nbr not in dist:
                continue
            if len(path) + dist[nbr] > bound:
                continue
            path.append(nbr)
            on_path.add(nbr)
            stack.append(iter(adj[nbr]))


def detect_circular_transactions(
    agg: nx.DiGraph,
    length_bound: int | None = None,
    max_cycles: int | None = None,
    multi: nx.MultiDiGraph | None = None,
) -> list[Cycle]:
    """All simple directed cycles with 2 <= k <= ``length_bound``, at most ``max_cycles`` per SCC.

    Runs on strongly connected components (size >= 2) of the aggregated DiGraph and consumes a
    bounded, pruned Johnson-style search lazily, so dense graphs cannot hang. Components are
    visited in order of their smallest account id, which makes the capped output deterministic.
    (``nx.simple_cycles`` gives the same cycles but recomputes SCCs as it goes, which measured
    1.8 s on the 5,000-transaction benchmark's 1,108-account component.)
    """
    p = settings.patterns
    bound = p.cycle_length_bound if length_bound is None else length_bound
    cap = p.max_cycles_per_scc if max_cycles is None else max_cycles
    if bound < 2 or cap < 1 or agg.number_of_edges() == 0:
        return []
    components = sorted(
        (sorted(c) for c in nx.strongly_connected_components(agg) if len(c) >= 2),
        key=lambda c: c[0],
    )
    cycles: list[Cycle] = []
    for component in components:
        members = set(component)
        adj = {
            u: sorted(v for v in agg.successors(u) if v in members and v != u) for u in component
        }
        for raw in itertools.islice(_bounded_cycles(adj, component, bound), cap):
            nodes = tuple(raw)
            volume = sum(
                float(agg.edges[u, v]["amount"]) for u, v in itertools.pairwise((*nodes, nodes[0]))
            )
            cycles.append(Cycle(nodes, volume, _is_time_consistent(multi, agg, nodes)))
    cycles.sort(key=lambda c: (c.length, c.nodes))
    return cycles


def _two_cycle_counts(multi: nx.MultiDiGraph, a: str, b: str, params: FeatureParams) -> bool:
    """A 2-cycle counts only if some a->b and b->a legs are within 24 h and amounts within 10 %."""
    ab = multi.get_edge_data(a, b) or {}
    ba = multi.get_edge_data(b, a) or {}
    max_gap = params.two_cycle_max_gap_hours * SECONDS_PER_HOUR
    for x in ab.values():
        for y in ba.values():
            if abs(x["epoch"] - y["epoch"]) > max_gap:
                continue
            hi = max(x["amount"], y["amount"])
            if hi > 0 and abs(x["amount"] - y["amount"]) <= params.two_cycle_amount_tolerance * hi:
                return True
    return False


def cycle_counts(
    cycles: Iterable[Cycle], multi: nx.MultiDiGraph, params: FeatureParams | None = None
) -> dict[str, int]:
    """Per-account count of cycles through it (k >= 3, plus qualifying 2-cycles)."""
    p = params or settings.features
    counts: dict[str, int] = {}
    for cycle in cycles:
        if cycle.length == 2 and not _two_cycle_counts(multi, cycle.nodes[0], cycle.nodes[1], p):
            continue
        for node in cycle.nodes:
            counts[node] = counts.get(node, 0) + 1
    return counts


# --------------------------------------------------------------------------- trails (FR-03)


@dataclass(frozen=True, slots=True)
class Trail:
    """A chronological path of distinct accounts, in money-flow order."""

    accounts: tuple[str, ...]
    transaction_ids: tuple[str, ...]
    epochs: tuple[int, ...]
    amounts: tuple[float, ...]

    @property
    def depth(self) -> int:
        return len(self.transaction_ids)

    @property
    def volume(self) -> float:
        return float(sum(self.amounts))


def _sorted_edges(
    multi: nx.MultiDiGraph, node: str, direction: Direction
) -> list[tuple[str, str, int, float]]:
    """(neighbour, transaction_id, epoch, amount) sorted by epoch then neighbour then id."""
    if direction == "downstream":
        raw = multi.out_edges(node, keys=True, data=True)
        items = [(v, k, int(d["epoch"]), float(d["amount"])) for _, v, k, d in raw]
    else:
        raw = multi.in_edges(node, keys=True, data=True)
        items = [(u, k, int(d["epoch"]), float(d["amount"])) for u, _, k, d in raw]
    items.sort(key=lambda e: (e[2], e[0], e[1]))
    return items


def trace_multihop_trail(
    multi: nx.MultiDiGraph,
    account_id: str,
    direction: Direction,
    max_depth: int | None = None,
    window_hours: float | None = None,
    max_paths: int | None = None,
    params: PatternParams | None = None,
) -> list[Trail]:
    """Chronological trails out of (downstream) or into (upstream) ``account_id``.

    Depth-first search with a per-path visited set. Edge epochs are non-decreasing in the direction
    of money flow and every edge lies within ``window_hours`` of the trail's first edge. Every
    transaction is tried as the first hop; deeper hops take the transaction that keeps the most
    options open (earliest feasible downstream, latest feasible upstream). Only maximal trails are
    returned, one per account sequence, ranked by depth then volume, capped at ``max_paths``.

    Raises:
        KeyError: if ``account_id`` is not in the graph.
        ValueError: on an invalid direction or bounds.
    """
    p = params or settings.patterns
    depth_cap = p.trail_max_depth if max_depth is None else max_depth
    window = int(
        (p.trail_window_hours if window_hours is None else window_hours) * SECONDS_PER_HOUR
    )
    path_cap = p.trail_max_paths if max_paths is None else max_paths
    if direction not in ("upstream", "downstream"):
        raise ValueError(f"direction must be 'upstream' or 'downstream', got {direction!r}")
    if depth_cap < 1 or path_cap < 1 or window < 0:
        raise ValueError("max_depth and max_paths must be >= 1 and window_hours >= 0")
    if account_id not in multi:
        raise KeyError(account_id)

    downstream = direction == "downstream"
    cache: dict[str, list[tuple[str, str, int, float]]] = {}

    def edges_of(node: str) -> list[tuple[str, str, int, float]]:
        if node not in cache:
            cache[node] = _sorted_edges(multi, node, direction)
        return cache[node]

    best: dict[tuple[str, ...], Trail] = {}
    budget = p.trail_max_expansions

    def record(accounts: list[str], hops: list[tuple[str, int, float]]) -> None:
        if not hops:
            return
        if downstream:
            trail = Trail(
                tuple(accounts),
                tuple(h[0] for h in hops),
                tuple(h[1] for h in hops),
                tuple(h[2] for h in hops),
            )
        else:
            trail = Trail(
                tuple(reversed(accounts)),
                tuple(h[0] for h in reversed(hops)),
                tuple(h[1] for h in reversed(hops)),
                tuple(h[2] for h in reversed(hops)),
            )
        current = best.get(trail.accounts)
        if current is None or trail.volume > current.volume:
            best[trail.accounts] = trail

    def dfs(
        node: str,
        accounts: list[str],
        visited: set[str],
        hops: list[tuple[str, int, float]],
        anchor: int,
    ) -> None:
        nonlocal budget
        budget -= 1
        extended = False
        if len(hops) < depth_cap and budget > 0:
            last = hops[-1][1]
            chosen: dict[str, tuple[str, str, int, float]] = {}
            for edge in edges_of(node):
                nbr, _, epoch, _ = edge
                if nbr in visited:
                    continue
                if downstream:
                    feasible = epoch >= last and epoch - anchor <= window
                    if feasible and nbr not in chosen:
                        chosen[nbr] = edge  # earliest feasible (edges sorted ascending)
                else:
                    feasible = epoch <= last and anchor - epoch <= window
                    if feasible:
                        chosen[nbr] = edge  # latest feasible wins (ascending order)
            for nbr in sorted(chosen):
                _, tx, epoch, amount = chosen[nbr]
                extended = True
                visited.add(nbr)
                accounts.append(nbr)
                hops.append((tx, epoch, amount))
                dfs(nbr, accounts, visited, hops, anchor)
                hops.pop()
                accounts.pop()
                visited.discard(nbr)
                if budget <= 0:
                    break
        if not extended:
            record(accounts, hops)

    for nbr, tx, epoch, amount in edges_of(account_id):
        if nbr == account_id or budget <= 0:
            continue
        dfs(nbr, [account_id, nbr], {account_id, nbr}, [(tx, epoch, amount)], epoch)

    ranked = sorted(best.values(), key=lambda t: (-t.depth, -t.volume, t.accounts))
    return ranked[:path_cap]


# --------------------------------------------------------------------------- communities (FR-04)


@dataclass(frozen=True, slots=True)
class CommunityResult:
    """Community id per account (0 = largest) and the edge density of each community."""

    membership: dict[str, int]
    density: dict[int, float]
    members: dict[int, tuple[str, ...]]


def _projection(
    agg: nx.DiGraph,
    device_links: Iterable[DeviceLink],
    nodes: Iterable[str] | None,
    params: PatternParams,
) -> nx.Graph:
    keep = set(agg.nodes) if nodes is None else set(nodes) & set(agg.nodes)
    weights: dict[tuple[str, str], float] = {}
    for u, v, d in agg.edges(data=True):
        if u in keep and v in keep and u != v:
            key = (u, v) if u < v else (v, u)
            weights[key] = weights.get(key, 0.0) + float(d.get("count", 1))
    for link in device_links:
        if link.source in keep and link.target in keep:
            key = (
                (link.source, link.target)
                if link.source < link.target
                else (link.target, link.source)
            )
            weights[key] = weights.get(key, 0.0) + params.device_link_weight
    graph = nx.Graph()
    graph.add_nodes_from(sorted(keep))
    graph.add_weighted_edges_from((u, v, w) for (u, v), w in sorted(weights.items()))
    return graph


def detect_communities(
    agg: nx.DiGraph,
    device_links: Iterable[DeviceLink],
    nodes: Iterable[str] | None = None,
    seed: int | None = None,
    params: PatternParams | None = None,
    resolution: float = 1.0,
) -> CommunityResult:
    """Seeded Louvain on the undirected projection (transaction counts + device links).

    ``nodes`` restricts the projection to a subset (Step 2.3 reuses this on flagged accounts);
    ``resolution`` is Louvain's resolution (below 1 favours larger communities).
    Graphs with fewer than ``min_nodes_for_louvain`` nodes use connected components instead.
    Density is 2E / (n(n-1)) over the projection edges inside the community; 0 for singletons.
    """
    p = params or settings.patterns
    rng_seed = settings.seeds.global_seed if seed is None else seed
    graph = _projection(agg, device_links, nodes, p)
    if graph.number_of_nodes() == 0:
        return CommunityResult({}, {}, {})
    if graph.number_of_nodes() < p.min_nodes_for_louvain or graph.number_of_edges() == 0:
        groups = [set(c) for c in nx.connected_components(graph)]
    else:
        groups = nx.community.louvain_communities(
            graph, weight="weight", seed=rng_seed, resolution=resolution
        )
    ordered = sorted((sorted(g) for g in groups), key=lambda g: (-len(g), g[0]))
    membership: dict[str, int] = {}
    density: dict[int, float] = {}
    members: dict[int, tuple[str, ...]] = {}
    for cid, group in enumerate(ordered):
        members[cid] = tuple(group)
        for node in group:
            membership[node] = cid
        n = len(group)
        if n < 2:
            density[cid] = 0.0
        else:
            e = graph.subgraph(group).number_of_edges()
            density[cid] = 2.0 * e / (n * (n - 1))
    return CommunityResult(membership, density, members)


# --------------------------------------------------------------------------- propagation (FR-06)


def propagate_risk(
    agg: nx.DiGraph,
    seed_scores: Mapping[str, float],
    decay: float | None = None,
    max_hops: int | None = None,
) -> dict[str, float]:
    """Downstream risk from seed accounts: max over seeds of score x decay^d, d = 1..max_hops.

    ``d`` is the shortest downstream hop distance from the seed. A seed does not propagate to
    itself, but can receive from another seed. Accounts reached by no seed are omitted.
    """
    p = settings.patterns
    k = p.propagation_decay if decay is None else decay
    hops = p.propagation_max_hops if max_hops is None else max_hops
    result: dict[str, float] = {}
    for seed in sorted(seed_scores):
        if seed not in agg:
            continue
        score = float(seed_scores[seed])
        if score <= 0:
            continue
        distances = nx.single_source_shortest_path_length(agg, seed, cutoff=hops)
        for node, d in distances.items():
            if d == 0:
                continue
            value = score * k**d
            if value > result.get(node, 0.0):
                result[node] = value
    return result


# --------------------------------------------------------------------------- pattern features


def max_chain_depths(
    df: pd.DataFrame,
    nodes: list[str],
    max_depth: int | None = None,
    window_hours: float | None = None,
) -> np.ndarray:
    """Longest chronological path (<= max_depth hops, within the trail window) starting or ending at
    each account, via one forward and one backward time-ordered sweep.

    Forward sweep: ``latest_start[v][L]`` is the latest first-edge epoch of any length-L path
    ending at ``v`` seen so far; an edge (u -> v, t) extends u's paths whose first edge is within
    the window of ``t``. Keeping the latest start per length is a Pareto-optimal summary, so the
    sweep is exact for the time constraints. The backward sweep mirrors it for paths starting at a
    node. Cost is O(E x max_depth). Paths are not checked for repeated accounts (a chronological
    walk round a short loop can count as a chain); cycles are reported separately.
    """
    p = settings.patterns
    depth = p.trail_max_depth if max_depth is None else max_depth
    window = int(
        (p.trail_window_hours if window_hours is None else window_hours) * SECONDS_PER_HOUR
    )
    n = len(nodes)
    result = np.zeros(n, dtype=np.float64)
    if df.empty or n == 0:
        return result
    index = pd.Index(nodes)
    order = np.argsort(df["epoch"].to_numpy(), kind="stable")
    src = index.get_indexer(df["sender_id"].to_numpy()[order])
    dst = index.get_indexer(df["receiver_id"].to_numpy()[order])
    epochs = df["epoch"].to_numpy(dtype=np.int64)[order]
    missing = np.iinfo(np.int64).min

    latest_start = np.full((n, depth + 1), missing, dtype=np.int64)
    for u, v, t in zip(src.tolist(), dst.tolist(), epochs.tolist(), strict=True):
        row_u = latest_start[u]
        row_v = latest_start[v]
        if t > row_v[1]:
            row_v[1] = t
        for length in range(1, depth):
            start = row_u[length]
            if start != missing and t - start <= window and start > row_v[length + 1]:
                row_v[length + 1] = start

    earliest_end = np.full((n, depth + 1), np.iinfo(np.int64).max, dtype=np.int64)
    none = np.iinfo(np.int64).max
    for u, v, t in zip(src[::-1].tolist(), dst[::-1].tolist(), epochs[::-1].tolist(), strict=True):
        row_u = earliest_end[u]
        row_v = earliest_end[v]
        if t < row_u[1]:
            row_u[1] = t
        for length in range(1, depth):
            end = row_v[length]
            if end != none and end - t <= window and end < row_u[length + 1]:
                row_u[length + 1] = end

    lengths = np.arange(depth + 1)
    end_depth = np.where(latest_start != missing, lengths, 0).max(axis=1)
    start_depth = np.where(earliest_end != none, lengths, 0).max(axis=1)
    result[:] = np.maximum(end_depth, start_depth)
    return result


@dataclass(frozen=True, slots=True)
class PatternResults:
    """Artifacts with the 3 pattern features filled, plus the detector outputs behind them."""

    artifacts: GraphArtifacts
    cycles: tuple[Cycle, ...]
    communities: CommunityResult


def enrich_node_features(
    artifacts: GraphArtifacts,
    cycles: Iterable[Cycle] | None = None,
    communities: CommunityResult | None = None,
) -> PatternResults:
    """Fill cycle_count, max_chain_depth and community_density (Section 2.4) without mutation."""
    cycle_list = (
        tuple(cycles)
        if cycles is not None
        else tuple(detect_circular_transactions(artifacts.agg, multi=artifacts.multi))
    )
    comm = communities or detect_communities(artifacts.agg, artifacts.device_links)
    features = artifacts.node_features.copy()
    nodes = list(features.index)
    if nodes:
        counts = cycle_counts(cycle_list, artifacts.multi)
        features["cycle_count"] = np.asarray([counts.get(n, 0) for n in nodes], dtype=np.float64)
        features["max_chain_depth"] = max_chain_depths(artifacts.transactions, nodes)
        features["community_density"] = np.asarray(
            [comm.density.get(comm.membership.get(n, -1), 0.0) for n in nodes], dtype=np.float64
        )
    return PatternResults(replace(artifacts, node_features=features), cycle_list, comm)
