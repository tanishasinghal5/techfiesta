"""Graph construction, device/IP linking and the 8 base node features (Step 2.1, FR-01).

``build_graph`` is a pure function: a validated transaction DataFrame (from
:func:`app.services.csv_loader.load_transactions`) goes in, an immutable bundle of graph artifacts
comes out. Feature definitions follow spec Section 2.4 exactly; see each helper's docstring.
"""

from __future__ import annotations

import hashlib
import itertools
import time
from dataclasses import dataclass, field
from typing import Final, Literal

import networkx as nx
import numpy as np
import pandas as pd

from app.config import FeatureParams, settings

BASE_FEATURES: Final[tuple[str, ...]] = (
    "in_degree",
    "out_degree",
    "fan_ratio",
    "avg_dwell_mins",
    "pass_through_ratio",
    "pagerank",
    "betweenness",
    "shared_device_cluster",
)
PATTERN_FEATURES: Final[tuple[str, ...]] = ("cycle_count", "max_chain_depth", "community_density")
# Added in the Step 2.4 fix (spec deviation, logged): what the account's recipients do next.
DOWNSTREAM_FEATURES: Final[tuple[str, ...]] = ("downstream_relay_ratio",)
# Where and how the money moves: everything the first releases knew about an account.
MOVEMENT_FEATURES: Final[tuple[str, ...]] = BASE_FEATURES + PATTERN_FEATURES + DOWNSTREAM_FEATURES
# How much and through which channel (v1.6). Our generator gives its rings larger sums and IMPS, so
# these are never learned from it: see ``train_model.shuffle_payments`` and ``app/data/rbih.py``.
AMOUNT_FEATURES: Final[tuple[str, ...]] = (
    "median_amount",
    "largest_amount",
    "round_amount_share",
    "just_below_50k_share",
    "large_transfer_share",
)
CHANNEL_SHARES: Final[dict[str, str]] = {
    "upi_share": "UPI",
    "imps_share": "IMPS",
    "neft_share": "NEFT",
    "card_share": "CARD",
}
PAYMENT_FEATURES: Final[tuple[str, ...]] = (*AMOUNT_FEATURES, *CHANNEL_SHARES)
FEATURE_COLUMNS: Final[tuple[str, ...]] = settings.features.feature_order
REQUIRED_INPUT_COLUMNS: Final[tuple[str, ...]] = (
    "transaction_id",
    "sender_id",
    "receiver_id",
    "amount",
    "timestamp",
    "epoch",
    "device_id",
    "ip_hash",
    "channel",
)

SharedType = Literal["DEVICE", "IP"]

if MOVEMENT_FEATURES + PAYMENT_FEATURES != FEATURE_COLUMNS:  # pragma: no cover
    raise RuntimeError("config.features.feature_order must list movement, then payment features")


@dataclass(frozen=True, slots=True)
class DeviceLink:
    """Two accounts that sent money from the same device or IP. ``shared_value`` is hashed."""

    source: str
    target: str
    shared_type: SharedType
    shared_value: str


@dataclass(frozen=True, slots=True)
class IgnoredSharedValue:
    """A device or IP used by too many accounts to be meaningful (public NAT, shared Wi-Fi)."""

    shared_type: SharedType
    shared_value: str
    account_count: int


@dataclass(frozen=True, slots=True)
class GraphArtifacts:
    """Everything later stages need. Treat as read-only; graphs are not copied on access.

    Attributes:
        multi: One edge per transaction, keyed by ``transaction_id`` with ``amount``,
            ``timestamp`` (ISO-8601 UTC), ``epoch`` and ``channel``.
        agg: One edge per (sender, receiver) with summed ``amount``, ``count``,
            ``first_epoch`` and ``last_epoch``.
        device_links: Account pairs sharing a device or IP (2-25 accounts per value).
        ignored_shared_values: Values shared by more than the cap, not linked.
        time_bounds: ``(min_epoch, max_epoch)``; ``(0, 0)`` for an empty input.
        node_features: One row per account (sorted index), columns ``FEATURE_COLUMNS``; the
            3 pattern features are 0 until Step 2.2 fills them.
        transactions: The validated transaction table the graphs were built from.
    """

    multi: nx.MultiDiGraph
    agg: nx.DiGraph
    device_links: tuple[DeviceLink, ...]
    ignored_shared_values: tuple[IgnoredSharedValue, ...]
    time_bounds: tuple[int, int]
    node_features: pd.DataFrame
    transactions: pd.DataFrame = field(repr=False)


