"""v1.4 tests: Neo4j queries.

The live tests need a server and run only when ``NEO4J_TEST_PASSWORD`` is set, because loading
replaces the MuleTrace network stored in that database::

    NEO4J_TEST_PASSWORD=... pytest tests/test_graph_db.py
"""

from __future__ import annotations

import dataclasses
import itertools
import os
from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient
from neo4j import GraphDatabase

from app.config import Settings, load_settings
from app.main import create_app
from app.services import pipeline
from app.services.graph_db import QUERIES, GraphDb, GraphDbError, UnknownQueryError
from app.services.session_store import SessionState

PASSWORD = os.environ.get("NEO4J_TEST_PASSWORD", "")
live = pytest.mark.skipif(not PASSWORD, reason="needs a Neo4j server and NEO4J_TEST_PASSWORD")


@pytest.fixture(scope="module")
def demo() -> SessionState:
    loaded, _ = pipeline.load_preset("combined_demo")
    return pipeline.run_analysis(loaded.df, source_id="combined_demo")


def test_without_a_server_the_app_still_works(test_settings: Settings) -> None:
    cfg = dataclasses.replace(
        test_settings, neo4j_uri="bolt://127.0.0.1:9", ollama_url="http://127.0.0.1:9"
    )
    with TestClient(create_app(cfg)) as client:
        result = client.post("/api/analyze", json={"preset_id": "preset_smurfing"})
        assert result.status_code == 200
        info = client.get("/api/integrations").json()
        assert not info["graph_db"]["ready"] and info["graph_db"]["fix"] == "neo4j start"
        assert [q["id"] for q in info["graph_queries"]] == list(QUERIES)
        url = f"/api/sessions/{result.json()['session_id']}/graph-query"
        reply = client.post(url, json={"query_id": "chains", "hours": 24.0})
        assert reply.status_code == 503
        assert reply.json()["error"]["code"] == "GRAPH_DB_UNAVAILABLE"
        assert client.post(url, json={"query_id": "nope"}).status_code == 404
        assert client.post(url, json={"query_id": "chains", "hours": 0.0}).status_code == 422


def test_password_never_shows_in_settings() -> None:
    cfg = dataclasses.replace(load_settings(), neo4j_password="hunter2")  # noqa: S106
    assert "hunter2" not in repr(cfg)


@pytest.fixture(scope="module")
def db() -> Iterator[GraphDb]:
    graph_db = GraphDb(dataclasses.replace(load_settings(), neo4j_password=PASSWORD))
    yield graph_db
    graph_db.close()


@live
def test_network_is_copied_once_and_completely(db: GraphDb, demo: SessionState) -> None:
    cfg = load_settings()
    with GraphDatabase.driver(cfg.neo4j_uri, auth=(cfg.neo4j_user, PASSWORD)) as driver:
        driver.execute_query("MATCH (m:MuleTraceLoad) DELETE m")
        driver.execute_query("MERGE (:SomebodyElse {id: 'keep me'})")
        assert db.run(demo, "devices", 24.0)["loaded_now"]
        assert not db.run(demo, "devices", 24.0)["loaded_now"]
        counts = driver.execute_query(
            "MATCH (n:MuleTrace) WITH count(n) AS accounts "
            "MATCH (:MuleTrace)-[t:PAID]->() RETURN accounts, count(t) AS transfers"
        ).records[0]
        assert counts["accounts"] == len(demo.scored.nodes)
        assert counts["transfers"] == len(demo.patterns.artifacts.transactions)
        others = driver.execute_query("MATCH (n:SomebodyElse) DELETE n RETURN count(n) AS n")
        assert others.records[0]["n"] == 1
    state, _ = pipeline.apply_feedback(demo, demo.scored.nodes.index[0], "CONFIRMED_FRAUD")
    assert db.run(state, "devices", 24.0)["loaded_now"]


@live
def test_loops_agree_with_the_ring_the_app_found(db: GraphDb, demo: SessionState) -> None:
    loops = {c for r in demo.scored.rings for c in r.cycle_paths}
    found = db.run(demo, "loops", 1.0)["rows"]
    paths = [tuple(p["account_id"] for p in row["path"]) for row in found]
    assert all(p[0] == p[-1] for p in paths)
    assert {frozenset(p) for p in paths} == {frozenset(c) for c in loops}


@live
def test_chains_are_real_ordered_transfers(db: GraphDb, demo: SessionState) -> None:
    tx = demo.patterns.artifacts.transactions
    pairs = set(zip(tx["sender_id"], tx["receiver_id"], strict=True))
    out = db.run(demo, "chains", 24.0)
    assert out["rows"]
    for row in out["rows"]:
        path = [p["account_id"] for p in row["path"]]
        hops = dict(zip(out["columns"], row["values"], strict=True))["hops"]
        assert len(path) == len(set(path)) == hops + 1
        assert all(step in pairs for step in itertools.pairwise(path))
        assert demo.scored.nodes.loc[path[-1], "role"] == "CASH_OUT"


@live
def test_unknown_query_and_wrong_password(demo: SessionState, db: GraphDb) -> None:
    with pytest.raises(UnknownQueryError):
        db.run(demo, "nope", 24.0)
    cfg = dataclasses.replace(load_settings(), neo4j_password="wrong")  # noqa: S106
    wrong = GraphDb(cfg)
    status = wrong.status()
    assert not status["ready"] and "NEO4J_PASSWORD" in status["fix"]
    with pytest.raises(GraphDbError, match="password"):
        wrong.run(demo, "chains", 24.0)
    wrong.close()
