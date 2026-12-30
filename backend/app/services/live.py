"""Live detection: feed a dataset through in time order and alert while a ring is still forming.

A run replays one validated transaction table. After a short warm-up, a check runs when either

* ``batch_size`` transfers have arrived since the last check, or
* ``BURST_SIZE`` transfers have arrived within ``BURST_WINDOW_SECS`` (a sudden burst).

Both triggers look only at transfers that have already arrived. Each check runs the normal
analysis (graph, features, model, rings) on everything received so far and nothing else. A ring
that was not alerted on before raises an early warning, which becomes an alert once the ring takes
a known shape (smurfing, loop, shared devices). Each one records the situation when it fired:

* ``held``: money a freeze could still catch. That is what sits in the ring's accounts (arrived
  since the ring's first transfer minus left, never below zero per account) plus what sits in the
  accounts they paid (``held_outside``). Cash withdrawals are not in the data, so money in a
  cash-out account counts as held.
* ``moved``: transfers between the ring's accounts so far.

When the last transfer is in, the scorecard compares each alert with the rings of the complete
analysis, which is hindsight and labelled as such.
"""

from __future__ import annotations

import math
import threading
import uuid
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any, Final

import numpy as np
import pandas as pd

from app.config import Thresholds
from app.services import pipeline
from app.services.ml_scorer import PATTERN_MIXED, MuleModel, Ring
from app.services.session_store import SessionState

MIN_TRANSACTIONS: Final[int] = 150
MAX_TRANSACTIONS: Final[int] = 10_000
WARMUP_TRANSACTIONS: Final[int] = 100
MIN_BATCH: Final[int] = 20
TARGET_CHECKS: Final[int] = 90
BURST_SIZE: Final[int] = 5
BURST_WINDOW_SECS: Final[int] = 300
# A ring belongs to an existing alert when they share at least half of the smaller one's accounts.
MATCH_OVERLAP: Final[float] = 0.5
LOOKBACK_SECS: Final[int] = 3600
MAX_RUNS: Final[int] = 3


class LiveError(ValueError):
    """The dataset cannot be replayed (too small or too large)."""


class StepConflictError(ValueError):
    """The requested check is neither the next one nor the last one done."""


@dataclass(frozen=True, slots=True)
class Snapshot:
    """A ring's money at one moment."""

    accounts: int
    transfers: int
    moved: float
    held: float
    held_outside: float


@dataclass(slots=True)
class Alert:
    alert_id: str
    fired_step: int
    fired_epoch: int
    first_transfer_epoch: int | None
    at_alert: Snapshot
    account_ids: frozenset[str]
    pattern_type: str
    avg_risk: float
    now: Snapshot
    active: bool
    accounts: list[dict[str, Any]]
    transfers: list[dict[str, Any]]
    cycle_paths: list[list[str]]


@dataclass(slots=True)
class LiveRun:
    run_id: str
    session_id: str
    df: pd.DataFrame
    ends: tuple[int, ...]
    batch_size: int
    thresholds: Thresholds
    model: MuleModel | None = None
    step: int = 0
    alerts: list[Alert] = field(default_factory=list)
    last_tick: dict[str, Any] | None = None
    lock: threading.Lock = field(default_factory=threading.Lock)


def check_points(epochs: np.ndarray, batch_size: int, warmup: int) -> tuple[int, ...]:
    """Row counts at which a check runs. Each one depends only on transfers before it."""
    n = len(epochs)
    ends: list[int] = []
    last = 0
    for i in range(min(warmup, n), n + 1):
        waiting = i - last
        burst = (
            waiting >= BURST_SIZE and epochs[i - 1] - epochs[i - BURST_SIZE] <= BURST_WINDOW_SECS
        )
        if i == n or not ends or waiting >= batch_size or burst:
            ends.append(i)
            last = i
    return tuple(ends)


def start_run(session: SessionState, model: MuleModel | None = None) -> LiveRun:
    df = session.df.sort_values("epoch", kind="stable").reset_index(drop=True)
    if len(df) < MIN_TRANSACTIONS:
        raise LiveError(f"Live detection needs at least {MIN_TRANSACTIONS} transactions")
    if len(df) > MAX_TRANSACTIONS:
        raise LiveError(f"Live detection replays at most {MAX_TRANSACTIONS} transactions")
    batch = max(MIN_BATCH, math.ceil(len(df) / TARGET_CHECKS))
    ends = check_points(df["epoch"].to_numpy(dtype=np.int64), batch, WARMUP_TRANSACTIONS)
    return LiveRun(
        run_id=uuid.uuid4().hex,
        session_id=session.session_id,
        df=df,
        ends=ends,
        batch_size=batch,
        thresholds=session.thresholds,
        model=model or session.model,
    )


# --------------------------------------------------------------------------- money


