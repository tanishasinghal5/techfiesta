"""Saved cases, analyst verdicts, retrained models and the audit trail, in one SQLite file.

Work is stored per dataset. A dataset is identified by a hash of its transactions, so opening the
same file again (or restarting the server) brings back its cases and verdicts, and a different
file with the same name does not. Ring letters can change with the thresholds or the model, so a
case remembers its accounts and is matched to the ring that shares most of them.

The audit table only grows: triggers reject any update or delete of its rows. It records what was
done and when. The demo sign-in does not verify people, so it cannot prove who did it.
"""

from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final

import pandas as pd

ACTOR_ANALYST: Final[str] = "analyst"
ACTOR_SYSTEM: Final[str] = "system"
# A saved case belongs to a ring when they share at least this much (shared / all accounts).
MIN_MEMBER_OVERLAP: Final[float] = 0.5

_SCHEMA: Final[str] = """
CREATE TABLE IF NOT EXISTS cases (
    case_id INTEGER PRIMARY KEY,
    dataset TEXT NOT NULL,
    dataset_name TEXT NOT NULL,
    source_id TEXT,
    ring_label TEXT NOT NULL,
    pattern_type TEXT NOT NULL,
    account_ids TEXT NOT NULL,
    total_volume REAL NOT NULL,
    status TEXT NOT NULL,
    notes TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cases_by_dataset ON cases (dataset, archived);
CREATE TABLE IF NOT EXISTS verdicts (
    dataset TEXT NOT NULL,
    account_id TEXT NOT NULL,
    dataset_name TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK (verdict IN ('CONFIRMED_FRAUD', 'FALSE_POSITIVE')),
    features TEXT NOT NULL,
    risk_score REAL NOT NULL,
    model_version TEXT NOT NULL,
    grouping TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (dataset, account_id)
);
CREATE TABLE IF NOT EXISTS models (
    run_id INTEGER PRIMARY KEY,
    version TEXT NOT NULL,
    base_version TEXT NOT NULL,
    created_at TEXT NOT NULL,
    promoted INTEGER NOT NULL,
    report TEXT NOT NULL,
    training TEXT NOT NULL,
    card TEXT,
    booster BLOB
);
CREATE TABLE IF NOT EXISTS active_model (
    only_row INTEGER PRIMARY KEY CHECK (only_row = 1),
    run_id INTEGER NOT NULL REFERENCES models (run_id)
);
CREATE TABLE IF NOT EXISTS audit (
    entry_id INTEGER PRIMARY KEY,
    at TEXT NOT NULL,
    actor TEXT NOT NULL,
    action TEXT NOT NULL,
    dataset TEXT,
    case_id INTEGER,
    subject TEXT NOT NULL,
    detail TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
BEGIN SELECT RAISE(ABORT, 'the audit trail is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
BEGIN SELECT RAISE(ABORT, 'the audit trail is append-only'); END;
"""


def dataset_fingerprint(df: pd.DataFrame) -> str:
    """Hash of the validated transactions, independent of the file name."""
    row_hashes = pd.util.hash_pandas_object(df, index=False)
    return hashlib.sha256(row_hashes.to_numpy().tobytes()).hexdigest()[:32]


def _now() -> str:
    return datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")


def _case(row: sqlite3.Row) -> dict[str, Any]:
    out = dict(row)
    out["account_ids"] = json.loads(out["account_ids"])
    del out["archived"]
    return out


