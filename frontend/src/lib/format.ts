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
