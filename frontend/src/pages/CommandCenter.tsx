/** Command Center: headline metric, KPIs, alerts feed, rings / accounts tables and the loop panel. */
import { Fragment, useEffect, useMemo, useState } from "react";

import { Link, navigate, pageHref, patchQuery, useRoute } from "../app/router";
import { CASE_STATUSES, caseKey, setCase, sourceLabel, useStore, type CaseStatus } from "../app/store";
import { IconBolt, IconCaret, IconDevice, IconLoop, IconSearch } from "../components/icons";
import { RingSketch } from "../components/RingSketch";
import { SequenceStrip, bucketEdges, type Bar } from "../components/SequenceStrip";
import {
  AccountId,
  Callout,
  CapabilityTag,
  ChokeMark,
  Delta,
  RiskBadge,
  RoleChip,
  RoleShape,
  Tabs,
  Title,
} from "../components/ui";
import { formatCount, formatDuration, formatInr, formatMs, formatScore, formatUtc, patternLabel, shortId } from "../lib/format";
import { buildAlerts, deviceCounts, loopDetails, pairIndex, ringMembers, whyFlagged, type AlertItem } from "../lib/insights";
import { ringShape } from "../lib/patterns";
import type { AccountNode, AnalysisResult } from "../types/api";

type SortKey = "risk" | "base" | "id" | "role" | "ring";

function KpiStrip({ result }: { result: AnalysisResult }) {
  const prev = useStore((s) => s.previous);
  const s = result.summary;
  const items = [
    { label: "Flagged accounts", value: formatCount(s.flagged_accounts), sub: `of ${formatCount(s.total_accounts)} accounts`, d: prev ? <Delta before={prev.flagged_accounts} after={s.flagged_accounts} /> : null },
    { label: "Fraud rings", value: String(s.detected_rings), sub: "Louvain on flagged subgraph", d: prev ? <Delta before={prev.detected_rings} after={s.detected_rings} /> : null },
    { label: "Circular loops", value: String(s.detected_cycles), sub: "all members flagged", d: prev ? <Delta before={prev.detected_cycles} after={s.detected_cycles} /> : null },
    {
      label: "Tainted volume",
      value: formatInr(s.total_tainted_volume),
      sub: "flagged → flagged transfers",
      d:
        prev && prev.total_tainted_volume !== s.total_tainted_volume ? (
          <span className="font-data text-[13px] text-dim" title={`Previous: ${formatInr(prev.total_tainted_volume)}`}>
            was {formatInr(prev.total_tainted_volume)}
          </span>
        ) : null,
    },
  ];
  return (
    <div className="grid grid-cols-2 gap-x-8 gap-y-6 lg:grid-cols-4">
      {items.map((k) => (
        <div key={k.label} data-kpi={k.label}>
          <div className="text-[15px] text-dim">{k.label}</div>
          <div className="flex flex-wrap items-baseline gap-x-2">
            {/* Keyed by value: the figure flashes when a recalculation changes it. */}
            <span key={k.value} className={`tabular text-[34px] font-semibold leading-tight ${prev ? "changed" : ""}`} data-kpi-value>
              {k.value}
            </span>
            {k.d}
          </div>
          <div className="text-[14px] text-dim">{k.sub}</div>
        </div>
      ))}
    </div>
  );
}

