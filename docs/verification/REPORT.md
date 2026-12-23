# MuleTrace AI v1.2: Section 9 verification report

Run: 2026-12-23T02:42:01.843Z (UTC) against http://localhost:5173 with the FastAPI backend on :8000, Chromium (Playwright),
viewport 1440×900 unless noted. Produced by `node frontend/e2e/verify.cjs`; raw data in
[report.json](report.json). **28/28 checks passed. Console errors and warnings: 0.**

Other checks on the same tree: backend unchanged since v1.1 (pytest 195 passed then, not re-run); frontend Vitest 66 passed (includes
WCAG AA contrast on the real tokens in both themes); `npm run build` (tsc strict + Vite) clean;
regression baseline (Layering at 75/10/0.85: 9 flagged, 1 ring, 1 loop, ₹44,91,214; janaki 100
Bridge choke, hemangini 98 Originator choke, ishwar 92 last) unchanged.

| # | Requirement | Test | Expected | Actual | Pass/Fail | Screenshot |
|---|---|---|---|---|---|---|
| 1 | Flow | Hero → Launch demo → login → intake → Run analysis → Command Center | lands on /app/command with KPIs | URL /app/command | Pass | [hero-1440.png](screenshots/hero-1440.png) |
| 1b | Flow | Refresh on every app page restores the view | each page re-renders its content after reload | 5/5 restored | Pass |  |
| 2-Layering | Datasets | Run Layering at default thresholds | {"flagged":9,"rings":1,"loops":1,"tainted":"₹44,91,214"} | {"flagged":9,"rings":1,"loops":1,"tainted":"₹44,91,214"} | Pass | [command-layering-1440.png](screenshots/command-layering-1440.png) |
| 2-Combined | Datasets | Run Combined at default thresholds | {"flagged":32,"rings":3,"loops":1,"tainted":"₹49,27,250"} | {"flagged":32,"rings":3,"loops":1,"tainted":"₹49,27,250"} | Pass | [command-combined-1440.png](screenshots/command-combined-1440.png) |
| 2-Smurfing | Datasets | Run Smurfing at default thresholds | {"flagged":15,"rings":1,"loops":0,"tainted":"₹11,82,539"} | {"flagged":15,"rings":1,"loops":0,"tainted":"₹11,82,539"} | Pass | [command-smurfing-1440.png](screenshots/command-smurfing-1440.png) |
| 2-Shared-device | Datasets | Run Shared-device at default thresholds | {"flagged":7,"rings":1,"loops":0,"tainted":"₹2,37,833"} | {"flagged":7,"rings":1,"loops":0,"tainted":"₹2,37,833"} | Pass | [command-shared-device-1440.png](screenshots/command-shared-device-1440.png) |
| 6 | Suspicious accounts | Accounts tab: 9 flagged, order, roles, choke, search, sort, chips | janaki 100 Bridge choke; hemangini 98 Originator choke; ishwar 92 last | 9 rows; first=janaki.handa80@ybl; last=ishwar.yadav938@ybl; search→1; sorted A→Z first=adya.tella181@okaxis; chips=4 | Pass | [accounts-1440.png](screenshots/accounts-1440.png) |
| 5 | Community detection | Rings tab + ring filter in Explorer | 1 ring, Ring A, 9 members, avg 96; filter shows Ring A |  Ring A Circular layering 9 ₹44,91,214 96 HIGH 1 New Under review Escalated STR filed Explore; members=9; explorer ring filter=true | Pass | [rings-1440.png](screenshots/rings-1440.png) |
| 4 | Graph construction | Explorer with noise shown: counts, canvas fills height, auto-fit | 117 accounts, 639 transfers; canvas ≥ 70% of viewport height | 117 accounts · 545 links · 639 transfers shown; canvas 886x692 | Pass | [explorer-all-1440.png](screenshots/explorer-all-1440.png) |
| 7 | Circular detection | Loop panel lists 1 loop; click highlights it in Explorer | 1 loop; Explorer shows 'loop highlighted · 4 accounts' | 1 loop(s); loop highlighted · 4 accounts | Pass | [explorer-loop-1440.png](screenshots/explorer-loop-1440.png) |
| 8 | Rapid movement thresholds | Dwell 1 min, pass-through 1.00, risk cutoff 95 (strictest) → Apply; then Reset defaults → Apply | diff toast reports the high-risk change (9 → fewer); reset restores 9 flagged, all HIGH | after change: {"flagged":9,"rings":1,"loops":1,"tainted":"₹44,91,214"} toast="Recalculated High-risk accounts 9 → 0"; after reset: flagged 9 | Pass | [thresholds-toast-1440.png](screenshots/thresholds-toast-1440.png) |
| 9 | Multi-hop analysis | Originator → Cash-out; hop chain; Show in Explorer; Trace from here | ≥1 path with hops, Δt, retained %; highlight; prefilled source | 1 PATH FOUND · RANKED BY AMOUNT RETAINED, THEN TIME; Δt labels=5; 92.2% kept; path highlighted · 6 accounts; source="janaki.handa80@ybl" | Pass | [trace-paths-1440.png](screenshots/trace-paths-1440.png) |
| 10 | Risk propagation | Propagation table + KPI reconciliation | prop ≥ base for every downstream row; KPI equals Command Center | 8 rows, 7 downstream, 0 with prop < base; reconciliation ✓ shown=true | Pass | [propagation-1440.png](screenshots/propagation-1440.png) |
| 11 | Replay | Play 1x, 2x, 5x, scrub, reset | timestamp advances; reset returns to all edges | t1=2026-11-05 23:23:27 UTC; t2=2026-11-06 00:14:21 UTC; scrub=2026-11-06 01:11:06 UTC; reset=Replay off · all edges | Pass | [replay-1440.png](screenshots/replay-1440.png) |
| 12 | Freeze simulator | Auto-select, Run, Clear, 5-account limit | blocked > 0 and ≤ tainted; clear resets; 6th add refused | chips=2; blocked ₹44,91,214 of tainted ₹44,91,214; after clear "No accounts selected. Auto-select, pick "; 6th refused=true | Pass | [respond-sim-1440.png](screenshots/respond-sim-1440.png) |
| 13 | STR PDF | Generate STR PDF after a simulation and inspect its text | downloads; contains all 5.7 sections | docs/verification/MuleTrace_STR_Ring_A_20261223.pdf; missing: none | Pass |  |
| 14 | Model & Limits | Metrics, importances, histogram from real data | Layering metrics 1.000; 12 importances; 117-account histogram | held-out=true; importances=12; histogram="true" | Pass | [model-1440.png](screenshots/model-1440.png) |
| 3a | CSV upload | Sample CSV (and a renamed-header copy via auto-mapping) analyses | Complete; 9 flagged | renamed-header upload → {"flagged":9,"rings":1,"loops":1,"tainted":"₹44,91,214"} | Pass | [upload-complete-1440.png](screenshots/upload-complete-1440.png) |
| 14b | Model & Limits | Uploaded (unlabelled) CSV shows n/a | metrics n/a, no labels | n/a, no labels shown | Pass | [model-unlabelled-1440.png](screenshots/model-unlabelled-1440.png) |
| 3b | CSV validation | CSV whose header lacks receiver_id | clear validation error, no crash | Validation failed: Map a column to: receiver_id. required column "receiver_id" is not mapped code CLIENT_CHECK | Pass | [upload-missing-column-1440.png](screenshots/upload-missing-column-1440.png) |
| 3c | Data quality | CSV with 2 duplicate rows and 1 self-transfer | duplicates 2, self-transfers 1 in the callout | Data-quality notes \|  \| duplicates_selfloop.csv: 639 of 642 rows analysed. \|  \| Why 3 rows were dropped or flagged \| Duplicate transaction_id (first kept)	2	dropped \| Self-transfers (sender = receiver)	1	dropped \| Unknow | Pass | [data-quality-1440.png](screenshots/data-quality-1440.png) |
| 15a | Ctrl+K | Open palette, search an account, Enter | Explorer opens with the drawer | drawer opened; Esc closed=true | Pass | [palette-1440.png](screenshots/palette-1440.png) |
| 15b | Theme toggle | Switch to light, reload | data-theme=light persists | after reload: light | Pass | [command-light-1440.png](screenshots/command-light-1440.png) |
| 15c | Case status & notes | Set Escalated + notes, reload | both persist | status=ESCALATED, notes="Persist me", command center shows ESCALATED | Pass |  |
| 15d | Keyboard | Sign out, then keyboard-only: login (Enter) → intake → Tab to Run analysis → Enter | progress view completes | sign-out gated=true; reached Run analysis by Tab=true; focus outline=solid | Pass |  |
| 16-1440 | Visual / overflow | Screenshot every page at 1440x900 | no horizontal overflow | 8 pages, none overflow | Pass | [page-*-1440.png](screenshots/page-*-1440.png) |
| 16-1920 | Visual / overflow | Screenshot every page at 1920x1080 | no horizontal overflow | 8 pages, none overflow | Pass | [page-*-1920.png](screenshots/page-*-1920.png) |
| 15e | Console | Console errors/warnings during the whole run | 0 | 0 | Pass |  |

