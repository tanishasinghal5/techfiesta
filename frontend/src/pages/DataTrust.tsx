/** Data & Trust: Data Intake (dataset picker, CSV upload, pipeline progress) and Model & Limits. */
import { useEffect, useMemo, useRef, useState } from "react";

import { navigate, pageHref, patchQuery, useRoute } from "../app/router";
import {
  DEFAULT_PRESET,
  runAnalysis,
  sourceLabel,
  toErrorInfo,
  useStore,
  type ErrorInfo,
} from "../app/store";
import { IconCheck, IconDownload, IconFile, IconUpload, IconX } from "../components/icons";
import { RingSketch } from "../components/RingSketch";
import { SequenceStrip, type Bar } from "../components/SequenceStrip";
import { Callout, Disclosure, Segmented, Spinner, Tabs, Title } from "../components/ui";
import {
  CANONICAL,
  COLUMN_DOC,
  autoMap,
  isCanonical,
  missingRequired,
  parseCsv,
  toCanonicalCsv,
  type CanonicalColumn,
  type Mapping,
} from "../lib/csv";
import { formatCount, formatMs, presetShortName } from "../lib/format";
import { PATTERNS, type PatternId } from "../lib/patterns";
import { isAbortError, MAX_UPLOAD_BYTES } from "../services/apiClient";
import type { AnalysisResult, StoredSource } from "../types/api";
import { ModelLimits } from "./ModelLimits";

const PRESET_BLURB: Record<string, string> = {
  combined_demo: "Background traffic, 5 merchants and all three planted rings in one log.",
  preset_smurfing: "One originator fans out to 12 mules that fan in to 2 cash-outs.",
  preset_layering_cycle: "A 4-account loop back to the originator, then a decaying 5-hop chain.",
  preset_shared_device: "Three mule pairs sharing devices and an IP, draining into a collector.",
  preset_hidden_rings: "The same three rings, in hiding: normal spending, hours of waiting and split transfers. Expect misses.",
  preset_delivery_riders: "All three rings plus 12 honest delivery riders, who pass customers' cash on as fast as mules do.",
};
const PRESET_ORDER = ["combined_demo", "preset_smurfing", "preset_layering_cycle", "preset_shared_device", "preset_hidden_rings", "preset_delivery_riders"];

const PRESET_SHAPES: Record<string, PatternId[]> = {
  combined_demo: ["fan", "loop", "device"],
  preset_smurfing: ["fan"],
  preset_layering_cycle: ["loop"],
  preset_shared_device: ["device"],
  preset_hidden_rings: ["fan", "loop", "device"],
  preset_delivery_riders: ["fan", "loop", "device"],
};

/** The planted ring(s) a dataset contains, drawn to the generator's shape. */
function PresetSketch({ id }: { id: string }) {
  const shapes = PRESET_SHAPES[id] ?? [];
  return (
    <span className="flex h-[104px] items-center justify-center gap-2">
      {shapes.map((s) => (
        <RingSketch key={s} shape={PATTERNS[s]} width={shapes.length > 1 ? 104 : 190} height={104} r={shapes.length > 1 ? 2.4 : 3.2} className="h-full min-w-0" />
      ))}
    </span>
  );
}

// --------------------------------------------------------------------------- pipeline steps

export interface StepInfo {
  id: number;
  name: string;
  ms: number;
  count: string;
}

