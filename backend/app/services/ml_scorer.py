"""Hybrid risk scorer, TreeSHAP reasons, roles and Fraud Rings (Step 2.3, FR-04, FR-05, FR-06).

Composite score (spec Section 2.4)::

    base        = 100 x (0.70 x p_xgb + 0.30 x iso_norm)        (N < 5: 100 x p_xgb)
    rule_boost  = 15 if avg_dwell_mins < dwell_threshold and pass_through_ratio > pt_threshold
    pre         = clip(base + rule_boost, 0, 100)
    seeds       = accounts with pre >= risk_threshold
    propagated  = max over seeds of pre_seed x 0.5^d, d = 1..3 hops downstream
    risk_score  = clip(pre + 0.25 x propagated, 0, 100)

Tiers: HIGH >= risk_threshold, MEDIUM >= 40, LOW below. Flagged = HIGH or MEDIUM.
"""

from __future__ import annotations

import functools
import json
import math
from collections.abc import Iterable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Final

import networkx as nx
import numpy as np
import pandas as pd
import xgboost as xgb
from sklearn import config_context
from sklearn.ensemble import IsolationForest

from app.config import ScoringParams, Thresholds, settings
from app.services.graph_engine import FEATURE_COLUMNS, MOVEMENT_FEATURES, build_graph
from app.services.pattern_detector import (
    Cycle,
    PatternResults,
    detect_communities,
    enrich_node_features,
    propagate_risk,
)

DATA_DIR: Final[Path] = Path(__file__).resolve().parents[1] / "data"
MODEL_PATH: Final[Path] = DATA_DIR / "xgb_mule_model.json"
MODEL_CARD_PATH: Final[Path] = DATA_DIR / "model_card.json"

TIER_HIGH: Final[str] = "HIGH"
TIER_MEDIUM: Final[str] = "MEDIUM"
TIER_LOW: Final[str] = "LOW"
ROLE_ORIGINATOR: Final[str] = "ORIGINATOR"
ROLE_MULE: Final[str] = "MULE"
ROLE_CASH_OUT: Final[str] = "CASH_OUT"
ROLE_BRIDGE: Final[str] = "BRIDGE"
ROLE_NORMAL: Final[str] = "NORMAL"
PATTERN_SMURFING: Final[str] = "SMURFING"
PATTERN_CIRCULAR: Final[str] = "CIRCULAR_LAYERING"
PATTERN_SYNDICATE: Final[str] = "SHARED_DEVICE_SYNDICATE"
PATTERN_MIXED: Final[str] = "MIXED"

# Role rules (documented thresholds; see assign_roles).
_CASH_OUT_MAX_PASS_THROUGH: Final[float] = 0.2
_ORIGINATOR_MAX_IN_OUT_RATIO: Final[float] = 0.6
_ORIGINATOR_MIN_FAN_OUT: Final[int] = 2
_MULE_MIN_PASS_THROUGH: Final[float] = 0.5
_SMURF_MIN_FAN_OUT: Final[int] = 3


class ModelLoadError(RuntimeError):
    """The trained model or its card is missing, unreadable or inconsistent with config."""


