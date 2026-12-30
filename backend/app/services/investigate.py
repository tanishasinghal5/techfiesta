"""Investigation queries for the redesigned UI: account detail, paths, taint flow, model card.

Everything here reads a stored SessionState; nothing re-scores or mutates it. Definitions:

* Neighbour dwell: for an outbound transfer at time t, minutes since the account's latest
  inbound transfer before t (downstream); for an inbound transfer at t, minutes until the
  account's first outbound transfer after t (upstream). The median per neighbour is reported.
* Paths: simple account paths in the aggregated graph (<= max_hops), each made
  time-consistent by choosing, hop by hop, the earliest transfer at or after the previous hop
  (the first hop tries its 5 largest transfers). retained_pct = min(100, hop amount / first-hop
  amount x 100). Ranked by final-hop amount (desc), then elapsed time (asc).
* Taint flow: seeds are the originators in scope (role ORIGINATOR; else scope accounts with no
  inbound from inside the scope). Hop by hop (BFS, shortest distance, <= max_hops):
  tainted_in(v) = sum over u -> v from the previous hop of amount(u, v) x share(u) x decay,
  share(seed) = 1, share(v) = min(1, tainted_in(v) / total_in(v)).
  This is a money-flow view and is NOT the KPI "tainted volume" (sum of transfers whose sender
  and receiver are both flagged); the response returns both so the UI can label them.
"""

from __future__ import annotations

import json
import math
from collections import defaultdict
from collections.abc import Iterable
from dataclasses import dataclass
from functools import cache
from itertools import pairwise
from pathlib import Path
from typing import Any, Final

import networkx as nx
import numpy as np
import pandas as pd

from app.config import settings
from app.services.gnn import get_gnn
from app.services.ml_scorer import MuleModel, evaluate, get_model, score_accounts
from app.services.session_store import SessionState

GROUND_TRUTH_PATH: Final[Path] = (
    Path(__file__).resolve().parents[1] / "data" / "presets" / "ground_truth.json"
)
MAX_NEIGHBOURS: Final[int] = 25
MAX_PATHS: Final[int] = 20
MAX_PATH_CANDIDATES: Final[int] = 5_000
FIRST_HOP_TRIES: Final[int] = 5
MAX_TAINT_ROWS: Final[int] = 500


class UnknownAccountError(KeyError):
    """Account id not in the session graph."""


class UnknownRingError(KeyError):
    """Ring id not in the session."""


# --------------------------------------------------------------------------- helpers


def _tx(state: SessionState) -> pd.DataFrame:
    return state.patterns.artifacts.transactions


def _pair_index(tx: pd.DataFrame) -> dict[tuple[str, str], list[tuple[int, float, str]]]:
    """(sender, receiver) -> transfers sorted by time: (epoch, amount, transaction_id)."""
    out: dict[tuple[str, str], list[tuple[int, float, str]]] = defaultdict(list)
    for s, r, e, a, t in zip(
        tx["sender_id"].tolist(),
        tx["receiver_id"].tolist(),
        tx["epoch"].to_numpy(dtype=np.int64).tolist(),
        tx["amount"].to_numpy(dtype=np.float64).tolist(),
        tx["transaction_id"].tolist(),
        strict=True,
    ):
        out[(s, r)].append((int(e), float(a), str(t)))
    for v in out.values():
        v.sort()
    return out


def _iso(epoch: int) -> str:
    return pd.Timestamp(epoch, unit="s", tz="UTC").strftime("%Y-%m-%dT%H:%M:%SZ")


def _median(values: list[float]) -> float | None:
    return float(np.median(values)) if values else None


def _node_brief(nodes: pd.DataFrame, account: str) -> dict[str, Any]:
    row = nodes.loc[account]
    return {
        "risk_score": float(row["risk_score"]),
        "risk_tier": str(row["risk_tier"]),
        "role": str(row["role"]),
        "ring_id": row["ring_id"] if isinstance(row["ring_id"], str) else None,
    }


# --------------------------------------------------------------------------- account detail


