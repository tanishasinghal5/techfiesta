# Project Status - MuleTrace AI (FT-04)
- **Project:** MuleTrace AI | **Plan version:** 2.0 (`docs/MuleTrace_AI_Spec_v2.0.docx`)
- **End Goal:** Production-ready, zero-cost money-mule & layered-transaction detection platform
  (recall >= 0.90, FPR <= 0.10, <= 1.5 s warm for 5,000 txns).
- **Environment mode:** A (Claude Code in a cloud container; commits pushed to GitHub every step)        **Last updated:** 2026-12-27 17:00 UTC

## Overall Progress
- **Completion:** 100%   |   **Current phase:** Complete (v1.0.0)
- **Acceptance scoreboard (final, evidence in the README traceability matrix):**
  - AC-1 Functional completeness: met (7 capabilities + 4 differentiators, browser rehearsal Step 5.3)
  - AC-2 Detection accuracy: met (held-out 7/8/9 + combined_demo recall 1.000, FPR 0.000, 5/5
    merchants LOW; 5,000-txn benchmark recall 0.968, FPR 0.000; synthetic data caveat below)
  - AC-3 Performance: met (5,000 txns warm median 549 ms; trail/freeze/feedback 5/6/11 ms; 60 FPS)
  - AC-4 Zero-cost independence: met (Python + Node only; render.yaml/vercel.json checked locally)
  - AC-5 Test verification: met (fresh copy: 195/195 pytest, 107/107 vitest, build + ruff clean)
  - AC-6 Robustness & security: met (15 AC-6 + 13 NFR-02 tests; pip-audit/npm audit --omit=dev 0)
  - AC-7 Determinism: met on Linux; declared gap: macOS retrain differs by 1 byte (results equal)
  - AC-8 Analyst flow: met (upload -> ring -> trail -> freeze 2 = 100.0% -> PDF, 0.9 s automated)

## Completed Steps
- [x] Step 1.1 - Monorepo scaffold, pinned deps, ruff/pytest tooling, `app/config.py` (every cap,
  threshold, weight and seed), `app/main.py` (create_app factory, env CORS, timing middleware,
  error envelope, GET /api/health), 12 tests. Commit: `step 1.1: scaffold, config, health`.
- [x] Step 1.2 - `app/data/generator.py` (seeded background UPI traffic, 5 merchants, smurfing,
  layering-cycle and shared-device rings, ground truth, CLI incl. `--benchmark N`),
  `app/services/csv_loader.py` (vectorised validation, 413/422 errors with row numbers),
  4 presets + `ground_truth.json`, 48 new tests. Commit: `step 1.2: generator and csv loader`.
- [x] Step 2.1 - `app/services/graph_engine.py`: `build_graph(df) -> GraphArtifacts` (MultiDiGraph
  keyed by transaction_id, aggregated DiGraph, device/IP links with hashed values, ignored public
  values, time bounds, 8 base features + zeroed pattern columns), 19 new tests.
  Commit: `step 2.1: graph engine and base features`.
- [x] Step 2.2 - `app/services/pattern_detector.py`: bounded cycle search (SCCs, k <= 6, 100 per
  SCC, time-consistency flag, 2-cycle rule), chronological multi-hop trails, seeded Louvain with
  density, decaying max-propagation, single-sweep max_chain_depth, `enrich_node_features`.
  21 new tests. Commit: `step 2.2: pattern detectors`.
- [x] Step 2.3 - `app/data/train_model.py` (randomised corpus, seeds 101-112), committed
  `xgb_mule_model.json` + `model_card.json`, `app/services/ml_scorer.py` (model singleton,
  Isolation Forest, composite score, propagation, tiers, TreeSHAP reasons, rings, roles,
  evaluation), model loaded in the FastAPI lifespan. 23 new tests.
  Commit: `step 2.3: scorer, model, rings`.
- [x] Step 2.4 - `app/services/freeze_simulator.py`: ring flows, severed/starved edges,
  flow_blocked_pct, greedy per-ring choke points (`identify_choke_points` sets is_choke_point and
  top-2 choke_point_ids), `auto_select` for auto_k; ring Louvain resolution fix. 12 new tests.
  Commit: `step 2.4: freeze simulator`.
- [x] Step 2.4 fix - 12th feature `downstream_relay_ratio` and 3 legitimate payroll payers in
  background traffic; presets regenerated; model retrained. 6 new tests.
  Commit: `step 2.4 fix: downstream relay feature and payroll payers`.
- [x] Step 3.1 - `app/models/schemas.py` (strict Pydantic v2 requests/responses, enums, threshold
  ranges, NaN/Inf rejected), `app/services/session_store.py` (thread-safe OrderedDict LRU, 5),
  `app/services/pipeline.py` (run_analysis with stage_timings_ms, rescore without rebuild,
  to_result), `app/api/routes.py` (GET /api/presets, POST /api/analyze, POST /api/upload), router
  + store wired in main.py. 24 new tests. Commit: `step 3.1: schemas, pipeline, core endpoints`.
- [x] Step 3.2 - GET /api/sessions/{sid}/nodes/{aid}/trail, POST .../simulate-freeze (account_ids
  or auto_k), POST .../feedback (pins per 2.4, propagation re-run, ring averages + summary
  refreshed, updated_nodes only); `apply_pin` + pins in `compute_scores`/`score_accounts`; API
  contract frozen to docs/openapi.json (`python -m app.export_openapi`, drift test). 27 new tests.
  Commit: `step 3.2: interactive endpoints, contract freeze`.
- [x] Step 4.1 - frontend/: React 18.3.1 + Vite 5.4.21 + TS 5.9.3 strict + Tailwind 3.4.19, Vitest
  2.1.9 + RTL + jsdom; `src/types/api.ts` aliases generated `openapi.gen.ts` (openapi-typescript
  from docs/openapi.json); `services/apiClient.ts` (request<T>, AbortSignal, ApiError,
  VITE_API_BASE_URL); TopBar (4 presets, CSV upload with .csv/10 MB checks, 4 KPIs in en-IN Rs.),
  TriageSidebar (rings / flagged accounts sorted by risk), App (auto-load combined_demo,
  skeletons, 422 banner top 3, 404 session recovery, empty states). 11 tests.
  Commit: `step 4.1: frontend shell`.
- [x] Step 4.2 - `lib/graphFilters.ts` (noise pruning, edge aggregation, device overlay, ring
  focus, node-identity reuse, amount-weighted arrows), `GraphCanvas.tsx` (react-force-graph-2d
  1.29.4: ResizeObserver, custom node paint with tier badge, gold choke halo, blue selection ring,
  dashed violet device/IP links, Fit to view, tooltips, LOD below zoom 1.6, cooldownTicks 120),
  `NodeInspectorDrawer.tsx` (dialog, focus trap, Esc returns focus, badges, metrics grid,
  Recharts 2.15.4 signed attribution bars, upstream/downstream trail with clickable accounts).
  11 new tests. Commit: `step 4.2: graph canvas and inspector`.
