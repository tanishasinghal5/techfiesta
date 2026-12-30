"""Orchestrates Steps 1.2 to 2.4 and builds the AnalysisResult (Section 2.6).

The only stateful pieces are ``SessionState`` (built here) and the session store. Every stage is
timed into ``stage_timings_ms`` (Section 2.5) so a latency miss can be traced to one stage.
"""

from __future__ import annotations

import time
import uuid
from collections.abc import Mapping, Sequence
from dataclasses import replace
from functools import cache
from pathlib import Path
from typing import Any, Final

import numpy as np
import pandas as pd

from app.config import Limits, Thresholds, settings
from app.data.generator import PRESETS
from app.models.schemas import AnalysisResult, Node, PresetInfo, Summary, ThresholdsIn
from app.services.csv_loader import LoadResult, load_transactions
from app.services.freeze_simulator import (
    FreezeResult,
    auto_select,
    identify_choke_points,
    simulate_account_freeze,
)
from app.services.graph_engine import build_graph
from app.services.ml_scorer import (
    MuleModel,
    ScoringResult,
    compute_scores,
    get_model,
    isolation_scores,
)
from app.services.ml_scorer import score_accounts as _score_accounts
from app.services.pattern_detector import (
    PatternResults,
    Trail,
    detect_circular_transactions,
    detect_communities,
    enrich_node_features,
    trace_multihop_trail,
)
from app.services.session_store import SessionState

PRESET_DIR: Final[Path] = Path(__file__).resolve().parents[1] / "data" / "presets"

METRIC_COLUMNS: Final[tuple[str, ...]] = (
    "in_degree",
    "out_degree",
    "fan_ratio",
    "avg_dwell_mins",
    "pass_through_ratio",
    "pagerank",
    "betweenness",
    "shared_device_cluster",
    "cycle_count",
    "max_chain_depth",
    "community_density",
    "propagated_risk",
    "isolation_anomaly_score",
    "downstream_relay_ratio",
)

STAGE_CSV: Final[str] = "csv_load"
STAGE_GRAPH: Final[str] = "graph_build"
STAGE_BASE: Final[str] = "base_features"
STAGE_PATTERNS: Final[str] = "pattern_detection"
STAGE_COMMUNITIES: Final[str] = "communities"
STAGE_CYCLES: Final[str] = "cycle_detection"
STAGE_SCORING: Final[str] = "ml_scoring"
STAGE_CHOKE: Final[str] = "choke_points"
STAGE_SERIALISE: Final[str] = "serialisation"
STAGE_FEEDBACK: Final[str] = "feedback"


class UnknownPresetError(KeyError):
    """No preset with this id (404)."""


class UnknownSessionError(KeyError):
    """No live session with this id; it never existed or was evicted (404)."""


def _ms(start: float) -> float:
    return (time.perf_counter() - start) * 1000.0


# --------------------------------------------------------------------------- presets


@cache
def _preset_load(preset_id: str) -> LoadResult:
    return load_transactions(PRESET_DIR / f"{preset_id}.csv")


def list_presets() -> list[PresetInfo]:
    """The bundled presets with their validated transaction counts."""
    return [
        PresetInfo(
            id=preset_id,
            name=spec["name"],
            description=spec["description"],
            transaction_count=len(_preset_load(preset_id).df),
        )
        for preset_id, spec in PRESETS.items()
    ]


def load_preset(preset_id: str) -> tuple[LoadResult, float]:
    """Validated preset and the load time in ms (cached after the first load)."""
    if preset_id not in PRESETS:
        raise UnknownPresetError(preset_id)
    start = time.perf_counter()
    loaded = _preset_load(preset_id)
    return loaded, _ms(start)


def load_upload(data: bytes, limits: Limits | None = None) -> tuple[LoadResult, float]:
    """Validate uploaded CSV bytes; raises CSVValidationError (413 / 422)."""
    start = time.perf_counter()
    loaded = load_transactions(data, limits)
    return loaded, _ms(start)


# --------------------------------------------------------------------------- thresholds