def account_detail(state: SessionState, account_id: str) -> dict[str, Any]:
    nodes = state.scored.nodes
    if account_id not in nodes.index:
        raise UnknownAccountError(account_id)
    tx = _tx(state)
    inbound = tx[tx["receiver_id"] == account_id]
    outbound = tx[tx["sender_id"] == account_id]
    in_epochs = np.sort(inbound["epoch"].to_numpy(dtype=np.int64))
    out_epochs = np.sort(outbound["epoch"].to_numpy(dtype=np.int64))

    def neighbours(frame: pd.DataFrame, other_col: str, downstream: bool) -> list[dict[str, Any]]:
        groups: dict[str, dict[str, Any]] = {}
        for other, amount, epoch in zip(
            frame[other_col].tolist(),
            frame["amount"].to_numpy(dtype=np.float64).tolist(),
            frame["epoch"].to_numpy(dtype=np.int64).tolist(),
            strict=True,
        ):
            g = groups.setdefault(
                other, {"amount": 0.0, "count": 0, "first": epoch, "last": epoch, "dwell": []}
            )
            g["amount"] += amount
            g["count"] += 1
            g["first"] = min(g["first"], epoch)
            g["last"] = max(g["last"], epoch)
            if downstream:
                i = int(np.searchsorted(in_epochs, epoch, side="right")) - 1
                if i >= 0:
                    g["dwell"].append((epoch - int(in_epochs[i])) / 60.0)
            else:
                i = int(np.searchsorted(out_epochs, epoch, side="left"))
                if i < len(out_epochs):
                    g["dwell"].append((int(out_epochs[i]) - epoch) / 60.0)
        rows = [
            {
                "account_id": other,
                "amount": round(g["amount"], 2),
                "count": g["count"],
                "first_seen": _iso(g["first"]),
                "last_seen": _iso(g["last"]),
                "median_dwell_mins": _median(g["dwell"]),
                **_node_brief(nodes, other),
            }
            for other, g in groups.items()
        ]
        rows.sort(key=lambda r: (-r["amount"], r["account_id"]))
        return rows[:MAX_NEIGHBOURS]

    row = nodes.loc[account_id]
    return {
        "account_id": account_id,
        "base_score": float(row["base_score"]),
        "risk_score": float(row["risk_score"]),
        "propagated_risk": float(row["propagated_risk"]),
        "propagation_weight": settings.scoring.propagation_weight,
        "inbound_total": round(float(inbound["amount"].sum()), 2),
        "outbound_total": round(float(outbound["amount"].sum()), 2),
        "inbound_count": len(inbound),
        "outbound_count": len(outbound),
        "upstream": neighbours(inbound, "sender_id", downstream=False),
        "downstream": neighbours(outbound, "receiver_id", downstream=True),
    }


# --------------------------------------------------------------------------- paths


@dataclass(frozen=True, slots=True)
class _Hop:
    source: str
    target: str
    transaction_id: str
    amount: float
    epoch: int


def _chain(
    accounts: list[str], index: dict[tuple[str, str], list[tuple[int, float, str]]]
) -> list[_Hop] | None:
    first = index.get((accounts[0], accounts[1]), [])
    for start in sorted(first, key=lambda t: (-t[1], t[0]))[:FIRST_HOP_TRIES]:
        hops = [_Hop(accounts[0], accounts[1], start[2], start[1], start[0])]
        ok = True
        for u, v in pairwise(accounts[1:]):
            prev = hops[-1].epoch
            nxt = next((t for t in index.get((u, v), []) if t[0] >= prev), None)
            if nxt is None:
                ok = False
                break
            hops.append(_Hop(u, v, nxt[2], nxt[1], nxt[0]))
        if ok:
            return hops
    return None


def find_paths(
    state: SessionState,
    source: str,
    target: str | None,
    target_role: str | None,
    max_hops: int,
) -> dict[str, Any]:
    nodes = state.scored.nodes
    agg: nx.DiGraph = state.patterns.artifacts.agg
    if source not in nodes.index or source not in agg:
        raise UnknownAccountError(source)
    if target is not None:
        if target not in nodes.index:
            raise UnknownAccountError(target)
        targets = {target}
    else:
        role_mask = nodes["role"] == (target_role or "CASH_OUT")
        ring = nodes.loc[source, "ring_id"]
        if isinstance(ring, str):
            role_mask &= nodes["ring_id"] == ring
        targets = set(nodes.index[role_mask]) - {source}
    index = _pair_index(_tx(state))
    found: list[dict[str, Any]] = []
    candidates = 0
    truncated = False
    if targets:
        for path in nx.all_simple_paths(agg, source, targets, cutoff=max_hops):
            candidates += 1
            if candidates > MAX_PATH_CANDIDATES:
                truncated = True
                break
            hops = _chain(list(path), index)
            if hops is None:
                continue
            first_amount = hops[0].amount
            out_hops = []
            for i, h in enumerate(hops):
                out_hops.append(
                    {
                        "source": h.source,
                        "target": h.target,
                        "transaction_id": h.transaction_id,
                        "amount": round(h.amount, 2),
                        "timestamp": _iso(h.epoch),
                        "delta_secs": 0 if i == 0 else h.epoch - hops[i - 1].epoch,
                        "retained_pct": round(min(100.0, 100.0 * h.amount / first_amount), 2),
                    }
                )
            found.append(
                {
                    "accounts": list(path),
                    "hops": out_hops,
                    "hop_count": len(hops),
                    "elapsed_secs": hops[-1].epoch - hops[0].epoch,
                    "start_amount": round(first_amount, 2),
                    "end_amount": round(hops[-1].amount, 2),
                    "retained_pct": out_hops[-1]["retained_pct"],
                }
            )
    found.sort(key=lambda p: (-p["end_amount"], p["elapsed_secs"], p["hop_count"]))
    return {
        "source": source,
        "targets": sorted(targets),
        "max_hops": max_hops,
        "paths": found[:MAX_PATHS],
        "total_found": len(found),
        "truncated": truncated,
    }


