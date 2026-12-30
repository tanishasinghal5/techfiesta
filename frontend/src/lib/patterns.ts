/**
 * Drawable shapes of mule rings. The three planted typologies are fixed shapes (landing page and
 * dataset picker); `ringShape` lays out a detected ring from its real transfers.
 * Coordinates are unit space: x and y in -1..1.
 */
import type { Role } from "../types/api";

export interface ShapeNode {
  x: number;
  y: number;
  role: Role;
  id?: string;
}

export interface RingShape {
  nodes: ShapeNode[];
  /** Transfers, as [from, to] node indexes, in the order money moves. */
  edges: [number, number][];
  /** Pairs that share a device or IP. */
  shared: [number, number][];
}

export type PatternId = "fan" | "loop" | "device";

const n = (x: number, y: number, role: Role): ShapeNode => ({ x, y, role });

function loopShape(): RingShape {
  const ring = [0, 1, 2, 3].map((i) => {
    const a = (i * Math.PI) / 2;
    return n(-0.3 + 0.38 * Math.cos(a), 0.38 * Math.sin(a), i === 0 ? "ORIGINATOR" : "BRIDGE");
  });
  const chain = [n(0.38, -0.34, "MULE"), n(0.68, -0.14, "MULE"), n(0.74, 0.2, "MULE"), n(0.52, 0.46, "MULE"), n(0.2, 0.62, "CASH_OUT")];
  return {
    nodes: [...ring, ...chain],
    edges: [[0, 1], [1, 2], [2, 3], [3, 0], [0, 4], [4, 5], [5, 6], [6, 7], [7, 8]],
    shared: [],
  };
}

function fanShape(): RingShape {
  const mules = Array.from({ length: 12 }, (_, i) => n(0.02 - 0.14 * Math.cos(((i - 5.5) / 5.5) * 1.2), -0.72 + (i * 1.44) / 11, "MULE"));
  const nodes = [n(-0.76, 0, "ORIGINATOR"), ...mules, n(0.72, -0.3, "CASH_OUT"), n(0.72, 0.3, "CASH_OUT")];
  const edges: [number, number][] = [];
  for (let i = 1; i <= 12; i++) edges.push([0, i]);
  for (let i = 1; i <= 12; i++) edges.push([i, i <= 6 ? 13 : 14]);
  return { nodes, edges, shared: [] };
}

function deviceShape(): RingShape {
  const nodes: ShapeNode[] = [];
  const edges: [number, number][] = [];
  const shared: [number, number][] = [];
  [-Math.PI / 2, Math.PI / 6, (5 * Math.PI) / 6].forEach((a, i) => {
    nodes.push(n(0.76 * Math.cos(a - 0.3), 0.76 * Math.sin(a - 0.3), "MULE"), n(0.5 * Math.cos(a + 0.38), 0.5 * Math.sin(a + 0.38), "MULE"));
    edges.push([i * 2, i * 2 + 1]);
    shared.push([i * 2, i * 2 + 1]);
  });
  nodes.push(n(0, 0, "CASH_OUT"));
  edges.push([1, 6], [3, 6], [5, 6]);
  return { nodes, edges, shared };
}

export const PATTERNS: Record<PatternId, RingShape> = { fan: fanShape(), loop: loopShape(), device: deviceShape() };

export interface RingShapeSource {
  nodes: readonly { id: string; role: Role }[];
  edges: readonly { source: string; target: string; epoch: number }[];
  device_links: readonly { source: string; target: string }[];
}

export function ringShape(
  result: RingShapeSource,
  ring: { account_ids: readonly string[]; cycle_paths: readonly (readonly string[])[] },
): RingShape {
  // Lay out one detected ring: its first loop on a circle, everything else left to right by hop.
  const members = new Set(ring.account_ids);
  const ids = [...ring.account_ids];
  const index = new Map(ids.map((id, i) => [id, i]));
  const role = new Map(result.nodes.map((x) => [x.id, x.role]));
  const seen = new Set<string>();
  const edges: [number, number][] = [];
  for (const e of [...result.edges].sort((a, b) => a.epoch - b.epoch)) {
    if (!members.has(e.source) || !members.has(e.target)) continue;
    const key = `${e.source}\u0000${e.target}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push([index.get(e.source)!, index.get(e.target)!]);
  }
  const shared = result.device_links
    .filter((d) => members.has(d.source) && members.has(d.target))
    .map((d): [number, number] => [index.get(d.source)!, index.get(d.target)!]);

  const nodes: ShapeNode[] = ids.map((id) => ({ id, x: 0, y: 0, role: role.get(id) ?? "NORMAL" }));
  const loop = (ring.cycle_paths[0] ?? []).map((id) => index.get(id)).filter((i): i is number => i !== undefined);
  const inLoop = new Set(loop);
  const depth = new Array<number>(ids.length).fill(0);

  // Longest hop distance from the entry accounts; loop members all sit at hop 0.
  for (let pass = 0; pass < ids.length; pass++) {
    let changed = false;
    for (const [a, b] of edges) {
      if (inLoop.has(b)) continue;
      const d = depth[a]! + 1;
      if (d > depth[b]! && d <= ids.length) {
        depth[b] = d;
        changed = true;
      }
    }
    if (!changed) break;
  }

  if (loop.length) {
    // Start the circle at the member that pays out of the loop, so the chain leaves from its right edge.
    const exit = Math.max(0, loop.findIndex((i) => edges.some(([a, b]) => a === i && !inLoop.has(b))));
    loop.forEach((_, k) => {
      const i = loop[(k + exit) % loop.length]!;
      const a = (k * Math.PI * 2) / loop.length;
      nodes[i]!.x = -0.62 + 0.3 * Math.cos(a);
      nodes[i]!.y = 0.72 * Math.sin(a);
    });
  }
  const rest = ids.map((_, i) => i).filter((i) => !inLoop.has(i));
  const deepest = Math.max(1, ...rest.map((i) => depth[i]!));
  const x0 = loop.length ? -0.32 : -0.92;
  for (let d = 0; d <= deepest; d++) {
    const col = rest.filter((i) => depth[i] === d);
    col.forEach((i, k) => {
      nodes[i]!.x = x0 + ((0.94 - x0) * d) / deepest;
      nodes[i]!.y = col.length === 1 ? (loop.length ? (d % 2 ? -0.22 : 0.22) : 0) : -0.9 + (1.8 * (k + 0.5)) / col.length;
    });
  }
  return { nodes, edges, shared };
}
