/** Audit entries and review order, in words. */
import type { AccountNode, AnalysisResult, AuditEntry, Ring } from "../types/api";

const STATUS: Record<string, string> = {
  NEW: "New",
  UNDER_REVIEW: "Under review",
  ESCALATED: "Escalated",
  STR_FILED: "STR filed",
};
const VERDICT: Record<string, string> = { CONFIRMED_FRAUD: "confirmed as fraud", FALSE_POSITIVE: "marked as a false positive" };

export function auditText(e: Pick<AuditEntry, "action" | "subject" | "detail">): string {
  const d = e.detail;
  const n = (v: unknown, word: string) => `${String(v)} ${word}${v === 1 ? "" : "s"}`;
  switch (e.action) {
    case "CASE_OPENED":
      return `Case opened for ${e.subject} in ${String(d.dataset)} (${n(d.accounts, "account")})`;
    case "STATUS_CHANGED":
      return `${e.subject}: status changed from ${STATUS[String(d.from)] ?? String(d.from)} to ${STATUS[String(d.to)] ?? String(d.to)}`;
    case "NOTES_CHANGED":
      return d.to ? `${e.subject}: notes changed to “${String(d.to)}”` : `${e.subject}: notes cleared`;
    case "VERDICT_GIVEN":
      return `${e.subject} ${VERDICT[String(d.to)] ?? String(d.to)}, model score ${String(d.model_score)}`;
    case "VERDICT_WITHDRAWN":
      return `${e.subject}: verdict withdrawn (was ${VERDICT[String(d.from)] ?? String(d.from)})`;
    case "STARTED_FRESH":
      return `${e.subject}: started fresh, ${n(d.cases, "case")} archived and ${n(d.verdicts, "verdict")} withdrawn`;
    case "MODEL_PROMOTED":
      return `${e.subject} is now the model in use. ${String(d.reason)}`;
    case "MODEL_REJECTED":
      return `${e.subject} was not used. ${String(d.reason)}`;
    case "MODEL_REVERTED":
      return `Back to the shipped model, ${e.subject}`;
    default:
      return `${e.action} ${e.subject}`;
  }
}

export interface ReviewGroup {
  ring: Ring | null;
  accounts: AccountNode[];
}

/**
 * Accounts to judge: flagged or already judged, ring by ring, then those outside any ring.
 * `keep` holds accounts listed earlier: clearing one account can lower another one's score, and a
 * row must not vanish while someone works through the list.
 */
export function reviewGroups(result: Pick<AnalysisResult, "nodes" | "rings">, keep?: ReadonlySet<string>): ReviewGroup[] {
  const todo = result.nodes
    .filter((n) => n.risk_tier !== "LOW" || n.analyst_status !== "UNREVIEWED" || keep?.has(n.id))
    .sort((a, b) => a.id.localeCompare(b.id)); // by name: scores move with each verdict, rows must not
  const groups: ReviewGroup[] = result.rings.map((ring) => ({ ring, accounts: todo.filter((n) => n.ring_id === ring.ring_id) }));
  const alone = todo.filter((n) => !n.ring_id);
  if (alone.length) groups.push({ ring: null, accounts: alone });
  return groups.filter((g) => g.accounts.length);
}
