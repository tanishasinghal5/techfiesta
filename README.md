# MuleTrace AI

Finds money-mule **networks**, not single suspicious payments. MuleTrace AI turns a UPI-style
transaction log into a graph, then flags the accounts and paths that show mule activity:
smurfing (fan-out, then fan-in), circular layering, rapid pass-through, and syndicates that share
devices or IP addresses. The analyst sees the whole ring, why each account is flagged, which
accounts to freeze to cut the most money, and a one-click STR-style PDF.
Built for TechFiesta '26, problem statement FT-04.

> **All data in this repository is synthetic.** The accuracy figures below show that the method
> finds the patterns the generator plants. They are not a measure of performance on real UPI or
> bank data.

## Why a graph

A mule moves money it does not own: funds arrive and leave within minutes, to accounts that sit in
a dense cluster of their own. No single transaction looks unusual. The way the accounts connect,
and how fast the money moves through them, gives the ring away. MuleTrace AI scores each account
from 12 graph features. Risk then spreads to the account's neighbours, and Louvain communities
group the flagged accounts into rings.

## Architecture

```
CSV upload / demo preset
        |
        v
[csv_loader]   validate (size, rows, columns, types, formula injection) -> DataFrame
        |
        v
[graph_engine] MultiDiGraph of transfers + device/IP links; 8 base features
        |
        v
[pattern_detector] bounded cycle search, chronological trails, Louvain, 4 pattern features
        |
        v
[ml_scorer]    XGBoost (trained on seeds 101-112) + Isolation Forest + rule boosts
               -> composite risk score, tier, role, TreeSHAP reasons, risk propagation, rings
        |
        v
[freeze_simulator] greedy choke points; flow blocked if those accounts are frozen
        |
        v
[investigate]  account detail, time-consistent multi-hop paths, hop-by-hop taint flow,
               model card + evaluation against generator labels
        |
        v
FastAPI (/api/*) --JSON--> React 18 + Vite investigation workspace (7 pages, below)
```

### The workspace (v1.2 visual design)

| Route | Page | What it answers |
|---|---|---|
| `/` | Hero | What MuleTrace does; banknote engraving with three hidden mule rings that a UV lamp reveals (pointer, tap or keyboard); one primary action (Launch demo) |
| `/login` | Login | Local demo sign-in (no real auth, see limitations) |
| `/app/data` | Data & Trust: **Data Intake** | Pick a preset or upload a CSV, map columns, watch the 5 real pipeline stages with their measured timings, read data-quality notes |
| `/app/data?tab=model` | Data & Trust: **Model & Limits** | Model card, metrics against labels (or "n/a" for uploads), total-gain importances, score histogram, methods and their parameters, measured scale benchmark |
| `/app/command` | Command Center | KPIs, transaction sequence strip, rings with case status, loops, alerts, flagged accounts |
| `/app/explorer` | Network Explorer | Full-height force graph (colour = tier, shape = role, size = score, cyan halo = choke point, dashed violet = shared device/IP), filters, replay, account drawer |
| `/app/trace` | Trace & Taint | Multi-hop paths source → target with Δt and amount kept per hop; risk propagation table; taint flow by hop that reconciles with the KPI |
| `/app/respond` | Response Desk | Freeze simulator (max 5 accounts), residual paths after the freeze, case file with status + notes, STR PDF |

Every page reads its state from the URL (`?ring=`, `?account=`, `?loop=`, `?hl=`, `?tab=`), so a
refresh or a shared link lands on the same view. Dark is the default theme; the light theme is
remembered. Ctrl+K opens a palette over pages, rings and accounts.

### Data flow

1. Intake posts the preset id or the CSV (after client-side header mapping to the canonical
   schema) to `/api/analyze` or `/api/upload`. The API returns the whole `AnalysisResult`
   (summary with `data_quality` and `stage_timings`, nodes with `base_score` and propagated
   `risk_score`, edges, rings, loops, device links) and a session id.
2. The browser store keeps the result and remembers the source in `localStorage`; on refresh it
   re-runs the same source. A newer run always wins over a slower older one.
3. Pages call session-scoped endpoints on demand: `accounts/{id}`, `paths`, `propagation`,
   `evaluation`, `simulate-freeze`, `feedback`, `trail`. If the API evicted the session (LRU of
   5), the store re-runs the analysis once and retries.
4. Thresholds re-score the existing session (no graph rebuild) and a toast reports what changed.
5. The STR PDF is built in the browser from the same result plus the case file (status, notes).

