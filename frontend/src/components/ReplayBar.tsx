/** Bottom replay bar: play / pause, reset, 1x / 2x / 5x, scrubber over the sequence strip, UTC time. */
import { useEffect, useMemo, useRef, useState } from "react";

import { REPLAY_DURATION_MS, REPLAY_SPEEDS, ReplayEngine, replayBounds, type ReplaySpeed, type ReplayState } from "../lib/replayEngine";
import { formatUtc } from "../lib/format";
import type { AnalysisResult } from "../types/api";
import { IconPause, IconPlay, IconReset } from "./icons";
import { bucketEdges } from "./SequenceStrip";

const BUCKETS = 120;

export function ReplayBar({
  result,
  ringId,
  onChange,
}: {
  result: AnalysisResult;
  ringId: string | null;
  onChange: (epoch: number | null, pulseWindowSecs: number) => void;
}) {
  const bounds = useMemo(() => replayBounds(result, ringId), [result, ringId]);
  const [state, setState] = useState<ReplayState | null>(null);
  const engine = useRef<ReplayEngine | null>(null);

  useEffect(() => {
    const e = new ReplayEngine(bounds, setState);
    engine.current = e;
    setState(e.snapshot);
    return () => e.dispose();
  }, [bounds]);

  const span = Math.max(1, bounds.max - bounds.min);
  const speed = state?.speed ?? 1;
  const pulse = (span / REPLAY_DURATION_MS) * 700 * speed;

  useEffect(() => {
    if (!state) return;
    onChange(state.active ? state.currentEpoch : null, state.active ? pulse : 0);
  }, [state, pulse, onChange]);

  const edges = useMemo(() => {
    if (!ringId) return result.edges;
    const ring = new Set(result.rings.find((r) => r.ring_id === ringId)?.account_ids ?? []);
    return result.edges.filter((e) => ring.has(e.source) && ring.has(e.target));
  }, [result, ringId]);
  const buckets = useMemo(() => bucketEdges(edges, BUCKETS, bounds), [edges, bounds]);
  const peak = Math.max(...buckets.map((b) => b.count), 1);
  const progress = state ? (state.currentEpoch - bounds.min) / span : 0;
  const playing = state?.status === "playing";
  const e = engine.current;

  return (
    <div className="flex items-center gap-x-4 gap-y-2 bg-surface px-4 py-2.5 max-md:flex-wrap" role="group" aria-label="Replay">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          className="grid h-9 w-9 place-items-center rounded-md bg-accent text-accent-ink hover:bg-accent-strong"
          onClick={() => (playing ? e?.pause() : e?.play())}
          aria-label={playing ? "Pause replay" : "Play replay"}
        >
          {playing ? <IconPause size={15} /> : <IconPlay size={15} />}
        </button>
        <button type="button" className="grid h-9 w-9 place-items-center rounded-md border border-line text-dim hover:text-ink" onClick={() => e?.reset()} aria-label="Reset replay">
          <IconReset size={16} />
        </button>
        <div role="radiogroup" aria-label="Replay speed" className="ml-1 inline-flex overflow-hidden rounded-md border border-line">
          {REPLAY_SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              role="radio"
              aria-checked={speed === s}
              onClick={() => e?.setSpeed(s as ReplaySpeed)}
              className={`h-9 w-10 font-data text-[13.5px] ${speed === s ? "bg-surface2 text-ink" : "text-dim hover:text-ink"}`}
            >
              {s}x
            </button>
          ))}
        </div>
      </div>
      <div className="relative h-10 min-w-0 flex-1 max-md:order-last max-md:basis-full">
        <div className="pointer-events-none absolute inset-0 flex items-end gap-px" aria-hidden="true">
          {buckets.map((b, i) => (
            <div
              key={i}
              className={`flex-1 rounded-[1px] ${state?.active && i / BUCKETS <= progress ? (b.flaggedVolume ? "bg-risk-high" : "bg-dim/70") : b.flaggedVolume ? "bg-risk-high/40" : "bg-line"}`}
              style={{ height: `${b.count ? 18 + 82 * Math.sqrt(b.count / peak) : 6}%` }}
            />
          ))}
        </div>
        {state?.active ? (
          <div className="pointer-events-none absolute inset-y-0 w-px bg-ink" style={{ left: `${progress * 100}%` }} aria-hidden="true" />
        ) : null}
        <input
          type="range"
          min={bounds.min}
          max={bounds.max}
          step={Math.max(1, Math.round(span / 1000))}
          value={state?.currentEpoch ?? bounds.min}
          onChange={(ev) => e?.scrub(Number(ev.target.value))}
          className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
          aria-label="Replay time"
          aria-valuetext={state ? formatUtc(state.currentEpoch, true) : undefined}
        />
      </div>
      <div className="w-[210px] shrink-0 text-right max-md:ml-auto max-md:w-auto font-data text-[13.5px]">
        {state?.active ? (
          <span className="text-ink">{formatUtc(state.currentEpoch, true)}</span>
        ) : (
          <span className="text-dim">Replay off, all edges shown</span>
        )}
      </div>
    </div>
  );
}
