import { auditText, reviewGroups } from "../lib/audit";
import { makeResult } from "./fixtures";

describe("audit text", () => {
  it("says what changed", () => {
    expect(auditText({ action: "STATUS_CHANGED", subject: "Ring A", detail: { from: "NEW", to: "STR_FILED" } })).toBe(
      "Ring A: status changed from New to STR filed",
    );
    expect(auditText({ action: "STARTED_FRESH", subject: "Combined demo", detail: { cases: 1, verdicts: 3 } })).toBe(
      "Combined demo: started fresh, 1 case archived and 3 verdicts withdrawn",
    );
    expect(auditText({ action: "NOTES_CHANGED", subject: "Ring A", detail: { from: "x", to: "" } })).toBe("Ring A: notes cleared");
  });
});

describe("review order", () => {
  it("lists flagged and judged accounts ring by ring, then the rest", () => {
    const result = makeResult();
    const groups = reviewGroups(result);
    const listed = groups.flatMap((g) => g.accounts.map((a) => a.id)).sort();
    const expected = result.nodes.filter((n) => n.risk_tier !== "LOW" || n.analyst_status !== "UNREVIEWED").map((n) => n.id).sort();
    expect(listed).toEqual(expected);
    for (const g of groups) for (const a of g.accounts) expect(a.ring_id).toBe(g.ring?.ring_id ?? null);
  });

  it("keeps an account on the list after it was cleared", () => {
    const result = makeResult();
    const low = result.nodes.find((n) => n.risk_tier === "LOW")!;
    expect(reviewGroups(result).some((g) => g.accounts.some((a) => a.id === low.id))).toBe(false);
    expect(reviewGroups(result, new Set([low.id])).some((g) => g.accounts.some((a) => a.id === low.id))).toBe(true);
    const nodes = result.nodes.map((n) => (n.id === low.id ? { ...n, analyst_status: "FALSE_POSITIVE" as const } : n));
    expect(reviewGroups({ ...result, nodes }).some((g) => g.accounts.some((a) => a.id === low.id))).toBe(true);
  });
});