Sessions live in an in-memory LRU of 5 analyses. Nothing is written to disk and no paid service is
used.

## Start it (two commands)

Needs Python 3.11+ and Node 20+. Run each command in its own terminal from the repository root.

```bash
# 1. API on http://localhost:8000 (docs at /docs)
cd backend && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && .venv/bin/uvicorn app.main:app

# 2. Dashboard on http://localhost:5173
cd frontend && npm ci && npm run dev
```

Open the dashboard, choose **Launch demo**, sign in with any name, and run a dataset from Data
Intake. A deep link such as `/app/command?ds=preset_layering_cycle` runs a preset directly. On Windows, use `.venv\Scripts\pip` and
`.venv\Scripts\uvicorn`.

**macOS note:** XGBoost needs the OpenMP runtime. If `import xgboost` fails with a `libomp` error,
run `brew install libomp`, or point `DYLD_LIBRARY_PATH` at the copy that ships with scikit-learn
(`.venv/lib/python3.*/site-packages/sklearn/.dylibs`).

## 3-minute judge demo

Times are cumulative. Every step uses the built-in **Combined** dataset.

| Time | Do this | What to point out |
|---|---|---|
| 0:00 | Hero → **Launch demo** → sign in → Data Intake, **Combined**, **Run analysis** | The 5 real pipeline stages tick off with their measured timings. |
| 0:25 | **Open Command Center** | 32 flagged of 414 accounts, 3 rings, 1 loop, ₹49,27,250 tainted; the sequence strip shows when flagged money moved. |
| 0:45 | Ring B → **Explore** | Smurfing ring on a full-height graph: shape = role, cyan halo = choke point. Press **Play**: money fans out, then back in. |
| 1:15 | Click the top account | Drawer: base vs propagated score, why-flagged chips with SHAP, neighbours with amounts and dwell. |
| 1:35 | **Trace from here** | Time-consistent paths to a cash-out with Δt and % kept per hop; the taint table reconciles with the KPI. |
| 2:05 | Response Desk → **Auto-select choke points** → **Run simulation** | Tainted volume blocked, residual paths left open, isolated accounts. |
| 2:35 | Set case status, add a note, **Generate STR PDF** | Narrative, accounts, loop paths, analyst notes, assumptions and limitations. |
| 2:50 | Data & Trust → **Model & Limits** | Model card, metrics against labels, importances, the measured 5k/10k/50k benchmark. |

Other presets show one pattern each: **Smurfing ring**, **Layering cycle** and
**Shared-device syndicate** (turn on *Reveal shared devices & IPs*).

## Measured results

Measured on the build container: Intel Xeon @ 2.30 GHz, 4 vCPU, Python 3.13. Reproduce with
`cd backend && .venv/bin/pytest -m slow -v -s`.

**Performance (AC-3), 5,000-transaction benchmark, seed 7777, 1,214 accounts**

| Measure | Budget | Measured |
|---|---|---|
| Full pipeline, CSV bytes to validated JSON, median of 5 warm runs | <= 1.5 s | **549 ms** (min 539, max 643) |
| `POST /api/upload` over HTTP | <= 1.5 s | 627 ms |
| `GET .../trail` | <= 300 ms | 5 ms |
| `POST .../simulate-freeze` (auto_k = 2) | <= 300 ms | 6 ms |
| `POST .../feedback` (re-scores the session) | <= 300 ms | 11 ms |
| Graph canvas with noise pruning, browser rAF count | >= 30 FPS | 60 FPS |

Stage timings (ms) for one run: CSV load 27, graph build 45, base features 246, pattern detection
97, ML scoring 107, choke points 3, serialisation 24.

**Detection (AC-2), at the default thresholds**

| Dataset | Illicit | Legitimate | Recall | FPR | Merchants LOW |
|---|---|---|---|---|---|
| Held-out seed 7 | 27 | 414 | 1.000 | 0.000 | 5/5 |
| Held-out seed 8 | 27 | 435 | 1.000 | 0.000 | 5/5 |
| Held-out seed 9 | 27 | 599 | 1.000 | 0.000 | 5/5 |
| combined_demo | 31 | 379 | 1.000 | 0.000 | 5/5 |
| 5,000-txn benchmark (seed 7777) | 31 | 1,183 | 0.968 | 0.000 | 5/5 |

The one miss on the benchmark is a syndicate cash-out account that only receives money (3 inbound
transfers, 0 outbound), so it scores 23.

## CSV schema

