"""Scale benchmark: time the full analysis on generated 5k / 10k / 50k-transaction sets.

Usage (from backend/):  .venv/bin/python -m scripts.benchmark_scale [--runs 3]

Writes docs/benchmark.json and frontend/src/generated/benchmark.json. The UI only claims
scalability up to the largest size measured here. Seed 7777 (the benchmark seed).
"""

from __future__ import annotations

import argparse
import io
import json
import os
import platform
import statistics
import time
from datetime import UTC, datetime
from pathlib import Path

from app.config import settings
from app.data.generator import generate_dataset
from app.services.csv_loader import load_transactions
from app.services.ml_scorer import evaluate
from app.services.pipeline import run_analysis, to_result

ROOT = Path(__file__).resolve().parents[2]
SIZES = (5_000, 10_000, 50_000)


def run_once(data: bytes) -> tuple[float, dict[str, float], object, object]:
    start = time.perf_counter()
    loaded = load_transactions(data)
    load_ms = (time.perf_counter() - start) * 1000
    state = run_analysis(loaded.df, warnings=loaded.warnings, load_ms=load_ms)
    result = to_result(state)
    return time.perf_counter() - start, result.summary.stage_timings_ms, state, result


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--runs", type=int, default=3)
    args = parser.parse_args()
    rows = []
    for n in SIZES:
        df, truth = generate_dataset(settings.seeds.benchmark, 0, scale_to=n)
        buf = io.StringIO()
        df.to_csv(buf, index=False)
        data = buf.getvalue().encode("utf-8")
        run_once(data)  # warm-up
        runs = [run_once(data) for _ in range(args.runs)]
        times = [r[0] for r in runs]
        _, stages, state, result = runs[-1]
        metrics = evaluate(state.scored, truth)
        rows.append(
            {
                "transactions": n,
                "accounts": result.summary.total_accounts,
                "csv_mb": round(len(data) / 1e6, 2),
                "median_ms": round(statistics.median(times) * 1000, 1),
                "min_ms": round(min(times) * 1000, 1),
                "max_ms": round(max(times) * 1000, 1),
                "stages_ms": {k: round(v, 1) for k, v in stages.items()},
                "flagged": result.summary.flagged_accounts,
                "rings": result.summary.detected_rings,
                "recall": round(float(metrics["recall"]), 4),
                "fpr": round(float(metrics["fpr"]), 4),
            }
        )
        last = rows[-1]
        print(f"{n:>6} txns  {last['accounts']:>6} accounts  median {last['median_ms']:>8} ms")
    out = {
        "generated_at": datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "seed": settings.seeds.benchmark,
        "runs_per_size": args.runs,
        "machine": (
            f"{platform.processor() or platform.machine()} · {os.cpu_count()} vCPU"
            f" · Python {platform.python_version()}"
        ),
        "max_rows_limit": settings.limits.max_rows,
        "max_measured_transactions": max(r["transactions"] for r in rows),
        "sizes": rows,
    }
    text = json.dumps(out, indent=2) + "\n"
    (ROOT / "docs" / "benchmark.json").write_text(text, encoding="utf-8")
    target = ROOT / "frontend" / "src" / "generated"
    target.mkdir(parents=True, exist_ok=True)
    (target / "benchmark.json").write_text(text, encoding="utf-8")


if __name__ == "__main__":
    main()
