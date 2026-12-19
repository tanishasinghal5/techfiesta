"""Step 5.2: AC-2 and AC-3 on the 5,000-transaction benchmark (seed 7777), plus the HTTP path.

Marked slow; run with ``pytest -m slow -v -s`` to see the measured numbers.
"""

from __future__ import annotations

import io
import math
import statistics
import time
from typing import Any

import pandas as pd
import pytest
from fastapi.testclient import TestClient

from app.config import settings
from app.data.generator import generate_dataset
from app.services.csv_loader import load_transactions
from app.services.ml_scorer import evaluate
from app.services.pipeline import run_analysis, to_result

pytestmark = pytest.mark.slow

N_TRANSACTIONS = 5_000
PIPELINE_BUDGET_S = 1.5
INTERACTIVE_BUDGET_S = 0.300
RUNS = 5


@pytest.fixture(scope="module")
def benchmark() -> tuple[bytes, dict[str, Any]]:
    df, truth = generate_dataset(settings.seeds.benchmark, 0, scale_to=N_TRANSACTIONS)
    assert len(df) == N_TRANSACTIONS
    buf = io.StringIO()
    df.to_csv(buf, index=False)
    return buf.getvalue().encode("utf-8"), truth


def _full_pipeline(data: bytes) -> tuple[float, Any, Any]:
    """CSV bytes -> validated AnalysisResult, the same work /api/upload does."""
    start = time.perf_counter()
    loaded = load_transactions(data)
    load_ms = (time.perf_counter() - start) * 1000
    state = run_analysis(loaded.df, warnings=loaded.warnings, load_ms=load_ms)
    result = to_result(state)
    return time.perf_counter() - start, state, result


def test_ac3_ac2_warm_pipeline_on_5000_transactions(
    benchmark: tuple[bytes, dict[str, Any]],
) -> None:
    data, truth = benchmark
    _full_pipeline(data)  # warm-up: model load, imports, caches
    runs = [_full_pipeline(data) for _ in range(RUNS)]
    timings = [r[0] for r in runs]
    median_s = statistics.median(timings)
    _, state, result = runs[-1]

    metrics = evaluate(state.scored, truth)
    stages = result.summary.stage_timings_ms
    print(
        f"\nAC-3 5,000 txns: median {median_s * 1000:.0f} ms over {RUNS} warm runs "
        f"(min {min(timings) * 1000:.0f}, max {max(timings) * 1000:.0f}); "
        f"accounts {result.summary.total_accounts}; stages "
        + ", ".join(f"{k} {v:.0f}" for k, v in stages.items())
    )
    print(
        f"AC-2 5,000 txns: recall {metrics['recall']:.3f}, FPR {metrics['fpr']:.3f}, "
        f"positives {metrics['positives']}, negatives {metrics['negatives']}, "
        f"merchants LOW {metrics['merchants_low']}/5"
    )

    assert median_s <= PIPELINE_BUDGET_S, timings
    assert metrics["recall"] >= 0.90, metrics
    assert metrics["fpr"] <= 0.10, metrics

    # Zero NaN/inf anywhere in the response (the schema also forbids them on construction).
    payload = result.model_dump(mode="json")
    numbers: list[float] = []

    def walk(value: Any) -> None:
        if isinstance(value, dict):
            for v in value.values():
                walk(v)
        elif isinstance(value, list):
            for v in value:
                walk(v)
        elif isinstance(value, float):
            numbers.append(value)

    walk(payload)
    assert numbers
    assert all(math.isfinite(x) for x in numbers)
    features = state.patterns.artifacts.node_features
    assert not features.isna().to_numpy().any()
    assert not pd.isna(state.scored.nodes["risk_score"]).any()


def _timed(call: Any) -> tuple[float, Any]:
    start = time.perf_counter()
    resp = call()
    return time.perf_counter() - start, resp


def test_ac3_http_upload_trail_freeze_feedback(
    client: TestClient, benchmark: tuple[bytes, dict[str, Any]]
) -> None:
    data, _ = benchmark
    upload_s, resp = _timed(
        lambda: client.post("/api/upload", files={"file": ("bench.csv", data, "text/csv")})
    )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    sid = body["session_id"]
    assert body["summary"]["total_transactions"] == N_TRANSACTIONS
    top_ring = max(body["rings"], key=lambda r: r["avg_risk_score"])
    account = top_ring["choke_point_ids"][0]

    calls = {
        "trail": lambda: client.get(f"/api/sessions/{sid}/nodes/{account}/trail?max_depth=5"),
        "simulate-freeze": lambda: client.post(
            f"/api/sessions/{sid}/simulate-freeze", json={"auto_k": 2}
        ),
        "feedback": lambda: client.post(
            f"/api/sessions/{sid}/feedback",
            json={"account_id": account, "verdict": "FALSE_POSITIVE"},
        ),
    }
    measured: dict[str, float] = {}
    for name, call in calls.items():
        elapsed, resp = _timed(call)
        assert resp.status_code == 200, (name, resp.text)
        measured[name] = elapsed
    print(
        f"\nHTTP 5,000 txns: upload {upload_s * 1000:.0f} ms; "
        + ", ".join(f"{k} {v * 1000:.0f} ms" for k, v in measured.items())
    )
    assert upload_s <= PIPELINE_BUDGET_S, upload_s
    for name, elapsed in measured.items():
        assert elapsed <= INTERACTIVE_BUDGET_S, (name, elapsed)

    # The feedback actually took effect.
    fb = resp.json()
    pinned = next(n for n in fb["updated_nodes"] if n["id"] == account)
    assert pinned["analyst_status"] == "FALSE_POSITIVE"
    assert pinned["risk_score"] <= 25
