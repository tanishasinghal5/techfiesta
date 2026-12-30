/** Cases & Learning: judge flagged accounts, retrain on the verdicts, saved cases, audit trail. */
import { useCallback, useEffect, useRef, useState } from "react";

import { Link, navigate, pageHref } from "../app/router";
import { CASE_STATUSES, runAnalysis, sendFeedback, toErrorInfo, toast, useStore, withSession } from "../app/store";
import { AccountId, RiskBadge, RoleShape, Skeleton, Spinner, Title } from "../components/ui";
import { auditText, reviewGroups, type ReviewGroup } from "../lib/audit";
import { formatCount, formatInr, formatPct, formatUtc, patternLabel, roleLabel } from "../lib/format";
import { api } from "../services/apiClient";
import type { AccountNode, AuditEntry, LearningStatus, ModelRun, SavedCase, Verdict } from "../types/api";

const POLL_MS = 1000;

function VerdictButtons({ node, disabled }: { node: AccountNode; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  const give = async (v: Verdict) => {
    setBusy(true);
    // Posting the opposite verdict only withdraws the old one, so a change of mind takes two posts.
    if (node.analyst_status !== "UNREVIEWED" && node.analyst_status !== v) await sendFeedback(node.id, v, true);
    await sendFeedback(node.id, v, true);
    setBusy(false);
  };
  return (
    <div className="flex gap-1.5" role="group" aria-label={`Verdict on ${node.id}`}>
      {(
        [
          ["CONFIRMED_FRAUD", "Fraud"],
          ["FALSE_POSITIVE", "Not fraud"],
        ] as const
      ).map(([v, label]) => {
        const on = node.analyst_status === v;
        return (
          <button
            key={v}
            type="button"
            className={`btn btn-sm ${on ? (v === "CONFIRMED_FRAUD" ? "border-risk-high text-risk-high" : "border-accent text-accent") : ""}`}
            aria-pressed={on}
            disabled={busy || disabled}
            onClick={() => void give(v)}
          >
            {label}
          </button>
        );
      })}
    </div>
  );
}

function ReviewGroupRows({ group }: { group: ReviewGroup }) {
  const [busy, setBusy] = useState(false);
  const { ring, accounts } = group;
  const open = accounts.filter((n) => n.analyst_status === "UNREVIEWED");
  return (
    <section className="border-t border-line py-5" aria-label={ring?.label ?? "Outside any ring"}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-[18px] font-semibold">
          {ring ? ring.label : "Outside any ring"}
          <span className="ml-3 text-[14.5px] font-normal text-dim">
            {ring ? `${patternLabel(ring.pattern_type)}, ` : ""}
            {open.length ? `${open.length} of ${accounts.length} to judge` : "all judged"}
          </span>
        </h3>
        {ring && open.length > 1 ? (
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              for (const n of open) if (!(await sendFeedback(n.id, "CONFIRMED_FRAUD", true))) break;
              setBusy(false);
            }}
          >
            {busy ? <Spinner size={14} /> : null} Confirm all {open.length} as fraud
          </button>
        ) : null}
      </div>
      <ul className="mt-3 grid gap-x-10 lg:grid-cols-2">
        {accounts.map((n) => (
          <li key={n.id} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-line/60 py-2">
            <button
              type="button"
              className="flex min-w-0 items-center gap-2 hover:underline"
              onClick={() => navigate(pageHref("explorer", { ring: n.ring_id, account: n.id }))}
            >
              <RoleShape role={n.role} className="shrink-0 text-dim" />
              <AccountId id={n.id} max={24} />
              <span className="sr-only">{roleLabel(n.role)}</span>
              <RiskBadge tier={n.risk_tier} score={n.risk_score} compact />
            </button>
            <VerdictButtons node={n} disabled={busy} />
          </li>
        ))}
      </ul>
    </section>
  );
}

