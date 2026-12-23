/**
 * Landing-page centrepiece: a banknote-style guilloche band with three mule rings hidden in it.
 * A UV lamp follows the pointer and makes them fluoresce; without a pointer it rests on `active`.
 * The engraving is drawn once per resize or theme change; only the lamp is redrawn. The loop stops
 * when the band is off screen or the tab is hidden, and prefers-reduced-motion gets still frames.
 */
import { useEffect, useRef } from "react";

import { PATTERNS, type PatternId } from "../lib/patterns";
import { prefersReducedMotion } from "../lib/motion";
import { useStore } from "../app/store";

export const LAMP_ORDER: PatternId[] = ["fan", "loop", "device"];

const TWO_PI = Math.PI * 2;
/** Below this width only the active rosette is drawn, centred. */
const NARROW = 760;
/** The canvas extends this far above and below the band, so the lamp can follow the pointer without a cut edge. */
export const LAMP_BLEED = 28;
const DYE = "255,96,158";
const FIBRE = "214,246,120";
const GLOW = "150,132,255";

/** Lobe counts (rim, middle, core) echo each ring: 12 mules, a 4-account loop, 3 device pairs. */
const LOBES: Record<PatternId, [number, number, number]> = { fan: [36, 24, 12], loop: [24, 16, 4], device: [30, 18, 3] };

interface Rosette {
  id: PatternId;
  x: number;
  y: number;
  r: number;
}

