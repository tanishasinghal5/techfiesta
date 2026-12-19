import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import App from "../App";
import { ApiError, MAX_UPLOAD_BYTES, request, validateCsvFile } from "../services/apiClient";
import { formatInr } from "../lib/format";
import { makeResult, presets } from "./fixtures";

// The real PDF is built; only the browser download (save) is recorded instead of triggered.
const saved = vi.hoisted(() => [] as { filename: string; pages: number }[]);
vi.mock("jspdf", async (importOriginal) => {
  const real = await importOriginal<typeof import("jspdf")>();
  class RecordingPdf extends real.jsPDF {
    constructor(...args: ConstructorParameters<typeof real.jsPDF>) {
      super(...args);
      this.save = ((filename: string) => {
        saved.push({ filename, pages: this.getNumberOfPages() });
        return this;
      }) as unknown as typeof this.save;
    }
  }
  return { ...real, jsPDF: RecordingPdf, default: RecordingPdf };
});

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function envelope(status: number, code: string, message: string, details: unknown[] = []): Response {
  return json({ error: { code, message, details } }, status);
}

/** Mock fetch at the network boundary only; records every call. */
function mockFetch(handler: Handler) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({ url, init });
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fn);
  return calls;
}

function defaultHandler(overrides: Partial<Record<string, Handler>> = {}): Handler {
  return (url, init) => {
    const path = url.replace(/^https?:\/\/[^/]+/, "");
    const custom = overrides[path];
    if (custom) return custom(url, init);
    if (path === "/api/presets") return json(presets);
    if (path === "/api/analyze") return json(makeResult());
    if (path === "/api/upload") return json(makeResult("sess-upload"));
    return envelope(404, "NOT_FOUND", "Not found");
  };
}

function bodyOf(init: RequestInit): unknown {
  return typeof init.body === "string" ? (JSON.parse(init.body) as unknown) : init.body;
}

async function loaded() {
  await screen.findByTestId("kpi-Flagged accounts");
}

describe("App", () => {
  it("auto-loads combined_demo and renders the 4 KPIs", async () => {
    const calls = mockFetch(defaultHandler());
    render(<App />);
    expect(screen.getAllByTestId("kpi-skeleton")).toHaveLength(4);
    await loaded();
    expect(screen.getByTestId("kpi-Flagged accounts")).toHaveTextContent("4");
    expect(screen.getByTestId("kpi-Fraud rings")).toHaveTextContent("2");
    expect(screen.getByTestId("kpi-Circular loops")).toHaveTextContent("98");
    expect(screen.getByTestId("kpi-Tainted volume")).toHaveTextContent(formatInr(4927249.76));
    expect(formatInr(4927249.76)).toBe("₹49,27,250");
    const analyze = calls.filter((c) => c.url.endsWith("/api/analyze"));
    expect(analyze.length).toBeGreaterThanOrEqual(1);
    expect(bodyOf(analyze.at(-1)!.init)).toEqual({ preset_id: "combined_demo" });
    const select = await screen.findByRole("combobox", { name: "Preset dataset" });
    expect(within(select).getAllByRole("option")).toHaveLength(4);
  });

  it("lists rings and flagged accounts sorted by risk", async () => {
    mockFetch(defaultHandler());
    const user = userEvent.setup();
    render(<App />);
    await loaded();
    // Ring rows are toggle buttons; each row also has a separate PDF download button.
    const rings = within(screen.getByTestId("ring-list")).getAllByRole("button", { pressed: false });
    expect(rings.map((r) => r.textContent)).toEqual([
      expect.stringContaining("Ring A"),
      expect.stringContaining("Ring B"),
    ]);
    await user.click(rings[0]!);
    expect(screen.getByTestId("ring-detail")).toHaveTextContent("Circular layering");
    // Selecting an account opens the inspector drawer.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => json({ account_id: "origin@upi", upstream: [], downstream: [] })),
    );
    await user.click(screen.getByTestId("graph-node-origin@upi"));
    expect(await screen.findByRole("dialog")).toHaveTextContent("origin@upi");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /Flagged Accounts/ }));
    const accounts = within(screen.getByTestId("account-list")).getAllByRole("button");
    expect(accounts.map((a) => a.textContent?.split(/\d/)[0])).toEqual([
      "origin@upi",
      "loop.a@upi",
      "mule.one@upi",
      "cash@upi",
    ]);
  });

  it("switching preset analyses that preset", async () => {
    const calls = mockFetch(defaultHandler());
    const user = userEvent.setup();
    render(<App />);
    await loaded();
    await user.selectOptions(await screen.findByRole("combobox", { name: "Preset dataset" }), "preset_smurfing");
    await waitFor(() =>
      expect(bodyOf(calls.filter((c) => c.url.endsWith("/api/analyze")).at(-1)!.init)).toEqual({
        preset_id: "preset_smurfing",
      }),
    );
  });

  it("shows the top 3 problems of a 422 in the error banner", async () => {
    const details = [1, 2, 3, 4, 5].map((row) => ({ row, column: "amount", problem: "must be greater than 0" }));
    mockFetch(defaultHandler({ "/api/upload": () => envelope(422, "CSV_INVALID", "CSV has invalid rows", details) }));
    const user = userEvent.setup();
    render(<App />);
    await loaded();
    const file = new File(["transaction_id\n"], "broken.csv", { type: "text/csv" });
    await user.upload(screen.getByTestId("csv-input"), file);
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent("CSV has invalid rows");
    const items = within(screen.getByTestId("banner-problems")).getAllByRole("listitem");
    expect(items).toHaveLength(3);
    expect(items[0]).toHaveTextContent("Row 1 (amount): must be greater than 0");
    expect(banner).toHaveTextContent("and 2 more problem(s)");
  });

  it("recovers from an expired session (404) with exactly one re-analysis", async () => {
    let analyzeCalls = 0;
    const calls = mockFetch(
      defaultHandler({
        "/api/analyze": (_url, init) => {
          analyzeCalls += 1;
          const body = bodyOf(init) as { session_id?: string };
          if (body.session_id) return envelope(404, "SESSION_NOT_FOUND", "Unknown or expired session");
          return json(makeResult(`sess-${analyzeCalls}`));
        },
      }),
    );
    const user = userEvent.setup();
    render(<App />);
    await loaded();
    const before = calls.filter((c) => c.url.endsWith("/api/analyze")).length;
    await user.click(screen.getByRole("button", { name: "Refresh scores" }));
    await waitFor(() => expect(calls.filter((c) => c.url.endsWith("/api/analyze")).length).toBe(before + 2));
    const [rescore, rerun] = calls.filter((c) => c.url.endsWith("/api/analyze")).slice(before);
    expect(bodyOf(rescore!.init)).toHaveProperty("session_id");
    expect(bodyOf(rerun!.init)).toEqual({ preset_id: "combined_demo" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await loaded();
  });

  it("rejects a non-CSV upload without calling the API", async () => {
    const calls = mockFetch(defaultHandler());
    const user = userEvent.setup({ applyAccept: false });
    render(<App />);
    await loaded();
    await user.upload(screen.getByTestId("csv-input"), new File(["x"], "notes.txt", { type: "text/plain" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Only .csv files");
    expect(calls.some((c) => c.url.endsWith("/api/upload"))).toBe(false);
  });

  it("shows empty states when nothing is flagged", async () => {
    const empty = makeResult();
    empty.rings = [];
    empty.nodes = empty.nodes.map((n) => ({ ...n, risk_tier: "LOW", ring_id: null }));
    mockFetch(defaultHandler({ "/api/analyze": () => json(empty) }));
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByText("No fraud rings detected in this dataset.")).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: /Flagged Accounts/ }));
    expect(screen.getByText("No flagged accounts at the current thresholds.")).toBeInTheDocument();
  });
});

