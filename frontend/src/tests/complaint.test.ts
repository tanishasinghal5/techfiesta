import { parseRoute } from "../app/router";
import { logX, mainPath, paymentsIntoRings, searchTransfers } from "../lib/complaint";
import type { AnalysisResult, ComplaintTrace } from "../types/api";

const node = (id: string, tier: string, ring: string | null) => ({ id, risk_tier: tier, ring_id: ring });
const edge = (id: string, source: string, target: string, amount: number, epoch: number) => ({ id, source, target, amount, epoch });
const result = {
  nodes: [node("vic", "LOW", null), node("m1", "HIGH", "RING-A"), node("m2", "HIGH", "RING-A"), node("solo", "HIGH", null)],
  edges: [
    edge("T1", "vic", "m1", 100, 10),
    edge("T2", "m1", "m2", 98, 20),
    edge("T3", "vic", "m2", 300, 30),
    edge("T30", "vic", "solo", 5, 40),
  ],
} as unknown as AnalysisResult;

const move = (transaction_id: string, source: string, target: string, carried: number, secs_after: number) => ({ transaction_id, source, target, carried, amount: carried, secs_after, hop: 2 });
const trace = {
  transaction_id: "T1",
  victim_id: "vic",
  first_account_id: "a",
  amount: 100,
  epoch: 0,
  holders: [
    { account_id: "a", held: 10 },
    { account_id: "c", held: 90 },
  ],
  moves: [move("T2", "a", "b", 60, 60), move("T3", "a", "c", 5, 90), move("T4", "b", "c", 60, 120)],
} as unknown as ComplaintTrace;

describe("victim complaint helpers", () => {
  it("lists payments into a ring from accounts that are not flagged, largest first", () => {
    expect(paymentsIntoRings(result).map((e) => e.id)).toEqual(["T3", "T1"]);
    expect(paymentsIntoRings(result, "RING-B")).toEqual([]);
  });

  it("finds a transfer by id, sender or receiver, exact id first", () => {
    expect(searchTransfers(result, "t3").map((e) => e.id)).toEqual(["T3", "T30"]);
    expect(searchTransfers(result, "solo").map((e) => e.id)).toEqual(["T30"]);
    expect(searchTransfers(result, "  ")).toEqual([]);
  });

  it("draws the route most of the money took", () => {
    const p = mainPath(trace);
    expect(p.accounts).toEqual(["vic", "a", "b", "c"]);
    expect(p.hops.map((h) => h.delta_secs)).toEqual([0, 60, 60]);
    expect(p.retained_pct).toBe(60);
  });

  it("stops at the first account when nothing has moved, and never loops", () => {
    expect(mainPath({ ...trace, holders: [trace.holders[0]!], moves: [] }).accounts).toEqual(["vic", "a"]);
    const loop = [move("T2", "b", "c", 50, 60), move("T3", "c", "b", 50, 60)];
    expect(mainPath({ ...trace, moves: loop }).accounts.length).toBeLessThan(6);
  });

  it("maps time to a log scale and has a route", () => {
    expect(logX(0, 6000)).toBe(0);
    expect(logX(600, 6000)).toBeCloseTo(0.5);
    expect(logX(9e9, 6000)).toBe(1);
    expect(parseRoute("/app/complaint").page).toBe("complaint");
  });
});
