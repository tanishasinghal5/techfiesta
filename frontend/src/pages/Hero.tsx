import { useEffect, useMemo, useState } from "react";

import { Link, navigate, pageHref } from "../app/router";
import { getState, setTheme, useStore } from "../app/store";
import { IconMoon, IconSun, Logo } from "../components/icons";
import { LampField } from "../components/LampField";
import { SequenceStrip, bucketEdges, type Bar } from "../components/SequenceStrip";
import { formatCount, formatInr, formatUtc } from "../lib/format";
import type { PatternId } from "../lib/patterns";
import { api } from "../services/apiClient";
import type { AnalysisResult } from "../types/api";

const STEPS = [
  { title: "Ingest", body: "Validate a transaction CSV: types, duplicates, self-transfers. Every dropped row is counted." },
  { title: "Graph", body: "Accounts become nodes and transfers become directed, timed edges, plus shared device and IP links." },
  { title: "Detect", body: "Louvain communities, time-consistent loops and fast pass-through bursts surface the rings." },
  { title: "Score", body: "mule-xgb scores 12 graph features, then risk propagates downstream from high-risk seeds." },
  { title: "Respond", body: "Trace paths, simulate freezing choke points, and file an STR with the evidence attached." },
];

const HIDDEN: { id: PatternId; title: string; body: string }[] = [
  { id: "fan", title: "Fan-out", body: "One originator splits the money across 12 mules. It meets again at 2 cash-out accounts." },
  { id: "loop", title: "Circular loop", body: "4 accounts pass the money in a circle, back to where it started. Then it leaves down a chain." },
  { id: "device", title: "Shared devices", body: "Three pairs of mules, each on one phone or IP, all drain into the same collector." },
];

const CAPABILITIES = [
  { title: "Louvain communities", body: "Groups accounts by who they pay, so a ring shows up as a group." },
  { title: "Circular-loop detection", body: "Finds money that returns to its sender in time order." },
  { title: "Explainable risk scores", body: "Every flag comes with the reasons behind it." },
  { title: "Freeze simulator", body: "Shows how much flow stops before you freeze anything." },
];

function VolumeCard() {
  const stored = useStore((s) => (s.source?.kind === "preset" && s.source.presetId === "combined_demo" ? s.result : null));
  const [result, setResult] = useState<AnalysisResult | null>(stored);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (stored) return;
    const ctrl = new AbortController();
    api
      .analyze({ preset_id: "combined_demo" }, ctrl.signal)
      .then(setResult)
      .catch(() => !ctrl.signal.aborted && setFailed(true));
    return () => ctrl.abort();
  }, [stored]);

  const { bars, flaggedBursts, total } = useMemo(() => {
    if (!result) return { bars: [] as Bar[], flaggedBursts: 0, total: 0 };
    const buckets = bucketEdges(result.edges, 64, { min: result.summary.time_bounds.min_epoch, max: result.summary.time_bounds.max_epoch });
    const peak = Math.max(...buckets.map((b) => b.volume), 1);
    const bars: Bar[] = buckets.map((b) => ({
      h: Math.sqrt(b.volume / peak),
      state: b.flaggedVolume > 0 ? "flag" : "past",
      title: `${formatUtc(b.start)}: ${formatInr(b.volume)} (${b.count} txns)${b.flaggedVolume > 0 ? `, flagged ${formatInr(b.flaggedVolume)}` : ""}`,
    }));
    return { bars, flaggedBursts: buckets.filter((b) => b.flaggedVolume > 0).length, total: result.summary.total_transactions };
  }, [result]);

  return (
    <div className="rounded-md bg-bg p-6 sm:p-8">
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-[19px] font-semibold">Where the flagged money moves</h3>
          <p className="mt-0.5 text-[15px] text-dim">Volume over time in the combined demo dataset</p>
        </div>
      </div>
      <div className="mt-7">
        {result ? (
          <SequenceStrip bars={bars} height={120} gap={3} label="Transaction volume over time; magenta bars contain flagged transfers" />
        ) : (
          <div className="flex h-[120px] items-end gap-[3px]" aria-hidden="true">
            {Array.from({ length: 64 }, (_, i) => (
              <div key={i} className="skeleton flex-1" style={{ height: `${20 + ((i * 37) % 60)}%` }} />
            ))}
          </div>
        )}
      </div>
      <div className="rule mt-5 flex flex-wrap items-center justify-between gap-3 pt-4">
        <span className="font-data text-[13.5px] text-dim">
          {result
            ? `${formatCount(total)} transfers, flagged money in ${flaggedBursts} of 64 time slots`
            : failed
              ? "Backend offline: start the API to load the live strip"
              : "Loading the combined dataset…"}
        </span>
        <span className="flex items-center gap-3 font-data text-[13px] text-dim">
          <span className="flex items-center gap-1.5">
            <span className="h-2.5 w-1 bg-risk-high" aria-hidden="true" /> flagged
          </span>
          <span className="flex items-center gap-1.5">
            <span className="h-2.5 w-1 bg-dim/60" aria-hidden="true" /> normal
          </span>
        </span>
      </div>
    </div>
  );
}

