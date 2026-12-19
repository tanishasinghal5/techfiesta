import { useEffect, useMemo, useRef, useState } from "react";

import {
  REPLAY_SPEEDS,
  ReplayEngine,
  browserClock,
  replayBounds,
  type ReplayClock,
  type ReplayState,
} from "../lib/replayEngine";
import type { AnalysisResult } from "../types/api";

export interface ReplayControlsProps {
  result: AnalysisResult;
  ringId: string | null;
  /** Called with the replay epoch while active, or null when the replay is reset. */
  onEpochChange: (epoch: number | null) => void;
  clock?: ReplayClock;
}

function formatEpoch(epoch: number): string {
  return new Date(epoch * 1000).toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
    timeZone: "UTC",
  });
}

const BTN =
  "rounded border border-border px-2.5 py-1 text-sm hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50";

export function ReplayControls({ result, ringId, onEpochChange, clock = browserClock }: ReplayControlsProps) {
  const bounds = useMemo(() => replayBounds(result, ringId), [result, ringId]);
  const [state, setState] = useState<ReplayState | null>(null);
  const engine = useRef<ReplayEngine | null>(null);
  const notify = useRef(onEpochChange);
  notify.current = onEpochChange;

  // One engine per component; always cancelled on unmount (no leaked frames).
  useEffect(() => {
    const e = new ReplayEngine(bounds, (s) => {
      setState(s);
      notify.current(s.active ? s.currentEpoch : null);
    }, clock);
    engine.current = e;
    setState(e.snapshot);
    return () => {
      e.dispose();
      engine.current = null;
    };
    // The engine is created once; bounds changes go through setBounds below.
  }, [clock]);

  useEffect(() => {
    engine.current?.setBounds(bounds);
  }, [bounds]);

  if (!state) return null;
  const playing = state.status === "playing";
  const span = state.bounds.max - state.bounds.min;

  return (
    <div className="flex flex-wrap items-center gap-2 rounded border border-border bg-panel px-3 py-2 text-sm" aria-label="Time-lapse replay">
      <span className="font-medium text-white">Replay</span>
      <button type="button" className={BTN} onClick={() => (playing ? engine.current?.pause() : engine.current?.play())}>
        {playing ? "Pause" : "Play"}
      </button>
      <button type="button" className={BTN} onClick={() => engine.current?.reset()} disabled={!state.active}>
        Reset
      </button>
      <div role="group" aria-label="Replay speed" className="flex gap-1">
        {REPLAY_SPEEDS.map((s) => (
          <button
            key={s}
            type="button"
            aria-pressed={state.speed === s}
            className={`${BTN} ${state.speed === s ? "border-accent bg-accent/20 text-white" : ""}`}
            onClick={() => engine.current?.setSpeed(s)}
          >
            {s}x
          </button>
        ))}
      </div>
      <input
        type="range"
        aria-label="Replay time"
        className="min-w-[160px] flex-1 accent-blue-500"
        min={state.bounds.min}
        max={state.bounds.max}
        step={Math.max(1, Math.round(span / 1000))}
        value={Math.round(state.currentEpoch)}
        aria-valuetext={formatEpoch(state.currentEpoch)}
        disabled={span <= 0}
        onChange={(e) => engine.current?.scrub(Number(e.target.value))}
      />
      <span className="font-mono text-xs text-slate-300" data-testid="replay-time">
        {state.active ? formatEpoch(state.currentEpoch) : "All time"} UTC
      </span>
      {ringId && <span className="text-xs text-slate-400">(ring window)</span>}
    </div>
  );
}
