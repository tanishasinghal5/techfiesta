"""Neo4j: the analysed network as a graph database, and four live multi-hop queries on it.

The app does not depend on it. NetworkX computes every score; Neo4j answers ad-hoc questions
across many hops, and the loaded network can be explored further in Neo4j Browser.

One dataset is loaded at a time. Everything written carries the ``MuleTrace`` label, and loading
replaces only nodes with that label, so other data in the same database is left alone.
"""

from __future__ import annotations

import logging
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Final

from neo4j import READ_ACCESS, Driver, GraphDatabase, Query
from neo4j.exceptions import AuthError, ClientError, DriverError, Neo4jError

from app.config import SET_NEO4J_PASSWORD, Settings
from app.services.ml_scorer import TIER_LOW
from app.services.session_store import SessionState

_BATCH: Final[int] = 2_000
_CONNECT_TIMEOUT_S: Final[float] = 2.0
_QUERY_TIMEOUT_S: Final[float] = 15.0
_MAX_ROWS: Final[int] = 50

# The driver logs every notification (such as "constraint already exists") as a warning.
logging.getLogger("neo4j").setLevel(logging.ERROR)


class GraphDbError(RuntimeError):
    """Neo4j is unavailable or a query failed; the message says what to do."""


class UnknownQueryError(KeyError):
    """No query with this id."""


@dataclass(frozen=True, slots=True)
class GraphQuery:
    id: str
    title: str
    question: str
    cypher: str
    columns: tuple[str, ...]


# allReduce stops following a path as soon as one hop comes too early or too late.
_CHAINS = """\
CYPHER 25
MATCH p = (a:MuleTrace WHERE a.tier <> 'LOW')-[t:PAID]->{3,5}(b:MuleTrace WHERE b.role = 'CASH_OUT')
WHERE allReduce(last = -1, x IN t |
        CASE WHEN last = -1 OR 0 <= x.epoch - last <= $hours * 3600 THEN x.epoch ELSE -2 END,
        last <> -2)
  AND size(COLLECT { UNWIND nodes(p) AS n RETURN DISTINCT n.id }) = size(t) + 1
WITH [n IN nodes(p) | n.id] AS path, size(t) AS hops,
     {sent: t[0].amount, arrived: t[-1].amount,
      minutes: (t[-1].epoch - t[0].epoch) / 60} AS trip
ORDER BY trip.arrived DESC, trip.minutes
WITH path, hops, collect(trip)[0] AS best
RETURN path, hops, best.sent AS sent, best.arrived AS arrived, best.minutes AS minutes
ORDER BY hops DESC, arrived DESC, path
LIMIT $limit"""

_LOOPS = """\
CYPHER 25
MATCH p = (a:MuleTrace)-[t:PAID]->{3,6}(a)
WHERE allReduce(last = -1, x IN t |
        CASE WHEN last = -1 OR 0 <= x.epoch - last <= $hours * 3600 THEN x.epoch ELSE -2 END,
        last <> -2)
  AND size(COLLECT { UNWIND nodes(p) AS n RETURN DISTINCT n.id }) = size(t)
WITH [n IN nodes(p) | n.id] AS path, size(t) AS hops,
     {sent: t[0].amount, arrived: t[-1].amount,
      minutes: (t[-1].epoch - t[0].epoch) / 60} AS trip
ORDER BY trip.arrived DESC, trip.minutes
WITH path, hops, collect(trip)[0] AS best
RETURN path, hops, best.sent AS sent, best.arrived AS arrived, best.minutes AS minutes
ORDER BY arrived DESC, hops DESC, path
LIMIT $limit"""

_DEVICES = """\
CYPHER 25
MATCH (a:MuleTrace)-[:SHARES_DEVICE]-(b:MuleTrace), (a)-[x:PAID]->(c:MuleTrace)<-[y:PAID]-(b)
WHERE a.id < b.id AND abs(x.epoch - y.epoch) <= $hours * 3600
WITH a, b, c, collect(DISTINCT x) + collect(DISTINCT y) AS transfers
RETURN [a.id, b.id, c.id] AS path,
       size(transfers) AS transfers,
       reduce(total = 0.0, t IN transfers | total + t.amount) AS paid
ORDER BY paid DESC, path
LIMIT $limit"""

