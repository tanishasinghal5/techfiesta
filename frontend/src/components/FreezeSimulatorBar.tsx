import { useEffect, useRef, useState } from "react";

import { formatInr } from "../lib/format";
import { ApiError, api, isAbortError } from "../services/apiClient";
import { downloadStr } from "../services/strDownload";
import type { AnalysisResult, FreezeResponse } from "../types/api";

/** Server limit (backend RingParams.freeze_max_ids). */
export const MAX_FREEZE_IDS = 5;

export interface FreezeSimulatorBarProps {
  result: AnalysisResult;
  focusRingId: string | null;
  picked: string[];
  onPickedChange: (ids: string[]) => void;
  pickMode: boolean;
  onPickModeChange: (on: boolean) => void;
  /** Latest server result (or null when cleared), for the graph overlay. */
  onResult: (res: FreezeResponse | null) => void;
}

export function formatPct(pct: number): string {
  return `${(Number.isFinite(pct) ? pct : 0).toFixed(1)}%`;
}

/** Add or remove an account, never exceeding the cap. Returns null when the cap would be passed. */
export function togglePick(picked: string[], id: string, max = MAX_FREEZE_IDS): string[] | null {
  if (picked.includes(id)) return picked.filter((p) => p !== id);
  if (picked.length >= max) return null;
  return [...picked, id];
}

const BTN =
  "rounded border border-border px-2.5 py-1 text-sm hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export function FreezeSimulatorBar({
  result,
  focusRingId,
  picked,
  onPickedChange,
  pickMode,
  onPickModeChange,
  onResult,
}: FreezeSimulatorBarProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<FreezeResponse | null>(null);
  const inflight = useRef<AbortController | null>(null);

  // A new analysis invalidates the last simulation.
  useEffect(() => {
    inflight.current?.abort();
    setOutcome(null);
    setError(null);
    onResult(null);
  }, [result.session_id]);

  useEffect(() => () => inflight.current?.abort(), []);

  const ring =
    result.rings.find((r) => r.ring_id === focusRingId) ??
    [...result.rings].sort((a, b) => b.avg_risk_score - a.avg_risk_score)[0] ??
    null;

  function autoSelect() {
    if (!ring) return;
    onPickedChange(ring.choke_point_ids.slice(0, 2));
    setError(null);
  }

  async function run() {
    if (picked.length === 0) return;
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    setBusy(true);
    setError(null);
    try {
      const res = await api.simulateFreeze(result.session_id, { account_ids: picked }, controller.signal);
      setOutcome(res);
      onResult(res);
    } catch (err) {
      if (isAbortError(err)) return;
      setOutcome(null);
      onResult(null);
      setError(
        err instanceof ApiError && err.code === "SESSION_NOT_FOUND"
          ? "This session expired. Use Refresh scores, then run again."
          : err instanceof ApiError
            ? err.message
            : "The simulation failed. Please try again.",
      );
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  async function download() {
    if (!ring) return;
    try {
      await downloadStr({ result, ringId: ring.ring_id, freeze: outcome, generatedAt: new Date() });
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? `Could not create the PDF: ${err.message}` : "Could not create the PDF.");
    }
  }

  function clear() {
    inflight.current?.abort();
    onPickedChange([]);
    setOutcome(null);
    setError(null);
    onResult(null);
    setBusy(false);
  }

  return (
    <div className="rounded border border-border bg-panel px-3 py-2 text-sm" aria-label="Freeze simulator">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium text-white">Freeze simulator</span>
        <button type="button" className={BTN} onClick={autoSelect} disabled={!ring}>
          Auto-select {ring ? `${ring.label} choke points` : "choke points"}
        </button>
        <label className="flex items-center gap-1.5 text-slate-300">
          <input type="checkbox" checked={pickMode} onChange={(e) => onPickModeChange(e.target.checked)} />
          Pick on graph
        </label>
        <ul className="flex flex-wrap gap-1" aria-label="Accounts to freeze">
          {picked.map((id) => (
            <li key={id} className="flex items-center gap-1 rounded-full border border-blue-400/50 bg-blue-500/15 py-0.5 pl-2 pr-1 font-mono text-xs text-blue-100">
              ❄ {id}
              <button
                type="button"
                aria-label={`Remove ${id}`}
                className="rounded-full px-1 hover:bg-blue-500/30 focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                onClick={() => onPickedChange(picked.filter((p) => p !== id))}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
        <span className="text-xs text-slate-400">
          {picked.length}/{MAX_FREEZE_IDS}
        </span>
        <button
          type="button"
          className="rounded bg-accent px-3 py-1 text-sm font-medium text-white hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-300 disabled:opacity-50"
          onClick={() => void run()}
          disabled={picked.length === 0 || busy}
        >
          {busy ? "Simulating…" : "Run simulation"}
        </button>
        <button type="button" className={BTN} onClick={clear} disabled={picked.length === 0 && !outcome}>
          Clear
        </button>
        <button
          type="button"
          className={BTN}
          onClick={() => void download()}
          disabled={!ring}
          title={ring ? `STR for ${ring.label}${outcome ? ", including the freeze results" : ""}` : undefined}
        >
          Download STR PDF
        </button>
      </div>

      {error && (
        <p role="alert" className="mt-2 text-red-300">
          {error}
        </p>
      )}
      {outcome && (
        <div className="mt-2 flex flex-wrap items-center gap-x-6 gap-y-1" data-testid="freeze-outcome">
          <span>
            Flow blocked: <span className="text-slate-400">Before {formatPct(0)}</span> →{" "}
            <span className="text-lg font-semibold text-emerald-400" data-testid="freeze-pct">
              After {formatPct(outcome.flow_blocked_pct)}
            </span>
          </span>
          <span>
            Blocked volume{" "}
            <span className="font-semibold text-white" data-testid="freeze-volume">
              {formatInr(outcome.blocked_volume)}
            </span>{" "}
            <span className="text-slate-400">of {formatInr(outcome.total_volume)}</span>
          </span>
          <span className="text-xs text-slate-400">
            {outcome.severed_edge_ids.length} severed · {outcome.starved_edge_ids.length} starved transfers
          </span>
          <span className="text-xs text-slate-400">
            {outcome.per_ring.map((r) => `${r.label} ${formatPct(r.flow_blocked_pct)}`).join(" · ")}
          </span>
        </div>
      )}
    </div>
  );
}
