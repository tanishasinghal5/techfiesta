import { useEffect, useId, useState } from "react";

import type { ThresholdsOut } from "../types/api";

/** Defaults and ranges mirror backend config.Thresholds (spec Step 4.4). */
export const DEFAULT_THRESHOLDS: ThresholdsOut = {
  risk_threshold: 75,
  dwell_threshold_mins: 10,
  pass_through_threshold: 0.85,
};

interface SliderSpec {
  key: keyof ThresholdsOut;
  label: string;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
  help: string;
}

const SLIDERS: SliderSpec[] = [
  { key: "risk_threshold", label: "Risk cutoff", min: 40, max: 95, step: 1, format: (v) => v.toFixed(0), help: "Scores at or above this are HIGH" },
  { key: "dwell_threshold_mins", label: "Dwell threshold", min: 1, max: 60, step: 1, format: (v) => `${v.toFixed(0)} min`, help: "Faster than this counts as rapid movement" },
  { key: "pass_through_threshold", label: "Pass-through", min: 0.5, max: 1, step: 0.01, format: (v) => v.toFixed(2), help: "Share of money passed on to count as a relay" },
];

export interface ThresholdPanelProps {
  current: ThresholdsOut;
  busy: boolean;
  onApply: (thresholds: ThresholdsOut) => void;
}

function same(a: ThresholdsOut, b: ThresholdsOut): boolean {
  return SLIDERS.every((s) => a[s.key] === b[s.key]);
}

/** Sliders only change local state; the API is called once, on Apply & Recalculate. */
export function ThresholdPanel({ current, busy, onApply }: ThresholdPanelProps) {
  const [draft, setDraft] = useState<ThresholdsOut>(current);
  const baseId = useId();

  // Re-sync only when the applied values change (not when the summary object is replaced).
  const { risk_threshold, dwell_threshold_mins, pass_through_threshold } = current;
  useEffect(
    () => setDraft({ risk_threshold, dwell_threshold_mins, pass_through_threshold }),
    [risk_threshold, dwell_threshold_mins, pass_through_threshold],
  );

  const dirty = !same(draft, current);

  return (
    <form
      className="flex flex-wrap items-end gap-4 rounded border border-border bg-panel px-3 py-2 text-sm"
      aria-label="Detection thresholds"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && dirty) onApply(draft);
      }}
    >
      {SLIDERS.map((s) => {
        const id = `${baseId}-${s.key}`;
        return (
          <div key={s.key} className="flex min-w-[170px] flex-1 flex-col gap-1">
            <label htmlFor={id} className="flex justify-between text-slate-300">
              <span>{s.label}</span>
              <span className="font-mono text-white" data-testid={`value-${s.key}`}>
                {s.format(draft[s.key])}
              </span>
            </label>
            <input
              id={id}
              type="range"
              min={s.min}
              max={s.max}
              step={s.step}
              value={draft[s.key]}
              aria-valuetext={s.format(draft[s.key])}
              title={s.help}
              className="accent-blue-500"
              onChange={(e) => setDraft((d) => ({ ...d, [s.key]: Number(e.target.value) }))}
            />
          </div>
        );
      })}
      <div className="flex gap-2">
        <button
          type="button"
          className="rounded border border-border px-2.5 py-1 hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
          disabled={same(draft, DEFAULT_THRESHOLDS)}
          onClick={() => setDraft(DEFAULT_THRESHOLDS)}
        >
          Reset defaults
        </button>
        <button
          type="submit"
          className="rounded bg-accent px-3 py-1 font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 disabled:opacity-50"
          disabled={busy || !dirty}
        >
          {busy ? "Recalculating…" : "Apply & Recalculate"}
        </button>
      </div>
    </form>
  );
}