def resolve_thresholds(current: Thresholds, overrides: ThresholdsIn | None) -> Thresholds:
    """Apply request overrides on top of ``current``; omitted fields are kept."""
    if overrides is None:
        return current
    changes = {k: float(v) for k, v in overrides.model_dump(exclude_none=True).items()}
    return replace(current, **changes)


# --------------------------------------------------------------------------- pipeline


def _score(
    patterns: PatternResults,
    iso_norm: np.ndarray | None,
    thresholds: Thresholds,
    model: MuleModel,
    timings: dict[str, float],
    pins: Mapping[str, str] | None = None,
) -> ScoringResult:
    start = time.perf_counter()
    scored = _score_accounts(
        patterns, model, thresholds, iso_norm=iso_norm, reuse_iso=True, pins=pins
    )
    timings[STAGE_SCORING] = _ms(start)
    start = time.perf_counter()
    if scored.nodes.empty:
        nodes = scored.nodes.copy()
        nodes["is_choke_point"] = pd.Series(dtype=bool)
        scored = replace(scored, nodes=nodes)
    else:
        scored = identify_choke_points(patterns.artifacts, scored)
    timings[STAGE_CHOKE] = _ms(start)
    return scored


def run_analysis(
    df: pd.DataFrame,
    thresholds: Thresholds | None = None,
    *,
    warnings: tuple[str, ...] | list[str] = (),
    load_ms: float = 0.0,
    model: MuleModel | None = None,
    source_id: str | None = None,
    quality: Mapping[str, int] | None = None,
    pins: Mapping[str, str] | None = None,
    dataset: str = "",
    dataset_name: str = "",
) -> SessionState:
    """Full analysis of a validated transaction table into a new session (not yet stored).

    Louvain and cycle detection are timed as their own stages (``communities``,
    ``cycle_detection``) so the UI can show real per-step timings; ``pattern_detection`` is the
    remaining feature enrichment (chain depths, densities). ``pins`` are saved analyst verdicts.
    """
    th = thresholds or settings.thresholds
    mdl = model or get_model()
    timings: dict[str, float] = {STAGE_CSV: load_ms}
    artifacts = build_graph(df, timings=timings)
    start = time.perf_counter()
    communities = detect_communities(artifacts.agg, artifacts.device_links)
    timings[STAGE_COMMUNITIES] = _ms(start)
    start = time.perf_counter()
    cycles = tuple(detect_circular_transactions(artifacts.agg, multi=artifacts.multi))
    timings[STAGE_CYCLES] = _ms(start)
    start = time.perf_counter()
    patterns = enrich_node_features(artifacts, cycles=cycles, communities=communities)
    timings[STAGE_PATTERNS] = _ms(start)
    start = time.perf_counter()
    features = patterns.artifacts.node_features
    iso_norm = isolation_scores(features) if not features.empty else None
    iso_ms = _ms(start)
    scored = _score(patterns, iso_norm, th, mdl, timings, pins=pins)
    timings[STAGE_SCORING] += iso_ms
    return SessionState(
        session_id=uuid.uuid4().hex,
        df=df,
        patterns=patterns,
        iso_norm=iso_norm,
        scored=scored,
        thresholds=th,
        warnings=tuple(warnings),
        base_timings_ms=timings,
        source_id=source_id,
        quality=dict(quality or {}),
        feedback=dict(pins or {}),
        model=mdl,
        dataset=dataset,
        dataset_name=dataset_name,
    )


def rescore(
    session: SessionState, thresholds: Thresholds, model: MuleModel | None = None
) -> SessionState:
    """Re-score with new thresholds from the cached graph artifacts (no graph rebuild).

    Analyst pins stored in the session are re-applied after scoring (Section 2.4).
    """
    timings: dict[str, float] = {}
    scored = _score(
        session.patterns,
        session.iso_norm,
        thresholds,
        model or session.model or get_model(),
        timings,
        pins=session.feedback,
    )
    return replace(session, scored=scored, thresholds=thresholds, base_timings_ms=timings)


