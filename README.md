# MuleTrace AI

Finds money-mule **networks**, not single suspicious payments. MuleTrace AI turns a UPI-style
transaction log into a graph, then flags the accounts and paths that show mule activity:
smurfing (fan-out, then fan-in), circular layering, rapid pass-through, and syndicates that share
devices or IP addresses. The analyst sees the whole ring, why each account is flagged, which
accounts to freeze to cut the most money, and a one-click STR-style PDF.
Built for TechFiesta '26, problem statement FT-04.

> **All data in this repository is synthetic.** The accuracy figures below show that the method
> finds the patterns the generator plants. They are not a measure of performance on real UPI or
> bank data. On the one dataset we did not make, the risk score is right about two flags in three but would
> [miss most mules](#external-test-rbi-innovation-hub-dataset).

## Why a graph

A mule moves money it does not own: funds arrive and leave within minutes, to accounts that sit in
a dense cluster of their own. No single transaction looks unusual. The way the accounts connect,
and how fast the money moves through them, gives the ring away. MuleTrace AI scores each account
from 21 signals: 12 on how the money moves and 9 on amounts and channels. Risk then spreads to the account's neighbours, and Louvain communities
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
[ml_scorer]    XGBoost (trained on 168 of our datasets + RBI accounts) + Isolation Forest + rule boosts
               -> composite risk score, tier, role, TreeSHAP reasons, risk propagation, rings
        |
        v
[freeze_simulator] greedy choke points; flow blocked if those accounts are frozen
        |
        v
[investigate]  account detail, time-consistent multi-hop paths, hop-by-hop taint flow,
               model card + evaluation against generator labels
[complaint]    follows one reported transfer forward: what can still be frozen, and where first
[counterfactual] what would have to change for an account to be cleared
[gnn] [second_opinion] graph neural network beside the score   [shap_view] all SHAP values
[case_writer]  Ollama drafts a case summary, checked in code   [graph_db]  Cypher in Neo4j
[live]         replays a dataset in time order, alerts while a ring is forming
[case_store]   SQLite: cases, verdicts, audit trail  -> [learning] retrain, test, promote
        |
        v
FastAPI (/api/*) --JSON--> React 18 + Vite investigation workspace (11 pages, below)
```

### The workspace

| Route | Page | What it answers |
|---|---|---|
| `/` | Hero | What MuleTrace does; banknote engraving with three hidden mule rings that a UV lamp reveals (pointer, tap or keyboard); one primary action (Launch demo) |
| `/login` | Login | Local demo sign-in (no real auth, see limitations) |
| `/app/data` | Data & Trust: **Data Intake** | Pick a preset or upload a CSV, map columns, watch the 5 real pipeline stages with their measured timings, read data-quality notes |
| `/app/data?tab=model` | Data & Trust: **Model & Limits** | Model card, metrics against labels (or "n/a" for uploads), total-gain importances, score histogram, methods and their parameters, measured scale benchmark |
| `/app/command` | Command Center | KPIs, transaction sequence strip, rings with case status, loops, alerts, flagged accounts |
| `/app/live` | Live Watch | Transfers arrive in time order; early warnings and alerts fire while a ring is forming, each with the money that could still be frozen; a scorecard compares them with the full data at the end |
| `/app/complaint` | Victim Complaint | Start from one reported transfer: how much of it can still be frozen, which accounts to freeze first, and who else paid the same ring |
| `/app/explorer` | Network Explorer | Full-height force graph (colour = tier, shape = role, size = score, cyan halo = choke point, dashed violet = shared device/IP), filters, replay, account drawer with "What would clear this account?" |
| `/app/trace` | Trace & Taint | Multi-hop paths source → target with Δt and amount kept per hop; risk propagation table; taint flow by hop that reconciles with the KPI |
| `/app/opinion` | Second Opinion | The graph neural network against the risk score: where they agree, where they do not, and who was right on labelled data |
| `/app/respond` | Response Desk | Freeze simulator (max 5 accounts), residual paths after the freeze, case file with status + notes, STR PDF |
| `/app/cases` | Cases & Learning | Judge flagged accounts, retrain on the verdicts, saved cases of every dataset, audit trail |

Every page reads its state from the URL (`?ring=`, `?account=`, `?loop=`, `?hl=`, `?tab=`, `?tx=`, `?after=`), so a
refresh or a shared link lands on the same view. Dark is the default theme; the light theme is
remembered. Ctrl+K opens a palette over pages, rings and accounts.

### Data flow

1. Intake posts the preset id or the CSV (after client-side header mapping to the canonical
   schema) to `/api/analyze` or `/api/upload`. The API returns the whole `AnalysisResult`
   (summary with `data_quality` and `stage_timings`, nodes with `base_score` and propagated
   `risk_score`, edges, rings, loops, device links) and a session id.
2. The browser store keeps the result and remembers the source in `localStorage`; on refresh it
   re-runs the same source. A newer run always wins over a slower older one.
3. Pages call session-scoped endpoints on demand: `accounts/{id}`, `paths`, `complaint`, `propagation`,
   `evaluation`, `simulate-freeze`, `feedback`, `trail`. If the API evicted the session (LRU of
   5), the store re-runs the analysis once and retries.
4. Thresholds re-score the existing session (no graph rebuild) and a toast reports what changed.
5. The STR PDF is built in the browser from the same result plus the case file (status, notes).

Sessions live in an in-memory LRU of 5 analyses. Cases, verdicts, retrained models and the audit
trail are saved in one SQLite file, `backend/var/muletrace.db` (set `MULETRACE_DB` to move it).
Transactions are not stored. No paid service is used.

### What v1.3 added

**Harder test data.** Three difficulty levels change only the data: on *hard*, mules also spend
normally, wait 2 to 24 hours and split amounts. The model is trained on all three and reported on
ten separate datasets per level (seeds 301-310), next to a rules-only baseline and the v1.2 model.

| Level | Mules found: rules only | v1.2 model | v1.3 model | Share of v1.3 flags that are right |
|---|---|---|---|---|
| Easy | 66% | 94% | 99% | 92% |
| Medium | 23% | 2% | 69% | 87% |
| Hard | 23% | 0% | 57% | 88% |

**Live Watch.** The full analysis re-runs on the transfers received so far, every 20 transfers or
as soon as 5 arrive within 5 minutes. A new ring raises an *early warning*, and an *alert* once it
has a known shape. On Combined all 3 rings are caught while money is still moving (17%, 42% and
54% of their money had yet to move); 2 early warnings come to nothing.

**What would clear this account?** Each behaviour behind a flag is set to the typical unflagged
value in turn and the account is scored again; if no single change is enough, the smallest
combination is shown. It explains the model. It is not advice to the account holder.

**Cases and learning.** A dataset is recognised by a hash of its transactions, so its cases and
verdicts come back when it is opened again. *Train and test a new model* adds the verdicts to the
original training data. The candidate replaces the current model only if it predicts verdicts it
was not trained on better, and is no worse on 18 separate datasets (seeds 501-506). In our runs,
correct verdicts on **Delivery riders** (honest accounts that pass cash on like mules) produced a
better model, and correct verdicts on **Combined** did not: the model had nothing new to learn.

### What v1.4 added (figures as measured then)

**A graph neural network as a second opinion.** A 3-layer GraphSAGE network (50,945 weights, trained
with PyTorch Geometric) reads the same 12 signals as the risk score, plus those of the accounts
each account pays, is paid by, or shares a device with. Same reported datasets as above:

| Level | Mules found: risk score | GNN | Share of flags that are right: risk score | GNN |
|---|---|---|---|---|
| Easy | 99% | 100% | 92% | 100% |
| Medium | 69% | 99% | 87% | 94% |
| Hard | 57% | 97% | 88% | 97% |

It never changes a score, tier or ring. *Second Opinion* lists the accounts on which the two
disagree. The app runs the trained network with NumPy, so PyTorch is not needed to use it.

We first gave the network each account's total money moved and removed it again: the generator gives
rings larger amounts, and with that hint even XGBoost looked near perfect. On the validation data,
the 12 signals alone gave a plain neural network an average precision of 0.84 and XGBoost 0.88;
with the connections, the GNN reached 0.99. So the gain comes from the graph.

**Every SHAP value.** TreeSHAP was already behind the top three reasons. The account drawer now
shows them all, from the average account to this one, then the steps from the model to the risk
score. Tests check that they add up and match the `shap` library.

**Case writer (Ollama, optional).** On the Response Desk, a small language model on the same
computer drafts a ring's summary from facts the app computed. Code then checks every number, date
and account in each section against that section's facts, and removes a section that fails.

**Graph database (Neo4j, optional).** Trace & Taint copies the network into a local Neo4j and runs
four multi-hop Cypher queries on it: chains to a cash-out, money that comes back, shared device and
payee, and unflagged accounts near a ring.

### What v1.5 added

**Start from a victim's complaint.** Pick the transfer a victim reported and how long after it they
reported it. MuleTrace follows that money through every later transfer and shows how much is still
in flagged accounts, how much has reached a cash-out account, and how much is with accounts that are
not flagged. It ranks the accounts to freeze by how much of the victim's money each one holds, and
counts the other accounts outside the ring that paid into it: possible victims who have not complained.

On Combined, a victim pays ₹20,437 into Ring A. Reported within 5 minutes, all of it can still be
frozen in one account. After 15 minutes, ₹829 can: the rest took two hops to a cash-out account in
under 10 minutes.

The list gives an amount to hold for each account, not a whole account to block. That follows the
direction of the RBI's September 2026 draft rules, which would have banks
[freeze only the disputed amount](https://newsonair.gov.in/rbi-proposes-framework-to-freeze-only-disputed-transaction-amount-in-suspected-cyber-fraud-cases/).

### What v1.6 added

**Amounts and channels.** Nine new signals: typical and largest amount, the share of round amounts,
amounts just below ₹50,000 and large transfers, and the share sent by UPI, IMPS, NEFT and card.

Our own generator gives rings larger sums and IMPS transfers. A model trained on that finds 97% of the
mules on our hard validation data and is close to guessing on the RBI accounts. So in our datasets these nine
values are shuffled between accounts before training, and the models learn them only from the RBI
Innovation Hub training accounts. Results on the reported datasets (seeds 301-310):

| Level | Mules found: risk score v1.5 | v1.6 | GNN v1.6 | Share of flags that are right: v1.5 | v1.6 | GNN v1.6 |
|---|---|---|---|---|---|---|
| Easy | 99% | 100% | 100% | 92% | 95% | 100% |
| Medium | 69% | 67% | 98% | 87% | 88% | 97% |
| Hard | 57% | 59% | 99% | 88% | 87% | 98% |

The cost: one more innocent account is flagged on Layering, Smurfing, Shared-device and Delivery riders, Live Watch
gives 4 early warnings on Combined that come to nothing (2 before), and large files get more false
alarms (see the scale benchmark).

**A check on the verdicts.** With seven times as much training data, a few wrong verdicts no longer
showed up in the general-data test, and a model taught only wrong ones was accepted. A new model is
now also refused when the verdicts mostly contradict the current one.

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

### Optional: the case writer and the graph database

The app runs without them, and each screen says what is missing. Both are free and local.

```bash
# Case writer: install Ollama from https://ollama.com/download, then get the model (2 GB)
ollama pull llama3.2:3b

# Graph database (macOS with Homebrew; needs Neo4j 2025.08 or newer)
brew install neo4j
neo4j-admin dbms set-initial-password 'choose-a-password'   # before the first start
neo4j start
export NEO4J_PASSWORD='choose-a-password'                   # in the terminal that runs the API
```

Loading replaces only nodes labelled `MuleTrace`; other data in that Neo4j is left alone. Run the
first query and the first draft before a demo, because both are slower the first time. Another
model works with `OLLAMA_MODEL=<name>`.

## 3-minute judge demo

The story: one victim complains, and MuleTrace turns that complaint into a frozen ring and a filed
report. Use the **Combined** dataset throughout. Times are cumulative and are a plan; time yourself.

**Before you start:** start both servers, open the dashboard, sign in, and leave it on Data Intake with
**Combined** selected. Follow the rehearsal note below if you have used the app before.

| Time | Do this | Say this |
|---|---|---|
| 0:00 | Data Intake: **Run analysis** | "Banks check payments one at a time. Mules work as a network, so we look at the network. This is 1,790 synthetic UPI-style transfers." |
| 0:15 | **Open Command Center** | "In a few seconds: 414 accounts, 37 flagged, 3 rings. One uses shared devices, one splits money into small amounts, one sends it round a loop. Now let's meet a victim." |
| 0:35 | **Victim Complaint** → **noah.sibal494** (first in the list) | "Noah was tricked into sending ₹20,437 and called the bank 15 minutes later. Only ₹829 can still be frozen. The rest took two hops to a cash-out account in under 10 minutes." |
| 0:55 | **Reported after: 5 min** | "Had the bank known at 5 minutes, all of it was still in one account. Speed decides everything." |
| 1:05 | Back to **15 min**, scroll to **Freeze these first** and the box below it | "We tell the bank where to act and how much to hold, account by account. And 8 other accounts paid the same ring. They may be victims who have not called yet." |
| 1:25 | **Test in the freeze simulator** → **Run simulation** | "Freezing the three accounts on Noah's trail blocks 68% of the whole ring's money. The rest runs through two other pairs of mules, so we go after those next." |
| 1:45 | **Network Explorer**, Ring A, turn on **Reveal shared devices & IPs**, click **zayan.apte119** | "How do we know it's a ring? The dashed lines are shared phones and IP addresses. The panel says why this account is flagged: money leaves within 4 minutes, and it shares devices with 5 others. It also says what would clear it, in case we are wrong." |
| 2:15 | **Response Desk** → **Generate STR PDF** | "One click gives the investigator a draft suspicious transaction report with accounts, reasons and limits." |
| 2:30 | **Data & Trust** → **Model & Limits** | "On our own synthetic data, when mules hide, rules find 23%, our score 59% and our graph network 99%. On a dataset we did not make, from the RBI Innovation Hub, our first models were no better than guessing. After training on part of it, 67% of the score's flags are right, but it finds only 27% of the mules. The graph network finds 51%. So each bank must train on its own data." |
| 2:50 | Stop there | "From one phone call to a frozen ring. That's MuleTrace." |

If you run late, skip the 2:15 step. The three percentages at 2:30 are under **Hard**, in *Accuracy when
mules try to hide*. Do not quote them without the RBI Innovation Hub result. Its publisher calls that
dataset synthetic too, so never call it real bank data.

**Kept for questions.** Each takes 20 to 60 seconds:

| If a judge asks | Show |
|---|---|
| "Can it work in real time?" | **Live Watch** → Fast → **Start replay**: alerts fire while rings are still forming |
| "What about loops?" | Command Center → **Circular loops**, then open the loop in Explorer |
| "Can you follow any account?" | **Trace & Taint** → **Originator → Cash-out**: time, amount and share kept at each hop |
| "How does risk spread?" | **Trace & Taint** → **Risk propagation**: base and propagated score of every account, hop by hop |
| "Is this real AI, or rules?" | **Second Opinion** (graph neural network against the score) and **All 21 signals (SHAP)** in an account's panel |
| "What if you flag an innocent person?" | "What would clear this account?" in the same panel, then **Cases & Learning**: a *Not fraud* verdict is saved and used in retraining |
| "Does it work on real bank data?" | Not tested yet. On RBI Innovation Hub accounts that no model was trained on, 67% of the score's flags are right and it finds 27% of the mules; the graph network 60% and 51%. That dataset is synthetic too |
| "Does it improve with use?" | Data Intake → **Delivery riders** → **Cases & Learning**: judge the accounts, **Train and test a new model** (about 1.5 minutes) |
| "Does it scale?" | **Model & Limits**: measured at 5k, 10k and 50k transfers |
| "Do you use a graph database or an LLM?" | Neo4j queries under **Trace & Taint**; the case writer on **Response Desk**. Both need the optional setup, started beforehand |

Before a rehearsal, use **Start this dataset fresh** on Cases & Learning, and go back to the shipped
model if you retrained: saved verdicts are applied again whenever the dataset is opened.

Other presets show one pattern each: **Smurfing ring**, **Layering cycle** and
**Shared-device syndicate** (turn on *Reveal shared devices & IPs*). **Hidden rings** is the hard
level: expect misses. **Delivery riders** adds 12 honest riders to the three rings.

## Measured results

Measured on the build container: Intel Xeon @ 2.30 GHz, 4 vCPU, Python 3.13. Reproduce with
`cd backend && .venv/bin/pytest -m slow -v -s`.

**Performance (AC-3), 5,000-transaction benchmark, seed 7777, 1,214 accounts**

| Measure | Budget | Measured |
|---|---|---|
| Full pipeline, CSV bytes to validated JSON, median of 5 warm runs | <= 1.5 s | **709 ms** (min 608, max 840) |
| `POST /api/upload` over HTTP | <= 1.5 s | 682 ms |
| `GET .../trail` | <= 300 ms | 6 ms |
| `POST .../simulate-freeze` (auto_k = 2) | <= 300 ms | 6 ms |
| `POST .../feedback` (re-scores the session and saves the verdict) | <= 300 ms | 12 ms |
| Graph canvas with noise pruning, browser rAF count (v1.0) | >= 30 FPS | 60 FPS |

Timings vary by day on this shared container: v1.2 measured 549 ms, and 794 ms when run again.

**Detection (AC-2), at the default thresholds**

| Dataset | Illicit | Legitimate | Recall | FPR | Merchants LOW |
|---|---|---|---|---|---|
| Held-out seed 7 | 27 | 416 | 1.000 | 0.000 | 5/5 |
| Held-out seed 8 | 27 | 438 | 1.000 | 0.005 | 5/5 |
| Held-out seed 9 | 27 | 601 | 1.000 | 0.002 | 5/5 |
| combined_demo | 31 | 383 | 1.000 | 0.016 | 5/5 |
| 5,000-txn benchmark (seed 7777) | 31 | 1,183 | 1.000 | 0.003 | 5/5 |

Learning to find hidden rings costs a few false flags on easy data, where v1.2 had none: 6 of the
37 accounts flagged on combined_demo are innocent.

### External test: RBI Innovation Hub dataset

The [NFPC phase 2 dataset](https://www.kaggle.com/datasets/abhyudayrbih/rbih-nfpc-phase-2) holds
about 400 million transactions of 160,000 accounts. Its publisher describes it as synthetic, "based
on Real-world Mule patterns", so this is **not a real-bank result**. It is the only test here on data
we did not make. 13,110 test accounts, 374 of them mules (2.9%):

| Method | Flagged | Really mules | Mules found | AUC | Average precision |
| --- | --- | --- | --- | --- | --- |
| Risk score, up to v1.5 | 2,101 | 2.9% | 16% | 0.48 | 0.027 |
| Risk score, v1.6 | 153 | 67% | 27% | 0.69 | 0.31 |
| Graph neural network, v1.6 | 315 | 60% | 51% | 0.83 | 0.49 |

- **Both models now learn from this dataset** (60,791 other accounts of it) as well as from our own data.
  Before, trained on our data alone, they did no better than guessing (an AUC of 0.5).
- **It is not a test on a second bank.** The test accounts come from the same dataset as the training
  accounts, in separate groups. Expect worse results on any other source until the models are retrained.
- **The test accounts are not fresh.** An experiment on them in v1.4 showed that amounts and channels
  help, and led to v1.6. All settings were chosen on separate validation accounts.
- **It cannot test ring tracing.** The accounts have only 10,532 direct transfers between them in
  their last year of history, and no loops. IP addresses are in a separate file that was not used.
- Each mule is judged on the 30 days of activity before its flag date. Rules: `backend/app/data/rbih.py`;
  test: `backend/scripts/benchmark_rbih.py`.

**Licence.** `backend/app/data/rbih_training.npz` holds signals computed from that dataset (no account
ids or transactions), under its licence, CC BY-NC-SA 4.0: credit the RBI Innovation Hub, no commercial
use, share alike. The two trained models learned from it too.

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

## Scale benchmark

`cd backend && .venv/bin/python -m scripts.benchmark_scale` runs the full pipeline 3 times per
size on generator seed 7777 and writes `docs/benchmark.json` (also shown on Model & Limits).

| Transactions | Accounts | Median | Min | Max | Recall | FPR |
|---|---|---|---|---|---|---|
| 5,000 | 1,214 | 840 ms | 640 ms | 869 ms | 1.000 | 0.003 |
| 10,000 | 2,465 | 1.61 s | 1.50 s | 2.03 s | 0.968 | 0.005 |
| 50,000 | 12,450 | 16.8 s | 14.0 s | 23.0 s | 0.968 | 0.036 |

**False alarms rise with size.** At 50,000 rows 475 accounts are flagged for 31 mules (100 before v1.6).
Our training datasets are far smaller, and v1.6 made this worse.

At 50,000 rows (the upload cap) most of the time is the base graph features (betweenness);
the 1.5 s budget holds at 5,000 transactions, and not at 10,000, on this 4-vCPU container.

## Verification (Section 9)

`node frontend/e2e/verify.cjs` (from the repo root, with the API on :8000 and `npm run dev` on
:5173) drives the real app in Chromium and writes `docs/verification/report.json` and the
screenshots in `docs/verification/screenshots/`. The latest run: **36/36 checks passed**, 0
console errors; the Neo4j and Ollama checks were skipped because neither was running, and last passed
in v1.4. See [docs/verification/REPORT.md](docs/verification/REPORT.md).

## Assumptions and limitations

- **Synthetic data only.** Real mules behave in ways our generator does not. Even here, 41% of the
  mules on the hard level are missed.
- **A complaint trace rests on one assumption:** stolen money leaves an account before any other money.
  Real accounts mix funds, and the law may split them differently. Two complaints can point to the
  same rupees, so their amounts must not be added. Flags and roles come from the full dataset, so a
  real bank would know less at the moment of the call.
- **The models have only seen synthetic data:** our generator and part of the RBI Innovation Hub dataset.
  On other accounts of that dataset the risk score misses 73% of the mules. The neural network is often fully confident, also when wrong. Retraining on verdicts updates XGBoost only.
- **The case writer can misread a fact.** The check covers figures, dates and names, not meaning, so
  a person has to read every draft.
- **Neo4j holds one dataset at a time**, and a query stops after 15 seconds.
- **Learning needs review volume.** The gate uses synthetic data and one retraining changes little:
  on four other datasets with delivery riders, false flags fell from 19 to 15 and no mule was lost.
  Wrong verdicts teach wrong things, and the gate can only catch the harm it can measure.
- **Live Watch is a replay.** It is not connected to a payment stream and handles 150 to 10,000
  transfers. The data has no cash withdrawals, so "could still be frozen" is an upper estimate.
- **Demo sign-in only.** The login page stores a local name in the browser; it is not
  authentication. The audit trail records what was done and when, but cannot prove who did it, and
  someone with access to the database file could replace the file.
- **Free hosting forgets.** A free Render service has no permanent disk, so saved cases, verdicts
  and retrained models are lost when it restarts. Add a disk and point `MULETRACE_DB` at it.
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
|   |   |                           freeze_simulator, pipeline, session_store,
|   |   |                           complaint, counterfactual, live, case_store, learning, rules_baseline,
|   |   |                           gnn, second_opinion, shap_view, case_writer, graph_db
|   |   `-- data/                   generator, train_model, train_gnn, models + cards, presets
|   |-- scripts/benchmark_scale.py  5k / 10k / 50k benchmark -> docs/benchmark.json
|   `-- tests/                      pytest (unit, API, performance and E2E)
`-- frontend/
    `-- src/
        |-- app/                    router (URL state), store (session, thresholds, cases, theme)
        |-- pages/                  Hero, Login, DataTrust, ModelLimits, CommandCenter, Explorer,
        |                           TraceTaint, VictimComplaint, SecondOpinion, ResponseDesk, LiveWatch,
        |                           CasesLearning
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
.venv/bin/pytest -q                 # 302 tests incl. the 2 slow ones, about 2.5 min
.venv/bin/pytest -m slow -v -s      # only the 5,000-txn benchmark + HTTP E2E, with numbers
.venv/bin/pytest -m "not slow" -q   # skip them
NEO4J_TEST_PASSWORD=... .venv/bin/pytest tests/test_graph_db.py   # with a Neo4j running
.venv/bin/ruff check . && .venv/bin/ruff format --check .

cd ../frontend
npm run test                        # Vitest (83 tests)
npm run build                       # type check + production build
cd .. && node frontend/e2e/verify.cjs   # Section 9 browser checks (both servers running)
```

Other commands: `python -m app.data.generator --out app/data/presets` regenerates the presets,
`python -m app.data.train_model` retrains the model,
`python -m app.data.train_gnn --rbih DIR` retrains the graph neural network (after
`pip install -r requirements-gnn.txt` and preparing the RBI data in DIR, see `app/data/rbih.py`), and `python -m app.export_openapi` rewrites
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

Recorded for v1.0.0 and kept as the record of the original specification. Current numbers are above.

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
