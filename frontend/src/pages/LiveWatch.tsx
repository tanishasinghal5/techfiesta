/** Live Watch: the dataset arrives in time order and alerts fire while rings are still forming. */
import { useEffect, useMemo } from "react";

import { clearLive, pauseLive, restartLive, resumeLive, setLiveOption, useLive, type LiveState } from "../app/live";
import { Link, pageHref } from "../app/router";
import { useStore } from "../app/store";
import { RingSketch } from "../components/RingSketch";
import { Segmented, Title } from "../components/ui";
import { formatCount, formatDuration, formatInr, formatPct, formatUtc, patternLabel, shortId } from "../lib/format";
import { alertNumber, liveBins, scoreSummary } from "../lib/live";
import { ringShape } from "../lib/patterns";
import type { LiveAlert, LiveScorecard, LiveTransfer } from "../types/api";

const BINS = 90;

function Timeline({ live }: { live: LiveState }) {
  const start = live.start!;
  const { min_epoch: min, max_epoch: max } = start.time_bounds;
  const alerts = live.tick?.alerts ?? [];
  const bins = useMemo(() => liveBins(live.arrived, alerts, min, max, BINS), [live.arrived, alerts, min, max]);
  const at = (epoch: number) => `${(100 * (epoch - min)) / Math.max(1, max - min)}%`;
  const processed = live.tick?.processed ?? 0;
  return (
    <figure>
      <div className="relative pt-8">
        {alerts.map((a) => (
          <span
            key={a.alert_id}
            className={`arrive absolute top-0 h-full border-l ${a.level === "ALERT" ? "border-risk-high" : "border-dim"}`}
            style={{ left: at(a.fired_epoch) }}
            aria-hidden="true"
          >
            <span
              className={`-ml-px block w-fit rounded-r px-1.5 font-data text-[13px] font-semibold leading-6 ${
                a.level === "ALERT" ? "bg-risk-high text-bg" : "bg-surface2 text-dim"
              }`}
            >
              {alertNumber(a)}
            </span>
          </span>
        ))}
        <div className="flex h-[110px] items-end gap-[2px]" role="img" aria-label={`${formatCount(processed)} of ${formatCount(start.total_transactions)} transfers have arrived`}>
          {bins.map((b, i) => (
            <span key={i} className="flex h-full flex-1 flex-col justify-end">
              <span
                className={`block rounded-[1px] ${b.ring ? "bg-risk-high" : b.volume ? "bg-dim/60" : "bg-line"}`}
                style={{ height: b.volume ? `${Math.max(5, b.height * 100)}%` : "2px" }}
              />
            </span>
          ))}
        </div>
      </div>
      <figcaption className="mt-2 flex flex-wrap justify-between gap-x-4 font-data text-[13px] text-dim">
        <span>{formatUtc(min).slice(0, 10)}</span>
        <span className="order-last w-full sm:order-none sm:w-auto">Money moved. Pink bars contain transfers between accounts in an alert.</span>
        <span>{formatUtc(max).slice(0, 10)}</span>
      </figcaption>
    </figure>
  );
}

function AlertCard({ alert }: { alert: LiveAlert }) {
  const shape = useMemo(
    () => ringShape({ nodes: alert.accounts, edges: alert.transfers, device_links: [] }, { account_ids: alert.accounts.map((a) => a.id), cycle_paths: alert.cycle_paths }),
    [alert],
  );
  const sure = alert.level === "ALERT";
  const age = alert.first_transfer_epoch === null ? null : alert.fired_epoch - alert.first_transfer_epoch;
  return (
    <li className={`sketch-host arrive grid gap-x-6 gap-y-4 rounded-md bg-surface p-5 sm:grid-cols-[1fr_190px] ${alert.active ? "" : "opacity-75"}`}>
      <div className="min-w-0">
        <div className="flex flex-wrap items-baseline gap-x-3 text-[15px]">
          <span className={`font-semibold ${sure ? "text-risk-high" : "text-ink"}`}>
            {sure ? "Alert" : "Early warning"} {alertNumber(alert)}
          </span>
          <span>{sure ? patternLabel(alert.pattern_type) : "No known pattern yet"}</span>
        </div>
        <div className="mt-3 text-[32px] font-semibold leading-none tabular">{formatInr(alert.at_alert.held)}</div>
        <p className="mt-1.5 text-[15px] text-dim">
          could still be frozen when this fired, {formatUtc(alert.fired_epoch)}
          {age === null ? ", before any money moved between these accounts." : `, ${formatDuration(age)} after their first transfer.`}
        </p>
        <p className="mt-3 text-[14.5px]">
          {alert.active
            ? `Now ${alert.now.accounts} accounts and ${alert.now.transfers} transfers. ${formatInr(alert.now.moved)} moved, ${formatInr(alert.now.held)} still in reach.`
            : "These accounts no longer look like a ring."}
        </p>
      </div>
      <RingSketch shape={shape} width={190} height={130} r={3.2} className="h-[130px] w-full" />
    </li>
  );
}

