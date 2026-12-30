"""Start from a victim's complaint: follow one reported transfer forward through the network.

The trace walks the transactions after the reported one in time order. It assumes that **stolen
money is the first to leave**: when an account that holds some of it pays someone, the payment
carries the victim's money until none is left. That is the worst case for the victim, and it means
no rupee is lost or counted twice: at every moment the parts add up to the reported amount.

A bank learns of a fraud some time after it happened, so the result is a snapshot at the moment of
the report. Every account then holding the victim's money falls in one group:

* ``within_reach``: flagged, and not a cash-out account. A hold here stops the money.
* ``cash_out``: flagged with the cash-out role. The data has no cash withdrawals, so this money may
  already be gone.
* ``unflagged``: not flagged. Possibly an innocent person or shop, so check before any hold.
* ``returned``: back with the victim.

Flags and roles come from the analysis of the whole dataset, and so do ``timeline`` and
``leaves_after_secs``, which look past the report to show what a hold would have prevented.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Final

import pandas as pd

from app.services.session_store import SessionState

# Amounts at or below this stay where they are; following paise through a busy network adds noise.
MIN_FOLLOWED: Final[float] = 1.0
MAX_MOVES: Final[int] = 300
MAX_TIMELINE: Final[int] = 400
GROUPS: Final[tuple[str, ...]] = ("within_reach", "cash_out", "unflagged", "returned")


class UnknownTransactionError(KeyError):
    """No transaction with this id in the analysed data."""


@dataclass(slots=True)
class _Move:
    transaction_id: str
    source: str
    target: str
    carried: float
    amount: float
    epoch: int
    hop: int


def follow(df: pd.DataFrame, transaction_id: str) -> tuple[dict[str, Any], list[_Move]]:
    """The reported transfer and every later transfer that carried some of its money, in order."""
    hits = (df["transaction_id"] == transaction_id).to_numpy().nonzero()[0]
    if len(hits) == 0:
        raise UnknownTransactionError(transaction_id)
    start = int(hits[0])
    reported = df.iloc[start]
    first = str(reported["receiver_id"])
    held: dict[str, float] = {first: float(reported["amount"])}
    hops: dict[str, int] = {first: 1}
    moves: list[_Move] = []
    later = df.iloc[start + 1 :]
    for tx, source, target, amount, epoch in zip(
        later["transaction_id"],
        later["sender_id"],
        later["receiver_id"],
        later["amount"],
        later["epoch"],
        strict=True,
    ):
        have = held.get(source, 0.0)
        if have <= MIN_FOLLOWED:
            continue
        carried = min(have, float(amount))
        held[source] = have - carried
        held[target] = held.get(target, 0.0) + carried
        hops.setdefault(target, hops[source] + 1)
        moves.append(
            _Move(str(tx), source, target, carried, float(amount), int(epoch), hops[source] + 1)
        )
    return reported.to_dict(), moves


def trace_complaint(
    state: SessionState, transaction_id: str, reported_after_mins: int | None
) -> dict[str, Any]:
    """Where the reported money is when the complaint arrives, and which accounts to hold first.

    ``reported_after_mins`` is the time between the transfer and the report; None means the end of
    the data.
    """
    df = state.patterns.artifacts.transactions
    nodes = state.scored.nodes
    reported, moves = follow(df, transaction_id)
    victim = str(reported["sender_id"])
    first = str(reported["receiver_id"])
    amount = float(reported["amount"])
    start = int(reported["epoch"])
    data_end = int(df["epoch"].iloc[-1])
    cutoff = data_end if reported_after_mins is None else start + reported_after_mins * 60

    tier = nodes["risk_tier"].to_dict()
    role = nodes["role"].to_dict()

    def group(account: str) -> str:
        if account == victim:
            return "returned"
        if tier[account] == "LOW":
            return "unflagged"
        return "cash_out" if role[account] == "CASH_OUT" else "within_reach"

    def point(epoch: int, sums: dict[str, float]) -> dict[str, Any]:
        return {"secs_after": epoch - start} | {g: round(max(0.0, sums[g]), 2) for g in GROUPS}

    held: dict[str, float] = {first: amount}
    hops: dict[str, int] = {first: 1}
    arrived: dict[str, int] = {first: start}
    leaves: dict[str, int] = {}
    sums = dict.fromkeys(GROUPS, 0.0)
    sums[group(first)] = amount
    timeline = [point(start, sums)]
    at_report = dict(sums)
    half_gone: int | None = None
    for m in moves:
        sums[group(m.source)] -= m.carried
        sums[group(m.target)] += m.carried
        spot = point(m.epoch, sums)
        # Transfers in the same second make one step.
        if timeline[-1]["secs_after"] == spot["secs_after"]:
            timeline[-1] = spot
        else:
            timeline.append(spot)
        if m.epoch <= cutoff:
            held[m.source] -= m.carried
            held[m.target] = held.get(m.target, 0.0) + m.carried
            hops.setdefault(m.target, m.hop)
            arrived[m.target] = m.epoch
            at_report = dict(sums)
        else:
            leaves.setdefault(m.source, m.epoch - cutoff)
    if timeline[0]["within_reach"] > 0:
        half_gone = next(
            (p["secs_after"] for p in timeline if p["within_reach"] < amount / 2), None
        )

    holders = [
        {
            "account_id": a,
            "group": group(a),
            "held": round(value, 2),
            "hop": hops[a],
            "risk_score": float(nodes.at[a, "risk_score"]),
            "risk_tier": str(tier[a]),
            "role": str(role[a]),
            "ring_id": r if isinstance(r := nodes.at[a, "ring_id"], str) else None,
            "arrived_after_secs": arrived[a] - start,
            "leaves_after_secs": leaves.get(a),
        }
        for a, value in held.items()
        if value >= 0.01
    ]
    # Flagged accounts first, largest hold first; accounts that need a check follow.
    holders.sort(
        key=lambda h: (
            h["group"] not in ("within_reach", "cash_out"),
            h["group"] == "returned",
            -h["held"],
            h["account_id"],
        )
    )
    running = 0.0
    for h in holders:
        running += h["held"]
        h["cumulative_pct"] = round(min(100.0, 100.0 * running / amount), 1)

    done = [m for m in moves if m.epoch <= cutoff]
    ring = nodes.at[first, "ring_id"]
    return {
        "transaction_id": transaction_id,
        "victim_id": victim,
        "victim_flagged": bool(tier[victim] != "LOW"),
        "first_account_id": first,
        "ring_id": ring if isinstance(ring, str) else None,
        "amount": round(amount, 2),
        "epoch": start,
        "channel": str(reported["channel"]),
        "reported_after_mins": reported_after_mins,
        "report_epoch": cutoff,
        "beyond_data": cutoff > data_end,
        **{g: round(max(0.0, at_report[g]), 2) for g in GROUPS},
        "half_gone_after_secs": half_gone,
        "holders": holders,
        "moves": [
            {
                "transaction_id": m.transaction_id,
                "source": m.source,
                "target": m.target,
                "carried": round(m.carried, 2),
                "amount": round(m.amount, 2),
                "secs_after": m.epoch - start,
                "hop": m.hop,
            }
            for m in done[:MAX_MOVES]
        ],
        "total_moves": len(done),
        "timeline": timeline[:MAX_TIMELINE],
        "timeline_truncated": len(timeline) > MAX_TIMELINE,
    }
