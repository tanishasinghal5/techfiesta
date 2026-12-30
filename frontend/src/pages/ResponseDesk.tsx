/** Response Desk: freeze simulator with an embedded graph, results, and the case file + STR PDF. */
import { useEffect, useMemo, useRef, useState } from "react";

import { Link, pageHref, patchQuery, useRoute } from "../app/router";
import {
  CASE_STATUSES,
  MAX_FREEZE,
  addToFreeze,
  browserNote,
  clearFreeze,
  removeFromFreeze,
  runFreeze,
  saveCase,
  setFreezeSet,
  sourceLabel,
  toErrorInfo,
  toast,
  useStore,
  withSession,
  type CaseStatus,
} from "../app/store";
import { CaseWriter } from "../components/CaseWriter";
import { IconFile, IconSnow, IconX } from "../components/icons";
import { NetworkGraph } from "../components/NetworkGraph";
import { AccountId, CapabilityTag, ChokeMark, Empty, RoleShape, Spinner, Title } from "../components/ui";
import { formatCount, formatInr, formatPct, formatUtc, patternLabel } from "../lib/format";
import { api } from "../services/apiClient";
import { downloadStr } from "../services/strDownload";
import type { AnalysisResult, FreezeResponse, PathsResponse, Ring } from "../types/api";

function ringTainted(result: AnalysisResult, ring: Ring): number {
  const m = new Set(ring.account_ids);
  return result.edges.filter((e) => e.is_suspicious && m.has(e.source) && m.has(e.target)).reduce((s, e) => s + e.amount, 0);
}

function isolatedAccounts(result: AnalysisResult, ring: Ring, freeze: FreezeResponse): string[] {
  const members = new Set(ring.account_ids);
  const frozen = new Set(freeze.frozen_ids);
  const blocked = new Set([...freeze.severed_edge_ids, ...freeze.starved_edge_ids]);
  const out: string[] = [];
  for (const id of ring.account_ids) {
    if (frozen.has(id)) continue;
    const edges = result.edges.filter((e) => (e.source === id || e.target === id) && members.has(e.source) && members.has(e.target));
    if (edges.length && edges.every((e) => blocked.has(e.id) || frozen.has(e.source === id ? e.target : e.source))) out.push(id);
  }
  return out;
}

function Bars({ before, after }: { before: number; after: number }) {
  const max = Math.max(before, 1);
  return (
    <div className="space-y-2.5">
      {[
        { label: "Before freeze", v: before, tone: "bg-risk-high" },
        { label: "After freeze", v: after, tone: "bg-risk-low" },
      ].map((b) => (
        <div key={b.label} className="grid grid-cols-[96px_1fr_92px] sm:grid-cols-[110px_1fr_120px] items-center gap-3 text-[14px]">
          <span className="text-dim">{b.label}</span>
          <span className="h-3 rounded-sm bg-line">
            <span className={`block h-full rounded-sm transition-[width] duration-700 ease-out ${b.tone}`} style={{ width: `${(b.v / max) * 100}%` }} />
          </span>
          <span className="text-right font-data tabular">{formatInr(b.v)}</span>
        </div>
      ))}
    </div>
  );
}