class CaseStore:
    """All reads and writes go through one connection and one lock (a single-user prototype)."""

    def __init__(self, path: str) -> None:
        self._path = path
        self._lock = threading.RLock()
        self._conn: sqlite3.Connection | None = None

    @contextmanager
    def _db(self) -> Iterator[sqlite3.Connection]:
        """One transaction: committed on success, rolled back on any error."""
        with self._lock:
            if self._conn is None:
                if self._path != ":memory:":
                    Path(self._path).parent.mkdir(parents=True, exist_ok=True)
                conn = sqlite3.connect(self._path, check_same_thread=False)
                conn.row_factory = sqlite3.Row
                conn.executescript(_SCHEMA)
                self._conn = conn
            with self._conn:
                yield self._conn

    def close(self) -> None:
        with self._lock:
            if self._conn is not None and self._path != ":memory:":
                self._conn.close()
                self._conn = None

    @staticmethod
    def _log(
        db: sqlite3.Connection,
        actor: str,
        action: str,
        subject: str,
        detail: Mapping[str, Any],
        dataset: str | None = None,
        case_id: int | None = None,
    ) -> None:
        db.execute(
            "INSERT INTO audit (at, actor, action, dataset, case_id, subject, detail)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (_now(), actor, action, dataset, case_id, subject, json.dumps(detail)),
        )

    # ----------------------------------------------------------------------- cases

    def match_cases(
        self, dataset: str, rings: Sequence[tuple[str, Sequence[str]]]
    ) -> dict[str, dict[str, Any]]:
        """Open case of each ring, given (ring_id, account_ids): best overlap first, one each."""
        with self._db() as db:
            rows = db.execute(
                "SELECT * FROM cases WHERE dataset = ? AND archived = 0", (dataset,)
            ).fetchall()
        saved = [_case(r) for r in rows]
        pairs: list[tuple[float, str, int]] = []
        for ring_id, members in rings:
            ring = set(members)
            for i, case in enumerate(saved):
                other = set(case["account_ids"])
                overlap = len(ring & other) / max(1, len(ring | other))
                if overlap >= MIN_MEMBER_OVERLAP:
                    pairs.append((-overlap, ring_id, i))
        matched: dict[str, dict[str, Any]] = {}
        used: set[int] = set()
        for _, ring_id, i in sorted(pairs):
            if ring_id not in matched and i not in used:
                matched[ring_id] = saved[i]
                used.add(i)
        return matched

    def save_case(
        self,
        dataset: str,
        dataset_name: str,
        source_id: str | None,
        ring: Mapping[str, Any],
        rings: Sequence[tuple[str, Sequence[str]]],
        status: str | None,
        notes: str | None,
    ) -> dict[str, Any]:
        """Create or update the case of ``ring``; only what changed is written to the audit."""
        with self._db() as db:
            case = self.match_cases(dataset, rings).get(ring["ring_id"])
            now = _now()
            if case is None:
                cur = db.execute(
                    "INSERT INTO cases (dataset, dataset_name, source_id, ring_label,"
                    " pattern_type, account_ids, total_volume, status, notes, created_at,"
                    " updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'NEW', '', ?, ?)",
                    (
                        dataset,
                        dataset_name,
                        source_id,
                        ring["label"],
                        ring["pattern_type"],
                        json.dumps(list(ring["account_ids"])),
                        ring["total_volume"],
                        now,
                        now,
                    ),
                )
                case_id = int(cur.lastrowid or 0)
                self._log(
                    db,
                    ACTOR_ANALYST,
                    "CASE_OPENED",
                    ring["label"],
                    {"accounts": len(ring["account_ids"]), "dataset": dataset_name},
                    dataset,
                    case_id,
                )
                before = {"status": "NEW", "notes": ""}
            else:
                case_id = int(case["case_id"])
                before = case
            for field, value, action in (
                ("status", status, "STATUS_CHANGED"),
                ("notes", notes, "NOTES_CHANGED"),
            ):
                if value is None or value == before[field]:
                    continue
                db.execute(
                    f"UPDATE cases SET {field} = ?, updated_at = ? WHERE case_id = ?",  # noqa: S608
                    (value, now, case_id),
                )
                self._log(
                    db,
                    ACTOR_ANALYST,
                    action,
                    ring["label"],
                    {"from": before[field], "to": value},
                    dataset,
                    case_id,
                )
            row = db.execute("SELECT * FROM cases WHERE case_id = ?", (case_id,)).fetchone()
            return _case(row)

    def list_cases(self) -> list[dict[str, Any]]:
        """Open cases of every dataset, most recently changed first."""
        with self._db() as db:
            rows = db.execute(
                "SELECT * FROM cases WHERE archived = 0 ORDER BY updated_at DESC, case_id DESC"
            ).fetchall()
        return [_case(r) for r in rows]

    def start_fresh(self, dataset: str, dataset_name: str) -> dict[str, int]:
        """Archive the dataset's cases and withdraw its verdicts. The audit trail stays."""
        with self._db() as db:
            cases = db.execute(
                "UPDATE cases SET archived = 1 WHERE dataset = ? AND archived = 0", (dataset,)
            ).rowcount
            verdicts = db.execute("DELETE FROM verdicts WHERE dataset = ?", (dataset,)).rowcount
            counts = {"cases": cases, "verdicts": verdicts}
            self._log(db, ACTOR_ANALYST, "STARTED_FRESH", dataset_name, counts, dataset)
        return counts

    # ----------------------------------------------------------------------- verdicts

    def verdicts_for(self, dataset: str) -> dict[str, str]:
        with self._db() as db:
            rows = db.execute(
                "SELECT account_id, verdict FROM verdicts WHERE dataset = ? ORDER BY account_id",
                (dataset,),
            ).fetchall()
        return {r["account_id"]: r["verdict"] for r in rows}

    def set_verdict(
        self,
        dataset: str,
        dataset_name: str,
        account_id: str,
        verdict: str | None,
        *,
        features: Mapping[str, float],
        risk_score: float,
        model_version: str,
        grouping: str,
    ) -> None:
        """Save a verdict with the evidence it was based on, or withdraw it (``None``)."""
        with self._db() as db:
            old = db.execute(
                "SELECT verdict FROM verdicts WHERE dataset = ? AND account_id = ?",
                (dataset, account_id),
            ).fetchone()
            previous = old["verdict"] if old else None
            if previous == verdict:
                return
            db.execute(
                "DELETE FROM verdicts WHERE dataset = ? AND account_id = ?", (dataset, account_id)
            )
            if verdict is not None:
                db.execute(
                    "INSERT INTO verdicts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                    (
                        dataset,
                        account_id,
                        dataset_name,
                        verdict,
                        json.dumps(dict(features)),
                        risk_score,
                        model_version,
                        grouping,
                        _now(),
                    ),
                )
            self._log(
                db,
                ACTOR_ANALYST,
                "VERDICT_WITHDRAWN" if verdict is None else "VERDICT_GIVEN",
                account_id,
                {
                    "from": previous,
                    "to": verdict,
                    "model_score": round(risk_score, 1),
                    "model": model_version,
                },
                dataset,
            )

    def all_verdicts(self) -> list[dict[str, Any]]:
        """Every saved verdict with its feature snapshot, in a fixed order."""
        with self._db() as db:
            rows = db.execute("SELECT * FROM verdicts ORDER BY dataset, account_id").fetchall()
        return [{**dict(r), "features": json.loads(r["features"])} for r in rows]

    # ----------------------------------------------------------------------- models

    def next_run_id(self) -> int:
        with self._db() as db:
            row = db.execute("SELECT COALESCE(MAX(run_id), 0) + 1 AS n FROM models").fetchone()
        return int(row["n"])

    def add_model_run(
        self,
        run_id: int,
        version: str,
        base_version: str,
        promoted: bool,
        report: Mapping[str, Any],
        training: Sequence[Mapping[str, Any]],
        card: Mapping[str, Any] | None,
        booster: bytes | None,
    ) -> None:
        """Record a retraining and, if it was promoted, make it the active model."""
        with self._db() as db:
            db.execute(
                "INSERT INTO models VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    run_id,
                    version,
                    base_version,
                    _now(),
                    int(promoted),
                    json.dumps(report),
                    json.dumps(list(training)),
                    None if card is None else json.dumps(card),
                    booster,
                ),
            )
            if promoted:
                db.execute("INSERT OR REPLACE INTO active_model VALUES (1, ?)", (run_id,))
            self._log(
                db,
                ACTOR_SYSTEM,
                "MODEL_PROMOTED" if promoted else "MODEL_REJECTED",
                version,
                {"verdicts": len(training), "reason": report["reason"]},
            )

    def active_model(self) -> dict[str, Any] | None:
        with self._db() as db:
            row = db.execute(
                "SELECT m.* FROM models m JOIN active_model a ON a.run_id = m.run_id"
            ).fetchone()
        if row is None:
            return None
        out = dict(row)
        out["card"] = json.loads(out["card"])
        out["training"] = json.loads(out["training"])
        return out

    def use_shipped_model(self, version: str) -> None:
        with self._db() as db:
            if db.execute("DELETE FROM active_model").rowcount:
                self._log(db, ACTOR_ANALYST, "MODEL_REVERTED", version, {})

    def model_runs(self) -> list[dict[str, Any]]:
        with self._db() as db:
            rows = db.execute(
                "SELECT run_id, version, created_at, promoted, report FROM models"
                " ORDER BY run_id DESC"
            ).fetchall()
        return [
            {**dict(r), "promoted": bool(r["promoted"]), "report": json.loads(r["report"])}
            for r in rows
        ]

    # ----------------------------------------------------------------------- audit

    def audit(self, case_id: int | None = None, limit: int = 100) -> list[dict[str, Any]]:
        """Newest entries first, optionally only those of one case."""
        with self._db() as db:
            rows = db.execute(
                "SELECT entry_id, at, actor, action, case_id, subject, detail FROM audit"
                " WHERE :case_id IS NULL OR case_id = :case_id"
                " ORDER BY entry_id DESC LIMIT :limit",
                {"case_id": case_id, "limit": limit},
            ).fetchall()
        return [{**dict(r), "detail": json.loads(r["detail"])} for r in rows]


__all__ = ["CaseStore", "dataset_fingerprint"]
