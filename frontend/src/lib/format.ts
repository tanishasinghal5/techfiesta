/** Display formatting shared by the dashboard (Indian locale). */

const inr = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});
const count = new Intl.NumberFormat("en-IN");

/** Rs. amounts in en-IN grouping, e.g. 4927249.76 -> "₹49,27,250". */
export function formatInr(amount: number): string {
  return inr.format(Number.isFinite(amount) ? amount : 0);
}

export function formatCount(value: number): string {
  return count.format(Number.isFinite(value) ? value : 0);
}

export function formatScore(score: number): string {
  return Number.isFinite(score) ? score.toFixed(0) : "–";
}

const PATTERN_LABELS: Record<string, string> = {
  SMURFING: "Smurfing",
  CIRCULAR_LAYERING: "Circular layering",
  SHARED_DEVICE_SYNDICATE: "Shared-device syndicate",
  MIXED: "Mixed pattern",
};

export function patternLabel(pattern: string): string {
  return PATTERN_LABELS[pattern] ?? pattern;
}

export function roleLabel(role: string): string {
  return role.charAt(0) + role.slice(1).toLowerCase().replace("_", "-");
}

/** Short, readable form of a problem from a 422 details[] entry. */
export function describeProblem(detail: unknown): string {
  if (typeof detail === "string") return detail;
  if (typeof detail === "object" && detail !== null) {
    const d = detail as Record<string, unknown>;
    const where = typeof d.row === "number" ? `Row ${d.row}` : Array.isArray(d.loc) ? d.loc.join(".") : "";
    const column = typeof d.column === "string" ? ` (${d.column})` : "";
    const message =
      typeof d.problem === "string"
        ? d.problem
        : typeof d.message === "string"
          ? d.message
          : typeof d.msg === "string"
            ? d.msg
            : JSON.stringify(d);
    return where ? `${where}${column}: ${message}` : message;
  }
  return String(detail);
}

/** Middle-truncated id for tight spaces: "janaki.ha…80@ybl". The full id goes in a title. */
export function shortId(id: string, max = 18): string {
  if (id.length <= max) return id;
  const keep = max - 1;
  const head = Math.ceil(keep / 2);
  const tail = Math.floor(keep / 2);
  return `${id.slice(0, head)}…${id.slice(id.length - tail)}`;
}

/** "2026-11-05 23:52 UTC" from epoch seconds or an ISO string. */
export function formatUtc(value: number | string, withSeconds = false): string {
  const d = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  if (Number.isNaN(d.getTime())) return "–";
  const iso = d.toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, withSeconds ? 19 : 16)} UTC`;
}

/** Compact duration from seconds: "45 s", "9 min", "2 h 5 min", "3 d 4 h". */
export function formatDuration(secs: number): string {
  if (!Number.isFinite(secs)) return "–";
  const s = Math.max(0, Math.round(secs));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} d ${h % 24} h` : `${d} d`;
}

export function formatMs(ms: number): string {
  if (!Number.isFinite(ms)) return "–";
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

export function formatPct(value: number, digits = 1): string {
  return Number.isFinite(value) ? `${value.toFixed(digits)}%` : "–";
}

const FEATURE_LABELS: Record<string, string> = {
  in_degree: "In-degree",
  out_degree: "Out-degree",
  fan_ratio: "Fan ratio",
  avg_dwell_mins: "Avg dwell",
  pass_through_ratio: "Pass-through",
  pagerank: "PageRank",
  betweenness: "Betweenness",
  shared_device_cluster: "Shared devices",
  cycle_count: "Loops",
  max_chain_depth: "Chain depth",
  community_density: "Community density",
  propagated_risk: "Propagated risk",
  isolation_anomaly_score: "Isolation anomaly",
  downstream_relay_ratio: "Downstream relay",
  median_amount: "Typical amount",
  largest_amount: "Largest amount",
  round_amount_share: "Round amounts",
  just_below_50k_share: "Just below ₹50,000",
  large_transfer_share: "Large transfers",
  upi_share: "UPI share",
  imps_share: "IMPS share",
  neft_share: "NEFT share",
  card_share: "Card share",
};

export function featureLabel(feature: string): string {
  return FEATURE_LABELS[feature] ?? feature;
}

const PRESET_SHORT: Record<string, string> = {
  combined_demo: "Combined",
  preset_smurfing: "Smurfing",
  preset_layering_cycle: "Layering",
  preset_shared_device: "Shared-device",
  preset_hidden_rings: "Hidden rings",
  preset_delivery_riders: "Delivery riders",
};

export function presetShortName(id: string): string {
  return PRESET_SHORT[id] ?? id;
}