def _inside(df: pd.DataFrame, members: frozenset[str]) -> pd.DataFrame:
    return df[df["sender_id"].isin(members) & df["receiver_id"].isin(members)]


def snapshot(df: pd.DataFrame, members: frozenset[str]) -> tuple[Snapshot, int | None]:
    """Money moved between ``members`` and still in reach, and the first transfer's time.

    Accounts can be linked by a shared device before any money moves between them; the time is
    then None and every amount is zero.
    """
    inside = _inside(df, members)
    if inside.empty:
        return Snapshot(len(members), 0, 0.0, 0.0, 0.0), None
    first = int(inside["epoch"].iloc[0])
    recent = df[df["epoch"] >= first - LOOKBACK_SECS]
    arrived = recent[recent["receiver_id"].isin(members)].groupby("receiver_id")["amount"].sum()
    left = recent[recent["sender_id"].isin(members)].groupby("sender_id")["amount"].sum()
    balance = arrived.sub(left, fill_value=0.0).clip(lower=0.0)
    # One step further: money members sent out of the ring that its recipient has not sent on.
    outside = 0.0
    sent_out = recent[recent["sender_id"].isin(members) & ~recent["receiver_id"].isin(members)]
    sent_out = sent_out[sent_out["epoch"] >= first]
    for account, got in sent_out.groupby("receiver_id"):
        onward = recent[
            (recent["sender_id"] == account) & (recent["epoch"] >= int(got["epoch"].iloc[0]))
        ]
        outside += max(0.0, float(got["amount"].sum()) - float(onward["amount"].sum()))
    moved = round(float(inside["amount"].sum()), 2)
    held = round(float(balance.sum()) + outside, 2)
    return Snapshot(len(members), len(inside), moved, held, round(outside, 2)), first


# --------------------------------------------------------------------------- stepping


def _overlap(a: frozenset[str], b: frozenset[str]) -> float:
    return len(a & b) / min(len(a), len(b)) if a and b else 0.0


