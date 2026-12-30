/** Full SHAP breakdown of one account: from the average account to its own score, signal by signal. */
import { useEffect, useState } from "react";

import { toErrorInfo, withSession } from "../app/store";
import { featureLabel, formatPct } from "../lib/format";
import { waterfall } from "../lib/shap";
import { api } from "../services/apiClient";
import type { AccountNode, Explanation } from "../types/api";
import { Disclosure, Skeleton } from "./ui";

const signed = (v: number, digits: number) => `${v >= 0 ? "+" : "−"}${Math.abs(v).toFixed(digits)}`;

function Breakdown({ node, sessionId }: { node: AccountNode; sessionId: string }) {
  const [data, setData] = useState<Explanation | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    withSession((sid) => api.shap(sid, node.id))
      .then((d) => live && setData(d))
      .catch((e) => live && setError(toErrorInfo(e).title));
    return () => {
      live = false;
    };
    // Thresholds and verdicts change the last steps, and both change risk_score.
  }, [node.id, node.risk_score, node.analyst_status, sessionId]);

  if (error) return <div className="text-[14px] text-risk-high">{error}</div>;
  if (!data) return <Skeleton className="h-64" />;
  const bars = waterfall(data.base_value, data.contributions);
  return (
    <div>
      <p className="text-[14px]">
        An average account starts at {formatPct(data.base_probability * 100, 1)}. These signals take this one to{" "}
        <span className="font-semibold text-ink">{formatPct(data.probability * 100, 1)}</span>.
      </p>
      <ol className="mt-3 space-y-2">
        {bars.map((b) => (
          <li key={b.feature} title={b.label}>
            <div className="flex justify-between gap-2 text-[13.5px]">
              <span className="text-ink">{featureLabel(b.feature)}</span>
              <span className={`font-data tabular ${b.impact >= 0 ? "text-risk-high" : "text-risk-fp"}`}>{signed(b.impact, 2)}</span>
            </div>
            <div className="relative mt-1 h-2 rounded-sm bg-line" aria-hidden="true">
              <span
                className={`absolute inset-y-0 min-w-[2px] rounded-sm ${b.impact >= 0 ? "bg-risk-high" : "bg-risk-fp"}`}
                style={{ left: `${b.left}%`, width: `${b.width}%` }}
              />
            </div>
          </li>
        ))}
      </ol>
      <p className="mt-2 text-[13px]">
        Bars start where the last one ended. Right raises suspicion, left lowers it. Units are log-odds.
      </p>
      <div className="mt-4 font-medium text-ink">From model to risk score</div>
      <dl className="mt-1.5 font-data text-[13.5px]">
        {data.score_steps.map((s) => (
          <div key={s.label} className="flex justify-between gap-3 border-b border-line/60 py-1">
            <dt>{s.label}</dt>
            <dd className="tabular">{signed(s.points, 1)}</dd>
          </div>
        ))}
        <div className="flex justify-between gap-3 py-1 font-semibold text-ink">
          <dt>Risk score</dt>
          <dd className="tabular">{data.risk_score.toFixed(1)}</dd>
        </div>
      </dl>
    </div>
  );
}

export function ShapPanel(props: { node: AccountNode; sessionId: string }) {
  return (
    <div className="mt-3 border-y border-line">
      <Disclosure summary="All 21 signals (SHAP)">
        <Breakdown {...props} />
      </Disclosure>
    </div>
  );
}
