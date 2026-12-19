/**
 * Pure graph-shaping functions for the canvas (Step 4.2): noise pruning, the device/IP overlay
 * and ring focus. No React, no canvas, so they are unit-tested directly.
 */
import type { AccountNode, AnalysisResult, DeviceLink, Edge, RiskTier } from "../types/api";

export type LinkKind = "TX" | "DEVICE" | "IP";

export interface GraphNodeDatum {
  id: string;
  tier: RiskTier;
  score: number;
  ringId: string | null;
  isChoke: boolean;
  mitigated: boolean;
  role: AccountNode["role"];
}

export interface GraphLinkDatum {
  id: string;
  source: string;
  target: string;
  kind: LinkKind;
  /** Summed INR over all transactions between the pair (0 for device/IP links). */
  amount: number;
  count: number;
  suspicious: boolean;
  /** Earliest transaction epoch on the pair (replay reveals the link from then; 0 for overlay). */
  firstEpoch: number;
  /** Underlying transaction ids (empty for device/IP links). */
  edgeIds: string[];
}

export interface GraphView {
  nodes: GraphNodeDatum[];
  links: GraphLinkDatum[];
}

export interface GraphOptions {
  hideNoise: boolean;
  showDevices: boolean;
}

export function isFlagged(node: Pick<AccountNode, "risk_tier">): boolean {
  return node.risk_tier !== "LOW";
}

/**
 * Accounts kept when noise pruning is on: every flagged account plus every account within one
 * hop (either direction) of a flagged account. With pruning off, every account.
 */
export function visibleAccountIds(nodes: AccountNode[], edges: Edge[], hideNoise: boolean): Set<string> {
  if (!hideNoise) return new Set(nodes.map((n) => n.id));
  const flagged = new Set(nodes.filter(isFlagged).map((n) => n.id));
  const visible = new Set(flagged);
  for (const e of edges) {
    if (flagged.has(e.source)) visible.add(e.target);
    if (flagged.has(e.target)) visible.add(e.source);
  }
  return visible;
}

/** One link per (source, target) pair whose endpoints are both visible; amounts summed. */
export function aggregateEdges(edges: Edge[], visible: Set<string>): GraphLinkDatum[] {
  const byPair = new Map<string, GraphLinkDatum>();
  for (const e of edges) {
    if (!visible.has(e.source) || !visible.has(e.target)) continue;
    const key = `${e.source}\u0000${e.target}`;
    const link = byPair.get(key);
    if (link) {
      link.amount += e.amount;
      link.count += 1;
      link.suspicious ||= e.is_suspicious;
      link.firstEpoch = Math.min(link.firstEpoch, e.epoch);
      link.edgeIds.push(e.id);
    } else {
      byPair.set(key, {
        id: `tx:${key}`,
        source: e.source,
        target: e.target,
        kind: "TX",
        amount: e.amount,
        count: 1,
        suspicious: e.is_suspicious,
        firstEpoch: e.epoch,
        edgeIds: [e.id],
      });
    }
  }
  return [...byPair.values()];
}

/** Device/IP overlay: only shared-device links (never transactions) with both ends visible. */
export function deviceOverlay(links: DeviceLink[], visible: Set<string>): GraphLinkDatum[] {
  return links
    .filter((l) => visible.has(l.source) && visible.has(l.target))
    .map((l) => ({
      id: `${l.shared_type}:${l.shared_value}:${l.source}:${l.target}`,
      source: l.source,
      target: l.target,
      kind: l.shared_type,
      amount: 0,
      count: 1,
      suspicious: false,
      firstEpoch: 0,
      edgeIds: [],
    }));
}

/** Account ids of the focused ring (empty set when no ring is focused or it is unknown). */
export function ringFocus(result: AnalysisResult, ringId: string | null): Set<string> {
  if (!ringId) return new Set();
  return new Set(result.rings.find((r) => r.ring_id === ringId)?.account_ids ?? []);
}

export function buildGraphView(result: AnalysisResult, options: GraphOptions): GraphView {
  const visible = visibleAccountIds(result.nodes, result.edges, options.hideNoise);
  const nodes: GraphNodeDatum[] = result.nodes
    .filter((n) => visible.has(n.id))
    .map((n) => ({
      id: n.id,
      tier: n.risk_tier,
      score: n.risk_score,
      ringId: n.ring_id,
      isChoke: n.is_choke_point,
      mitigated: n.analyst_status === "FALSE_POSITIVE",
      role: n.role,
    }));
  const links = aggregateEdges(result.edges, visible);
  if (options.showDevices) links.push(...deviceOverlay(result.device_links, visible));
  return { nodes, links };
}

/**
 * Keep node object identity across rebuilds so d3 keeps positions (no restart jank when a
 * filter toggles). Fresh attributes are copied onto the cached object; x/y/vx/vy survive.
 */
export function reuseNodes<T extends { id: string }>(cache: Map<string, T>, fresh: T[]): T[] {
  return fresh.map((n) => {
    const existing = cache.get(n.id);
    if (existing) {
      Object.assign(existing, n);
      return existing;
    }
    cache.set(n.id, n);
    return n;
  });
}

/** Arrow length in px, growing with log10 of the INR amount (amount-weighted arrows). */
export function arrowLength(amount: number): number {
  if (amount <= 0) return 0;
  return Math.min(8, 2 + Math.log10(amount));
}

/** Link visible at replay time `epoch` (null = replay inactive, show everything). */
export function linkVisibleAt(link: Pick<GraphLinkDatum, "kind" | "firstEpoch">, epoch: number | null): boolean {
  return epoch === null || link.kind !== "TX" || link.firstEpoch <= epoch;
}

/** A transaction link is blocked when any of its transfers was severed or starved by a freeze. */
export function linkBlocked(link: Pick<GraphLinkDatum, "edgeIds">, blocked: Set<string>): boolean {
  if (blocked.size === 0) return false;
  return link.edgeIds.some((id) => blocked.has(id));
}
