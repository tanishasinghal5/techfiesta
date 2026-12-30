/** Model & Limits: model card, metrics, importances, score histogram, methods, assumptions, limits. */
import { useEffect, useMemo, useState } from "react";

import { useStore, withSession } from "../app/store";
import { DifficultyTable } from "../components/DifficultyTable";
import { OutsideTest } from "../components/OutsideTest";
import { Callout, CapabilityTag, Skeleton, Title } from "../components/ui";
import { featureLabel, formatCount, formatMs, formatPct } from "../lib/format";
import { api } from "../services/apiClient";
import type { Evaluation, ModelInfo, ShapSummary } from "../types/api";
import bench from "../generated/benchmark.json";

const ASSUMPTIONS = [
  "Each row is one completed transfer between two distinct accounts; amounts are INR.",
  "Timestamps are UTC; dwell time is the gap between money arriving and leaving the same account.",
  "An account id identifies one customer account (no entity resolution across banks or ids).",
  "A shared device or IP between 2 and 25 accounts is a meaningful link; above 25 it is treated as public NAT.",
  "Money mules move funds quickly: dwell under the threshold plus pass-through above it adds a rule boost.",
  "Risk flows downstream: an account receiving from a high-risk seed inherits decayed risk (0.5 per hop, 3 hops).",
];

function limitations(maxMeasured: number, hardRecall: number | null): string[] {
  return [
    ...(hardRecall === null
      ? []
      : [`Well-hidden rings are often missed: on the hard test data the risk score finds ${formatPct(hardRecall * 100, 0)} of the mules.`]),
    "Synthetic data and labels: rings are planted by our generator, so metrics show the method on planted patterns, not real-world accuracy.",
    "On RBI Innovation Hub accounts it was not trained on, the risk score finds only about a quarter of the mules. The models would have to be trained on a bank's own labels.",
    "Case drafts are checked for figures, dates and account names, not for meaning. A person has to read them.",
    "Tuned on small sets (hundreds to a few thousand accounts). On 50,000 transfers, about 1 in 28 innocent accounts is flagged.",
    "No entity resolution: one person with two ids is two accounts.",
    "Single currency (INR); no FX or cross-border logic.",
    "Live Watch replays a dataset in time order. It is not connected to a payment stream, and each check re-reads everything that has arrived so far.",
    "Demo authentication only: the audit trail records what was done and when, but cannot prove who did it.",
    `Scalability measured only up to ${formatCount(maxMeasured)} transactions (see the benchmark below).`,
  ];
}

function Metric({ label, value, note }: { label: string; value: string; note?: string }) {
  return (
    <div className="py-4 sm:px-5 sm:first:pl-0">
      <div className="text-[14px] text-dim">{label}</div>
      <div className="mt-1 text-[30px] font-semibold tabular">{value}</div>
      {note ? <div className="font-data text-[13px] text-faint">{note}</div> : null}
    </div>
  );
}

function Confusion({ m }: { m: Record<string, number | null> }) {
  const cell = (label: string, v: number | null | undefined, good: boolean) => (
    <div className={`rounded border px-4 py-3 ${good ? "border-risk-fp/40 bg-risk-fp/10" : "border-line bg-surface2"}`}>
      <div className="font-data text-[13px] text-dim">{label}</div>
      <div className="text-[24px] font-semibold tabular">{v ?? "n/a"}</div>
    </div>
  );
  return (
    <div>
      <div className="grid grid-cols-[88px_1fr_1fr] gap-2 sm:grid-cols-[110px_1fr_1fr] text-[14px]">
        <div />
        <div className="caption text-center">Predicted flagged</div>
        <div className="caption text-center">Predicted normal</div>
        <div className="caption self-center">Actual mule</div>
        {cell("TP", m.tp, true)}
        {cell("FN", m.fn, false)}
        <div className="caption self-center">Actual normal</div>
        {cell("FP", m.fp, false)}
        {cell("TN", m.tn, true)}
      </div>
    </div>
  );
}