export function pipelineSteps(result: AnalysisResult): StepInfo[] {
  const t = result.summary.stage_timings_ms;
  const g = (k: string) => t[k] ?? 0;
  const q = result.summary.data_quality;
  const th = result.summary.thresholds;
  const pairs = new Set(result.edges.map((e) => `${e.source}\u0000${e.target}`)).size;
  const fast = result.nodes.filter(
    (n) => n.metrics.avg_dwell_mins < th.dwell_threshold_mins && n.metrics.pass_through_ratio > th.pass_through_threshold,
  ).length;
  const choke = result.nodes.filter((n) => n.is_choke_point).length;
  return [
    { id: 1, name: "Validate", ms: g("csv_load"), count: `${formatCount(q.rows_kept)} of ${formatCount(q.rows_received)} rows kept` },
    {
      id: 2,
      name: "Build graph",
      ms: g("graph_build") + g("base_features"),
      count: `${formatCount(result.summary.total_accounts)} accounts · ${formatCount(pairs)} links · ${result.device_links.length} device/IP links`,
    },
    { id: 3, name: "Detect communities (Louvain)", ms: g("communities"), count: `${result.summary.detected_rings} fraud ring${result.summary.detected_rings === 1 ? "" : "s"}` },
    {
      id: 4,
      name: "Find loops and fast pass-through",
      ms: g("cycle_detection") + g("pattern_detection"),
      count: `${result.summary.detected_cycles} flagged loop${result.summary.detected_cycles === 1 ? "" : "s"} · ${fast} fast pass-through accounts`,
    },
    {
      id: 5,
      name: "Score (mule-xgb) and propagate risk",
      ms: g("ml_scoring") + g("choke_points") + g("serialisation"),
      count: `${result.summary.flagged_accounts} flagged · ${choke} choke points`,
    },
  ];
}

const STEP_NAMES = [
  "Validate",
  "Build graph",
  "Detect communities (Louvain)",
  "Find loops and fast pass-through",
  "Score (mule-xgb) and propagate risk",
];
const MIN_STEP_MS = 350;
const BARS = 65;

type RunState =
  | { phase: "running"; label: string; mode: string; startedAt: number }
  | { phase: "revealing" | "complete"; label: string; mode: string; startedAt: number; result: AnalysisResult; roundTripMs: number }
  | { phase: "error"; label: string; mode: string; startedAt: number; error: ErrorInfo }
  | { phase: "cancelled"; label: string; mode: string; startedAt: number };

