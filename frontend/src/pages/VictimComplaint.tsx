/** Victim Complaint: follow one reported transfer forward and list the accounts to hold first. */
import { useEffect, useMemo, useState } from "react";

import { navigate, pageHref, patchQuery, useRoute } from "../app/router";
import { MAX_FREEZE, setFreezeSet, toErrorInfo, useStore, withSession } from "../app/store";
import { HopChain } from "../components/HopChain";
import { IconSnow } from "../components/icons";
import { AccountId, Disclosure, Empty, RiskBadge, RoleShape, ROLE_LABEL, Segmented, Skeleton, Title } from "../components/ui";
import { DEFAULT_DELAY, REPORT_DELAYS, logX, mainPath, paymentsIntoRings, searchTransfers } from "../lib/complaint";
import { formatDuration, formatInr, formatUtc, shortId } from "../lib/format";
import { api } from "../services/apiClient";
import type { AnalysisResult, ComplaintHolder, ComplaintPoint, ComplaintTrace, Edge } from "../types/api";

const SHOWN = 9;

type Group = ComplaintHolder["group"];
const GROUPS: { id: Group; label: string; note: string; bar: string; fill: string }[] = [
  { id: "within_reach", label: "Can still be frozen", note: "in flagged accounts, before a cash-out", bar: "bg-risk-choke", fill: "rgb(var(--risk-choke))" },
  { id: "cash_out", label: "At a cash-out account", note: "may already be withdrawn", bar: "bg-risk-high", fill: "rgb(var(--risk-high))" },
  { id: "unflagged", label: "With accounts not flagged", note: "may be innocent, check first", bar: "bg-risk-low", fill: "rgb(var(--risk-low))" },
  { id: "returned", label: "Back with the sender", note: "", bar: "bg-risk-fp", fill: "rgb(var(--risk-fp))" },
];