# --------------------------------------------------------------------------- interactive


class UnknownAccountInSessionError(KeyError):
    """The account id is not in the session's graph (404)."""


_SCORE_COLUMNS: Final[tuple[str, ...]] = ("propagated_risk", "risk_score", "risk_tier")


def apply_feedback(
    session: SessionState, account_id: str, verdict: str
) -> tuple[SessionState, list[str]]:
    """Store or reverse an analyst verdict and re-score from the stored base scores.

    Posting the account's current verdict again is a no-op; posting the opposite verdict removes
    the pin and restores the model score (logged decision). Propagation is re-run from the pinned
    seeds; tiers, ring averages and summary counts follow. Returns the new state and the ids of
    accounts whose score, tier, propagation or analyst status changed.
    """
    nodes = session.scored.nodes
    if account_id not in nodes.index:
        raise UnknownAccountInSessionError(account_id)
    start = time.perf_counter()
    feedback = dict(session.feedback)
    current = feedback.get(account_id)
    if current is None:
        feedback[account_id] = verdict
    elif current != verdict:
        del feedback[account_id]
    features = session.patterns.artifacts.node_features
    iso = session.iso_norm
    scores = compute_scores(
        features,
        session.patterns.artifacts.agg,
        nodes["p_xgb"].to_numpy(dtype=np.float64),
        iso,
        session.thresholds,
        pins=feedback,
    )
    new_nodes = nodes.copy()
    for col in _SCORE_COLUMNS:
        new_nodes[col] = scores[col]
    changed = (
        (new_nodes["risk_score"] != nodes["risk_score"])
        | (new_nodes["risk_tier"] != nodes["risk_tier"])
        | (new_nodes["propagated_risk"] != nodes["propagated_risk"])
    )
    changed_ids = set(new_nodes.index[changed])
    if session.feedback.get(account_id) != feedback.get(account_id):
        changed_ids.add(account_id)
    risk = new_nodes["risk_score"]
    rings = tuple(
        replace(r, avg_risk_score=float(risk.loc[list(r.account_ids)].mean()))
        for r in session.scored.rings
    )
    scored = replace(session.scored, nodes=new_nodes, rings=rings)
    timings = {STAGE_FEEDBACK: _ms(start)}
    new_state = replace(session, scored=scored, feedback=feedback, base_timings_ms=timings)
    return new_state, sorted(changed_ids)


def trails(
    session: SessionState, account_id: str, max_depth: int
) -> tuple[list[Trail], list[Trail]]:
    """Upstream and downstream chronological trails from the cached MultiDiGraph."""
    multi = session.patterns.artifacts.multi
    if account_id not in multi:
        raise UnknownAccountInSessionError(account_id)
    up = trace_multihop_trail(multi, account_id, "upstream", max_depth=max_depth)
    down = trace_multihop_trail(multi, account_id, "downstream", max_depth=max_depth)
    return up, down


def freeze(
    session: SessionState, account_ids: Sequence[str] | None, auto_k: int | None
) -> FreezeResult:
    """Freeze the given accounts, or the greedy best ``auto_k`` across all rings.

    Raises FreezeValidationError (422) and UnknownAccountError (404).
    """
    artifacts, scored = session.patterns.artifacts, session.scored
    ids: Sequence[str]
    if auto_k is not None:
        ids = auto_select(artifacts, scored, auto_k)
        if not ids:  # no rings: nothing to block
            return FreezeResult((), 0.0, 0.0, 0.0, (), (), ())
    else:
        ids = account_ids or ()
    return simulate_account_freeze(artifacts, scored, ids)


# --------------------------------------------------------------------------- serialisation


def _cycle_pairs(scored: ScoringResult) -> set[tuple[str, str]]:
    pairs: set[tuple[str, str]] = set()
    for ring in scored.rings:
        for path in ring.cycle_paths:
            for i, u in enumerate(path):
                pairs.add((u, path[(i + 1) % len(path)]))
    return pairs