function strokeRosette(ctx: CanvasRenderingContext2D, c: Rosette, scale: number, petals: number, depth: number, curves: number): void {
  const R = c.r * scale;
  for (let k = 0; k < curves; k++) {
    const phase = (k / curves) * TWO_PI;
    ctx.beginPath();
    for (let i = 0; i <= 360; i++) {
      const a = (i / 360) * TWO_PI;
      const rad = R * (1 - depth + depth * Math.sin(petals * a + phase));
      const x = c.x + rad * Math.cos(a);
      const y = c.y + rad * Math.sin(a);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

function engrave(ctx: CanvasRenderingContext2D, w: number, h: number, rosettes: Rosette[], a: string, b: string, alpha: number): void {
  const cy = h / 2;
  ctx.lineWidth = 0.75;
  const band = (color: string, amp: number, wave: number, swell: number, lines: number, offset: number) => {
    ctx.strokeStyle = `rgba(${color},${alpha})`;
    for (let k = 0; k < lines; k++) {
      const phase = (k / lines) * TWO_PI;
      ctx.beginPath();
      for (let x = -4; x <= w + 4; x += 4) {
        const env = 0.42 + 0.58 * Math.abs(Math.cos((x / swell) * Math.PI + offset));
        const y = cy + (h - 2 * LAMP_BLEED) * amp * env * Math.sin((x / wave) * TWO_PI + phase);
        if (x === -4) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  };
  band(b, 0.2, 410, 520, 16, 0.6);
  band(a, 0.34, 640, 760, 20, 0);
  for (const c of rosettes) {
    // Clear the band behind each medallion so its own line work reads cleanly.
    ctx.save();
    ctx.globalCompositeOperation = "destination-out";
    ctx.beginPath();
    ctx.arc(c.x, c.y, c.r, 0, TWO_PI);
    ctx.fill();
    ctx.restore();
    ctx.strokeStyle = `rgba(${a},${alpha * 1.15})`;
    const [rim, mid, core] = LOBES[c.id];
    strokeRosette(ctx, c, 1, rim, 0.09, 6);
    ctx.strokeStyle = `rgba(${b},${alpha})`;
    strokeRosette(ctx, c, 0.86, mid, 0.2, 9);
    ctx.strokeStyle = `rgba(${a},${alpha * 1.1})`;
    strokeRosette(ctx, c, 0.6, core, 0.38, 10);
  }
}

export function LampField({
  active,
  onActive,
  className = "",
}: {
  active: PatternId;
  onActive: (id: PatternId) => void;
  className?: string;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useStore((s) => s.theme);
  const live = useRef({ active, onActive });
  live.current = { active, onActive };
  const wake = useRef<() => void>(() => undefined);

  useEffect(() => wake.current(), [active]);

  useEffect(() => {
    const canvas = ref.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    const reduced = prefersReducedMotion();
    const layer = () => {
      const c = document.createElement("canvas");
      return { c, x: c.getContext("2d")! };
    };
    const base = layer();
    const uv = layer();
    const lens = layer();
    let w = 0;
    let h = 0;
    let dpr = 1;
    let rosettes: Rosette[] = [];
    let builtFor: PatternId | null = null;
    let lampR = 0;
    let pos: { x: number; y: number } | null = null;
    let pointer: { x: number; y: number } | null = null;
    let frame = 0;
    let visible = true;

    const css = getComputedStyle(document.documentElement);
    const token = (name: string) => css.getPropertyValue(name).trim().split(/\s+/).join(",");

    const build = () => {
      dpr = Math.min(2, window.devicePixelRatio || 1);
      w = canvas.clientWidth;
      h = canvas.clientHeight;
      if (!w || !h) return;
      const narrow = w < NARROW;
      builtFor = live.current.active;
      const r = Math.min((h - 2 * LAMP_BLEED) * 0.47, narrow ? w * 0.44 : w * 0.152);
      rosettes = narrow
        ? [{ id: builtFor, x: w / 2, y: h / 2, r }]
        : LAMP_ORDER.map((id, i) => ({ id, x: (w * (2 * i + 1)) / 6, y: h / 2, r }));
      lampR = r * 1.06;
      for (const l of [{ c: canvas }, base, uv]) {
        l.c.width = Math.round(w * dpr);
        l.c.height = Math.round(h * dpr);
      }
      lens.c.width = lens.c.height = Math.ceil(lampR * 2 * dpr);
      base.x.setTransform(dpr, 0, 0, dpr, 0, 0);
      uv.x.setTransform(dpr, 0, 0, dpr, 0, 0);
      engrave(base.x, w, h, rosettes, token("--engrave-a"), token("--engrave-b"), 0.5);
      engrave(uv.x, w, h, rosettes, GLOW, GLOW, 0.26);
    };

    const home = () => {
      const c = rosettes.find((x) => x.id === live.current.active) ?? rosettes[0];
      return c ? { x: c.x, y: c.y } : { x: w / 2, y: h / 2 };
    };

    /** Where the lamp wants to be: the pointer, kept far enough in that the beam is never cut off. */
    const aim = () => (pointer ? { x: pointer.x, y: Math.max(lampR, Math.min(h - lampR, pointer.y)) } : home());

    const drawRing = (g: CanvasRenderingContext2D, c: Rosette, t: number) => {
      const shape = PATTERNS[c.id];
      const at = (i: number): [number, number] => [c.x + shape.nodes[i]!.x * c.r, c.y + shape.nodes[i]!.y * c.r];
      g.lineWidth = 1.6;
      g.setLineDash([3, 4]);
      g.strokeStyle = `rgba(${FIBRE},0.9)`;
      for (const [a, b] of shape.shared) {
        const [ax, ay] = at(a);
        const [bx, by] = at(b);
        const nx = ((by - ay) / Math.hypot(bx - ax, by - ay)) * 8;
        const ny = ((ax - bx) / Math.hypot(bx - ax, by - ay)) * 8;
        g.beginPath();
        g.moveTo(ax + nx, ay + ny);
        g.lineTo(bx + nx, by + ny);
        g.stroke();
      }
      g.setLineDash([]);
      g.strokeStyle = `rgba(${DYE},0.8)`;
      for (const [a, b] of shape.edges) {
        g.beginPath();
        g.moveTo(...at(a));
        g.lineTo(...at(b));
        g.stroke();
      }
      // Transfers: a loop or chain passes one packet along; a fan-out sends its hop all at once.
      const hops = c.id === "loop" ? shape.edges.map((e) => [e]) : c.id === "fan" ? [shape.edges.slice(0, 12), shape.edges.slice(12)] : [shape.edges.slice(0, 3), shape.edges.slice(3)];
      const beat = c.id === "loop" ? 520 : 1300;
      const clock = reduced ? 0.55 : (t / beat) % hops.length;
      const f = clock % 1;
      g.fillStyle = "rgb(255,236,244)";
      for (const [a, b] of hops[Math.floor(clock)] ?? []) {
        const [ax, ay] = at(a);
        const [bx, by] = at(b);
        g.beginPath();
        g.arc(ax + (bx - ax) * f, ay + (by - ay) * f, 3, 0, TWO_PI);
        g.fill();
      }
      const s = Math.max(4.5, c.r * 0.038);
      shape.nodes.forEach((node, i) => {
        const [x, y] = at(i);
        const halo = g.createRadialGradient(x, y, 0, x, y, s * 3.2);
        halo.addColorStop(0, `rgba(${DYE},0.55)`);
        halo.addColorStop(1, `rgba(${DYE},0)`);
        g.fillStyle = halo;
        g.fillRect(x - s * 3.2, y - s * 3.2, s * 6.4, s * 6.4);
        g.fillStyle = `rgb(${DYE})`;
        g.beginPath();
        if (node.role === "ORIGINATOR") g.rect(x - s, y - s, s * 2, s * 2);
        else if (node.role === "CASH_OUT") {
          g.moveTo(x, y - s * 1.45);
          g.lineTo(x + s * 1.45, y);
          g.lineTo(x, y + s * 1.45);
          g.lineTo(x - s * 1.45, y);
          g.closePath();
        } else g.arc(x, y, s, 0, TWO_PI);
        g.fill();
      });
    };

    const draw = (t: number) => {
      if (!w || !h || !pos) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(base.c, 0, 0);

      const g = lens.x;
      const size = lens.c.width;
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.globalCompositeOperation = "source-over";
      g.fillStyle = "rgb(24,16,74)";
      g.fillRect(0, 0, size, size);
      g.setTransform(dpr, 0, 0, dpr, (lampR - pos.x) * dpr, (lampR - pos.y) * dpr);
      const beam = g.createRadialGradient(pos.x, pos.y, 0, pos.x, pos.y, lampR);
      beam.addColorStop(0, "rgba(104,78,232,0.55)");
      beam.addColorStop(1, "rgba(104,78,232,0)");
      g.fillStyle = beam;
      g.fillRect(pos.x - lampR, pos.y - lampR, lampR * 2, lampR * 2);
      g.drawImage(uv.c, 0, 0, w, h);
      for (const c of rosettes) if (Math.hypot(c.x - pos.x, c.y - pos.y) < c.r + lampR) drawRing(g, c, t);
      // Soft edge, so it reads as light and not as a disc.
      g.globalCompositeOperation = "destination-in";
      const edge = g.createRadialGradient(pos.x, pos.y, lampR * 0.86, pos.x, pos.y, lampR);
      edge.addColorStop(0, "rgba(0,0,0,1)");
      edge.addColorStop(1, "rgba(0,0,0,0)");
      g.fillStyle = edge;
      g.fillRect(pos.x - lampR, pos.y - lampR, lampR * 2, lampR * 2);

      ctx.drawImage(lens.c, Math.round((pos.x - lampR) * dpr), Math.round((pos.y - lampR) * dpr));
    };

    const loop = (t: number) => {
      const target = aim();
      if (pos) {
        const ease = pointer ? 0.2 : 0.055;
        pos = { x: pos.x + (target.x - pos.x) * ease, y: pos.y + (target.y - pos.y) * ease };
      }
      draw(t);
      frame = visible && !document.hidden ? requestAnimationFrame(loop) : 0;
    };
    const start = () => {
      if (reduced) {
        pos = aim();
        draw(0);
      } else if (!frame && visible && !document.hidden) frame = requestAnimationFrame(loop);
    };

    build();
    // Opening move: the lamp enters from the left and settles on the active ring.
    pos = reduced ? home() : { x: -lampR, y: h / 2 };
    start();

    wake.current = () => {
      if (w < NARROW && builtFor !== live.current.active) build();
      start();
    };

    const nearest = (x: number) => rosettes.reduce((best, c) => (Math.abs(c.x - x) < Math.abs(best.x - x) ? c : best));
    const onMove = (e: PointerEvent) => {
      if (e.pointerType === "touch" && w < NARROW) return;
      const box = canvas.getBoundingClientRect();
      pointer = { x: e.clientX - box.left, y: e.clientY - box.top };
      if (rosettes.length > 1) {
        const c = nearest(pointer.x);
        if (c.id !== live.current.active) live.current.onActive(c.id);
      }
      start();
    };
    const onLeave = () => {
      pointer = null;
      start();
    };
    canvas.addEventListener("pointermove", onMove);
    canvas.addEventListener("pointerdown", onMove);
    canvas.addEventListener("pointerleave", onLeave);
    canvas.addEventListener("pointercancel", onLeave);
    document.addEventListener("visibilitychange", start);
    const ro = typeof ResizeObserver !== "undefined"
      ? new ResizeObserver(() => {
          if (canvas.clientWidth === w && canvas.clientHeight === h) return;
          build();
          start();
        })
      : null;
    ro?.observe(canvas);
    const io = typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(([entry]) => {
          visible = entry?.isIntersecting ?? true;
          start();
        })
      : null;
    io?.observe(canvas);
    return () => {
      cancelAnimationFrame(frame);
      wake.current = () => undefined;
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener("visibilitychange", start);
      canvas.removeEventListener("pointermove", onMove);
      canvas.removeEventListener("pointerdown", onMove);
      canvas.removeEventListener("pointerleave", onLeave);
      canvas.removeEventListener("pointercancel", onLeave);
    };
  }, [theme]);

  return <canvas ref={ref} className={className} aria-hidden="true" />;
}
