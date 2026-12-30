"""What would clear this account? Re-scores one account with one behaviour changed at a time.

Each behaviour is a small group of model features that move together (paying fewer people also
changes the fan ratio). "Changed" means set to the median of the accounts that are not flagged.
The account is then scored with the same model, Isolation Forest, rule boost and propagation as
the analysis, so an unchanged account reproduces its analysis score exactly.

This explains the model, not the person: a changed value is a what-if, the behaviours are varied
independently of the rest of the network, and analyst verdicts are left out.
"""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from typing import Any, Final

import numpy as np
import pandas as pd

from app.config import settings
from app.services.graph_engine import AMOUNT_FEATURES, CHANNEL_SHARES
from app.services.ml_scorer import (
    TIER_LOW,
    IsolationModel,
    MuleModel,
    fit_isolation,
    format_minutes,
    format_rupees,
    get_model,
    tier_for,
)
from app.services.session_store import SessionState

UPSTREAM: Final[str] = "upstream_risk"
MIN_DROP: Final[float] = 0.5
_TIPPING_STEPS: Final[int] = 40


class UnknownAccountError(KeyError):
    """Account id not in the session graph."""


@dataclass(frozen=True, slots=True)
class Behaviour:
    id: str
    label: str
    # Completes the sentence "It would not be flagged if ...".
    condition: str
    features: tuple[str, ...]
    describe: Callable[[pd.Series], str]


def _count(value: float, noun: str) -> str:
    n = round(value)
    return f"{n} {noun}{'' if n == 1 else 's'}"


def _money_next(f: pd.Series) -> str:
    return (
        f"{f['downstream_relay_ratio'] * 100:.0f}% forwarded within an hour, "
        f"{_count(f['max_chain_depth'], 'hop')} deep"
    )


def _main_channel(f: pd.Series) -> str:
    name = max(CHANNEL_SHARES, key=lambda c: float(f[c]))
    return f"{f[name] * 100:.0f}% {CHANNEL_SHARES[name]}"


BEHAVIOURS: Final[tuple[Behaviour, ...]] = (
    Behaviour(
        "holding_time",
        "How long it holds money",
        "it held money as long as a typical account",
        ("avg_dwell_mins",),
        lambda f: format_minutes(float(f["avg_dwell_mins"])),
    ),
    Behaviour(
        "pass_through",
        "Share of money passed on",
        "it passed on a typical share of what it receives",
        ("pass_through_ratio",),
        lambda f: f"{f['pass_through_ratio'] * 100:.0f}%",
    ),
    Behaviour(
        "counterparties",
        "How many accounts it deals with",
        "it dealt with a typical number of accounts",
        ("in_degree", "out_degree", "fan_ratio"),
        lambda f: f"{f['in_degree']:.0f} in, {f['out_degree']:.0f} out",
    ),
    Behaviour(
        "onward_flow",
        "What happens to money it sends",
        "its recipients did not forward the money so quickly",
        ("downstream_relay_ratio", "max_chain_depth"),
        _money_next,
    ),
    Behaviour(
        "shared_devices",
        "Shared devices and IPs",
        "it did not share a device or IP address",
        ("shared_device_cluster",),
        lambda f: (
            "own device"
            if f["shared_device_cluster"] <= 1
            else f"shared with {_count(f['shared_device_cluster'] - 1, 'account')}"
        ),
    ),
    Behaviour(
        "loops",
        "Circular payments",
        "it were not part of a payment loop",
        ("cycle_count",),
        lambda f: _count(f["cycle_count"], "loop"),
    ),
    Behaviour(
        "network_position",
        "How central it is in the network",
        "it were less central in the network",
        ("pagerank", "betweenness", "community_density"),
        lambda f: f"PageRank {f['pagerank']:.4f}",
    ),
    Behaviour(
        "amounts",
        "How much it moves at a time",
        "its transfers were of typical size",
        AMOUNT_FEATURES,
        lambda f: f"median {format_rupees(f['median_amount'])}",
    ),
    Behaviour(
        "channels",
        "Payment channels",
        "it used the usual payment channels",
        tuple(CHANNEL_SHARES),
        _main_channel,
    ),
)
_UPSTREAM_LABEL: Final[str] = "Risk passed on by accounts that pay it"
_UPSTREAM_CONDITION: Final[str] = "no high-risk account paid it"


@dataclass(frozen=True, slots=True)
class _Context:
    """Everything shared by the accounts of one session."""

    features: pd.DataFrame
    typical: pd.Series
    iso: IsolationModel | None
    model: MuleModel


def _context(state: SessionState, model: MuleModel | None) -> _Context:
    features = state.patterns.artifacts.node_features
    iso = state.cache.get("isolation")
    if iso is None:
        iso = fit_isolation(features)
        state.cache["isolation"] = iso
    unflagged = state.scored.nodes["risk_tier"] == TIER_LOW
    basis = features[unflagged.to_numpy()] if unflagged.any() else features
    return _Context(features, basis.median(axis=0), iso, model or state.model or get_model())


def _score(
    ctx: _Context, state: SessionState, rows: pd.DataFrame, propagated: np.ndarray
) -> np.ndarray:
    """The Section 2.4 composite score for changed copies of one account (no pins)."""
    p = settings.scoring
    th = state.thresholds
    p_xgb = ctx.model.predict_proba(rows).astype(np.float64)
    if ctx.iso is None:
        base = 100.0 * p_xgb
    else:
        base = 100.0 * (p.xgb_weight * p_xgb + p.iso_weight * ctx.iso.normalised(rows))
    rapid = (rows["avg_dwell_mins"].to_numpy() < th.dwell_threshold_mins) & (
        rows["pass_through_ratio"].to_numpy() > th.pass_through_threshold
    )
    pre = np.clip(base + np.where(rapid, p.rule_boost, 0.0), 0.0, 100.0)
    return np.clip(pre + p.propagation_weight * propagated, 0.0, 100.0)


