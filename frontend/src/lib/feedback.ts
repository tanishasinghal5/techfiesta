/** Immutable state updates for analyst feedback (Step 4.4). */
import type { AccountNode, AnalysisResult, AnalystStatus, FeedbackResponse, Verdict } from "../types/api";

/** Server semantics: same verdict = no-op, opposite verdict on a pinned account removes the pin. */
export function undoVerdict(status: AnalystStatus): Verdict | null {
  if (status === "CONFIRMED_FRAUD") return "FALSE_POSITIVE";
  if (status === "FALSE_POSITIVE") return "CONFIRMED_FRAUD";
  return null;
}

/** The status the server will report after posting `verdict` for an account currently `status`. */
export function expectedStatus(status: AnalystStatus, verdict: Verdict): AnalystStatus {
  if (status === "UNREVIEWED") return verdict;
  return status === verdict ? status : "UNREVIEWED";
}

export function setAnalystStatus(result: AnalysisResult, accountId: string, status: AnalystStatus): AnalysisResult {
  return {
    ...result,
    nodes: result.nodes.map((n) => (n.id === accountId ? { ...n, analyst_status: status } : n)),
  };
}

/** Replace updated nodes and the summary, then recompute ring averages from member scores. */
export function applyFeedbackResponse(result: AnalysisResult, response: FeedbackResponse): AnalysisResult {
  const updated = new Map<string, AccountNode>(response.updated_nodes.map((n) => [n.id, n]));
  const nodes = updated.size ? result.nodes.map((n) => updated.get(n.id) ?? n) : result.nodes;
  const score = new Map(nodes.map((n) => [n.id, n.risk_score]));
  const rings = result.rings.map((r) => {
    const members = r.account_ids.map((a) => score.get(a) ?? 0);
    const avg = members.length ? members.reduce((s, v) => s + v, 0) / members.length : 0;
    return avg === r.avg_risk_score ? r : { ...r, avg_risk_score: avg };
  });
  return { ...result, nodes, rings, summary: response.summary };
}