export function Hero() {
  const theme = useStore((s) => s.theme);
  const [active, setActive] = useState<PatternId>("loop");
  useEffect(() => {
    document.title = "MuleTrace AI: trace the network";
  }, []);
  const launch = () => {
    const { auth, source } = getState();
    navigate(auth ? (source ? pageHref("command") : pageHref("data")) : "/login");
  };
  const scrollTo = (id: string) => {
    const el = document.getElementById(id);
    if (!el) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    el.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "start" });
  };

  return (
    <div className="bg-bg">
      <section className="flex min-h-[max(100svh,680px)] flex-col overflow-hidden">
        <header className="flex items-center justify-between gap-4 px-5 pt-5 sm:px-8 lg:px-14">
          <Link to="/" className="flex items-center gap-2.5 text-[20px] font-semibold" aria-label="MuleTrace">
            <Logo size={30} /> MuleTrace
          </Link>
          <nav className="flex items-center gap-1" aria-label="Site">
            <button type="button" className="btn-ghost max-md:hidden" onClick={() => scrollTo("how")}>
              How it works
            </button>
            <button type="button" className="btn-ghost max-md:hidden" onClick={() => scrollTo("proof")}>
              Capabilities
            </button>
            <Link to="/login" className="btn-ghost">
              Sign in
            </Link>
            <button
              type="button"
              className="grid h-10 w-10 place-items-center rounded-md text-dim hover:bg-surface2 hover:text-ink"
              onClick={() => setTheme(theme === "dark" ? "light" : "dark")}
              aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
            >
              {theme === "dark" ? <IconSun size={18} /> : <IconMoon size={18} />}
            </button>
          </nav>
        </header>

        <div className="relative z-10 grid items-end gap-x-12 gap-y-6 px-5 pt-8 sm:px-8 lg:grid-cols-[1fr_340px] lg:px-14 lg:pt-10">
          <h1 className="display text-[clamp(46px,7.4vw,124px)]">
            Trace the network, <br className="max-lg:hidden" />
            not just the transaction.
          </h1>
          <div className="lg:pb-2">
            <p className="max-w-[46ch] text-[17px] text-dim">
              One transfer looks ordinary. MuleTrace reads thousands together and shows the mule ring they add up to.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <button type="button" onClick={launch} className="btn-primary h-12 px-6 text-[16px]">
                Launch demo
              </button>
              <button type="button" onClick={() => scrollTo("how")} className="btn h-12 px-5 text-[16px]">
                How it works
              </button>
            </div>
          </div>
        </div>

        <div className="relative mt-4 min-h-[300px] flex-1">
          <LampField active={active} onActive={setActive} className="absolute inset-x-0 -top-7 h-[calc(100%+56px)] w-full" />
        </div>
        <div className="relative grid grid-cols-3 pb-6 lg:pb-8" role="radiogroup" aria-label="Point the lamp at a hidden ring">
          {HIDDEN.map((p) => {
            const on = p.id === active;
            return (
              <button
                key={p.id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => setActive(p.id)}
                className="group flex flex-col items-center px-2 py-2 text-center md:px-6"
              >
                <span className={`rounded-full px-3 py-1 text-[16px] font-semibold transition-colors md:text-[17px] ${on ? "bg-risk-high/15 text-risk-high" : "text-ink group-hover:bg-surface2"}`}>
                  {p.title}
                </span>
                <span className={`mt-1 max-w-[38ch] text-[15px] leading-snug transition-colors max-md:sr-only ${on ? "text-ink" : "text-dim"}`}>{p.body}</span>
              </button>
            );
          })}
        </div>
        <p className="px-6 pb-8 text-center text-[16px] text-dim md:hidden" aria-hidden="true">
          {HIDDEN.find((p) => p.id === active)?.body}
        </p>
      </section>

      <section id="how" className="scroll-mt-4 bg-surface2/50 px-5 py-20 sm:px-8 lg:px-14 lg:py-28">
        <div className="mx-auto max-w-[1400px]">
          <div className="grid items-center gap-x-16 gap-y-10 lg:grid-cols-[1fr_1.15fr]">
            <div>
              <h2 className="display text-[clamp(38px,4.6vw,76px)]">Follow the money across every hop</h2>
              <p className="mt-5 max-w-[56ch] text-[17px] text-dim">
                Mule networks hide in structure, not in single transfers. MuleTrace builds the transaction graph, finds the
                communities and loops inside it, and shows exactly why each account was flagged.
              </p>
            </div>
            <VolumeCard />
          </div>

          <ol className="mt-16 grid gap-x-8 gap-y-8 sm:grid-cols-2 lg:grid-cols-5">
            {STEPS.map((s, i) => (
              <li key={s.title} className="border-t-2 border-ink pt-4">
                <h3 className="text-[23px] font-semibold">
                  <span className="tabular mr-2 text-dim">{i + 1}</span>
                  {s.title}
                </h3>
                <p className="mt-2 max-w-[44ch] text-[16px] text-dim">{s.body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section id="proof" className="px-5 py-20 sm:px-8 lg:px-14 lg:py-24">
        <div className="mx-auto grid max-w-[1400px] gap-12 lg:grid-cols-[1fr_1.6fr]">
          <div>
            <h2 className="display text-[clamp(34px,3.6vw,58px)]">What it gives an investigator</h2>
            <button type="button" onClick={launch} className="btn-primary mt-7 h-12 px-6 text-[16px]">
              Launch demo
            </button>
            <p className="mt-4 max-w-[40ch] text-[15px] text-dim">The demo uses synthetic data, holds no real customer records and runs offline.</p>
          </div>
          <dl className="grid content-start gap-x-12 gap-y-9 sm:grid-cols-2">
            {CAPABILITIES.map((c) => (
              <div key={c.title}>
                <dt className="text-[21px] font-semibold">{c.title}</dt>
                <dd className="mt-1 max-w-[40ch] text-[16px] text-dim">{c.body}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>
    </div>
  );
}