def _edges(state: SessionState) -> tuple[list[dict[str, Any]], float]:
    tx = state.patterns.artifacts.transactions
    if tx.empty:
        return [], 0.0
    nodes = state.scored.nodes
    flagged = set(nodes.index[nodes["risk_tier"] != "LOW"])
    ring_of = {a: r for a, r in nodes["ring_id"].items() if r is not None}
    cycle_pairs = _cycle_pairs(state.scored)
    senders = tx["sender_id"].tolist()
    receivers = tx["receiver_id"].tolist()
    amounts = tx["amount"].to_numpy(dtype=np.float64).tolist()
    epochs = tx["epoch"].to_numpy(dtype=np.int64).tolist()
    stamps = tx["timestamp"].dt.strftime("%Y-%m-%dT%H:%M:%SZ").tolist()
    ids = tx["transaction_id"].tolist()
    channels = tx["channel"].tolist()
    edges: list[dict[str, Any]] = []
    tainted = 0.0
    for i, (s, r) in enumerate(zip(senders, receivers, strict=True)):
        if (s, r) in cycle_pairs:
            edge_type = "CYCLE"
        elif s in ring_of and ring_of[s] == ring_of.get(r):
            edge_type = "RING"
        else:
            edge_type = "TRANSFER"
        suspicious = s in flagged and r in flagged
        if suspicious:
            tainted += amounts[i]
        edges.append(
            {
                "id": ids[i],
                "source": s,
                "target": r,
                "amount": amounts[i],
                "timestamp": stamps[i],
                "epoch": epochs[i],
                "channel": channels[i],
                "edge_type": edge_type,
                "is_suspicious": suspicious,
            }
        )
    return edges, tainted


def _nodes(state: SessionState) -> list[dict[str, Any]]:
    nodes = state.scored.nodes
    if nodes.empty:
        return []
    metrics = nodes[list(METRIC_COLUMNS)].to_numpy(dtype=np.float64)
    risk = nodes["risk_score"].to_numpy(dtype=np.float64).tolist()
    tiers = nodes["risk_tier"].tolist()
    rings = nodes["ring_id"].tolist()
    roles = nodes["role"].tolist()
    chokes = nodes["is_choke_point"].astype(bool).tolist()
    reasons = nodes["shap_reasons"].tolist()
    base = nodes["base_score"].to_numpy(dtype=np.float64).tolist()
    out: list[dict[str, Any]] = []
    for i, account in enumerate(nodes.index.tolist()):
        out.append(
            {
                "id": account,
                "risk_score": risk[i],
                "base_score": base[i],
                "risk_tier": tiers[i],
                "ring_id": rings[i],
                "role": roles[i],
                "is_choke_point": chokes[i],
                "analyst_status": state.feedback.get(account, "UNREVIEWED"),
                "metrics": dict(zip(METRIC_COLUMNS, metrics[i].tolist(), strict=True)),
                "shap_reasons": reasons[i],
            }
        )
    return out


def _tainted_volume(state: SessionState) -> float:
    tx = state.patterns.artifacts.transactions
    nodes = state.scored.nodes
    if tx.empty or nodes.empty:
        return 0.0
    flagged = nodes.index[nodes["risk_tier"] != "LOW"]
    mask = tx["sender_id"].isin(flagged).to_numpy() & tx["receiver_id"].isin(flagged).to_numpy()
    return float(tx["amount"].to_numpy(dtype=np.float64)[mask].sum())


def _flagged_cycles(state: SessionState) -> int:
    """Loops of 3+ accounts that are all flagged (background traffic has many benign loops)."""
    nodes = state.scored.nodes
    if nodes.empty:
        return 0
    flagged = set(nodes.index[nodes["risk_tier"] != "LOW"])
    return sum(
        1 for c in state.patterns.cycles if len(c.nodes) >= 3 and flagged.issuperset(c.nodes)
    )


