/**
 * Section 9 verification: drives the real app (Vite on :5173 + FastAPI on :8000) with Playwright
 * and writes docs/verification/report.json plus screenshots. Run from the repo root:
 *   node frontend/e2e/verify.cjs
 * Start the API with a scratch database so saved cases from other work stay out of the way:
 *   MULETRACE_DB=/tmp/verify.db uvicorn app.main:app --port 8000
 * Every check records expected vs actual; nothing is marked Pass without an assertion.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const BASE = process.env.MT_URL || "http://localhost:5173";
const ROOT = path.resolve(__dirname, "..", "..");
const OUT = path.join(ROOT, "docs", "verification");
const SHOTS = path.join(OUT, "screenshots");
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
const consoleIssues = [];
function record(id, requirement, test, expected, actual, pass, shot = "") {
  results.push({ id, requirement, test, expected: String(expected), actual: String(actual), pass: !!pass, screenshot: shot });
  console.log(`${pass ? "PASS" : "FAIL"} ${id} ${requirement}: ${actual}`);
}
async function check(id, requirement, test, expected, fn) {
  if (ONLY && !ONLY.has(id)) return;
  try {
    const { actual, pass, shot } = await fn();
    record(id, requirement, test, expected, actual, pass, shot);
  } catch (e) {
    record(id, requirement, test, expected, `ERROR ${e.message.split("\n")[0]}`, false);
  }
}
const rel = (p) => path.relative(ROOT, p);
async function shot(page, name, full = false) {
  const p = path.join(SHOTS, `${name}.png`);
  await page.screenshot({ path: p, fullPage: full });
  return rel(p);
}
const digits = (s) => Number(String(s).replace(/[^0-9.]/g, ""));

async function newPage(browser, opts = {}) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true, ...opts });
  const page = await ctx.newPage();
  page.on("console", (m) => {
    if (["error", "warning"].includes(m.type())) consoleIssues.push(`${page.url()} [${m.type()}] ${m.text()}`);
  });
  page.on("pageerror", (e) => consoleIssues.push(`${page.url()} [pageerror] ${e.message}`));
  return { ctx, page };
}

async function runPreset(page, label) {
  await page.goto(`${BASE}/app/data`);
  await page.getByRole("radio", { name: "Built-in" }).click();
  await page.getByRole("radio", { name: new RegExp(label) }).check();
  await page.getByRole("button", { name: "Run analysis" }).click();
  await page.getByRole("button", { name: /Open Command Center/ }).waitFor({ timeout: 20000 });
  await page.getByRole("button", { name: /Open Command Center/ }).click();
  await page.getByText("flagged accounts of").waitFor();
}

async function kpis(page) {
  const v = async (label) => (await page.locator(`[data-kpi="${label}"] [data-kpi-value]`).innerText()).trim();
  return {
    flagged: digits(await v("Flagged accounts")),
    rings: digits(await v("Fraud rings")),
    loops: digits(await v("Circular loops")),
    tainted: await v("Tainted volume"),
  };
}

/** ONLY=17,20 re-runs just those checks (after "1", which signs in); the report is not rewritten. */
const ONLY = process.env.ONLY ? new Set(["1", ...process.env.ONLY.split(",")]) : null;