function Histogram({ scores, cutoff, medium }: { scores: number[]; cutoff: number; medium: number }) {
  const bins = useMemo(() => {
    const out = Array.from({ length: 20 }, (_, i) => ({ lo: i * 5, hi: i * 5 + 5, n: 0 }));
    for (const s of scores) out[Math.min(19, Math.floor(s / 5))]!.n += 1;
    return out;
  }, [scores]);
  const peak = Math.max(...bins.map((b) => b.n), 1);
  const H = 180;
  return (
    <figure>
      <div className="relative" style={{ height: H + 26 }}>
        <div className="absolute inset-x-0 top-0 flex items-end gap-[3px]" style={{ height: H }} role="img" aria-label={`Score distribution of ${scores.length} accounts, square-root scale, cutoff ${cutoff}`}>
          {bins.map((b) => {
            const tone = b.lo >= cutoff ? "bg-risk-high" : b.lo >= medium ? "bg-risk-medium" : "bg-risk-low";
            return (
              <div key={b.lo} className="group relative flex h-full flex-1 flex-col justify-end" title={`${b.lo}–${b.hi}: ${b.n} accounts`}>
                <span className="mb-1 text-center font-data text-[12px] text-dim">{b.n || ""}</span>
                <div className={`${tone} rounded-t-[2px]`} style={{ height: `${b.n ? Math.max(2, Math.sqrt(b.n / peak) * (H - 18)) : 0}px` }} />
              </div>
            );
          })}
        </div>
        <div
          className="absolute top-0 border-l-2 border-dashed border-ink"
          style={{ left: `${cutoff}%`, height: H }}
          aria-hidden="true"
        >
          <span className="absolute -top-0.5 left-1.5 whitespace-nowrap font-data text-[13px] text-ink">cutoff {cutoff}</span>
        </div>
        <div className="absolute inset-x-0 flex justify-between font-data text-[13px] text-faint" style={{ top: H + 8 }}>
          <span>0</span>
          <span>25</span>
          <span>50</span>
          <span>75</span>
          <span>100</span>
        </div>
      </div>
      <figcaption className="mt-2 flex flex-wrap gap-4 font-data text-[13px] text-dim">
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 bg-risk-low" /> LOW &lt; {medium}</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 bg-risk-medium" /> MEDIUM {medium}–{cutoff}</span>
        <span className="flex items-center gap-1.5"><span className="h-2.5 w-2.5 bg-risk-high" /> HIGH ≥ {cutoff}</span>
        <span>bar height: √(count), counts printed</span>
      </figcaption>
    </figure>
  );
}

