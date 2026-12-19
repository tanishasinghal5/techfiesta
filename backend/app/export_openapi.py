"""Write the frozen API contract (OpenAPI schema) to docs/openapi.json (Step 3.2).

Usage: ``python -m app.export_openapi [--out PATH]``. A test fails when the live schema drifts.
"""

from __future__ import annotations

import argparse
import json
from collections.abc import Sequence
from pathlib import Path

from app.main import create_app

DEFAULT_OUT = Path(__file__).resolve().parents[2] / "docs" / "openapi.json"


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Export the MuleTrace AI OpenAPI schema.")
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = parser.parse_args(argv)
    schema = create_app().openapi()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(schema, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(f"Wrote {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
