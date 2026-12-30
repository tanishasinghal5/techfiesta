/** The external test on the RBI Innovation Hub dataset. Numbers come from scripts/benchmark_rbih.py. */
import rbih from "../generated/rbih.json";
import { formatCount, formatPct } from "../lib/format";

type MethodId = keyof typeof rbih.methods;

const GROUPS: { title: string; what: string; rows: { id: MethodId; name: string; tone: string }[] }[] = [
  {
    title: "Up to v1.5",
    what: "Trained only on our own generated rings, without amounts or channels.",
    rows: [{ id: "previous_score", name: "Risk score", tone: "bg-dim" }],
  },
  {
    title: "Now",
    what: "The models in this app. They also learned from other accounts of this dataset, with amounts and channels.",
    rows: [
      { id: "score", name: "Risk score", tone: "bg-accent" },
      { id: "gnn", name: "Graph neural network", tone: "bg-ink" },
    ],
  },
];

export function OutsideTest() {
  const { labelled, mules } = rbih.accounts;
  const byChance = mules / labelled;
  const now = rbih.methods.score;
  return (
    <section className="mt-12 border-t border-line pt-8" aria-labelledby="outside-h">
      <h2 id="outside-h" className="text-[22px] font-semibold">
        Tested on data we did not make
      </h2>
      <p className="mt-2 max-w-3xl text-[15.5px] text-dim">
        Share of flagged accounts that really were mules, on {formatCount(labelled)} accounts from the RBI Innovation Hub mule
        dataset that no model was trained on. Its publisher describes it as synthetic, based on real-world mule patterns.{" "}
        {mules} of the accounts are mules, so flagging at random is right {formatPct(byChance * 100, 0)} of the time: that is
        the mark on each bar.
      </p>
      <p className="mt-3 max-w-3xl text-[16px] font-semibold">
        The risk score still misses {formatPct((1 - now.recall) * 100, 0)} of these mules. A bank would have to train it on
        its own labelled accounts before relying on it.
      </p>
      <div className="mt-6 divide-y divide-line border-y border-line">
        {GROUPS.map((group) => (
          <div key={group.title} className="grid gap-x-10 gap-y-4 py-6 lg:grid-cols-[260px_1fr]">
            <div>
              <h3 className="text-[19px] font-semibold">{group.title}</h3>
              <p className="mt-1 text-[14.5px] text-dim">{group.what}</p>
            </div>
            <dl className="space-y-4">
              {group.rows.map((m) => {
                const row = rbih.methods[m.id];
                return (
                  <div key={m.id} className="grid items-center gap-x-4 gap-y-1 sm:grid-cols-[230px_1fr_64px]">
                    <dt className="text-[15px]">{m.name}</dt>
                    <dd className="contents">
                      <span className="relative h-3 rounded-sm bg-line" aria-hidden="true">
                        <span className={`fill-x block h-full rounded-sm ${m.tone}`} style={{ width: `${row.precision * 100}%` }} />
                        <span className="absolute -inset-y-1 w-0.5 bg-ink" style={{ left: `${byChance * 100}%` }} />
                      </span>
                      <span className="font-data text-[17px] font-semibold tabular sm:text-right">{formatPct(row.precision * 100, 0)}</span>
                      <span className="font-data text-[13px] text-dim sm:col-start-2">
                        {formatCount(row.tp)} of {formatCount(row.flagged)} flagged were mules · found {formatPct(row.recall * 100, 0)} of
                        all mules · AUC {row.auc.toFixed(2)}
                      </span>
                    </dd>
                  </div>
                );
              })}
            </dl>
          </div>
        ))}
      </div>
      <p className="mt-3 max-w-3xl text-[14px] text-dim">
        AUC says how well a method ranks mules above other accounts: 0.5 is guessing and 1 is perfect. This dataset has almost
        no transfers between its own accounts and no loops, so it cannot test ring tracing. It records IP addresses in a separate
        file that we did not use. Each mule is judged only on the {rbih.history_days} days of activity before it was flagged.
      </p>
    </section>
  );
}