export function ModelLimits() {
  const result = useStore((s) => s.result);
  const [model, setModel] = useState<ModelInfo | null>(null);
  const [evaluation, setEvaluation] = useState<Evaluation | null>(null);
  const [shap, setShap] = useState<ShapSummary | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const c = new AbortController();
    api.model(c.signal).then(setModel).catch(() => !c.signal.aborted && setFailed(true));
    return () => c.abort();
  }, []);
  useEffect(() => {
    if (!result) return;
    let live = true;
    withSession((sid) => api.evaluation(sid))
      .then((e) => live && setEvaluation(e))
      .catch(() => undefined);
    withSession((sid) => api.shapSummary(sid))
      .then((s) => live && setShap(s))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [result]);

  const m = evaluation?.metrics ?? null;
  const fmt = (v: number | null | undefined) => (v === null || v === undefined ? "n/a" : v.toFixed(3));
  const maxImp = model ? Math.max(...model.feature_importances.map((f) => f.importance), 0.0001) : 1;
  const shapMax = Math.max(0.0001, ...(shap?.features ?? []).flatMap((f) => [f.flagged, f.all_accounts]));
  const heldOut = model ? Object.entries(model.held_out_metrics) : [];

  return (
    <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10 pb-20 pt-10">
      <Title>How far to trust the scores</Title>
      <p className="mt-4 max-w-2xl text-[16px] text-dim">
        What the model is, how well it does on labelled data, what it pays attention to, and where it should not be trusted.
      </p>

      <div className="mt-8">
        <Callout title="Synthetic training data" chips={["synthetic labels", "planted rings", `measured to ${formatCount(bench.max_measured_transactions)} txns`]}>
          {model?.note ??
            "Metrics show the method on planted patterns, not performance on real UPI or bank data."}
        </Callout>
      </div>

      {/* ---------------------------------------------------------------- model card */}
      <div className="mt-10 grid gap-12 lg:grid-cols-[1fr_1.2fr]">
        <section>
          <div className="caption mb-2">Model card</div>
          {model ? (
            <dl className="divide-y divide-line border-y border-line text-[15px]">
              {[
                ["Name / version", <span className="font-data">{model.model_version}</span>],
                ["Algorithm", model.algorithm],
                ["Training data", `${model.training_data}; ${formatCount(model.training_corpus.rows ?? 0)} accounts (${model.training_corpus.positives ?? 0} mule). ${model.training_seeds.length + (model.stealth_training_seeds.easy?.length ?? 0)} easy, ${model.stealth_training_seeds.medium?.length ?? 0} medium and ${model.stealth_training_seeds.hard?.length ?? 0} hard datasets, plus ${formatCount(model.training_corpus.rbih_rows ?? 0)} RBI Innovation Hub accounts (${formatCount(model.training_corpus.rbih_positives ?? 0)} mule)`],
                ["Label source", model.label_source],
                ["Analyst verdicts", model.learned_from_verdicts ? `Retrained with ${model.learned_from_verdicts} of them` : "None in this model"],
                ["Score blend", <span className="font-data text-[14px]">{Object.entries(model.score_weights).map(([k, v]) => `${k}=${v}`).join(" · ")}</span>],
                [`Features (${model.feature_order.length})`, <span className="font-data text-[13.5px]">{model.feature_order.join(", ")}</span>],
              ].map(([k, v], i) => (
                <div key={i} className="grid gap-x-4 sm:grid-cols-[140px_1fr] py-2.5">
                  <dt className="text-dim">{k}</dt>
                  <dd className="min-w-0 break-words">{v}</dd>
                </div>
              ))}
            </dl>
          ) : failed ? (
            <div className="text-dim">The model card needs the backend.</div>
          ) : (
            <Skeleton className="h-64" />
          )}
        </section>

        <section>
          <div className="flex items-center justify-between">
            <div className="caption mb-2">Metrics on the current dataset</div>
            {evaluation ? <span className="chip">{evaluation.labelled ? (evaluation.held_out ? "held-out" : "not held-out") : "unlabelled"}</span> : null}
          </div>
          {!result ? (
            <div className="text-[15px] text-dim">Run an analysis to see metrics for that dataset.</div>
          ) : evaluation ? (
            <>
              <div className="grid grid-cols-2 border-y border-line sm:flex sm:divide-x sm:divide-line">
                <Metric label="Precision" value={fmt(m?.precision as number | null)} />
                <Metric label="Recall" value={fmt(m?.recall as number | null)} />
                <Metric label="F1" value={fmt(m?.f1 as number | null)} />
                <Metric label="FPR" value={fmt(m?.fpr as number | null)} />
              </div>
              <p className="mt-2 text-[14px] text-dim">
                {evaluation.labelled ? evaluation.reason : "n/a, no labels: "}
                {!evaluation.labelled ? evaluation.reason : ". Predicted positive = risk tier MEDIUM or HIGH."}
              </p>
              {m ? (
                <div className="mt-5">
                  <Confusion m={m as Record<string, number | null>} />
                </div>
              ) : null}
            </>
          ) : (
            <Skeleton className="h-40" />
          )}
        </section>
      </div>

      {model ? <DifficultyTable model={model} /> : null}
      <OutsideTest />

      {/* ---------------------------------------------------------------- importances + histogram */}
      <div className="mt-12 grid gap-12 border-t border-line pt-8 lg:grid-cols-2">
        <section>
          <div className="caption mb-4">Feature importance ({model?.importance_type ?? "total gain"})</div>
          {model ? (
            <ul className="space-y-2.5">
              {model.feature_importances.map((f) => (
                <li key={f.feature} className="grid grid-cols-[120px_1fr_56px] sm:grid-cols-[150px_1fr_56px] items-center gap-3 text-[14.5px]">
                  <span className="truncate" title={f.feature}>
                    {featureLabel(f.feature)}
                  </span>
                  <span className="h-2.5 rounded-sm bg-line">
                    <span className="block h-full rounded-sm bg-accent" style={{ width: `${(f.importance / maxImp) * 100}%` }} />
                  </span>
                  <span className="text-right font-data text-[13.5px] tabular text-dim">{formatPct(f.importance * 100)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <Skeleton className="h-72" />
          )}
          <p className="mt-3 text-[13.5px] text-dim">
            Training on rings that hide moved the weight from community density, which only works when mules pay nobody else,
            to how fast and how completely money is passed on.
          </p>
        </section>
        <section>
          <div className="caption mb-4">Score distribution, {result ? `${formatCount(result.nodes.length)} accounts` : "no analysis"}</div>
          {result ? (
            <Histogram
              scores={result.nodes.map((n) => n.risk_score)}
              cutoff={result.summary.thresholds.risk_threshold}
              medium={40}
            />
          ) : (
            <div className="text-[15px] text-dim">Run an analysis to see the distribution.</div>
          )}
        </section>
      </div>

      {/* ---------------------------------------------------------------- SHAP on this dataset */}
      {result && shap ? (
        <section className="mt-12 border-t border-line pt-8" aria-labelledby="shap-h">
          <h2 id="shap-h" className="text-[22px] font-semibold">
            What moved the scores in this dataset
          </h2>
          <p className="mt-2 max-w-3xl text-[15.5px] text-dim">
            Average size of each signal&apos;s SHAP value, in log-odds, for the {formatCount(shap.flagged_accounts)} flagged accounts. The mark shows the
            same average over all {formatCount(shap.accounts)} accounts.
          </p>
          <ul className="mt-5 grid gap-x-12 gap-y-2.5 lg:grid-cols-2">
            {shap.features.map((f) => (
              <li key={f.feature} className="grid grid-cols-[130px_1fr_44px] items-center gap-3 text-[14.5px] sm:grid-cols-[150px_1fr_44px]">
                <span className="truncate">{featureLabel(f.feature)}</span>
                <span className="relative h-2.5 rounded-sm bg-line" aria-hidden="true">
                  <span className="block h-full rounded-sm bg-accent" style={{ width: `${(f.flagged / shapMax) * 100}%` }} />
                  <span className="absolute -inset-y-1 w-0.5 bg-ink" style={{ left: `${(f.all_accounts / shapMax) * 100}%` }} />
                </span>
                <span className="text-right font-data text-[13.5px] tabular text-dim">{f.flagged.toFixed(2)}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* ---------------------------------------------------------------- held-out table */}
      {heldOut.length ? (
        <section className="mt-12 border-t border-line pt-8">
          <div className="caption mb-4">Held-out evaluation (model card, recorded at training time)</div>
          <div className="overflow-x-auto">
            <table className="w-full text-[14.5px]">
              <thead>
                <tr>
                  {["Set", "Mules", "Normal", "TP", "FP", "FN", "Precision", "Recall", "FPR", "AUC"].map((h) => (
                    <th key={h} className="th">
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="font-data tabular">
                {heldOut.map(([k, v]) => (
                  <tr key={k}>
                    <td className="td font-sans">{k.replace("_", " ")}</td>
                    <td className="td">{v.positives}</td>
                    <td className="td">{v.negatives}</td>
                    <td className="td">{v.tp}</td>
                    <td className="td">{v.fp}</td>
                    <td className="td">{v.fn}</td>
                    <td className="td">{fmt(v.precision as number)}</td>
                    <td className="td">{fmt(v.recall as number)}</td>
                    <td className="td">{fmt(v.fpr as number)}</td>
                    <td className="td">{fmt(v.auc as number)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {/* ---------------------------------------------------------------- methods */}
      <section className="mt-12 border-t border-line pt-8">
        <div className="caption mb-4">Methods</div>
        <div className="grid gap-4 md:grid-cols-3">
          {[
            {
              tag: "Community detection (Louvain)",
              title: "Louvain communities",
              body: "Run on the undirected transfer graph (device/IP links add weight) for community density, then again on flagged accounts to form rings.",
              params: model?.methods.louvain,
            },
            {
              tag: "Circular transaction detection",
              title: "Time-consistent loops",
              body: "Directed cycles of 3–6 accounts whose transfers happen in order in time. Only loops where every account is flagged count.",
              params: model?.methods.cycles,
            },
            {
              tag: "Risk propagation",
              title: "Downstream taint",
              body: "Seeds at or above the risk cutoff push score × decay^hops to accounts they pay, up to 3 hops; final = base + weight × propagated.",
              params: model?.methods.propagation,
            },
          ].map((c) => (
            <div key={c.title} className="card p-5">
              <CapabilityTag>{c.tag}</CapabilityTag>
              <div className="mt-2 text-[17px] font-semibold">{c.title}</div>
              <p className="mt-1.5 text-[14.5px] text-dim">{c.body}</p>
              {c.params ? (
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {Object.entries(c.params).map(([k, v]) => (
                    <span key={k} className="chip">
                      {k}={String(v)}
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </section>

      {/* ---------------------------------------------------------------- assumptions + limitations */}
      <div className="mt-12 grid gap-12 border-t border-line pt-8 lg:grid-cols-2">
        <section>
          <h2 className="text-[22px] font-semibold">Assumptions</h2>
          <ol className="mt-4 space-y-2.5 text-[15.5px]">
            {ASSUMPTIONS.map((a, i) => (
              <li key={a} className="grid grid-cols-[28px_1fr] gap-2">
                <span className="font-data text-[13px] text-faint">A{i + 1}</span>
                <span>{a}</span>
              </li>
            ))}
          </ol>
        </section>
        <section>
          <h2 className="text-[22px] font-semibold">Limitations</h2>
          <ol className="mt-4 space-y-2.5 text-[15.5px]">
            {limitations(bench.max_measured_transactions, model?.difficulty_metrics.hard?.model?.recall ?? null).map((a, i) => (
              <li key={a} className="grid grid-cols-[28px_1fr] gap-2">
                <span className="font-data text-[13px] text-faint">L{i + 1}</span>
                <span>{a}</span>
              </li>
            ))}
          </ol>
        </section>
      </div>

      {/* ---------------------------------------------------------------- benchmark */}
      <section className="mt-12 border-t border-line pt-8">
        <div className="flex flex-wrap items-baseline justify-between gap-3">
          <div className="caption">Scalability benchmark · seed {bench.seed} · {bench.runs_per_size} runs per size</div>
          <span className="font-data text-[13px] text-faint">
            {bench.machine} · {bench.generated_at}
          </span>
        </div>
        <div className="overflow-x-auto">
        <table className="mt-3 w-full whitespace-nowrap text-[14.5px]">
          <thead>
            <tr>
              {["Transactions", "Accounts", "CSV size", "Median", "Min – max", "Flagged", "Rings", "Recall", "FPR"].map((h) => (
                <th key={h} className="th">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="font-data tabular">
            {bench.sizes.map((r) => (
              <tr key={r.transactions}>
                <td className="td">{formatCount(r.transactions)}</td>
                <td className="td">{formatCount(r.accounts)}</td>
                <td className="td">{r.csv_mb} MB</td>
                <td className="td text-ink">{formatMs(r.median_ms)}</td>
                <td className="td text-dim">
                  {formatMs(r.min_ms)} – {formatMs(r.max_ms)}
                </td>
                <td className="td">{r.flagged}</td>
                <td className="td">{r.rings}</td>
                <td className="td">{r.recall.toFixed(3)}</td>
                <td className="td">{r.fpr.toFixed(3)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        </div>
        <p className="mt-2 text-[13.5px] text-dim">
          Full pipeline in-process (validate → graph → Louvain → loops → score → serialise), generated with{" "}
          <span className="font-data">backend/scripts/benchmark_scale.py</span>. The upload limit is{" "}
          {formatCount(bench.max_rows_limit)} rows; nothing beyond the largest measured size is claimed.
        </p>
      </section>
    </div>
  );
}
