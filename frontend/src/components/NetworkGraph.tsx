/**
 * Transaction network canvas (react-force-graph-2d).
 * Colour = risk tier · shape = role (originator square, bridge hexagon, mule circle, cash-out
 * diamond) · size = propagated score · edge width = log(amount) with arrowheads · choke point =
 * cyan pulsing halo · shared device / IP = dashed violet edge.
 * Packets run along flagged transfers, and hovering an account isolates it with its counterparties;
 * both are off or still under prefers-reduced-motion / during a highlight.
 * The container is a flex child with min-height 0; a ResizeObserver sizes the canvas and the
 * graph is fitted after layout (on load, ring change and resize).
 */
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react";
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from "react-force-graph-2d";

import { useStore } from "../app/store";
import { buildGraphView, linkBlocked, reuseNodes, type GraphLinkDatum, type GraphNodeDatum } from "../lib/graphFilters";
import { formatInr, formatScore, roleLabel, shortId } from "../lib/format";
import { prefersReducedMotion } from "../lib/motion";
import type { AnalysisResult, Role } from "../types/api";

type GNode = NodeObject<GraphNodeDatum>;
type GLink = LinkObject<GraphNodeDatum, GraphLinkDatum>;

export interface NetworkGraphHandle {
  fit: (ms?: number) => void;
}

export interface NetworkGraphProps {
  result: AnalysisResult;
  hideNoise: boolean;
  showDevices: boolean;
  roleFilter: Role | "ALL";
  focusRingId: string | null;
  selectedId: string | null;
  onSelect: (id: string) => void;
  onBackground?: () => void;
  /** Ordered account ids to highlight (a path or a loop). */
  highlight?: string[];
  highlightClosed?: boolean;
  replayEpoch?: number | null;
  /** Seconds: links first seen within this window before replayEpoch pulse. */
  pulseWindow?: number;
  frozenIds?: ReadonlySet<string>;
  pickedIds?: ReadonlySet<string>;
  blockedEdgeIds?: ReadonlySet<string>;
  compact?: boolean;
  onCounts?: (c: { nodes: number; links: number; transfers: number }) => void;
}

const EMPTY: ReadonlySet<string> = new Set();
const TWO_PI = Math.PI * 2;

interface Palette {
  high: string;
  medium: string;
  low: string;
  fp: string;
  choke: string;
  device: string;
  text: string;
  dim: string;
  edge: string;
  edgeHot: string;
  bg: string;
}

function readPalette(): Palette {
  const css = getComputedStyle(document.documentElement);
  const c = (name: string, a = 1) => `rgba(${css.getPropertyValue(name).trim().split(/\s+/).join(",")},${a})`;
  return {
    high: c("--risk-high"),
    medium: c("--risk-medium"),
    low: c("--risk-low"),
    fp: c("--risk-fp"),
    choke: c("--risk-choke"),
    device: c("--risk-device", 0.85),
    text: c("--text"),
    dim: c("--text-dim"),
    edge: c("--text-faint", 0.28),
    edgeHot: c("--risk-high", 0.55),
    bg: c("--bg"),
  };
}

function radius(n: GraphNodeDatum): number {
  if (n.tier === "LOW") return 2.4 + n.score / 40;
  return 3.4 + n.score / 24;
}

