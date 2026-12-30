import * as autotable from "jspdf-autotable";
import type { UserOptions } from "jspdf-autotable";

import {
  MAX_HOPS,
  STR_DISCLAIMER,
  StrPdfError,
  buildStrPdf,
  caseReference,
  formatInrPdf,
  median,
  pdfText,
  ringHops,
  sanitizeFilename,
  strFilename,
  truncate,
} from "../services/strPdfGenerator";
import type { AnalysisResult, Edge, FreezeResponse } from "../types/api";
import { makeResult } from "./fixtures";

// Spies call straight through to the real libraries; nothing under test is replaced.
const textCalls = vi.hoisted(() => [] as unknown[][]);
vi.mock("jspdf", async (importOriginal) => {
  const real = await importOriginal<typeof import("jspdf")>();
  class SpiedPdf extends real.jsPDF {
    constructor(...args: ConstructorParameters<typeof real.jsPDF>) {
      super(...args);
      const text = this.text.bind(this);
      this.text = ((...call: Parameters<typeof text>) => {
        textCalls.push(call);
        return text(...call);
      }) as typeof text;
    }
  }
  return { ...real, jsPDF: SpiedPdf, default: SpiedPdf };
});
vi.mock("jspdf-autotable", async (importOriginal) => {
  const real = await importOriginal<typeof import("jspdf-autotable")>();
  return { ...real, autoTable: vi.fn(real.autoTable) };
});

const DATE = new Date(2026, 11, 19, 12, 0, 0);
const autoTableSpy = vi.mocked(autotable.autoTable);

function edge(i: number, source: string, target: string, amount = 9500.5): Edge {
  return {
    id: `T${String(i).padStart(4, "0")}`,
    source,
    target,
    amount,
    epoch: 1793500000 + i * 60,
    timestamp: new Date((1793500000 + i * 60) * 1000).toISOString(),
    channel: "UPI",
    edge_type: "TRANSFER",
    is_suspicious: true,
  };
}

function withHops(result: AnalysisResult, n: number): AnalysisResult {
  const ids = ["mule.one@upi", "origin@upi", "cash@upi"];
  // Added newest-first so the generator has to sort them.
  const edges = Array.from({ length: n }, (_, k) => {
    const i = n - k;
    return edge(i, ids[i % 3]!, ids[(i + 1) % 3]!);
  });
  return { ...result, edges: [...edges, edge(999, "quiet@upi", "calm@upi")] };
}

beforeEach(() => {
  textCalls.length = 0;
  autoTableSpy.mockClear();
});

function drawnText(): string {
  return textCalls.map((c) => (Array.isArray(c[0]) ? c[0].join(" ") : String(c[0]))).join(" | ");
}

function tables(): UserOptions[] {
  return autoTableSpy.mock.calls.map((c) => c[1]);
}

function tableText(): string {
  return JSON.stringify(tables().map((t) => [t.head, t.body]));
}

describe("text safety", () => {
  it("strips control and format characters, normalises Unicode and replaces unsupported glyphs", () => {
    expect(pdfText("a\u0000b\u0007c\u200Bd\u202Ee")).toBe("abcde");
    expect(pdfText("line1\nline2\ttab")).toBe("line1 line2 tab");
    expect(pdfText("ﬁle Ｒｉｎｇ")).toBe("file Ring"); // NFKC
    expect(pdfText("café")).toBe("café"); // Latin-1 kept
    expect(pdfText("mule 🐴 ring")).toBe("mule ? ring"); // one ? per emoji
    expect(pdfText("₹500")).toBe("INR 500");
    expect(pdfText(null)).toBe("");
  });

  it("truncates long IDs with an ellipsis and sanitises filenames", () => {
    const long = "x".repeat(1000);
    expect(truncate(long)).toHaveLength(32);
    expect(truncate(long).endsWith("...")).toBe(true);
    expect(truncate("short")).toBe("short");
    expect(sanitizeFilename("../Ring A/<script>🐴")).toBe("Ring_A_script");
    expect(sanitizeFilename("🐴🐴")).toBe("RING");
  });

  it("prints amounts in en-IN grouping without the rupee glyph", () => {
    expect(formatInrPdf(123456)).toBe("INR 1,23,456");
    expect(formatInrPdf(4927249.76)).toBe("INR 49,27,250");
    expect(formatInrPdf(Number.NaN)).toBe("INR 0");
  });

  it("builds a stable case reference and filename", () => {
    const result = makeResult();
    const ring = result.rings[0]!;
    const ref = caseReference(result, ring, DATE);
    expect(ref).toMatch(/^MT-RING-B-20261219-[0-9A-F]{6}$/);
    expect(caseReference(makeResult(), ring, DATE)).toBe(ref);
    expect(caseReference(makeResult("other"), ring, DATE)).not.toBe(ref);
    expect(strFilename(ring, DATE)).toBe("MuleTrace_STR_Ring_B_20261219.pdf");
  });
});

