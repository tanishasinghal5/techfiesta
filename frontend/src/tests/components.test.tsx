import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";

import { GraphCanvas } from "../components/GraphCanvas";
import { NodeInspectorDrawer } from "../components/NodeInspectorDrawer";
import type { TrailResponse } from "../types/api";
import { makeResult } from "./fixtures";

const trail: TrailResponse = {
  account_id: "origin@upi",
  upstream: [],
  downstream: [
    {
      accounts: ["origin@upi", "mule.one@upi", "cash@upi"],
      transaction_ids: ["T1", "T2"],
      epochs: [100, 200],
      amounts: [1000, 990],
      depth: 2,
      volume: 1990,
    },
  ],
};

function stubTrail(body: unknown, status = 200, gate?: Promise<void>) {
  const fn = vi.fn(async (_input: RequestInfo | URL) => {
    if (gate) await gate;
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

function Harness({ onSelect = () => undefined }: { onSelect?: (id: string) => void }) {
  const result = makeResult();
  const [open, setOpen] = useState(false);
  const node = result.nodes.find((n) => n.id === "origin@upi")!;
  return (
    <div>
      <button type="button" onClick={() => setOpen(true)}>
        Inspect origin
      </button>
      {open && (
        <NodeInspectorDrawer
          node={node}
          sessionId={result.session_id}
          ringLabel="Ring B"
          onClose={() => setOpen(false)}
          onSelectAccount={onSelect}
        />
      )}
    </div>
  );
}

describe("NodeInspectorDrawer", () => {
  it("renders reasons, metrics and the trail; Escape closes and returns focus", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetchMock = stubTrail(trail, 200, gate);
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<Harness onSelect={onSelect} />);
    const trigger = screen.getByRole("button", { name: "Inspect origin" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Close inspector" })).toHaveFocus();
    expect(within(dialog).getByTestId("reasons")).toHaveTextContent("Funds leave within 5 minutes");
    expect(within(dialog).getByTestId("role-badge")).toHaveTextContent("Originator");
    expect(within(dialog).getByTestId("metrics")).toHaveTextContent("Pass-through");
    expect(within(dialog).getByTestId("metrics")).toHaveTextContent("0.90");
    expect(within(dialog).getByTestId("trail-loading")).toBeInTheDocument();
    release();
    const trailBox = await within(dialog).findByTestId("trail");
    expect(trailBox).toHaveTextContent("Money out (downstream) · 1");
    expect(trailBox).toHaveTextContent("No chronological trails within the window.");
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain("/api/sessions/sess-1/nodes/origin%40upi/trail?max_depth=5");
    await user.click(within(trailBox).getByRole("button", { name: "cash@upi" }));
    expect(onSelect).toHaveBeenCalledWith("cash@upi");
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("traps focus inside the dialog", async () => {
    stubTrail(trail);
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Inspect origin" }));
    await screen.findByTestId("trail");
    const dialog = screen.getByRole("dialog");
    const close = within(dialog).getByRole("button", { name: "Close inspector" });
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(close);
    await user.tab();
    expect(close).toHaveFocus();
  });

  it("shows an expired-session message when the trail returns 404", async () => {
    stubTrail({ error: { code: "SESSION_NOT_FOUND", message: "gone", details: [] } }, 404);
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Inspect origin" }));
    expect(await screen.findByText(/session expired/i)).toBeInTheDocument();
  });
});

describe("GraphCanvas", () => {
  it("hides noise by default, reveals device links on toggle and selects on click", async () => {
    const result = makeResult();
    result.edges = [
      { id: "t1", source: "origin@upi", target: "quiet@upi", amount: 10, timestamp: "2026-11-01T00:00:00Z", epoch: 1, channel: "UPI", edge_type: "TRANSFER", is_suspicious: false },
    ];
    result.device_links = [
      { source: "mule.one@upi", target: "cash@upi", shared_type: "DEVICE", shared_value: "a1b2c3d4e5f60718" },
    ];
    const onSelect = vi.fn();
    const user = userEvent.setup();
    render(<GraphCanvas result={result} selectedId={null} focusRingId={null} onSelect={onSelect} />);
    const graph = screen.getByTestId("force-graph");
    // 4 flagged + quiet (1 hop); calm and merchant are pruned.
    expect(graph).toHaveAttribute("data-nodes", "5");
    expect(graph).toHaveAttribute("data-device-links", "0");
    await user.click(screen.getByRole("checkbox", { name: /Reveal shared devices/ }));
    await waitFor(() => expect(screen.getByTestId("force-graph")).toHaveAttribute("data-device-links", "1"));
    await user.click(screen.getByRole("checkbox", { name: /Hide normal noise/ }));
    expect(screen.getByTestId("force-graph")).toHaveAttribute("data-nodes", "7");
    await user.click(screen.getByTestId("graph-node-origin@upi"));
    expect(onSelect).toHaveBeenCalledWith("origin@upi");
  });
});

// --------------------------------------------------------------------------- Step 4.3

import { FreezeSimulatorBar, formatPct, togglePick } from "../components/FreezeSimulatorBar";
import { ReplayControls } from "../components/ReplayControls";
import type { ReplayClock } from "../lib/replayEngine";

function FreezeHarness({ onResult = () => undefined }: { onResult?: (r: unknown) => void }) {
  const result = makeResult();
  const [picked, setPicked] = useState<string[]>([]);
  const [pickMode, setPickMode] = useState(false);
  return (
    <FreezeSimulatorBar
      result={result}
      focusRingId="RING-B"
      picked={picked}
      onPickedChange={setPicked}
      pickMode={pickMode}
      onPickModeChange={setPickMode}
      onResult={onResult}
    />
  );
}

describe("FreezeSimulatorBar", () => {
  it("auto-selects the ring's top-2 choke points and shows server numbers in en-IN", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response(
        JSON.stringify({
          frozen_ids: ["origin@upi", "cash@upi"],
          flow_blocked_pct: 87.456,
          blocked_volume: 1234567.4,
          total_volume: 1411600,
          severed_edge_ids: ["T1", "T2"],
          starved_edge_ids: ["T3"],
          per_ring: [{ ring_id: "RING-B", label: "Ring B", frozen_member_ids: ["origin@upi"], flow_blocked_pct: 100, blocked_volume: 1, total_volume: 1 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    const onResult = vi.fn();
    const user = userEvent.setup();
    render(<FreezeHarness onResult={onResult} />);
    await user.click(screen.getByRole("button", { name: /Auto-select Ring B choke points/ }));
    const chips = within(screen.getByRole("list", { name: "Accounts to freeze" })).getAllByRole("listitem");
    expect(chips.map((c) => c.textContent)).toEqual([expect.stringContaining("origin@upi"), expect.stringContaining("cash@upi")]);
    await user.click(screen.getByRole("button", { name: "Run simulation" }));
    expect(await screen.findByTestId("freeze-pct")).toHaveTextContent("After 87.5%");
    expect(screen.getByTestId("freeze-outcome")).toHaveTextContent("Before 0.0%");
    expect(screen.getByTestId("freeze-volume")).toHaveTextContent("₹12,34,567");
    expect(screen.getByTestId("freeze-outcome")).toHaveTextContent("of ₹14,11,600");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toContain("/api/sessions/sess-1/simulate-freeze");
    expect(JSON.parse(String(init?.body))).toEqual({ account_ids: ["origin@upi", "cash@upi"] });
    expect(onResult).toHaveBeenLastCalledWith(expect.objectContaining({ flow_blocked_pct: 87.456 }));
    await user.click(screen.getByRole("button", { name: "Remove origin@upi" }));
    expect(within(screen.getByRole("list", { name: "Accounts to freeze" })).getAllByRole("listitem")).toHaveLength(1);
  });

  it("shows an error state when the API fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify({ error: { code: "ACCOUNT_NOT_FOUND", message: "Unknown account(s) in this session", details: [] } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );
    const user = userEvent.setup();
    render(<FreezeHarness />);
    await user.click(screen.getByRole("button", { name: /Auto-select/ }));
    await user.click(screen.getByRole("button", { name: "Run simulation" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unknown account(s) in this session");
    expect(screen.queryByTestId("freeze-outcome")).not.toBeInTheDocument();
  });

  it("enforces at most 5 accounts and formats percentages", () => {
    let picked: string[] = [];
    for (const id of ["a", "b", "c", "d", "e"]) picked = togglePick(picked, id)!;
    expect(picked).toHaveLength(5);
    expect(togglePick(picked, "f")).toBeNull();
    expect(togglePick(picked, "c")).toEqual(["a", "b", "d", "e"]);
    expect(formatPct(100)).toBe("100.0%");
    expect(formatPct(Number.NaN)).toBe("0.0%");
  });
});

describe("App freeze picking", () => {
  it("blocks a sixth pick with a notice", async () => {
    const { default: App } = await import("../App");
    const result = makeResult();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        const body = url.endsWith("/api/presets") ? [] : result;
        return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
      }),
    );
    const user = userEvent.setup();
    render(<App />);
    await screen.findByTestId("force-graph");
    await user.click(screen.getByRole("checkbox", { name: /Hide normal noise/ })); // show all 7
    await user.click(screen.getByRole("checkbox", { name: "Pick on graph" }));
    for (const id of ["mule.one@upi", "origin@upi", "quiet@upi", "loop.a@upi", "cash@upi"]) {
      await user.click(screen.getByTestId(`graph-node-${id}`));
    }
    const chips = () => within(screen.getByRole("list", { name: "Accounts to freeze" })).getAllByRole("listitem");
    expect(chips()).toHaveLength(5);
    await user.click(screen.getByTestId("graph-node-calm@upi"));
    expect(chips()).toHaveLength(5);
    expect(screen.getByRole("status")).toHaveTextContent("at most 5 accounts");
    await user.click(screen.getByTestId("graph-node-origin@upi")); // toggles off
    expect(chips()).toHaveLength(4);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(); // pick mode never opens the inspector
  });
});

describe("ReplayControls", () => {
  it("cancels its animation frame on unmount", async () => {
    const frames = new Map<number, (t: number) => void>();
    let id = 0;
    const clock: ReplayClock = {
      now: () => 0,
      requestFrame: (cb) => {
        frames.set(++id, cb);
        return id;
      },
      cancelFrame: (fid) => void frames.delete(fid),
    };
    const onEpoch = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<ReplayControls result={makeResult()} ringId={null} onEpochChange={onEpoch} clock={clock} />);
    expect(screen.getByTestId("replay-time")).toHaveTextContent("All time");
    await user.click(screen.getByRole("button", { name: "Play" }));
    expect(frames.size).toBe(1);
    expect(onEpoch).toHaveBeenLastCalledWith(1793497754);
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
    unmount();
    expect(frames.size).toBe(0);
  });

  it("scrubbing reports the epoch and Reset returns to all time", async () => {
    const onEpoch = vi.fn();
    const user = userEvent.setup();
    render(<ReplayControls result={makeResult()} ringId={null} onEpochChange={onEpoch} />);
    const slider = screen.getByRole("slider", { name: "Replay time" });
    // fireEvent-style change via user typing is not supported on range inputs; set value directly
    const { fireEvent } = await import("@testing-library/react");
    fireEvent.change(slider, { target: { value: "1794000000" } });
    expect(onEpoch).toHaveBeenLastCalledWith(expect.any(Number));
    expect(Math.abs((onEpoch.mock.lastCall?.[0] as number) - 1794000000)).toBeLessThan(5000);
    await user.click(screen.getByRole("button", { name: "Reset" }));
    expect(onEpoch).toHaveBeenLastCalledWith(null);
    expect(screen.getByTestId("replay-time")).toHaveTextContent("All time");
  });
});

// --------------------------------------------------------------------------- Step 4.4

import { fireEvent } from "@testing-library/react";
import { ThresholdPanel } from "../components/ThresholdPanel";
import type { AccountNode, AnalysisResult, FeedbackResponse } from "../types/api";

type Route = (url: string, init: RequestInit) => Response | Promise<Response>;

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function routeFetch(routes: Record<string, Route>) {
  const calls: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : null });
      const key = Object.keys(routes).find((k) => url.includes(k));
      if (!key) return jsonResponse({ error: { code: "NOT_FOUND", message: "nf", details: [] } }, 404);
      return routes[key]!(url, init);
    }),
  );
  return calls;
}

async function renderApp(routes: Record<string, Route>) {
  const { default: App } = await import("../App");
  const calls = routeFetch({ "/api/presets": () => jsonResponse([]), ...routes });
  const user = userEvent.setup();
  render(<App />);
  await screen.findByTestId("kpi-Flagged accounts");
  return { calls, user };
}

describe("ThresholdPanel", () => {
  it("exposes three labelled sliders and applies only on submit", async () => {
    const onApply = vi.fn();
    const user = userEvent.setup();
    render(
      <ThresholdPanel
        current={{ risk_threshold: 75, dwell_threshold_mins: 10, pass_through_threshold: 0.85 }}
        busy={false}
        onApply={onApply}
      />,
    );
    const sliders = screen.getAllByRole("slider");
    expect(sliders).toHaveLength(3);
    const risk = screen.getByRole("slider", { name: /Risk cutoff/ });
    expect(risk).toHaveAttribute("min", "40");
    expect(risk).toHaveAttribute("max", "95");
    expect(screen.getByRole("slider", { name: /Dwell threshold/ })).toHaveAttribute("max", "60");
    expect(screen.getByRole("slider", { name: /Pass-through/ })).toHaveAttribute("min", "0.5");
    const apply = screen.getByRole("button", { name: "Apply & Recalculate" });
    expect(apply).toBeDisabled();
    fireEvent.change(risk, { target: { value: "82" } });
    expect(screen.getByTestId("value-risk_threshold")).toHaveTextContent("82");
    expect(onApply).not.toHaveBeenCalled();
    apply.focus();
    await user.keyboard("{Enter}");
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith({ risk_threshold: 82, dwell_threshold_mins: 10, pass_through_threshold: 0.85 });
    await user.click(screen.getByRole("button", { name: "Reset defaults" }));
    expect(screen.getByTestId("value-risk_threshold")).toHaveTextContent("75");
  });

  it("dragging sliders sends no request; Apply sends exactly the chosen payload once", async () => {
    const { calls, user } = await renderApp({ "/api/analyze": () => jsonResponse(makeResult()) });
    const before = calls.length;
    const risk = screen.getByRole("slider", { name: /Risk cutoff/ });
    for (const v of ["76", "78", "81", "85", "90"]) fireEvent.change(risk, { target: { value: v } });
    fireEvent.change(screen.getByRole("slider", { name: /Dwell threshold/ }), { target: { value: "15" } });
    expect(calls.length).toBe(before);
    await user.click(screen.getByRole("button", { name: "Apply & Recalculate" }));
    await waitFor(() => expect(calls.length).toBe(before + 1));
    expect(calls.at(-1)!.body).toEqual({
      session_id: "sess-1",
      thresholds: { risk_threshold: 90, dwell_threshold_mins: 15, pass_through_threshold: 0.85 },
    });
  });
});

function feedbackResponse(base: AnalysisResult, node: Partial<AccountNode> & { id: string }, flagged: number): FeedbackResponse {
  const original = base.nodes.find((n) => n.id === node.id)!;
  return {
    updated_nodes: [{ ...original, ...node }],
    summary: { ...base.summary, flagged_accounts: flagged },
  };
}

describe("Analyst feedback", () => {
  it("patches the node, summary and ring average from the response, then Undo restores", async () => {
    const base = makeResult();
    let call = 0;
    const { calls, user } = await renderApp({
      "/api/analyze": () => jsonResponse(base),
      "/feedback": () => {
        call += 1;
        return jsonResponse(
          call === 1
            ? feedbackResponse(base, { id: "origin@upi", risk_score: 20, risk_tier: "LOW", analyst_status: "FALSE_POSITIVE" }, 3)
            : feedbackResponse(base, { id: "origin@upi" }, 4),
        );
      },
    });
    await user.click(screen.getByRole("tab", { name: /Flagged Accounts/ }));
    await user.click(within(screen.getByTestId("account-list")).getByRole("button", { name: /origin@upi/ }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Mark false positive" }));
    expect(await within(dialog).findByRole("button", { name: "Undo" })).toBeInTheDocument();
    expect(within(dialog).getByTestId("analyst-status")).toHaveTextContent("False positive");
    expect(within(dialog).getByRole("heading", { name: "origin@upi" }).parentElement).toHaveTextContent("20 LOW");
    expect(screen.getByTestId("kpi-Flagged accounts")).toHaveTextContent("3");
    const feedbackCalls = calls.filter((c) => c.url.includes("/feedback"));
    expect(feedbackCalls[0]!.body).toEqual({ account_id: "origin@upi", verdict: "FALSE_POSITIVE" });
    // Ring averages are recomputed from member scores and the sidebar re-sorts:
    // Ring B = (62.1 + 20 + 41) / 3 = 41; Ring A's fixture lists 2 members with no node (score 0) -> 29.
    await user.click(screen.getByRole("tab", { name: /Fraud Rings/ }));
    const ringRows = within(screen.getByTestId("ring-list")).getAllByRole("button", { pressed: false });
    expect(ringRows).toHaveLength(2);
    expect(ringRows[0]).toHaveTextContent("Ring Bavg risk 41");
    expect(ringRows[1]).toHaveTextContent("Ring Aavg risk 29");
    // Undo posts the opposite verdict, which removes the pin.
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(within(screen.getByRole("dialog")).getByTestId("analyst-status")).toHaveTextContent("Unreviewed"));
    expect(calls.filter((c) => c.url.includes("/feedback"))[1]!.body).toEqual({ account_id: "origin@upi", verdict: "CONFIRMED_FRAUD" });
    expect(screen.getByTestId("kpi-Flagged accounts")).toHaveTextContent("4");
  });

  it("rolls back the optimistic status and shows an error when the API returns 500", async () => {
    const base = makeResult();
    const { user } = await renderApp({
      "/api/analyze": () => jsonResponse(base),
      "/feedback": () => jsonResponse({ error: { code: "INTERNAL_ERROR", message: "An unexpected error occurred", details: [] } }, 500),
    });
    await user.click(screen.getByRole("tab", { name: /Flagged Accounts/ }));
    await user.click(within(screen.getByTestId("account-list")).getByRole("button", { name: /origin@upi/ }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Confirm fraud" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Feedback was not saved: An unexpected error occurred");
    expect(within(dialog).getByTestId("analyst-status")).toHaveTextContent("Unreviewed");
    expect(within(dialog).getByRole("button", { name: "Confirm fraud" })).toBeEnabled();
    expect(screen.getByTestId("kpi-Flagged accounts")).toHaveTextContent("4");
  });

  it("keeps keyboard focus in the drawer after a verdict, so Escape still closes it", async () => {
    const base = makeResult();
    const { user } = await renderApp({
      "/api/analyze": () => jsonResponse(base),
      "/feedback": () =>
        jsonResponse(feedbackResponse(base, { id: "origin@upi", risk_score: 20, risk_tier: "LOW", analyst_status: "FALSE_POSITIVE" }, 3)),
    });
    await user.click(screen.getByRole("tab", { name: /Flagged Accounts/ }));
    await user.click(within(screen.getByTestId("account-list")).getByRole("button", { name: /origin@upi/ }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Mark false positive" }));
    const undo = await within(dialog).findByRole("button", { name: "Undo" });
    await waitFor(() => expect(undo).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