def hash_shared_value(shared_type: SharedType, value: str) -> str:
    """Stable, non-reversible identifier for a raw device id or IP hash (API never sees raw)."""
    digest = hashlib.sha256(f"{shared_type}:{value}".encode()).hexdigest()
    return digest[:16]


def _validate_input(df: pd.DataFrame) -> None:
    missing = [c for c in REQUIRED_INPUT_COLUMNS if c not in df.columns]
    if missing:
        raise ValueError(f"transactions are missing columns: {missing}")


def _build_multi(df: pd.DataFrame) -> nx.MultiDiGraph:
    multi = nx.MultiDiGraph()
    if df.empty:
        return multi
    iso = df["timestamp"].dt.strftime("%Y-%m-%dT%H:%M:%SZ")
    multi.add_edges_from(
        (s, r, k, {"amount": float(a), "timestamp": t, "epoch": int(e), "channel": c})
        for s, r, k, a, t, e, c in zip(
            df["sender_id"],
            df["receiver_id"],
            df["transaction_id"],
            df["amount"],
            iso,
            df["epoch"],
            df["channel"],
            strict=True,
        )
    )
    return multi


def _build_agg(df: pd.DataFrame, nodes: list[str]) -> nx.DiGraph:
    agg = nx.DiGraph()
    agg.add_nodes_from(nodes)
    if df.empty:
        return agg
    grouped = (
        df.groupby(["sender_id", "receiver_id"], sort=True)
        .agg(
            amount=("amount", "sum"),
            count=("amount", "size"),
            first_epoch=("epoch", "min"),
            last_epoch=("epoch", "max"),
        )
        .reset_index()
    )
    agg.add_edges_from(
        (s, r, {"amount": float(a), "count": int(n), "first_epoch": int(f), "last_epoch": int(la)})
        for s, r, a, n, f, la in zip(
            grouped["sender_id"],
            grouped["receiver_id"],
            grouped["amount"],
            grouped["count"],
            grouped["first_epoch"],
            grouped["last_epoch"],
            strict=True,
        )
    )
    return agg


def link_shared_devices(
    df: pd.DataFrame, params: FeatureParams | None = None
) -> tuple[tuple[DeviceLink, ...], tuple[IgnoredSharedValue, ...]]:
    """Link accounts that sent from the same device_id or ip_hash.

    A value used by ``device_link_min_accounts``..``device_link_max_accounts`` distinct sender
    accounts links every pair of them; a value used by more is recorded as ignored (public NAT
    or shared Wi-Fi). Blank values are skipped. Output is sorted for determinism.
    """
    p = params or settings.features
    links: list[DeviceLink] = []
    ignored: list[IgnoredSharedValue] = []
    for column, shared_type in (("device_id", "DEVICE"), ("ip_hash", "IP")):
        if df.empty:
            continue
        used = df.loc[df[column] != "", [column, "sender_id"]].drop_duplicates()
        groups = used.groupby(column, sort=True)["sender_id"]
        sizes = groups.size()
        for value in sizes.index[sizes >= p.device_link_min_accounts]:
            accounts = sorted(groups.get_group(value).tolist())
            hashed = hash_shared_value(shared_type, str(value))  # type: ignore[arg-type]
            if len(accounts) > p.device_link_max_accounts:
                ignored.append(IgnoredSharedValue(shared_type, hashed, len(accounts)))  # type: ignore[arg-type]
                continue
            links.extend(
                DeviceLink(a, b, shared_type, hashed)  # type: ignore[arg-type]
                for a, b in itertools.combinations(accounts, 2)
            )
    links.sort(key=lambda link: (link.source, link.target, link.shared_type, link.shared_value))
    ignored.sort(key=lambda item: (item.shared_type, item.shared_value))
    return tuple(links), tuple(ignored)