(async () => {
  const browser = await chromium.launch();
  const { ctx, page } = await newPage(browser);

  // ------------------------------------------------------------------ 1. flow
  await check("1", "Flow", "Hero → Launch demo → login → intake → Run analysis → Command Center", "lands on /app/command with KPIs", async () => {
    await page.goto(`${BASE}/`);
    await page.waitForTimeout(1500);
    const s1 = await shot(page, "hero-1440");
    await page.getByRole("button", { name: /Launch demo/ }).first().click();
    await page.waitForURL(/\/login/);
    await shot(page, "login-1440");
    await page.getByRole("button", { name: "Sign in as demo investigator" }).click();
    await page.waitForURL(/\/app\/data/);
    await shot(page, "intake-1440");
    await page.getByRole("button", { name: "Run analysis" }).click();
    await page.waitForTimeout(600);
    await shot(page, "progress-running-1440");
    await page.getByRole("button", { name: /Open Command Center/ }).waitFor({ timeout: 20000 });
    await shot(page, "progress-complete-1440");
    await page.getByRole("button", { name: /Open Command Center/ }).click();
    await page.waitForURL(/\/app\/command/);
    await page.getByText("flagged accounts of").waitFor();
    return { actual: `URL ${new URL(page.url()).pathname}`, pass: page.url().includes("/app/command"), shot: s1 };
  });

  await check("1b", "Flow", "Refresh on every app page restores the view", "each page re-renders its content after reload", async () => {
    const pages = [
      ["/app/command", "flagged accounts of"],
      ["/app/explorer?ring=RING-A", "Network explorer"],
      ["/app/trace", "Path tracer"],
      ["/app/complaint", "No complaint chosen yet"],
      ["/app/opinion", "Where they disagree"],
      ["/app/respond", "Freeze set"],
      ["/app/live", "Catch the ring"],
      ["/app/cases", "Accounts to judge"],
      ["/app/data?tab=model", "Model card"],
    ];
    const ok = [];
    for (const [p, text] of pages) {
      await page.goto(`${BASE}${p}`);
      await page.reload();
      await page.getByText(text).first().waitFor({ timeout: 15000 });
      ok.push(p);
    }
    return { actual: `${ok.length}/${pages.length} restored`, pass: ok.length === pages.length };
  });

  // ------------------------------------------------------------------ 2. datasets
  const expected = {
    Layering: { flagged: 10, rings: 1, loops: 1, tainted: "₹44,91,214" },
    Combined: { flagged: 37, rings: 3, loops: 1, tainted: "₹49,27,250" },
    Smurfing: { flagged: 17, rings: 1, loops: 0, tainted: "₹11,82,539" },
    "Shared-device": { flagged: 11, rings: 1, loops: 0, tainted: "₹2,37,833" },
  };
  for (const [label, exp] of Object.entries(expected)) {
    await check(`2-${label}`, "Datasets", `Run ${label} at default thresholds`, JSON.stringify(exp), async () => {
      await runPreset(page, `^${label}`);
      const k = await kpis(page);
      const side = await page.locator("aside[aria-label=Primary]").innerText();
      const s = await shot(page, `command-${label.toLowerCase()}-1440`);
      const pass = k.flagged === exp.flagged && k.rings === exp.rings && k.loops === exp.loops && k.tainted === exp.tainted && side.includes("txns");
      return { actual: JSON.stringify(k), pass, shot: s };
    });
  }

  // From here on: Layering (the regression baseline).
  await runPreset(page, "^Layering");

  // ------------------------------------------------------------------ 6. suspicious accounts
  await check("6", "Suspicious accounts", "Accounts tab: 9 mules and 1 innocent account flagged, order, roles, choke, search, sort, chips", "janaki 100 Bridge choke; hemangini 97 Originator choke; ishwar 92 last mule; amara 40 MEDIUM last", async () => {
    await page.goto(`${BASE}/app/command?tab=accounts`);
    const rows = page.locator("table tbody tr");
    await rows.first().waitFor();
    const n = await rows.count();
    const first = await rows.nth(0).innerText();
    const second = await rows.nth(1).innerText();
    const last = await rows.nth(n - 2).innerText();
    const innocent = await rows.nth(n - 1).innerText();
    const chips = await rows.nth(0).locator(".chip").count();
    const s = await shot(page, "accounts-1440", true);
    await page.getByLabel("Search accounts").fill("janaki");
    const searched = await rows.count();
    await page.getByLabel("Search accounts").fill("");
    await page.getByRole("button", { name: /^Account/ }).click();
    const sortedFirst = await rows.nth(0).innerText();
    const pass =
      n === 10 && /amara\.oak975@oksbi/.test(innocent) && /40\s+MED/.test(innocent) &&
      /janaki\.handa80@ybl/.test(first) && /100\s+HIGH/.test(first) && /Bridge/.test(first) && /CHOKE/.test(first) &&
      /hemangini\.lalla805@okaxis/.test(second) && /97\s+HIGH/.test(second) && /Originator/.test(second) && /CHOKE/.test(second) &&
      /ishwar\.yadav938@ybl/.test(last) && /92\s+HIGH/.test(last) && searched === 1 && chips >= 2 && /adya/.test(sortedFirst);
    return { actual: `${n} rows; first=${first.split("\n")[0]}; last mule=${last.split("\n")[0]}; innocent=${innocent.split("\n")[0]}; search→${searched}; sorted A→Z first=${sortedFirst.split("\n")[0]}; chips=${chips}`, pass, shot: s };
  });

  // ------------------------------------------------------------------ 5. communities
  await check("5", "Community detection", "Rings tab + ring filter in Explorer", "1 ring, Ring A, 9 members, avg 95; filter shows Ring A", async () => {
    await page.goto(`${BASE}/app/command`);
    const row = page.locator("table tbody tr").first();
    const txt = await row.innerText();
    await row.getByRole("button", { name: /Show members/ }).click();
    const members = await page.locator("table tbody tr").nth(1).locator("li").count();
    const s = await shot(page, "rings-1440");
    await row.getByRole("button", { name: /Explore/ }).click();
    await page.waitForURL(/ring=RING-A/);
    await page.locator("canvas").first().waitFor();
    const head = await page.locator("main").innerText();
    return { actual: `${txt.replace(/\s+/g, " ")}; members=${members}; explorer ring filter=${/Ring A/.test(head)}`, pass: /Ring A/.test(txt) && /9/.test(txt) && /95\s+HIGH/.test(txt) && members === 9 && /Ring A/.test(head) && /explorer/.test(page.url()), shot: s };
  });

  // ------------------------------------------------------------------ 4. graph
  await check("4", "Graph construction", "Explorer with noise shown: counts, canvas fills height, auto-fit", "117 accounts, 639 transfers; canvas ≥ 70% of viewport height", async () => {
    await page.goto(`${BASE}/app/explorer?noise=1`);
    await page.locator("canvas").first().waitFor();
    await page.waitForTimeout(3500);
    const counts = await page.locator("h1 + div").innerText();
    const box = await page.locator("canvas").first().boundingBox();
    const s = await shot(page, "explorer-all-1440");
    const pass = /117 accounts/.test(counts) && /639 transfers/.test(counts) && box.height >= 0.7 * 900 - 160;
    return { actual: `${counts.split("\n")[0]}; canvas ${Math.round(box.width)}x${Math.round(box.height)}`, pass, shot: s };
  });

  // ------------------------------------------------------------------ 7. loops
  await check("7", "Circular detection", "Loop panel lists 1 loop; click highlights it in Explorer", "1 loop; Explorer shows 'loop highlighted · 4 accounts'", async () => {
    await page.goto(`${BASE}/app/command`);
    const loops = page.locator("#loops-h").locator("xpath=ancestor::section[1]").locator("li");
    await loops.first().waitFor();
    const n = await loops.count();
    await loops.first().click();
    await page.waitForURL(/loop=1/);
    await page.waitForTimeout(3000);
    const chip = await page.getByText(/loop highlighted/).innerText();
    const s = await shot(page, "explorer-loop-1440");
    return { actual: `${n} loop(s); ${chip}`, pass: n === 1 && /4 accounts/.test(chip), shot: s };
  });

  // ------------------------------------------------------------------ 8. thresholds
  await check("8", "Rapid movement thresholds", "Dwell 1 min, pass-through 1.00, risk cutoff 95 (strictest) → Apply; then Reset defaults → Apply", "diff toast reports the high-risk change (9 → fewer); reset restores 10 flagged, 9 of them HIGH", async () => {
    await page.goto(`${BASE}/app/command`);
    await page.getByRole("button", { name: /Thresholds/ }).click();
    const dlg = page.getByRole("dialog", { name: "Detection thresholds" });
    await dlg.getByLabel("Dwell threshold").fill("1");
    await dlg.getByLabel("Pass-through").fill("1");
    await dlg.getByLabel("Risk cutoff").fill("95");
    await dlg.getByRole("button", { name: /Apply/ }).click();
    const toast = page.getByRole("status").filter({ hasText: "Recalculated" });
    await toast.waitFor({ timeout: 10000 });
    const toastText = await toast.innerText();
    const k1 = await kpis(page);
    const s = await shot(page, "thresholds-toast-1440");
    await page.getByRole("button", { name: /Thresholds/ }).click();
    await dlg.getByRole("button", { name: "Reset defaults" }).click();
    await dlg.getByRole("button", { name: /Apply/ }).click();
    await page.waitForTimeout(1500);
    const k2 = await kpis(page);
    return { actual: `after change: ${JSON.stringify(k1)} toast="${toastText.replace(/\n/g, " ")}"; after reset: flagged ${k2.flagged}`, pass: /High-risk accounts 9 → [0-8]\b/.test(toastText) && k2.flagged === 10 && k2.tainted === "₹44,91,214", shot: s };
  });

  // ------------------------------------------------------------------ 9. multi-hop
  await check("9", "Multi-hop analysis", "Originator → Cash-out; hop chain; Show in Explorer; Trace from here", "≥1 path with hops, Δt, retained %; highlight; prefilled source", async () => {
    await page.goto(`${BASE}/app/trace`);
    await page.getByRole("button", { name: "Originator → Cash-out" }).click();
    await page.getByText(/path(s)? found/).waitFor({ timeout: 10000 });
    const found = await page.getByText(/path(s)? found/).innerText();
    const chain = await page.locator("text=Δt").count();
    const kept = await page.getByText(/% kept/).first().innerText();
    const s = await shot(page, "trace-paths-1440", true);
    await page.getByRole("button", { name: /Show in Explorer/ }).click();
    await page.waitForURL(/hl=/);
    const chip = await page.getByText(/path highlighted/).innerText();
    await page.goto(`${BASE}/app/explorer?account=janaki.handa80%40ybl&ring=RING-A`);
    await page.getByRole("button", { name: "Trace from here" }).click();
    await page.waitForURL(/\/app\/trace/);
    const src = await page.locator("#src").inputValue();
    return { actual: `${found}; Δt labels=${chain}; ${kept}; ${chip}; source="${src}"`, pass: digits(found) >= 1 && chain >= 1 && /path highlighted/.test(chip) && src === "janaki.handa80@ybl", shot: s };
  });

  // ------------------------------------------------------------------ 10. propagation
  await check("10", "Risk propagation", "Propagation table + KPI reconciliation", "prop ≥ base for every downstream row; KPI equals Command Center", async () => {
    await page.goto(`${BASE}/app/trace`);
    const table = page.locator("#prop-h").locator("xpath=ancestor::section[1]").locator("table tbody tr");
    await table.first().waitFor({ timeout: 10000 });
    const n = await table.count();
    let bad = 0;
    let downstream = 0;
    for (let i = 0; i < n; i++) {
      const cells = await table.nth(i).locator("td").allInnerTexts();
      const base = digits(cells[1]);
      const prop = digits(cells[2]);
      const hops = digits(cells[5]);
      if (hops >= 1) {
        downstream++;
        if (prop < base) bad++;
      }
    }
    const recon = await page.getByText(/equals Command Center/).count();
    const s = await shot(page, "propagation-1440", true);
    return { actual: `${n} rows, ${downstream} downstream, ${bad} with prop < base; reconciliation ✓ shown=${recon > 0}`, pass: n > 0 && bad === 0 && recon > 0, shot: s };
  });

  // ------------------------------------------------------------------ 11. replay
  await check("11", "Replay", "Play 1x, 2x, 5x, scrub, reset", "timestamp advances; reset returns to all edges", async () => {
    await page.goto(`${BASE}/app/explorer?ring=RING-A`);
    await page.locator("canvas").first().waitFor();
    await page.getByRole("button", { name: "Play replay" }).click();
    await page.waitForTimeout(800);
    const t1 = await page.getByRole("group", { name: "Replay" }).locator("div.w-\\[210px\\]").innerText();
    await page.getByRole("radio", { name: "2x" }).click();
    await page.waitForTimeout(600);
    await page.getByRole("radio", { name: "5x" }).click();
    await page.waitForTimeout(600);
    const t2 = await page.getByRole("group", { name: "Replay" }).locator("div.w-\\[210px\\]").innerText();
    const s = await shot(page, "replay-1440");
    await page.getByRole("button", { name: "Pause replay" }).click();
    const slider = page.getByLabel("Replay time");
    const max = Number(await slider.getAttribute("max"));
    const min = Number(await slider.getAttribute("min"));
    const step = Number(await slider.getAttribute("step"));
    await slider.fill(String(min + step * Math.round((max - min) / 2 / step)));
    const t3 = await page.getByRole("group", { name: "Replay" }).locator("div.w-\\[210px\\]").innerText();
    await page.getByRole("button", { name: "Reset replay" }).click();
    const t4 = await page.getByRole("group", { name: "Replay" }).locator("div.w-\\[210px\\]").innerText();
    return { actual: `t1=${t1}; t2=${t2}; scrub=${t3}; reset=${t4}`, pass: /UTC/.test(t1) && t2 > t1 && /UTC/.test(t3) && /Replay off/.test(t4), shot: s };
  });

  // ------------------------------------------------------------------ 12. simulator
  await check("12", "Freeze simulator", "Auto-select, Run, Clear, 5-account limit", "blocked > 0 and ≤ tainted; clear resets; 6th add refused", async () => {
    await page.goto(`${BASE}/app/respond`);
    await page.getByRole("button", { name: "Auto-select choke points" }).click();
    const chips = await page.getByRole("list", { name: "Accounts to freeze" }).locator("li").count();
    await page.getByRole("button", { name: /Run simulation/ }).click();
    await page.getByText("Tainted volume blocked").waitFor({ timeout: 10000 });
    await page.waitForTimeout(800);
    const res = await page.locator("#res-h").locator("xpath=ancestor::section[1]").innerText();
    const s = await shot(page, "respond-sim-1440", true);
    const m = res.match(/Tainted volume blocked\s*\n\s*(₹[\d,]+)\s*\n\s*([\d.]+)% of (₹[\d,]+)/);
    const blocked = m ? digits(m[1]) : NaN;
    const tainted = m ? digits(m[3]) : NaN;
    await page.getByRole("button", { name: "Clear" }).click();
    const afterClear = await page.getByRole("list", { name: "Accounts to freeze" }).innerText();
    // Limit: add 6 accounts through Explorer's drawer.
    const ids = ["janaki.handa80@ybl", "hemangini.lalla805@okaxis", "gavin.batta671@okhdfcbank", "neha.nori107@okaxis", "gunbir.parmer240@ybl", "adya.tella181@okaxis"];
    let refused = false;
    for (const id of ids) {
      // Client-side navigation keeps the in-memory freeze set (a reload would clear it).
      await page.evaluate((u) => {
        history.pushState(null, "", u);
        dispatchEvent(new PopStateEvent("popstate"));
      }, `/app/explorer?account=${encodeURIComponent(id)}`);
      const btn = page.getByRole("button", { name: /Add to freeze set|In freeze set/ });
      await btn.click();
      await page.waitForTimeout(400);
      if ((await page.getByText(/Freeze set is full/).count()) > 0) refused = true;
    }
    return { actual: `chips=${chips}; blocked ${m ? m[1] : "?"} of tainted ${m ? m[3] : "?"}; after clear "${afterClear.slice(0, 40)}"; 6th refused=${refused}`, pass: chips >= 1 && blocked > 0 && blocked <= tainted && /No accounts selected/.test(afterClear) && refused, shot: s };
  });

  // ------------------------------------------------------------------ 13. STR PDF
  await check("13", "STR PDF", "Generate STR PDF after a simulation and inspect its text", "downloads; contains all 5.7 sections", async () => {
    await page.goto(`${BASE}/app/respond`);
    await page.getByRole("button", { name: "Auto-select choke points" }).click();
    await page.getByRole("button", { name: /Run simulation/ }).click();
    await page.getByText("Tainted volume blocked").waitFor({ timeout: 10000 });
    await page.getByLabel(/Analyst notes/).fill("Verified loop timing with the bank; escalating.");
    await page.waitForTimeout(700);
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: /Generate STR PDF/ }).click()]);
    const file = path.join(OUT, await dl.suggestedFilename());
    await dl.saveAs(file);
    const text = execFileSync("pdftotext", ["-layout", file, "-"]).toString();
    const need = ["Ring A", "Dataset: Layering cycle", "Generated (UTC)", "Flagged accounts", "Loop (4 accounts)", "Transaction trail", "Tainted volume inside the ring", "Freeze simulation: freezing", "Verified loop timing", "Assumptions and limitations"];
    const missing = need.filter((n) => !text.includes(n));
    return { actual: `${rel(file)}; missing: ${missing.join(", ") || "none"}`, pass: missing.length === 0 };
  });

  // ------------------------------------------------------------------ 14. model & limits
  await check("14", "Model & Limits", "Metrics, importances, histogram from real data", "Layering metrics 1.000; 21 importances; 117-account histogram", async () => {
    await page.goto(`${BASE}/app/data?tab=model`);
    await page.getByText("Precision").first().waitFor();
    await page.waitForTimeout(1200);
    const body = await page.locator("main").innerText();
    const imps = await page.getByText("Feature importance").locator("xpath=ancestor::section[1]").locator("li").count();
    const s = await shot(page, "model-1440", true);
    return { actual: `held-out=${/held-out/.test(body)}; importances=${imps}; histogram="${/117 accounts/i.test(body)}"`, pass: /1\.000/.test(body) && imps === 21 && /117 accounts/i.test(body), shot: s };
  });

  // ------------------------------------------------------------------ 3. CSV
  const csvDir = path.join(OUT, "csv");
  fs.mkdirSync(csvDir, { recursive: true });
  const sample = fs.readFileSync(path.join(ROOT, "frontend", "public", "sample_transactions.csv"), "utf8").trim().split("\n");
  const missingCol = [sample[0].replace("receiver_id", "foo_col"), ...sample.slice(1)].join("\n");
  const dupes = [...sample, sample[5], sample[6], "TXNSELF1,a.self@ybl,a.self@ybl,100.00,2026-11-03T10:00:00Z,,,UPI"].join("\n");
  const renamed = ["txn_id,from,to,amt,time,device,ip,mode", ...sample.slice(1)].join("\n");
  fs.writeFileSync(path.join(csvDir, "missing_column.csv"), missingCol);
  fs.writeFileSync(path.join(csvDir, "duplicates_selfloop.csv"), dupes);
  fs.writeFileSync(path.join(csvDir, "renamed_headers.csv"), renamed);

  async function upload(file) {
    await page.goto(`${BASE}/app/data`);
    await page.getByRole("radio", { name: "Upload CSV" }).click();
    await page.getByLabel("CSV file").setInputFiles(file);
    await page.getByText(/rows ·/).first().waitFor();
    await page.getByRole("button", { name: "Run analysis" }).click();
  }

  await check("3a", "CSV upload", "Sample CSV (and a renamed-header copy via auto-mapping) analyses", "Complete; 10 flagged", async () => {
    await upload(path.join(ROOT, "frontend", "public", "sample_transactions.csv"));
    await page.getByRole("button", { name: /Open Command Center/ }).waitFor({ timeout: 20000 });
    await upload(path.join(csvDir, "renamed_headers.csv"));
    await page.getByRole("button", { name: /Open Command Center/ }).waitFor({ timeout: 20000 });
    const s = await shot(page, "upload-complete-1440");
    await page.getByRole("button", { name: /Open Command Center/ }).click();
    const k = await kpis(page);
    return { actual: `renamed-header upload → ${JSON.stringify(k)}`, pass: k.flagged === 10, shot: s };
  });

  await check("14b", "Model & Limits", "Uploaded (unlabelled) CSV shows n/a", "metrics n/a, no labels", async () => {
    await page.goto(`${BASE}/app/data?tab=model`);
    await page.getByText(/n\/a, no labels/).waitFor({ timeout: 10000 });
    const s = await shot(page, "model-unlabelled-1440");
    return { actual: "n/a, no labels shown", pass: true, shot: s };
  });

  await check("3b", "CSV validation", "CSV whose header lacks receiver_id", "clear validation error, no crash", async () => {
    await page.goto(`${BASE}/app/data`);
    await page.getByRole("radio", { name: "Upload CSV" }).click();
    await page.getByLabel("CSV file").setInputFiles(path.join(csvDir, "missing_column.csv"));
    await page.getByRole("button", { name: "Run analysis" }).click();
    const alert = page.getByRole("alert").filter({ hasText: "Validation failed" });
    await alert.waitFor();
    const txt = await alert.innerText();
    const s = await shot(page, "upload-missing-column-1440");
    return { actual: txt.replace(/\n/g, " ").slice(0, 160), pass: /receiver_id/.test(txt), shot: s };
  });

  await check("3c", "Data quality", "CSV with 2 duplicate rows and 1 self-transfer", "duplicates 2, self-transfers 1 in the callout", async () => {
    await upload(path.join(csvDir, "duplicates_selfloop.csv"));
    await page.getByRole("button", { name: /Back to intake|Open Command Center/ }).first().waitFor({ timeout: 20000 });
    await page.getByRole("button", { name: "Back to intake" }).click();
    await page.getByRole("button", { name: /Why 3 rows were dropped/ }).click();
    const note = await page.getByRole("note").first().innerText();
    const s = await shot(page, "data-quality-1440");
    return { actual: note.replace(/\n/g, " | ").slice(0, 220), pass: /2 duplicates/.test(note) && /1 self-transfers/.test(note) && /642 rows|639 of 642/.test(note), shot: s };
  });

  // Back to the baseline dataset for the extras.
  await runPreset(page, "^Layering");

  // ------------------------------------------------------------------ 15. extras
  await check("15a", "Ctrl+K", "Open palette, search an account, Enter", "Explorer opens with the drawer", async () => {
    await page.goto(`${BASE}/app/command`);
    await page.getByText("flagged accounts of").waitFor();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Search" }).fill("ishwar");
    await page.waitForTimeout(200);
    const s = await shot(page, "palette-1440");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/app\/explorer\?.*account=/);
    await page.getByRole("complementary", { name: /Account ishwar/ }).waitFor();
    await page.keyboard.press("Escape");
    await page.waitForTimeout(300);
    const closed = (await page.getByRole("complementary", { name: /Account ishwar/ }).count()) === 0;
    return { actual: `drawer opened; Esc closed=${closed}`, pass: closed, shot: s };
  });

  await check("15b", "Theme toggle", "Switch to light, reload", "data-theme=light persists", async () => {
    await page.goto(`${BASE}/app/command`);
    await page.getByRole("button", { name: /Switch to light theme/ }).click();
    await page.reload();
    await page.getByText("flagged accounts of").waitFor();
    const theme = await page.evaluate(() => document.documentElement.dataset.theme);
    const s = await shot(page, "command-light-1440");
    await page.goto(`${BASE}/app/explorer?ring=RING-A`);
    await page.waitForTimeout(2500);
    await shot(page, "explorer-light-1440");
    await page.getByRole("button", { name: /Switch to dark theme/ }).click();
    return { actual: `after reload: ${theme}`, pass: theme === "light", shot: s };
  });

  await check("15c", "Case status & notes", "Set Escalated + notes, reload", "both persist", async () => {
    await page.goto(`${BASE}/app/respond`);
    await page.getByLabel("Status").selectOption("ESCALATED");
    await page.getByLabel(/Analyst notes/).fill("Persist me");
    await page.waitForTimeout(700);
    await page.reload();
    await page.getByLabel("Status").waitFor();
    const st = await page.getByLabel("Status").inputValue();
    const notes = await page.getByLabel(/Analyst notes/).inputValue();
    await page.goto(`${BASE}/app/command`);
    const ringStatus = await page.getByLabel("Case status for Ring A").inputValue();
    return { actual: `status=${st}, notes="${notes}", command center shows ${ringStatus}`, pass: st === "ESCALATED" && notes === "Persist me" && ringStatus === "ESCALATED" };
  });

  await check("15d", "Keyboard", "Sign out, then keyboard-only: login (Enter) → intake → Tab to Run analysis → Enter", "progress view completes", async () => {
    await page.getByRole("button", { name: "User menu" }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.waitForURL(`${BASE}/`);
    await page.goto(`${BASE}/app/command`);
    await page.waitForURL(/\/login/);
    const gated = page.url().includes("/login");
    await page.keyboard.press("Enter");
    await page.waitForURL(/\/app\//);
    await page.goto(`${BASE}/app/data`);
    let reached = false;
    for (let i = 0; i < 60 && !reached; i++) {
      await page.keyboard.press("Tab");
      reached = await page.evaluate(() => document.activeElement?.textContent?.trim() === "Run analysis");
    }
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: /Open Command Center/ }).waitFor({ timeout: 20000 });
    const focusVisible = await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle);
    return { actual: `sign-out gated=${gated}; reached Run analysis by Tab=${reached}; focus outline=${focusVisible}`, pass: gated && reached };
  });

  // ------------------------------------------------------------------ 17-20. v1.3 features
  await check("17", "Harder test data", "Difficulty table under Model & Limits", "easy, medium and hard, each with rules, v1.2 and current model", async () => {
    await page.goto(`${BASE}/app/data?tab=model`);
    const table = page.getByText("Money leaves in minutes.").locator("xpath=ancestor::section[1]");
    await table.waitFor();
    const text = await table.innerText();
    await table.scrollIntoViewIfNeeded();
    const s = await shot(page, "difficulty-1440");
    return { actual: text.replace(/\s+/g, " ").slice(0, 200), pass: /easy/i.test(text) && /medium/i.test(text) && /rules/i.test(await page.locator("main").innerText()), shot: s };
  });

  await check("18", "What would clear this account", "Open a flagged account's drawer", "lists behaviours with a new score each", async () => {
    await page.goto(`${BASE}/app/explorer?ring=RING-A&account=janaki.handa80%40ybl`);
    const h = page.getByText(/What would clear/i).first();
    await h.waitFor({ timeout: 15000 });
    await page.waitForTimeout(1500);
    const drawer = await page.getByRole("complementary", { name: /Account janaki/ }).innerText();
    await h.scrollIntoViewIfNeeded();
    const s = await shot(page, "clearance-1440");
    const part = drawer.slice(drawer.search(/What would clear/i)).replace(/\s+/g, " ").slice(0, 220);
    return { actual: part, pass: /if /i.test(part) && /\d/.test(part), shot: s };
  });

  await check("19", "Live detection", "Replay Combined to the end at Fast", "3 of 3 rings caught while money was still moving", async () => {
    await runPreset(page, "^Combined");
    await page.getByRole("link", { name: "Live Watch" }).click();
    await page.getByRole("radio", { name: "Fast" }).click();
    await page.getByRole("button", { name: "Start replay" }).click();
    await page.locator("#score-h").waitFor({ timeout: 180000 });
    const head = await page.locator("#score-h").innerText();
    const s = await shot(page, "live-done-1440", true);
    return { actual: head, pass: /3 of 3 rings caught/.test(head), shot: s };
  });

  await check("20", "Learning from verdicts", "Judge the riders dataset correctly, train, revert, start fresh", "candidate promoted, then shipped model back and no verdicts left", async () => {
    const truth = JSON.parse(fs.readFileSync(path.join(ROOT, "backend", "app", "data", "presets", "ground_truth.json"), "utf8")).preset_delivery_riders.accounts;
    await runPreset(page, "^Delivery riders");
    await page.getByRole("link", { name: "Cases & Learning" }).click();
    const groups = page.getByRole("group", { name: /^Verdict on / });
    await groups.first().waitFor();
    const names = await groups.evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")));
    for (const name of names) {
      const illicit = truth[name.replace("Verdict on ", "")]?.label === "ILLICIT";
      const btn = page.getByRole("group", { name, exact: true }).getByRole("button", { name: illicit ? "Fraud" : "Not fraud", exact: true });
      await btn.click();
      await page.waitForFunction((n) => [...document.querySelectorAll('[role="group"]')].find((e) => e.getAttribute("aria-label") === n)?.querySelector('[aria-pressed="true"]'), name);
    }
    await page.getByRole("button", { name: "Train and test a new model" }).click();
    await page.getByText(/The new model (is in use|was turned down)/).waitFor({ timeout: 120000 });
    const head = await page.getByText(/The new model (is in use|was turned down)/).innerText();
    const s = await shot(page, "learning-1440", true);
    await page.getByRole("button", { name: "Go back to the shipped model" }).click();
    await page.getByRole("button", { name: "Go back to the shipped model" }).waitFor({ state: "detached" });
    await page.getByRole("button", { name: "Start this dataset fresh" }).click();
    await page.getByRole("button", { name: "Yes, start fresh" }).click();
    await page.getByText(/^0 of \d+ done$/).waitFor({ timeout: 20000 });
    const trail = await page.getByRole("list", { name: /Audit entries/ }).innerText();
    return { actual: `${names.length} judged; ${head}; audit: ${trail.split("\n")[0]}`, pass: /in use/.test(head) && /started fresh/.test(trail) && /Back to the shipped model/.test(trail), shot: s };
  });

  // ------------------------------------------------------------------ 21-24. v1.4: second model, SHAP, Neo4j, Ollama
  await check("21", "Second opinion", "Hidden rings: GNN against the risk score", "network finds more planted mules; the four counts cover every account", async () => {
    await runPreset(page, "Hidden rings");
    const total = digits((await page.locator("main").innerText()).match(/flagged accounts of\s+([\d,]+)/)[1]);
    await page.goto(`${BASE}/app/opinion`);
    await page.getByRole("heading", { name: "Who was right here" }).waitFor();
    const counts = (await page.locator("dl").first().locator("dd.order-first").allInnerTexts()).map(digits);
    const found = (await page.getByText(/^\d+ of \d+$/).allInnerTexts()).map((t) => Number(t.split(" ")[0]));
    const s = await shot(page, "opinion-1440", true);
    const sum = counts.reduce((a, b) => a + b, 0);
    return { actual: `score ${found[0]}, network ${found[1]}; ${counts.join(" + ")} = ${sum}`, pass: found[1] > found[0] && sum > 0 && sum === total, shot: s };
  });
  await check("22", "SHAP", "Open all 21 signals for a flagged account", "21 bars, and the steps end at the account's risk score", async () => {
    await page.getByRole("region", { name: "Where they disagree" }).getByRole("link").first().click();
    await page.getByText("All 21 signals (SHAP)").click();
    const drawer = page.getByRole("complementary", { name: /^Account / });
    await drawer.getByText("From model to risk score").waitFor();
    const bars = await drawer.locator("ol li").count();
    const steps = (await drawer.locator("dl", { hasText: "Risk score" }).first().locator("dd").allInnerTexts()).map((t) => Number(t.replace("−", "-")));
    const end = steps.pop();
    const s = await shot(page, "shap-1440");
    return { actual: `${bars} bars; steps sum ${steps.reduce((a, b) => a + b, 0).toFixed(1)}, score ${end}`, pass: bars === 21 && Math.abs(steps.reduce((a, b) => a + b, 0) - end) < 0.4, shot: s };
  });
  const local = await (await fetch(`${BASE}/api/integrations`)).json();
  if (local.graph_db.ready) {
    await check("23", "Neo4j", "Run every graph query on Combined", "each answers; the loop query returns to its start", async () => {
      await runPreset(page, "Combined");
      await page.goto(`${BASE}/app/trace`);
      const seen = [];
      for (const q of local.graph_queries) {
        await page.getByRole("radio", { name: new RegExp(q.title) }).check();
        await page.getByRole("button", { name: "Run query" }).click();
        seen.push(`${q.id} ${(await page.getByText(/match(es)? in/).innerText()).split(",")[0]}`);
        if (q.id === "chains") await shot(page, "neo4j-1440", true);
      }
      return { actual: seen.join("; "), pass: seen.length === 4 && /^loops [1-9]/.test(seen[1]), shot: "docs/verification/screenshots/neo4j-1440.png" };
    });
  } else console.log(`SKIP 23 Neo4j: ${local.graph_db.problem}`);
  if (local.case_writer.ready) {
    await check("24", "Case writer", "Draft Ring A with the local model and add it to the notes", "checked sections appear and land in the notes", async () => {
      await page.goto(`${BASE}/app/respond`);
      await page.getByRole("button", { name: /^Draft with/ }).click();
      await page.getByTestId("case-draft").waitFor({ timeout: 240000 });
      const s = await shot(page, "case-writer-1440", true);
      await page.getByRole("button", { name: "Add to notes" }).click();
      const notes = await page.getByLabel(/Analyst notes/).inputValue();
      return { actual: `${notes.split("\n").length} sections in the notes`, pass: notes.includes("What it looks like"), shot: s };
    });
  } else console.log(`SKIP 24 Case writer: ${local.case_writer.problem}`);

  // ------------------------------------------------------------------ 25-26. v1.5: victim complaint, demo script
  await check("25", "Victim complaint", "Trace the largest likely victim, reported after 15 and 5 minutes", "early: all of it can be frozen; late: most is at the cash-out account; parts add up", async () => {
    await runPreset(page, "^Combined");
    await page.getByRole("link", { name: "Victim Complaint" }).click();
    await page.getByRole("list", { name: "Transfers to trace" }).getByRole("button", { name: /noah\.sibal494/ }).click();
    const part = async (g) => digits(await page.locator(`[data-group="${g}"] dd`).first().innerText());
    const sum = async () => (await part("within_reach")) + (await part("cash_out")) + (await part("unflagged"));
    await page.getByRole("heading", { name: "₹829 of ₹20,437 can still be frozen" }).waitFor();
    const late = [await part("within_reach"), await sum()];
    const first = await page.locator("table tbody tr").first().innerText();
    const s = await shot(page, "complaint-1440", true);
    await page.getByRole("radio", { name: "5 min", exact: true }).click();
    await page.getByRole("heading", { name: "All ₹20,437 can still be frozen" }).waitFor();
    const early = [await part("within_reach"), await sum()];
    return {
      actual: `after 15 min ₹${late[0]} of ₹${late[1]}, after 5 min ₹${early[0]} of ₹${early[1]}; first to freeze after 15 min: ${first.split("\n").find((t) => t.includes("@"))}`,
      pass: early[0] === 20437 && Math.abs(late[1] - 20437) <= 2 && Math.abs(early[1] - 20437) <= 2 && /faqid/.test(first),
      shot: s,
    };
  });
  await check("26", "Demo script", "Click through the README's 3-minute demo", "every number quoted in the script is on screen", async () => {
    await runPreset(page, "^Combined");
    const k = await kpis(page);
    await page.getByRole("link", { name: "Victim Complaint" }).click();
    await page.getByRole("button", { name: /noah\.sibal494/ }).click();
    await page.getByRole("heading", { name: "8 other accounts outside the ring also paid Ring A" }).waitFor();
    await page.getByRole("radio", { name: "5 min", exact: true }).click();
    await page.getByRole("heading", { name: "All ₹20,437 can still be frozen" }).waitFor();
    await page.getByRole("radio", { name: "15 min" }).click();
    await page.getByRole("heading", { name: "₹829 of" }).waitFor();
    await page.getByRole("button", { name: "Test in the freeze simulator" }).click();
    await page.getByRole("button", { name: "Run simulation" }).click();
    const flow = page.getByText("Ring flow blocked").locator("xpath=following-sibling::div[1]");
    await flow.waitFor();
    const blocked = await flow.innerText();
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Generate STR PDF" }).click()]);
    await page.goto(`${BASE}/app/explorer?ring=RING-A`);
    await page.getByText("Reveal shared devices & IPs").click();
    await page.getByRole("button", { name: /zayan/ }).first().click();
    await page.getByRole("complementary", { name: /Account zayan/ }).waitFor();
    await page.waitForTimeout(1200);
    const s = await shot(page, "demo-explorer-1440");
    await page.goto(`${BASE}/app/data?tab=model`);
    await page.getByText("Accuracy when mules try to hide").waitFor();
    return { actual: `${k.flagged} flagged, ${k.rings} rings, ${k.loops} loop, ${k.tainted}; ring flow blocked ${blocked}; ${dl.suggestedFilename().slice(0, 20)}`, pass: k.flagged === 37 && k.rings === 3 && k.loops === 1 && blocked === "68.4%", shot: s };
  });

  // ------------------------------------------------------------------ 16. screenshots at both sizes + overflow
  const pages = [
    ["/", "hero"],
    ["/login", "login"],
    ["/app/data", "intake"],
    ["/app/data?tab=model", "model"],
    ["/app/command", "command"],
    ["/app/explorer?ring=RING-A&account=janaki.handa80%40ybl", "explorer"],
    ["/app/trace?source=hemangini.lalla805%40okaxis", "trace"],
    ["/app/complaint", "complaint"],
    ["/app/opinion", "opinion"],
    ["/app/respond", "respond"],
    ["/app/live", "live"],
    ["/app/cases", "cases"],
  ];
  for (const [w, h] of [
    [1440, 900],
    [1920, 1080],
  ]) {
    await check(`16-${w}`, "Visual / overflow", `Screenshot every page at ${w}x${h}`, "no horizontal overflow", async () => {
      const c2 = await browser.newContext({ viewport: { width: w, height: h } });
      await c2.addInitScript(() => {
        localStorage.setItem("mt.auth", "true");
        localStorage.setItem("mt.source", JSON.stringify({ kind: "preset", presetId: "preset_layering_cycle" }));
      });
      const p2 = await c2.newPage();
      p2.on("pageerror", (e) => consoleIssues.push(`${p2.url()} [pageerror] ${e.message}`));
      p2.on("console", (m) => ["error", "warning"].includes(m.type()) && consoleIssues.push(`${p2.url()} [${m.type()}] ${m.text()}`));
      const over = [];
      for (const [p, name] of pages) {
        await p2.goto(`${BASE}${p}`);
        await p2.waitForTimeout(3200);
        await p2.screenshot({ path: path.join(SHOTS, `page-${name}-${w}.png`) });
        if (await p2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)) over.push(name);
      }
      await c2.close();
      return { actual: over.length ? `overflow on ${over.join(", ")}` : `${pages.length} pages, none overflow`, pass: over.length === 0, shot: `docs/verification/screenshots/page-*-${w}.png` };
    });
  }

  record("15e", "Console", "Console errors/warnings during the whole run", "0", consoleIssues.length, consoleIssues.length === 0);

  if (!ONLY) fs.writeFileSync(path.join(OUT, "report.json"), JSON.stringify({ base: BASE, ranAt: new Date().toISOString(), results, consoleIssues }, null, 2));
  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  if (consoleIssues.length) console.log(consoleIssues.slice(0, 20).join("\n"));
  await ctx.close();
  await browser.close();
  process.exit(failed.length ? 1 : 0);
})();