- [x] Step 4.3 - `lib/replayEngine.ts` (pure state machine, injectable clock, 20 s at 1x, 2x/5x,
  scrub, ring-window bounds), `ReplayControls.tsx` (rAF, cancelled on unmount, no autoplay),
  `FreezeSimulatorBar.tsx` (auto top-2 choke points, pick-on-graph mode up to 5 with removable
  chips, aborts in-flight runs, Before 0% / After X%, blocked Rs. en-IN, error state); graph dims
  severed/starved transfers and marks frozen accounts with a snowflake and blue ring. 17 new tests.
  Commit: `step 4.3: replay and freeze bar`.
- [x] Step 4.4 - `ThresholdPanel.tsx` (3 labelled range sliders 40-95 / 1-60 / 0.5-1.0, live
  values, Reset defaults, one request on Apply & Recalculate, keeps selection and filters, 404
  recovery re-applies thresholds), inspector Confirm fraud / Mark false positive / Undo with
  optimistic status, server patch of updated_nodes + summary, client recompute of ring averages,
  rollback + error on failure (`lib/feedback.ts`). 4 new tests. Commit: `step 4.4: thresholds and
  feedback`.
- [x] Step 5.1 - `services/strPdfGenerator.ts` (jsPDF 4.2.1 + jspdf-autotable 5.0.9, lazy-loaded
  via `services/strDownload.ts`): MuleTrace_STR_<RING>_<YYYYMMDD>.pdf with case reference
  MT-<ring>-<yyyymmdd>-<FNV hash>, disclaimer, deterministic narrative, pattern findings, flagged
  accounts with top-3 reasons and analyst status, first 25 chronological internal hops, freeze
  recommendation (or "not simulated"), feedback counts, "Page i of n" footer. Text safety: NFKC,
  control/format characters stripped, non-Latin-1 glyphs -> "?", IDs cut to 32 chars with "...",
  filename sanitised, amounts "INR 1,23,456". Download STR PDF per ring (sidebar) and in the freeze
  bar (includes the freeze result). Accessibility: `lib/contrast.ts` + test over every text and
  filled-control pair from the real theme tokens (and a source scan so no unverified text colour
  is used), focus-visible rings everywhere plus a global :focus-visible outline, skip link to the
  investigation area, "avg risk" text label on ring scores, H/M letters named in the legend.
  61 new tests. Commit: `step 5.1: str pdf and accessibility`.
- [x] Step 5.2 - `backend/tests/test_performance_e2e.py` (slow): 5,000-txn benchmark seed 7777,
  median of 5 warm runs, recall/FPR, zero NaN, then upload -> trail -> simulate-freeze -> feedback
  over HTTP with per-call budgets. `render.yaml`, `vercel.json`, `.env.example` (VITE_API_BASE_URL),
  full README (architecture, two-command start, 3-minute demo, measured tables, limitations,
  structure, tests, deploy). Fixes found by the demo run: drawer keeps keyboard focus after a
  verdict (Escape stopped working before), inline favicon (the only console error was a
  /favicon.ico 404). Commit: `step 5.2: benchmark, deploy configs, readme`.
- [x] Step 5.3 - README appendix traceability matrix (every FR, NFR and AC -> files, tests, result);
  fresh-copy verification; hygiene (pip-audit, npm audit --omit=dev, unused orjson removed, lock
  re-verified); gap fixed: prefers-reduced-motion (skeletons motion-safe, graph laid out before
  first paint, instant zoom-to-fit; `lib/motion.ts` + 2 tests); API test names relabelled to the
  spec's IDs (upload/contract -> ac1, LRU -> nfr03, freeze -> fr08, loops KPI -> fr02).
  Commit: `step 5.3: final audit`. Tag `v1.0.0` created locally on 7b137db, but this environment
  cannot push tags to GitHub (proxy refuses tag writes); create it from GitHub Releases on main.

## Current Step
- **Project complete (v1.0.0).** Optional follow-ups are listed under Next Step.

## Test Results (latest full run)
- **Backend:** 195/195 passed incl. 2 slow, ruff clean (check + format)   **Frontend:** 107/107 Vitest passed, build clean
- **Commands & evidence (Step 5.3, fresh copy in /tmp without .venv/node_modules/dist):** Python
  3.13.18, Node 22.23.5, npm 10.9.9; `pip install -r requirements.txt -r requirements-dev.txt`
  (5.6 s), `pytest -q` -> 195 passed in 29.9 s, `ruff check` + `ruff format --check` clean;
  `npm ci` (346 packages), `npm run test` -> 107 passed, `npm run build` clean. `pip-audit -r
  requirements.lock` -> no known vulnerabilities; `npm audit --omit=dev` -> 0. Rehearsal
  (Playwright, dev servers): upload preset_smurfing.csv -> Ring A -> trail in the inspector ->
  auto-select 2 choke points -> 100.0% blocked (INR 11,82,539, 13 severed / 11 starved) -> STR
  PDF: 0.92 s; shared-device preset overlay 18 -> 39 links; replay plays; reduced-motion context
  at 1280 px renders the laid-out graph; 0 console errors or warnings.
- **Commands & evidence (Step 5.2):** `pytest -v` -> 195 passed in 31 s; `pytest -m slow -s` (x3):
  5,000 txns / 1,214 accounts, warm median 545 / 549 / 577 ms (budget 1,500), stages csv_load 27,
  graph_build 45, base_features 246, pattern_detection 97, ml_scoring 107, choke_points 3,
  serialisation 24 ms; recall 0.968 (30/31; the miss is syndicate cash-out oviya.dada646, inbound
  only, score 23), FPR 0.000, merchants LOW 5/5, no NaN/inf; HTTP upload 627-699 ms, trail 5 ms,
  freeze 6 ms, feedback 11-12 ms (budget 300). `npx vitest run` -> 105 passed; `npm run build`
  clean. Deploy simulation: fresh venv with only requirements.txt + the render.yaml start command
  on :8001 with ALLOWED_ORIGINS=http://localhost:4173, frontend built with VITE_API_BASE_URL and
  served by `vite preview` (deep link -> 200, CORS header correct). Playwright judge demo on that
  build (load, Ring B, replay, inspector, false positive, auto freeze, STR PDF): 5.7 s automated,
  0 console errors or warnings, 0 failed requests. render.yaml parses (PyYAML), vercel.json is
  valid JSON. Secret scan of tracked files: none; .gitignore covers .venv, node_modules, dist.
- **Commands & evidence (Step 5.1):** `npx vitest run` -> 104 passed (strPdfGenerator 12, contrast
  47, App 13, components, replay, filters); `npm run build` -> 0 TS errors, main chunk 785 kB, PDF
  chunk 429 kB loaded on demand; backend `pytest -q` -> 193 passed; `npm audit`: jspdf 4.2.1 +
  autotable 5.0.9 add 0 advisories. Playwright on combined_demo: downloaded PDFs for Rings A, B, C
  (2, 3, 2 pages) plus a freeze-bar PDF for Ring A after auto freeze (68.4 % of the ring's flow,
  INR 1,78,475 of INR 2,61,087, stated in section 5). pdftotext: 0 rupee glyphs, every page has
  "Page i of n", all text inside x 39.7-555.9 pt on a 595.3 pt page (14 mm margins), so nothing
  is clipped. First Tab lands on "Skip to investigation"; Enter moves focus to #investigation.