Canonical header, in this order (the intake page maps other header names onto it for you,
for example `from` → `sender_id`, `amt` → `amount`):

| Column | Required | Format |
|---|---|---|
| `transaction_id` | yes | unique string; duplicates after the first are dropped and counted |
| `sender_id` | yes | account id (UPI handle or account number) |
| `receiver_id` | yes | account id; rows where sender = receiver are dropped and counted |
| `amount` | yes | positive INR number |
| `timestamp` | yes | ISO 8601 with time zone (`2026-11-03T10:00:00Z`); shown in UTC |
| `device_id` | column required, value may be empty | device fingerprint |
| `ip_hash` | column required, value may be empty | hashed IP |
| `channel` | yes | `UPI`, `IMPS`, `NEFT`, `RTGS` or `WALLET`; unknown values are remapped and counted |

A sample file is served at `/sample_transactions.csv` (the Layering preset, 639 rows). Bad
timestamps or amounts reject the whole file with the row number, rather than guessing.

## Scale benchmark (v1.1)

`cd backend && .venv/bin/python -m scripts.benchmark_scale` runs the full pipeline 3 times per
size on generator seed 7777 and writes `docs/benchmark.json` (also shown on Model & Limits).

| Transactions | Accounts | Median | Min | Max | Recall | FPR |
|---|---|---|---|---|---|---|
| 5,000 | 1,214 | 556 ms | 548 ms | 652 ms | 0.968 | 0.000 |
| 10,000 | 2,465 | 1.24 s | 1.19 s | 1.37 s | 0.968 | 0.000 |
| 50,000 | 12,450 | 12.2 s | 10.0 s | 12.7 s | 0.968 | 0.000 |

At 50,000 rows (the upload cap) 71 % of the time is the base graph features (betweenness);
the 1.5 s budget holds up to about 5,000–10,000 transactions on this 4-vCPU container.

## Verification (Section 9)

`node frontend/e2e/verify.cjs` (from the repo root, with the API on :8000 and `npm run dev` on
:5173) drives the real app in Chromium and writes `docs/verification/report.json` and the
screenshots in `docs/verification/screenshots/`. The latest run: **28/28 checks passed**, 0
console errors. See [docs/verification/REPORT.md](docs/verification/REPORT.md).

## Assumptions and limitations

- **Synthetic data only.** Planted rings transact mostly among themselves, which makes them easy to
  separate. Real mules mix in normal activity; a harder benchmark is future work.
- **Feedback lasts only for the session.** Analyst verdicts re-score the session but do not retrain
  the model, and they are lost when the session ends or the server restarts.
- **Demo sign-in only.** The login page stores a local name in the browser; it is not
  authentication. Case status and notes are kept in this browser's `localStorage` only.
- **No authentication on the API.** This is a prototype; anyone who can reach the API can use it. CORS is
  limited to the configured origins.
- **Free-tier cold start.** A free Render service sleeps when idle, and the first request can take
  30 to 60 seconds. Open `/api/health` before a demo. Sessions are held in memory, so a restart
  drops them; the dashboard then re-runs the last dataset once on its own.
- **Model reproducibility is per platform.** Retraining reproduces the committed model byte for
  byte on the reference Linux build. On macOS one byte differs (floating-point differences between
  platforms); the detection results are the same.
- The STR PDF is for demonstration and is not an official FIU-IND filing. It uses the standard
  PDF fonts, so amounts print as "INR" and characters outside Latin-1 print as "?".
- Upload caps: 10 MB and 50,000 rows (set in `.env`, see `.env.example`).

## Project structure

```
muletrace-ai/
|-- README.md  status.md  render.yaml  vercel.json  .env.example
|-- docs/                 spec (v2.0) and the frozen API contract (openapi.json)
|-- backend/
|   |-- app/
|   |   |-- main.py config.py       app factory, CORS, error envelope; every threshold and seed
|   |   |-- api/routes.py           all endpoints
|   |   |-- models/schemas.py       Pydantic request and response models
|   |   |-- services/               csv_loader, graph_engine, pattern_detector, ml_scorer,
|   |   |                           freeze_simulator, pipeline, session_store
|   |   `-- data/                   generator, train_model, model + model card, presets
|   |-- scripts/benchmark_scale.py  5k / 10k / 50k benchmark -> docs/benchmark.json
|   `-- tests/                      pytest (unit, API, performance and E2E)
`-- frontend/
    `-- src/
        |-- app/                    router (URL state), store (session, thresholds, cases, theme)
        |-- pages/                  Hero, Login, DataTrust, ModelLimits, CommandCenter, Explorer,
        |                           TraceTaint, ResponseDesk
        |-- components/             Shell, NetworkGraph, ReplayBar, AccountDrawer, CommandPalette,
        |                           DotField, SequenceStrip, ui, icons
        |-- lib/                    csv mapping, insights, graph filters, replay engine, contrast,
        |                           formatting
        |-- services/               API client, STR PDF generator
        `-- tests/                  Vitest + Testing Library
