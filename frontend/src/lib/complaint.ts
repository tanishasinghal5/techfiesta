/** Victim Complaint helpers: finding the reported transfer and drawing where its money went. */
import type { AnalysisResult, ComplaintTrace, Edge, TracePath } from "../types/api";

/** How long after the transfer the bank hears about it. `null` minutes = the end of the data. */
export const REPORT_DELAYS: { id: string; label: string; mins: number | null }[] = [
  { id: "5", label: "5 min", mins: 5 },
  { id: "15", label: "15 min", mins: 15 },
  { id: "60", label: "1 hour", mins: 60 },
  { id: "360", label: "6 hours", mins: 360 },
  { id: "1440", label: "1 day", mins: 1440 },
  { id: "end", label: "End of data", mins: null },
];
export const DEFAULT_DELAY = "15";

/** Payments into a ring from accounts that are not flagged, largest first: likely victims. */
export function paymentsIntoRings(result: AnalysisResult, ringId?: string | null): Edge[] {
  const ringOf = new Map(result.nodes.map((n) => [n.id, n.ring_id]));
  const flagged = new Set(result.nodes.filter((n) => n.risk_tier !== "LOW").map((n) => n.id));
  return result.edges
    .filter((e) => {
      const ring = ringOf.get(e.target);
      return ring && (!ringId || ring === ringId) && flagged.has(e.target) && !flagged.has(e.source);
    })
    .sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id));
}

/** Transfers whose id, sender or receiver contains the text; exact ids first, then newest. */
export function searchTransfers(result: AnalysisResult, text: string): Edge[] {
  const q = text.trim().toLowerCase();
  if (!q) return [];
  return result.edges
    .filter((e) => [e.id, e.source, e.target].some((v) => v.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.id.toLowerCase() === q) - Number(a.id.toLowerCase() === q) || b.epoch - a.epoch);
}

/** The route most of the money took to the account that now holds the most of it. */
export function mainPath(trace: ComplaintTrace): TracePath {
  const back: ComplaintTrace["moves"] = [];
  const seen = new Set<string>();
  let at = [...trace.holders].sort((a, b) => b.held - a.held)[0]?.account_id ?? trace.first_account_id;
  let before = Infinity;
  while (at !== trace.first_account_id && !seen.has(at)) {
    seen.add(at);
    const into = trace.moves.filter((m) => m.target === at && m.secs_after <= before).sort((a, b) => b.carried - a.carried)[0];
    if (!into) break;
    back.unshift(into);
    at = into.source;
    before = into.secs_after;
  }
  const hops = [
    { source: trace.victim_id, target: trace.first_account_id, transaction_id: trace.transaction_id, amount: trace.amount, secs: 0 },
    ...back.map((m) => ({ source: m.source, target: m.target, transaction_id: m.transaction_id, amount: m.carried, secs: m.secs_after })),
  ];
  const last = hops[hops.length - 1]!;
  const pct = (amount: number) => (trace.amount ? Math.min(100, (100 * amount) / trace.amount) : 0);
  return {
    accounts: [trace.victim_id, ...hops.map((h) => h.target)],
    hops: hops.map((h, i) => ({
      source: h.source,
      target: h.target,
      transaction_id: h.transaction_id,
      amount: h.amount,
      timestamp: new Date((trace.epoch + h.secs) * 1000).toISOString(),
      delta_secs: i ? h.secs - hops[i - 1]!.secs : 0,
      retained_pct: pct(h.amount),
    })),
    hop_count: hops.length,
    elapsed_secs: last.secs,
    start_amount: trace.amount,
    end_amount: last.amount,
    retained_pct: pct(last.amount),
  };
}

export const CHART_MIN_SECS = 60;

/** 0..1 on a log scale from one minute to `end` seconds: the first hour matters most. */
export function logX(secs: number, end: number): number {
  const top = Math.max(end, CHART_MIN_SECS * 10);
  const s = Math.min(Math.max(secs, CHART_MIN_SECS), top);
  return Math.log(s / CHART_MIN_SECS) / Math.log(top / CHART_MIN_SECS);
}
