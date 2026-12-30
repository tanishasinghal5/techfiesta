/** 360px right drawer for one account: scores, evidence, neighbours and next actions. */
import { useEffect, useMemo, useRef, useState } from "react";

import { Link, navigate, pageHref } from "../app/router";
import { addToFreeze, sendFeedback, toErrorInfo, useStore, withSession } from "../app/store";
import { featureLabel, formatCount, formatDuration, formatInr, formatPct, formatScore } from "../lib/format";
import { deviceCounts, loopDetails, whyFlagged } from "../lib/insights";
import { api } from "../services/apiClient";
import type { AccountDetail, AccountNode, Neighbour } from "../types/api";
import { ClearancePanel } from "./ClearancePanel";
import { ShapPanel } from "./ShapPanel";
import { IconRoute, IconSnow, IconX } from "./icons";
import { AccountId, ChokeMark, RiskBadge, RoleChip, Skeleton } from "./ui";

function ScoreBar({ label, value, tone }: { label: string; value: number; tone: string }) {
  return (
    <div className="grid grid-cols-[92px_1fr_36px] items-center gap-3 text-[14px]">
      <span className="text-dim">{label}</span>
      <span className="h-2 rounded-sm bg-line">
        <span className={`fill-x block h-full rounded-sm ${tone}`} style={{ width: `${Math.min(100, value)}%` }} />
      </span>
      <span className="text-right font-data tabular">{formatScore(value)}</span>
    </div>
  );
}