/** Every detected ring, drawn from its own transfers. Wider rings get more room. */
function RingWall({ result }: { result: AnalysisResult }) {
  const rings = useMemo(
    () => [...result.rings].sort((a, b) => b.avg_risk_score - a.avg_risk_score).map((ring) => ({ ring, shape: ringShape(result, ring) })),
    [result],
  );
  if (!rings.length) return null;
  const single = rings.length === 1;
  return (
    <ul className={`grid gap-4 ${single ? "" : "md:grid-cols-2 xl:grid-cols-3"}`} aria-label="Detected rings">
      {rings.map(({ ring, shape }) => (
        <li key={ring.ring_id}>
          <Link
            to={pageHref("explorer", { ring: ring.ring_id })}
            className={`sketch-host group flex h-full rounded-md bg-surface p-5 transition-colors hover:bg-surface2 ${single ? "flex-col gap-x-8 gap-y-4 md:flex-row md:items-center" : "flex-col gap-4"}`}
          >
            <RingSketch
              shape={shape}
              width={single ? 760 : 380}
              height={single ? 240 : 210}
              r={single ? 7 : 5}
              draw
              className={single ? "w-full min-w-0 md:flex-1" : "w-full"}
            />
            <span className={single ? "shrink-0 md:w-[240px]" : ""}>
              <span className="flex items-baseline justify-between gap-3">
                <span className="text-[24px] font-semibold">{ring.label}</span>
                <span className="text-[15px] font-medium text-accent underline-offset-4 group-hover:underline">Open in explorer</span>
              </span>
              <span className="mt-0.5 block text-[16px] text-dim">
                {patternLabel(ring.pattern_type)}. {ring.account_ids.length} accounts moved {formatInr(ring.total_volume)}.
              </span>
            </span>
          </Link>
        </li>
      ))}
    </ul>
  );
}

const ALERT_ICON = { loop: IconLoop, burst: IconBolt, device: IconDevice } as const;