# --------------------------------------------------------------------------- taint flow


def _flagged(nodes: pd.DataFrame) -> set[str]:
    return set(nodes.index[nodes["risk_tier"] != "LOW"])


def kpi_tainted_volume(state: SessionState, scope: Iterable[str] | None = None) -> float:
    """Sum of transfers whose sender and receiver are both flagged (optionally both in scope)."""
    tx = _tx(state)
    allowed = _flagged(state.scored.nodes)
    if scope is not None:
        allowed &= set(scope)
    mask = tx["sender_id"].isin(allowed).to_numpy() & tx["receiver_id"].isin(allowed).to_numpy()
    return round(float(tx["amount"].to_numpy(dtype=np.float64)[mask].sum()), 2)


def taint_flow(
    state: SessionState, ring_id: str | None, decay: float, max_hops: int
) -> dict[str, Any]:
    nodes = state.scored.nodes
    agg: nx.DiGraph = state.patterns.artifacts.agg
    if ring_id is not None:
        ring = next((r for r in state.scored.rings if r.ring_id == ring_id), None)
        if ring is None:
            raise UnknownRingError(ring_id)
        scope = set(ring.account_ids)
    else:
        scope = _flagged(nodes)
    seeds = sorted(a for a in scope if nodes.loc[a, "role"] == "ORIGINATOR")
    seed_rule = "role ORIGINATOR"
    if not seeds:
        seeds = sorted(
            a for a in scope if a in agg and not any(p in scope for p in agg.predecessors(a))
        )
        seed_rule = "no inbound from inside the scope"
    if not seeds and scope:
        seeds = [max(scope, key=lambda a: (float(nodes.loc[a, "base_score"]), a))]
        seed_rule = "highest base score"

    total_in: dict[str, float] = defaultdict(float)
    for _u, v, data in agg.edges(data=True):
        total_in[v] += float(data.get("amount", data.get("weight", 0.0)))

    share: dict[str, float] = {s: 1.0 for s in seeds}
    hops: dict[str, int] = {s: 0 for s in seeds}
    tainted_in: dict[str, float] = {s: 0.0 for s in seeds}
    frontier = list(seeds)
    for d in range(1, max_hops + 1):
        incoming: dict[str, float] = defaultdict(float)
        for u in frontier:
            for v in agg.successors(u):
                if v in hops:
                    continue
                amount = float(agg[u][v].get("amount", agg[u][v].get("weight", 0.0)))
                incoming[v] += amount * share[u] * decay
        frontier = []
        for v, value in incoming.items():
            if value <= 0:
                continue
            hops[v] = d
            tainted_in[v] = value
            share[v] = min(1.0, value / total_in[v]) if total_in[v] > 0 else 0.0
            frontier.append(v)
        if not frontier:
            break

    rows = []
    for account, d in hops.items():
        row = nodes.loc[account]
        rows.append(
            {
                "account_id": account,
                "hops_from_originator": d,
                "base_score": float(row["base_score"]),
                "propagated_score": float(row["risk_score"]),
                "delta": round(float(row["risk_score"]) - float(row["base_score"]), 2),
                "inbound_taint": round(tainted_in[account], 2),
                "taint_share": round(share[account], 4),
                "in_scope": account in scope,
                "risk_tier": str(row["risk_tier"]),
                "role": str(row["role"]),
            }
        )
    rows.sort(key=lambda r: (r["hops_from_originator"], -r["inbound_taint"], r["account_id"]))
    by_hop: dict[int, float] = defaultdict(float)
    count_by_hop: dict[int, int] = defaultdict(int)
    for r in rows:
        by_hop[r["hops_from_originator"]] += r["inbound_taint"]
        count_by_hop[r["hops_from_originator"]] += 1
    return {
        "ring_id": ring_id,
        "decay": decay,
        "max_hops": max_hops,
        "seed_rule": seed_rule,
        "seeds": seeds,
        "rows": rows[:MAX_TAINT_ROWS],
        "total_rows": len(rows),
        "columns": [
            {"hop": h, "taint": round(by_hop[h], 2), "accounts": count_by_hop[h]}
            for h in sorted(by_hop)
        ],
        "total_decayed_taint": round(sum(r["inbound_taint"] for r in rows), 2),
        "kpi_tainted_volume": kpi_tainted_volume(state, scope if ring_id else None),
        "score_propagation": {
            "decay": settings.patterns.propagation_decay,
            "max_hops": settings.patterns.propagation_max_hops,
            "weight": settings.scoring.propagation_weight,
            "seed_threshold": state.thresholds.risk_threshold,
        },
    }