function Feed({ rows }: { rows: LiveTransfer[] }) {
  return (
    <ul className="divide-y divide-line/70 border-y border-line">
      {rows.slice(0, 14).map((t) => (
        <li key={t.id} className={`arrive grid grid-cols-[1fr_auto] gap-x-3 py-2 text-[14px] ${t.flagged ? "text-risk-high" : ""}`}>
          <span className="truncate" title={`${t.source} to ${t.target}`}>
            {shortId(t.source, 18)} <span className="text-dim">to</span> {shortId(t.target, 18)}
          </span>
          <span className="font-data tabular">{formatInr(t.amount)}</span>
          <span className="font-data text-[13px] text-dim">{formatUtc(t.epoch, true)}</span>
          {t.flagged ? <span className="text-right text-[13px]">flagged</span> : null}
        </li>
      ))}
    </ul>
  );
}

function Scorecard({ card, alerts }: { card: LiveScorecard; alerts: LiveAlert[] }) {
  return (
    <section aria-labelledby="score-h" className="mt-12">
      <h2 id="score-h" className="text-[26px] font-semibold">
        {scoreSummary(card)}
      </h2>
      <p className="mt-2 max-w-3xl text-[15.5px] text-dim">
        With hindsight: every transfer is in, so each alert can be compared with the ring found in the complete data.
      </p>
      <ul className="mt-6 divide-y divide-line border-y border-line">
        {card.rings.map((r) => {
          const alert = alerts.find((a) => a.alert_id === r.alert_id);
          return (
            <li key={r.ring_id} className="grid items-center gap-x-8 gap-y-3 py-5 lg:grid-cols-[230px_1fr_auto]">
              <div>
                <div className="text-[18px] font-semibold">{r.label}</div>
                <div className="text-[14.5px] text-dim">{patternLabel(r.pattern_type)}</div>
              </div>
              <div>
                <div className="flex h-3 overflow-hidden rounded-sm bg-line" aria-hidden="true">
                  <span className="bg-risk-high" style={{ width: `${100 - r.moved_after_pct}%` }} />
                  <span className="bg-accent" style={{ width: `${r.moved_after_pct}%` }} />
                </div>
                <p className="mt-2 text-[15px]">
                  {alert
                    ? `${alert.level === "ALERT" ? "Alert" : "Early warning"} ${alertNumber(alert)} fired after ${r.transfers_before_alert} of ${r.transfers_total} transfers. ${formatInr(r.moved_after_alert)} of ${formatInr(r.total_volume)} (${formatPct(r.moved_after_pct, 0)}) had not moved yet.`
                    : `No alert fired. All ${formatInr(r.total_volume)} moved unseen.`}
                </p>
              </div>
              <Link to={pageHref("respond", { ring: r.ring_id })} className="btn">
                Open {r.label}
              </Link>
            </li>
          );
        })}
      </ul>
      <p className="mt-3 flex flex-wrap gap-x-6 gap-y-1 text-[14px] text-dim">
        <span className="flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-[1px] bg-risk-high" /> Moved before the alert</span>
        <span className="flex items-center gap-2"><span className="h-2.5 w-2.5 rounded-[1px] bg-accent" /> Still to move when it fired</span>
      </p>
    </section>
  );
}

