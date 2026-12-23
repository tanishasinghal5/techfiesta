import { PATTERNS, ringShape } from "../lib/patterns";
import type { AnalysisResult, Ring } from "../types/api";

function make(ids: string[], pairs: [string, string][], loop: string[] = []) {
  const ring = { ring_id: "R", account_ids: ids, cycle_paths: loop.length ? [loop] : [] } as unknown as Ring;
  const result = {
    nodes: ids.map((id) => ({ id, role: "MULE" })),
    edges: [...pairs, ["outside", ids[0]!]].map(([source, target], i) => ({ source, target, epoch: i })),
    device_links: [],
  } as unknown as AnalysisResult;
  return ringShape(result, ring);
}

describe("ringShape", () => {
  it("lays a fan-out left to right by hop and ignores transfers from outside the ring", () => {
    const s = make(["o", "m1", "m2", "c"], [["o", "m1"], ["o", "m2"], ["m1", "c"], ["m2", "c"], ["o", "m1"]]);
    const x = (id: string) => s.nodes.find((n) => n.id === id)!.x;
    expect(x("o")).toBeLessThan(x("m1"));
    expect(x("m1")).toBe(x("m2"));
    expect(x("m2")).toBeLessThan(x("c"));
    expect(s.edges).toHaveLength(4);
  });

  it("puts a loop on a circle with the chain leaving from its right edge", () => {
    const s = make(["a", "b", "c", "d", "e"], [["a", "b"], ["b", "c"], ["c", "a"], ["b", "d"], ["d", "e"]], ["a", "b", "c"]);
    const at = (id: string) => s.nodes.find((n) => n.id === id)!;
    expect(at("b").x).toBeGreaterThan(Math.max(at("a").x, at("c").x));
    expect(at("d").x).toBeGreaterThan(at("b").x);
    expect(at("e").x).toBeGreaterThan(at("d").x);
  });

  it("keeps cyclic input finite and every shape inside its box", () => {
    const cyclic = make(["a", "b", "c"], [["a", "b"], ["b", "c"], ["c", "a"]]);
    for (const s of [cyclic, ...Object.values(PATTERNS)])
      for (const n of s.nodes) expect(Math.max(Math.abs(n.x), Math.abs(n.y))).toBeLessThanOrEqual(1);
  });
});