```

## Tests

```bash
cd backend
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/pytest -q                 # 195 tests incl. the 2 slow ones, about 30 s
.venv/bin/pytest -m slow -v -s      # only the 5,000-txn benchmark + HTTP E2E, with numbers
.venv/bin/pytest -m "not slow" -q   # skip them
.venv/bin/ruff check . && .venv/bin/ruff format --check .

cd ../frontend
npm run test                        # Vitest (61 tests)
npm run build                       # type check + production build
cd .. && node frontend/e2e/verify.cjs   # Section 9 browser checks (both servers running)
```

Other commands: `python -m app.data.generator --out app/data/presets` regenerates the presets,
`python -m app.data.train_model` retrains the model, and `python -m app.export_openapi` rewrites
`docs/openapi.json` (a test fails if the API drifts from it).

## Deploy for free

**API on Render**
1. Push the repository to GitHub.
2. In Render, choose **New > Blueprint** and pick the repository. `render.yaml` creates a free
   Python web service from `backend/` with the health check at `/api/health`.
3. Set `ALLOWED_ORIGINS` to the dashboard URL from the next part, for example
   `https://muletrace-ai.vercel.app`. A bare `*` is rejected.

**Dashboard on Vercel**
1. Import the repository in Vercel and keep the root directory as the repository root.
   `vercel.json` installs and builds `frontend/` and serves `frontend/dist` with an SPA rewrite.
2. Add the environment variable `VITE_API_BASE_URL` with the Render URL, for example
   `https://muletrace-ai-api.onrender.com`, and deploy.
3. Open the Render `/api/health` URL once to wake the API, then open the dashboard.

## Appendix: traceability matrix

Latest results, 2026-12-19, from a fresh copy of the repository (no `.venv`, `node_modules` or
`dist`): backend **195/195** pytest passed (including the 2 slow tests), frontend **107/107**
Vitest passed, `npm run build` clean (0 TypeScript errors), `ruff check` and `ruff format --check`
clean. `pip-audit` on `backend/requirements.lock` and `npm audit --omit=dev`: 0 known
vulnerabilities. Backend tests are named by requirement ID (`test_fr01_...`); the counts below are
those tests. Frontend tests live in `frontend/src/tests/`.

### Functional requirements

| ID | Requirement | Implemented in | Tests | Result |
|---|---|---|---|---|
| FR-01 | Graph construction, device/IP links, 8 base features | `services/graph_engine.py`, `services/csv_loader.py` | 26 `test_fr01_*` (graph_engine, generator_loader) | Pass |
| FR-02 | Simple cycles 2 to 6 inside SCCs, capped at 100 per SCC | `services/pattern_detector.py` | 8 `test_fr02_*` | Pass |
| FR-03 | Chronological trails, <= 5 hops, 48 h, <= 25 paths | `services/pattern_detector.py`, `api/routes.py` (trail) | 10 `test_fr03_*`; inspector trail tests (components) | Pass |
| FR-04 | Seeded Louvain: community_density and numbered rings | `services/pattern_detector.py`, `services/ml_scorer.py` | 4 `test_fr04_*` | Pass |
| FR-05 | 0-100 score, tier, role, top-3 TreeSHAP reasons | `services/ml_scorer.py`, `data/train_model.py` | 13 `test_fr05_*` | Pass |
| FR-06 | Risk propagation 0.5^d, d = 1..3 | `services/ml_scorer.py` | 3 `test_fr06_*` | Pass |
| FR-07 | Pruned force graph, replay, device/IP overlay, sliders, inspector with trail | `frontend/src/components/*`, `lib/graphFilters.ts`, `lib/replayEngine.ts` | graphFilters (7), replayEngine (8), components (15), App (13) | Pass; browser checks in Steps 4.1-4.4 and 5.3 |
| FR-08 | Freeze 1-5 accounts, % of ring flow blocked; feedback re-scores neighbours | `services/freeze_simulator.py`, `services/pipeline.py`, `FreezeSimulatorBar.tsx`, `lib/feedback.ts` | 20 `test_fr08_*`; components feedback and freeze tests | Pass |
| FR-09 | One-click multi-section STR PDF per ring | `services/strPdfGenerator.ts`, `services/strDownload.ts` | strPdfGenerator (12), App download test | Pass; PDFs opened in Step 5.1 |