def _changed(row: pd.Series, typical: pd.Series, ids: Sequence[str]) -> pd.Series:
    out = row.copy()
    for behaviour in BEHAVIOURS:
        if behaviour.id in ids:
            for feature in behaviour.features:
                out[feature] = typical[feature]
    return out


def _tipping_point(
    ctx: _Context, state: SessionState, row: pd.Series, propagated: float, feature: str
) -> float | None:
    """The smallest move toward typical after which the account stays unflagged."""
    start, end = float(row[feature]), float(ctx.typical[feature])
    if feature == "avg_dwell_mins":
        values = np.geomspace(max(start, 0.5), max(end, 0.5), _TIPPING_STEPS)
    else:
        values = np.linspace(start, end, _TIPPING_STEPS)
    rows = pd.DataFrame([row] * len(values), columns=ctx.features.columns).reset_index(drop=True)
    rows[feature] = values
    clear = (
        _score(ctx, state, rows, np.full(len(values), propagated))
        < state.thresholds.medium_threshold
    )
    if not clear[-1]:
        return None
    flagged = np.flatnonzero(~clear)
    first = int(flagged[-1]) + 1 if len(flagged) else 0
    return float(values[first])


def _join(parts: Sequence[str]) -> str:
    return parts[0] if len(parts) == 1 else f"{', '.join(parts[:-1])} and {parts[-1]}"


def explain_clearance(
    state: SessionState, account_id: str, model: MuleModel | None = None
) -> dict[str, Any]:
    """Score drop per behaviour, plus the smallest greedy set of changes that clears the account."""
    nodes = state.scored.nodes
    if account_id not in nodes.index:
        raise UnknownAccountError(account_id)
    ctx = _context(state, model)
    row = ctx.features.loc[account_id]
    propagated = float(nodes.loc[account_id, "propagated_risk"])
    line = state.thresholds.medium_threshold
    conditions = {b.id: b.condition for b in BEHAVIOURS} | {UPSTREAM: _UPSTREAM_CONDITION}

    def score_sets(sets: Sequence[Sequence[str]]) -> np.ndarray:
        rows = pd.DataFrame([_changed(row, ctx.typical, ids) for ids in sets])
        rows = rows[list(ctx.features.columns)].reset_index(drop=True)
        risk = np.asarray([0.0 if UPSTREAM in ids else propagated for ids in sets])
        return _score(ctx, state, rows, risk)

    candidates = [b.id for b in BEHAVIOURS]
    if propagated > 0:
        candidates.append(UPSTREAM)
    scores = score_sets([(), *((c,) for c in candidates)])
    current = float(scores[0])
    flagged = current >= line

    signals = []
    by_id = {b.id: b for b in BEHAVIOURS}
    for candidate, score in zip(candidates, scores[1:].tolist(), strict=True):
        behaviour = by_id.get(candidate)
        if behaviour is None:
            now, typical = f"+{current - score:.0f} points", "none"
        else:
            now, typical = behaviour.describe(row), behaviour.describe(ctx.typical)
        signals.append(
            {
                "id": candidate,
                "label": behaviour.label if behaviour else _UPSTREAM_LABEL,
                "current": now,
                "typical": typical,
                "score_if_typical": score,
                "drop": round(current - score, 2),
                "tier_if_typical": tier_for(score, state.thresholds),
                "clears": flagged and score < line,
            }
        )
    signals.sort(key=lambda s: (-s["drop"], s["id"]))

    # Greedy: keep adding the change that lowers the score most until the account is clear.
    chosen: list[str] = []
    score = current
    while flagged and score >= line and len(chosen) < len(candidates):
        rest = [c for c in candidates if c not in chosen]
        trial = score_sets([(*chosen, c) for c in rest])
        best = int(np.argmin(trial))
        chosen.append(rest[best])
        score = float(trial[best])
    cleared = flagged and score < line

    tipping = None
    if cleared and len(chosen) == 1:
        if chosen[0] == "holding_time":
            value = _tipping_point(ctx, state, row, propagated, "avg_dwell_mins")
            tipping = None if value is None else f"about {format_minutes(value)} or longer"
        elif chosen[0] == "pass_through":
            value = _tipping_point(ctx, state, row, propagated, "pass_through_ratio")
            tipping = None if value is None else f"about {value * 100:.0f}%"

    if not flagged:
        summary = "The model does not flag this account."
    elif not cleared:
        summary = "Still flagged even if every behaviour looked typical."
    else:
        summary = f"It would not be flagged if {_join([conditions[c] for c in chosen])}"
        summary += f" ({tipping})." if tipping else "."
    return {
        "account_id": account_id,
        "model_score": current,
        "model_tier": tier_for(current, state.thresholds),
        "flag_line": line,
        "flagged": flagged,
        "signals": signals,
        "clears_with": chosen if cleared else [],
        "cleared_score": score if cleared else None,
        "tipping_point": tipping,
        "summary": summary,
    }


def explain_ring(
    state: SessionState, ring_id: str, model: MuleModel | None = None
) -> list[dict[str, Any]] | None:
    """``explain_clearance`` for every member of a ring, riskiest first; None if unknown."""
    ring = next((r for r in state.scored.rings if r.ring_id == ring_id), None)
    if ring is None:
        return None
    risk = state.scored.nodes["risk_score"]
    members = sorted(ring.account_ids, key=lambda a: (-float(risk[a]), a))
    return [explain_clearance(state, a, model) for a in members]


__all__ = ["BEHAVIOURS", "UPSTREAM", "UnknownAccountError", "explain_clearance", "explain_ring"]
