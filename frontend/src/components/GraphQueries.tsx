/** Live Cypher queries on the analysed network, answered by a local Neo4j server. */
import { useEffect, useState } from "react";

import { Link, pageHref } from "../app/router";
import { toErrorInfo, withSession } from "../app/store";
import { formatDuration, formatInr, formatMs } from "../lib/format";
import { api } from "../services/apiClient";
import type { GraphQueryResult, Integrations } from "../types/api";
import { AccountId, CapabilityTag, Disclosure, Skeleton, Spinner } from "./ui";

const COLUMNS: Record<string, { name: string; show: (v: number) => string }> = {
  hops: { name: "Hops", show: String },
  sent: { name: "Sent", show: formatInr },
  arrived: { name: "Arrived", show: formatInr },
  minutes: { name: "Took", show: (v) => formatDuration(v * 60) },
  transfers: { name: "Transfers", show: String },
  paid: { name: "Paid in total", show: formatInr },
  ring_accounts: { name: "Ring accounts behind it", show: String },
  received: { name: "Received", show: formatInr },
  risk: { name: "Risk score", show: (v) => v.toFixed(0) },
};
const GAPS = [
  { hours: 1, name: "1 hour" },
  { hours: 24, name: "1 day" },
  { hours: 72, name: "3 days" },
];

function Results({ result }: { result: GraphQueryResult }) {
  if (!result.rows.length) return <p className="mt-5 text-[15px]">No match with this time gap.</p>;
  return (
    <div className="mt-5 max-h-[440px] overflow-auto rounded-md border border-line">
      <table className="w-full text-[14px]">
        <thead className="sticky top-0 bg-surface">
          <tr>
            <th className="th">Accounts</th>
            {result.columns.map((c) => (
              <th key={c} className="th whitespace-nowrap text-right">
                {COLUMNS[c]?.name ?? c}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {result.rows.map((r) => (
            <tr key={r.path.map((p) => p.account_id).join(">")}>
              <td className="td">
                <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  {r.path.map((p, i) => (
                    <span key={i} className="flex items-center gap-2">
                      {i > 0 ? <span className="text-faint">{result.query_id === "devices" && i === 1 ? "+" : "→"}</span> : null}
                      <Link to={pageHref("explorer", { account: p.account_id })} className={`hover:underline ${p.flagged ? "text-risk-high" : ""}`}>
                        <AccountId id={p.account_id} max={18} className="text-[13.5px]" />
                      </Link>
                    </span>
                  ))}
                </span>
              </td>
              {r.values.map((v, i) => (
                <td key={i} className="td whitespace-nowrap text-right font-data tabular">
                  {COLUMNS[result.columns[i]!]?.show(v) ?? v}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function GraphQueries() {
  const [info, setInfo] = useState<Integrations | null>(null);
  const [queryId, setQueryId] = useState("chains");
  const [hours, setHours] = useState(24);
  const [result, setResult] = useState<GraphQueryResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const check = () => {
    setError(null);
    api
      .integrations()
      .then(setInfo)
      .catch((e) => setError(toErrorInfo(e).title));
  };
  useEffect(check, []);

  const query = info?.graph_queries.find((q) => q.id === queryId);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setResult(await withSession((sid) => api.graphQuery(sid, { query_id: queryId, hours })));
    } catch (e) {
      setResult(null);
      setError(toErrorInfo(e).title);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="neo-h" className="mt-16 border-t border-line pt-10">
      <CapabilityTag>Multi-hop queries in Neo4j</CapabilityTag>
      <h2 id="neo-h" className="mt-1 text-[26px] font-semibold">
        Ask the graph database
      </h2>
      <p className="mt-1 max-w-2xl text-[15px] text-dim">
        The same network, stored in Neo4j and searched live. Scores do not depend on it. You can keep exploring in Neo4j Browser.
      </p>
      {!info && !error ? <Skeleton className="mt-6 h-40" /> : null}
      {info ? (
        <>
          <fieldset className="mt-6">
            <legend className="sr-only">Question</legend>
            <div className="grid gap-x-8 sm:grid-cols-2">
              {info.graph_queries.map((q) => (
                <label key={q.id} className="flex cursor-pointer gap-3 border-t border-line py-3">
                  <input
                    type="radio"
                    name="graph-query"
                    className="mt-1.5 accent-[rgb(var(--accent))]"
                    checked={q.id === queryId}
                    onChange={() => {
                      setQueryId(q.id);
                      setResult(null);
                      setError(null);
                    }}
                  />
                  <span>
                    <span className="block text-[16px] font-semibold">{q.title}</span>
                    <span className="block text-[14.5px] text-dim">{q.question}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
          {info.graph_db.ready ? (
            <div className="mt-4 flex flex-wrap items-end gap-4">
              <div>
                <label htmlFor="gap" className="label">
                  Longest wait between hops
                </label>
                <select id="gap" className="select h-10" value={hours} onChange={(e) => setHours(Number(e.target.value))}>
                  {GAPS.map((g) => (
                    <option key={g.hours} value={g.hours}>
                      {g.name}
                    </option>
                  ))}
                </select>
              </div>
              <button type="button" className="btn-primary h-10" disabled={busy} onClick={() => void run()}>
                {busy ? <Spinner size={14} /> : null} Run query
              </button>
              {result ? (
                <span className="pb-2 font-data text-[13.5px] text-dim" role="status">
                  {result.more ? `First ${result.rows.length} matches` : `${result.rows.length} match${result.rows.length === 1 ? "" : "es"}`} in{" "}
                  {formatMs(result.query_ms)}
                  {result.loaded_now ? `, after copying the network in ${formatMs(result.load_ms)}` : ""}
                </span>
              ) : null}
            </div>
          ) : (
            <div className="mt-5 text-[15px]">
              <p>{info.graph_db.problem} To turn it on, run:</p>
              <code className="mt-1.5 block max-w-xl rounded bg-surface2 px-3 py-2 font-mono text-[13px]">{info.graph_db.fix}</code>
              <button type="button" className="btn btn-sm mt-3" onClick={check}>
                Check again
              </button>
            </div>
          )}
        </>
      ) : null}
      {error ? (
        <div role="alert" className="mt-4 text-[15px] text-risk-high">
          {error}
        </div>
      ) : null}
      {result && !busy ? <Results result={result} /> : null}
      {query ? (
        <div className="mt-5 border-y border-line">
          <Disclosure summary="The Cypher it runs">
            <pre className="overflow-x-auto rounded bg-surface2 px-3 py-2 font-mono text-[13px] text-ink">{query.cypher}</pre>
          </Disclosure>
        </div>
      ) : null}
    </section>
  );
}