- **Commands & evidence (Step 4.4):** `npx vitest run` -> 43 passed; `npm run build` -> 0 TS
  errors; backend `pytest -q` -> 193 passed. Playwright on preset_smurfing: 15 ArrowRight presses
  on the risk slider sent 0 requests, Apply sent exactly 1. False positive on a mule: 100 HIGH ->
  25 LOW, flagged 15 -> 14; Undo -> 100 HIGH. False positive on the originator lowered its mule
  george.rai435 from 100 to 89 (propagation removed); Undo restored 100 and 15 flagged. Confirm
  on a LOW account (HTTP, same preset): 14.1 -> 95.0, its LOW neighbour's propagated risk 0 ->
  47.5 (score 25.2 -> 37.1); Undo restored 25.2. No console errors.
- **Commands & evidence (Step 4.3):** `npx vitest run` -> 39 passed (replayEngine 11 with a fake
  clock, components 10, graphFilters 7, App 11); `npm run build` -> 0 TS errors; backend
  `pytest -q` -> 193 passed. Playwright on preset_smurfing: selecting Ring A snaps the replay to
  the ring window (~03:34 to 03:40 UTC on 7 Nov), 5x plays to the end and stops; auto-select picks
  the 2 choke points and the server reports After 100.0%, Rs. 11,82,539 of 11,82,539 blocked,
  13 severed + 11 starved transfers dimmed, snowflakes on the frozen accounts. No console errors.
- **Commands & evidence (Step 4.2):** `npx vitest run` -> 22 passed (graphFilters 7, components 4,
  App 11); `npm run build` -> 0 TS errors (766 kB JS, 234 kB gzip; Vite warns >500 kB, see
  limitations); backend `pytest -q` -> 193 passed. Playwright on real servers: combined_demo shows
  45 accounts / 57 links after pruning; preset_shared_device overlay adds 21 dashed violet links
  (18 -> 39); inspector opens from the sidebar with reasons, metrics and 9 upstream trails; Esc
  closes. 5,000-txn benchmark upload with pruning on: 40 accounts / 69 links, 60 FPS while the
  simulation runs, while panning and idle (headless Chromium rAF count, not DevTools).
- **Commands & evidence (Step 4.1):** `npx vitest run` -> 11 passed; `npm run build` (tsc strict
  + vite) -> 0 errors, 156.9 kB JS (50.8 kB gzip); backend `pytest -q` -> 192 passed (regression).
  Playwright against both real servers (uvicorn :8000 + vite :5173 proxy): all 4 presets switch
  (flagged 15/9/7/32, rings 1/1/1/3), preset_smurfing.csv upload analysed, a broken CSV (4 bad
  amounts) shows the banner with 3 problems + "and 1 more". No `any` in app code.
- **Commands & evidence (Step 3.2):** `pytest -q` -> `192 passed in 23.47s`; routes.py 99%,
  schemas.py 100%, freeze_simulator.py 100%, pipeline.py 95%; ruff clean. Warm medians on
  combined_demo (5 runs): trail 2.2 ms, freeze 2.7 ms, freeze auto_k=3 4.0 ms, feedback 5.9 ms
  (gate < 250 ms). Smurfing choke points block 100 % of Ring B. Feedback: CONFIRMED on a LOW
  account -> 95.0, 57 nodes updated (downstream propagation 0 -> 11.9); opposite verdict restores
  every score exactly.
- **Commands & evidence (Step 3.1):** `pytest -q` -> `165 passed in 16.22s`; coverage routes.py
  100%, schemas.py 100%, pipeline.py 95%, session_store.py 98%, total 97%. ruff clean.
  5,000-txn upload over HTTP (TestClient, warm, median of 5): 573 ms wall, processing_time_ms 555
  (csv_load 28, graph_build 39, base_features 254, pattern_detection 96, ml_scoring 110,
  choke_points 3, serialisation 24); response 2.3 MB. Re-score with session_id: 64 ms.
  combined_demo analyze: 3 rings (syndicate, smurfing, layering), 32 flagged, ~300-350 ms.
  uvicorn run: /docs 200, OpenAPI lists the 4 endpoints and all schemas.
- **Commands & evidence (Step 2.4 fix):** `pytest -q` -> `141 passed in 15.07s`; coverage 97%
  total (graph_engine 97%, ml_scorer 97%, freeze_simulator 100%). Retraining reproduces the
  committed model byte-for-byte. Validation (seeds 20-29 + 4 presets, run before held-out): min
  recall 1.0, max FPR 0.005, merchants and payers all LOW. Held-out (run once): seed 7 recall 1.000
  FPR 0.000; seed 8 1.000/0.000; seed 9 0.963/0.000; combined_demo 1.000/0.003; 5/5 merchants LOW
  everywhere; role accuracy 1.0. All 4 presets: 5 merchants + 3 payers LOW. 5,000 txns: build
  288 ms, featurise+score 504 ms (warm medians). combined_demo build 161 ms. Freeze gates unchanged
  (full freeze suite green).
- **Commands & evidence (Step 2.4):** `pytest -q` -> `135 passed in 14.05s` (green twice);
  freeze_simulator.py 100% statement+branch coverage. Freeze call warm median 0.08-0.25 ms on the
  presets (gate < 100 ms). Greedy top-2 per ring: combined_demo syndicate 72.9 %, smurfing 100 %,
  layering 100 %; preset_smurfing 100 %; preset_layering_cycle 100 %; preset_shared_device
  syndicate 66.9 %. Starved edges verified against an independent networkx reachability check on
  30 random freezes; monotonicity checked on 40 random 5-account sequences.
- **Commands & evidence (Step 2.3):** `python -m app.data.train_model` (6.6 s) -> training corpus
  5,171 accounts (342 positive); re-training gives a byte-identical model and card. `pytest -q` ->
  `123 passed in 13.79s` (green twice); ml_scorer.py 97% statement+branch coverage. Scoring 2,587
  accounts (10,500 txns) warm median of 5 = 138 ms (gate <= 250 ms). TreeSHAP additivity holds
  (sum of contributions = margin, rtol 1e-5).