function RunReport({ run, inUse }: { run: ModelRun; inUse: boolean }) {
  const { gate, verdict_loss: loss } = run.report;
  const old = gate.current!;
  const cand = gate.candidate!;
  const rows: [string, string, string][] = [
    ["Error on verdicts it was not trained on (lower is better)", loss.current!.toFixed(4), loss.candidate!.toFixed(4)],
    ["F1 on general test data", old.f1!.toFixed(4), cand.f1!.toFixed(4)],
    ["Mules found there", `${old.tp} of ${old.tp! + old.fn!}`, `${cand.tp} of ${cand.tp! + cand.fn!}`],
    ["Innocent accounts flagged there", `${old.fp} (${formatPct(old.fpr! * 100, 2)})`, `${cand.fp} (${formatPct(cand.fpr! * 100, 2)})`],
  ];
  return (
    <div>
      <h3 className="text-[20px] font-semibold">{inUse ? "The new model is in use" : run.promoted ? "The new model passed, but you went back" : "The new model was turned down"}</h3>
      <p className="mt-1 text-[15.5px]">{run.report.reason}</p>
      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-[14.5px]">
          <thead>
            <tr>
              <th className="th pl-0">Test</th>
              <th className="th text-right">Model before</th>
              <th className="th text-right">New model</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([label, a, b]) => (
              <tr key={label}>
                <td className="td pl-0 text-dim">{label}</td>
                <td className="td text-right font-data tabular">{a}</td>
                <td className="td text-right font-data tabular">{b}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 font-data text-[13px] text-dim">
        {run.version}, {run.report.verdicts} verdicts, {formatUtc(run.created_at)}
      </p>
    </div>
  );
}

function Learning({ status, onChange }: { status: LearningStatus; onChange: (s: LearningStatus) => void }) {
  const source = useStore((s) => s.source);
  const result = useStore((s) => s.result);
  const analysing = useStore((s) => s.analysing);
  const act = async (fn: () => Promise<LearningStatus>) => {
    try {
      onChange(await fn());
    } catch (e) {
      toast("error", "Not possible right now", toErrorInfo(e).title);
    }
  };
  const total = status.confirmed_fraud + status.false_positives;
  const run = status.runs[0];
  const outdated = result && source && result.summary.model_version !== status.active_version;
  return (
    <section aria-labelledby="learn-h" className="rounded-md bg-surface p-5 sm:p-7" data-learning>
      <div className="grid gap-10 lg:grid-cols-[1fr_1.25fr]">
        <div>
          <h2 id="learn-h" className="text-[24px] font-semibold">
            Learn from the verdicts
          </h2>
          <p className="mt-2 text-[15.5px] text-dim">
            Trains a new model on {total === 1 ? "the 1 saved verdict" : `all ${total} saved verdicts`} plus the original data. It replaces the current one only if it
            predicts unseen verdicts better, does no worse on general data, and the verdicts do not mostly contradict it.
          </p>
          <dl className="mt-5 flex gap-8">
            <div>
              <dt className="text-[14px] text-dim">Fraud</dt>
              <dd className="text-[30px] font-semibold tabular leading-tight">{status.confirmed_fraud}</dd>
            </div>
            <div>
              <dt className="text-[14px] text-dim">Not fraud</dt>
              <dd className="text-[30px] font-semibold tabular leading-tight">{status.false_positives}</dd>
            </div>
          </dl>
          <button
            type="button"
            className="btn-primary mt-5"
            disabled={status.running || status.blocked_reason !== null}
            onClick={() => void act(api.trainCandidate)}
          >
            {status.running ? <Spinner size={15} /> : null} {status.running ? "Working" : "Train and test a new model"}
          </button>
          <p className="mt-2 min-h-[22px] text-[14.5px] text-dim" role="status">
            {status.running ? `${status.stage}…` : (status.blocked_reason ?? "")}
          </p>
          {status.error ? (
            <p role="alert" className="text-[14.5px] text-risk-high">
              {status.error}
            </p>
          ) : null}
          <p className="mt-4 text-[14.5px]">
            In use: <span className="font-data">{status.active_version}</span>
            {status.active_version !== status.shipped_version ? (
              <button type="button" className="link ml-3" disabled={status.running} onClick={() => void act(api.revertModel)}>
                Go back to the shipped model
              </button>
            ) : null}
          </p>
          {outdated ? (
            <button type="button" className="btn mt-3" disabled={analysing} onClick={() => void runAnalysis(source).catch(() => undefined)}>
              {analysing ? <Spinner size={14} /> : null} Analyse this dataset again with it
            </button>
          ) : null}
        </div>
        {run ? <RunReport run={run} inUse={run.version === status.active_version} /> : <p className="self-center text-[15.5px] text-dim">No retraining yet. The comparison appears here.</p>}
      </div>
    </section>
  );
}

function StartFresh({ onDone }: { onDone: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const source = useStore((s) => s.source);
  if (!asking) {
    return (
      <button type="button" className="btn btn-sm" onClick={() => setAsking(true)}>
        Start this dataset fresh
      </button>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2 text-[14.5px]" role="group" aria-label="Start fresh">
      <span>Archive its cases and withdraw its verdicts?</span>
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await withSession((sid) => api.startFresh(sid));
            if (source) await runAnalysis(source);
            onDone();
          } catch (e) {
            toast("error", "Could not start fresh", toErrorInfo(e).title);
          } finally {
            setBusy(false);
            setAsking(false);
          }
        }}
      >
        {busy ? <Spinner size={14} /> : null} Yes, start fresh
      </button>
      <button type="button" className="btn-ghost" onClick={() => setAsking(false)}>
        Cancel
      </button>
    </div>
  );
}