# --------------------------------------------------------------------------- model card


@cache
def _ground_truth() -> dict[str, Any]:
    data: dict[str, Any] = json.loads(GROUND_TRUTH_PATH.read_text(encoding="utf-8"))
    return data


def preset_truth(source_id: str | None) -> dict[str, Any] | None:
    """Generator labels of a bundled dataset; None for uploads."""
    truth: dict[str, Any] | None = _ground_truth().get(source_id or "")
    return truth


def _finite(value: Any) -> Any:
    if isinstance(value, float) and not math.isfinite(value):
        return None
    return value


def model_info(model: MuleModel | None = None) -> dict[str, Any]:
    model = model or get_model()
    gain = model.booster.get_score(importance_type="total_gain")
    total = sum(gain.values()) or 1.0
    importances = sorted(
        (
            {"feature": f, "importance": round(gain.get(f, 0.0) / total, 4)}
            for f in model.feature_order
        ),
        key=lambda r: -r["importance"],
    )
    card = dict(model.card)
    held_out = {
        k: {m: _finite(v) for m, v in metrics.items()}
        for k, metrics in card.get("held_out_metrics", {}).items()
    }
    gnn = get_gnn()
    difficulty = {
        level: {**rows, "gnn": gnn.card["difficulty_metrics"][level]}
        for level, rows in card.get("difficulty_metrics", {}).items()
    }
    p = settings.patterns
    r = settings.rings
    return {
        "model_version": model.version,
        "algorithm": "XGBoost gradient-boosted trees (binary:logistic) + Isolation Forest + rules",
        "feature_order": list(model.feature_order),
        "feature_importances": importances,
        "importance_type": "total_gain (share of the sum over all features)",
        "training_corpus": card.get("training_corpus", {}),
        "training_seeds": card.get("training_seeds", []),
        "held_out_seeds": card.get("held_out_seeds", []),
        "held_out_metrics": held_out,
        "stealth_training_seeds": card.get("stealth_training_seeds", {}),
        "difficulty_seeds": card.get("difficulty_seeds", []),
        "difficulty_metrics": difficulty,
        "gnn_version": gnn.version,
        "label_source": "Generator ground truth; publisher's labels for the RBI accounts",
        "training_data": "Our synthetic datasets and the RBI Innovation Hub one (synthetic too)",
        "score_weights": card.get("score_weights", {}),
        "note": card.get("note", ""),
        "learned_from_verdicts": card.get("learned_from_verdicts", 0),
        "methods": {
            "louvain": {
                "full_graph_resolution": 1.0,
                "ring_resolution": r.ring_louvain_resolution,
                "min_ring_size": r.min_ring_size,
                "min_ring_avg_risk": r.min_ring_avg_risk,
                "device_link_weight": p.device_link_weight,
            },
            "cycles": {
                "max_length": p.cycle_length_bound,
                "max_cycles_per_scc": p.max_cycles_per_scc,
                "rule": "time-consistent directed loops of 3+ accounts, all flagged",
            },
            "propagation": {
                "decay": p.propagation_decay,
                "max_hops": p.propagation_max_hops,
                "weight": settings.scoring.propagation_weight,
            },
        },
    }


def evaluation(state: SessionState, learned_here: int = 0) -> dict[str, Any]:
    """Accuracy of the model alone: analyst verdicts are taken out before scoring.

    ``learned_here`` is how many verdicts on this dataset the model was trained on.
    """
    truth = preset_truth(state.source_id)
    if truth is None:
        return {
            "labelled": False,
            "held_out": False,
            "source_id": state.source_id,
            "reason": "No ground-truth labels for this dataset (uploaded CSV)",
            "metrics": None,
        }
    scored = state.scored
    if state.feedback:
        scored = score_accounts(
            state.patterns, state.model, state.thresholds, iso_norm=state.iso_norm, reuse_iso=True
        )
    metrics = evaluate(scored, truth)
    tp, fp, fn = metrics["tp"], metrics["fp"], metrics["fn"]
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    f1 = 2 * precision * recall / (precision + recall) if precision + recall else 0.0
    out = {k: _finite(v) for k, v in metrics.items()}
    out["f1"] = round(f1, 4)
    return {
        "labelled": True,
        "source_id": state.source_id,
        "held_out": learned_here == 0,
        "reason": (
            f"Not held-out: this model learned from {learned_here} verdicts on this dataset"
            if learned_here
            else f"Held-out: dataset seed {truth.get('seed')} is not among the training seeds "
            f"{settings.seeds.training[0]}-{settings.seeds.training[-1]}"
        ),
        "metrics": out,
    }