function Neighbours({ title, rows, onPick }: { title: string; rows: Neighbour[]; onPick: (id: string) => void }) {
  return (
    <div>
      <div className="caption mb-1.5">
        {title}: {rows.length}
      </div>
      {rows.length === 0 ? <div className="text-[14px] text-dim">None</div> : null}
      <ul className="divide-y divide-line border-y border-line">
        {rows.slice(0, 8).map((r) => (
          <li key={r.account_id}>
            <button type="button" className="grid w-full grid-cols-[1fr_auto] gap-x-2 py-2 text-left hover:bg-surface2/60" onClick={() => onPick(r.account_id)}>
              <span className="flex min-w-0 items-center gap-2">
                <AccountId id={r.account_id} max={20} className="text-[13.5px]" />
                {r.risk_tier !== "LOW" ? <RiskBadge tier={r.risk_tier} score={r.risk_score} compact /> : null}
              </span>
              <span className="text-right font-data text-[13.5px] tabular">{formatInr(r.amount)}</span>
              <span className="font-data text-[13px] text-faint">
                {r.count} txn{r.count === 1 ? "" : "s"}
              </span>
              <span className="text-right font-data text-[13px] text-dim">
                dwell {r.median_dwell_mins === null || r.median_dwell_mins === undefined ? "n/a" : formatDuration(r.median_dwell_mins * 60)}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function AccountDrawer({ node, onClose, onPick }: { node: AccountNode; onClose: () => void; onPick: (id: string) => void }) {
  const result = useStore((s) => s.result)!;
  const freezeSet = useStore((s) => s.freezeSet);
  const [detail, setDetail] = useState<AccountDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    setDetail(null);
    setError(null);
    withSession((sid) => api.account(sid, node.id))
      .then((d) => live && setDetail(d))
      .catch((e) => live && setError(toErrorInfo(e).title));
    return () => {
      live = false;
    };
  }, [node.id, result.session_id]);

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
  }, [node.id]);

  const chips = useMemo(
    () =>
      whyFlagged(node, {
        loops: loopDetails(result),
        devices: deviceCounts(result),
        dwellThreshold: result.summary.thresholds.dwell_threshold_mins,
        passThreshold: result.summary.thresholds.pass_through_threshold,
      }),
    [node, result],
  );
  const ring = result.rings.find((r) => r.ring_id === node.ring_id);
  const inFreeze = freezeSet.includes(node.id);
  const m = node.metrics;

  return (
    <aside
      className="drawer-in flex h-full w-[360px] shrink-0 flex-col bg-surface max-xl:absolute max-xl:inset-y-0 max-xl:right-0 max-xl:z-20 max-xl:max-w-full max-xl:shadow-2xl max-xl:shadow-black/40"
      aria-label={`Account ${node.id}`}
      role="complementary"
    >
      <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <div className="caption">Account</div>
          <div className="mt-1 break-all font-data text-[15px] font-medium" title={node.id}>
            {node.id}
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <RiskBadge tier={node.risk_tier} score={node.risk_score} falsePositive={node.analyst_status === "FALSE_POSITIVE"} />
            <RoleChip role={node.role} />
            {node.is_choke_point ? <ChokeMark /> : null}
          </div>
          {ring ? <div className="mt-1.5 text-[13.5px] text-dim">{ring.label}, {ring.account_ids.length} accounts</div> : null}
        </div>
        <button ref={closeRef} type="button" className="btn-ghost h-8 px-1.5" onClick={onClose} aria-label="Close account panel (Esc)">
          <IconX size={17} />
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-5 py-5">
        <section>
          <div className="caption mb-2.5">Score</div>
          <div className="space-y-2">
            <ScoreBar label="Base" value={node.base_score} tone="bg-dim" />
            <ScoreBar label="Propagated" value={node.risk_score} tone={node.risk_tier === "HIGH" ? "bg-risk-high" : node.risk_tier === "MEDIUM" ? "bg-risk-medium" : "bg-risk-low"} />
          </div>
          <div className="mt-2 font-data text-[13px] text-dim">
            final = base + 0.25 × {m.propagated_risk.toFixed(1)} inbound risk (capped at 100)
          </div>
          {detail ? (
            <Link to={pageHref("opinion")} className="mt-3 flex items-baseline justify-between gap-3 border-t border-line pt-3 text-[14px] hover:text-accent">
              <span>Second model {detail.gnn_flagged ? (node.risk_tier === "LOW" ? "flags it" : "flags it too") : "does not flag it"}</span>
              <span className="font-data tabular">{formatPct(detail.gnn_probability * 100, 0)}</span>
            </Link>
          ) : null}
        </section>

        <section>
          <div className="caption mb-2">Why flagged</div>
          <div className="flex flex-wrap gap-1.5">
            {chips.length ? chips.map((c) => <span key={c.key} className={`chip ${c.strong ? "border-ink/25 text-ink" : ""}`}>{c.text}</span>) : <span className="text-[14px] text-dim">No strong signals</span>}
          </div>
          <ul className="mt-3 space-y-1.5 text-[14px]">
            {node.shap_reasons.map((r) => (
              <li key={r.feature} className="grid grid-cols-[1fr_auto] gap-2">
                <span>{r.label}</span>
                <span className={`font-data text-[13px] ${r.impact >= 0 ? "text-risk-high" : "text-risk-fp"}`}>
                  {r.impact >= 0 ? "+" : ""}
                  {r.impact.toFixed(2)}
                </span>
              </li>
            ))}
          </ul>
          <ShapPanel node={node} sessionId={result.session_id} />
          <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 font-data text-[13px]">
            {(
              [
                ["avg_dwell_mins", formatDuration(m.avg_dwell_mins * 60)],
                ["pass_through_ratio", m.pass_through_ratio.toFixed(2)],
                ["in_degree", formatCount(m.in_degree)],
                ["out_degree", formatCount(m.out_degree)],
                ["cycle_count", formatCount(m.cycle_count)],
                ["shared_device_cluster", formatCount(m.shared_device_cluster)],
                ["community_density", m.community_density.toFixed(2)],
                ["max_chain_depth", formatCount(m.max_chain_depth)],
              ] as const
            ).map(([k, v]) => (
              <div key={k} className="flex justify-between border-b border-line/60 py-0.5">
                <dt className="text-dim">{featureLabel(k)}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
        </section>

        <ClearancePanel node={node} sessionId={result.session_id} />

        {error ? <div className="text-[14px] text-risk-high">{error}</div> : null}
        {detail ? (
          <>
            <div className="grid grid-cols-2 gap-3 font-data text-[13px]">
              <div className="rounded border border-line px-3 py-2">
                <div className="text-dim">in</div>
                <div className="text-[15px] tabular">{formatInr(detail.inbound_total)}</div>
                <div className="text-faint">{detail.inbound_count} txns</div>
              </div>
              <div className="rounded border border-line px-3 py-2">
                <div className="text-dim">out</div>
                <div className="text-[15px] tabular">{formatInr(detail.outbound_total)}</div>
                <div className="text-faint">{detail.outbound_count} txns</div>
              </div>
            </div>
            <Neighbours title="Upstream (paid in by)" rows={detail.upstream} onPick={onPick} />
            <Neighbours title="Downstream (paid out to)" rows={detail.downstream} onPick={onPick} />
          </>
        ) : !error ? (
          <div className="space-y-2">
            <Skeleton className="h-14" />
            <Skeleton className="h-40" />
          </div>
        ) : null}

        <section>
          <div className="caption mb-2">Analyst verdict</div>
          <div className="flex gap-2">
            <button type="button" className="btn btn-sm flex-1" onClick={() => void sendFeedback(node.id, "CONFIRMED_FRAUD")} aria-pressed={node.analyst_status === "CONFIRMED_FRAUD"}>
              {node.analyst_status === "CONFIRMED_FRAUD" ? "✓ Confirmed" : "Confirm fraud"}
            </button>
            <button type="button" className="btn btn-sm flex-1" onClick={() => void sendFeedback(node.id, "FALSE_POSITIVE")} aria-pressed={node.analyst_status === "FALSE_POSITIVE"}>
              {node.analyst_status === "FALSE_POSITIVE" ? "✓ False positive" : "False positive"}
            </button>
          </div>
        </section>
      </div>

      <div className="grid grid-cols-2 gap-2 border-t border-line px-5 py-4">
        <button type="button" className="btn btn-sm" onClick={() => navigate(pageHref("trace", { source: node.id, ring: node.ring_id }))}>
          <IconRoute size={15} /> Trace from here
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            if (inFreeze || addToFreeze(node.id)) navigate(pageHref("respond", { ring: node.ring_id }));
          }}
        >
          <IconSnow size={15} /> {inFreeze ? "In freeze set" : "Add to freeze set"}
        </button>
      </div>
    </aside>
  );
}