function AlertsFeed({ alerts }: { alerts: AlertItem[] }) {
  const [all, setAll] = useState(false);
  const shown = all ? alerts : alerts.slice(0, 7);
  return (
    <section aria-labelledby="alerts-h">
      <div className="mb-3 flex items-baseline justify-between">
        <h2 id="alerts-h" className="text-[18px] font-semibold">
          Alerts
        </h2>
        <span className="font-data text-[13px] text-dim">{alerts.length} events, newest first</span>
      </div>
      {alerts.length === 0 ? <div className="text-[15px] text-dim">No loop, burst or shared-device events at these thresholds.</div> : null}
      <ul className="divide-y divide-line border-y border-line">
        {shown.map((a) => {
          const Icon = ALERT_ICON[a.kind];
          return (
            <li key={a.id}>
              <button
                type="button"
                className="grid w-full grid-cols-[20px_1fr] gap-3 px-1 py-3 text-left hover:bg-surface2/60"
                onClick={() =>
                  navigate(
                    pageHref("explorer", {
                      ring: a.ringId,
                      account: a.accountId,
                      hl: a.accountId ? null : a.highlight.join(","),
                      loop: a.closed ? 1 : null,
                    }),
                  )
                }
              >
                <Icon size={17} className={a.kind === "device" ? "mt-0.5 text-risk-device" : a.kind === "loop" ? "mt-0.5 text-risk-high" : "mt-0.5 text-risk-medium"} />
                <span className="min-w-0">
                  <span className="flex items-baseline justify-between gap-2">
                    <span className="text-[15px] font-medium">{a.title}</span>
                    <span className="shrink-0 font-data text-[13px] text-faint">{formatUtc(a.epoch)}</span>
                  </span>
                  <span className="block truncate font-data text-[13px] text-dim">{a.detail}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {alerts.length > 7 ? (
        <button type="button" className="btn-ghost mt-2 h-8" onClick={() => setAll((x) => !x)}>
          {all ? "Show fewer" : `Show all ${alerts.length}`}
        </button>
      ) : null}
    </section>
  );
}

function RingsTable({ result }: { result: AnalysisResult }) {
  const source = useStore((s) => s.source);
  const cases = useStore((s) => s.cases);
  const [open, setOpen] = useState<string | null>(null);
  if (!result.rings.length) return <div className="py-8 text-dim">No fraud rings at these thresholds.</div>;
  return (
    <div className="overflow-x-auto">
    <table className="w-full whitespace-nowrap text-[15px]">
      <thead>
        <tr>
          <th className="th w-8 pl-0" />
          <th className="th">Ring</th>
          <th className="th">Typology</th>
          <th className="th text-right">Members</th>
          <th className="th text-right">Volume</th>
          <th className="th text-right">Avg risk</th>
          <th className="th text-right">Loops</th>
          <th className="th">Case status</th>
          <th className="th" />
        </tr>
      </thead>
      <tbody>
        {[...result.rings]
          .sort((a, b) => b.avg_risk_score - a.avg_risk_score)
          .map((r) => {
            const key = caseKey(source, r.ring_id);
            const status = cases[key]?.status ?? "NEW";
            const isOpen = open === r.ring_id;
            return (
              <Fragment key={r.ring_id}>
                <tr className="hover:bg-surface2/50">
                  <td className="td pl-0">
                    <button
                      type="button"
                      className="grid h-7 w-7 place-items-center rounded text-dim hover:bg-surface2 hover:text-ink"
                      aria-expanded={isOpen}
                      aria-label={`${isOpen ? "Hide" : "Show"} members of ${r.label}`}
                      onClick={() => setOpen(isOpen ? null : r.ring_id)}
                    >
                      <IconCaret open={isOpen} />
                    </button>
                  </td>
                  <td className="td font-semibold">{r.label}</td>
                  <td className="td text-dim">{patternLabel(r.pattern_type)}</td>
                  <td className="td text-right font-data tabular">{r.account_ids.length}</td>
                  <td className="td text-right font-data tabular">{formatInr(r.total_volume)}</td>
                  <td className="td text-right">
                    <RiskBadge tier={r.avg_risk_score >= result.summary.thresholds.risk_threshold ? "HIGH" : r.avg_risk_score >= 40 ? "MEDIUM" : "LOW"} score={r.avg_risk_score} />
                  </td>
                  <td className="td text-right font-data tabular">{r.cycle_paths.length}</td>
                  <td className="td">
                    <select
                      className="select h-8 text-[14px]"
                      aria-label={`Case status for ${r.label}`}
                      value={status}
                      onChange={(e) => setCase(key, { status: e.target.value as CaseStatus })}
                    >
                      {CASE_STATUSES.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.label}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="td text-right">
                    <button type="button" className="btn btn-sm" onClick={() => navigate(pageHref("explorer", { ring: r.ring_id }))}>
                      Explore
                    </button>
                  </td>
                </tr>
                {isOpen ? (
                  <tr>
                    <td />
                    <td colSpan={8} className="border-b border-line pb-4 pt-1">
                      <ul className="grid grid-cols-1 gap-x-8 gap-y-1.5 md:grid-cols-2 xl:grid-cols-3">
                        {ringMembers(result, r).map((n) => (
                          <li key={n.id} className="flex items-center justify-between gap-3 py-0.5">
                            <button type="button" className="flex min-w-0 items-center gap-2 hover:underline" onClick={() => navigate(pageHref("explorer", { ring: r.ring_id, account: n.id }))}>
                              <RoleShape role={n.role} className="shrink-0 text-dim" />
                              <AccountId id={n.id} max={26} />
                            </button>
                            <span className="flex shrink-0 items-center gap-2">
                              <span className="text-[13px] text-dim">{n.role.replace("_", "-").toLowerCase()}</span>
                              {n.is_choke_point ? <ChokeMark withText={false} /> : null}
                              <RiskBadge tier={n.risk_tier} score={n.risk_score} compact />
                            </span>
                          </li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
      </tbody>
    </table>
    </div>
  );
}

function AccountsTable({ result }: { result: AnalysisResult }) {
  const route = useRoute();
  const [q, setQ] = useState(route.query.get("q") ?? "");
  const [showAll, setShowAll] = useState(false);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "risk", dir: -1 });
  const ctx = useMemo(
    () => ({
      loops: loopDetails(result),
      devices: deviceCounts(result),
      dwellThreshold: result.summary.thresholds.dwell_threshold_mins,
      passThreshold: result.summary.thresholds.pass_through_threshold,
    }),
    [result],
  );
  const ringLabel = useMemo(() => new Map(result.rings.map((r) => [r.ring_id, r.label])), [result]);
  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const list = result.nodes.filter((n) => (showAll || n.risk_tier !== "LOW") && (!needle || n.id.toLowerCase().includes(needle)));
    const val = (n: AccountNode): number | string => {
      switch (sort.key) {
        case "risk":
          return n.risk_score;
        case "base":
          return n.base_score;
        case "id":
          return n.id;
        case "role":
          return n.role;
        case "ring":
          return n.ring_id ?? "~";
      }
    };
    return [...list].sort((a, b) => {
      const va = val(a);
      const vb = val(b);
      const c = typeof va === "number" && typeof vb === "number" ? va - vb : String(va).localeCompare(String(vb));
      return c * sort.dir || a.id.localeCompare(b.id);
    });
  }, [result, q, showAll, sort]);
  const LIMIT = 200;

  const head = (label: string, key: SortKey, right = false) => {
    const active = sort.key === key;
    return (
      <th className={`th whitespace-nowrap ${right ? "text-right" : ""}`} aria-sort={active ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
        <button
          type="button"
          className={`inline-flex items-center gap-1 hover:text-ink ${active ? "text-ink" : ""}`}
          onClick={() => setSort(active ? { key, dir: sort.dir === 1 ? -1 : 1 } : { key, dir: key === "id" || key === "role" || key === "ring" ? 1 : -1 })}
        >
          {label}
          <span aria-hidden="true">{active ? (sort.dir === 1 ? "↑" : "↓") : ""}</span>
        </button>
      </th>
    );
  };

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-[340px]">
          <IconSearch size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-faint" />
          <input
            className="input h-9 pl-9 font-data text-[14px]"
            placeholder="Search account id…"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            aria-label="Search accounts"
          />
        </div>
        <label className="flex items-center gap-2 text-[14.5px] text-dim">
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} className="accent-[rgb(var(--accent))]" />
          Include low-risk accounts
        </label>
        <span className="ml-auto font-data text-[13px] text-dim">
          {formatCount(rows.length)} account{rows.length === 1 ? "" : "s"}
          {rows.length > LIMIT ? ` · first ${LIMIT} shown` : ""}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-[15px]">
          <thead>
            <tr>
              {head("Account", "id")}
              {head("Risk", "risk")}
              {head("Role", "role")}
              {head("Ring", "ring")}
              {head("Base → prop.", "base", true)}
              <th className="th">Why flagged</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, LIMIT).map((n) => (
              <tr
                key={n.id}
                className="cursor-pointer hover:bg-surface2/60"
                tabIndex={0}
                onClick={() => navigate(pageHref("explorer", { account: n.id, ring: n.ring_id }))}
                onKeyDown={(e) => e.key === "Enter" && navigate(pageHref("explorer", { account: n.id, ring: n.ring_id }))}
              >
                <td className="td">
                  <span className="flex items-center gap-2">
                    <AccountId id={n.id} max={28} />
                    {n.is_choke_point ? <ChokeMark /> : null}
                  </span>
                </td>
                <td className="td">
                  <RiskBadge tier={n.risk_tier} score={n.risk_score} falsePositive={n.analyst_status === "FALSE_POSITIVE"} />
                </td>
                <td className="td">
                  <RoleChip role={n.role} />
                </td>
                <td className="td whitespace-nowrap text-dim">{n.ring_id ? ringLabel.get(n.ring_id) ?? n.ring_id : "–"}</td>
                <td className="td whitespace-nowrap text-right font-data text-[14px] tabular">
                  <span className="text-dim">{formatScore(n.base_score)}</span> → <span>{formatScore(n.risk_score)}</span>
                </td>
                <td className="td">
                  <span className="flex flex-wrap gap-1.5">
                    {whyFlagged(n, ctx)
                      .slice(0, 4)
                      .map((c) => (
                        <span key={c.key} className={`chip ${c.strong ? "border-ink/25 text-ink" : ""}`}>
                          {c.text}
                        </span>
                      ))}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function LoopsPanel({ result }: { result: AnalysisResult }) {
  const loops = useMemo(() => loopDetails(result), [result]);
  return (
    <section aria-labelledby="loops-h">
      <div className="mb-1">
        <CapabilityTag>Circular transaction detection</CapabilityTag>
      </div>
      <div className="mb-3 flex items-baseline justify-between">
        <h2 id="loops-h" className="text-[18px] font-semibold">
          Circular loops
        </h2>
        <span className="font-data text-[13px] text-dim">{loops.length} in rings</span>
      </div>
      {loops.length === 0 ? <div className="text-[15px] text-dim">No loop with every member flagged at these thresholds.</div> : null}
      <ul className="space-y-3">
        {loops.map((l) => (
          <li key={l.id}>
            <button
              type="button"
              className="w-full rounded-md bg-surface p-4 text-left transition-colors hover:bg-surface2"
              onClick={() => navigate(pageHref("explorer", { ring: l.ringId, hl: l.accounts.join(","), loop: 1 }))}
            >
              <div className="flex items-baseline justify-between gap-3">
                <span className="font-medium">
                  {l.ringLabel}: {l.accounts.length}-hop loop
                </span>
                <span className="font-data text-[13.5px] text-dim">
                  {formatInr(l.amount)} in {formatDuration(l.durationSecs)}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5 font-data text-[13px]">
                {[...l.accounts, l.accounts[0]!].map((a, i) => (
                  <Fragment key={`${a}-${i}`}>
                    {i > 0 ? <span className="text-risk-high">→</span> : null}
                    <span className="rounded bg-bg px-1.5 py-0.5" title={a}>
                      {shortId(a, 16)}
                    </span>
                  </Fragment>
                ))}
              </div>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function CommandCenter() {
  const result = useStore((s) => s.result)!;
  const source = useStore((s) => s.source);
  const presets = useStore((s) => s.presets);
  const route = useRoute();
  const tab = route.query.get("tab") === "accounts" ? "accounts" : "rings";
  useEffect(() => {
    document.title = "Command Center · MuleTrace AI";
  }, []);

  const s = result.summary;
  const loops = useMemo(() => loopDetails(result, pairIndex(result.edges)), [result]);
  const alerts = useMemo(() => buildAlerts(result, loops), [result, loops]);
  const bars = useMemo<Bar[]>(() => {
    const b = bucketEdges(result.edges, 90, { min: s.time_bounds.min_epoch, max: s.time_bounds.max_epoch });
    const peak = Math.max(...b.map((x) => x.volume), 1);
    return b.map((x) => ({
      h: 0.25 + 0.75 * Math.sqrt(x.volume / peak),
      state: x.flaggedVolume > 0 ? "flag" : "past",
      title: `${formatUtc(x.start)}: ${x.count} transfers, ${formatInr(x.volume)}${x.flaggedVolume ? `, ${formatInr(x.flaggedVolume)} of it flagged` : ""}`,
    }));
  }, [result, s.time_bounds]);
  const [hovered, setHovered] = useState<number | null>(null);
  const flaggedBuckets = bars.filter((b) => b.state === "flag").length;
  const synthetic = source?.kind === "preset";
  const pct = s.total_accounts ? (100 * s.flagged_accounts) / s.total_accounts : 0;

  return (
    <div className="mx-auto max-w-[1400px] px-4 sm:px-6 lg:px-10 pb-20 pt-10">
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div>
          <Title>
            {`${formatCount(s.flagged_accounts)} flagged accounts of ${formatCount(s.total_accounts)}`}
            {s.detected_rings ? `, in ${s.detected_rings} ring${s.detected_rings === 1 ? "" : "s"}` : ""}
          </Title>
          <p className="mt-3 max-w-[78ch] text-[16px] text-dim">
            {sourceLabel(source, presets)}, analysed in {formatMs(s.processing_time_ms)}. That is {pct.toFixed(1)}% of accounts, at a risk cutoff of{" "}
            {s.thresholds.risk_threshold}, a dwell limit of {s.thresholds.dwell_threshold_mins} min and pass-through above {s.thresholds.pass_through_threshold}.
          </p>
        </div>
        <button type="button" className="btn-primary" onClick={() => navigate(pageHref("explorer", {}))}>
          Open Network Explorer
        </button>
      </div>

      <div className="mt-8">
        <RingWall result={result} />
      </div>

      <div className="mt-10">
        <KpiStrip result={result} />
      </div>

      <section className="mt-12" aria-labelledby="time-h">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-6">
          <h2 id="time-h" className="text-[22px] font-semibold">
            When the money moved
          </h2>
          <span className="tabular text-[15px] text-dim">
            {hovered !== null && bars[hovered] ? bars[hovered].title : `Flagged transfers fall in ${flaggedBuckets} of 90 time slots`}
          </span>
        </div>
        <SequenceStrip bars={bars} height={88} gap={2} onHover={setHovered} label={`${flaggedBuckets} of 90 time buckets carry flagged transfers`} />
        <div className="tabular mt-2 flex justify-between text-[14px] text-dim">
          <span>{formatUtc(s.time_bounds.min_epoch)}</span>
          <span>{formatUtc(s.time_bounds.max_epoch)}</span>
        </div>
      </section>

      <div className="mt-7">
        <Callout
          title={synthetic ? "Synthetic data" : "Uploaded data, unlabelled"}
          chips={[
            `${formatCount(s.data_quality.rows_kept)} of ${formatCount(s.data_quality.rows_received)} rows`,
            ...(s.data_quality.duplicates_dropped ? [`${s.data_quality.duplicates_dropped} duplicates dropped`] : []),
            ...(s.data_quality.self_transfers_dropped ? [`${s.data_quality.self_transfers_dropped} self-transfers dropped`] : []),
            s.model_version,
          ]}
          action={
            <button type="button" className="btn btn-sm" onClick={() => navigate(pageHref("data", { tab: "model" }))}>
              Model &amp; Limits
            </button>
          }
        >
          {synthetic
            ? "Rings in this dataset were planted by the generator. Scores show the method working on known patterns, not real-world accuracy."
            : "There are no labels for this file, so precision and recall cannot be computed. Treat scores as a ranking for review."}
        </Callout>
      </div>

      <div className="mt-10 grid gap-10 2xl:grid-cols-[1fr_380px]">
        <section aria-label="Rings and accounts" className="min-w-0">
          <div className="mb-1">
            <CapabilityTag>{tab === "rings" ? "Community detection (Louvain)" : "Suspicious-account identification"}</CapabilityTag>
          </div>
          <Tabs
            label="Rings and accounts"
            value={tab}
            onChange={(t) => patchQuery({ tab: t === "accounts" ? "accounts" : null })}
            tabs={[
              { id: "rings", label: `Rings (${result.rings.length})` },
              { id: "accounts", label: `Accounts (${s.flagged_accounts} flagged)` },
            ]}
          />
          <div className="mt-4">{tab === "rings" ? <RingsTable result={result} /> : <AccountsTable result={result} />}</div>
        </section>
        <div className="grid gap-10 lg:grid-cols-2 2xl:grid-cols-1 2xl:content-start">
          <AlertsFeed alerts={alerts} />
          <LoopsPanel result={result} />
        </div>
      </div>
    </div>
  );
}
