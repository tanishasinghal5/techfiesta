import { describe, expect, it } from "vitest";

import {
  REPLAY_DURATION_MS,
  ReplayEngine,
  replayBounds,
  revealedEdgeIds,
  type ReplayClock,
  type ReplayState,
} from "../lib/replayEngine";
import type { Edge } from "../types/api";
import { makeResult } from "./fixtures";

/** Manual clock: frames run only when the test advances time. */
class FakeClock implements ReplayClock {
  time = 0;
  private nextId = 1;
  frames = new Map<number, (t: number) => void>();
  now() {
    return this.time;
  }
  requestFrame(cb: (t: number) => void) {
    const id = this.nextId++;
    this.frames.set(id, cb);
    return id;
  }
  cancelFrame(id: number) {
    this.frames.delete(id);
  }
  /** Advance in 16 ms frames. */
  advance(ms: number) {
    const end = this.time + ms;
    while (this.time < end) {
      this.time = Math.min(end, this.time + 16);
      const pending = [...this.frames.entries()];
      this.frames.clear();
      for (const [, cb] of pending) cb(this.time);
    }
  }
}

const BOUNDS = { min: 1000, max: 21000 }; // 20,000 s span: 1 s per ms at 1x over 20 s

function setup() {
  const clock = new FakeClock();
  const states: ReplayState[] = [];
  const engine = new ReplayEngine(BOUNDS, (s) => states.push(s), clock);
  return { clock, engine, states };
}

describe("ReplayEngine", () => {
  it("plays the full span in about 20 s at 1x and ends", () => {
    const { clock, engine } = setup();
    engine.play();
    clock.advance(REPLAY_DURATION_MS / 2);
    expect(engine.snapshot.currentEpoch).toBeCloseTo(11000, -2);
    clock.advance(REPLAY_DURATION_MS / 2 + 100);
    expect(engine.snapshot).toMatchObject({ status: "ended", currentEpoch: 21000 });
    expect(engine.hasPendingFrame).toBe(false);
  });

  it.each([
    [1, 1000 + 2000],
    [2, 1000 + 4000],
    [5, 1000 + 10000],
  ] as const)("progresses %ix faster", (speed, expected) => {
    const { clock, engine } = setup();
    engine.setSpeed(speed);
    engine.play();
    clock.advance(2000);
    expect(engine.snapshot.currentEpoch).toBeCloseTo(expected, -2);
  });

  it("pause holds position and resume continues", () => {
    const { clock, engine } = setup();
    engine.play();
    clock.advance(1000);
    engine.pause();
    const held = engine.snapshot.currentEpoch;
    clock.advance(5000);
    expect(engine.snapshot.currentEpoch).toBe(held);
    expect(engine.hasPendingFrame).toBe(false);
    engine.play();
    clock.advance(1000);
    expect(engine.snapshot.currentEpoch).toBeGreaterThan(held);
  });

  it("reset returns to the start and deactivates", () => {
    const { clock, engine } = setup();
    engine.play();
    clock.advance(3000);
    engine.reset();
    expect(engine.snapshot).toMatchObject({ status: "idle", currentEpoch: 1000, active: false });
    expect(engine.hasPendingFrame).toBe(false);
  });

  it("scrubbing sets the revealed edge set and clamps to bounds", () => {
    const { engine } = setup();
    const edges = [500, 1500, 5000, 9000].map(
      (epoch, i): Edge => ({
        id: `T${i}`,
        source: "a",
        target: "b",
        amount: 1,
        timestamp: "",
        epoch,
        channel: "UPI",
        edge_type: "TRANSFER",
        is_suspicious: false,
      }),
    );
    engine.scrub(5000);
    expect(engine.snapshot).toMatchObject({ currentEpoch: 5000, active: true, status: "paused" });
    expect(revealedEdgeIds(edges, engine.snapshot.currentEpoch)).toEqual(new Set(["T0", "T1", "T2"]));
    engine.scrub(99999);
    expect(engine.snapshot).toMatchObject({ currentEpoch: 21000, status: "ended" });
    engine.scrub(-5);
    expect(engine.snapshot.currentEpoch).toBe(1000);
  });

  it("play after the end restarts from the beginning", () => {
    const { engine } = setup();
    engine.scrub(21000);
    engine.play();
    expect(engine.snapshot.currentEpoch).toBe(1000);
    engine.dispose();
  });

  it("dispose (unmount) cancels the pending frame", () => {
    const { clock, engine } = setup();
    engine.play();
    expect(clock.frames.size).toBe(1);
    engine.dispose();
    expect(clock.frames.size).toBe(0);
    expect(engine.hasPendingFrame).toBe(false);
  });

  it("new bounds stop playback and snap to the start", () => {
    const { clock, engine } = setup();
    engine.play();
    clock.advance(500);
    engine.setBounds({ min: 5000, max: 6000 });
    expect(engine.snapshot).toMatchObject({ status: "idle", currentEpoch: 5000, bounds: { min: 5000, max: 6000 } });
    expect(clock.frames.size).toBe(0);
  });
});

describe("replayBounds", () => {
  it("uses the whole dataset or snaps to a ring's first and last internal edge", () => {
    const r = makeResult();
    const mk = (id: string, s: string, t: string, epoch: number): Edge => ({
      id, source: s, target: t, amount: 1, timestamp: "", epoch, channel: "UPI", edge_type: "RING", is_suspicious: true,
    });
    r.edges = [
      mk("a", "origin@upi", "mule.one@upi", 1793500000),
      mk("b", "mule.one@upi", "cash@upi", 1793500480),
      mk("c", "quiet@upi", "calm@upi", 1793600000),
    ];
    expect(replayBounds(r, null)).toEqual({ min: 1793497754, max: 1796081400 });
    expect(replayBounds(r, "RING-B")).toEqual({ min: 1793500000, max: 1793500480 });
    expect(replayBounds(r, "RING-A")).toEqual({ min: 1793497754, max: 1796081400 }); // no internal edges
  });
});
