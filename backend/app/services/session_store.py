"""Bounded, thread-safe LRU store of analysis sessions (Section 2.5: max 5 sessions)."""

from __future__ import annotations

import threading
from collections import OrderedDict
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pandas as pd

from app.config import Thresholds, settings
from app.services.ml_scorer import MuleModel, ScoringResult
from app.services.pattern_detector import PatternResults


@dataclass(slots=True)
class SessionState:
    """Everything needed to re-score, trace, freeze and pin without rebuilding the graph.

    ``patterns.artifacts`` holds the graphs and features; ``iso_norm`` is the analysis's
    Isolation Forest output (None for fewer than 5 accounts), reused on re-score.
    ``feedback`` maps account id -> analyst verdict (used from Step 3.2).
    """

    session_id: str
    df: pd.DataFrame
    patterns: PatternResults
    iso_norm: np.ndarray | None
    scored: ScoringResult
    thresholds: Thresholds
    warnings: tuple[str, ...] = ()
    feedback: dict[str, str] = field(default_factory=dict)
    base_timings_ms: dict[str, float] = field(default_factory=dict)
    # Preset id when the session came from a bundled dataset (enables labelled evaluation).
    source_id: str | None = None
    # The model that scored this session. Re-scores keep using it after another one is activated.
    model: MuleModel | None = None
    # Hash and display name of the dataset: the key under which cases and verdicts are saved.
    dataset: str = ""
    dataset_name: str = ""
    # Data-quality counts from the CSV loader (rows received, kept, dropped by reason).
    quality: dict[str, int] = field(default_factory=dict)
    # Derived objects that depend only on the graph; shared by every re-score of the session.
    cache: dict[str, Any] = field(default_factory=dict)


class SessionStore:
    """OrderedDict LRU guarded by one lock. ``get`` and ``put`` mark a session most recent."""

    def __init__(self, max_size: int | None = None) -> None:
        size = settings.session_lru_size if max_size is None else max_size
        if size < 1:
            raise ValueError(f"max_size must be >= 1, got {size}")
        self._max_size = size
        self._items: OrderedDict[str, SessionState] = OrderedDict()
        self._lock = threading.Lock()

    @property
    def max_size(self) -> int:
        return self._max_size

    def get(self, session_id: str) -> SessionState | None:
        with self._lock:
            state = self._items.get(session_id)
            if state is not None:
                self._items.move_to_end(session_id)
            return state

    def put(self, state: SessionState) -> list[str]:
        """Insert or replace ``state``; return the ids evicted to stay within ``max_size``."""
        evicted: list[str] = []
        with self._lock:
            self._items[state.session_id] = state
            self._items.move_to_end(state.session_id)
            while len(self._items) > self._max_size:
                old_id, _ = self._items.popitem(last=False)
                evicted.append(old_id)
        return evicted

    def delete(self, session_id: str) -> bool:
        with self._lock:
            return self._items.pop(session_id, None) is not None

    def __len__(self) -> int:
        with self._lock:
            return len(self._items)

    def ids(self) -> list[str]:
        """Session ids from least to most recently used."""
        with self._lock:
            return list(self._items)
