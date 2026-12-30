/** Second Opinion: the graph neural network against the app's own flags, account by account. */
import { useEffect, useState } from "react";

import { Link, pageHref } from "../app/router";
import { toErrorInfo, useStore, withSession } from "../app/store";
import { AccountId, RiskBadge, Skeleton, Title } from "../components/ui";
import { formatCount, formatPct } from "../lib/format";
import { api } from "../services/apiClient";
import type { SecondOpinion as Opinion } from "../types/api";

function Agreement({ data }: { data: Opinion }) {
  const cells = [
    { n: data.both, name: "Both flag it", note: "Strongest cases", tone: "text-risk-high" },
    { n: data.gnn_only, name: "Only the network", note: "Looks ordinary, keeps suspicious company", tone: "" },
    { n: data.score_only, name: "Only the risk score", note: "Looks unusual, keeps ordinary company", tone: "" },
    { n: data.neither, name: "Neither", note: "No action", tone: "text-dim" },
  ];
  return (
    <dl className="mt-8 grid grid-cols-2 gap-x-6 border-y border-line lg:grid-cols-4">
      {cells.map((c) => (
        <div key={c.name} className="flex flex-col py-5">
          <dt className="text-[15px] font-semibold">{c.name}</dt>
          <dd className={`order-first text-[40px] font-semibold leading-none tabular ${c.tone}`}>{formatCount(c.n)}</dd>
          <dd className="mt-0.5 text-[14px] text-dim">{c.note}</dd>
        </div>
      ))}
    </dl>
  );
}

function Labelled({ labels }: { labels: NonNullable<Opinion["labels"]> }) {
  const rows = [
    { name: "Risk score", v: labels.score, tone: "bg-accent" },
    { name: "Graph neural network", v: labels.gnn, tone: "bg-ink" },
  ];
  return (
    <section aria-labelledby="who-h">
      <h2 id="who-h" className="text-[22px] font-semibold">
        Who was right here
      </h2>
      <p className="mt-1 text-[15px] text-dim">This demo dataset has {labels.mules} planted mules, so both can be marked.</p>
      <dl className="mt-5 space-y-5">
        {rows.map((r) => (
          <div key={r.name}>
            <dt className="flex justify-between text-[15.5px] font-semibold">
              <span>{r.name}</span>
              <span className="font-data tabular">
                {r.v.mules_found} of {labels.mules}
              </span>
            </dt>
            <dd>
              <span className="mt-1.5 block h-3 rounded-sm bg-line" aria-hidden="true">
                <span className={`fill-x block h-full rounded-sm ${r.tone}`} style={{ width: `${(100 * r.v.mules_found) / Math.max(1, labels.mules)}%` }} />
              </span>
              <span className="mt-1 block text-[14px] text-dim">
                {r.v.innocent_flagged === 0 ? "No innocent account flagged" : `${r.v.innocent_flagged} innocent account${r.v.innocent_flagged === 1 ? "" : "s"} flagged`}
              </span>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function Disagreements({ data }: { data: Opinion }) {
  return (
    <section aria-labelledby="dis-h" className="mt-14">
      <h2 id="dis-h" className="text-[22px] font-semibold">
        Where they disagree
      </h2>
      {data.disagreements.length === 0 ? (
        <p className="mt-2 text-[15px] text-dim">Nowhere: both flag exactly the same accounts.</p>
      ) : (
        <>
          <p className="mt-1 text-[15px] text-dim">Worth a person&apos;s time. Open one to see its connections.</p>
          <div className="mt-4 max-h-[460px] overflow-auto rounded-md border border-line">
            <table className="w-full whitespace-nowrap text-[14.5px]">
              <thead className="sticky top-0 bg-surface">
                <tr>
                  <th className="th">Account</th>
                  <th className="th">Flagged by</th>
                  <th className="th text-right">Network</th>
                  <th className="th text-right">Risk score</th>
                  {data.labels ? <th className="th">Really a mule?</th> : null}
                </tr>
              </thead>
              <tbody>
                {data.disagreements.map((d) => (
                  <tr key={d.account_id}>
                    <td className="td">
                      <Link to={pageHref("explorer", { account: d.account_id })} className="link">
                        <AccountId id={d.account_id} max={28} className="text-[14px]" />
                      </Link>
                    </td>
                    <td className="td">{d.flagged_by === "GNN" ? "Network" : "Risk score"}</td>
                    <td className="td text-right font-data tabular">{formatPct(d.gnn_probability * 100, 0)}</td>
                    <td className="td text-right">
                      <RiskBadge tier={d.risk_tier} score={d.risk_score} falsePositive={d.analyst_status === "FALSE_POSITIVE"} />
                    </td>
                    {data.labels ? <td className="td">{d.is_mule ? "Yes" : "No"}</td> : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {data.total_disagreements > data.disagreements.length ? (
            <p className="mt-2 text-[14px] text-dim">
              First {data.disagreements.length} of {formatCount(data.total_disagreements)}.
            </p>
          ) : null}
        </>
      )}
    </section>
  );
}

export default function SecondOpinion() {
  const result = useStore((s) => s.result)!;
  const [data, setData] = useState<Opinion | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Second Opinion · MuleTrace AI";
  }, []);
  useEffect(() => {
    let live = true;
    setError(null);
    withSession((sid) => api.secondOpinion(sid))
      .then((d) => live && setData(d))
      .catch((e) => live && setError(toErrorInfo(e).title));
    return () => {
      live = false;
    };
  }, [result]);

  return (
    <div className="mx-auto max-w-[1280px] px-4 pb-20 pt-10 sm:px-6 lg:px-10">
      <Title>Ask a second model</Title>
      <p className="mt-4 max-w-2xl text-[16px] text-dim">
        The risk score judges each account mostly on its own behaviour. A graph neural network also learns from the accounts around it. It gives an
        opinion and never changes a score.
      </p>
      {error ? (
        <div role="alert" className="mt-8 text-[15px] text-risk-high">
          {error}
        </div>
      ) : null}
      {data ? (
        <>
          <Agreement data={data} />
          <div className="mt-12 grid gap-12 lg:grid-cols-2">
            {data.labels ? <Labelled labels={data.labels} /> : null}
            <section aria-labelledby="how-h">
              <h2 id="how-h" className="text-[22px] font-semibold">
                How the network decides
              </h2>
              <p className="mt-2 text-[15.5px]">
                Each account starts with the same 21 signals the risk score uses. Then, {data.layers} times over, it takes in the average of three
                groups: accounts it pays, accounts that pay it, and accounts on the same device. After {data.layers} rounds it has heard from
                accounts {data.layers} hops away.
              </p>
              <p className="mt-3 text-[15px] text-dim">
                It flags an account from {formatPct(data.threshold * 100, 0)} upwards, the cut-off that worked best on separate validation data. It was
                trained on synthetic data only, so treat its confidence with the same care as the score.
              </p>
              <p className="mt-3 font-data text-[13px] text-dim">
                {data.model_version}, GraphSAGE, {formatCount(data.parameters)} weights, trained with PyTorch Geometric
              </p>
              <Link to={pageHref("data", { tab: "model" })} className="link mt-3 inline-block text-[15px]">
                Accuracy on unseen datasets
              </Link>
            </section>
          </div>
          <Disagreements data={data} />
        </>
      ) : !error ? (
        <Skeleton className="mt-8 h-64" />
      ) : null}
    </div>
  );
}