describe("buildStrPdf", () => {
  it("renders header, disclaimer, narrative, tables and page numbers", () => {
    const result = withHops(makeResult(), 40);
    const { doc, filename, caseReference: ref } = buildStrPdf({ result, ringId: "RING-B", freeze: null, generatedAt: DATE });
    const text = drawnText();

    expect(filename).toBe("MuleTrace_STR_Ring_B_20261219.pdf");
    expect(text).toContain(STR_DISCLAIMER);
    expect(text).toContain("Ring: Ring B");
    expect(text).toContain(`Case reference: ${ref}`);
    expect(text).toContain("3 accounts in Ring B moved INR 2,50,000");
    expect(text).toContain("across 40 internal");
    expect(text).toContain("Freeze simulation: not simulated for this ring");
    expect(text).toContain("Showing the first 25 of 40 internal transfers.");
    expect(text).toContain("Analyst review: 0 confirmed fraud, 0 false positive, 3 unreviewed.");
    expect(doc.getNumberOfPages()).toBeGreaterThanOrEqual(1);
    expect(text).toContain(`Page 1 of ${doc.getNumberOfPages()}`);

    const [accounts, hops] = tables();
    expect(accounts!.body).toHaveLength(3);
    expect(accounts!.body![0]).toEqual([
      "origin@upi",
      "Originator (choke point)",
      "97 HIGH",
      "Unreviewed",
      "- Funds leave within 5 minutes",
    ]);
    expect(hops!.body).toHaveLength(MAX_HOPS);
    // Chronological: first row is the oldest internal transfer, amounts in INR.
    expect((hops!.body![0] as string[])[0]).toBe("1");
    expect((hops!.body![0] as string[])[2]).toBe("origin@upi");
    expect((hops!.body![0] as string[])[4]).toBe("INR 9,501");
    expect(tableText()).not.toContain("quiet@upi");
  });

  it("reports the median dwell and pass-through of members", () => {
    expect(median([1, 3, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(median([])).toBe(0);
    buildStrPdf({ result: makeResult(), ringId: "RING-B", freeze: null, generatedAt: DATE });
    expect(drawnText()).toContain("the median member holds funds for 5.0 min and passes on 90% of what it receives");
  });

  it("orders ring hops chronologically and keeps only internal transfers", () => {
    const result = withHops(makeResult(), 5);
    const hops = ringHops(result.rings[0]!, result.edges);
    expect(hops.map((h) => h.id)).toEqual(["T0001", "T0002", "T0003", "T0004", "T0005"]);
  });

  it("works for a ring with 0 cycles, no transfers and no freeze result", () => {
    const { doc } = buildStrPdf({ result: makeResult(), ringId: "RING-B", freeze: null, generatedAt: DATE });
    const text = drawnText();
    expect(text).toContain("no loops of 3 or more accounts");
    expect(text).toContain("No transfers between ring members were recorded.");
    expect(tables()).toHaveLength(1);
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it("reports cycles and the freeze outcome when simulated", () => {
    const freeze: FreezeResponse = {
      frozen_ids: ["loop.a@upi"],
      flow_blocked_pct: 62.5,
      blocked_volume: 771604.93,
      total_volume: 1234567.89,
      severed_edge_ids: [],
      starved_edge_ids: [],
      per_ring: [
        {
          ring_id: "RING-A",
          label: "Ring A",
          frozen_member_ids: ["loop.a@upi"],
          flow_blocked_pct: 62.5,
          blocked_volume: 771604.93,
          total_volume: 1234567.89,
        },
      ],
    };
    buildStrPdf({ result: makeResult(), ringId: "RING-A", freeze, generatedAt: DATE });
    const text = drawnText();
    expect(text).toContain("Circular layering: 1 loop(s), e.g. loop.a@upi -> loop.b@upi -> loop.c@upi -> loop.a@upi.");
    expect(text).toContain("freezing loop.a@upi blocks 62.5% of the ring's flow (INR 7,71,605 of INR 12,34,568)");
  });

  it("says not simulated when the freeze run did not touch this ring", () => {
    const freeze: FreezeResponse = {
      frozen_ids: ["x"], flow_blocked_pct: 0, blocked_volume: 0, total_volume: 0,
      severed_edge_ids: [], starved_edge_ids: [], per_ring: [],
    };
    buildStrPdf({ result: makeResult(), ringId: "RING-B", freeze, generatedAt: DATE });
    expect(drawnText()).toContain("not simulated for this ring");
  });

  it("survives special characters, emoji, control characters and a 1,000-character ID", () => {
    const base = makeResult();
    const longId = `${"z".repeat(1000)}@upi`;
    const nasty = "Ring <B> & \"Co\" 🐴\u0000\u202E";
    const result: AnalysisResult = {
      ...base,
      rings: base.rings.map((r) =>
        r.ring_id === "RING-B" ? { ...r, label: nasty, account_ids: [...r.account_ids, longId], choke_point_ids: [longId] } : r,
      ),
      nodes: [
        ...base.nodes,
        {
          ...base.nodes[0]!,
          id: longId,
          ring_id: "RING-B",
          analyst_status: "CONFIRMED_FRAUD",
          shap_reasons: [{ feature: "f", impact: 1, label: "Reason with emoji 🚩 and ₹ sign\u0007" }],
        },
      ],
      edges: [edge(1, longId, "origin@upi", 1e7)],
    };
    const { doc, filename } = buildStrPdf({ result, ringId: "RING-B", freeze: null, generatedAt: DATE });
    const text = drawnText() + tableText();

    expect(filename).toBe("MuleTrace_STR_Ring_B_Co_20261219.pdf");
    expect(text).not.toContain("₹");
    expect(text).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u202e]/);
    expect(text).not.toContain("🐴");
    expect(text).not.toContain(longId);
    expect(text).toContain(`${"z".repeat(29)}...`);
    expect(text).toContain("- Reason with emoji ? and INR sign");
    expect(text).toContain("INR 1,00,00,000");
    expect(text).toContain("Analyst review: 1 confirmed fraud");
    const raw = doc.output();
    expect(raw.startsWith("%PDF-")).toBe(true);
    expect(raw).not.toContain("₹");
  });

  it("rejects an unknown ring and an invalid date", () => {
    expect(() => buildStrPdf({ result: makeResult(), ringId: "NOPE", freeze: null, generatedAt: DATE })).toThrow(StrPdfError);
    expect(() =>
      buildStrPdf({ result: makeResult(), ringId: "RING-B", freeze: null, generatedAt: new Date("bad") }),
    ).toThrow(StrPdfError);
  });
});

describe("what would clear each account", () => {
  const clearance = [
    {
      account_id: "mule.one@upi",
      model_score: 97.2,
      model_tier: "HIGH" as const,
      flag_line: 40,
      flagged: true,
      signals: [
        { id: "holding_time", label: "How long it holds money", current: "3 minutes", typical: "4.1 days", score_if_typical: 21.6, drop: 75.6, tier_if_typical: "LOW" as const, clears: true },
      ],
      clears_with: ["holding_time"],
      cleared_score: 21.6,
      tipping_point: "about 4.7 hours or longer",
      summary: "It would not be flagged if it held money as long as a typical account (about 4.7 hours or longer).",
    },
  ];

  it("prints the change, the new score and the sentence for each account", () => {
    buildStrPdf({ result: makeResult(), ringId: "RING-B", freeze: null, generatedAt: DATE, clearance });
    const table = autoTableSpy.mock.calls.map((c) => c[1] as UserOptions).find((o) => JSON.stringify(o.head).includes("What would clear it"));
    const row = (table?.body as string[][])[0]!;
    expect(row[0]).toBe("mule.one@upi");
    expect(row[2]).toBe("How long it holds money: 3 minutes (typical 4.1 days). New score 22");
    expect(row[3]).toContain("about 4.7 hours or longer");
  });

  it("says so when the explanation could not be loaded", () => {
    buildStrPdf({ result: makeResult(), ringId: "RING-B", freeze: null, generatedAt: DATE });
    expect(drawnText()).toContain("4. What would clear each account | Not available for this report.");
  });
});
