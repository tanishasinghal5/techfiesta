"""Full SHAP breakdown of one account's score, and the average over a dataset.

The top three reasons shown on every account are TreeSHAP values; this module returns all of them
with the starting point and the end point, so the arithmetic can be followed on screen::

    base value (average model output, log-odds) + sum of contributions = model output
    probability = sigmoid(model output)

TreeSHAP values come from XGBoost's own exact implementation. A test compares them with the
``shap`` library's ``TreeExplainer`` on the same accounts.
"""

from __future__ import annotations

import math
from typing import Any

import numpy as np

from app.config import settings
from app.services.ml_scorer import TIER_LOW, apply_pin, feature_sentence, get_model
from app.services.session_store import SessionState


class UnknownAccountError(KeyError):
    """Account id not in the session graph."""


def _sigmoid(x: float) -> float:
    return 1.0 / (1.0 + math.exp(-x))


def _score_steps(state: SessionState, account_id: str, probability: float) -> list[dict[str, Any]]:
    """How the model's probability becomes the 0-100 risk score, in points that add up to it."""
    p = settings.scoring
    row = state.scored.nodes.loc[account_id]
    if state.iso_norm is None:
        steps = [("Model probability", 100.0 * probability)]
    else:
        steps = [
            (f"Model probability x {100 * p.xgb_weight:.0f}", 100.0 * p.xgb_weight * probability),
            (
                f"Unusual behaviour x {100 * p.iso_weight:.0f}",
                100.0 * p.iso_weight * float(row["isolation_anomaly_score"]),
            ),
        ]
    if row["rule_boost"] > 0:
        steps.append(("Fast pass-through rule", float(row["rule_boost"])))
    capped = min(100.0, sum(v for _, v in steps))
    if sum(v for _, v in steps) > 100.0:
        steps.append(("Capped at 100", capped - sum(v for _, v in steps)))
    inherited = p.propagation_weight * float(row["propagated_risk"])
    if inherited > 0:
        steps.append(("Risk from accounts that pay it", min(inherited, 100.0 - capped)))
    model_score = min(100.0, capped + inherited)
    verdict = state.feedback.get(account_id)
    if verdict is not None:
        steps.append(("Analyst verdict", apply_pin(model_score, verdict) - model_score))
    return [{"label": label, "points": points} for label, points in steps]


def explain_account(state: SessionState, account_id: str) -> dict[str, Any]:
    features = state.patterns.artifacts.node_features
    if account_id not in features.index:
        raise UnknownAccountError(account_id)
    model = state.model or get_model()
    row = features.loc[[account_id]]
    phi = model.contributions(row)[0].astype(np.float64)
    typical = features.median(axis=0)
    contributions = [
        {
            "feature": name,
            "value": float(row.iloc[0][name]),
            "impact": float(phi[j]),
            "label": feature_sentence(name, float(row.iloc[0][name]), float(typical[name])),
        }
        for j, name in enumerate(model.feature_order)
    ]
    contributions.sort(key=lambda c: (-abs(c["impact"]), c["feature"]))
    output = float(phi.sum())
    probability = _sigmoid(output)
    return {
        "account_id": account_id,
        "model_version": model.version,
        "base_value": float(phi[-1]),
        "base_probability": _sigmoid(float(phi[-1])),
        "output": output,
        "probability": probability,
        "contributions": contributions,
        "score_steps": _score_steps(state, account_id, probability),
        "risk_score": float(state.scored.nodes.loc[account_id, "risk_score"]),
    }


def dataset_summary(state: SessionState) -> dict[str, Any]:
    """Mean |SHAP| per feature over the flagged accounts and over everyone."""
    features = state.patterns.artifacts.node_features
    model = state.model or get_model()
    flagged = (state.scored.nodes["risk_tier"] != TIER_LOW).to_numpy()
    size = np.abs(model.contributions(features)[:, :-1].astype(np.float64))
    everyone = size.mean(axis=0)
    suspects = size[flagged].mean(axis=0) if flagged.any() else np.zeros(size.shape[1])
    rows = [
        {"feature": name, "all_accounts": float(everyone[j]), "flagged": float(suspects[j])}
        for j, name in enumerate(model.feature_order)
    ]
    rows.sort(key=lambda r: (-r["flagged"], -r["all_accounts"], r["feature"]))
    return {"accounts": len(features), "flagged_accounts": int(flagged.sum()), "features": rows}


__all__ = ["UnknownAccountError", "dataset_summary", "explain_account"]