function ProgressView({ run, revealed, onCancel, onBack }: { run: RunState; revealed: number; onCancel: () => void; onBack: () => void }) {
  const steps = "result" in run ? pipelineSteps(run.result) : null;
  const done = run.phase === "complete";
  const pct = Math.round((revealed / 5) * 100);
  const current = run.phase === "running" ? STEP_NAMES[0] : steps && revealed < 5 ? STEP_NAMES[revealed] : done ? "All steps complete" : "";
  const filled = Math.round((revealed / 5) * BARS);
  const bars: Bar[] = Array.from({ length: BARS }, (_, i) => ({ h: 1, state: i < filled ? "on" : "off" }));
  const status =
    run.phase === "error" ? "Failed" : run.phase === "cancelled" ? "Cancelled" : done ? "Complete" : "Running";
  const statusClass = run.phase === "error" ? "text-risk-high" : done ? "text-risk-fp" : "text-accent";

  return (
    <div className="mx-auto max-w-[1040px] px-8 py-10">
      <h1 className="page-title">Analysis progress</h1>
      <div className="mt-5 grid grid-cols-3 items-baseline">
        <div>
          <div className={`text-[16px] font-semibold ${statusClass}`} role="status">
            {status}
          </div>
          <div className="text-[15px] text-dim">
            {run.label} · {run.mode}
          </div>
        </div>
        <div className="text-center text-[16px]">{current}</div>
        <div className="text-right font-data text-[16px] tabular">{pct}%</div>
      </div>
      <div className="relative mt-6">
        <SequenceStrip bars={bars} height={70} gap={4} align="stretch" label={`Pipeline progress ${pct}%`} />
        {run.phase === "running" ? (
          <div className="pulse absolute inset-y-0 left-0 w-[6px] rounded-[1px] bg-accent" aria-hidden="true" />
        ) : null}
      </div>
      <div className="mt-3 text-[15px] text-dim">
        {run.phase === "running"
          ? "Waiting for the backend. Timings below are measured on the server, step by step."
          : "result" in run
            ? `Server time ${formatMs(run.result.summary.processing_time_ms)} · round trip ${formatMs(run.roundTripMs)} · run ${run.result.session_id.slice(0, 8)}`
            : run.phase === "cancelled"
              ? "The request was aborted. Nothing was changed."
              : ""}
      </div>

      <ol className="mt-8 border-t border-line">
        {STEP_NAMES.map((name, i) => {
          const info = steps?.[i];
          const shown = info && i < revealed;
          const active = !shown && ((run.phase === "running" && i === 0) || (run.phase === "revealing" && i === revealed));
          return (
            <li key={name} className="grid grid-cols-[28px_1fr_auto] items-center gap-4 border-b border-line py-3.5">
              <span
                className={`grid h-6 w-6 place-items-center rounded-full border ${
                  shown ? "border-risk-fp/50 bg-risk-fp/15 text-risk-fp" : active ? "border-accent text-accent" : "border-line text-faint"
                }`}
                aria-hidden="true"
              >
                {shown ? <IconCheck size={14} /> : active ? <Spinner size={12} /> : <span className="font-data text-[13px]">{i + 1}</span>}
              </span>
              <div>
                <div className={shown || active ? "font-medium" : "text-dim"}>
                  {name}
                </div>
                <div className="font-data text-[13.5px] text-dim">{shown ? info.count : active ? "running…" : "pending"}</div>
              </div>
              <div className="font-data text-[14px] tabular text-dim">{shown ? formatMs(info.ms) : "–"}</div>
            </li>
          );
        })}
      </ol>

      {run.phase === "error" ? (
        <div className="mt-6">
          <ValidationError error={run.error} />
        </div>
      ) : null}

      <div className="mt-8 flex items-center gap-3">
        {run.phase === "running" ? (
          <button type="button" className="btn" onClick={onCancel}>
            Cancel analysis
          </button>
        ) : null}
        {done ? (
          <>
            <button type="button" className="btn-primary" onClick={() => navigate(pageHref("command"))} autoFocus>
              Open Command Center
            </button>
            <span className="font-data text-[14px] text-dim">Total {formatMs(run.result.summary.processing_time_ms)}</span>
          </>
        ) : null}
        {run.phase === "error" || run.phase === "cancelled" || done ? (
          <button type="button" className="btn-ghost" onClick={onBack}>
            Back to intake
          </button>
        ) : null}
      </div>
    </div>
  );
}

