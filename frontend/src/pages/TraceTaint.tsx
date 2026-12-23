/** Trace & Taint: multi-hop Path Tracer and Risk Propagation, side by side on wide screens. */
import { Fragment, useEffect, useMemo, useState } from "react";

import { navigate, pageHref, patchQuery, useRoute } from "../app/router";
import { toErrorInfo, useStore, withSession } from "../app/store";
import { IconRoute } from "../components/icons";
import { AccountId, CapabilityTag, Disclosure, Empty, RiskBadge, RoleShape, ROLE_LABEL, Skeleton, Spinner, Title } from "../components/ui";
import { formatCount, formatDuration, formatInr, formatScore, patternLabel, shortId } from "../lib/format";
import { api } from "../services/apiClient";
import type { AnalysisResult, PathsResponse, Role, TaintFlow, TracePath } from "../types/api";

function AccountCombo({
  id,
  label,
  value,
  onChange,
  options,
  placeholder,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: string[];
  placeholder: string;
}) {
  return (
    <div>
      <label htmlFor={id} className="label">
        {label}
      </label>
      <input
        id={id}
        list={`${id}-list`}
        className="input font-data text-[14px]"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value.trim())}
        autoComplete="off"
        spellCheck={false}
      />
      <datalist id={`${id}-list`}>
        {options.map((o) => (
          <option key={o} value={o} />
        ))}
      </datalist>
    </div>
  );
}

/** Each hop of a traced path fills after the one before it. */
const HOP_MS = 380;