function CaseRow({ item }: { item: SavedCase }) {
  const cases = useStore((s) => s.cases);
  const here = Object.entries(cases).find(([, c]) => c.case_id === item.case_id)?.[0];
  return (
    <li className="grid gap-x-6 gap-y-1 py-4 sm:grid-cols-[210px_1fr_auto]">
      <div>
        <div className="font-semibold">
          {item.ring_label}, {item.dataset_name}
        </div>
        <div className="text-[14px] text-dim">
          {patternLabel(item.pattern_type)}, {item.account_ids.length} accounts, {formatInr(item.total_volume)}
        </div>
      </div>
      <p className="min-w-0 whitespace-pre-wrap break-words text-[15px]">{item.notes || <span className="text-dim">No notes</span>}</p>
      <div className="sm:text-right">
        <div>{CASE_STATUSES.find((c) => c.id === item.status)?.label}</div>
        <div className="font-data text-[13px] text-dim">{formatUtc(item.updated_at)}</div>
        {here ? (
          <Link to={pageHref("respond", { ring: here })} className="link text-[14px]">
            Open
          </Link>
        ) : null}
      </div>
    </li>
  );
}

export default function CasesLearning() {
  const result = useStore((s) => s.result);
  const restoring = useStore((s) => s.restoring || s.analysing);
  const [learning, setLearning] = useState<LearningStatus | null>(null);
  const [cases, setCases] = useState<SavedCase[] | null>(null);
  const [audit, setAudit] = useState<AuditEntry[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    document.title = "Cases & Learning · MuleTrace AI";
  }, []);

  const refresh = useCallback(() => {
    const c = new AbortController();
    Promise.all([api.learning(c.signal), api.cases(c.signal), api.audit(undefined, c.signal)])
      .then(([l, k, a]) => {
        setLearning(l);
        setCases(k);
        setAudit(a);
        setFailed(false);
      })
      .catch(() => !c.signal.aborted && setFailed(true));
    return () => c.abort();
  }, []);
  // `result` changes with every verdict and every new analysis.
  useEffect(refresh, [refresh, result]);

  const running = learning?.running ?? false;
  useEffect(() => {
    if (!running) return;
    const id = window.setInterval(() => {
      api
        .learning()
        .then((s) => {
          setLearning(s);
          if (!s.running) refresh();
        })
        .catch(() => undefined);
    }, POLL_MS);
    return () => window.clearInterval(id);
  }, [running, refresh]);

  const listed = useRef({ session: "", ids: new Set<string>() });
  if (result && listed.current.session !== result.session_id) listed.current = { session: result.session_id, ids: new Set() };
  const groups = result ? reviewGroups(result, listed.current.ids) : [];
  const flagged = groups.flatMap((g) => g.accounts);
  for (const n of flagged) listed.current.ids.add(n.id);
  const judged = flagged.filter((n) => n.analyst_status !== "UNREVIEWED").length;

  return (
    <div className="mx-auto max-w-[1280px] px-4 pb-20 pt-10 sm:px-6 lg:px-10">
      <Title>Your verdicts train the next model</Title>
      <p className="mt-4 max-w-2xl text-[16px] text-dim">
        Judge the flagged accounts, then let a new model learn from it. Cases, verdicts and every change are saved and come back when
        the same data is opened again.
      </p>
      {failed ? (
        <p role="alert" className="mt-6 text-[15px] text-risk-high">
          The saved cases need the backend. Start the API and reload.
        </p>
      ) : null}

      <div className="mt-8">{learning ? <Learning status={learning} onChange={setLearning} /> : failed ? null : <Skeleton className="h-72" />}</div>

      <section aria-labelledby="review-h" className="mt-14">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-3">
          <h2 id="review-h" className="text-[24px] font-semibold">
            Accounts to judge
            {flagged.length ? (
              <span className="ml-3 text-[15px] font-normal text-dim">
                {formatCount(judged)} of {formatCount(flagged.length)} done
              </span>
            ) : null}
          </h2>
          {result ? <StartFresh onDone={refresh} /> : null}
        </div>
        {result ? (
          groups.length ? (
            groups.map((g) => <ReviewGroupRows key={g.ring?.ring_id ?? "none"} group={g} />)
          ) : (
            <p className="text-dim">No account is flagged at the current thresholds.</p>
          )
        ) : restoring ? (
          <Skeleton className="h-64" />
        ) : (
          <p className="text-dim">
            <Link to={pageHref("data")} className="link">
              Analyse a dataset
            </Link>{" "}
            to see its flagged accounts.
          </p>
        )}
      </section>

      <div className="mt-14 grid gap-12 lg:grid-cols-2">
        <section aria-labelledby="cases-h">
          <h2 id="cases-h" className="text-[24px] font-semibold">
            Saved cases
          </h2>
          {cases?.length ? (
            <ul className="mt-4 divide-y divide-line border-y border-line">
              {cases.map((c) => (
                <CaseRow key={c.case_id} item={c} />
              ))}
            </ul>
          ) : cases ? (
            <p className="mt-4 text-dim">None yet. Change a ring&apos;s status or write a note in the Response Desk to open one.</p>
          ) : null}
        </section>
        <section aria-labelledby="audit-h">
          <h2 id="audit-h" className="text-[24px] font-semibold">
            Audit trail
          </h2>
          {audit?.length ? (
            <ol className="mt-4 max-h-[520px] divide-y divide-line/70 overflow-y-auto border-y border-line" tabIndex={0} aria-label="Audit entries, newest first">
              {audit.map((e) => (
                <li key={e.entry_id} className="py-2.5 text-[15px]">
                  <div className="break-words">{auditText(e)}</div>
                  <div className="font-data text-[13px] text-dim">
                    {formatUtc(e.at, true)}, {e.actor}
                  </div>
                </li>
              ))}
            </ol>
          ) : audit ? (
            <p className="mt-4 text-dim">Nothing has been changed yet.</p>
          ) : null}
          <p className="mt-3 text-[14px] text-dim">
            Entries cannot be edited or deleted through the app. The demo sign-in does not verify people, so “analyst” is not proof of who acted.
          </p>
        </section>
      </div>
    </div>
  );
}