function CaseFile({ ring, result }: { ring: Ring; result: AnalysisResult }) {
  const source = useStore((s) => s.source);
  const presets = useStore((s) => s.presets);
  const saved = useStore((s) => s.cases[ring.ring_id]);
  const freezeResult = useStore((s) => s.freezeResult);
  /** What the analyst typed and the server does not have yet; null when there is nothing unsaved. */
  const [draft, setDraft] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const [busy, setBusy] = useState(false);
  const status: CaseStatus = saved?.status ?? "NEW";
  const notes = draft ?? saved?.notes ?? "";
  const old = saved?.notes || draft !== null ? "" : browserNote(source, ring.ring_id);
  const latest = useRef<string | null>(null);
  latest.current = draft;

  const save = async (patch: { status?: CaseStatus; notes?: string }) => {
    setState("saving");
    const ok = await saveCase(ring.ring_id, patch);
    setState(ok ? "idle" : "failed");
    // Text typed while the request was on its way stays a draft and is saved next.
    if (ok && patch.notes !== undefined && latest.current === patch.notes) setDraft(null);
    return ok;
  };

  useEffect(() => {
    if (draft === null) return;
    const id = window.setTimeout(() => void save({ notes: draft }), 500);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);
  // Leaving within that time must not lose the text.
  useEffect(
    () => () => {
      if (latest.current !== null) void saveCase(ring.ring_id, { notes: latest.current });
    },
    [ring.ring_id],
  );

  const statusLabel = CASE_STATUSES.find((c) => c.id === status)?.label ?? status;

  return (
    <section aria-labelledby="case-h" className="rounded-md bg-surface p-5 sm:p-6">
      <div className="flex items-baseline justify-between">
        <h2 id="case-h" className="text-[20px] font-semibold">
          Case file, {ring.label}
        </h2>
        <span className="font-data text-[13px] text-dim" aria-live="polite">
          {state === "failed" ? "not saved" : state === "saving" || draft !== null ? "saving…" : saved ? `saved ${formatUtc(saved.updated_at)}` : "no case yet"}
        </span>
      </div>
      <div className="mt-4">
        <label htmlFor="case-status" className="label">
          Status
        </label>
        <select id="case-status" className="select h-10 w-full" value={status} onChange={(e) => void save({ status: e.target.value as CaseStatus })}>
          {CASE_STATUSES.map((c) => (
            <option key={c.id} value={c.id}>
              {c.label}
            </option>
          ))}
        </select>
      </div>
      <div className="mt-4">
        <label htmlFor="case-notes" className="label">
          Analyst notes <span className="font-normal text-dim">(saved on the server as you type)</span>
        </label>
        <textarea
          id="case-notes"
          className="input min-h-[140px] py-2.5 font-sans leading-relaxed"
          value={notes}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="What you checked, who you contacted, why you escalated…"
        />
        {old ? (
          <p className="mt-2 text-[14px] text-dim">
            This browser has an older note for {ring.label}: “{old.length > 90 ? `${old.slice(0, 90)}…` : old}”{" "}
            <button type="button" className="link" onClick={() => setDraft(old)}>
              Use it here
            </button>
          </p>
        ) : null}
      </div>
      <CaseWriter ring={ring} onUse={(text) => setDraft(notes ? `${notes}\n\n${text}` : text)} />
      <button
        type="button"
        className="btn mt-6 w-full"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            if (draft !== null) await save({ notes: draft });
            const clearance = await withSession((sid) => api.ringClearance(sid, ring.ring_id))
              .then((r) => r.accounts)
              .catch(() => undefined); // the report still works without this section
            const name = await downloadStr({
              clearance,
              result,
              ringId: ring.ring_id,
              freeze: freezeResult,
              generatedAt: new Date(),
              datasetLabel: sourceLabel(source, presets),
              caseStatus: statusLabel,
              notes,
            });
            toast("success", "STR PDF generated", name);
          } catch (e) {
            toast("error", "Could not generate the PDF", toErrorInfo(e).title);
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? <Spinner size={14} /> : <IconFile size={16} />} Generate STR PDF
      </button>
      <p className="mt-2 text-[13px] text-dim">
        Includes ring id, dataset, UTC time, accounts and scores, loop paths, transaction timeline, tainted volume, the simulation
        result{freezeResult ? "" : " (none run yet)"}, your notes and the assumptions.
      </p>
      <Link to={pageHref("cases")} className="link mt-3 inline-block text-[14px]">
        All cases and the audit trail
      </Link>
    </section>
  );
}