- **Commands & evidence (Step 2.2):** `pytest -q` -> `100 passed in 8.50s` (3 runs green);
  pattern_detector.py 97% statement+branch coverage. Dense 50-node clique: capped at 100 cycles,
  < 200 ms (gate). enrich_node_features warm median of 5: combined_demo 39 ms, 5,000-txn benchmark
  140 ms (stage budget 300 ms). Worst single trail query on combined_demo: 0.7 ms.
  Cycle search replaced `nx.simple_cycles` (1.8 s on the benchmark's 1,108-account SCC) with a
  pruned bounded search (20 ms); identical output to networkx on 45 random graphs in tests/checks.
- **Commands & evidence (Step 2.1):** `pytest -q` -> `79 passed in 6.59s` (3 consecutive runs green);
  graph_engine.py 98% statement+branch coverage. combined_demo (1,790 rows, 410 accounts)
  `build_graph` warm median of 5 = 229 ms (gate < 400 ms). 5,000-txn benchmark (1,214 accounts):
  build 415 ms, of which sampled betweenness 301 ms, multi 24, agg 14, links 10, pagerank 4, dwell 1.
- **Commands & evidence (Step 1.2):** `pytest -q --cov=app --cov-branch` -> `60 passed in 4.88s`;
  csv_loader.py 100% statement + branch coverage (gate >= 90%), generator.py 96%, total 97%.
  Loader warm timing (median of 5): 50,000 rows / 6.4 MB = 448 ms (gate < 1 s); combined_demo 12.6 ms.
  `python -m app.data.generator --out app/data/presets` -> combined_demo 1,790, preset_smurfing 654,
  preset_layering_cycle 639, preset_shared_device 657 rows; `--benchmark 5000` -> 5,000 rows.
- **Commands & evidence (Step 1.1):** `cd backend && pytest -q --cov=app` -> `12 passed in 0.14s`, coverage 99%;
  `ruff check .` -> `All checks passed!`; `ruff format --check .` -> `10 files already formatted`;
  `uvicorn app.main:app` smoke test -> `/docs` 200, `/openapi.json` 200, `/api/health` `{"status":"ok",...}`.
- **Metrics (held-out, model mule-xgb-1.0.0):**
  | Dataset | Positives | Negatives | Recall | FPR | Precision | AUC | Merchants LOW | Role acc. |
  |---|---|---|---|---|---|---|---|---|
  | seed 7 | 27 | 414 | 1.000 | 0.000 | 1.000 | 1.000 | 5/5 | 1.000 |
  | seed 8 | 27 | 435 | 1.000 | 0.000 | 1.000 | 1.000 | 5/5 | 1.000 |
  | seed 9 | 27 | 599 | 1.000 | 0.000 | 1.000 | 1.000 | 5/5 | 1.000 |
  | combined_demo | 31 | 379 | 1.000 | 0.000 | 1.000 | 1.000 | 5/5 | 1.000 |
  Score margins: lowest illicit score 85.4 (seed 8); highest legitimate score 30.0 (MEDIUM starts at 40).

## Manual Checks (user)
- [x] Step 5.3 - Time the README demo against AC-8 and walk the 4 differentiators - pass (Claude, automated 0.92 s; a timed run by a person before judging is still recommended)
- [x] Step 5.2 - Click through the demo with the console open: zero console errors - pass (Claude, Playwright on the production build; after adding the favicon). Optional real deploy + cold-start check - not done (needs your Render/Vercel accounts)
- [x] Step 5.1 - Download a PDF per ring; tables fit the page, amounts read correctly, page numbers - pass (Claude, Playwright + pdftotext/pdftoppm; PDFs and page images in muletrace/step-5.1)
- [x] Step 4.4 - FP drops a score; confirm raises a downstream neighbour; Undo restores - pass (Claude: FP + Undo in the browser; confirm-raises-neighbour over HTTP because LOW accounts are only reachable by clicking the canvas, which can't be automated reliably; screenshot in muletrace/step-4.4)
- [x] Step 4.3 - preset_smurfing replay unfolds fan-out then fan-in; auto freeze >= 75% with dimmed edges - pass (Claude, Playwright: 100.0%; screenshots in muletrace/step-4.3)
- [x] Step 4.2 - shared-device overlay shows dashed violet links; 5k benchmark >= 30 FPS with pruning - pass (Claude, Playwright rAF count 60 FPS; screenshots in muletrace/step-4.2). A DevTools Performance check on your own machine is still optional.
- [x] Step 4.1 - Both servers; 4 presets; upload preset_smurfing.csv; broken CSV banner - pass (run by Claude with Playwright, 2026-12-19; screenshots in project files muletrace/step-4.1)
- [ ] Step 3.2 - Swagger walkthrough: analyze -> trail -> freeze -> feedback - pending (Claude ran the same calls over HTTP)
- [ ] Step 3.1 - Swagger UI: run /api/presets, then /api/analyze with combined_demo, glance at the JSON - pending
- [ ] Step 1.2 (optional) - Open combined_demo.csv in a spreadsheet; does it look like UPI traffic? - pending
- [x] Step 1.1 - Run `uvicorn app.main:app --reload` and confirm http://localhost:8000/docs loads - pass
  (2026-12-18, user on macOS, Python 3.14.7: 12/12 tests passed, /api/health "ok", /docs viewed in browser)

## Decisions & Deviations
- 2026-12-19 Step 5.3 - Removed `orjson` from requirements (unused since Step 3.1 chose Pydantic
  response models). `scipy` stays: NetworkX pagerank needs it. Renamed (not changed) API tests
  whose IDs came from an older numbering; logic and assertions are untouched.
- 2026-12-19 Step 5.3 - Reduced motion was the one traceability gap (NFR-05); fixed with the
  smallest change. Replay playback stays user-started animation and is not suppressed.
- 2026-12-19 Step 5.2 - Benchmark recall is 0.968, not 1.000: one inbound-only syndicate cash-out
  account is missed. Gate (>= 0.90) met; not tuned further (R9/R10), reported in the README.
- 2026-12-19 Step 5.2 - `vercel.json` sits at the repository root (Section 2.8) and builds
  `frontend/` with `cd frontend && ...`, so Vercel's root directory stays the repo root.
  `render.yaml` sets PYTHON_VERSION 3.13 (the tested version) and `rootDir: backend`.
- 2026-12-19 Step 5.2 - The slow tests are not deselected by default, so plain `pytest` runs all
  195 (about 30 s); `-m "not slow"` skips them.
- 2026-12-19 Step 5.1 - jsPDF 4.2.1 + jspdf-autotable 5.0.9 instead of the 2.x/3.x majors named in
  Section 2.7: `npm audit` on jspdf 2.5.2 reports a high-severity dompurify XSS chain (fixed only
  from jspdf 4.2.1); the 4.x/5.x pair audits clean. Same API for what we use.
- 2026-12-19 Step 5.1 - Report details chosen where the spec is silent: hops are transfers between
  ring members, oldest first; dwell and pass-through in findings are medians (one long-holding
  originator made the mean read 2,018 min for Ring B); the report date is the browser's local date.
- 2026-12-19 Step 5.1 - Contrast fixes found by the new test: slate-500 text (3.7:1) -> slate-400,
  blue-500/red-500 hover fills -> blue-700/red-700, the False positive button -> emerald-700
  (risk.mitigated with white text is 3.8:1; the token itself is unchanged for the graph), and the
  MEDIUM inspector badge uses dark text (white on risk.medium is 3.2:1).
- 2026-12-19 Step 4.4 - Undo posts the opposite verdict (the server removes the pin, Step 3.2
  semantics); a pinned account shows only Undo, so changing confirmed -> false positive is Undo
  then Mark false positive. The optimistic update changes only the analyst status; scores come
  from the server response. Ring averages are recomputed on the client from member scores
  because FeedbackResponse carries nodes and summary only (same formula as the server).
- 2026-12-19 Step 4.3 - Replay keeps every account on screen and reveals transaction links from
  their first transfer (link-level, since parallel transfers are aggregated); "Reset" returns to
  "All time". Clicking nodes toggles freeze picks only while "Pick on graph" is on, otherwise it
  opens the inspector. With no ring selected, auto-select uses the highest-risk ring. The replay
  never autoplays, which also satisfies prefers-reduced-motion.
- 2026-12-19 Step 4.2 - Parallel transfers between the same pair are drawn as one link (amounts
  summed) to keep the canvas light; the inspector trail still lists individual transactions.
  The layout auto-fits once per analysis (not after every toggle) so filters do not jump the
  view. Selecting a ring in the sidebar dims accounts outside it (click again to clear). The
  inspector replaces the Step 4.1 ring detail panel; a one-line ring focus summary remains.
- 2026-12-19 Loops fix (user-approved "fix loops") - `summary.detected_cycles` now counts only
  loops of 3+ accounts that are all flagged (was: every detected loop, ~98 per preset from benign
  background traffic). combined_demo 1, layering 1, smurfing 0, shared-device 0. Same field and
  type, so docs/openapi.json is unchanged; KPI hint reads "loops of flagged accounts".
- 2026-12-19 Step 4.1 - Frontend pins: react/react-dom 18.3.1, vite 5.4.21 (spec: Vite 5, so
  @vitejs/plugin-react 4.7.0 and vitest 2.1.9, the last lines supporting Vite 5), typescript 5.9.3,
  tailwindcss 3.4.19, postcss 8.5.35, autoprefixer 10.7.1, jsdom 25.0.1, @testing-library/react
  16.3.3, dom 10.4.2, user-event 14.6.15, jest-dom 6.9.1 (6.10.0 is a deprecated breaking
  release), openapi-typescript 7.13.0. No ESLint (not in the spec stack; tsc strict is the gate).
- 2026-12-19 Step 4.1 - combined_demo auto-loads on every page load (server sessions are
  ephemeral, so "first visit" = each fresh load). A "Refresh scores" button re-scores the session
  and is where the 404 recovery path is exercised (Step 4.3 threshold Apply will reuse it).
- 2026-12-19 Step 3.2 - API CONTRACT FROZEN: docs/openapi.json (export with
  `python -m app.export_openapi`). `test_contract_openapi_matches_frozen_docs` fails on any drift;
  later steps may only add optional fields, and any change must be re-exported and logged here.
- 2026-12-19 Step 3.2 - Feedback semantics: a verdict on an unpinned account pins it; the same
  verdict again is a no-op; the opposite verdict removes the pin and restores the model score
  ("reversible by posting the opposite verdict"). A pinned account's pre-score is pinned before
  seeding (confirmed seeds its neighbours; false positive stops seeding) and its final score is
  pinned after propagation. Pins persist across threshold re-scores. Ring membership, roles,
  reasons and choke points are not recomputed on feedback; ring averages and summary counts are.
- 2026-12-19 Step 3.2 - Trail response items: {accounts, transaction_ids, epochs, amounts, depth,
  volume}. auto_k with no rings returns an empty 200 result. Freeze percentages are clamped to
  [0, 100] (float rounding gave 100.00000000000001, caught by response validation). Unknown
  accounts return 404 ACCOUNT_NOT_FOUND with details [{account_id}]. `verdict` is validated in
  lax mode (strict mode rejects the JSON string form of an enum).
- 2026-12-19 Step 3.1 - Responses are sent as `Response(model.model_dump_json())` (Pydantic's Rust
  serialiser) instead of ORJSONResponse, which is deprecated in FastAPI 0.168. Response models set
  `allow_inf_nan=False`, so NaN/Inf fail validation instead of reaching JSON.
- 2026-12-19 Step 3.1 - Contract details the spec leaves open: `edge_type` = CYCLE (edge on a ring's
  cycle path), RING (both ends in the same ring), else TRANSFER. `is_suspicious` = both endpoints
  flagged (the 2.4 choke-point definition). `total_tainted_volume` = sum of suspicious edge
  amounts. `detected_cycles` = all detected cycles with k >= 3 (background traffic contributes;
  98 on combined_demo). `metrics` adds optional `downstream_relay_ratio` (12th feature).
- 2026-12-19 Step 3.1 - Omitted threshold fields keep the session's current value on re-score
  (defaults for a new analysis). Re-score updates the same session id. Upload thresholds are
  optional multipart form fields. Preset CSVs are validated once and cached, so `csv_load` is ~0 ms
  for repeat preset runs. stage_timings_ms splits build_graph into graph_build and base_features
  via an optional `timings` argument; a re-score reports only ml_scoring, choke_points and
  serialisation. Handlers are sync so the CPU-bound pipeline runs in the thread pool.
- 2026-12-19 Step 2.4 fix - SPEC DEVIATION (user-approved): feature vector is 12, not 11. New
  `downstream_relay_ratio` = amount-weighted share of an account's outbound money whose receiver
  sends money on within `relay_window_mins` (60, config) at/after that transfer. Smurfing
  originators ~1.0, payroll payers ~0. Feature order in config.py; model card records it.
- 2026-12-19 Step 2.4 fix - Generator adds 3 legitimate payroll payers per dataset (no inflow,
  6-15 NEFT transfers of 15k-60k INR within 120 min; pattern LEGITIMATE_PAYER, role NORMAL). Their
  rows come out of the background budget, so preset row counts are unchanged.
- 2026-12-19 Step 2.4 fix - Training-only: odd training seeds use 300-800 background rows so the
  model sees small graphs (held-out generation unchanged). Candidates were checked on validation
  seeds 20-29 and the presets first; held-out seeds 7/8/9 were evaluated once on the final model.
- 2026-12-19 Step 2.4 - Ring Louvain pass now uses resolution 0.2 (config
  `rings.ring_louvain_resolution`). At 1.0 Louvain split the planted smurfing and layering rings
  into two rings each on the single-pattern presets (combined_demo and seeds were fine), which made
  "freeze the originator" reach only part of the flow. 0.2 keeps every planted ring whole on all 4
  presets and 6 seeds checked; Louvain never merges disconnected groups. The full-graph pass that
  feeds community_density is unchanged (1.0), so the model and its card are unchanged.
- 2026-12-19 Step 2.4 - Suspicious edges = every transaction between two members of the ring (all
  members are flagged). Edge ids are transaction ids. Overall flow_blocked_pct sums over all rings.
- 2026-12-19 Step 2.4 - auto_k: one greedy selection across all rings by total blocked volume (ties:
  higher risk, then betweenness, then id). Duplicate ids in a freeze request are de-duplicated.
- 2026-12-19 Step 2.3 - Score weights unchanged from spec (0.70 / 0.30 / +15 / 0.25); no tuning was
  needed. Isolation Forest anomaly = -score_samples, min-max normalised per analysis.
- 2026-12-19 Step 2.3 - Held-out seeds 7/8/9 use the same randomised-parameter generator as training
  (different seeds, so different ring sizes, fees, timings and background size).
- 2026-12-19 Step 2.3 - Reasons: top 3 non-zero TreeSHAP values by |impact| for every account (not
  only flagged), compared against the dataset median ("typical"). Impact is in log-odds.
- 2026-12-19 Step 2.3 - Roles (first match wins, flagged accounts only): CASH_OUT = has inflow and
  pass-through < 20 %; ORIGINATOR = >= 2 ring out-edges and ring inflow <= 60 % of ring outflow;
  BRIDGE = cycle_count >= 1; MULE = pass-through >= 50 %; fallback CASH_OUT if inflow > outflow,
  else ORIGINATOR. Unflagged = NORMAL.
- 2026-12-19 Step 2.3 - Ring pattern_type checks, in spec order: SMURFING = a member fans out to
  >= 3 ring members, >= 2 of which pay a common member; CIRCULAR_LAYERING = a detected cycle
  (k >= 3) lies inside the ring; SHARED_DEVICE_SYNDICATE = >= 3 members with
  shared_device_cluster >= 3; else MIXED. ring_id = "RING-A", label = "Ring A" (AA after Z).
- 2026-12-19 Step 2.3 - Model loaded once in the FastAPI lifespan (`app/main.py`), as Step 2.3 asks.
- 2026-12-18 Step 2.2 - Cycles: own bounded Johnson-style search instead of `nx.simple_cycles`
  (same cycles, verified against networkx in tests) because networkx recomputes SCCs per cycle and
  took 1.8 s at 5,000 txns. Cycles are reported rotated to their smallest account id.
  `time_consistent` = some rotation can be traversed in non-decreasing transaction time (exact,
  using the MultiDiGraph). 2-cycle legs: |dt| <= 24 h and |a1 - a2| <= 10 % of the larger amount.
- 2026-12-18 Step 2.2 - Trails: every transaction is tried as the first hop; deeper hops take the
  earliest feasible transaction downstream (latest upstream) per neighbour, which keeps the most
  options open within the 48 h window. Only maximal trails are returned, one per account sequence
  (highest volume kept). A DFS expansion budget (20,000, in config) guards hub accounts.
- 2026-12-18 Step 2.2 - Louvain weight: number of transactions between the pair (both directions)
  + 1.0 per device/IP link (config `device_link_weight`). Raw INR amounts were not used because large
  transfers would swamp device links. Graphs with < 5 nodes (or no edges) use connected components.
  Community ids are ordered by size, then smallest account id.
- 2026-12-18 Step 2.2 - max_chain_depth uses the 48 h trail window (without it nearly every account
  reaches 5 hops over 30 days). The sweep does not exclude repeated accounts; documented.
- 2026-12-18 Step 2.2 - Observation for Step 2.3: background traffic has many organic cycles
  (cycle_count > 0 for ~45 % of combined_demo accounts, most from the 100-per-SCC capped set), so
  cycle_count alone is a weak signal; the model combines it with dwell and pass-through.
- 2026-12-18 Step 2.1 - avg_dwell_mins: an inbound is matched to the first outbound with epoch >=
  the inbound epoch (same second = 0 min); each individual dwell is also capped at 10,080 min so the
  feature stays bounded (spec only states the cap for "none matched").
- 2026-12-18 Step 2.1 - Device/IP linking uses the accounts that *sent* with a value (the CSV's
  device_id/ip_hash describe the sender's session). shared_device_cluster uses DEVICE and IP links.
  shared_value is the first 16 hex chars of sha256("TYPE:value"); raw values never leave the engine.
- 2026-12-18 Step 2.1 - Betweenness: directed, unweighted, normalised, on the aggregated DiGraph;
  graphs with < 3 nodes return 0. PageRank on a graph with no edges is uniform 1/N.
- 2026-12-18 Step 2.1 - Timing gates are measured with plain `pytest -q`. Under `--cov` the build
  takes ~2x longer (coverage tracing), so coverage is reported from a separate run.
- 2026-12-18 Step 1.2 - combined_demo has 1,790 rows (1,500 background + 5 merchants x 46 + smurfing 24 +
  layering 9 + syndicate 27), not ~1,650 as the Step 2.1 timing note implies. The 1,500 background
  figure is the spec's; the extra rows come from merchants and rings. Step 2.1 will time this file.
- 2026-12-18 Step 1.2 - Ground-truth labels: ring members `ILLICIT` (AC-2 positives), merchants
  `LEGITIMATE` with pattern_type `LEGITIMATE_MERCHANT`; unlisted accounts are ordinary background.
  Layering roles: originator ORIGINATOR, other cycle members BRIDGE, chain intermediates MULE,
  chain end CASH_OUT. Syndicate: 6 pair members MULE, collector CASH_OUT.
- 2026-12-18 Step 1.2 - Generated mule pass-through is ~0.97-0.99 (1-3 % fee as specified) rather
  than "~0.95"; the spec's fee range is kept as the binding requirement.
- 2026-12-18 Step 1.2 - Loader: `device_id`, `ip_hash` and `channel` may be blank (blank channel ->
  OTHER; blank device/IP -> no linking). IDs longer than 64 chars reject the file (no truncation, to
  avoid silent ID collisions). Amounts accept thousands separators ("1,250.50"). Naive timestamps are
  read as UTC. Control characters are stripped from string cells. pandas pads short rows with blanks,
  so a short row is rejected through its missing required field rather than a field-count error.
- 2026-12-18 Step 1.2 - Added `allowed_channels` and `formula_prefixes` to `config.Limits`.
- 2026-12-18 Step 1.2 - Fixed during testing: a >10 MB single-line upload made Python's csv header
  parser raise; header line is now capped at 1,024 chars and csv errors map to CSV_HEADER (422).
- 2026-12-18 Step 1.1 - Test client uses `httpx2==2.18.1` instead of `httpx` (Section 2.7). Starlette 1.10
  (pulled by FastAPI 0.168) emits a deprecation warning for `httpx` in TestClient and names `httpx2`
  as its replacement. Same API; no spec impact.
- 2026-12-18 Step 1.1 - FastAPI 0.168 deprecates `ORJSONResponse` (Section 3.1 asks for it). Plan for
  Step 3.1: serialise via Pydantic response models (FastAPI's recommended fast path) and keep the
  `allow_nan=False` check in tests; `orjson` stays pinned for any explicit serialisation. Will be
  confirmed and re-logged in Step 3.1.
- 2026-12-18 Step 1.1 - Added `backend/ruff.toml` (line length 100, rules E/F/W/I/B/UP/S/N/SIM/RUF)
  and `backend/requirements.lock` (full `pip freeze`) to satisfy NFR-07 "lockfiles committed";
  `requirements*.txt` pin the direct dependencies.
- 2026-12-18 Step 1.1 - Spec copy stored at `docs/MuleTrace_AI_Spec_v2.0.docx`; empty skeleton folders
  carry `.gitkeep` so git tracks the Section 2.8 structure.
- 2026-12-18 Planning - Trail timestamps: implement FR-03's non-decreasing rule; the Step 2.2
  "strictly monotonic" test applies to the planted chain (5-40 min gaps). `auto_k` in
  simulate-freeze chooses greedily across all rings by blocked volume and reports per_ring.
  Frontend jsPDF/autotable majors checked at install in Step 5.1 (see the Step 5.1 decision).

### v1.2 visual redesign (2026-12-23, branch claude/project-thread-9452v9)
- Asked for: keep every feature, make the site more dynamic and visually appealing. No API or
  backend change; the Section 9 browser suite passes 28/28 with its selectors unchanged.
- Direction: banknote security printing. Petrol ink, celadon accent, and one loud colour (dye
  magenta) reserved for flagged money. Typeface: Anek Latin (Ek Type), one variable family.
- New: `LampField` (landing page UV lamp), `RingSketch` + `lib/patterns.ts` (rings drawn from their
  real transfers), money packets and hover isolation in the graph, hop-by-hop path fill, hover
  readout on the timeline, phone layout with a bottom tab bar.
- Removed as decoration: hero dot field, rotating badge and UTC clock.
- Dependencies: @fontsource-variable/anek-latin added; @fontsource/inter-tight and
  @fontsource/jetbrains-mono removed.

### v1.1 frontend redesign (2026-12-19, branch claude/project-thread-nbirvu)
- Brief: MuleTrace_AI master prompt (multi-page product: Hero, Login, Data & Trust, Command
  Center, Network Explorer, Trace & Taint, Response Desk). No framework migration; detection logic
  unchanged; the four preset baselines are identical before and after.
- **API contract change (additive), docs/openapi.json regenerated:** `Node.base_score`,
  `Summary.data_quality` and `Summary.source_id`; pipeline stage timings split
  `communities` and `cycle_detection` out of pattern detection; new endpoints
  `GET /api/sessions/{id}/accounts/{account}`, `/paths`, `/propagation`, `/evaluation` and
  `GET /api/model` (backend/app/services/investigate.py).
- Strict CSV rejection kept for bad timestamps/amounts; duplicates, self-transfers and unknown
  channels are counted and reported instead of silently dropped.
- New dependencies (exact versions): @fontsource/inter-tight 5.3.1, @fontsource/jetbrains-mono
  5.3.1 (self-hosted fonts).
- Risk colour tokens adjusted so badge text is WCAG AA on its tint in both themes (test enforces).
- Removed the v1.0 component tests with the components (Vitest 107 → 61); the pages are covered by
  the Playwright Section 9 suite (frontend/e2e/verify.cjs, 28/28 pass).
- Scale benchmark: backend/scripts/benchmark_scale.py, 5k 556 ms, 10k 1.24 s, 50k 12.2 s.

## Issues, Blockers & Known Limitations
- AC-7 on macOS (reported from tanisha's Mac, Python 3.14.7, Step 4.4 zip): 192/193 passed;
  `test_ac7_training_is_reproducible` differs at one byte (15378) from the Linux-trained model,
  most likely floating-point differences between platforms. Detection results were unaffected
  (recall 1.000 on combined_demo). XGBoost there needed libomp, taken from scikit-learn's bundled
  copy. To be addressed in Step 5.2/5.3 (document "byte-identical on the reference platform").
- Dev-only advisories (npm audit): vitest 2.1.9 / vite 5 / esbuild <= 0.24.2 (moderate, dev server
  only, not in the production build). Fixing needs vitest 5 / vite 6+, outside the spec's Vite 5.
- Resolved (2026-12-19, Step 2.4 fix): pay-out-only background accounts no longer look like
  smurfing originators; see Decisions. Earlier 3 failed attempts (11 features) are in git history
  (commit 053e7c3).
- Syndicate rings cap below 75 % with 2 freezes (72.9 % / 66.9 %): three independent pairs feed the
  collector, so 2 accounts cannot cut all three paths. AC-8 demo should use the smurfing ring.
- AC-2 caveat (important for judges): the perfect held-out scores reflect how cleanly the generator
  plants rings: ring accounts transact only with each other (and syndicate victims), so
  community_density and dwell separate them easily (they dominate the TreeSHAP reasons). This proves
  the pipeline on planted patterns, not real-world accuracy. A harder benchmark (mules with
  camouflage background activity) is proposed for later, not built (scope rule R9).
- Bundle size (Step 4.2): 766 kB minified JS (785 kB after Step 5.1; the PDF code is a separate
  429 kB chunk loaded on first download) (force-graph + Recharts). Fine for the demo;
  code-splitting the drawer/graph is an option for Step 5.2 if load time matters.
- AC-3 (Step 3.1 measurement): full 5,000-txn upload is 573 ms wall, well inside 1.5 s; only
  base_features (254 ms) is marginally over its 250 ms stage budget (betweenness).
- AC-3 risk (measured): at 5,000 txns sampled betweenness (k=200) alone takes ~301 ms, above the
  250 ms "8 base features" stage budget, though graph build + features (415 ms) is within the
  combined 500 ms for stages 2-3. To be re-measured in the full pipeline (Step 3.1) and handled
  under the failure protocol in Step 5.2 if the 1.5 s total is at risk.
- Container disk is not persistent; GitHub (`tanishasinghal5/muletrace-ai`, private) is the record.
- Main performance risk for AC-3: exact betweenness up to 1,000 nodes and two Louvain passes in
  pure-Python NetworkX. Will be measured per stage from Step 2.1 on.

## Environment & Versions
- Python 3.13.18, Node v22.23.5, npm 10.9.9, git 2.43.0; CPU: Intel Xeon @ 2.30GHz (4 vCPU).
- fastapi 0.168.3, starlette 1.10.0, pydantic 2.14.4 (core 2.50.5), uvicorn 0.58.0,
  python-multipart 0.0.36, networkx 3.7, scipy 1.18.1, scikit-learn 1.10.0,
  xgboost 3.4.1, pandas 3.1.2, numpy 2.5.5, Faker 40.83.0; dev: pytest 9.2.0, pytest-cov 7.1.0,
  httpx2 2.18.1, ruff 0.17.8.

## v1.3 (2026-12-27): four features on top of v1.2
Requested by tanisha: "add the extra features that you'd recommended earlier".
1. Harder test data: `STEALTH_LEVELS` in the generator, `rules_baseline.py`, retrained model
   `mule-xgb-2.0.0` (v1 kept as `xgb_mule_model_v1.json`), accuracy by difficulty.
2. Live Watch: `live.py`, `/app/live`.
3. What would clear this account: `counterfactual.py`, account drawer, STR PDF section 4.
4. Cases & Learning: `case_store.py` (SQLite), `learning.py`, `/app/cases`, preset Delivery riders.

### v1.3 decisions
- Seeds have one job each: train 101-112, 201-230; choose settings 401-406; learning gate 501-506;
  report 7/8/9, 301-310, 42. No evaluation seed is used for training.
- Trees 80 x depth 4 -> 150 x depth 5 and no class weighting, chosen on seeds 401-406.
- **Trade-off:** finding hidden rings (hard level 0% -> 57% of mules) adds false flags on easy data
  (combined_demo 0 -> 6 of 383 innocent accounts). Still inside AC-2 (recall 1.000, FPR 0.016).
  Expected values in tests and verify.cjs that quote v1.2 model outputs were updated for this.
- `test_nfr01_scoring_2500_accounts_under_250ms` became marginal with the larger model (240-280 ms).
  The limit was kept: the Isolation Forest and XGBoost now run side by side in `score_accounts`
  (about 200 ms, identical scores).
- Live alerts: any new ring raises an early warning, a known shape makes it an alert. On validation
  seeds, waiting for a known shape caught 22 of 24 rings and warning on all caught 24 of 24.
- A verdict weighs as much as 3 synthetic accounts (best F1 of 1, 3, 10, 30, 100 on seeds 401-406).
- Promotion rule: better log loss on held-out verdict groups, F1 not lower and FPR not higher on
  the gate. It was fixed before any result was seen and not changed after it turned down correct
  verdicts on Combined and five other mixes of the presets. Delivery riders was then added as a
  kind of honest business the model had not seen; there it is promoted (F1 0.799 -> 0.803).
- Model & Limits metrics ignore analyst verdicts, and say "not held-out" if the active model
  learned from the dataset on screen.
- v1.2 notes in `localStorage` are offered, not imported: ring letters may differ in v1.3.

### v1.3 results
Backend 247 passed; Vitest 74 passed; `npm run build` and ruff clean; browser checks 32/32, 0
console errors. Phone width (390 px) checked for the two new pages.

## v1.4 (2026-12-27): new tech stack
Requested by tanisha: "add the new tech stack to the prototype too" (real bank data, graph neural
network, SHAP, local AI investigator, graph database).
1. Graph neural network: `gnn.py` (NumPy inference), `train_gnn.py` (PyTorch Geometric),
   `second_opinion.py`, `/app/opinion`.
2. SHAP: `shap_view.py`, all 12 values in the account drawer, dataset averages in Model & Limits.
3. Case writer: `case_writer.py` (Ollama, llama3.2:3b), Response Desk.
4. Graph database: `graph_db.py` (Neo4j), Trace & Taint.
5. RBI Innovation Hub mule dataset: done after PR #5, see "v1.4 external test" below.

### v1.4 decisions
- The GNN gives an opinion and does not touch scores, tiers or rings. The spec formula stays.
- GNN inputs are exactly the 12 XGBoost features. Total money in and out was removed: with it even
  XGBoost reached 0.997 average precision on validation, because planted rings move larger sums.
- Validation average precision (seeds 401-406): features only MLP 0.837, XGBoost 0.878, XGBoost with
  neighbour averages 0.981, GNN 0.987-0.992. Three restarts; best on validation ships. Flag
  threshold 0.22 chosen on the same seeds. Seeds 301-310 were used for the report only.
- Inference in NumPy, so the Mac needs no PyTorch and no second OpenMP runtime next to XGBoost's.
- torch is pinned to 2.13.0 for training: torch-geometric 2.8.1 does not import on torch 2.16.
- Neo4j rather than an embedded database: it is what was asked for and it has its own browser UI.
  Hop timing uses `allReduce` (Cypher 25), which cut the loop query from about 3 s to 40 ms.
- The language model writes per section and is checked against that section's facts only. An earlier
  version let it cite facts itself; it cited all of them, which made the check weak.

### v1.4 results
Backend: 291 tests at PR #5, all pass: 286 in the normal environment, plus 4 Neo4j tests against Neo4j
2026.11 community and 1 PyTorch parity test in the training environment. Vitest 78 passed, ruff and build
clean, browser checks 36/36 with 0 console errors, using a real Neo4j and a real llama3.2:3b (43 to 57 s per draft on
3 CPU cores without a GPU). Not run on macOS.

### v1.4 external test (2026-12-27)
- `scripts/benchmark_rbih.py`, results in `docs/rbih.json`, shown on Model & Limits. The data is not
  in the repository (16 GB, CC BY-NC-SA 4.0).
- The publisher's Kaggle page calls the data synthetic, the paper (arXiv 2610.21314) treats it as
  real. We follow the publisher and never call it real bank data.
- Shipped models: AUC 0.48 (score) and 0.46 (GNN), no better than guessing. Retrained: XGBoost 0.70,
  GNN 0.77, XGBoost with plain amount and channel signals added 0.79.
- A first run was thrown away: the last transaction file repeats accounts from the other files, so
  histories were cut and accounts sat in both training and test. Histories are now merged first.
- The test accounts were scored in that first run and once more while the script was written. No
  setting was tuned on them. The retrained GNN has one random start, not three.
- Nothing in the shipped models changed. Adding amount and channel signals, or retraining on this
  data, would change the 12-signal spec and is a decision for tanisha.

## v1.5 (2026-12-27): victim complaint and demo script
Requested by tanisha: start from a victim's complaint, then update the 3-minute demo script.
1. `complaint.py`, `GET /api/sessions/{id}/complaint` (additive contract change, openapi.json
   regenerated), `/app/complaint`. "Test in the freeze simulator" passes the top accounts (max 5) on.
2. README demo script rewritten around one victim; browser check 26 clicks through it and asserts
   the numbers it quotes. The spoken timing has not been tested by a person.

### v1.5 decisions
- Stolen money leaves an account first. Pro-rata or first-in-first-out splits need opening balances,
  which the data does not have; this rule is the worst case for the victim and always adds up.
- "Can still be frozen" excludes money at cash-out accounts (no withdrawals in the data) and money
  with unflagged accounts (possibly innocent). Both are shown next to it.
- Accounts are ranked by amount held only. Each gets an amount to hold, not a full block, in line
  with the RBI draft of September 2026.
- The position at the report uses only earlier transfers (tested); flags and roles are hindsight.

### v1.5 results
Backend 297 passed and 5 skipped (4 need Neo4j, 1 needs PyTorch), Vitest 83 passed, build and ruff
clean, browser checks 36/36 with 0 console errors. Checks 23 (Neo4j) and 24 (Ollama) were skipped:
neither service was running, and that code did not change. Not run on macOS.

## v1.6 (2026-12-29): amount and channel signals
tanisha said yes to adding them, which changes the 12-signal spec to 21.
1. `compute_payment_features`: 9 signals after the 12 movement ones. Isolation Forest keeps the 12.
2. `app/data/rbih.py` prepares the RBI Innovation Hub data; `rbih_training.npz` is its training part.
3. `mule-xgb-3.0.0` and `mule-sage-2.0.0` learn from our data and the RBI training accounts.

### v1.6 decisions
- Our generator gives rings larger sums and IMPS. Learned from our data, the new signals reach 97% on
  hard validation data and an average precision of 0.043 on RBI validation accounts. They are therefore shuffled
  between accounts in every dataset of ours that is used for training or for the learning gate.
- Four times as many of our datasets (seeds 601-726 added): with fewer, adding RBI rows broke AC-2 on seed 8.
- Model size chosen on validation (mean F1 over easy, medium, hard and RBI validation). Depth 7 scored best
  but took 0.8 s per 2,500 accounts against the 0.25 s limit; 150 trees of depth 5 (the v1.5 size) was next best.
- Held-out seeds 7, 8, 9 and the RBI test accounts were not used to choose settings, but were seen more than
  once: seeds after each candidate model, RBI accounts in the v1.4 experiment that motivated this work.
- Learning: the verdict weight stays 3. A model taught only wrong verdicts was accepted (1 account of luck on
  the gate), so a third test was added: the current model must predict the verdicts better than a coin flip.
- Test changes that follow from the spec: signal counts, versions, corpus size, browser snapshots. In
  `test_live`, the money held at the alert was replaced by the money yet to move: the smurfing alert now fires
  after 15 of 24 transfers instead of 20, when less has arrived (17% held, was 50%) and more is still to move (33%, was 16%).

### v1.6 known costs
One more innocent account flagged on four presets, 4 instead of 2 idle early warnings on Combined, and on
50,000 transfers a false positive rate of 0.036 (was 0.006). The model has not seen large graphs in training.

### v1.6 results
Backend 309 passed and 5 skipped, Vitest 83 passed, build and ruff clean, browser checks 36/36 with 0 console errors
(Neo4j and Ollama not running, skipped). Not run on macOS.

## Handoff / Resume Notes
- Clone, `cd backend && python3 -m venv .venv && .venv/bin/pip install -r requirements-dev.txt`,
  then `.venv/bin/pytest -q` should report 309 passed, 5 skipped. Frontend (83 tests): `cd frontend && npm ci && npx vitest run && npm run build`; dev: `npm run dev` with uvicorn on :8000. Retrain with
  `.venv/bin/python -m app.data.train_model` (must reproduce the committed model byte-for-byte).

## Next Step
- Project complete at v1.0.0. Optional, not started (proposals, scope rule R9): real Render/Vercel
  deploy and cold-start check (needs your accounts); a person timing the AC-8 demo; real sign-in with roles.
