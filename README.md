# MuleTrace AI

AI-based detection of money-mule accounts and layered transaction networks (TechFiesta '26, problem statement FT-04).

> Work in progress. Built step by step from `docs/MuleTrace_AI_Spec_v2.0.docx`; current progress is in [status.md](status.md).

All sample data is synthetic. Accuracy figures prove the method on planted patterns, not performance on real UPI or bank data.

## Backend quick start

```bash
cd backend
python3 -m venv .venv && source .venv/bin/activate
pip install -r requirements-dev.txt
pytest -q && ruff check .
uvicorn app.main:app --reload   # then open http://localhost:8000/docs
```

Requires Python 3.11+ (Node 20+ for the frontend, added in Phase 4).
