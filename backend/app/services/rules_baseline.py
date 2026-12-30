"""Rules-only baseline: what a simple transaction-monitoring rule set would flag, with no model.

It exists to be compared against, so it uses the same inputs and the app's own default
thresholds rather than deliberately weak ones. An account is flagged when any rule fires:

* R1 rapid pass-through: average dwell below the dwell threshold and pass-through above the
  pass-through threshold (the same test as the scorer's rule boost).
* R2 shared device or IP with at least two other accounts.
* R3 burst fan-out: pays at least 5 different accounts within 60 minutes.
"""

from __future__ import annotations

from collections import Counter, deque
from typing import Final

import pandas as pd

from app.config import Thresholds, settings
from app.services.pattern_detector import PatternResults

SHARED_CLUSTER_MIN: Final[int] = 3
BURST_RECIPIENTS: Final[int] = 5
BURST_WINDOW_SECS: Final[int] = 3600


def burst_senders(transactions: pd.DataFrame) -> set[str]:
    """Accounts that pay ``BURST_RECIPIENTS`` distinct accounts inside one sliding window."""
    found: set[str] = set()
    ordered = transactions.sort_values("epoch", kind="stable")
    for sender, group in ordered.groupby("sender_id", sort=True):
        window: deque[tuple[int, str]] = deque()
        inside: Counter[str] = Counter()
        for epoch, receiver in zip(
            group["epoch"].tolist(), group["receiver_id"].tolist(), strict=True
        ):
            window.append((epoch, receiver))
            inside[receiver] += 1
            while epoch - window[0][0] > BURST_WINDOW_SECS:
                _, old = window.popleft()
                inside[old] -= 1
                if not inside[old]:
                    del inside[old]
            if len(inside) >= BURST_RECIPIENTS:
                found.add(str(sender))
                break
    return found


def rules_only_flags(patterns: PatternResults, thresholds: Thresholds | None = None) -> set[str]:
    """Accounts flagged by R1, R2 or R3."""
    th = thresholds or settings.thresholds
    f = patterns.artifacts.node_features
    rapid = (f["avg_dwell_mins"] < th.dwell_threshold_mins) & (
        f["pass_through_ratio"] > th.pass_through_threshold
    )
    shared = f["shared_device_cluster"] >= SHARED_CLUSTER_MIN
    return set(f.index[rapid | shared]) | burst_senders(patterns.artifacts.transactions)


__all__ = ["burst_senders", "rules_only_flags"]
