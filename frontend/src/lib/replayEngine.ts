/**
 * Time-lapse replay as a pure state machine with an injectable clock (Step 4.3).
 * The full span plays in `durationMs` (20 s) at 1x; 2x and 5x are faster. No React, no DOM.
 */
import type { AnalysisResult, Edge } from "../types/api";

export type ReplayStatus = "idle" | "playing" | "paused" | "ended";
export const REPLAY_SPEEDS = [1, 2, 5] as const;
export type ReplaySpeed = (typeof REPLAY_SPEEDS)[number];
export const REPLAY_DURATION_MS = 20_000;

export interface ReplayBounds {
  min: number;
  max: number;
}

export interface ReplayState {
  status: ReplayStatus;
  speed: ReplaySpeed;
  currentEpoch: number;
  bounds: ReplayBounds;
  /** True once the user has played or scrubbed: the graph then reveals edges by time. */
  active: boolean;
}

export interface ReplayClock {
  now(): number;
  requestFrame(cb: (time: number) => void): number;
  cancelFrame(id: number): void;
}

export const browserClock: ReplayClock = {
  now: () => performance.now(),
  requestFrame: (cb) => requestAnimationFrame(cb),
  cancelFrame: (id) => cancelAnimationFrame(id),
};

export class ReplayEngine {
  private state: ReplayState;
  private frame: number | null = null;
  private lastTime = 0;
  private readonly clock: ReplayClock;
  private readonly durationMs: number;
  private readonly listener: (state: ReplayState) => void;

  constructor(
    bounds: ReplayBounds,
    listener: (state: ReplayState) => void,
    clock: ReplayClock = browserClock,
    durationMs: number = REPLAY_DURATION_MS,
  ) {
    this.clock = clock;
    this.durationMs = durationMs;
    this.listener = listener;
    const b = normaliseBounds(bounds);
    this.state = { status: "idle", speed: 1, currentEpoch: b.min, bounds: b, active: false };
  }

  get snapshot(): ReplayState {
    return this.state;
  }

  /** True while an animation frame is scheduled (used by tests to prove no leaked frames). */
  get hasPendingFrame(): boolean {
    return this.frame !== null;
  }

  play(): void {
    if (this.state.status === "playing") return;
    const restart = this.state.status === "ended" || this.state.currentEpoch >= this.state.bounds.max;
    this.set({
      status: "playing",
      active: true,
      currentEpoch: restart ? this.state.bounds.min : this.state.currentEpoch,
    });
    this.lastTime = this.clock.now();
    this.schedule();
  }

  pause(): void {
    if (this.state.status !== "playing") return;
    this.stop();
    this.set({ status: "paused" });
  }

  reset(): void {
    this.stop();
    this.set({ status: "idle", currentEpoch: this.state.bounds.min, active: false });
  }

  setSpeed(speed: ReplaySpeed): void {
    this.set({ speed });
  }

  scrub(epoch: number): void {
    const { min, max } = this.state.bounds;
    const clamped = Math.min(max, Math.max(min, epoch));
    const status: ReplayStatus = this.state.status === "playing" ? "playing" : clamped >= max ? "ended" : "paused";
    this.set({ currentEpoch: clamped, active: true, status });
    this.lastTime = this.clock.now();
  }

  /** New bounds (e.g. a ring was selected): stops playback and returns to the start. */
  setBounds(bounds: ReplayBounds): void {
    this.stop();
    const b = normaliseBounds(bounds);
    this.set({ bounds: b, currentEpoch: b.min, status: "idle", active: false });
  }

  dispose(): void {
    this.stop();
  }

  private schedule(): void {
    this.frame = this.clock.requestFrame((time) => this.tick(time));
  }

  private tick(time: number): void {
    this.frame = null;
    if (this.state.status !== "playing") return;
    const { min, max } = this.state.bounds;
    const elapsed = Math.max(0, time - this.lastTime);
    this.lastTime = time;
    const rate = (max - min) / this.durationMs; // epoch seconds per ms at 1x
    const next = this.state.currentEpoch + elapsed * rate * this.state.speed;
    if (next >= max) {
      this.set({ currentEpoch: max, status: "ended" });
      return;
    }
    this.set({ currentEpoch: next });
    this.schedule();
  }

  private stop(): void {
    if (this.frame !== null) {
      this.clock.cancelFrame(this.frame);
      this.frame = null;
    }
  }

  private set(patch: Partial<ReplayState>): void {
    this.state = { ...this.state, ...patch };
    this.listener(this.state);
  }
}

function normaliseBounds(b: ReplayBounds): ReplayBounds {
  const min = Number.isFinite(b.min) ? b.min : 0;
  const max = Number.isFinite(b.max) ? Math.max(min, b.max) : min;
  return { min, max };
}

/** Ids of edges revealed at `epoch` (epoch <= currentEpoch). */
export function revealedEdgeIds(edges: Edge[], epoch: number): Set<string> {
  const ids = new Set<string>();
  for (const e of edges) if (e.epoch <= epoch) ids.add(e.id);
  return ids;
}

/** Replay bounds: the whole dataset, or a ring's first to last internal edge when one is selected. */
export function replayBounds(result: AnalysisResult, ringId: string | null): ReplayBounds {
  const whole = { min: result.summary.time_bounds.min_epoch, max: result.summary.time_bounds.max_epoch };
  if (!ringId) return whole;
  const ring = result.rings.find((r) => r.ring_id === ringId);
  if (!ring) return whole;
  const members = new Set(ring.account_ids);
  let min = Infinity;
  let max = -Infinity;
  for (const e of result.edges) {
    if (members.has(e.source) && members.has(e.target)) {
      if (e.epoch < min) min = e.epoch;
      if (e.epoch > max) max = e.epoch;
    }
  }
  return Number.isFinite(min) ? { min, max } : whole;
}
