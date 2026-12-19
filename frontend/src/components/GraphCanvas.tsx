import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ForceGraph2D, { type ForceGraphMethods, type LinkObject, type NodeObject } from "react-force-graph-2d";

import {
  arrowLength,
  buildGraphView,
  linkBlocked,
  linkVisibleAt,
  ringFocus,
  reuseNodes,
  type GraphLinkDatum,
  type GraphNodeDatum,
} from "../lib/graphFilters";
import { formatInr, formatScore, roleLabel } from "../lib/format";
import { prefersReducedMotion } from "../lib/motion";
import type { AnalysisResult } from "../types/api";

export interface GraphCanvasProps {
  result: AnalysisResult;
  selectedId: string | null;
  focusRingId: string | null;
  onSelect: (accountId: string) => void;
  /** Replay time; null when the replay is inactive (all links shown). */
  replayEpoch?: number | null;
  /** Accounts frozen in the last simulation (snowflake + blue ring). */
  frozenIds?: ReadonlySet<string>;
  /** Transaction ids severed or starved by the last simulation (dimmed). */
  blockedEdgeIds?: ReadonlySet<string>;
  /** Accounts picked for the next simulation. */
  pickedIds?: ReadonlySet<string>;
}

const EMPTY: ReadonlySet<string> = new Set();

type GNode = NodeObject<GraphNodeDatum>;
type GLink = LinkObject<GraphNodeDatum, GraphLinkDatum>;

export const COLORS = {
  high: "#DC2626",
  medium: "#D97706",
  low: "#64748B",
  mitigated: "#059669",
  choke: "#FACC15",
  selected: "#3B82F6",
  device: "#8B5CF6",
  suspicious: "rgba(220, 38, 38, 0.55)",
  normal: "rgba(148, 163, 184, 0.22)",
  label: "#E2E8F0",
  frozen: "#60A5FA",
  blocked: "rgba(71, 85, 105, 0.18)",
} as const;

/** Below this zoom, labels, badges and arrows are skipped (level of detail). */
export const LOD_ZOOM = 1.6;
const DASH: number[] = [4, 3];
const TWO_PI = Math.PI * 2;

function nodeColor(n: GraphNodeDatum): string {
  if (n.mitigated) return COLORS.mitigated;
  return n.tier === "HIGH" ? COLORS.high : n.tier === "MEDIUM" ? COLORS.medium : COLORS.low;
}