function HopChain({ path, result }: { path: TracePath; result: AnalysisResult }) {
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

function PathTracer({ result }: { result: AnalysisResult }) {
  const route = useRoute();
  const [source, setSource] = useState(route.query.get("source") ?? "");
  const [target, setTarget] = useState(route.query.get("target") ?? "");
  const [maxHops, setMaxHops] = useState(6);
  const [res, setRes] = useState<PathsResponse | null>(null);
  const [selected, setSelected] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ids = useMemo(() => [...result.nodes].sort((a, b) => b.risk_score - a.risk_score).map((n) => n.id), [result]);
  const known = useMemo(() => new Set(ids), [ids]);

  const run = async (src: string, tgt: string | null, targetRole: Role | null) => {
    setError(null);
    if (!known.has(src)) return setError(src ? `Unknown account: ${src}` : "Choose a source account.");
    if (tgt && !known.has(tgt)) return setError(`Unknown account: ${tgt}`);
    setBusy(true);
    try {
      const r = await withSession((sid) => api.paths(sid, { source: src, target: tgt, target_role: targetRole, max_hops: maxHops }));
      setRes(r);
      setSelected(0);
      patchQuery({ source: src, target: tgt });
    } catch (e) {
      setError(toErrorInfo(e).title);
    } finally {
      setBusy(false);
    }
  };

  const originatorToCashout = () => {
    const ringParam = route.query.get("ring");
    const rings = [...result.rings].sort((a, b) => (a.ring_id === ringParam ? -1 : b.ring_id === ringParam ? 1 : b.avg_risk_score - a.avg_risk_score));
    for (const r of rings) {
      const members = result.nodes.filter((n) => r.account_ids.includes(n.id));
      const orig = members.filter((n) => n.role === "ORIGINATOR").sort((a, b) => b.risk_score - a.risk_score)[0];
      const hasCash = members.some((n) => n.role === "CASH_OUT");
      if (orig && hasCash) {
        setSource(orig.id);
        setTarget("");
        void run(orig.id, null, "CASH_OUT");
        return;
      }
    }
    setError("No ring has both an originator and a cash-out account at these thresholds.");
  };

  const path = res?.paths[selected] ?? null;

  return (
    <section aria-labelledby="tracer-h" className="min-w-0">
      <CapabilityTag>Multi-hop transaction analysis</CapabilityTag>
      <h2 id="tracer-h" className="mt-1 text-[26px] font-semibold">
        Path tracer
      </h2>
      <p className="mt-1 text-[15px] text-dim">Time-consistent money paths: each hop happens at or after the previous one.</p>

      <div className="mt-5 grid gap-4 sm:grid-cols-2">
        <AccountCombo id="src" label="Source" value={source} onChange={setSource} options={ids} placeholder="originator@bank" />
        <AccountCombo id="dst" label="Destination (empty = any cash-out)" value={target} onChange={setTarget} options={ids} placeholder="cash-out@bank" />
      </div>
      <div className="mt-4 flex flex-wrap items-end gap-3">
        <div>
          <label htmlFor="hops" className="label">
            Max hops
          </label>
          <input id="hops" type="number" min={1} max={8} value={maxHops} onChange={(e) => setMaxHops(Math.max(1, Math.min(8, Number(e.target.value) || 1)))} className="input w-24 font-data" />
        </div>
        <button type="button" className="btn-primary" disabled={busy} onClick={() => void run(source, target || null, target ? null : "CASH_OUT")}>
          {busy ? <Spinner size={14} /> : <IconRoute size={16} />} Find paths
        </button>
        <button type="button" className="btn h-11" disabled={busy} onClick={originatorToCashout}>
          Originator → Cash-out
        </button>
      </div>
      {error ? (
        <div role="alert" className="mt-4 text-[15px] text-risk-high">
          {error}
        </div>
      ) : null}

      <div className="mt-6 border-t border-line pt-5">
        {busy && !res ? <Skeleton className="h-40" /> : null}
        {res && res.paths.length === 0 ? (
          <Empty title="No path within the hop limit">
            No time-consistent path from <span className="font-data">{shortId(res.source, 24)}</span> to{" "}
            {res.targets.length === 1 ? <span className="font-data">{shortId(res.targets[0]!, 24)}</span> : `${res.targets.length} cash-out accounts`} in{" "}
            {res.max_hops} hops. Try more hops or another destination.
          </Empty>
        ) : null}
        {res && res.paths.length > 0 ? (
          <>
            <div className="mb-3 flex items-baseline justify-between">
              <div className="caption">
                {res.total_found} path{res.total_found === 1 ? "" : "s"} found{res.truncated ? " (search capped)" : ""}, ranked by amount retained, then time
              </div>
            </div>
            <ul className="divide-y divide-line border-y border-line" role="listbox" aria-label="Paths">
              {res.paths.map((p, i) => (
                <li key={i} role="option" aria-selected={i === selected}>
                  <button
                    type="button"
                    onClick={() => setSelected(i)}
                    className={`grid w-full grid-cols-[28px_1fr_auto_auto_auto] items-center gap-x-4 max-sm:grid-cols-[28px_1fr_auto_auto] px-2 py-2.5 text-left text-[14.5px] ${i === selected ? "bg-surface2" : "hover:bg-surface2/50"}`}
                  >
                    <span className="font-data text-[13px] text-faint">#{i + 1}</span>
                    <span className="truncate font-data text-[13.5px]" title={p.accounts.join(" → ")}>
                      {shortId(p.accounts[0]!, 16)} → … → {shortId(p.accounts[p.accounts.length - 1]!, 16)}
                    </span>
                    <span className="font-data text-[13.5px]">{p.hop_count} hops</span>
                    <span className="font-data text-[13.5px] max-sm:hidden">{formatDuration(p.elapsed_secs)}</span>
                    <span className="font-data text-[13.5px] text-ink">{p.retained_pct.toFixed(1)}% kept</span>
                  </button>
                </li>
              ))}
            </ul>
            {path ? (
              <div className="mt-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="text-[15px]">
                    <span className="font-semibold">Path #{selected + 1}</span>{" "}
                    <span className="text-dim">
                      {formatInr(path.start_amount)} in → {formatInr(path.end_amount)} out, {path.hop_count} hops in {formatDuration(path.elapsed_secs)}
                    </span>
                  </div>
                  <button type="button" className="btn btn-sm" onClick={() => navigate(pageHref("explorer", { hl: path.accounts.join(","), ring: result.nodes.find((n) => n.id === path.accounts[0])?.ring_id }))}>
                    Show in Explorer
                  </button>
                </div>
                <HopChain key={path.accounts.join()} path={path} result={result} />
                <p className="mt-2 font-data text-[13px] text-dim">Retained % = hop amount ÷ first-hop amount (capped at 100). Δt = time since the previous hop.</p>
              </div>
            ) : null}
          </>
        ) : null}
        {!res && !busy ? (
          <div className="text-[15px] text-dim">
            Pick a source (or use “Trace from here” in Explorer), then find paths. “Originator → Cash-out” traces the top ring end to end.
          </div>
        ) : null}
      </div>
    </section>
  );
}

function TaintColumns({ flow }: { flow: TaintFlow }) {
  const byHop = useMemo(() => {
    const m = new Map<number, typeof flow.rows>();
    for (const r of flow.rows) m.set(r.hops_from_originator, [...(m.get(r.hops_from_originator) ?? []), r]);
    return [...m.entries()].sort((a, b) => a[0] - b[0]);
  }, [flow]);
  const peak = Math.max(...flow.columns.map((c) => c.taint), 1);
  const H = 170;
  return (
    <div className="flex items-end gap-3 overflow-x-auto pb-1" role="img" aria-label="Taint by hop distance from the originator">
      {byHop.map(([hop, rows]) => {
        const col = flow.columns.find((c) => c.hop === hop);
        const total = col?.taint ?? 0;
        return (
          <div key={hop} className="flex min-w-[76px] flex-1 flex-col items-stretch">
            <div className="mb-1 text-center font-data text-[13px] text-dim">{hop === 0 ? "seed" : formatInr(total)}</div>
            <div className="flex flex-col-reverse justify-start gap-px rounded-sm" style={{ height: H }}>
              {hop === 0 ? (
                <div className="flex flex-1 items-end">
                  <div className="w-full rounded-sm border border-dashed border-dim/60" style={{ height: 22 }} />
                </div>
              ) : (
                <div className="flex w-full flex-col-reverse transition-[height] duration-300" style={{ height: Math.max(4, (total / peak) * H) }}>
                  {rows.map((r) => (
                    <div
                      key={r.account_id}
                      className={`w-full border-t border-bg ${r.in_scope ? (r.risk_tier === "HIGH" ? "bg-risk-high/80" : r.risk_tier === "MEDIUM" ? "bg-risk-medium/80" : "bg-risk-low/80") : "bg-risk-low/50"}`}
                      style={{ height: `${total ? (r.inbound_taint / total) * 100 : 0}%` }}
                      title={`${r.account_id}: ${formatInr(r.inbound_taint)} (${(r.taint_share * 100).toFixed(0)}% of its inflow)`}
                    />
                  ))}
                </div>
              )}
            </div>
            <div className="mt-1.5 text-center font-data text-[13px]">
              hop {hop} <span className="text-dim">({rows.length})</span>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function RiskPropagation({ result }: { result: AnalysisResult }) {
  const route = useRoute();
  const initialRing = route.query.get("ring");
  const [ringId, setRingId] = useState<string>(initialRing && result.rings.some((r) => r.ring_id === initialRing) ? initialRing : "");
  const [decay, setDecay] = useState(0.5);
  const [maxHops, setMaxHops] = useState(4);
  const [flow, setFlow] = useState<TaintFlow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    setBusy(true);
    const id = window.setTimeout(() => {
      withSession((sid) => api.propagation(sid, { ring_id: ringId || null, decay, max_hops: maxHops }))
        .then((f) => {
          if (!live) return;
          setFlow(f);
          setError(null);
        })
        .catch((e) => live && setError(toErrorInfo(e).title))
        .finally(() => live && setBusy(false));
    }, 120);
    return () => {
      live = false;
      window.clearTimeout(id);
    };
  }, [ringId, decay, maxHops, result.session_id, result]);

  const kpi = result.summary.total_tainted_volume;

  return (
    <section aria-labelledby="prop-h" className="min-w-0">
      <CapabilityTag>Risk propagation</CapabilityTag>
      <h2 id="prop-h" className="mt-1 text-[26px] font-semibold">
        Risk propagation
      </h2>
      <p className="mt-1 text-[15px] text-dim">How taint spreads from the originators, hop by hop, and how much each account's score moved.</p>

      <div className="mt-5 flex flex-wrap items-end gap-4">
        <div>
          <label htmlFor="scope" className="label">
            Scope
          </label>
          <select id="scope" className="select h-10" value={ringId} onChange={(e) => setRingId(e.target.value)}>
            <option value="">All flagged accounts</option>
            {result.rings.map((r) => (
              <option key={r.ring_id} value={r.ring_id}>
                {r.label} · {patternLabel(r.pattern_type)}
              </option>
            ))}
          </select>
        </div>
        <div className="w-48">
          <label htmlFor="decay" className="label">
            Decay per hop <span className="font-data font-normal text-dim">{decay.toFixed(2)}</span>
          </label>
          <input id="decay" type="range" min={0.1} max={1} step={0.05} value={decay} onChange={(e) => setDecay(Number(e.target.value))} className="w-full accent-[rgb(var(--accent))]" />
        </div>
        <div>
          <label htmlFor="phops" className="label">
            Max hops
          </label>
          <input id="phops" type="number" min={1} max={8} value={maxHops} onChange={(e) => setMaxHops(Math.max(1, Math.min(8, Number(e.target.value) || 1)))} className="input h-10 w-20 font-data" />
        </div>
        {busy ? <Spinner /> : null}
      </div>
      {error ? <div className="mt-3 text-[15px] text-risk-high">{error}</div> : null}

      {flow ? (
        <>
          <div className="mt-6 grid grid-cols-2 divide-x divide-line border-y border-line">
            <div className="py-3 pr-4">
              <div className="text-[13.5px] text-dim">Tainted volume (KPI definition)</div>
              <div className="text-[22px] font-semibold tabular">{formatInr(flow.kpi_tainted_volume)}</div>
              <div className="font-data text-[13px] text-faint">
                flagged → flagged transfers{ringId ? " inside this ring" : ""}
                {!ringId ? (Math.abs(flow.kpi_tainted_volume - kpi) < 1 ? " · equals Command Center ✓" : ` · Command Center shows ${formatInr(kpi)}`) : ""}
              </div>
            </div>
            <div className="py-3 pl-4">
              <div className="text-[13.5px] text-dim">Decayed taint reaching accounts</div>
              <div className="text-[22px] font-semibold tabular">{formatInr(flow.total_decayed_taint)}</div>
              <div className="font-data text-[13px] text-faint">different definition: flow model below, decay {flow.decay}</div>
            </div>
          </div>
          <div className="mt-5">
            <div className="caption mb-2">
              Taint flow from {flow.seeds.length} seed{flow.seeds.length === 1 ? "" : "s"} ({flow.seed_rule}), accounts per hop in brackets
            </div>
            <TaintColumns flow={flow} />
          </div>
          <div className="mt-6 max-h-[420px] overflow-auto rounded-md border border-line">
            <table className="w-full whitespace-nowrap text-[14px]">
              <thead className="sticky top-0 bg-surface">
                <tr>
                  <th className="th">Account</th>
                  <th className="th text-right">Base</th>
                  <th className="th text-right">Prop.</th>
                  <th className="th text-right">Δ</th>
                  <th className="th text-right">Inbound taint</th>
                  <th className="th text-right">Hops</th>
                </tr>
              </thead>
              <tbody>
                {flow.rows.map((r) => (
                  <tr key={r.account_id} className="cursor-pointer hover:bg-surface2/60" onClick={() => navigate(pageHref("explorer", { account: r.account_id }))}>
                    <td className="td">
                      <span className="flex items-center gap-2">
                        <RoleShape role={r.role} className="text-dim" />
                        <AccountId id={r.account_id} max={20} className={`text-[13.5px] ${r.in_scope ? "" : "text-dim"}`} />
                        {r.risk_tier !== "LOW" ? <RiskBadge tier={r.risk_tier} compact score={r.propagated_score} /> : null}
                      </span>
                    </td>
                    <td className="td text-right font-data tabular text-dim">{formatScore(r.base_score)}</td>
                    <td className="td text-right font-data tabular">{formatScore(r.propagated_score)}</td>
                    <td className={`td text-right font-data tabular ${r.delta > 0.5 ? "text-risk-high" : "text-dim"}`}>{r.delta > 0 ? `+${r.delta.toFixed(1)}` : r.delta.toFixed(1)}</td>
                    <td className="td text-right font-data tabular">{r.hops_from_originator === 0 ? "seed" : formatInr(r.inbound_taint)}</td>
                    <td className="td text-right font-data tabular">{r.hops_from_originator}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="mt-1 font-data text-[13px] text-faint">
            {formatCount(flow.total_rows)} accounts reached{flow.total_rows > flow.rows.length ? `, first ${flow.rows.length} shown` : ""}. Dimmed ids are outside the scope
          </div>
          <div className="mt-4 border-y border-line">
            <Disclosure summary="How it's computed">
              <div className="space-y-3">
                <div>
                  <div className="font-medium text-ink">Score propagation (the model)</div>
                  <code className="mt-1 block overflow-x-auto rounded bg-surface2 px-3 py-2 font-mono text-[13px] text-ink">
                    propagated(v) = max over seeds s of score(s) × {flow.score_propagation.decay}^d(s,v), d ≤ {flow.score_propagation.max_hops}
                    <br />
                    final(v) = min(100, base(v) + {flow.score_propagation.weight} × propagated(v))
                  </code>
                  <div className="mt-1">Seeds are accounts with base ≥ {flow.score_propagation.seed_threshold} (the risk cutoff). The Base and Prop. columns come from this.</div>
                </div>
                <div>
                  <div className="font-medium text-ink">Taint flow (the columns)</div>
                  <code className="mt-1 block overflow-x-auto rounded bg-surface2 px-3 py-2 font-mono text-[13px] text-ink">
                    taint_in(v) = Σ amount(u→v) × share(u) × {flow.decay}, share(seed) = 1
                    <br />
                    share(v) = min(1, taint_in(v) ÷ total_in(v))
                  </code>
                  <div className="mt-1">
                    Breadth-first from the seeds ({flow.seed_rule}), shortest hop distance, up to {flow.max_hops} hops. This is money-weighted and is not the KPI tainted volume, which sums transfers between two flagged accounts.
                  </div>
                </div>
              </div>
            </Disclosure>
          </div>
        </>
      ) : !error ? (
        <Skeleton className="mt-6 h-64" />
      ) : null}
    </section>
  );
}

export default function TraceTaint() {
  const result = useStore((s) => s.result)!;
  useEffect(() => {
    document.title = "Trace & Taint · MuleTrace AI";
  }, []);
  return (
    <div className="mx-auto max-w-[1600px] px-4 sm:px-6 lg:px-10 pb-20 pt-10">
      <Title>Trace money hop by hop</Title>
      <p className="mt-4 max-w-2xl text-[16px] text-dim">
        Follow money from an originator to its cash-out, and see how risk and taint decay as they spread through the network.
      </p>
      <div className="mt-10 grid gap-x-16 gap-y-14 xl:grid-cols-2">
        <PathTracer result={result} />
        <RiskPropagation result={result} />
      </div>
    </div>
  );
}