export default function ResponseDesk() {
  const result = useStore((s) => s.result)!;
  const freezeSet = useStore((s) => s.freezeSet);
  const freezeResult = useStore((s) => s.freezeResult);
  const route = useRoute();
  const ringParam = route.query.get("ring");
  const ring = result.rings.find((r) => r.ring_id === ringParam) ?? [...result.rings].sort((a, b) => b.avg_risk_score - a.avg_risk_score)[0] ?? null;
  const [picking, setPicking] = useState(false);
  const [running, setRunning] = useState(false);
  const [residual, setResidual] = useState<{ total: number; open: number } | null>(null);

  useEffect(() => {
    document.title = "Response Desk · MuleTrace AI";
  }, []);

  const frozen = useMemo(() => new Set(freezeResult?.frozen_ids ?? []), [freezeResult]);
  const picked = useMemo(() => new Set(freezeSet), [freezeSet]);
  const blocked = useMemo(() => new Set([...(freezeResult?.severed_edge_ids ?? []), ...(freezeResult?.starved_edge_ids ?? [])]), [freezeResult]);
  const perRing = ring && freezeResult ? freezeResult.per_ring.find((r) => r.ring_id === ring.ring_id) ?? null : null;
  const tainted = ring ? ringTainted(result, ring) : 0;
  // Tainted flow actually stopped: suspicious ring-internal transfers that were severed or starved.
  const taintedBlocked = useMemo(() => {
    if (!ring || !freezeResult) return 0;
    const m = new Set(ring.account_ids);
    return result.edges
      .filter((e) => e.is_suspicious && m.has(e.source) && m.has(e.target) && blocked.has(e.id))
      .reduce((s, e) => s + e.amount, 0);
  }, [ring, freezeResult, result, blocked]);
  const isolated = ring && freezeResult ? isolatedAccounts(result, ring, freezeResult) : [];

  // Residual paths: originator -> any cash-out paths in this ring that avoid every frozen account and blocked transfer.
  useEffect(() => {
    setResidual(null);
    if (!ring || !freezeResult) return;
    const orig = result.nodes.filter((n) => ring.account_ids.includes(n.id) && n.role === "ORIGINATOR");
    if (!orig.length) return;
    let live = true;
    Promise.all(orig.map((o) => withSession((sid) => api.paths(sid, { source: o.id, target_role: "CASH_OUT", max_hops: 6 }))))
      .then((all: PathsResponse[]) => {
        if (!live) return;
        const paths = all.flatMap((r) => r.paths);
        const open = paths.filter((p) => !p.accounts.some((a) => frozen.has(a)) && !p.hops.some((h) => blocked.has(h.transaction_id))).length;
        setResidual({ total: paths.length, open });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [ring, freezeResult, result, frozen, blocked]);

  if (!ring) {
    return (
      <div className="mx-auto max-w-[1280px] px-4 sm:px-6 lg:px-10 py-12">
        <Title>Freeze accounts, then file the case</Title>
        <div className="mt-8">
          <Empty title="No fraud ring to act on">At the current thresholds no ring was detected. Lower the risk cutoff or pick another dataset.</Empty>
        </div>
      </div>
    );
  }

  const autoSelect = () => {
    const ids = ring.choke_point_ids.slice(0, MAX_FREEZE);
    if (!ids.length) {
      toast("info", "No choke points in this ring");
      return;
    }
    setFreezeSet(ids);
  };

  const onPick = (id: string) => {
    if (!picking) return;
    if (picked.has(id)) removeFromFreeze(id);
    else addToFreeze(id);
  };

  return (
    <div className="mx-auto max-w-[1400px] px-4 sm:px-6 lg:px-10 pb-20 pt-10">
      <div className="flex flex-wrap items-start justify-between gap-6">
        <div>
          <Title>Freeze accounts, then file the case</Title>
          <p className="mt-4 max-w-2xl text-[16px] text-dim">Simulate freezing up to five accounts, see how much tainted flow stops, then file the case.</p>
        </div>
        <div>
          <label htmlFor="ring-pick" className="label">
            Ring
          </label>
          <select id="ring-pick" className="select h-10" value={ring.ring_id} onChange={(e) => patchQuery({ ring: e.target.value })}>
            {result.rings.map((r) => (
              <option key={r.ring_id} value={r.ring_id}>
                {r.label} · {patternLabel(r.pattern_type)} · {r.account_ids.length} accounts
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="mt-10 grid gap-10 xl:grid-cols-[1fr_400px]">
        <div className="min-w-0 space-y-6">
          <section aria-labelledby="sim-h">
            <CapabilityTag>Freeze simulator</CapabilityTag>
            <h2 id="sim-h" className="mt-1 text-[22px] font-semibold">
              Freeze set
            </h2>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <button type="button" className="btn btn-sm" onClick={autoSelect}>
                Auto-select choke points
              </button>
              <button type="button" className={`btn btn-sm ${picking ? "border-risk-choke text-risk-choke" : ""}`} aria-pressed={picking} onClick={() => setPicking((p) => !p)}>
                Pick on graph ({freezeSet.length}/{MAX_FREEZE})
              </button>
              <button
                type="button"
                className="btn-primary h-9"
                disabled={!freezeSet.length || running}
                onClick={async () => {
                  setRunning(true);
                  await runFreeze(ring.ring_id);
                  setRunning(false);
                }}
              >
                {running ? <Spinner size={14} /> : <IconSnow size={15} />} Run simulation
              </button>
              <button type="button" className="btn-ghost" disabled={!freezeSet.length && !freezeResult} onClick={clearFreeze}>
                Clear
              </button>
            </div>
            <ul className="mt-3 flex min-h-[34px] flex-wrap gap-2" aria-label="Accounts to freeze">
              {freezeSet.length === 0 ? <li className="text-[14px] text-dim">No accounts selected. Auto-select, pick on the graph, or use “Add to freeze set” in Explorer.</li> : null}
              {freezeSet.map((id) => {
                const n = result.nodes.find((x) => x.id === id);
                return (
                  <li key={id} className="inline-flex items-center gap-2 rounded border border-risk-choke/40 bg-risk-choke/10 py-1 pl-2.5 pr-1">
                    {n ? <RoleShape role={n.role} className="text-dim" /> : null}
                    <AccountId id={id} max={24} className="text-[13.5px]" />
                    {n?.is_choke_point ? <ChokeMark withText={false} /> : null}
                    <button type="button" className="grid h-6 w-6 place-items-center rounded text-dim hover:bg-surface2 hover:text-ink" onClick={() => removeFromFreeze(id)} aria-label={`Remove ${id}`}>
                      <IconX size={13} />
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>

          <div className={`dot-grid relative flex h-[380px] sm:h-[440px] rounded-md border ${picking ? "border-risk-choke/60" : "border-line"}`}>
            <NetworkGraph
              result={result}
              hideNoise
              showDevices={false}
              roleFilter="ALL"
              focusRingId={ring.ring_id}
              selectedId={null}
              onSelect={onPick}
              frozenIds={frozen}
              pickedIds={picked}
              blockedEdgeIds={blocked}
              compact
            />
            <div className="pointer-events-none absolute left-3 top-3 rounded border border-line bg-surface/90 px-2.5 py-1 font-data text-[13px] text-dim">
              {picking ? "Click accounts to add or remove (max 5)" : "Dashed ring: picked. Solid ring: frozen in the last run."}
            </div>
          </div>

          <section aria-labelledby="res-h" aria-live="polite">
            <h2 id="res-h" className="text-[22px] font-semibold">
              Results
            </h2>
            {perRing ? (
              <>
                <div className="mt-4 grid grid-cols-2 divide-line border-y border-line lg:grid-cols-4 lg:divide-x">
                  <div className="py-4 pr-5">
                    <div className="text-[14px] text-dim">Tainted volume blocked</div>
                    <div className="text-[26px] font-semibold tabular">{formatInr(taintedBlocked)}</div>
                    <div className="font-data text-[13px] text-faint">
                      {tainted ? formatPct((100 * taintedBlocked) / tainted) : "–"} of {formatInr(tainted)} tainted in ring
                    </div>
                  </div>
                  <div className="py-4 lg:px-5">
                    <div className="text-[14px] text-dim">Ring flow blocked</div>
                    <div className="text-[26px] font-semibold tabular">{formatPct(perRing.flow_blocked_pct)}</div>
                    <div className="font-data text-[13px] text-faint">
                      {formatInr(perRing.blocked_volume)} of {formatInr(perRing.total_volume)}
                    </div>
                  </div>
                  <div className="py-4 lg:px-5">
                    <div className="text-[14px] text-dim">Accounts isolated</div>
                    <div className="text-[26px] font-semibold tabular">{isolated.length}</div>
                    <div className="font-data text-[13px] text-faint">+ {perRing.frozen_member_ids.length} frozen</div>
                  </div>
                  <div className="py-4 lg:px-5">
                    <div className="text-[14px] text-dim">Residual paths to cash-out</div>
                    <div className="text-[26px] font-semibold tabular">{residual ? residual.open : "–"}</div>
                    <div className="font-data text-[13px] text-faint">{residual ? `of ${residual.total} originator paths` : "no originator in ring"}</div>
                  </div>
                </div>
                <div className="mt-5">
                  <Bars before={perRing.total_volume} after={perRing.total_volume - perRing.blocked_volume} />
                </div>
                <p className="mt-3 font-data text-[13px] text-dim">
                  Deterministic: freezing stops every transfer out of a frozen account and every later transfer funded by it (starved). Frozen:{" "}
                  {freezeResult?.frozen_ids.length ?? 0} · severed {formatCount(freezeResult?.severed_edge_ids.length ?? 0)} · starved{" "}
                  {formatCount(freezeResult?.starved_edge_ids.length ?? 0)} transfers.
                </p>
              </>
            ) : freezeResult ? (
              <div className="mt-3 text-[15px] text-dim">None of the frozen accounts is in {ring.label}; its flow is unchanged.</div>
            ) : (
              <div className="mt-3 text-[15px] text-dim">Run a simulation to see blocked volume, isolated accounts and residual paths.</div>
            )}
          </section>
        </div>

        <div>
          <CaseFile key={`${result.session_id}:${ring.ring_id}`} ring={ring} result={result} />
        </div>
      </div>
    </div>
  );
}