export default function LiveWatch() {
  const live = useLive();
  const sessionId = useStore((s) => s.result!.session_id);
  const { status, start, tick } = live;

  useEffect(() => {
    document.title = "Live Watch · MuleTrace AI";
    return pauseLive;
  }, []);
  // Another dataset or new thresholds: the old replay no longer matches.
  useEffect(() => {
    if (live.sessionId && live.sessionId !== sessionId) clearLive();
  }, [live.sessionId, sessionId]);

  const alerts = [...(tick?.alerts ?? [])].reverse();
  const newest = alerts[0];
  return (
    <div className="mx-auto max-w-[1280px] px-4 pb-20 pt-10 sm:px-6 lg:px-10">
      <Title>Catch the ring while money is still moving</Title>
      <p className="mt-4 max-w-2xl text-[16px] text-dim">
        The dataset arrives transfer by transfer, in the order it happened. The full analysis re-runs on what has arrived so
        far and never sees ahead.
      </p>

      <div className="mt-8 flex flex-wrap items-center gap-x-5 gap-y-3">
        {status === "running" ? (
          <button type="button" className="btn-primary min-w-[150px]" onClick={pauseLive}>
            Pause
          </button>
        ) : status === "paused" || (status === "error" && start) ? (
          <button type="button" className="btn-primary min-w-[150px]" onClick={resumeLive}>
            Resume
          </button>
        ) : (
          <button type="button" className="btn-primary min-w-[150px]" onClick={() => restartLive(sessionId)}>
            {status === "done" ? "Replay again" : "Start replay"}
          </button>
        )}
        {status === "paused" ? (
          <button type="button" className="btn h-11" onClick={() => restartLive(sessionId)}>
            Start over
          </button>
        ) : null}
        <Segmented
          label="Replay speed"
          value={live.speed}
          onChange={(speed) => setLiveOption({ speed })}
          options={[
            { id: "steady", label: "Steady" },
            { id: "fast", label: "Fast" },
          ]}
        />
        <label className="flex cursor-pointer items-center gap-2 text-[15px]">
          <input
            type="checkbox"
            className="h-4 w-4 accent-[rgb(var(--accent))]"
            checked={live.pauseOnAlert}
            onChange={(e) => setLiveOption({ pauseOnAlert: e.target.checked })}
          />
          Pause at each alert
        </label>
      </div>
      {live.error ? (
        <p role="alert" className="mt-4 text-[15px] text-risk-high">
          {live.error}
        </p>
      ) : null}
      <p className="sr-only" role="status">
        {newest ? `${newest.level === "ALERT" ? "Alert" : "Early warning"} ${alertNumber(newest)}: ${formatInr(newest.at_alert.held)} could still be frozen.` : ""}
      </p>

      {start ? (
        <>
          <div className="mt-10 flex flex-wrap items-baseline justify-between gap-x-8 gap-y-2">
            <div className="text-[34px] font-semibold tabular leading-none" data-live-clock>
              {tick ? formatUtc(tick.clock_epoch) : "Loading the first transfers"}
            </div>
            <div className="font-data text-[15px] text-dim" data-live-progress>
              {formatCount(tick?.processed ?? 0)} of {formatCount(start.total_transactions)} transfers, {formatCount(tick?.flagged_accounts ?? 0)} accounts flagged
            </div>
          </div>
          <div className="mt-4">
            <Timeline live={live} />
          </div>
          {tick?.scorecard ? <Scorecard card={tick.scorecard} alerts={tick.alerts} /> : null}
          <div className="mt-12 grid gap-10 lg:grid-cols-[1fr_340px]">
            <section aria-labelledby="alerts-h" className="min-w-0">
              <h2 id="alerts-h" className="mb-4 text-[22px] font-semibold">
                Alerts
              </h2>
              {alerts.length ? (
                <ul className="space-y-3">
                  {alerts.map((a) => (
                    <AlertCard key={a.alert_id} alert={a} />
                  ))}
                </ul>
              ) : (
                <p className="text-[15px] text-dim">Nothing suspicious yet.</p>
              )}
            </section>
            <section aria-labelledby="feed-h" className="min-w-0">
              <h2 id="feed-h" className="mb-4 text-[22px] font-semibold">
                Latest transfers
              </h2>
              <Feed rows={live.feed} />
            </section>
          </div>
        </>
      ) : null}
      <p className="mt-10 max-w-3xl text-[14px] text-dim">
        A check runs every {start?.batch_size ?? 20} transfers, or at once when {start?.burst_size ?? 5} arrive within{" "}
        {formatDuration(start?.burst_window_secs ?? 300)}, after the first {start?.warmup_transactions ?? 100}. Money that could be
        frozen is what sits in the ring&apos;s accounts and in the accounts they paid. The data has no cash withdrawals, so a real
        figure would be lower.
      </p>
    </div>
  );
}
