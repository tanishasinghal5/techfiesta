/** Pure helpers for Live Watch. */
import type { LiveAlert, LiveScorecard } from "../types/api";

/** "ALERT-3" -> "3". */
export function alertNumber(alert: Pick<LiveAlert, "alert_id">): string {
  return alert.alert_id.replace("ALERT-", "");
}

export interface LiveBin {
  volume: number;
  /** Contains a transfer between accounts of an alert. */
  ring: boolean;
  /** 0..1, square-root scale so ordinary days stay visible next to a ring. */
  height: number;
}

export function liveBins(
  arrived: readonly { epoch: number; amount: number }[],
  alerts: readonly Pick<LiveAlert, "active" | "transfers">[],
  min: number,
  max: number,
  n: number,
): LiveBin[] {
  const span = Math.max(1, max - min);
  const index = (epoch: number) => Math.min(n - 1, Math.max(0, Math.floor(((epoch - min) / span) * n)));
  const bins: LiveBin[] = Array.from({ length: n }, () => ({ volume: 0, ring: false, height: 0 }));
  for (const t of arrived) bins[index(t.epoch)]!.volume += t.amount;
  for (const a of alerts) if (a.active) for (const t of a.transfers) bins[index(t.epoch)]!.ring = true;
  const peak = Math.max(1, ...bins.map((b) => b.volume));
  for (const b of bins) b.height = Math.sqrt(b.volume / peak);
  return bins;
}

/** One sentence: how many rings were caught mid-flow, and how many warnings came to nothing. */
export function scoreSummary(card: LiveScorecard): string {
  const total = card.rings.length;
  const caught = card.rings.filter((r) => r.alert_id !== null && r.moved_after_alert > 0).length;
  const rings = total === 1 ? "ring" : "rings";
  const first = total ? `${caught} of ${total} ${rings} caught while money was still moving` : "No ring in this dataset";
  const wrong = card.alerts_not_confirmed;
  return wrong ? `${first}, ${wrong} warning${wrong === 1 ? "" : "s"} came to nothing` : `${first}, no false warnings`;
}
