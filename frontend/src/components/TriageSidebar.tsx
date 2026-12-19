import { memo, useMemo, useState, type KeyboardEvent } from "react";

import type { AccountNode, Ring, RiskTier } from "../types/api";
import { formatInr, formatScore, patternLabel, roleLabel } from "../lib/format";

export type TriageTab = "rings" | "accounts";

export interface TriageSidebarProps {
  rings: Ring[];
  nodes: AccountNode[];
  loading: boolean;
  selectedRingId: string | null;
  selectedAccountId: string | null;
  onSelectRing: (ringId: string) => void;
  onSelectAccount: (accountId: string) => void;
  /** Download the STR PDF for a ring. */
  onDownloadRing: (ringId: string) => void;
}

const TIER_CLASS: Record<RiskTier, string> = {
  HIGH: "bg-risk-high/20 text-red-300 border-risk-high/40",
  MEDIUM: "bg-risk-medium/20 text-amber-300 border-risk-medium/40",
  LOW: "bg-slate-700/40 text-slate-300 border-slate-600",
};

export function sortRingsByRisk(rings: Ring[]): Ring[] {
  return [...rings].sort((a, b) => b.avg_risk_score - a.avg_risk_score || a.ring_id.localeCompare(b.ring_id));
}

export function flaggedByRisk(nodes: AccountNode[]): AccountNode[] {
  return nodes
    .filter((n) => n.risk_tier !== "LOW")
    .sort((a, b) => b.risk_score - a.risk_score || a.id.localeCompare(b.id));
}

function Skeleton() {
  return (
    <ul className="space-y-2 p-3" aria-hidden="true">
      {Array.from({ length: 6 }, (_, i) => (
        <li key={i} data-testid="list-skeleton" className="h-14 motion-safe:animate-pulse rounded bg-canvas" />
      ))}
    </ul>
  );
}

function Empty({ text }: { text: string }) {
  return <p className="p-6 text-center text-sm text-slate-400">{text}</p>;
}

export const TriageSidebar = memo(function TriageSidebar({
  rings,
  nodes,
  loading,
  selectedRingId,
  selectedAccountId,
  onSelectRing,
  onSelectAccount,
  onDownloadRing,
}: TriageSidebarProps) {
  const [tab, setTab] = useState<TriageTab>("rings");
  const sortedRings = useMemo(() => sortRingsByRisk(rings), [rings]);
  const flagged = useMemo(() => flaggedByRisk(nodes), [nodes]);
  const ringLabel = useMemo(() => new Map(rings.map((r) => [r.ring_id, r.label])), [rings]);

  const tabs: { id: TriageTab; label: string; count: number }[] = [
    { id: "rings", label: "Fraud Rings", count: sortedRings.length },
    { id: "accounts", label: "Flagged Accounts", count: flagged.length },
  ];

  function onTabKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key === "ArrowRight" || event.key === "ArrowLeft") {
      event.preventDefault();
      setTab((t) => (t === "rings" ? "accounts" : "rings"));
    }
  }

  return (
    <aside className="flex h-full w-full flex-col border-r border-border bg-panel md:w-80" aria-label="Triage">
      <div role="tablist" aria-label="Triage lists" className="flex border-b border-border">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            id={`tab-${t.id}`}
            aria-selected={tab === t.id}
            aria-controls={`panel-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            onKeyDown={onTabKey}
            onClick={() => setTab(t.id)}
            className={`flex-1 whitespace-nowrap px-3 py-2.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
              tab === t.id ? "border-b-2 border-accent text-white" : "text-slate-400 hover:text-slate-200"
            }`}
          >
            {t.label} <span className="ml-1 text-xs text-slate-400">{loading ? "" : t.count}</span>
          </button>
        ))}
      </div>

      <div
        role="tabpanel"
        id={`panel-${tab}`}
        aria-labelledby={`tab-${tab}`}
        className="flex-1 overflow-y-auto"
      >
        {loading ? (
          <Skeleton />
        ) : tab === "rings" ? (
          sortedRings.length === 0 ? (
            <Empty text="No fraud rings detected in this dataset." />
          ) : (
            <ul className="divide-y divide-border" data-testid="ring-list">
              {sortedRings.map((r) => (
                <li key={r.ring_id} className="flex items-stretch">
                  <button
                    type="button"
                    onClick={() => onSelectRing(r.ring_id)}
                    aria-pressed={selectedRingId === r.ring_id}
                    className={`min-w-0 flex-1 px-3 py-2.5 text-left hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                      selectedRingId === r.ring_id ? "bg-canvas" : ""
                    }`}
                  >
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-white">{r.label}</span>
                      <span className="text-sm font-semibold text-red-300">
                        <span className="text-xs font-normal text-slate-400">avg risk </span>
                        {formatScore(r.avg_risk_score)}
                      </span>
                    </div>
                    <div className="text-xs text-slate-400">
                      {patternLabel(r.pattern_type)} · {r.account_ids.length} accounts ·{" "}
                      {formatInr(r.total_volume)}
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onDownloadRing(r.ring_id)}
                    aria-label={`Download STR PDF for ${r.label}`}
                    title="Download STR PDF"
                    className="shrink-0 border-l border-border px-2.5 text-xs font-medium text-slate-300 hover:bg-canvas hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent"
                  >
                    PDF
                  </button>
                </li>
              ))}
            </ul>
          )
        ) : flagged.length === 0 ? (
          <Empty text="No flagged accounts at the current thresholds." />
        ) : (
          <ul className="divide-y divide-border" data-testid="account-list">
            {flagged.map((n) => (
              <li key={n.id}>
                <button
                  type="button"
                  onClick={() => onSelectAccount(n.id)}
                  aria-pressed={selectedAccountId === n.id}
                  className={`w-full px-3 py-2 text-left hover:bg-canvas focus:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent ${
                    selectedAccountId === n.id ? "bg-canvas" : ""
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-sm text-slate-100" title={n.id}>
                      {n.id}
                    </span>
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 text-xs font-semibold ${TIER_CLASS[n.risk_tier]}`}
                    >
                      {formatScore(n.risk_score)} {n.risk_tier}
                    </span>
                  </div>
                  <div className="text-xs text-slate-400">
                    {roleLabel(n.role)}
                    {n.ring_id ? ` · ${ringLabel.get(n.ring_id) ?? n.ring_id}` : ""}
                    {n.is_choke_point ? " · choke point" : ""}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </aside>
  );
});