describe("apiClient", () => {
  it("maps the error envelope to ApiError", async () => {
    mockFetch(() => envelope(413, "CSV_TOO_LARGE", "Too big", [{ max_bytes: 1 }]));
    const err = await request("/api/upload").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ code: "CSV_TOO_LARGE", status: 413, message: "Too big", details: [{ max_bytes: 1 }] });
  });

  it("maps network failures and non-envelope errors", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    await expect(request("/api/presets")).rejects.toMatchObject({ code: "NETWORK_ERROR", status: 0 });
    mockFetch(() => new Response("<html>bad gateway</html>", { status: 502 }));
    await expect(request("/api/presets")).rejects.toMatchObject({ code: "HTTP_ERROR", status: 502 });
  });

  it("passes the abort signal through", async () => {
    const calls = mockFetch(() => json([]));
    const controller = new AbortController();
    await request("/api/presets", { signal: controller.signal });
    expect(calls[0]!.init.signal).toBe(controller.signal);
  });

  it("downloads an STR PDF per ring from the sidebar and from the freeze bar", async () => {
    mockFetch(defaultHandler());
    saved.length = 0;
    const user = userEvent.setup();
    render(<App />);
    await loaded();
    await user.click(screen.getByRole("button", { name: "Download STR PDF for Ring A" }));
    await user.click(screen.getByRole("button", { name: "Download STR PDF for Ring B" }));
    const stamp = new Date();
    const ymd = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, "0")}${String(stamp.getDate()).padStart(2, "0")}`;
    await waitFor(() => expect(saved).toHaveLength(2));
    expect(saved.map((s) => s.filename)).toEqual([
      `MuleTrace_STR_Ring_A_${ymd}.pdf`,
      `MuleTrace_STR_Ring_B_${ymd}.pdf`,
    ]);
    expect(saved.every((s) => s.pages >= 1)).toBe(true);
    // Freeze bar defaults to the highest-risk ring (Ring A).
    await user.click(screen.getByRole("button", { name: "Download STR PDF" }));
    await waitFor(() => expect(saved).toHaveLength(3));
    expect(saved[2]!.filename).toBe(`MuleTrace_STR_Ring_A_${ymd}.pdf`);
  });

  it("has a skip link that moves focus to the investigation area", async () => {
    mockFetch(defaultHandler());
    const user = userEvent.setup();
    render(<App />);
    await loaded();
    await user.tab();
    const skip = screen.getByRole("link", { name: "Skip to investigation" });
    expect(skip).toHaveFocus();
    expect(skip).toHaveAttribute("href", "#investigation");
    expect(document.getElementById("investigation")).toHaveAttribute("tabindex", "-1");
  });

  it("validates CSV files client-side", () => {
    expect(validateCsvFile(new File(["a"], "data.CSV"))).toBeNull();
    expect(validateCsvFile(new File(["a"], "data.xlsx"))).toMatch(/Only .csv/);
    expect(validateCsvFile(new File([], "empty.csv"))).toMatch(/empty/);
    const big = new File(["a"], "big.csv");
    Object.defineProperty(big, "size", { value: MAX_UPLOAD_BYTES + 1 });
    expect(validateCsvFile(big)).toMatch(/10 MB/);
  });
});
