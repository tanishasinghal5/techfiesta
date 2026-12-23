/** Small line drawing of a ring. Money runs along the edges while the parent `.sketch-host` is hovered or focused. */
import type { ReactNode } from "react";

import type { RingShape } from "../lib/patterns";
import type { Role } from "../types/api";

function Mark({ role, x, y, r }: { role: Role; x: number; y: number; r: number }): ReactNode {
  switch (role) {
    case "ORIGINATOR":
      return <rect x={x - r} y={y - r} width={r * 2} height={r * 2} />;
    case "CASH_OUT":
      return <path d={`M${x} ${y - r * 1.35}L${x + r * 1.35} ${y}L${x} ${y + r * 1.35}L${x - r * 1.35} ${y}Z`} />;
    case "BRIDGE": {
      const p = Array.from({ length: 6 }, (_, i) => {
        const a = Math.PI / 6 + (i * Math.PI) / 3;
        return `${(x + r * 1.15 * Math.cos(a)).toFixed(1)},${(y + r * 1.15 * Math.sin(a)).toFixed(1)}`;
      });
      return <polygon points={p.join(" ")} />;
    }
    default:
      return <circle cx={x} cy={y} r={r} />;
  }
}

export function RingSketch({
  shape,
  width,
  height,
  r = 4,
  draw = false,
  className = "",
}: {
  shape: RingShape;
  width: number;
  height: number;
  r?: number;
  /** Draw the edges in once, in the order the money moved. */
  draw?: boolean;
  className?: string;
}) {
  const pad = r * 2 + 2;
  const X = (x: number) => width / 2 + x * (width / 2 - pad);
  const Y = (y: number) => height / 2 + y * (height / 2 - pad);
  const curve = ([a, b]: [number, number]) => {
    const p = shape.nodes[a]!;
    const q = shape.nodes[b]!;
    const [x1, y1, x2, y2] = [X(p.x), Y(p.y), X(q.x), Y(q.y)];
    const bend = 0.1;
    return `M${x1.toFixed(1)} ${y1.toFixed(1)}Q${((x1 + x2) / 2 + (y2 - y1) * bend).toFixed(1)} ${((y1 + y2) / 2 - (x2 - x1) * bend).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  };
  const step = Math.min(90, 1100 / Math.max(1, shape.edges.length));
  return (
    <svg viewBox={`0 0 ${width} ${height}`} className={`ring-sketch ${className}`} aria-hidden="true">
      <g fill="none" stroke="rgb(var(--risk-device))" strokeWidth={1.3} strokeOpacity={0.55} strokeDasharray="3 3">
        {shape.shared.map((e, i) => (
          <path key={i} d={curve([e[1], e[0]])} />
        ))}
      </g>
      <g fill="none" stroke="rgb(var(--risk-high))" strokeWidth={1.5} strokeOpacity={0.65}>
        {shape.edges.map((e, i) => (
          <path key={i} d={curve(e)} pathLength={1} className={draw ? "sketch-draw" : undefined} style={draw ? { animationDelay: `${i * step}ms` } : undefined} />
        ))}
      </g>
      <g fill="none" stroke="rgb(var(--text))" strokeWidth={3} strokeLinecap="round" className="sketch-flow">
        {shape.edges.map((e, i) => (
          <path key={i} d={curve(e)} />
        ))}
      </g>
      <g fill="rgb(var(--risk-high))" stroke="rgb(var(--surface))" strokeWidth={1.2}>
        {shape.nodes.map((p, i) => (
          <Mark key={p.id ?? i} role={p.role} x={X(p.x)} y={Y(p.y)} r={r} />
        ))}
      </g>
    </svg>
  );
}