def _summary(state: SessionState, tainted: float) -> dict[str, Any]:
    scored = state.scored
    nodes = scored.nodes
    flagged = int((nodes["risk_tier"] != "LOW").sum()) if not nodes.empty else 0
    min_epoch, max_epoch = state.patterns.artifacts.time_bounds
    return {
        "total_transactions": len(state.patterns.artifacts.transactions),
        "total_accounts": len(nodes),
        "flagged_accounts": flagged,
        "detected_rings": len(scored.rings),
        "detected_cycles": _flagged_cycles(state),
        "total_tainted_volume": round(tainted, 2),
        "processing_time_ms": 0.0,
        "stage_timings_ms": {},
        "time_bounds": {"min_epoch": min_epoch, "max_epoch": max_epoch},
        "thresholds": {
            "risk_threshold": state.thresholds.risk_threshold,
            "dwell_threshold_mins": state.thresholds.dwell_threshold_mins,
            "pass_through_threshold": state.thresholds.pass_through_threshold,
        },
        "warnings": list(state.warnings),
        "model_version": scored.model_version,
        "data_quality": _quality(state),
        "source_id": state.source_id,
    }


def _quality(state: SessionState) -> dict[str, int]:
    q = state.quality
    received = int(q.get("rows_received", len(state.df)))
    return {
        "rows_received": received,
        "rows_kept": int(q.get("rows_kept", len(state.df))),
        "self_transfers_dropped": int(q.get("self_transfers_dropped", 0)),
        "duplicates_dropped": int(q.get("duplicates_dropped", 0)),
        "unknown_channel_remapped": int(q.get("unknown_channel_remapped", 0)),
    }


def _finish_timings(summary: Summary, state: SessionState, start: float) -> None:
    timings = {k: round(v, 2) for k, v in state.base_timings_ms.items()}
    timings[STAGE_SERIALISE] = round(_ms(start), 2)
    summary.stage_timings_ms = timings
    summary.processing_time_ms = round(sum(timings.values()), 2)


def summary_for(state: SessionState) -> Summary:
    """Validated summary only (used by the feedback endpoint)."""
    start = time.perf_counter()
    summary = Summary.model_validate(_summary(state, _tainted_volume(state)))
    _finish_timings(summary, state, start)
    return summary


def nodes_for(state: SessionState, account_ids: Sequence[str]) -> list[Node]:
    """Validated Node models for ``account_ids`` (index order)."""
    wanted = set(account_ids)
    return [Node.model_validate(n) for n in _nodes(state) if n["id"] in wanted]


def to_result(state: SessionState) -> AnalysisResult:
    """Validated AnalysisResult; ``serialisation`` covers building and validating the model."""
    start = time.perf_counter()
    scored = state.scored
    edges, tainted = _edges(state)
    payload: dict[str, Any] = {
        "session_id": state.session_id,
        "summary": _summary(state, tainted),
        "nodes": _nodes(state),
        "edges": edges,
        "device_links": [
            {
                "source": link.source,
                "target": link.target,
                "shared_type": link.shared_type,
                "shared_value": link.shared_value,
            }
            for link in state.patterns.artifacts.device_links
        ],
        "rings": [
            {
                "ring_id": ring.ring_id,
                "label": ring.label,
                "pattern_type": ring.pattern_type,
                "account_ids": list(ring.account_ids),
                "choke_point_ids": list(ring.choke_point_ids),
                "avg_risk_score": float(ring.avg_risk_score),
                "total_volume": float(ring.total_volume),
                "cycle_paths": [list(p) for p in ring.cycle_paths],
            }
            for ring in scored.rings
        ],
    }
    result = AnalysisResult.model_validate(payload)
    _finish_timings(result.summary, state, start)
    return result


__all__ = [
    "METRIC_COLUMNS",
    "PRESET_DIR",
    "UnknownAccountInSessionError",
    "UnknownPresetError",
    "UnknownSessionError",
    "apply_feedback",
    "freeze",
    "list_presets",
    "load_preset",
    "load_upload",
    "nodes_for",
    "rescore",
    "resolve_thresholds",
    "run_analysis",
    "summary_for",
    "to_result",
    "trails",
]
