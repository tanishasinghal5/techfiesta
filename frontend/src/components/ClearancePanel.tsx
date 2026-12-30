/** "What would clear this account?": the model's score with one behaviour changed at a time. */
import { useEffect, useState } from "react";

import { toErrorInfo, withSession } from "../app/store";
import { formatScore } from "../lib/format";
import { api } from "../services/apiClient";
import type { AccountNode, Clearance } from "../types/api";
import { Skeleton } from "./ui";

const SHOWN = 4;
const MIN_DROP = 0.5;

export function ClearancePanel({ node, sessionId }: { node: AccountNode; sessionId: string }) {
  const [data, setData] = useState<Clearance | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setData(null);
    setError(null);
    withSession((sid) => api.clearance(sid, node.id))
      .then((d) => live && setData(d))
      .catch((e) => live && setError(toErrorInfo(e).title));
    return () => {
      live = false;
    };
    // The stored thresholds change the answer, and a re-score changes risk_score or its tier.
  }, [node.id, node.base_score, node.metrics.propagated_risk, node.risk_tier, sessionId]);

  if (data && !data.flagged) return null;
  const signals = data?.signals.filter((s) => s.drop >= MIN_DROP).slice(0, SHOWN) ?? [];
  return (
    <section aria-labelledby="clear-h">
      <h3 id="clear-h" className="caption mb-2">
        What would clear this account?
      </h3>
      {error ? <div className="text-[14px] text-risk-high">{error}</div> : null}
      {!data && !error ? <Skeleton className="h-32" /> : null}
      {data ? (
        <>
          <p className="text-[15px] leading-snug">{data.summary}</p>
          {node.analyst_status !== "UNREVIEWED" ? (
            <p className="mt-1.5 text-[13.5px] text-dim">
              Based on the model&apos;s own score of {formatScore(data.model_score)}, without your verdict.
            </p>
          ) : null}
          {signals.length ? (
            <ul className="mt-4 space-y-3.5">
              {signals.map((s) => (
                <li key={s.id}>
                  <div className="flex items-baseline justify-between gap-3 text-[14px]">
                    <span>{s.label}</span>
                    <span className="shrink-0 font-data tabular">
                      <span className="text-dim">{formatScore(data.model_score)} to </span>
                      <span className={`font-semibold ${s.clears ? "text-risk-fp" : ""}`}>{formatScore(s.score_if_typical)}</span>
                    </span>
                  </div>
                  <div className="relative mt-1.5 h-2 rounded-sm bg-line" aria-hidden="true">
                    <span className={`fill-x block h-full rounded-sm ${s.clears ? "bg-risk-fp" : "bg-dim"}`} style={{ width: `${s.score_if_typical}%` }} />
                    <span className="absolute -inset-y-1 w-0.5 bg-ink" style={{ left: `${data.flag_line}%` }} />
                  </div>
                  <div className="mt-1.5 text-[13px] text-dim">
                    {s.current}, typical {s.typical}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-[14px] text-dim">Several signals each justify the flag, so no single change lowers the score.</p>
          )}
          {signals.length ? (
            <p className="mt-3 text-[13px] text-dim">
              New score if that behaviour alone looked typical. Left of the line at {formatScore(data.flag_line)}, it is no longer flagged.
            </p>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
