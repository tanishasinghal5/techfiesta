/** Geometry of the SHAP waterfall: each bar starts where the previous one ended. */
import type { Explanation } from "../types/api";

type Contribution = Explanation["contributions"][number];

export interface WaterfallBar extends Contribution {
  /** Percent of the track. */
  left: number;
  width: number;
}

export function waterfall(base: number, contributions: Contribution[]): WaterfallBar[] {
  let at = base;
  const spans = contributions.map((c) => {
    const from = at;
    at += c.impact;
    return { c, lo: Math.min(from, at), hi: Math.max(from, at) };
  });
  const lo = Math.min(base, ...spans.map((s) => s.lo));
  const range = Math.max(base, ...spans.map((s) => s.hi)) - lo || 1;
  return spans.map(({ c, lo: l, hi }) => ({ ...c, left: ((l - lo) / range) * 100, width: ((hi - l) / range) * 100 }));
}
