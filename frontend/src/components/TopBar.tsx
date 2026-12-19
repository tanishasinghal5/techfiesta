import { memo, useRef, useState, type ChangeEvent } from "react";

import { validateCsvFile } from "../services/apiClient";
import type { PresetInfo, Summary } from "../types/api";
import { formatCount, formatInr } from "../lib/format";

export interface TopBarProps {
  presets: PresetInfo[];
  selectedPresetId: string | null;
  summary: Summary | null;
  loading: boolean;
  onSelectPreset: (presetId: string) => void;
  onUpload: (file: File) => void;
  onRefresh: () => void;
  canRefresh: boolean;
}

interface Kpi {
  label: string;
  value: string;
  hint: string;
}

function kpis(summary: Summary): Kpi[] {
  return [
    {
      label: "Flagged accounts",
      value: formatCount(summary.flagged_accounts),
      hint: `of ${formatCount(summary.total_accounts)} accounts`,
    },
    { label: "Fraud rings", value: formatCount(summary.detected_rings), hint: "Louvain communities" },
    {
      label: "Circular loops",
      value: formatCount(summary.detected_cycles),
      hint: "loops of flagged accounts",
    },
    {
      label: "Tainted volume",
      value: formatInr(summary.total_tainted_volume),
      hint: "between flagged accounts",
    },
  ];
}

export const TopBar = memo(function TopBar({
  presets,
  selectedPresetId,
  summary,
  loading,
  onSelectPreset,
  onUpload,
  onRefresh,
  canRefresh,
}: TopBarProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  function handleFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = ""; // allow re-selecting the same file
    if (!file) return;
    const problem = validateCsvFile(file);
    setUploadError(problem);
    if (!problem) onUpload(file);
  }

  return (
    <header className="border-b border-border bg-panel px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <div className="mr-4">
          <h1 className="text-lg font-semibold tracking-tight text-white">MuleTrace AI</h1>
          <p className="text-xs text-slate-400">Money-mule network investigation</p>
        </div>

        <label className="flex items-center gap-2 text-sm text-slate-300">
          <span>Dataset</span>
          <select
            aria-label="Preset dataset"
            className="rounded border border-border bg-canvas px-2 py-1.5 text-sm text-slate-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
            value={selectedPresetId ?? ""}
            disabled={loading || presets.length === 0}
            onChange={(e) => e.target.value && onSelectPreset(e.target.value)}
          >
            {selectedPresetId === null && <option value="">Uploaded CSV</option>}
            {presets.map((p) => (
              <option key={p.id} value={p.id} title={p.description}>
                {p.name} ({formatCount(p.transaction_count)} txns)
              </option>
            ))}
          </select>
        </label>

        <input
          ref={fileInput}
          type="file"
          accept=".csv,text/csv"
          className="sr-only"
          aria-label="Upload transaction CSV"
          data-testid="csv-input"
          onChange={handleFile}
        />
        <button
          type="button"
          className="rounded bg-accent px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 disabled:opacity-50"
          disabled={loading}
          onClick={() => fileInput.current?.click()}
        >
          Upload CSV
        </button>
        <button
          type="button"
          className="rounded border border-border px-3 py-1.5 text-sm text-slate-200 hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
          disabled={loading || !canRefresh}
          onClick={onRefresh}
        >
          Refresh scores
        </button>
        {uploadError && (
          <p role="alert" className="text-sm text-red-300">
            {uploadError}
          </p>
        )}
      </div>

      <dl className="mt-3 grid grid-cols-2 gap-3 md:grid-cols-4" aria-busy={loading}>
        {summary && !loading
          ? kpis(summary).map((k) => (
              <div key={k.label} className="rounded border border-border bg-canvas px-3 py-2">
                <dt className="text-xs uppercase tracking-wide text-slate-400">{k.label}</dt>
                <dd className="text-xl font-semibold text-white" data-testid={`kpi-${k.label}`}>
                  {k.value}
                </dd>
                <dd className="text-xs text-slate-400">{k.hint}</dd>
              </div>
            ))
          : Array.from({ length: 4 }, (_, i) => (
              <div
                key={i}
                data-testid="kpi-skeleton"
                className="h-[72px] motion-safe:animate-pulse rounded border border-border bg-canvas"
              />
            ))}
      </dl>
    </header>
  );
});