### Non-functional requirements

| ID | Requirement | Implemented in | Tests | Result |
|---|---|---|---|---|
| NFR-01 | <= 1.5 s for 5,000 txns; <= 300 ms trail, freeze, feedback; >= 30 FPS | whole pipeline; noise pruning in `lib/graphFilters.ts` | 6 `test_nfr01_*` stage budgets, 2 `test_ac3_*` | Pass: 549 ms; 5 / 6 / 11 ms; 60 FPS (browser rAF count, Step 4.2) |
| NFR-02 | Size/row caps before parsing, strict UTF-8, extra="forbid", formula injection, CORS allow-list, no stack traces, no secrets | `csv_loader.py`, `models/schemas.py`, `main.py`, `config.py` | 13 `test_nfr02_*`, 15 `test_ac6_*` | Pass; secret scan clean |
| NFR-03 | One error envelope; UI recovers from 404; tiny graphs never crash | `main.py`, `App.tsx` (rescore recovery), `session_store.py` | 7 `test_nfr03_*`; App 404 recovery test | Pass |
| NFR-04 | All seeds from `config.py`; same input, same output | `config.py`, generator, scorer | 2 `test_nfr04_*`, 4 `test_ac7_*` | Pass (see AC-7 note) |
| NFR-05 | Contrast >= 4.5:1; risk by colour + size + text; Esc closes drawers; keyboard; reduced motion; >= 1280 px | `lib/contrast.ts`, `lib/motion.ts`, components | contrast (47 checks), motion (2), drawer focus and Escape tests, 1 `test_nfr05_*` | Pass; 1280 px and reduced-motion screenshots in Step 5.3 |
| NFR-06 | Pure services decoupled from FastAPI; type hints; TS strict; ruff; tests named by ID | `services/*` (no FastAPI imports), `tsconfig.json` strict | ruff, `tsc --noEmit` | Pass |
| NFR-07 | Python 3.11+, Node 20+, no paid service, lockfiles | `requirements.lock`, `package-lock.json` | fresh-copy install | Pass (lock matches the installed environment) |

### Acceptance criteria

| ID | Criterion | Evidence | Result |
|---|---|---|---|
| AC-1 | 7 FT-04 capabilities + 4 differentiators end to end on real output | FR-01 to FR-09 above; `test_ac1_*` API contract tests; Step 5.3 browser rehearsal: replay played, device/IP overlay 18 -> 39 links, freeze, STR PDF | Met |
| AC-2 | Recall >= 0.90, FPR <= 0.10 on held-out seeds and combined_demo; 5 merchants LOW | 6 `test_ac2_*`; seeds 7/8/9 and combined_demo recall 1.000, FPR 0.000; 5,000-txn benchmark recall 0.968, FPR 0.000 | Met (synthetic data) |
| AC-3 | <= 1.5 s warm for 5,000 txns; <= 300 ms interactive; >= 30 FPS | 2 `test_ac3_*` (median 549 ms; 5 / 6 / 11 ms); 60 FPS | Met |
| AC-4 | Python + Node only, no paid APIs or keys, free deploy configs | fresh-copy install; `render.yaml`, `vercel.json`; no keys in the repo | Met (configs checked locally; not deployed to real accounts) |
| AC-5 | 100% pass on pytest, vitest, build; ruff clean | fresh-copy run above | Met |
| AC-6 | Malformed, oversized, empty, formula-injection CSVs rejected or neutralised; tiny graphs handled | 15 `test_ac6_*`, `test_nfr02_*`, tiny-upload API test | Met |
| AC-7 | Same input + seeds give identical scores, rings and cycles | 4 `test_ac7_*` (generator byte-identical, retrained model byte-identical on Linux) | Met on the reference Linux build. **Declared gap:** on macOS the retrained model differs by 1 byte (floating point); scores, rings and metrics are unchanged |
| AC-8 | Upload -> ring -> trail -> freeze 2 (>= 75%) -> STR PDF in < 60 s | Step 5.3 rehearsal with `preset_smurfing.csv`: 2 choke points blocked **100.0%** (INR 11,82,539); automated run 0.9 s from upload to PDF | Met. A timed run by a person is still worth doing before judging |