function Picker({ result, selected }: { result: AnalysisResult; selected: string | null }) {
  const [text, setText] = useState("");
  const [all, setAll] = useState(false);
  const likely = useMemo(() => paymentsIntoRings(result), [result]);
  const ringOf = useMemo(() => new Map(result.nodes.map((n) => [n.id, n.ring_id])), [result]);
  const labels = useMemo(() => new Map(result.rings.map((r) => [r.ring_id, r.label])), [result]);
  const found = useMemo(() => searchTransfers(result, text), [result, text]);
  const list: Edge[] = text.trim() ? found : likely;
  const shown = all ? list.slice(0, 200) : list.slice(0, SHOWN);

  return (
    <section aria-labelledby="pick-h" className="min-w-0">
      <h2 id="pick-h" className="text-[22px] font-semibold">
        Reported transfer
      </h2>
      <div className="mt-4">
        <label htmlFor="complaint-q" className="label">
          Transaction ID, victim or payee
        </label>
        <input
          id="complaint-q"
          className="input"
          value={text}
          placeholder="TXN… or name@bank"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setText(e.target.value);
            setAll(false);
          }}
        />
      </div>
      <p className="mt-4 text-[14px] text-dim">
        {text.trim()
          ? `${found.length} matching transfer${found.length === 1 ? "" : "s"}`
          : likely.length
            ? "Or start from a likely victim. These payments went into a ring from accounts that are not flagged, largest first."
            : "In this dataset no account outside a ring paid into one. Search for any transfer to follow it."}
      </p>
      {shown.length ? (
        <ul className="mt-3 divide-y divide-line border-y border-line" aria-label="Transfers to trace">
          {shown.map((e) => {
            const ring = ringOf.get(e.target);
            return (
              <li key={e.id}>
                <button
                  type="button"
                  aria-pressed={e.id === selected}
                  onClick={() => patchQuery({ tx: e.id }, { replace: false })}
                  className={`grid w-full grid-cols-[minmax(0,1fr)_auto] gap-x-3 px-3 py-2.5 text-left ${e.id === selected ? "bg-surface2" : "hover:bg-surface2/50"}`}
                >
                  <span className="truncate text-[15px] font-medium" title={e.source}>
                    {e.source}
                  </span>
                  <span className="text-[15px] font-semibold tabular">{formatInr(e.amount)}</span>
                  <span className="truncate text-[13.5px] text-dim" title={e.target}>
                    to {shortId(e.target, 24)}
                    {ring ? `, ${labels.get(ring) ?? ring}` : ""}
                  </span>
                  <span className="text-[13.5px] text-dim tabular">{formatUtc(e.epoch).slice(5, 16)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}
      {list.length > SHOWN && !all ? (
        <button type="button" className="btn-ghost mt-2 px-3" onClick={() => setAll(true)}>
          Show {list.length > 200 ? "the first 200" : `all ${list.length}`}
        </button>
      ) : null}
    </section>
  );
}

/** Where the money is over time: a stacked step chart on a log time axis, with the report marked. */
function MoneyClock({ trace }: { trace: ComplaintTrace }) {
  const W = 760;
  const H = 190;
  const reportSecs = trace.report_epoch - trace.epoch;
  const last = trace.timeline[trace.timeline.length - 1]!.secs_after;
  const end = Math.max(last * 1.6, 86_400);
  const x = (s: number) => logX(s, end) * W;
  const areas = useMemo(() => {
    const total = trace.amount || 1;
    return GROUPS.map((g, gi) => {
      const below = (p: ComplaintPoint) => GROUPS.slice(0, gi).reduce((s, b) => s + p[b.id], 0) / total;
      const steps = trace.timeline.map((p, i) => ({
        x0: x(p.secs_after),
        x1: i + 1 < trace.timeline.length ? x(trace.timeline[i + 1]!.secs_after) : W,
        lo: H - below(p) * H,
        hi: H - Math.min(1, below(p) + p[g.id] / total) * H,
      }));
      const top = steps.map((s) => `L${s.x0} ${s.hi}L${s.x1} ${s.hi}`).join("");
      const bottom = [...steps].reverse().map((s) => `L${s.x1} ${s.lo}L${s.x0} ${s.lo}`).join("");
      return { g, used: trace.timeline.some((p) => p[g.id] > 0), d: `M0 ${steps[0]!.lo}${top}${bottom}Z` };
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trace.timeline]);
  const ticks = [60, 300, 900, 3600, 21_600, 86_400, 604_800].filter((t) => t <= end);
  const mark = logX(reportSecs, end) * 100;
  return (
    <figure>
      <figcaption className="text-[15px] text-dim">Where the money is, by time since the transfer</figcaption>
      <div className="relative mt-7">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          preserveAspectRatio="none"
          className="block h-[170px] w-full rounded-sm"
          role="img"
          aria-label={`Share of the money that can still be frozen over time. ${trace.half_gone_after_secs === null ? "" : `More than half is out of reach ${formatDuration(trace.half_gone_after_secs)} after the transfer.`}`}
        >
          {areas.filter((a) => a.used).map((a) => (
            <path key={a.g.id} d={a.d} fill={a.g.fill} />
          ))}
        </svg>
        <div className="pointer-events-none absolute inset-y-0 w-0.5 bg-ink outline outline-2 outline-bg" style={{ left: `calc(${mark}% - 1px)` }} />
        <div
          className="absolute -top-6 whitespace-nowrap text-[13px] font-semibold"
          style={mark > 80 ? { right: `${100 - mark}%` } : mark < 8 ? { left: 0 } : { left: `${mark}%`, transform: "translateX(-50%)" }}
        >
          Reported
        </div>
      </div>
      <div className="relative mt-1.5 h-5 text-[13px] text-dim" aria-hidden="true">
        {ticks.map((t, i) => (
          <span
            key={t}
            className={`absolute whitespace-nowrap ${i % 2 ? "max-sm:hidden" : ""}`}
            style={{ left: `${logX(t, end) * 100}%`, transform: i === 0 ? undefined : logX(t, end) > 0.95 ? "translateX(-100%)" : "translateX(-50%)" }}
          >
            {t === 86_400 ? "1 d" : formatDuration(t)}
          </span>
        ))}
      </div>
    </figure>
  );
}

function headline(trace: ComplaintTrace): string {
  const share = trace.amount ? trace.within_reach / trace.amount : 0;
  if (share > 0.995) return `All ${formatInr(trace.amount)} can still be frozen`;
  if (trace.within_reach < 1) return `None of the ${formatInr(trace.amount)} is still in a flagged account before cash-out`;
  return `${formatInr(trace.within_reach)} of ${formatInr(trace.amount)} can still be frozen`;
}

function Position({ trace, delay }: { trace: ComplaintTrace; delay: string }) {
  const gone = trace.half_gone_after_secs;
  return (
    <section aria-labelledby="where-h" className="min-w-0">
      <h2 id="where-h" className="text-[30px] font-semibold leading-tight" aria-live="polite">
        {headline(trace)}
      </h2>
      <p className="mt-2 max-w-2xl text-[16px] text-dim">
        <span className="text-ink">{trace.victim_id}</span> paid <span className="text-ink">{trace.first_account_id}</span> on {formatUtc(trace.epoch)} by {trace.channel}.
        {gone !== null ? ` More than half of it was first out of reach after ${formatDuration(gone)}.` : ""}
      </p>
      <div className="mt-5">
        <div className="label" id="delay-l">
          Reported after
        </div>
        <div className="max-w-full overflow-x-auto pb-1">
          <div className="w-max whitespace-nowrap">
            <Segmented label="Reported after" options={REPORT_DELAYS} value={delay} onChange={(id) => patchQuery({ after: id === DEFAULT_DELAY ? null : id })} />
          </div>
        </div>
        {trace.beyond_data ? <p className="mt-1 text-[14px] text-dim">The data ends before this moment, so this is the last known position.</p> : null}
      </div>
      <dl className="mt-6 flex flex-wrap gap-x-10 gap-y-4">
        {GROUPS.filter((g) => g.id !== "returned" || trace.returned > 0).map((g) => (
          <div key={g.id} data-group={g.id}>
            <dt className="flex items-center gap-2 text-[14px] text-dim">
              <span className={`h-3 w-3 rounded-sm ${g.bar}`} aria-hidden="true" />
              {g.label}
            </dt>
            <dd className="text-[26px] font-semibold tabular">{formatInr(trace[g.id])}</dd>
            {g.note ? <dd className="text-[13.5px] text-dim">{g.note}</dd> : null}
          </div>
        ))}
      </dl>
      <div className="mt-6">
        <MoneyClock trace={trace} />
      </div>
    </section>
  );
}

function nextMove(h: ComplaintHolder): string {
  if (h.leaves_after_secs === null) return h.group === "cash_out" ? "unknown, no withdrawal data" : "stays to the end of the data";
  return `leaves ${formatDuration(h.leaves_after_secs)} later`;
}

function HoldList({ trace, result }: { trace: ComplaintTrace; result: AnalysisResult }) {
  const holders = trace.holders.filter((h) => h.group !== "returned");
  const flagged = holders.filter((h) => h.group !== "unflagged");
  const check = holders.filter((h) => h.group === "unflagged");
  // The simulator shows one ring at a time: the ring holding most of the money, else the first one paid.
  const ringId = flagged.find((h) => h.ring_id)?.ring_id ?? trace.ring_id;
  const top = flagged.slice(0, MAX_FREEZE);
  const path = useMemo(() => mainPath(trace), [trace]);
  const rows = (list: ComplaintHolder[], ranked: boolean) =>
    list.map((h, i) => (
      <tr key={h.account_id} className="cursor-pointer hover:bg-surface2/60" onClick={() => navigate(pageHref("explorer", { account: h.account_id, ring: h.ring_id }))}>
        <td className="td w-10 text-[18px] font-semibold tabular">{ranked ? i + 1 : ""}</td>
        <td className="td">
          <button type="button" className="flex items-center gap-2 text-left">
            <RoleShape role={h.role} className="text-dim" />
            <AccountId id={h.account_id} max={30} className="text-[15px]" />
          </button>
          <span className="text-[13.5px] text-dim">
            {ROLE_LABEL[h.role]}, hop {h.hop}
          </span>
        </td>
        <td className="td">
          <RiskBadge tier={h.risk_tier} score={h.risk_score} />
        </td>
        <td className="td text-right text-[16px] font-semibold tabular">{formatInr(h.held)}</td>
        <td className="td text-right tabular">{ranked ? `${h.cumulative_pct.toFixed(0)}%` : ""}</td>
        <td className="td text-dim">{nextMove(h)}</td>
      </tr>
    ));
  return (
    <section aria-labelledby="hold-h">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h2 id="hold-h" className="text-[26px] font-semibold">
            Freeze these first
          </h2>
          <p className="mt-1 max-w-2xl text-[15px] text-dim">Ranked by how much of this victim's money each account holds. Hold that amount, not the whole account.</p>
        </div>
        <div className="flex flex-wrap gap-3">
          <button type="button" className="btn" onClick={() => navigate(pageHref("explorer", { hl: path.accounts.join(","), ring: ringId }))}>
            Show in Explorer
          </button>
          <button
            type="button"
            className="btn-primary h-10"
            disabled={!top.length || !ringId}
            title={ringId ? undefined : "The simulator needs a ring, and none of these accounts is in one"}
            onClick={() => {
              setFreezeSet(top.map((h) => h.account_id));
              navigate(pageHref("respond", { ring: ringId }));
            }}
          >
            <IconSnow size={15} /> Test in the freeze simulator
          </button>
        </div>
      </div>
      <div className="mt-5 rounded-md bg-surface px-4 pt-4">
        <HopChain key={path.accounts.join()} path={path} result={result} />
      </div>
      <div className="mt-5 overflow-x-auto">
        <table className="w-full min-w-[720px] text-[15px]">
          <thead>
            <tr>
              <th className="th">#</th>
              <th className="th">Account</th>
              <th className="th">Risk</th>
              <th className="th text-right">Amount to hold</th>
              <th className="th text-right">Running total</th>
              <th className="th">What happened next</th>
            </tr>
          </thead>
          <tbody>
            {flagged.length ? (
              rows(flagged, true)
            ) : (
              <tr>
                <td className="td text-dim" colSpan={6}>
                  No flagged account holds this money.
                </td>
              </tr>
            )}
            {check.length ? (
              <>
                <tr>
                  <td colSpan={6} className="px-3 pb-2 pt-5 text-[15px] font-semibold">
                    Check before any hold: not flagged
                  </td>
                </tr>
                {rows(check.slice(0, 10), false)}
              </>
            ) : null}
          </tbody>
        </table>
      </div>
      {check.length > 10 ? <p className="mt-2 text-[14px] text-dim">And {check.length - 10} more accounts that are not flagged, with smaller amounts.</p> : null}
    </section>
  );
}

function OthersWhoPaid({ trace, result }: { trace: ComplaintTrace; result: AnalysisResult }) {
  const ring = result.rings.find((r) => r.ring_id === trace.ring_id);
  const others = useMemo(
    () => (ring ? paymentsIntoRings(result, ring.ring_id).filter((e) => e.source !== trace.victim_id) : []),
    [ring, result, trace.victim_id],
  );
  if (!ring || !others.length) return null;
  const people = new Set(others.map((e) => e.source)).size;
  return (
    <section aria-labelledby="others-h" className="rounded-md bg-surface p-6">
      <h2 id="others-h" className="text-[22px] font-semibold">
        {people} other {people === 1 ? "account" : "accounts"} outside the ring also paid {ring.label}
      </h2>
      <p className="mt-1 max-w-2xl text-[15px] text-dim">
        They sent {formatInr(others.reduce((s, e) => s + e.amount, 0))} in total and are not flagged. Some may be victims who have not complained yet, so contact them.
      </p>
    </section>
  );
}

export default function VictimComplaint() {
  const result = useStore((s) => s.result)!;
  const route = useRoute();
  const tx = route.query.get("tx");
  const delay = REPORT_DELAYS.find((d) => d.id === route.query.get("after")) ?? REPORT_DELAYS.find((d) => d.id === DEFAULT_DELAY)!;
  const [trace, setTrace] = useState<ComplaintTrace | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    document.title = "Victim Complaint · MuleTrace AI";
  }, []);

  useEffect(() => {
    setError(null);
    if (!tx) {
      setTrace(null);
      return;
    }
    let live = true;
    withSession((sid) => api.complaint(sid, { transaction_id: tx, reported_after_mins: delay.mins }))
      .then((t) => live && setTrace(t))
      .catch((e) => {
        if (!live) return;
        setTrace(null);
        setError(toErrorInfo(e).title);
      });
    return () => {
      live = false;
    };
  }, [tx, delay.mins, result]);

  // While another transfer loads, do not show the previous one's answer under it.
  const current = trace && trace.transaction_id === tx ? trace : null;

  return (
    <div className="mx-auto max-w-[1400px] px-4 pb-20 pt-10 sm:px-6 lg:px-10">
      <Title>Start from a victim's complaint</Title>
      <p className="mt-4 max-w-2xl text-[16px] text-dim">Pick the transfer a victim reported. MuleTrace follows that money forward, shows how much can still be frozen, and lists which accounts to freeze first.</p>
      <div className="mt-10 grid gap-x-14 gap-y-12 xl:grid-cols-[360px_minmax(0,1fr)]">
        <Picker result={result} selected={tx} />
        {current ? (
          <Position trace={current} delay={delay.id} />
        ) : error ? (
          <div role="alert" className="text-[15px] text-risk-high">
            {error}
          </div>
        ) : tx ? (
          <Skeleton className="h-[420px]" />
        ) : (
          <div>
            <Empty title="No complaint chosen yet">Pick a transfer from the list, or search for its transaction ID.</Empty>
          </div>
        )}
      </div>
      {current ? (
        <div className="mt-14 space-y-12">
          <HoldList trace={current} result={result} />
          <OthersWhoPaid trace={current} result={result} />
          <div className="border-y border-line">
            <Disclosure summary="How it's computed">
              <ul className="max-w-3xl list-disc space-y-2 pl-5">
                <li>Stolen money is assumed to leave first: each payment from an account that holds it carries the victim's money until none is left. This is the worst case for the victim, and the parts always add up to the reported amount.</li>
                <li>The position uses only transfers made before the report. “What happened next” and the chart after the marker are hindsight. So are the flags and roles, which come from the full dataset.</li>
                <li>The data has no cash withdrawals. Money at a cash-out account counts as at risk, even if it is still there.</li>
                <li>Each complaint is traced alone. Two complaints can point to the same money, so do not add their amounts together.</li>
              </ul>
            </Disclosure>
          </div>
        </div>
      ) : null}
    </div>
  );
}