def _describe(
    state: SessionState, members: frozenset[str]
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    nodes = state.scored.nodes
    accounts = [
        {
            "id": a,
            "role": str(nodes.loc[a, "role"]),
            "risk_score": float(nodes.loc[a, "risk_score"]),
        }
        for a in sorted(members)
    ]
    inside = _inside(state.patterns.artifacts.transactions, members)
    transfers = [
        {"source": s, "target": r, "amount": float(a), "epoch": int(e)}
        for s, r, a, e in zip(
            inside["sender_id"],
            inside["receiver_id"],
            inside["amount"],
            inside["epoch"],
            strict=True,
        )
    ]
    return accounts, transfers


def _update_alerts(run: LiveRun, state: SessionState, seen: pd.DataFrame) -> None:
    clock = int(seen["epoch"].iloc[-1])
    current: dict[str, list[Ring]] = {}
    for ring in state.scored.rings:
        members = frozenset(ring.account_ids)
        ranked = sorted(
            ((_overlap(members, a.account_ids), i) for i, a in enumerate(run.alerts)),
            key=lambda pair: (-pair[0], pair[1]),
        )
        if ranked and ranked[0][0] >= MATCH_OVERLAP:
            current.setdefault(run.alerts[ranked[0][1]].alert_id, []).append(ring)
            continue
        now, first = snapshot(seen, members)
        accounts, transfers = _describe(state, members)
        alert = Alert(
            alert_id=f"ALERT-{len(run.alerts) + 1}",
            fired_step=run.step,
            fired_epoch=clock,
            first_transfer_epoch=first,
            at_alert=now,
            account_ids=members,
            pattern_type=ring.pattern_type,
            avg_risk=ring.avg_risk_score,
            now=now,
            active=True,
            accounts=accounts,
            transfers=transfers,
            cycle_paths=[list(p) for p in ring.cycle_paths],
        )
        run.alerts.append(alert)
        current[alert.alert_id] = [ring]
    for alert in run.alerts:
        rings = current.get(alert.alert_id)
        alert.active = rings is not None
        if rings is None:  # no longer looks like a ring: keep it on record, stop updating it
            continue
        main = max(rings, key=lambda r: (len(r.account_ids), r.avg_risk_score))
        alert.account_ids = frozenset(a for r in rings for a in r.account_ids)
        alert.pattern_type = main.pattern_type
        alert.avg_risk = main.avg_risk_score
        alert.cycle_paths = [list(p) for r in rings for p in r.cycle_paths]
        alert.now, _ = snapshot(seen, alert.account_ids)
        alert.accounts, alert.transfers = _describe(state, alert.account_ids)


def _scorecard(run: LiveRun, state: SessionState) -> dict[str, Any]:
    """Hindsight: how much of each ring's money had yet to move when its alert fired."""
    rows = []
    matched: set[str] = set()
    for ring in state.scored.rings:
        members = frozenset(ring.account_ids)
        hits = [a for a in run.alerts if _overlap(members, a.account_ids) >= MATCH_OVERLAP]
        matched.update(a.alert_id for a in hits)
        inside = _inside(run.df, members)
        total = float(inside["amount"].sum())
        first = min(hits, key=lambda a: a.fired_step) if hits else None
        # Compare by position, not time: several transfers can share the alert's second.
        after = inside.index >= run.ends[first.fired_step - 1] if first else None
        moved_after = float(inside["amount"][after].sum()) if first else 0.0
        rows.append(
            {
                "ring_id": ring.ring_id,
                "label": ring.label,
                "pattern_type": ring.pattern_type,
                "alert_id": first.alert_id if first else None,
                "transfers_total": len(inside),
                "transfers_before_alert": int((~after).sum()) if first else len(inside),
                "total_volume": round(total, 2),
                "moved_after_alert": round(moved_after, 2),
                "moved_after_pct": round(100.0 * moved_after / total, 1) if total else 0.0,
                "held_at_alert": first.at_alert.held if first else 0.0,
            }
        )
    return {
        "rings": rows,
        "alerts_fired": len(run.alerts),
        "alerts_not_confirmed": sum(a.alert_id not in matched for a in run.alerts),
    }


def _snapshot_out(s: Snapshot) -> dict[str, Any]:
    return {
        "accounts": s.accounts,
        "transfers": s.transfers,
        "moved": s.moved,
        "held": s.held,
        "held_outside": s.held_outside,
    }


def advance(run: LiveRun, step: int) -> dict[str, Any]:
    """Run check number ``step`` (1-based). Asking for the last one again returns it unchanged."""
    with run.lock:
        if run.last_tick is not None and step == run.step:
            return run.last_tick
        if step != run.step + 1 or step > len(run.ends):
            raise StepConflictError(f"Expected check {min(run.step + 1, len(run.ends))}")
        start = run.ends[step - 2] if step > 1 else 0
        end = run.ends[step - 1]
        seen = run.df.iloc[:end]
        state = pipeline.run_analysis(seen, run.thresholds, model=run.model)
        run.step = step
        _update_alerts(run, state, seen)
        nodes = state.scored.nodes
        flagged = set(nodes.index[nodes["risk_tier"] != "LOW"])
        fresh = run.df.iloc[start:end]
        done = step == len(run.ends)
        run.last_tick = {
            "run_id": run.run_id,
            "step": step,
            "steps_total": len(run.ends),
            "processed": end,
            "total_transactions": len(run.df),
            "clock_epoch": int(seen["epoch"].iloc[-1]),
            "done": done,
            "flagged_accounts": len(flagged),
            "new_transfers": [
                {
                    "id": i,
                    "source": s,
                    "target": r,
                    "amount": float(a),
                    "epoch": int(e),
                    "flagged": s in flagged and r in flagged,
                }
                for i, s, r, a, e in zip(
                    fresh["transaction_id"],
                    fresh["sender_id"],
                    fresh["receiver_id"],
                    fresh["amount"],
                    fresh["epoch"],
                    strict=True,
                )
            ],
            "alerts": [
                {
                    "alert_id": a.alert_id,
                    "pattern_type": a.pattern_type,
                    "avg_risk_score": a.avg_risk,
                    "active": a.active,
                    "level": "EARLY_WARNING" if a.pattern_type == PATTERN_MIXED else "ALERT",
                    "fired_step": a.fired_step,
                    "fired_epoch": a.fired_epoch,
                    "first_transfer_epoch": a.first_transfer_epoch,
                    "at_alert": _snapshot_out(a.at_alert),
                    "now": _snapshot_out(a.now),
                    "accounts": a.accounts,
                    "transfers": a.transfers,
                    "cycle_paths": a.cycle_paths,
                }
                for a in run.alerts
            ],
            "scorecard": _scorecard(run, state) if done else None,
        }
        return run.last_tick


class LiveStore:
    """The few most recent live runs; older ones are dropped."""

    def __init__(self, max_size: int = MAX_RUNS) -> None:
        self._max_size = max_size
        self._runs: OrderedDict[str, LiveRun] = OrderedDict()
        self._lock = threading.Lock()

    def put(self, run: LiveRun) -> None:
        with self._lock:
            self._runs[run.run_id] = run
            while len(self._runs) > self._max_size:
                self._runs.popitem(last=False)

    def get(self, run_id: str) -> LiveRun | None:
        with self._lock:
            run = self._runs.get(run_id)
            if run is not None:
                self._runs.move_to_end(run_id)
            return run


__all__ = [
    "Alert",
    "LiveError",
    "LiveRun",
    "LiveStore",
    "Snapshot",
    "StepConflictError",
    "advance",
    "check_points",
    "snapshot",
    "start_run",
]