function ValidationError({ error }: { error: ErrorInfo }) {
  return (
    <div role="alert" className="rounded-md border border-risk-high/40 bg-risk-high/10 px-5 py-4" style={{ borderLeft: "3px solid rgb(var(--risk-high))" }}>
      <div className="font-semibold text-risk-high">Validation failed: {error.title}</div>
      {error.problems.length ? (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 font-data text-[13.5px] text-ink/85">
          {error.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      ) : null}
      <div className="mt-2 font-data text-[13px] text-dim">code {error.code}</div>
    </div>
  );
}

// --------------------------------------------------------------------------- quality callout

function QualityCallout({ result, label }: { result: AnalysisResult; label: string }) {
  const q = result.summary.data_quality;
  const dropped = q.rows_received - q.rows_kept;
  const flagged = q.unknown_channel_remapped;
  const synthetic = result.summary.source_id !== null && result.summary.source_id !== undefined;
  const chips: string[] = [];
  if (synthetic) chips.push("synthetic data", "planted rings");
  if (q.duplicates_dropped) chips.push(`${q.duplicates_dropped} duplicates`);
  if (q.self_transfers_dropped) chips.push(`${q.self_transfers_dropped} self-transfers`);
  if (flagged) chips.push(`${flagged} channel remapped`);
  if (!chips.length) chips.push("0 rows dropped");
  return (
    <Callout
      title={synthetic ? "Synthetic dataset" : dropped || flagged ? "Data-quality notes" : "Clean upload"}
      chips={chips}
      action={
        <button type="button" className="btn btn-sm" onClick={() => navigate(pageHref("data", { tab: "model" }))}>
          Model &amp; Limits
        </button>
      }
    >
      <p>
        {label}: {formatCount(q.rows_kept)} of {formatCount(q.rows_received)} rows analysed.{" "}
        {synthetic ? "Generated by the MuleTrace generator; results show the method on planted patterns, not real-world accuracy." : null}
      </p>
      <Disclosure summary={<span className="text-[15px]">Why {dropped + flagged} rows were dropped or flagged</span>}>
        <table className="w-full max-w-lg text-[14px]">
          <tbody className="font-data">
            {[
              ["Duplicate transaction_id (first kept)", q.duplicates_dropped, "dropped"],
              ["Self-transfers (sender = receiver)", q.self_transfers_dropped, "dropped"],
              ["Unknown channel (set to OTHER)", q.unknown_channel_remapped, "kept, flagged"],
              ["Missing or unparsable timestamps", 0, "file rejected if any"],
              ["Non-positive amounts", 0, "file rejected if any"],
            ].map(([k, v, note]) => (
              <tr key={String(k)} className="border-b border-warn-line/20">
                <td className="py-1.5 pr-4 font-sans text-ink/85">{k}</td>
                <td className="py-1.5 pr-4 text-right tabular text-ink">{v}</td>
                <td className="py-1.5 text-dim">{note}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="mt-2 text-[13.5px]">
          Rows with a bad timestamp, a non-numeric or non-positive amount, or a missing id fail validation with their line
          numbers, so they never reach the graph.
        </p>
      </Disclosure>
    </Callout>
  );
}

// --------------------------------------------------------------------------- intake

interface UploadState {
  file: File;
  rows: string[][];
  mapping: Mapping;
  canonical: boolean;
}

function Intake({ onRun }: { onRun: (source: StoredSource, file: File | undefined, label: string, mode: string) => void }) {
  const presets = useStore((s) => s.presets);
  const source = useStore((s) => s.source);
  const result = useStore((s) => s.result);
  const backendDown = useStore((s) => s.backendDown);
  const [mode, setMode] = useState<"preset" | "upload">(source?.kind === "upload" ? "upload" : "preset");
  const [preset, setPreset] = useState(source?.kind === "preset" ? source.presetId : DEFAULT_PRESET);
  const [upload, setUpload] = useState<UploadState | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  const ordered = useMemo(
    () => (presets ? [...presets].sort((a, b) => PRESET_ORDER.indexOf(a.id) - PRESET_ORDER.indexOf(b.id)) : null),
    [presets],
  );

  const readFile = async (file: File) => {
    setUploadError(null);
    if (!/\.csv$/i.test(file.name)) return setUploadError("Only .csv files can be analysed.");
    if (file.size === 0) return setUploadError("The file is empty.");
    if (file.size > MAX_UPLOAD_BYTES) return setUploadError("The file is larger than the 10 MB limit.");
    const text = await file.text();
    const rows = parseCsv(text);
    if (rows.length < 2) return setUploadError("The file has no data rows.");
    const header = rows[0]!;
    setUpload({ file, rows, mapping: autoMap(header), canonical: isCanonical(header) });
    setMode("upload");
  };

  const missing = upload ? missingRequired(upload.mapping) : [];

  const run = async () => {
    if (mode === "preset") {
      onRun({ kind: "preset", presetId: preset }, undefined, ordered?.find((p) => p.id === preset)?.name ?? preset, "Built-in dataset");
      return;
    }
    if (!upload) return setUploadError("Choose a CSV file first.");
    if (missing.length) return setUploadError(`Map a column to: ${missing.join(", ")}.`);
    const csv = upload.canonical ? await upload.file.text() : toCanonicalCsv(upload.rows, upload.mapping);
    const file = upload.canonical ? upload.file : new File([csv], upload.file.name, { type: "text/csv" });
    onRun({ kind: "upload", name: upload.file.name, csv }, file, upload.file.name, upload.canonical ? "Uploaded CSV" : "Uploaded CSV · columns remapped");
  };

  const header = upload?.rows[0] ?? [];

  return (
    <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10 pb-20 pt-10">
      <div className="flex flex-wrap items-end justify-between gap-6">
        <div>
          <Title>Choose transactions to analyse</Title>
          <p className="mt-4 max-w-2xl text-[16px] text-dim">
            Pick a built-in dataset or upload transactions. The pipeline validates every row, builds the graph and scores
            each account. Nothing leaves this machine.
          </p>
        </div>
      </div>

      {result && source ? (
        <div className="mt-8">
          <QualityCallout result={result} label={sourceLabel(source, presets)} />
        </div>
      ) : null}

      <div className="mt-10 grid gap-x-16 gap-y-12 lg:grid-cols-[1.45fr_1fr]">
        <section aria-labelledby="intake-h">
          <h2 id="intake-h" className="text-[26px] font-semibold">
            Import transactions
          </h2>
          <div className="mt-5 flex items-center justify-between gap-4">
            <span className="label mb-0">Source</span>
            <Segmented
              label="Source"
              value={mode}
              onChange={setMode}
              options={[
                { id: "preset", label: "Built-in" },
                { id: "upload", label: "Upload CSV" },
              ]}
            />
          </div>

          {mode === "preset" ? (
            <fieldset className="mt-4">
              <legend className="sr-only">Built-in datasets</legend>
              <div className="grid gap-3 sm:grid-cols-2">
                {ordered
                  ? ordered.map((p) => {
                      const checked = p.id === preset;
                      return (
                        <label
                          key={p.id}
                          className={`sketch-host flex cursor-pointer flex-col rounded-md border-2 p-4 transition-colors has-[:focus-visible]:outline has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent ${checked ? "border-accent bg-surface2" : "border-transparent bg-surface hover:bg-surface2"}`}
                        >
                          <PresetSketch id={p.id} />
                          <span className="mt-3 flex items-baseline gap-2.5">
                            <input type="radio" name="preset" value={p.id} checked={checked} onChange={() => setPreset(p.id)} className="translate-y-[1px] accent-[rgb(var(--accent))]" />
                            <span className="text-[18px] font-semibold">{presetShortName(p.id)}</span>
                            <span className="tabular ml-auto text-[14px] text-dim">{formatCount(p.transaction_count)} transfers</span>
                          </span>
                          <span className="mt-1 block text-[15px] leading-snug text-dim">{PRESET_BLURB[p.id] ?? p.description}</span>
                        </label>
                      );
                    })
                  : backendDown
                    ? <div className="px-4 py-5 text-[15px] text-dim">The dataset list needs the backend. Start the API and retry.</div>
                    : PRESET_ORDER.map((id) => <div key={id} className="skeleton h-[220px]" />)}
              </div>
              <div className="mt-2 text-[14px] text-dim">Synthetic data from the MuleTrace generator (seed 42), with planted rings and labels.</div>
            </fieldset>
          ) : (
            <div className="mt-4">
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragging(true);
                }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  const f = e.dataTransfer.files[0];
                  if (f) void readFile(f);
                }}
                className={`flex flex-col items-center justify-center rounded-md border-2 border-dashed px-6 py-10 text-center transition-colors ${
                  dragging ? "border-accent bg-accent/5" : "border-line"
                }`}
              >
                <IconUpload size={20} className="text-dim" />
                <button type="button" className="mt-2 font-medium underline decoration-line underline-offset-4 hover:decoration-ink" onClick={() => fileInput.current?.click()}>
                  Choose or drop a transaction CSV
                </button>
                <div className="mt-1 text-[14px] text-dim">Up to 10 MB and 50,000 rows. Parsed locally, validated by the API.</div>
                <input
                  ref={fileInput}
                  type="file"
                  accept=".csv,text/csv"
                  className="sr-only"
                  aria-label="CSV file"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void readFile(f);
                    e.target.value = "";
                  }}
                />
              </div>
              <a href="/sample_transactions.csv" download className="mt-2 inline-flex items-center gap-1.5 text-[14px] font-semibold text-accent hover:underline">
                <IconDownload size={14} /> Download sample CSV (639 rows, layering ring)
              </a>

              {upload ? (
                <div className="mt-5 rounded-md border border-line">
                  <div className="flex items-center justify-between border-b border-line px-4 py-3">
                    <span className="flex items-center gap-2 font-medium">
                      <IconFile size={16} /> {upload.file.name}
                      <span className="font-data text-[13.5px] text-dim">
                        {formatCount(upload.rows.length - 1)} rows · {header.length} columns
                      </span>
                    </span>
                    <button type="button" className="btn-ghost h-8 px-2" onClick={() => setUpload(null)} aria-label="Remove file">
                      <IconX size={15} />
                    </button>
                  </div>
                  <div className="px-4 py-3">
                    <div className="caption mb-2">Column mapping {upload.canonical ? "· exact match" : "· auto-detected"}</div>
                    <table className="w-full text-[14px]">
                      <thead>
                        <tr>
                          <th className="th pl-0">Field</th>
                          <th className="th">Your column</th>
                          <th className="th">First value</th>
                        </tr>
                      </thead>
                      <tbody>
                        {CANONICAL.map((col) => {
                          const idx = upload.mapping[col];
                          const req = COLUMN_DOC[col].required;
                          return (
                            <tr key={col}>
                              <td className="td pl-0 font-data">
                                {col}
                                {req ? <span className="text-risk-high"> *</span> : <span className="text-faint"> opt</span>}
                              </td>
                              <td className="td">
                                <select
                                  className={`select w-full ${req && idx === null ? "border-risk-high" : ""}`}
                                  aria-label={`Column for ${col}`}
                                  value={idx === null ? "" : String(idx)}
                                  onChange={(e) =>
                                    setUpload({
                                      ...upload,
                                      canonical: false,
                                      mapping: { ...upload.mapping, [col]: e.target.value === "" ? null : Number(e.target.value) } as Mapping,
                                    })
                                  }
                                >
                                  <option value="">{req ? "— choose —" : "— not provided —"}</option>
                                  {header.map((h, i) => (
                                    <option key={`${h}-${i}`} value={i}>
                                      {h}
                                    </option>
                                  ))}
                                </select>
                              </td>
                              <td className="td max-w-[180px] truncate font-data text-dim" title={idx === null ? "" : upload.rows[1]?.[idx]}>
                                {idx === null ? "–" : (upload.rows[1]?.[idx] ?? "")}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              ) : null}
            </div>
          )}

          {uploadError ? (
            <div className="mt-4">
              <ValidationError error={{ title: uploadError, problems: missing.map((m) => `required column "${m}" is not mapped`), code: "CLIENT_CHECK" }} />
            </div>
          ) : null}

          <div className="mt-3 text-[14.5px] text-dim">
            {mode === "preset"
              ? "Runs the full pipeline: validate, graph, Louvain, loops, mule-xgb scoring and propagation."
              : "Columns are reshaped to the 8-column schema in your browser; the API validates every row."}
          </div>
          <button type="button" className="btn-primary mt-4 w-full" onClick={() => void run()} disabled={mode === "upload" && !upload}>
            Run analysis
          </button>
        </section>

        <aside aria-label="About the analysis">
          <h2 className="text-[26px] font-semibold">What gets analysed</h2>
          <div className="mt-3 divide-y divide-line border-b border-line">
            <Disclosure summary="Transactions and accounts">
              Each row is a transfer between two accounts. Accounts become graph nodes; transfers become directed edges
              carrying amount, time and channel.
            </Disclosure>
            <Disclosure summary="Network patterns">
              Louvain communities, time-consistent loops of 3 to 6 accounts, multi-hop chains, fan-in / fan-out
              (smurfing), dwell time and pass-through ratio, and shared device or IP links.
            </Disclosure>
            <Disclosure summary="Scores and explanations">
              mule-xgb-3.0.0 scores 21 signals (12 on how money moves, 9 on amounts and channels), blended with an Isolation Forest and a rapid-movement rule, then
              risk propagates 3 hops downstream. TreeSHAP gives the top reasons per account.
            </Disclosure>
          </div>
          <h2 className="mt-10 text-[26px] font-semibold">Limits</h2>
          <div className="mt-3 divide-y divide-line border-b border-line">
            <Disclosure summary="File limits">
              CSV, UTF-8, at most 10 MB and 50,000 rows, at least 10 rows. Formula-like cells are neutralised.
            </Disclosure>
            <Disclosure summary="Schema">
              <table className="w-full text-[14px]">
                <tbody>
                  {(Object.keys(COLUMN_DOC) as CanonicalColumn[]).map((c) => (
                    <tr key={c} className="border-b border-line/60">
                      <td className="py-1.5 pr-3 font-data text-ink">{c}</td>
                      <td className="py-1.5 pr-3">{COLUMN_DOC[c].required ? "required" : "optional"}</td>
                      <td className="py-1.5">{COLUMN_DOC[c].doc}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Disclosure>
            <Disclosure summary="What the scores are not">
              The model was trained on synthetic data. Scores rank accounts for review; they are not a verdict and have not
              been validated on real bank data.
            </Disclosure>
          </div>
        </aside>
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------- page

export default function DataTrust() {
  const route = useRoute();
  const tab = route.query.get("tab") === "model" ? "model" : "intake";
  const [run, setRun] = useState<RunState | null>(null);
  const [revealed, setRevealed] = useState(0);
  const ctrl = useRef<AbortController | null>(null);

  useEffect(() => {
    document.title = `${tab === "model" ? "Model & Limits" : "Data Intake"} · MuleTrace AI`;
  }, [tab]);

  useEffect(() => () => ctrl.current?.abort(), []);

  // Reveal the five steps one at a time (>= 350 ms each) once the server has answered.
  useEffect(() => {
    if (!run || run.phase !== "revealing") return;
    if (revealed >= 5) {
      setRun({ ...run, phase: "complete" });
      return;
    }
    const id = window.setTimeout(() => setRevealed((r) => r + 1), MIN_STEP_MS);
    return () => window.clearTimeout(id);
  }, [run, revealed]);

  const start = async (source: StoredSource, file: File | undefined, label: string, mode: string) => {
    ctrl.current?.abort();
    const c = new AbortController();
    ctrl.current = c;
    const startedAt = performance.now();
    setRevealed(0);
    setRun({ phase: "running", label, mode, startedAt });
    try {
      const result = await runAnalysis(source, { signal: c.signal, file });
      setRun({ phase: "revealing", label, mode, startedAt, result, roundTripMs: performance.now() - startedAt });
    } catch (err) {
      if (isAbortError(err)) setRun({ phase: "cancelled", label, mode, startedAt });
      else setRun({ phase: "error", label, mode, startedAt, error: toErrorInfo(err) });
    }
  };

  if (run) {
    return (
      <ProgressView
        run={run}
        revealed={revealed}
        onCancel={() => ctrl.current?.abort()}
        onBack={() => setRun(null)}
      />
    );
  }

  return (
    <div>
      <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10 pt-8">
        <Tabs
          label="Data and trust"
          value={tab}
          onChange={(t) => patchQuery({ tab: t === "model" ? "model" : null }, { replace: false })}
          tabs={[
            { id: "intake", label: "Data Intake" },
            { id: "model", label: "Model & Limits" },
          ]}
        />
      </div>
      {tab === "intake" ? <Intake onRun={(s, f, l, m) => void start(s, f, l, m)} /> : <ModelLimits />}
    </div>
  );
}