_SPREAD = """\
CYPHER 25
MATCH (a:MuleTrace WHERE a.ring IS NOT NULL)-[t:PAID]->{1,3}(b:MuleTrace WHERE b.tier = 'LOW')
WHERE allReduce(last = -1, x IN t |
        CASE WHEN last = -1 OR 0 <= x.epoch - last <= $hours * 3600 THEN x.epoch ELSE -2 END,
        last <> -2)
WITH b, collect(DISTINCT a.id) AS sources, min(size(t)) AS hops, collect(DISTINCT t[-1]) AS last
RETURN [b.id] AS path,
       size(sources) AS ring_accounts,
       hops,
       reduce(total = 0.0, x IN last | total + x.amount) AS received,
       round(b.risk, 1) AS risk
ORDER BY ring_accounts DESC, received DESC, path
LIMIT $limit"""

QUERIES: Final[dict[str, GraphQuery]] = {
    q.id: q
    for q in (
        GraphQuery(
            "chains",
            "Chains to a cash-out",
            "Which flagged accounts reach a cash-out account in 3 to 5 hops, each hop soon after "
            "the last?",
            _CHAINS,
            ("hops", "sent", "arrived", "minutes"),
        ),
        GraphQuery(
            "loops",
            "Money that comes back",
            "Which accounts get their own money back after 3 to 6 hops?",
            _LOOPS,
            ("hops", "sent", "arrived", "minutes"),
        ),
        GraphQuery(
            "devices",
            "Same device, same payee",
            "Which two accounts share a device or IP and pay the same third account?",
            _DEVICES,
            ("transfers", "paid"),
        ),
        GraphQuery(
            "spread",
            "Unflagged accounts near a ring",
            "Which accounts that are not flagged receive ring money within 3 hops?",
            _SPREAD,
            ("ring_accounts", "hops", "received", "risk"),
        ),
    )
}


def _signature(state: SessionState) -> str:
    """Changes whenever the loaded copy would be out of date (new scores, tiers or verdicts)."""
    t = state.thresholds
    verdicts = ",".join(f"{a}={v}" for a, v in sorted(state.feedback.items()))
    limits = f"{t.risk_threshold}/{t.dwell_threshold_mins}/{t.pass_through_threshold}"
    return f"{state.session_id}|{state.scored.model_version}|{limits}|{verdicts}"


def _account_rows(state: SessionState) -> list[dict[str, Any]]:
    nodes = state.scored.nodes
    return [
        {
            "id": account,
            "risk": float(risk),
            "tier": str(tier),
            "role": str(role),
            "ring": ring,
        }
        for account, risk, tier, role, ring in zip(
            nodes.index,
            nodes["risk_score"],
            nodes["risk_tier"],
            nodes["role"],
            nodes["ring_id"],
            strict=True,
        )
    ]


def _transfer_rows(state: SessionState) -> list[dict[str, Any]]:
    tx = state.patterns.artifacts.transactions
    return [
        {"from": s, "to": r, "id": i, "amount": float(a), "epoch": int(e), "channel": c}
        for s, r, i, a, e, c in zip(
            tx["sender_id"],
            tx["receiver_id"],
            tx["transaction_id"],
            tx["amount"],
            tx["epoch"],
            tx["channel"],
            strict=True,
        )
    ]