function radius(n: GraphNodeDatum): number {
  return 3 + n.score / 20;
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

export function GraphCanvas({
  result,
  selectedId,
  focusRingId,
  onSelect,
  replayEpoch = null,
  frozenIds = EMPTY,
  blockedEdgeIds = EMPTY,
  pickedIds = EMPTY,
}: GraphCanvasProps) {
  const container = useRef<HTMLDivElement>(null);
  const graph = useRef<ForceGraphMethods<GNode, GLink> | undefined>(undefined);
  const nodeCache = useRef(new Map<string, GNode>());
  const [size, setSize] = useState({ width: 800, height: 600 });
  const [hideNoise, setHideNoise] = useState(true);
  const [showDevices, setShowDevices] = useState(false);
  const [detailed, setDetailed] = useState(false);
  const reducedMotion = useMemo(prefersReducedMotion, []);

  const fitted = useRef(false);

  // A new analysis (new session) starts a fresh layout; toggles reuse node objects.
  useEffect(() => {
    nodeCache.current = new Map();
    fitted.current = false;
  }, [result.session_id]);

  useEffect(() => {
    const el = container.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => {
      if (!entry) return;
      const { width, height } = entry.contentRect;
      setSize({ width: Math.max(1, Math.floor(width)), height: Math.max(1, Math.floor(height)) });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const graphData = useMemo(() => {
    const view = buildGraphView(result, { hideNoise, showDevices });
    const nodes = reuseNodes(nodeCache.current, view.nodes as GNode[]);
    return { nodes, links: view.links as GLink[] };
  }, [result, hideNoise, showDevices]);

  const focus = useMemo(() => ringFocus(result, focusRingId), [result, focusRingId]);

  // Refs so the canvas callbacks keep a stable identity (no re-binding per render).
  const state = useRef({ selectedId, focus, detailed, frozenIds, pickedIds });
  state.current = { selectedId, focus, detailed, frozenIds, pickedIds };

  const paintNode = useCallback((node: GNode, ctx: CanvasRenderingContext2D, scale: number) => {
    const { selectedId: sel, focus: ring, detailed: lod, frozenIds: frozen, pickedIds: picked } = state.current;
    const x = node.x ?? 0;
    const y = node.y ?? 0;
    const r = radius(node);
    ctx.globalAlpha = ring.size > 0 && !ring.has(node.id) ? 0.2 : 1;
    if (node.isChoke) {
      ctx.beginPath();
      ctx.arc(x, y, r + 3, 0, TWO_PI);
      ctx.fillStyle = "rgba(250, 204, 21, 0.35)";
      ctx.fill();
      ctx.lineWidth = 1.2;
      ctx.strokeStyle = COLORS.choke;
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.arc(x, y, r, 0, TWO_PI);
    ctx.fillStyle = nodeColor(node);
    ctx.fill();
    if (frozen.has(node.id) || picked.has(node.id)) {
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = COLORS.frozen;
      ctx.setLineDash(frozen.has(node.id) ? [] : [2, 2]);
      ctx.beginPath();
      ctx.arc(x, y, r + 2.5, 0, TWO_PI);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (frozen.has(node.id)) {
      ctx.font = `${Math.max(6, r * 1.4)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "bottom";
      ctx.fillStyle = COLORS.frozen;
      ctx.fillText("❄", x, y - r - 2);
    }
    if (node.id === sel) {
      ctx.lineWidth = 2 / scale + 1;
      ctx.strokeStyle = COLORS.selected;
      ctx.beginPath();
      ctx.arc(x, y, r + 5, 0, TWO_PI);
      ctx.stroke();
    }
    if (lod && node.tier !== "LOW") {
      ctx.font = `bold ${Math.max(2.5, r * 0.9)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = "#FFFFFF";
      ctx.fillText(node.tier === "HIGH" ? "H" : "M", x, y);
    }
    if (lod && scale >= LOD_ZOOM * 1.5) {
      ctx.font = `${10 / scale}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "top";
      ctx.fillStyle = COLORS.label;
      ctx.fillText(node.id, x, y + r + 2);
    }
    ctx.globalAlpha = 1;
    // New identity when what it paints changes, so force-graph redraws a paused canvas.
  }, [selectedId, focus, detailed, frozenIds, pickedIds]);

  const paintPointer = useCallback((node: GNode, color: string, ctx: CanvasRenderingContext2D) => {
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(node.x ?? 0, node.y ?? 0, radius(node) + 2, 0, TWO_PI);
    ctx.fill();
  }, []);

  const linkColor = useCallback(
    (link: GLink) => {
      if (link.kind !== "TX") return COLORS.device;
      if (linkBlocked(link, blockedEdgeIds as Set<string>)) return COLORS.blocked;
      return link.suspicious ? COLORS.suspicious : COLORS.normal;
    },
    [blockedEdgeIds],
  );
  const linkVisibility = useCallback((link: GLink) => linkVisibleAt(link, replayEpoch), [replayEpoch]);
  const linkWidth = useCallback((link: GLink) => (link.kind !== "TX" ? 1 : link.suspicious ? 1.5 : 0.5), []);
  const linkDash = useCallback((link: GLink) => (link.kind === "TX" ? null : DASH), []);
  const linkArrow = useCallback(
    (link: GLink) => (detailed && link.kind === "TX" ? arrowLength(link.amount) : 0),
    [detailed],
  );
  const nodeLabel = useCallback(
    (node: GNode) =>
      escapeHtml(
        `${node.id} · risk ${formatScore(node.score)} ${node.tier} · ${roleLabel(node.role)}${
          node.isChoke ? " · choke point" : ""
        }`,
      ),
    [],
  );
  const linkLabel = useCallback(
    (link: GLink) =>
      link.kind === "TX"
        ? escapeHtml(`${link.count} transfer(s) · ${formatInr(link.amount)}`)
        : `Shared ${link.kind === "DEVICE" ? "device" : "IP"}`,
    [],
  );
  const onZoom = useCallback(({ k }: { k: number }) => {
    const next = k >= LOD_ZOOM;
    if (next !== state.current.detailed) setDetailed(next);
  }, []);

  return (
    <div className="flex h-full min-h-[420px] flex-col rounded border border-border bg-panel">
      <div className="flex flex-wrap items-center gap-4 border-b border-border px-3 py-2 text-sm">
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={hideNoise} onChange={(e) => setHideNoise(e.target.checked)} />
          Hide normal noise
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={showDevices} onChange={(e) => setShowDevices(e.target.checked)} />
          Reveal shared devices &amp; IPs
        </label>
        <button
          type="button"
          className="rounded border border-border px-2 py-1 hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          onClick={() => graph.current?.zoomToFit(reducedMotion ? 0 : 400, 40)}
        >
          Fit to view
        </button>
        <span className="ml-auto text-xs text-slate-400" data-testid="graph-counts">
          {graphData.nodes.length} accounts · {graphData.links.length} links
        </span>
      </div>
      <div className="flex flex-wrap gap-3 px-3 py-1 text-xs text-slate-400" aria-label="Legend">
        <Legend color={COLORS.high} text="High (H)" />
        <Legend color={COLORS.medium} text="Medium (M)" />
        <Legend color={COLORS.low} text="Low" />
        <Legend color={COLORS.mitigated} text="False positive" />
        <Legend color={COLORS.choke} text="Choke point" />
        <span className="flex items-center gap-1">
          <span className="inline-block w-5 border-t-2 border-dashed" style={{ borderColor: COLORS.device }} />
          Shared device / IP
        </span>
      </div>
      <div ref={container} className="relative min-h-0 flex-1" aria-label="Transaction network graph">
        <ForceGraph2D<GraphNodeDatum, GraphLinkDatum>
          ref={graph}
          graphData={graphData}
          width={size.width}
          height={size.height}
          backgroundColor="#0B1120"
          nodeId="id"
          nodeCanvasObject={paintNode}
          nodePointerAreaPaint={paintPointer}
          nodeLabel={nodeLabel}
          linkLabel={linkLabel}
          linkColor={linkColor}
          linkVisibility={linkVisibility}
          linkWidth={linkWidth}
          linkLineDash={linkDash}
          linkDirectionalArrowLength={linkArrow}
          linkDirectionalArrowRelPos={1}
          // Reduced motion: lay the graph out before the first paint instead of animating it.
          warmupTicks={reducedMotion ? 120 : 0}
          cooldownTicks={reducedMotion ? 0 : 120}
          onEngineStop={() => {
            if (fitted.current) return; // fit once per analysis, not after every filter toggle
            fitted.current = true;
            graph.current?.zoomToFit(reducedMotion ? 0 : 400, 40);
          }}
          onZoom={onZoom}
          onNodeClick={(node) => onSelect(String(node.id))}
        />
      </div>
    </div>
  );
}

function Legend({ color, text }: { color: string; text: string }) {
  return (
    <span className="flex items-center gap-1">
      <span className="inline-block h-2.5 w-2.5 rounded-full" style={{ backgroundColor: color }} />
      {text}
    </span>
  );
}
