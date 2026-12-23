/** Derived, deterministic views of an AnalysisResult: why-flagged chips, loops, alerts, ring stats. */
import type { AccountNode, AnalysisResult, Edge, Ring } from "../types/api";
import { formatDuration, formatInr, shortId } from "./format";

export interface WhyChip {
  key: string;
  text: string;
  strong: boolean;
}

export interface LoopInfo {
  id: string;
  ringId: string;
  ringLabel: string;
  accounts: string[];
  /** Earliest time-ordered transfer chosen on each hop (closing hop last). */
  hops: Edge[];
  amount: number;
  durationSecs: number;
  closedAt: number;
}

/** Index edges by "source\0target", sorted by time. */
export function pairIndex(edges: Edge[]): Map<string, Edge[]> {
  const out = new Map<string, Edge[]>();
  for (const e of edges) {
    const key = `${e.source}\u0000${e.target}`;
    const list = out.get(key);
    if (list) list.push(e);
    else out.set(key, [e]);
  }
  for (const list of out.values()) list.sort((a, b) => a.epoch - b.epoch);
  return out;
}

/** Loops from every ring's cycle_paths, each made time-ordered hop by hop. */
export function loopDetails(result: AnalysisResult, index = pairIndex(result.edges)): LoopInfo[] {
  const out: LoopInfo[] = [];
  for (const ring of result.rings) {
    ring.cycle_paths.forEach((path, k) => {
      if (path.length < 2) return;
      const hops: Edge[] = [];
      let t = -Infinity;
      for (let i = 0; i < path.length; i++) {
        const a = path[i]!;
        const b = path[(i + 1) % path.length]!;
        const list = index.get(`${a}\u0000${b}`) ?? [];
        const pick = list.find((e) => e.epoch >= t) ?? list[0];
        if (!pick) continue;
        hops.push(pick);
        t = pick.epoch;
      }
      if (!hops.length) return;
      const first = Math.min(...hops.map((h) => h.epoch));
      const last = Math.max(...hops.map((h) => h.epoch));
      out.push({
        id: `${ring.ring_id}:${k}`,
        ringId: ring.ring_id,
        ringLabel: ring.label,
        accounts: path,
        hops,
        amount: hops.reduce((s, h) => s + h.amount, 0),
        durationSecs: last - first,
        closedAt: last,
      });
    });
  }
  return out;
}

export function loopLengthFor(loops: LoopInfo[], id: string): number | null {
  const hit = loops.find((l) => l.accounts.includes(id));
  return hit ? hit.accounts.length : null;
}

/** Shared device / IP values per account. */
export function deviceCounts(result: AnalysisResult): Map<string, number> {
  const values = new Map<string, Set<string>>();
  for (const l of result.device_links) {
    for (const a of [l.source, l.target]) {
      const set = values.get(a) ?? new Set<string>();
      set.add(`${l.shared_type}:${l.shared_value}`);
      values.set(a, set);
    }
  }
  return new Map([...values].map(([k, v]) => [k, v.size]));
}

/** Short evidence chips from real feature values, strongest first. */
export function whyFlagged(
  node: AccountNode,
  ctx: { loops: LoopInfo[]; devices: Map<string, number>; dwellThreshold: number; passThreshold: number },
): WhyChip[] {
  const m = node.metrics;
  const out: WhyChip[] = [];
  if (m.pass_through_ratio >= 0.5)
    out.push({ key: "pt", text: `pass-through ${m.pass_through_ratio.toFixed(2)}`, strong: m.pass_through_ratio > ctx.passThreshold });
  if (m.avg_dwell_mins < 24 * 60 && m.in_degree > 0 && m.out_degree > 0)
    out.push({ key: "dwell", text: `dwell ${formatDuration(m.avg_dwell_mins * 60)}`, strong: m.avg_dwell_mins < ctx.dwellThreshold });
  const loopLen = loopLengthFor(ctx.loops, node.id);
  if (loopLen) out.push({ key: "loop", text: `in ${loopLen}-hop loop`, strong: true });
  else if (m.cycle_count > 0) out.push({ key: "loop", text: `${m.cycle_count} loop${m.cycle_count === 1 ? "" : "s"}`, strong: false });
  const dev = ctx.devices.get(node.id) ?? 0;
  if (dev > 0) out.push({ key: "dev", text: `${dev} shared device${dev === 1 ? "" : "s"}/IP`, strong: dev >= 2 });
  if (m.out_degree >= 5 && m.fan_ratio >= 2) out.push({ key: "fan", text: `fan-out ${m.out_degree}`, strong: true });
  if (m.in_degree >= 5 && m.fan_ratio <= 0.5) out.push({ key: "fanin", text: `fan-in ${m.in_degree}`, strong: true });
  if (m.max_chain_depth >= 3) out.push({ key: "chain", text: `${m.max_chain_depth}-hop chain`, strong: false });
  if (node.risk_score - node.base_score >= 1) out.push({ key: "prop", text: `+${(node.risk_score - node.base_score).toFixed(0)} propagated`, strong: false });
  return out;
}