class GraphDb:
    """One lazily opened driver, shared by all requests."""

    def __init__(self, cfg: Settings) -> None:
        self._cfg = cfg
        self._driver: Driver | None = None
        self._lock = threading.Lock()  # one load or query at a time: a load replaces the graph

    def _open(self) -> Driver:
        if self._driver is None:
            self._driver = GraphDatabase.driver(
                self._cfg.neo4j_uri,
                auth=(self._cfg.neo4j_user, self._cfg.neo4j_password),
                connection_timeout=_CONNECT_TIMEOUT_S,
                connection_acquisition_timeout=_CONNECT_TIMEOUT_S * 2,
                max_transaction_retry_time=_CONNECT_TIMEOUT_S,
            )
        return self._driver

    def close(self) -> None:
        if self._driver is not None:
            self._driver.close()
            self._driver = None

    def _guard(self, work: Callable[[], Any]) -> Any:
        try:
            return work()
        except AuthError:
            raise GraphDbError(
                "Neo4j refused the password. Set NEO4J_PASSWORD and restart the backend."
            ) from None
        except ClientError as exc:
            if "TransactionTimedOut" in (exc.code or ""):
                raise GraphDbError(
                    f"The query took over {_QUERY_TIMEOUT_S:.0f} seconds. Try a shorter time gap."
                ) from None
            raise GraphDbError(f"Neo4j rejected the query ({exc.code}).") from None
        except (DriverError, Neo4jError, OSError):
            raise GraphDbError("Neo4j is not running on this machine.") from None

    def status(self) -> dict[str, Any]:
        try:
            self._guard(lambda: self._open().verify_connectivity())
        except GraphDbError as exc:
            refused = isinstance(exc.__context__, AuthError)
            return {
                "ready": False,
                "problem": str(exc),
                "fix": SET_NEO4J_PASSWORD if refused else "neo4j start",
            }
        return {"ready": True, "problem": None, "fix": None}

    def _load(self, driver: Driver, state: SessionState, signature: str) -> None:
        with driver.session() as session:
            # Removed first and written last, so an interrupted load is never taken as complete.
            session.run("MATCH (m:MuleTraceLoad) DELETE m").consume()
            session.run(
                "MATCH (n:MuleTrace) CALL (n) { DETACH DELETE n } IN TRANSACTIONS OF 2000 ROWS"
            ).consume()
            session.run(
                "CREATE CONSTRAINT muletrace_id IF NOT EXISTS "
                "FOR (n:MuleTrace) REQUIRE n.id IS UNIQUE"
            ).consume()
            batches = (
                ("UNWIND $rows AS row CREATE (n:Account:MuleTrace) SET n = row", _account_rows),
                (
                    "UNWIND $rows AS row "
                    "MATCH (a:MuleTrace {id: row.from}), (b:MuleTrace {id: row.to}) "
                    "CREATE (a)-[:PAID {id: row.id, amount: row.amount, epoch: row.epoch, "
                    "channel: row.channel}]->(b)",
                    _transfer_rows,
                ),
                (
                    "UNWIND $rows AS row "
                    "MATCH (a:MuleTrace {id: row.from}), (b:MuleTrace {id: row.to}) "
                    "CREATE (a)-[:SHARES_DEVICE {type: row.type}]->(b)",
                    lambda s: [
                        {"from": x.source, "to": x.target, "type": x.shared_type}
                        for x in s.patterns.artifacts.device_links
                    ],
                ),
            )
            for cypher, build in batches:
                rows = build(state)
                for i in range(0, len(rows), _BATCH):
                    session.run(cypher, rows=rows[i : i + _BATCH]).consume()
            session.run("CREATE (:MuleTraceLoad {signature: $s})", s=signature).consume()

    def run(self, state: SessionState, query_id: str, hours: float) -> dict[str, Any]:
        """Load the session's network when the stored copy is not current, then run one query."""
        query = QUERIES.get(query_id)
        if query is None:
            raise UnknownQueryError(query_id)

        def work() -> dict[str, Any]:
            driver = self._open()
            signature = _signature(state)
            start = time.perf_counter()
            with driver.session(default_access_mode=READ_ACCESS) as session:
                found = session.run("MATCH (m:MuleTraceLoad) RETURN m.signature AS s").values()
            fresh = found == [[signature]]
            if not fresh:
                self._load(driver, state, signature)
            load_ms = (time.perf_counter() - start) * 1000.0
            start = time.perf_counter()
            with driver.session(default_access_mode=READ_ACCESS) as session:
                records = session.run(
                    Query(query.cypher, timeout=_QUERY_TIMEOUT_S),  # type: ignore[arg-type]
                    hours=hours,
                    limit=_MAX_ROWS + 1,
                ).data()
            query_ms = (time.perf_counter() - start) * 1000.0
            tiers = state.scored.nodes["risk_tier"]
            return {
                "query_id": query.id,
                "hours": hours,
                "loaded_now": not fresh,
                "load_ms": round(load_ms, 1),
                "query_ms": round(query_ms, 1),
                "columns": list(query.columns),
                "rows": [
                    {
                        "path": [
                            {"account_id": a, "flagged": bool(tiers[a] != TIER_LOW)}
                            for a in r["path"]
                        ],
                        "values": [float(r[c]) for c in query.columns],
                    }
                    for r in records[:_MAX_ROWS]
                ],
                "more": len(records) > _MAX_ROWS,
            }

        with self._lock:
            return self._guard(work)


__all__ = ["QUERIES", "GraphDb", "GraphDbError", "GraphQuery", "UnknownQueryError"]
