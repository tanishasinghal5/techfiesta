/** A traced money path drawn hop by hop, used by Trace & Taint and Victim Complaint. */
import { Fragment, useMemo } from "react";

import { formatDuration, formatInr, shortId } from "../lib/format";
import type { AnalysisResult, TracePath } from "../types/api";
import { ROLE_LABEL, RoleShape } from "./ui";

/** Each hop of a traced path fills after the one before it. */
const HOP_MS = 380;

export function HopChain({ path, result }: { path: TracePath; result: AnalysisResult }) {
  const nodes = useMemo(() => new Map(result.nodes.map((n) => [n.id, n])), [result]);
  return (
    <div className="overflow-x-auto pb-2">
      <div className="flex min-w-max max-w-[1100px] items-center">
        {path.accounts.map((a, i) => {
          const n = nodes.get(a);
          const hop = i > 0 ? path.hops[i - 1] : null;
          return (
            <Fragment key={`${a}-${i}`}>
              {hop ? (
                <div className="flex min-w-[78px] flex-1 flex-col items-center px-1 text-center">
                  <span className="font-data text-[13px] text-ink">{formatInr(hop.amount)}</span>
                  {/* Line thickness = share of the first hop still moving. */}
                  <span className="my-1 flex h-[14px] w-full items-center bg-[linear-gradient(rgb(var(--border)),rgb(var(--border)))] bg-[length:100%_1px] bg-center bg-no-repeat">
                    <span
                      className="fill-x block w-full rounded-full bg-risk-high"
                      style={{ height: Math.max(2, (hop.retained_pct / 100) * 14), animationDelay: `${(i - 1) * HOP_MS}ms` }}
                    />
                  </span>
                  <span className="font-data text-[13px] text-dim">
                    {i === 1 ? "start" : `Δt ${formatDuration(hop.delta_secs)}`} ({hop.retained_pct.toFixed(0)}%)
                  </span>
                </div>
              ) : null}
              <div className="arrive flex w-[112px] shrink-0 flex-col items-center gap-1 rounded-md bg-surface px-2 py-2.5 text-center" style={{ animationDelay: `${i * HOP_MS}ms` }} title={a}>
                <RoleShape role={n?.role ?? "NORMAL"} size={16} className={n?.risk_tier === "HIGH" ? "text-risk-high" : n?.risk_tier === "MEDIUM" ? "text-risk-medium" : "text-risk-low"} />
                <span className="w-full truncate font-data text-[13px]">{shortId(a.split("@")[0] ?? a, 13)}</span>
                <span className="text-[13px] text-dim">{ROLE_LABEL[n?.role ?? "NORMAL"]}</span>
              </div>
            </Fragment>
          );
        })}
      </div>
    </div>
  );
}
