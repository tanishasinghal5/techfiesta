import type { AccountNode, AnalysisResult, Metrics, PresetInfo, Ring } from "../types/api";

const metrics: Metrics = {
  in_degree: 1,
  out_degree: 1,
  fan_ratio: 1,
  avg_dwell_mins: 5,
  pass_through_ratio: 0.9,
  pagerank: 0.01,
  betweenness: 0,
  shared_device_cluster: 1,
  cycle_count: 0,
  max_chain_depth: 2,
  community_density: 0.5,
  propagated_risk: 0,
  isolation_anomaly_score: 0.2,
  downstream_relay_ratio: 0.9,
};

function node(id: string, risk: number, tier: AccountNode["risk_tier"], extra: Partial<AccountNode> = {}): AccountNode {
  return {
    id,
    risk_score: risk,
    base_score: Math.max(0, risk - 4),
    risk_tier: tier,
    ring_id: null,
    role: tier === "LOW" ? "NORMAL" : "MULE",
    is_choke_point: false,
    analyst_status: "UNREVIEWED",
    metrics,
    shap_reasons: [{ feature: "avg_dwell_mins", impact: 1.2, label: "Funds leave within 5 minutes" }],
    ...extra,
  };
}

const rings: Ring[] = [
  {
    ring_id: "RING-B",
    label: "Ring B",
    pattern_type: "SMURFING",
    account_ids: ["mule.one@upi", "origin@upi", "cash@upi"],
    choke_point_ids: ["origin@upi", "cash@upi"],
    avg_risk_score: 81.5,
    total_volume: 250000,
    cycle_paths: [],
  },
  {
    ring_id: "RING-A",
    label: "Ring A",
    pattern_type: "CIRCULAR_LAYERING",
    account_ids: ["loop.a@upi", "loop.b@upi", "loop.c@upi"],
    choke_point_ids: ["loop.a@upi", "loop.b@upi"],
    avg_risk_score: 92.25,
    total_volume: 1234567.89,
    cycle_paths: [["loop.a@upi", "loop.b@upi", "loop.c@upi"]],
  },
];

export function makeResult(sessionId = "sess-1"): AnalysisResult {
  return {
    session_id: sessionId,
    summary: {
      total_transactions: 1790,
      total_accounts: 7,
      flagged_accounts: 4,
      detected_rings: 2,
      detected_cycles: 98,
      total_tainted_volume: 4927249.76,
      processing_time_ms: 312.4,
      stage_timings_ms: { csv_load: 10, graph_build: 30, serialisation: 12 },
      time_bounds: { min_epoch: 1793497754, max_epoch: 1796081400 },
      thresholds: { risk_threshold: 75, dwell_threshold_mins: 10, pass_through_threshold: 0.85 },
      warnings: [],
      model_version: "mule-xgb-1.0.0",
      data_quality: { rows_received: 1792, rows_kept: 1790, self_transfers_dropped: 1, duplicates_dropped: 1, unknown_channel_remapped: 0 },
      source_id: "combined_demo",
    },
    nodes: [
      node("mule.one@upi", 62.1, "MEDIUM", { ring_id: "RING-B" }),
      node("origin@upi", 97.4, "HIGH", { ring_id: "RING-B", role: "ORIGINATOR", is_choke_point: true }),
      node("quiet@upi", 3.3, "LOW"),
      node("loop.a@upi", 88, "HIGH", { ring_id: "RING-A", role: "BRIDGE" }),
      node("cash@upi", 41, "MEDIUM", { ring_id: "RING-B", role: "CASH_OUT" }),
      node("calm@upi", 12, "LOW"),
      node("merchant@upi", 5, "LOW"),
    ],
    edges: [],
    device_links: [],
    rings,
  };
}

export const presets: PresetInfo[] = [
  { id: "combined_demo", name: "Combined demo", description: "All rings", transaction_count: 1790 },
  { id: "preset_smurfing", name: "Smurfing ring", description: "Smurfing", transaction_count: 654 },
  { id: "preset_layering_cycle", name: "Layering cycle", description: "Layering", transaction_count: 639 },
  { id: "preset_shared_device", name: "Shared-device syndicate", description: "Syndicate", transaction_count: 657 },
];