def compute_avg_dwell_mins(
    df: pd.DataFrame, nodes: list[str], params: FeatureParams | None = None
) -> np.ndarray:
    """Average minutes each account holds incoming money before its next outbound transfer.

    For every inbound transaction at epoch ``t`` the dwell is the time to the same account's
    first outbound transaction with epoch >= ``t``. Inbound transactions with no later outbound
    are excluded; an account with none matched gets ``dwell_cap_mins`` (7 days). Each dwell is
    also capped at ``dwell_cap_mins``.

    Vectorised in O(E log E): outbound (account code, epoch) pairs are encoded into one sorted
    integer key array and every inbound key is located with a single ``np.searchsorted``.
    """
    p = params or settings.features
    result = np.full(len(nodes), p.dwell_cap_mins, dtype=np.float64)
    if df.empty or not nodes:
        return result
    codes = pd.Index(nodes)
    epochs = df["epoch"].to_numpy(dtype=np.int64)
    base = int(epochs.min())
    span = int(epochs.max()) - base + 1
    rel = epochs - base

    out_code = codes.get_indexer(df["sender_id"]).astype(np.int64)
    in_code = codes.get_indexer(df["receiver_id"]).astype(np.int64)
    out_key = np.sort(out_code * span + rel)
    in_key = in_code * span + rel

    pos = np.searchsorted(out_key, in_key, side="left")
    valid = pos < len(out_key)
    matched_key = out_key[np.minimum(pos, len(out_key) - 1)]
    matched = valid & (matched_key // span == in_code)
    if not matched.any():
        return result

    dwell = np.minimum((matched_key[matched] % span - rel[matched]) / 60.0, p.dwell_cap_mins)
    account = in_code[matched]
    sums = np.bincount(account, weights=dwell, minlength=len(nodes))
    counts = np.bincount(account, minlength=len(nodes))
    has = counts > 0
    result[has] = sums[has] / counts[has]
    return result


def compute_downstream_relay_ratio(
    df: pd.DataFrame, nodes: list[str], params: FeatureParams | None = None
) -> np.ndarray:
    """Share of each account's outgoing money that its recipient forwards on quickly.

    An outbound transfer u -> v at epoch ``t`` counts as relayed when ``v`` makes any outbound
    transfer at or after ``t`` and within ``relay_window_mins``. The ratio is amount-weighted;
    accounts that send nothing get 0. A smurfing originator scores ~1 (its mules forward within
    minutes); a payroll account scores ~0 (salary is not forwarded within the hour).
    Vectorised in O(E log E) with the same encoded-key ``searchsorted`` as the dwell feature.
    """
    p = params or settings.features
    result = np.zeros(len(nodes), dtype=np.float64)
    if df.empty or not nodes:
        return result
    codes = pd.Index(nodes)
    epochs = df["epoch"].to_numpy(dtype=np.int64)
    base = int(epochs.min())
    span = int(epochs.max()) - base + 1
    rel = epochs - base
    sender = codes.get_indexer(df["sender_id"]).astype(np.int64)
    receiver = codes.get_indexer(df["receiver_id"]).astype(np.int64)
    amounts = df["amount"].to_numpy(dtype=np.float64)

    out_key = np.sort(sender * span + rel)
    probe = receiver * span + rel  # receiver's next outbound at or after this transfer
    pos = np.searchsorted(out_key, probe, side="left")
    valid = pos < len(out_key)
    found = out_key[np.minimum(pos, len(out_key) - 1)]
    same = valid & (found // span == receiver)
    relayed = same & ((found % span - rel) <= p.relay_window_mins * 60)

    sent = np.bincount(sender, weights=amounts, minlength=len(nodes))
    relayed_amount = np.bincount(
        sender, weights=np.where(relayed, amounts, 0.0), minlength=len(nodes)
    )
    has = sent > 0
    result[has] = relayed_amount[has] / sent[has]
    return result


def compute_payment_features(
    df: pd.DataFrame, nodes: list[str], params: FeatureParams | None = None
) -> pd.DataFrame:
    """Amounts and channels of every transfer an account sends or receives."""
    p = params or settings.features
    index = pd.Index(nodes, name="account_id")
    n = len(nodes)
    account = np.concatenate(
        [index.get_indexer(df["sender_id"]), index.get_indexer(df["receiver_id"])]
    )
    amount = np.tile(df["amount"].to_numpy(dtype=np.float64), 2)
    channel = np.tile(df["channel"].to_numpy(dtype=object), 2)
    transfers = np.maximum(np.bincount(account, minlength=n), 1)

    def share(mask: np.ndarray) -> np.ndarray:
        return np.bincount(account, weights=mask.astype(np.float64), minlength=n) / transfers

    by_account = pd.Series(amount).groupby(account)
    low, high = p.structuring_range
    columns = {
        "median_amount": by_account.median().reindex(range(n), fill_value=0.0).to_numpy(),
        "largest_amount": by_account.max().reindex(range(n), fill_value=0.0).to_numpy(),
        "round_amount_share": share(amount % p.round_amount_step == 0),
        "just_below_50k_share": share((amount >= low) & (amount < high)),
        "large_transfer_share": share(amount >= p.large_transfer),
        **{name: share(channel == code) for name, code in CHANNEL_SHARES.items()},
    }
    return pd.DataFrame(columns, index=index)[list(PAYMENT_FEATURES)]


def _device_clusters(nodes: list[str], links: tuple[DeviceLink, ...]) -> np.ndarray:
    projection = nx.Graph()
    projection.add_nodes_from(nodes)
    projection.add_edges_from((link.source, link.target) for link in links)
    size: dict[str, int] = {}
    for component in nx.connected_components(projection):
        for node in component:
            size[node] = len(component)
    return np.asarray([size[n] for n in nodes], dtype=np.int64)


def _betweenness(agg: nx.DiGraph, p: FeatureParams) -> dict[str, float]:
    n = agg.number_of_nodes()
    if n < 3:
        return dict.fromkeys(agg.nodes, 0.0)
    if n <= p.betweenness_exact_max_nodes:
        return nx.betweenness_centrality(agg, normalized=True)
    return nx.betweenness_centrality(
        agg, k=p.betweenness_sample_k, normalized=True, seed=settings.seeds.global_seed
    )


def compute_base_features(
    df: pd.DataFrame,
    agg: nx.DiGraph,
    links: tuple[DeviceLink, ...],
    params: FeatureParams | None = None,
) -> pd.DataFrame:
    """Every feature of ``FEATURE_COLUMNS``; the pattern columns are zero until Step 2.2."""
    p = params or settings.features
    nodes = sorted(agg.nodes)
    frame = pd.DataFrame(index=pd.Index(nodes, name="account_id"))
    if not nodes:
        for col in FEATURE_COLUMNS:
            frame[col] = pd.Series(dtype=np.float64)
        return frame

    in_deg = np.asarray([agg.in_degree(n) for n in nodes], dtype=np.float64)
    out_deg = np.asarray([agg.out_degree(n) for n in nodes], dtype=np.float64)
    total_in = df.groupby("receiver_id")["amount"].sum().reindex(nodes, fill_value=0.0)
    total_out = df.groupby("sender_id")["amount"].sum().reindex(nodes, fill_value=0.0)
    t_in = total_in.to_numpy(dtype=np.float64)
    t_out = total_out.to_numpy(dtype=np.float64)

    frame["in_degree"] = in_deg
    frame["out_degree"] = out_deg
    frame["fan_ratio"] = np.maximum(in_deg, out_deg) / (np.minimum(in_deg, out_deg) + 1.0)
    frame["avg_dwell_mins"] = compute_avg_dwell_mins(df, nodes, p)
    frame["pass_through_ratio"] = np.minimum(t_out, t_in) / np.maximum(t_in, p.denominator_epsilon)

    if agg.number_of_edges() > 0:
        pagerank = nx.pagerank(agg, alpha=p.pagerank_alpha, weight="amount")
    else:
        pagerank = dict.fromkeys(nodes, 1.0 / len(nodes))
    frame["pagerank"] = np.asarray([pagerank[n] for n in nodes], dtype=np.float64)
    between = _betweenness(agg, p)
    frame["betweenness"] = np.asarray([between[n] for n in nodes], dtype=np.float64)
    frame["shared_device_cluster"] = _device_clusters(nodes, links).astype(np.float64)
    for col in PATTERN_FEATURES:
        frame[col] = 0.0
    frame["downstream_relay_ratio"] = compute_downstream_relay_ratio(df, nodes, p)
    frame = frame.join(compute_payment_features(df, nodes, p))
    return frame[list(FEATURE_COLUMNS)]


def build_graph(
    df: pd.DataFrame,
    params: FeatureParams | None = None,
    timings: dict[str, float] | None = None,
) -> GraphArtifacts:
    """Build graph artifacts and base features from a validated transaction table.

    Empty and one-edge inputs are valid and produce empty or trivial artifacts. When
    ``timings`` is given, ``graph_build`` and ``base_features`` durations (ms) are written to it.
    """
    start = time.perf_counter()
    _validate_input(df)
    p = params or settings.features
    if not df.empty and not df["epoch"].is_monotonic_increasing:
        df = df.sort_values("epoch", kind="stable").reset_index(drop=True)
    nodes = sorted(set(df["sender_id"]).union(df["receiver_id"]))
    multi = _build_multi(df)
    multi.add_nodes_from(nodes)
    agg = _build_agg(df, nodes)
    links, ignored = link_shared_devices(df, p)
    built = time.perf_counter()
    features = compute_base_features(df, agg, links, p)
    if timings is not None:
        timings["graph_build"] = (built - start) * 1000.0
        timings["base_features"] = (time.perf_counter() - built) * 1000.0
    bounds = (int(df["epoch"].min()), int(df["epoch"].max())) if not df.empty else (0, 0)
    return GraphArtifacts(
        multi=multi,
        agg=agg,
        device_links=links,
        ignored_shared_values=ignored,
        time_bounds=bounds,
        node_features=features,
        transactions=df,
    )
