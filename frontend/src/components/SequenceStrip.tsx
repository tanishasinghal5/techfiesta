/**
 * The signature "sequence strip": thin vertical bars, one per time bucket or step. Used for the
 * hero card (volume over time, flagged bursts in dye magenta), pipeline progress, and the replay
 * timeline in Network Explorer.
 */
import type { Edge } from "../types/api";

export type BarState = "on" | "off" | "flag" | "striped" | "past";

export interface Bar {
  /** 0..1 relative height (1 = full). */
  h: number;
  state: BarState;
  title?: string;
}

const FILL: Record<BarState, string> = {
  on: "bg-accent",
  flag: "bg-risk-high",
  off: "bg-line",
  past: "bg-dim/60",
  striped: "striped bg-transparent",
};

export function SequenceStrip({
  bars,
  height = 70,
  gap = 3,
  className = "",
  label,
  align = "end",
  onHover,
}: {
  bars: Bar[];
  height?: number;
  gap?: number;
  className?: string;
  label: string;
  align?: "end" | "stretch";
  /** Called with the bar under the pointer, or null when it leaves. */
  onHover?: (index: number | null) => void;
}) {
  return (
    <div
      role="img"
      aria-label={label}
      className={`flex w-full ${align === "end" ? "items-end" : "items-stretch"} ${className}`}
      style={{ height, gap }}
      onPointerMove={
        onHover &&
        ((e) => {
          const box = e.currentTarget.getBoundingClientRect();
          onHover(Math.max(0, Math.min(bars.length - 1, Math.floor(((e.clientX - box.left) / box.width) * bars.length))));
        })
      }
      onPointerLeave={onHover && (() => onHover(null))}
    >
      {bars.map((b, i) => (
        <div
          key={i}
          title={b.title}
          className={`min-w-[1px] flex-1 rounded-[1px] transition-colors duration-200 ${FILL[b.state]}`}
          style={{ height: align === "end" ? `${Math.max(4, Math.round(b.h * 100))}%` : undefined }}
        />
      ))}
    </div>
  );
}

export interface Bucket {
  start: number;
  end: number;
  volume: number;
  flaggedVolume: number;
  count: number;
}

/** Transaction volume per time bucket; `flaggedVolume` counts suspicious transfers. */
export function bucketEdges(edges: Edge[], n: number, bounds?: { min: number; max: number }): Bucket[] {
  if (!edges.length || n <= 0) return [];
  const min = bounds?.min ?? Math.min(...edges.map((e) => e.epoch));
  const max = bounds?.max ?? Math.max(...edges.map((e) => e.epoch));
  const span = Math.max(1, max - min);
  const out: Bucket[] = Array.from({ length: n }, (_, i) => ({
    start: min + (span * i) / n,
    end: min + (span * (i + 1)) / n,
    volume: 0,
    flaggedVolume: 0,
    count: 0,
  }));
  for (const e of edges) {
    if (e.epoch < min || e.epoch > max) continue;
    const i = Math.min(n - 1, Math.floor(((e.epoch - min) / span) * n));
    const b = out[i];
    if (!b) continue;
    b.volume += e.amount;
    b.count += 1;
    if (e.is_suspicious) b.flaggedVolume += e.amount;
  }
  return out;
}
