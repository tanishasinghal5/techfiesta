import { describe, expect, it } from "vitest";

import {
  aggregateEdges,
  arrowLength,
  buildGraphView,
  deviceOverlay,
  reuseNodes,
  ringFocus,
  visibleAccountIds,
} from "../lib/graphFilters";
import type { AnalysisResult, Edge } from "../types/api";
import { makeResult } from "./fixtures";

function edge(id: string, source: string, target: string, amount = 100, suspicious = false): Edge {
  return {
    id,
    source,
    target,
    amount,
    timestamp: "2026-11-01T00:00:00Z",
    epoch: 1793491200,
    channel: "UPI",
    edge_type: "TRANSFER",
    is_suspicious: suspicious,
  };
}

function withEdges(): AnalysisResult {
  const r = makeResult();
  // origin (HIGH) -> quiet (LOW, 1 hop) -> calm (LOW, 2 hops); merchant (LOW) isolated from flagged.
  r.edges = [
    edge("t1", "origin@upi", "quiet@upi", 500),
    edge("t2", "quiet@upi", "calm@upi", 50),
    edge("t3", "calm@upi", "merchant@upi", 20),
    edge("t4", "origin@upi", "mule.one@upi", 1000, true),
    edge("t5", "origin@upi", "mule.one@upi", 2000, true),
  ];
  r.device_links = [
    { source: "mule.one@upi", target: "cash@upi", shared_type: "DEVICE", shared_value: "a1b2c3d4e5f60718" },
    { source: "loop.a@upi", target: "calm@upi", shared_type: "IP", shared_value: "0f1e2d3c4b5a6978" },
  ];
  return r;
}

describe("graphFilters", () => {
  it("noise pruning keeps flagged accounts and 1-hop neighbours, drops distant LOW ones", () => {
    const r = withEdges();
    const visible = visibleAccountIds(r.nodes, r.edges, true);
    for (const n of r.nodes.filter((x) => x.risk_tier !== "LOW")) expect(visible.has(n.id)).toBe(true);
    expect(visible.has("quiet@upi")).toBe(true); // 1 hop from origin
    expect(visible.has("calm@upi")).toBe(false); // 2 hops
    expect(visible.has("merchant@upi")).toBe(false);
    expect(visibleAccountIds(r.nodes, r.edges, false).size).toBe(r.nodes.length);
  });

  it("drops edges without two visible endpoints and aggregates parallel transfers", () => {
    const r = withEdges();
    const links = aggregateEdges(r.edges, visibleAccountIds(r.nodes, r.edges, true));
    expect(links.map((l) => l.id).sort()).toEqual(["tx:origin@upi\u0000mule.one@upi", "tx:origin@upi\u0000quiet@upi"].sort());
    const pair = links.find((l) => l.target === "mule.one@upi")!;
    expect(pair).toMatchObject({ amount: 3000, count: 2, suspicious: true, kind: "TX" });
  });

  it("device overlay returns only device/IP links between visible accounts", () => {
    const r = withEdges();
    const visible = visibleAccountIds(r.nodes, r.edges, true);
    const overlay = deviceOverlay(r.device_links, visible);
    expect(overlay).toHaveLength(1); // the IP link touches hidden calm@upi
    expect(overlay[0]).toMatchObject({ kind: "DEVICE", source: "mule.one@upi", target: "cash@upi", amount: 0 });
    const all = deviceOverlay(r.device_links, visibleAccountIds(r.nodes, r.edges, false));
    expect(all.map((l) => l.kind).sort()).toEqual(["DEVICE", "IP"]);
    expect(all.every((l) => l.kind !== "TX")).toBe(true);
  });

  it("buildGraphView adds the overlay only when asked", () => {
    const r = withEdges();
    const off = buildGraphView(r, { hideNoise: true, showDevices: false });
    const on = buildGraphView(r, { hideNoise: true, showDevices: true });
    expect(off.links.some((l) => l.kind !== "TX")).toBe(false);
    expect(on.links.length).toBe(off.links.length + 1);
    expect(off.nodes.map((n) => n.id)).not.toContain("calm@upi");
  });

  it("ring focus returns the ring's accounts", () => {
    const r = withEdges();
    expect(ringFocus(r, "RING-A")).toEqual(new Set(["loop.a@upi", "loop.b@upi", "loop.c@upi"]));
    expect(ringFocus(r, null).size).toBe(0);
    expect(ringFocus(r, "RING-Z").size).toBe(0);
  });

  it("reuseNodes keeps object identity and layout across rebuilds", () => {
    const cache = new Map<string, { id: string; score: number; x?: number }>();
    const [first] = reuseNodes(cache, [{ id: "a", score: 1 }]);
    first!.x = 42;
    const [second] = reuseNodes(cache, [{ id: "a", score: 9 }]);
    expect(second).toBe(first);
    expect(second).toMatchObject({ score: 9, x: 42 });
  });

  it("arrow length grows with amount and is capped", () => {
    expect(arrowLength(0)).toBe(0);
    expect(arrowLength(100)).toBeLessThan(arrowLength(100000));
    expect(arrowLength(1e12)).toBe(8);
  });
});