// --------------------------------------------------------------------------- alerts

export type AlertKind = "loop" | "burst" | "device";

export interface AlertItem {
  id: string;
  kind: AlertKind;
  epoch: number;
  title: string;
  detail: string;
  ringId: string | null;
  accountId: string | null;
  highlight: string[];
  closed: boolean;
}

export function buildAlerts(result: AnalysisResult, loops: LoopInfo[]): AlertItem[] {
  const out: AlertItem[] = [];
  const nodes = new Map(result.nodes.map((n) => [n.id, n]));
  const th = result.summary.thresholds;
  for (const l of loops) {
    out.push({
      id: `loop:${l.id}`,
      kind: "loop",
      epoch: l.closedAt,
      title: `Loop closed in ${l.ringLabel}`,
      detail: `${l.accounts.length} accounts · ${formatInr(l.amount)} in ${formatDuration(l.durationSecs)}`,
      ringId: l.ringId,
      accountId: null,
      highlight: l.accounts,
      closed: true,
    });
  }
  const firstOut = new Map<string, Edge>();
  for (const e of result.edges) {
    const cur = firstOut.get(e.source);
    if (e.is_suspicious && (!cur || e.epoch < cur.epoch)) firstOut.set(e.source, e);
  }
  for (const n of result.nodes) {
    if (n.risk_tier === "LOW") continue;
    const m = n.metrics;
    if (!(m.avg_dwell_mins < th.dwell_threshold_mins && m.pass_through_ratio > th.pass_through_threshold)) continue;
    const e = firstOut.get(n.id);
    out.push({
      id: `burst:${n.id}`,
      kind: "burst",
      epoch: e?.epoch ?? result.summary.time_bounds.min_epoch,
      title: "Rapid pass-through",
      detail: `${shortId(n.id, 24)} forwarded ${(m.pass_through_ratio * 100).toFixed(0)}% after ${formatDuration(m.avg_dwell_mins * 60)}`,
      ringId: n.ring_id,
      accountId: n.id,
      highlight: [n.id],
      closed: false,
    });
  }
  const firstSeen = new Map<string, number>();
  for (const e of result.edges) {
    for (const a of [e.source, e.target]) {
      const cur = firstSeen.get(a);
      if (cur === undefined || e.epoch < cur) firstSeen.set(a, e.epoch);
    }
  }
  const byValue = new Map<string, { type: string; accounts: Set<string> }>();
  for (const l of result.device_links) {
    const a = nodes.get(l.source);
    const b = nodes.get(l.target);
    if (!a || !b || (a.risk_tier === "LOW" && b.risk_tier === "LOW")) continue;
    const key = `${l.shared_type}:${l.shared_value}`;
    const g = byValue.get(key) ?? { type: l.shared_type, accounts: new Set<string>() };
    g.accounts.add(l.source);
    g.accounts.add(l.target);
    byValue.set(key, g);
  }
  for (const [key, g] of byValue) {
    const accts = [...g.accounts];
    const ring = accts.map((a) => nodes.get(a)?.ring_id).find((r) => r) ?? null;
    out.push({
      id: `device:${key}`,
      kind: "device",
      epoch: Math.min(...accts.map((a) => firstSeen.get(a) ?? Infinity)),
      title: `Shared ${g.type === "IP" ? "IP" : "device"} link`,
      detail: `${accts.length} accounts on one ${g.type === "IP" ? "IP" : "device"} (${shortId(key.split(":")[1] ?? "", 14)})`,
      ringId: ring,
      accountId: null,
      highlight: accts,
      closed: false,
    });
  }
  return out.sort((a, b) => b.epoch - a.epoch);
}

// --------------------------------------------------------------------------- ring stats

export function ringLoopCount(ring: Ring): number {
  return ring.cycle_paths.length;
}

export function ringMembers(result: AnalysisResult, ring: Ring): AccountNode[] {
  const set = new Set(ring.account_ids);
  const order: Record<string, number> = { ORIGINATOR: 0, BRIDGE: 1, MULE: 2, CASH_OUT: 3, NORMAL: 4 };
  return result.nodes
    .filter((n) => set.has(n.id))
    .sort((a, b) => (order[a.role] ?? 9) - (order[b.role] ?? 9) || b.risk_score - a.risk_score);
}