Full-page screenshots of every page at 1440×900 and 1920×1080 are in
[screenshots/](screenshots/) (`page-*-1440.png`, `page-*-1920.png`); light theme:
`command-light-1440.png`, `explorer-light-1440.png`.

## Visual design (v1.2)

The look comes from banknote security printing: petrol ink, engraved guilloche line work, and dye
magenta reserved for flagged money. The landing page hides the three planted ring shapes in the
engraving and a UV lamp reveals them. Also checked by hand after the run: the lamp follows the
pointer and the keyboard, reduced motion gives a still page, and the pages at 390×844 do not
overflow. The landing page was adjusted after the full run; its flow, overflow and console checks
were repeated and its screenshots retaken.

## Known limitations

- Login is a local demo sign-in, not authentication; case status and notes live in this
  browser's `localStorage` only.
- Changing thresholds on the built-in presets changes tiers and scores (for example High-risk
  9 → 0 on Layering at the strictest settings) but not the flagged count, because flagged =
  MEDIUM or HIGH and the planted mules score well above 40 either way.
- Scale: the 1.5 s budget holds to about 5,000–10,000 transactions; 50,000 takes about 12 s
  (betweenness dominates).
- The STR PDF uses the standard PDF fonts, so amounts print as "INR" rather than "₹".
- The old component unit tests were removed with the components they tested (107 → 61 Vitest
  tests, 66 since v1.2). The new pages are covered by the browser checks above, not by unit tests.
- Metrics are on synthetic data only; uploads show "n/a" because they carry no labels.

## Not verified

- Real browsers other than Chromium (Firefox, Safari) and touch devices.
- Screen readers (only keyboard reachability, focus outline and ARIA roles were checked).
- The Render / Vercel deployment of this version, and the free-tier cold start.
- Uploads near the 10 MB / 50,000-row caps through the browser (the backend path is measured by
  the benchmark script, not through the UI).
- A person timing the 3-minute demo.
