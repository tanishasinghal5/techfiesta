/**
 * Live run state, kept outside the page so leaving Live Watch pauses the replay instead of losing
 * it. One check is requested at a time; the server ignores a repeated check, so a retry is safe.
 */
import { useSyncExternalStore } from "react";

import { api } from "../services/apiClient";
import type { LiveStart, LiveTick, LiveTransfer } from "../types/api";
import { toErrorInfo, withSession } from "./store";

export type LiveStatus = "idle" | "running" | "paused" | "done" | "error";
export type LiveSpeed = "steady" | "fast";

export interface LiveState {
  status: LiveStatus;
  speed: LiveSpeed;
  pauseOnAlert: boolean;
  /** Why the replay paused itself, if it did. */
  pausedBy: string | null;
  sessionId: string | null;
  start: LiveStart | null;
  tick: LiveTick | null;
  /** Newest first. */
  feed: LiveTransfer[];
  /** Everything that has arrived, oldest first. */
  arrived: { epoch: number; amount: number }[];
  error: string | null;
}

const FEED_SIZE = 40;
/** Shortest time between two checks, so a person can follow. */
const PACE_MS: Record<LiveSpeed, number> = { steady: 650, fast: 0 };

const EMPTY: LiveState = {
  status: "idle",
  speed: "steady",
  pauseOnAlert: false,
  pausedBy: null,
  sessionId: null,
  start: null,
  tick: null,
  feed: [],
  arrived: [],
  error: null,
};

let state = EMPTY;
let loop = 0;
const listeners = new Set<() => void>();

function set(patch: Partial<LiveState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function getLive(): LiveState {
  return state;
}

export function useLive(): LiveState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
    () => state,
  );
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

async function run(): Promise<void> {
  const mine = ++loop;
  set({ status: "running", pausedBy: null, error: null });
  try {
    if (!state.start) {
      const start = await withSession((sid) => api.liveStart(sid));
      if (mine !== loop) return;
      set({ start });
    }
    while (mine === loop && state.start) {
      const began = performance.now();
      const seen = state.tick?.alerts.length ?? 0;
      const tick = await api.liveStep(state.start.run_id, (state.tick?.step ?? 0) + 1);
      if (mine !== loop) return;
      const fired = tick.alerts.length > seen ? tick.alerts[tick.alerts.length - 1]! : null;
      const paused = fired !== null && state.pauseOnAlert && !tick.done;
      set({
        tick,
        feed: [...[...tick.new_transfers].reverse(), ...state.feed].slice(0, FEED_SIZE),
        arrived: [...state.arrived, ...tick.new_transfers.map(({ epoch, amount }) => ({ epoch, amount }))],
        status: tick.done ? "done" : paused ? "paused" : "running",
        pausedBy: paused ? fired.alert_id : null,
      });
      if (tick.done || paused) return;
      await sleep(Math.max(0, PACE_MS[state.speed] - (performance.now() - began)));
    }
  } catch (err) {
    if (mine === loop) set({ status: "error", error: toErrorInfo(err).title });
  }
}

/** Start from the first transfer, keeping the chosen speed. */
export function restartLive(sessionId: string): void {
  set({ ...EMPTY, speed: state.speed, pauseOnAlert: state.pauseOnAlert, sessionId });
  void run();
}

export function resumeLive(): void {
  void run();
}

export function pauseLive(): void {
  if (state.status !== "running") return;
  loop += 1; // an answer still on its way is dropped and asked for again on resume
  set({ status: "paused" });
}

export function clearLive(): void {
  loop += 1;
  set({ ...EMPTY, speed: state.speed, pauseOnAlert: state.pauseOnAlert });
}

export function setLiveOption(patch: Partial<Pick<LiveState, "speed" | "pauseOnAlert">>): void {
  set(patch);
}