@dataclass(frozen=True, slots=True)
class MuleModel:
    """A trained XGBoost booster plus the feature order it was trained on."""

    booster: xgb.Booster
    feature_order: tuple[str, ...]
    version: str
    card: Mapping[str, Any] = field(default_factory=dict)

    def predict_proba(self, features: pd.DataFrame) -> np.ndarray:
        return self.booster.predict(self._matrix(features))

    def explained(self, features: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
        """``predict_proba`` and ``contributions`` from one shared matrix (faster than both)."""
        matrix = self._matrix(features)
        return self.booster.predict(matrix), self.booster.predict(matrix, pred_contribs=True)

    def contributions(self, features: pd.DataFrame) -> np.ndarray:
        """Exact TreeSHAP values, shape (n, n_features + 1); the last column is the bias."""
        return self.booster.predict(self._matrix(features), pred_contribs=True)

    def margin(self, features: pd.DataFrame) -> np.ndarray:
        return self.booster.predict(self._matrix(features), output_margin=True)

    def _matrix(self, features: pd.DataFrame) -> xgb.DMatrix:
        # An older model reads its own columns out of a newer feature table.
        columns = tuple(c for c in features.columns if c in self.feature_order)
        if columns != self.feature_order:
            raise ModelLoadError(
                f"feature order mismatch: got {list(features.columns)}, "
                f"model expects {list(self.feature_order)}"
            )
        return xgb.DMatrix(
            features[list(columns)].to_numpy(dtype=np.float64), feature_names=list(columns)
        )


def load_model(model_path: Path = MODEL_PATH, card_path: Path = MODEL_CARD_PATH) -> MuleModel:
    """Load the booster and card; fail loudly on any missing file or feature-order mismatch."""
    if not model_path.is_file():
        raise ModelLoadError(f"model file not found: {model_path}")
    if not card_path.is_file():
        raise ModelLoadError(f"model card not found: {card_path}")
    try:
        card = json.loads(card_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise ModelLoadError(f"model card unreadable: {exc}") from exc
    order = tuple(card.get("feature_order", ()))
    if order != FEATURE_COLUMNS:
        raise ModelLoadError(
            f"model card feature order {list(order)} != config order {list(FEATURE_COLUMNS)}"
        )
    booster = xgb.Booster()
    try:
        booster.load_model(str(model_path))
    except xgb.core.XGBoostError as exc:
        raise ModelLoadError(f"model file unreadable: {exc}") from exc
    if booster.feature_names is not None and tuple(booster.feature_names) != order:
        raise ModelLoadError("booster feature names do not match the model card")
    return MuleModel(booster, order, str(card.get("model_version", "unknown")), card)


@functools.cache
def get_model() -> MuleModel:
    """Process-wide singleton (loaded once in the FastAPI lifespan)."""
    return load_model()


# --------------------------------------------------------------------------- features


def featurise(df: pd.DataFrame) -> PatternResults:
    """Validated transactions -> graph artifacts with every feature (Steps 2.1 and 2.2)."""
    return enrich_node_features(build_graph(df))


# --------------------------------------------------------------------------- scoring


@dataclass(frozen=True, slots=True)
class Ring:
    ring_id: str
    label: str
    pattern_type: str
    account_ids: tuple[str, ...]
    avg_risk_score: float
    total_volume: float
    cycle_paths: tuple[tuple[str, ...], ...]
    choke_point_ids: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ScoringResult:
    """Per-account scores and the Fraud Rings built from them.

    ``nodes`` is indexed by account id (sorted) with columns: the features, ``p_xgb``,
    ``isolation_anomaly_score``, ``rule_boost``, ``base_score``, ``propagated_risk``,
    ``risk_score``, ``risk_tier``, ``ring_id`` (or None), ``role`` and ``shap_reasons``.
    """

    nodes: pd.DataFrame
    rings: tuple[Ring, ...]
    thresholds: Thresholds
    model_version: str


def tier_for(score: float, thresholds: Thresholds) -> str:
    if score >= thresholds.risk_threshold:
        return TIER_HIGH
    if score >= thresholds.medium_threshold:
        return TIER_MEDIUM
    return TIER_LOW


@dataclass(frozen=True, slots=True)
class IsolationModel:
    """An Isolation Forest fitted on one analysis, with the range its scores are scaled by.

    It looks at how money moves only. Large sums are unusual in any dataset without being
    suspicious, and on our generated data they would give the planted rings away.
    """

    forest: IsolationForest
    low: float
    high: float

    def normalised(self, features: pd.DataFrame) -> np.ndarray:
        """Anomaly in 0..1 on the analysis's own scale (values outside its range are clipped)."""
        if self.high - self.low <= 0:
            return np.zeros(len(features), dtype=np.float64)
        anomaly = -self.forest.score_samples(_movement(features))
        return np.clip((anomaly - self.low) / (self.high - self.low), 0.0, 1.0)


def _movement(features: pd.DataFrame) -> np.ndarray:
    return features[list(MOVEMENT_FEATURES)].to_numpy(dtype=np.float64)


def fit_isolation(
    features: pd.DataFrame, params: ScoringParams | None = None
) -> IsolationModel | None:
    """The forest behind ``isolation_scores`` (seeded, so refitting gives the same one)."""
    fitted = _fit_isolation(features, params)
    return None if fitted is None else fitted[0]


def isolation_scores(
    features: pd.DataFrame, params: ScoringParams | None = None
) -> np.ndarray | None:
    """Min-max normalised Isolation Forest anomaly (1 = most anomalous); None when N < 5."""
    fitted = _fit_isolation(features, params)
    if fitted is None:
        return None
    model, anomaly = fitted
    if model.high - model.low <= 0:
        return np.zeros(len(features), dtype=np.float64)
    return (anomaly - model.low) / (model.high - model.low)


def _fit_isolation(
    features: pd.DataFrame, params: ScoringParams | None
) -> tuple[IsolationModel, np.ndarray] | None:
    p = params or settings.scoring
    if len(features) < p.min_nodes_for_isolation_forest:
        return None
    forest = IsolationForest(
        n_estimators=p.iso_n_estimators,
        # Contamination only sets the outlier cut-off, which is never used here: the score comes
        # from score_samples. "auto" skips an extra scoring pass and gives identical scores.
        contamination="auto",
        random_state=settings.seeds.global_seed,
        n_jobs=p.n_jobs,
    )
    x = _movement(features)
    # Parameter checks repeat for each of the 100 trees; the parameters above are constants.
    with config_context(skip_parameter_validation=True):
        forest.fit(x)
        anomaly = -forest.score_samples(x)
    return IsolationModel(forest, float(anomaly.min()), float(anomaly.max())), anomaly


VERDICT_CONFIRMED: Final[str] = "CONFIRMED_FRAUD"
VERDICT_FALSE_POSITIVE: Final[str] = "FALSE_POSITIVE"


def apply_pin(score: float, verdict: str, params: ScoringParams | None = None) -> float:
    """Section 2.4 feedback pin: confirmed -> clip(max(s+20, 95)); false positive ->
    max(min(s-40, 25), 0)."""
    p = params or settings.scoring
    if verdict == VERDICT_CONFIRMED:
        return float(
            np.clip(max(score + p.feedback_confirm_bump, p.feedback_confirm_floor), 0, 100)
        )
    if verdict == VERDICT_FALSE_POSITIVE:
        return float(max(min(score - p.feedback_fp_drop, p.feedback_fp_ceiling), 0.0))
    raise ValueError(f"unknown verdict {verdict!r}")


def _pin_rows(index: pd.Index, pins: Mapping[str, str] | None) -> list[tuple[int, str]]:
    if not pins:
        return []
    pos = {a: i for i, a in enumerate(index)}
    return sorted((pos[a], v) for a, v in pins.items() if a in pos)


def compute_scores(
    features: pd.DataFrame,
    agg: nx.DiGraph,
    p_xgb: np.ndarray,
    iso_norm: np.ndarray | None,
    thresholds: Thresholds,
    params: ScoringParams | None = None,
    pins: Mapping[str, str] | None = None,
) -> pd.DataFrame:
    """Composite score, propagation and tiers from model outputs (pure; no model calls).

    ``pins`` maps account -> analyst verdict (Section 2.4, applied last). A pinned account's
    ``pre`` is pinned before seeding so propagation follows the verdict (a confirmed account
    seeds its neighbours, a false positive stops seeding), and its final score is pinned after
    propagation. With no pins the result is exactly the Section 2.4 formula.
    """
    p = params or settings.scoring
    out = pd.DataFrame(index=features.index)
    out["p_xgb"] = p_xgb.astype(np.float64)
    if iso_norm is None:
        base = 100.0 * out["p_xgb"].to_numpy()
        out["isolation_anomaly_score"] = 0.0
    else:
        base = 100.0 * (p.xgb_weight * out["p_xgb"].to_numpy() + p.iso_weight * iso_norm)
        out["isolation_anomaly_score"] = iso_norm.astype(np.float64)
    rule = (features["avg_dwell_mins"].to_numpy() < thresholds.dwell_threshold_mins) & (
        features["pass_through_ratio"].to_numpy() > thresholds.pass_through_threshold
    )
    out["rule_boost"] = np.where(rule, p.rule_boost, 0.0)
    pre = np.clip(base + out["rule_boost"].to_numpy(), 0.0, 100.0)
    out["base_score"] = pre
    pin_by_row = _pin_rows(out.index, pins)
    seed_pre = pre.copy()
    for i, verdict in pin_by_row:
        seed_pre[i] = apply_pin(float(pre[i]), verdict, p)
    seeds = {
        acc: float(s)
        for acc, s in zip(out.index, seed_pre, strict=True)
        if s >= thresholds.risk_threshold
    }
    propagated = propagate_risk(agg, seeds)
    out["propagated_risk"] = np.asarray(
        [propagated.get(a, 0.0) for a in out.index], dtype=np.float64
    )
    risk = np.clip(pre + p.propagation_weight * out["propagated_risk"].to_numpy(), 0.0, 100.0)
    for i, verdict in pin_by_row:
        risk[i] = apply_pin(float(risk[i]), verdict, p)
    out["risk_score"] = risk
    out["risk_tier"] = [tier_for(s, thresholds) for s in out["risk_score"]]
    return out


# --------------------------------------------------------------------------- explanations


def format_minutes(minutes: float) -> str:
    if minutes >= settings.features.dwell_cap_mins:
        return "never (no onward transfer)"
    if minutes < 1:
        return "under a minute"
    if minutes < 90:
        return f"{minutes:.0f} minute{'s' if round(minutes) != 1 else ''}"
    hours = minutes / 60
    if hours < 48:
        return f"{hours:.1f} hours"
    return f"{hours / 24:.1f} days"


def _ratio_text(value: float, typical: float) -> str:
    if typical <= 0:
        return "well above the typical account" if value > 0 else "the same as the typical account"
    return f"{value / typical:.1f}x the typical account"


def format_rupees(value: float) -> str:
    """Whole rupees with Indian digit grouping: 1234567 -> Rs 12,34,567."""
    digits = str(round(value))
    head, tail = digits[:-3], digits[-3:]
    groups = []
    while head:
        groups.insert(0, head[-2:])
        head = head[:-2]
    return "Rs " + ",".join([*groups, tail])


def _amounts(value: float, typical: float) -> str:
    return f"{format_rupees(value)} (typical {format_rupees(typical)})"


def _share(value: float, typical: float) -> str:
    return f"{value * 100:.0f}% of its transfers (typical {typical * 100:.0f}%)"


def feature_sentence(feature: str, value: float, typical: float) -> str:
    """Deterministic plain-English sentence for one feature, quoting the real value."""
    match feature:
        case "avg_dwell_mins":
            if value >= settings.features.dwell_cap_mins:
                return (
                    "Incoming money is not sent onward "
                    f"(typical holding time {format_minutes(typical)})"
                )
            return (
                f"Funds leave within {format_minutes(value)} of arriving on average, "
                f"versus a typical {format_minutes(typical)}"
            )
        case "pass_through_ratio":
            return f"Passes on {value * 100:.0f}% of incoming money (typical {typical * 100:.0f}%)"
        case "in_degree":
            return f"Received money from {value:.0f} distinct accounts (typical {typical:.0f})"
        case "out_degree":
            return f"Sent money to {value:.0f} distinct accounts (typical {typical:.0f})"
        case "fan_ratio":
            return f"Fan-in/fan-out imbalance of {value:.1f} (typical {typical:.1f})"
        case "pagerank":
            return f"Money-flow centrality (PageRank) is {_ratio_text(value, typical)}"
        case "betweenness":
            return (
                f"Bridges money between other accounts: betweenness {_ratio_text(value, typical)}"
            )
        case "shared_device_cluster":
            if value <= 1:
                return "Uses its own device and IP address"
            return f"Shares devices or IPs with {value - 1:.0f} other accounts"
        case "cycle_count":
            if value <= 0:
                return "Not part of any circular money loop"
            return f"Part of {value:.0f} circular money loop{'s' if value != 1 else ''}"
        case "max_chain_depth":
            return (
                f"Sits on a {value:.0f}-hop chain of transfers within 48 hours "
                f"(typical {typical:.0f})"
            )
        case "downstream_relay_ratio":
            return (
                f"{value * 100:.0f}% of the money it sends is forwarded on by the recipient "
                f"within an hour (typical {typical * 100:.0f}%)"
            )
        case "community_density":
            return (
                f"Its transaction community is {value * 100:.0f}% interconnected "
                f"(typical {typical * 100:.0f}%)"
            )
        case "median_amount":
            return f"Its median transfer is {_amounts(value, typical)}"
        case "largest_amount":
            return f"Its largest transfer is {_amounts(value, typical)}"
        case "round_amount_share":
            return f"{_share(value, typical)} are round thousands"
        case "just_below_50k_share":
            return f"{_share(value, typical)} are just below Rs 50,000"
        case "large_transfer_share":
            return f"{_share(value, typical)} are of Rs 1,00,000 or more"
        case "upi_share" | "imps_share" | "neft_share" | "card_share":
            name = {"card_share": "card"}.get(feature, feature.split("_")[0].upper())
            return f"{_share(value, typical)} go by {name}"
    raise ValueError(f"no label for feature {feature!r}")  # pragma: no cover - guarded by config


def explain(
    features: pd.DataFrame, contributions: np.ndarray, max_reasons: int | None = None
) -> list[list[dict[str, Any]]]:
    """Top-k TreeSHAP attributions per account, sorted by |impact|, each with a sentence."""
    k = settings.scoring.max_reasons if max_reasons is None else max_reasons
    names = list(features.columns)
    typical = features.median(axis=0).tolist()
    values = features.to_numpy(dtype=np.float64).tolist()
    phi = contributions[:, : len(names)]
    # Largest |impact| first; ties go to the alphabetically first feature (stable sort).
    by_name = np.asarray(sorted(range(len(names)), key=names.__getitem__))
    ranked = by_name[np.argsort(-np.abs(phi[:, by_name]), axis=1, kind="stable")].tolist()
    impacts = phi.tolist()
    reasons: list[list[dict[str, Any]]] = []
    for i in range(len(features)):
        order = ranked[i]
        picked = [j for j in order[:k] if impacts[i][j] != 0.0] or order[:1]
        reasons.append(
            [
                {
                    "feature": names[j],
                    "impact": impacts[i][j],
                    "label": feature_sentence(names[j], values[i][j], typical[j]),
                }
                for j in picked
            ]
        )
    return reasons


# --------------------------------------------------------------------------- rings and roles


def _ring_label(index: int) -> str:
    letters = ""
    n = index
    while True:
        letters = chr(ord("A") + n % 26) + letters
        n = n // 26 - 1
        if n < 0:
            return letters


def _ring_edges(agg: nx.DiGraph, members: set[str]) -> list[tuple[str, str, float]]:
    return [
        (u, v, float(d["amount"])) for u, v, d in agg.subgraph(members).edges(data=True) if u != v
    ]


def _pattern_type(
    members: set[str],
    edges: list[tuple[str, str, float]],
    cycles: Iterable[Cycle],
    features: pd.DataFrame,
) -> str:
    out_nbrs: dict[str, set[str]] = {}
    for u, v, _ in edges:
        out_nbrs.setdefault(u, set()).add(v)
    for u, targets in out_nbrs.items():
        if len(targets) < _SMURF_MIN_FAN_OUT:
            continue
        seen: dict[str, int] = {}
        for t in targets:
            for w in out_nbrs.get(t, ()):
                if w != u:
                    seen[w] = seen.get(w, 0) + 1
        if any(count >= 2 for count in seen.values()):
            return PATTERN_SMURFING
    if any(c.length >= 3 and set(c.nodes) <= members for c in cycles):
        return PATTERN_CIRCULAR
    clusters = features.loc[sorted(members), "shared_device_cluster"]
    if (
        clusters >= settings.rings.shared_device_syndicate_min
    ).sum() >= settings.rings.shared_device_syndicate_min:
        return PATTERN_SYNDICATE
    return PATTERN_MIXED


def build_rings(patterns: PatternResults, scores: pd.DataFrame) -> tuple[Ring, ...]:
    """Fraud Rings: Louvain on the flagged subgraph plus device links (Section 2.4 "Ring").

    Communities with >= 3 accounts and average risk >= 50 become rings, labelled Ring A, B, C...
    by descending average risk (ties: smallest account id).
    """
    r = settings.rings
    flagged = [a for a, tier in scores["risk_tier"].items() if tier != TIER_LOW]
    if len(flagged) < r.min_ring_size:
        return ()
    arts = patterns.artifacts
    comm = detect_communities(
        arts.agg, arts.device_links, nodes=flagged, resolution=r.ring_louvain_resolution
    )
    candidates: list[tuple[float, tuple[str, ...]]] = []
    for group in comm.members.values():
        if len(group) < r.min_ring_size:
            continue
        avg = float(scores.loc[list(group), "risk_score"].mean())
        if avg >= r.min_ring_avg_risk:
            candidates.append((avg, tuple(sorted(group))))
    candidates.sort(key=lambda c: (-c[0], c[1][0]))
    rings: list[Ring] = []
    for i, (avg, group) in enumerate(candidates):
        members = set(group)
        edges = _ring_edges(arts.agg, members)
        cycle_paths = tuple(
            c.nodes for c in patterns.cycles if c.length >= 3 and set(c.nodes) <= members
        )
        label = _ring_label(i)
        rings.append(
            Ring(
                ring_id=f"RING-{label}",
                label=f"Ring {label}",
                pattern_type=_pattern_type(members, edges, patterns.cycles, arts.node_features),
                account_ids=group,
                avg_risk_score=avg,
                total_volume=float(sum(e[2] for e in edges)),
                cycle_paths=cycle_paths,
            )
        )
    return tuple(rings)


def assign_roles(
    features: pd.DataFrame,
    tiers: pd.Series,
    agg: nx.DiGraph,
    rings: Iterable[Ring],
    thresholds: Thresholds,
) -> dict[str, str]:
    """Role per account. Unflagged accounts are NORMAL. For flagged accounts, first match wins:

    1. CASH_OUT - receives money but passes on < 20 % of it (terminal fan-in).
    2. ORIGINATOR - sends to >= 2 accounts and receives <= 60 % of what it sends (measured on
       ring-internal edges when the account is in a ring, otherwise on all edges).
    3. BRIDGE - sits on a circular loop (cycle_count >= 1).
    4. MULE - passes on >= 50 % of its inflow (relays money onward).
    5. Fallback by flow: inflow > outflow -> CASH_OUT; otherwise ORIGINATOR.
    """
    del thresholds  # roles use fixed, documented rule thresholds
    ring_of: dict[str, set[str]] = {}
    for ring in rings:
        members = set(ring.account_ids)
        for a in ring.account_ids:
            ring_of[a] = members
    roles: dict[str, str] = {}
    for account, tier in tiers.items():
        if tier == TIER_LOW:
            roles[account] = ROLE_NORMAL
            continue
        f = features.loc[account]
        members = ring_of.get(account)
        out_edges = [(v, d["amount"]) for _, v, d in agg.out_edges(account, data=True)]
        in_edges = [(u, d["amount"]) for u, _, d in agg.in_edges(account, data=True)]
        if members is not None:
            out_edges = [e for e in out_edges if e[0] in members]
            in_edges = [e for e in in_edges if e[0] in members]
        total_out = sum(a for _, a in out_edges)
        total_in = sum(a for _, a in in_edges)
        pass_through = float(f["pass_through_ratio"])
        if f["in_degree"] >= 1 and pass_through < _CASH_OUT_MAX_PASS_THROUGH:
            roles[account] = ROLE_CASH_OUT
        elif (
            len(out_edges) >= _ORIGINATOR_MIN_FAN_OUT
            and total_in <= _ORIGINATOR_MAX_IN_OUT_RATIO * total_out
        ):
            roles[account] = ROLE_ORIGINATOR
        elif f["cycle_count"] >= 1:
            roles[account] = ROLE_BRIDGE
        elif pass_through >= _MULE_MIN_PASS_THROUGH:
            roles[account] = ROLE_MULE
        elif total_in > total_out:
            roles[account] = ROLE_CASH_OUT
        else:
            roles[account] = ROLE_ORIGINATOR
    return roles


# --------------------------------------------------------------------------- entry point


def score_accounts(
    patterns: PatternResults,
    model: MuleModel | None = None,
    thresholds: Thresholds | None = None,
    iso_norm: np.ndarray | None = None,
    reuse_iso: bool = False,
    pins: Mapping[str, str] | None = None,
) -> ScoringResult:
    """Score every account, explain it, build rings and assign roles.

    With ``reuse_iso=True`` the given ``iso_norm`` (possibly None for N < 5) is used as-is, so
    re-scoring with new thresholds reuses the analysis's Isolation Forest; otherwise it is fitted.
    """
    mdl = model or get_model()
    th = thresholds or settings.thresholds
    features = patterns.artifacts.node_features
    if features.empty:
        empty = pd.DataFrame(index=features.index)
        return ScoringResult(empty, (), th, mdl.version)
    if reuse_iso:
        iso = iso_norm
        p_xgb, contributions = mdl.explained(features)
    else:
        # The two models are independent and XGBoost runs outside the GIL, so run them together.
        with ThreadPoolExecutor(max_workers=1) as pool:
            explained = pool.submit(mdl.explained, features)
            iso = isolation_scores(features)
            p_xgb, contributions = explained.result()
    scores = compute_scores(features, patterns.artifacts.agg, p_xgb, iso, th, pins=pins)
    nodes = pd.concat([features, scores], axis=1)
    nodes["shap_reasons"] = explain(features[list(model.feature_order)], contributions)
    rings = build_rings(patterns, nodes)
    ring_of = {a: ring.ring_id for ring in rings for a in ring.account_ids}
    nodes["ring_id"] = pd.Series(
        [ring_of.get(a) for a in nodes.index], index=nodes.index, dtype=object
    )
    roles = assign_roles(features, nodes["risk_tier"], patterns.artifacts.agg, rings, th)
    nodes["role"] = [roles[a] for a in nodes.index]
    return ScoringResult(nodes, rings, th, mdl.version)


# --------------------------------------------------------------------------- metrics


def evaluate(result: ScoringResult, ground_truth: Mapping[str, Any]) -> dict[str, float | int]:
    """Account-level metrics (Section 2.4): positives = ILLICIT accounts, predicted = flagged."""
    accounts = ground_truth["accounts"]
    positives = {a for a, v in accounts.items() if v["label"] == "ILLICIT"}
    merchants = {a for a, v in accounts.items() if v["pattern_type"] == "LEGITIMATE_MERCHANT"}
    nodes = result.nodes
    flagged = set(nodes.index[nodes["risk_tier"] != TIER_LOW])
    universe = set(nodes.index)
    negatives = universe - positives
    tp = len(flagged & positives)
    fp = len(flagged & negatives)
    fn = len(positives - flagged)
    tn = len(negatives - flagged)
    scores = nodes["risk_score"].to_numpy()
    labels = np.asarray([a in positives for a in nodes.index])
    auc = _auc(scores, labels)
    role_hits = sum(1 for a in positives & flagged if nodes.loc[a, "role"] == accounts[a]["role"])
    return {
        "positives": len(positives),
        "negatives": len(negatives),
        "tp": tp,
        "fp": fp,
        "fn": fn,
        "tn": tn,
        "recall": tp / len(positives) if positives else math.nan,
        "fpr": fp / len(negatives) if negatives else math.nan,
        "precision": tp / (tp + fp) if tp + fp else 0.0,
        "auc": auc,
        "merchants_low": int(
            sum(nodes.loc[m, "risk_tier"] == TIER_LOW for m in merchants if m in universe)
        ),
        "role_accuracy": role_hits / len(positives & flagged) if positives & flagged else math.nan,
    }


def _auc(scores: np.ndarray, labels: np.ndarray) -> float:
    """ROC AUC via the rank-sum statistic (ties get average ranks)."""
    n_pos = int(labels.sum())
    n_neg = len(labels) - n_pos
    if n_pos == 0 or n_neg == 0:
        return math.nan
    ranks = pd.Series(scores).rank(method="average").to_numpy()
    return float((ranks[labels].sum() - n_pos * (n_pos + 1) / 2) / (n_pos * n_neg))


__all__ = [
    "IsolationModel",
    "ModelLoadError",
    "MuleModel",
    "Ring",
    "ScoringResult",
    "assign_roles",
    "build_rings",
    "compute_scores",
    "evaluate",
    "explain",
    "feature_sentence",
    "featurise",
    "fit_isolation",
    "format_minutes",
    "get_model",
    "isolation_scores",
    "load_model",
    "score_accounts",
    "tier_for",
]