function shapePath(ctx: CanvasRenderingContext2D, role: Role, x: number, y: number, r: number): void {
  ctx.beginPath();
  switch (role) {
    case "ORIGINATOR": {
      const s = r * 0.9;
      ctx.rect(x - s, y - s, s * 2, s * 2);
      break;
    }
    case "BRIDGE":
      for (let i = 0; i < 6; i++) {
        const a = Math.PI / 6 + (i * Math.PI) / 3;
        const px = x + r * 1.08 * Math.cos(a);
        const py = y + r * 1.08 * Math.sin(a);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      break;
    case "CASH_OUT":
      ctx.moveTo(x, y - r * 1.25);
      ctx.lineTo(x + r * 1.25, y);
      ctx.lineTo(x, y + r * 1.25);
      ctx.lineTo(x - r * 1.25, y);
      ctx.closePath();
      break;
    default:
      ctx.arc(x, y, r, 0, TWO_PI);
  }
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export const NetworkGraph = forwardRef<NetworkGraphHandle, NetworkGraphProps>(function NetworkGraph(
  {
    result,
    hideNoise,
    showDevices,
    roleFilter,
    focusRingId,
    selectedId,
    onSelect,
    onBackground,
    highlight,
    highlightClosed = false,
    replayEpoch = null,
    pulseWindow = 0,
    frozenIds = EMPTY,
    pickedIds = EMPTY,
    blockedEdgeIds = EMPTY,
    compact = false,
    onCounts,
  },
  ref,
) {
  const theme = useStore((s) => s.theme);
  const container = useRef<HTMLDivElement>(null);
  const graph = useRef<ForceGraphMethods<GNode, GLink> | undefined>(undefined);
  const cache = useRef(new Map<string, GNode>());
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const reduced = useMemo(prefersReducedMotion, []);
  const palette = useMemo(readPalette, [theme]);
  const pendingFit = useRef(true);

  const ringIds = useMemo(
    () => (focusRingId ? new Set(result.rings.find((r) => r.ring_id === focusRingId)?.account_ids ?? []) : null),
    [result, focusRingId],
  );

  const graphData = useMemo(() => {
    const view = buildGraphView(result, { hideNoise, showDevices });
    let nodes = view.nodes;
    if (roleFilter !== "ALL") {
      const keep = new Set(nodes.filter((n) => n.role === roleFilter).map((n) => n.id));
      // Keep direct counterparties so the filtered role stays in context.
      for (const l of view.links) {
        if (keep.has(l.source) || keep.has(l.target)) {
          keep.add(l.source);
          keep.add(l.target);
        }
      }
      nodes = nodes.filter((n) => keep.has(n.id));
    }
    const ids = new Set(nodes.map((n) => n.id));
    const links = view.links.filter((l) => ids.has(l.source as string) && ids.has(l.target as string));
    return { nodes: reuseNodes(cache.current, nodes as GNode[]), links: links as GLink[] };
  }, [result, hideNoise, showDevices, roleFilter]);

  useEffect(() => {
    onCounts?.({
      nodes: graphData.nodes.length,
      links: graphData.links.filter((l) => l.kind === "TX").length,
      transfers: graphData.links.reduce((s, l) => s + (l.kind === "TX" ? l.count : 0), 0),
    });
  }, [graphData, onCounts]);

  // New session: fresh layout and a fit once the simulation settles.
  useEffect(() => {
    cache.current = new Map();
    pendingFit.current = true;
  }, [result.session_id]);

  useEffect(() => {
    const el = container.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      const next = { width: Math.max(1, Math.floor(r.width)), height: Math.max(1, Math.floor(r.height)) };
      setSize((prev) => (prev && prev.width === next.width && prev.height === next.height ? prev : next));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const fit = useCallback(
    (ms = reduced ? 0 : 450) => {
      const g = graph.current;
      if (!g) return;
      const focus = ringIds && ringIds.size ? ringIds : highlight && highlight.length ? new Set(highlight) : null;
      g.zoomToFit(ms, compact ? 48 : 60, focus ? (n: GNode) => focus.has(String(n.id)) : undefined);
    },
    [reduced, ringIds, highlight, compact],
  );

  useImperativeHandle(ref, () => ({ fit }), [fit]);

  // Any change of what is shown re-arms the fit that runs when the layout settles.
  useEffect(() => {
    pendingFit.current = true;
  }, [focusRingId, highlight, hideNoise, showDevices, roleFilter]);

  // Refit after a resize or a focus change (after the layout has had a frame).
  useEffect(() => {
    if (!size) return;
    const id = window.setTimeout(() => fit(), pendingFit.current ? 600 : 80);
    return () => window.clearTimeout(id);
  }, [size, fit]);

  const highlightPairs = useMemo(() => {
    const set = new Set<string>();
    if (!highlight || highlight.length < 2) return set;
    for (let i = 0; i < highlight.length - 1; i++) set.add(`${highlight[i]}\u0000${highlight[i + 1]}`);
    if (highlightClosed) set.add(`${highlight[highlight.length - 1]}\u0000${highlight[0]}`);
    return set;
  }, [highlight, highlightClosed]);
  const highlightSet = useMemo(() => new Set(highlight ?? []), [highlight]);

  /** The hovered account and everyone it transacts with; a highlighted path or loop takes precedence. */
  const near = useMemo(() => {
    if (!hoverId || highlightSet.size) return null;
    const set = new Set([hoverId]);
    for (const l of graphData.links) {
      const s = typeof l.source === "object" ? String((l.source as GNode).id) : String(l.source);
      const t = typeof l.target === "object" ? String((l.target as GNode).id) : String(l.target);
      if (s === hoverId) set.add(t);
      if (t === hoverId) set.add(s);
    }
    return set;
  }, [hoverId, highlightSet, graphData]);

  const state = useRef({ selectedId, ringIds, highlightSet, frozenIds, pickedIds, zoom, palette, replayEpoch, pulseWindow });
  state.current = { selectedId, ringIds, highlightSet, frozenIds, pickedIds, zoom, palette, replayEpoch, pulseWindow };

  const hasChoke = graphData.nodes.some((n) => n.isChoke);

  const paintNode = useCallback(
    (node: GNode, ctx: CanvasRenderingContext2D, scale: number) => {
      const s = state.current;
      const p = s.palette;
      const x = node.x ?? 0;
      const y = node.y ?? 0;
      const r = radius(node);
      const id = String(node.id);
      const dimmed = (s.ringIds && s.ringIds.size > 0 && !s.ringIds.has(id)) || (s.highlightSet.size > 0 && !s.highlightSet.has(id));
      ctx.globalAlpha = dimmed ? 0.14 : near && !near.has(id) ? 0.3 : 1;
      const fill = node.mitigated ? p.fp : node.tier === "HIGH" ? p.high : node.tier === "MEDIUM" ? p.medium : p.low;

      if (node.isChoke && !dimmed) {
        const t = reduced ? 0.5 : (Math.sin(performance.now() / 380) + 1) / 2;
        ctx.beginPath();
        ctx.arc(x, y, r + 4 + t * 4, 0, TWO_PI);
        ctx.strokeStyle = p.choke;
        ctx.globalAlpha = 0.35 + 0.5 * (1 - t);
        ctx.lineWidth = 1.6;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
      shapePath(ctx, node.tier === "LOW" && node.role === "NORMAL" ? "MULE" : node.role, x, y, r);
      ctx.fillStyle = fill;
      ctx.fill();
      if (node.tier !== "LOW") {
        ctx.lineWidth = 0.8;
        ctx.strokeStyle = p.bg;
        ctx.stroke();
      }
      if (s.frozenIds.has(id) || s.pickedIds.has(id)) {
        ctx.beginPath();
        ctx.arc(x, y, r + 3.2, 0, TWO_PI);
        ctx.setLineDash(s.frozenIds.has(id) ? [] : [2, 2]);
        ctx.strokeStyle = p.choke;
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.setLineDash([]);
      }
      if (id === s.selectedId) {
        ctx.beginPath();
        ctx.arc(x, y, r + 6, 0, TWO_PI);
        ctx.strokeStyle = p.text;
        ctx.lineWidth = 2 / scale + 0.6;
        ctx.stroke();
      }
      const showLabel = node.tier !== "LOW" ? scale > 0.55 : scale >= 2.6;
      if (showLabel && !dimmed) {
        const fs = Math.max(2.4, 11 / scale);
        ctx.font = `500 ${fs}px "Anek Latin Variable", sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "top";
        ctx.fillStyle = node.tier === "LOW" ? p.dim : p.text;
        ctx.fillText(shortId(id.split("@")[0] ?? id, 14), x, y + r * 1.3 + 2 / scale);
      }
      ctx.globalAlpha = 1;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedId, ringIds, highlightSet, frozenIds, pickedIds, palette, replayEpoch, reduced, near],
  );

  const paintPointer = useCallback((node: GNode, color: string, ctx: CanvasRenderingContext2D) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(node.x ?? 0, node.y ?? 0, radius(node) + 3, 0, TWO_PI);
    ctx.fill();
  }, []);

  const endpoints = (l: GLink): [string, string] => [
    typeof l.source === "object" ? String((l.source as GNode).id) : String(l.source),
    typeof l.target === "object" ? String((l.target as GNode).id) : String(l.target),
  ];

  const isPulsing = (l: GLink) =>
    replayEpoch !== null && pulseWindow > 0 && l.kind === "TX" && l.firstEpoch <= replayEpoch && l.firstEpoch > replayEpoch - pulseWindow;

  const linkColor = useCallback(
    (l: GLink) => {
      const p = palette;
      const [s, t] = endpoints(l);
      if (l.kind !== "TX") return p.device;
      if (highlightPairs.size) return highlightPairs.has(`${s}\u0000${t}`) ? p.text : "rgba(128,128,128,0.08)";
      if (linkBlocked(l, blockedEdgeIds as Set<string>)) return "rgba(128,128,128,0.12)";
      if (ringIds && ringIds.size && !(ringIds.has(s) && ringIds.has(t))) return "rgba(128,128,128,0.07)";
      if (isPulsing(l)) return p.text;
      if (near && s !== hoverId && t !== hoverId) return "rgba(128,128,128,0.12)";
      return l.suspicious ? p.edgeHot : p.edge;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [palette, highlightPairs, blockedEdgeIds, ringIds, replayEpoch, pulseWindow, near, hoverId],
  );
  const linkWidth = useCallback(
    (l: GLink) => {
      if (l.kind !== "TX") return 1.2;
      const [s, t] = endpoints(l);
      const base = Math.max(0.4, Math.log10(Math.max(10, l.amount)) - 2.2);
      if (highlightPairs.has(`${s}\u0000${t}`)) return base + 2;
      if (isPulsing(l)) return base + 2.5;
      return l.suspicious ? base * 1.1 : base * 0.6;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [highlightPairs, replayEpoch, pulseWindow],
  );
  const linkVisibility = useCallback(
    (l: GLink) => replayEpoch === null || l.kind !== "TX" || l.firstEpoch <= replayEpoch,
    [replayEpoch],
  );
  const linkDash = useCallback((l: GLink) => (l.kind === "TX" ? null : [4, 3]), []);
  const linkArrow = useCallback(
    (l: GLink) => (l.kind !== "TX" ? 0 : l.suspicious || zoom > 1.8 ? 3.5 + Math.min(3, Math.log10(Math.max(10, l.amount)) - 2) : 0),
    [zoom],
  );
  const linkArrowColor = linkColor;
  /** Money moves on flagged transfers, and only on the highlighted path when there is one. */
  const linkPackets = useCallback(
    (l: GLink) => {
      if (reduced || l.kind !== "TX" || !l.suspicious || linkBlocked(l, blockedEdgeIds as Set<string>)) return 0;
      if (replayEpoch !== null && l.firstEpoch > replayEpoch) return 0;
      const [s, t] = endpoints(l);
      if (highlightPairs.size) return highlightPairs.has(`${s}\u0000${t}`) ? 2 : 0;
      return ringIds && ringIds.size && !(ringIds.has(s) && ringIds.has(t)) ? 0 : 1;
    },
    [reduced, blockedEdgeIds, replayEpoch, highlightPairs, ringIds],
  );

  const nodeLabel = useCallback(
    (n: GNode) =>
      `<div style="font:14px 'Anek Latin Variable',sans-serif;padding:6px 8px;background:rgb(var(--surface));border:1px solid rgb(var(--border));border-radius:6px;color:rgb(var(--text))">${escapeHtml(
        String(n.id),
      )}<br/><span style="color:rgb(var(--text-dim))">${escapeHtml(
        `${n.tier} ${formatScore(n.score)} ${roleLabel(n.role).toLowerCase()}${n.isChoke ? ", choke point" : ""}`,
      )}</span></div>`,
    [],
  );
  const linkLabel = useCallback(
    (l: GLink) =>
      l.kind === "TX"
        ? `<div style="font:14px 'Anek Latin Variable',sans-serif;padding:4px 7px;background:rgb(var(--surface));border:1px solid rgb(var(--border));border-radius:6px;color:rgb(var(--text))">${escapeHtml(
            `${l.count} transfer${l.count === 1 ? "" : "s"}, ${formatInr(l.amount)}`,
          )}</div>`
        : `<div style="font:14px 'Anek Latin Variable',sans-serif;padding:4px 7px;background:rgb(var(--surface));border:1px solid rgb(var(--border));border-radius:6px;color:rgb(var(--text))">Shared ${l.kind === "DEVICE" ? "device" : "IP"}</div>`,
    [],
  );

  return (
    <div ref={container} className="relative h-full min-h-0 w-full flex-1" aria-label="Transaction network graph" role="img">
      {size ? (
        <ForceGraph2D<GraphNodeDatum, GraphLinkDatum>
          ref={graph}
          graphData={graphData}
          width={size.width}
          height={size.height}
          backgroundColor="rgba(0,0,0,0)"
          nodeId="id"
          nodeRelSize={4}
          nodeCanvasObject={paintNode}
          nodePointerAreaPaint={paintPointer}
          nodeLabel={nodeLabel}
          linkLabel={linkLabel}
          linkColor={linkColor}
          linkWidth={linkWidth}
          linkVisibility={linkVisibility}
          linkLineDash={linkDash}
          linkDirectionalArrowLength={linkArrow}
          linkDirectionalArrowColor={linkArrowColor}
          linkDirectionalArrowRelPos={0.92}
          linkCurvature={0.08}
          linkDirectionalParticles={linkPackets}
          linkDirectionalParticleSpeed={0.008}
          linkDirectionalParticleWidth={3}
          linkDirectionalParticleColor={() => palette.text}
          onNodeHover={(n) => setHoverId(n ? String(n.id) : null)}
          autoPauseRedraw={!(hasChoke && !reduced) && pulseWindow === 0}
          d3VelocityDecay={0.35}
          warmupTicks={reduced ? 140 : 40}
          cooldownTicks={reduced ? 0 : 140}
          onEngineStop={() => {
            if (!pendingFit.current) return;
            pendingFit.current = false;
            fit();
          }}
          onZoom={({ k }) => queueMicrotask(() => setZoom((z) => (Math.abs(z - k) > 0.15 ? k : z)))}
          onNodeClick={(n) => onSelect(String(n.id))}
          onBackgroundClick={() => onBackground?.()}
          enableNodeDrag={!compact}
        />
      ) : null}
    </div>
  );
});
