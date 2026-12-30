import { alertNumber, liveBins, scoreSummary } from "../lib/live";
import { parseRoute } from "../app/router";
import type { LiveScorecard } from "../types/api";

const ring = (id: string, alert: string | null, after: number): LiveScorecard["rings"][number] => ({
  ring_id: id,
  label: id,
  pattern_type: "SMURFING",
  alert_id: alert,
  transfers_total: 10,
  transfers_before_alert: 4,
  total_volume: 100,
  moved_after_alert: after,
  moved_after_pct: after,
  held_at_alert: 20,
});

describe("live helpers", () => {
  it("bins volume by time and marks only bins with money from an active alert", () => {
    const arrived = [
      { epoch: 0, amount: 1 },
      { epoch: 50, amount: 4 },
      { epoch: 100, amount: 3 },
    ];
    const transfers = [{ source: "a", target: "b", amount: 4, epoch: 50 }];
    const bins = liveBins(arrived, [{ active: true, transfers }], 0, 100, 4);
    expect(bins.map((b) => b.volume)).toEqual([1, 0, 4, 3]);
    expect(bins.map((b) => b.ring)).toEqual([false, false, true, false]);
    expect(bins[2]!.height).toBe(1);
    expect(liveBins(arrived, [{ active: false, transfers }], 0, 100, 4).some((b) => b.ring)).toBe(false);
  });

  it("does not count a ring whose money had all moved as caught", () => {
    const card = { rings: [ring("A", "ALERT-1", 60), ring("B", "ALERT-2", 0), ring("C", null, 0)], alerts_fired: 3, alerts_not_confirmed: 1 };
    expect(scoreSummary(card)).toBe("1 of 3 rings caught while money was still moving, 1 warning came to nothing");
    expect(scoreSummary({ rings: [ring("A", "ALERT-1", 5)], alerts_fired: 1, alerts_not_confirmed: 0 })).toBe(
      "1 of 1 ring caught while money was still moving, no false warnings",
    );
  });

  it("has a route and a short alert number", () => {
    expect(parseRoute("/app/live").page).toBe("live");
    expect(alertNumber({ alert_id: "ALERT-12" })).toBe("12");
  });
});
