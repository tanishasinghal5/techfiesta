import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Bar, BarChart, Cell, ReferenceLine, Tooltip, XAxis, YAxis } from "recharts";

import { undoVerdict } from "../lib/feedback";
import { formatScore, roleLabel } from "../lib/format";
import { ApiError, api, isAbortError } from "../services/apiClient";
import type { AccountNode, Metrics, Trail, TrailResponse, Verdict } from "../types/api";

export interface NodeInspectorDrawerProps {
  node: AccountNode;
  sessionId: string;
  ringLabel: string | null;
  onClose: () => void;
  onSelectAccount: (accountId: string) => void;
  /** Post a verdict; resolves when the server has answered, rejects with a message on failure. */
  onFeedback?: (accountId: string, verdict: Verdict) => Promise<void>;
}

const METRIC_LABELS: { key: keyof Metrics; label: string; digits: number }[] = [
  { key: "in_degree", label: "In-degree", digits: 0 },
  { key: "out_degree", label: "Out-degree", digits: 0 },
  { key: "fan_ratio", label: "Fan ratio", digits: 2 },
  { key: "avg_dwell_mins", label: "Avg dwell (min)", digits: 1 },
  { key: "pass_through_ratio", label: "Pass-through", digits: 2 },
  { key: "downstream_relay_ratio", label: "Downstream relay", digits: 2 },
  { key: "pagerank", label: "PageRank", digits: 4 },
  { key: "betweenness", label: "Betweenness", digits: 4 },
  { key: "shared_device_cluster", label: "Device cluster", digits: 0 },
  { key: "cycle_count", label: "Cycles", digits: 0 },
  { key: "max_chain_depth", label: "Chain depth", digits: 0 },
  { key: "community_density", label: "Community density", digits: 2 },
  { key: "propagated_risk", label: "Propagated risk", digits: 1 },
  { key: "isolation_anomaly_score", label: "Anomaly score", digits: 2 },
];

const POSITIVE = "#DC2626"; // pushes towards mule
const NEGATIVE = "#059669"; // pushes towards normal
const FOCUSABLE = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

type TrailState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; data: TrailResponse };

export function NodeInspectorDrawer({
  node,
  sessionId,
  ringLabel,
  onClose,
  onSelectAccount,
  onFeedback,
}: NodeInspectorDrawerProps) {
  const [pending, setPending] = useState(false);
  const [feedbackError, setFeedbackError] = useState<string | null>(null);

  async function send(verdict: Verdict) {
    if (!onFeedback || pending) return;
    setPending(true);
    setFeedbackError(null);
    try {
      await onFeedback(node.id, verdict);
    } catch (err) {
      setFeedbackError(err instanceof Error ? err.message : "Feedback failed. Please try again.");
    } finally {
      setPending(false);
    }
  }
  const undo = undoVerdict(node.analyst_status);
  const dialog = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [trail, setTrail] = useState<TrailState>({ status: "loading" });
  const review = useRef<HTMLDivElement>(null);

  // A review button is disabled while saving and then swapped for Undo (or back), which drops
  // keyboard focus to <body>. Put it back on the review controls so Tab and Escape keep working.
  useEffect(() => {
    if (pending || !dialog.current || dialog.current.contains(document.activeElement)) return;
    review.current?.querySelector<HTMLButtonElement>("button:not([disabled])")?.focus();
  }, [pending, node.analyst_status]);

  // Focus the dialog on open and give focus back to the trigger on close.
  useEffect(() => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeButton.current?.focus();
    return () => trigger?.focus();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    setTrail({ status: "loading" });
    api
      .trail(sessionId, node.id, 5, controller.signal)
      .then((data) => setTrail({ status: "ready", data }))
      .catch((err: unknown) => {
        if (isAbortError(err)) return;
        const message =
          err instanceof ApiError && err.code === "SESSION_NOT_FOUND"
            ? "This session expired. Use Refresh scores to reload it."
            : err instanceof ApiError
              ? err.message
              : "Could not load trails.";
        setTrail({ status: "error", message });
      });
    return () => controller.abort();
  }, [sessionId, node.id]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key !== "Tab" || !dialog.current) return;
    const items = Array.from(dialog.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  const bars = node.shap_reasons.map((r) => ({ feature: r.feature, impact: r.impact }));
  const tierClass =
    node.risk_tier === "HIGH"
      ? "bg-risk-high text-white"
      : node.risk_tier === "MEDIUM"
        ? "bg-risk-medium text-canvas"
        : "bg-slate-600 text-white";

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-labelledby="inspector-title"
      onKeyDown={onKeyDown}
      className="fixed inset-y-0 right-0 z-20 flex w-full max-w-md flex-col border-l border-border bg-panel shadow-2xl"
    >
      <div className="flex items-start justify-between gap-3 border-b border-border p-4">
        <div className="min-w-0">
          <h2 id="inspector-title" className="truncate font-mono text-sm text-white" title={node.id}>
            {node.id}
          </h2>
          <div className="mt-1 flex flex-wrap gap-1.5 text-xs">
            <span className={`rounded px-1.5 py-0.5 font-semibold ${tierClass}`}>
              {formatScore(node.risk_score)} {node.risk_tier}
            </span>
            <span className="rounded border border-border px-1.5 py-0.5 text-slate-200" data-testid="role-badge">
              {roleLabel(node.role)}
            </span>
            {ringLabel && <span className="rounded border border-border px-1.5 py-0.5 text-slate-200">{ringLabel}</span>}
            {node.is_choke_point && (
              <span className="rounded border border-yellow-500/60 px-1.5 py-0.5 text-yellow-300">Choke point</span>
            )}
            {node.analyst_status !== "UNREVIEWED" && (
              <span className="rounded border border-border px-1.5 py-0.5 text-slate-200">
                {node.analyst_status === "CONFIRMED_FRAUD" ? "Confirmed fraud" : "False positive"}
              </span>
            )}
          </div>
        </div>
        <button
          ref={closeButton}
          type="button"
          aria-label="Close inspector"
          onClick={onClose}
          className="rounded px-2 py-1 text-slate-300 hover:bg-canvas hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        >
          ✕
        </button>
      </div>

      <div className="flex-1 space-y-5 overflow-y-auto p-4 text-sm">
        {onFeedback && (
          <section aria-labelledby="review-title" className="rounded border border-border bg-canvas p-3">
            <h3 id="review-title" className="mb-2 font-semibold text-white">
              Analyst review
            </h3>
            <div ref={review} className="flex flex-wrap items-center gap-2">
              <span className="text-xs text-slate-400" data-testid="analyst-status">
                Status:{" "}
                {node.analyst_status === "UNREVIEWED"
                  ? "Unreviewed"
                  : node.analyst_status === "CONFIRMED_FRAUD"
                    ? "Confirmed fraud"
                    : "False positive"}
              </span>
              {undo === null ? (
                <>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void send("CONFIRMED_FRAUD")}
                    className="rounded bg-risk-high px-2.5 py-1 font-medium text-white hover:bg-red-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300 disabled:opacity-50"
                  >
                    Confirm fraud
                  </button>
                  <button
                    type="button"
                    disabled={pending}
                    onClick={() => void send("FALSE_POSITIVE")}
                    className="rounded bg-emerald-700 px-2.5 py-1 font-medium text-white hover:bg-emerald-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 disabled:opacity-50"
                  >
                    Mark false positive
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  disabled={pending}
                  onClick={() => void send(undo)}
                  className="rounded border border-border px-2.5 py-1 text-slate-100 hover:bg-panel focus:outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-50"
                >
                  Undo
                </button>
              )}
              {pending && <span className="text-xs text-slate-400">Saving…</span>}
            </div>
            {feedbackError && (
              <p role="alert" className="mt-2 text-red-300">
                {feedbackError}
              </p>
            )}
          </section>
        )}

        <section aria-labelledby="why-title">
          <h3 id="why-title" className="mb-2 font-semibold text-white">
            Why this score
          </h3>
          <BarChart width={380} height={28 + bars.length * 28} data={bars} layout="vertical" margin={{ left: 8, right: 16 }}>
            <XAxis type="number" hide domain={["auto", "auto"]} />
            <YAxis type="category" dataKey="feature" width={150} tick={{ fill: "#CBD5E1", fontSize: 11 }} />
            <ReferenceLine x={0} stroke="#475569" />
            <Tooltip
              cursor={{ fill: "rgba(148,163,184,0.1)" }}
              contentStyle={{ background: "#0B1120", border: "1px solid #1E293B" }}
              formatter={(v: number) => v.toFixed(3)}
            />
            <Bar dataKey="impact" isAnimationActive={false}>
              {bars.map((b) => (
                <Cell key={b.feature} fill={b.impact >= 0 ? POSITIVE : NEGATIVE} />
              ))}
            </Bar>
          </BarChart>
          <ul className="mt-2 space-y-1 text-slate-300" data-testid="reasons">
            {node.shap_reasons.map((r) => (
              <li key={r.feature} className="flex gap-2">
                <span style={{ color: r.impact >= 0 ? POSITIVE : NEGATIVE }} aria-hidden="true">
                  {r.impact >= 0 ? "▲" : "▼"}
                </span>
                <span>{r.label}</span>
              </li>
            ))}
          </ul>
        </section>

        <section aria-labelledby="metrics-title">
          <h3 id="metrics-title" className="mb-2 font-semibold text-white">
            Metrics
          </h3>
          <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5" data-testid="metrics">
            {METRIC_LABELS.map((m) => (
              <div key={m.key} className="flex justify-between gap-2 border-b border-border/60 pb-1">
                <dt className="text-slate-400">{m.label}</dt>
                <dd className="font-mono text-slate-100">{node.metrics[m.key].toFixed(m.digits)}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section aria-labelledby="trail-title">
          <h3 id="trail-title" className="mb-2 font-semibold text-white">
            Money trail (48 h, up to 5 hops)
          </h3>
          {trail.status === "loading" && (
            <div className="space-y-2" data-testid="trail-loading">
              <div className="h-6 motion-safe:animate-pulse rounded bg-canvas" />
              <div className="h-6 motion-safe:animate-pulse rounded bg-canvas" />
            </div>
          )}
          {trail.status === "error" && <p className="text-red-300">{trail.message}</p>}
          {trail.status === "ready" && (
            <div className="space-y-3" data-testid="trail">
              <TrailList title="Money in (upstream)" trails={trail.data.upstream} self={node.id} onSelect={onSelectAccount} />
              <TrailList title="Money out (downstream)" trails={trail.data.downstream} self={node.id} onSelect={onSelectAccount} />
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function TrailList({
  title,
  trails,
  self,
  onSelect,
}: {
  title: string;
  trails: Trail[];
  self: string;
  onSelect: (accountId: string) => void;
}) {
  return (
    <div>
      <h4 className="mb-1 text-xs uppercase tracking-wide text-slate-400">
        {title} · {trails.length}
      </h4>
      {trails.length === 0 ? (
        <p className="text-xs text-slate-400">No chronological trails within the window.</p>
      ) : (
        <ol className="space-y-1">
          {trails.map((t) => (
            <li key={t.transaction_ids.join("|")} className="flex flex-wrap items-center gap-1 text-xs">
              {t.accounts.map((a, i) => (
                <span key={`${a}-${i}`} className="flex items-center gap-1">
                  {i > 0 && <span className="text-slate-400" aria-hidden="true">→</span>}
                  {a === self ? (
                    <span className="rounded bg-accent/30 px-1 font-mono text-white">{a}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => onSelect(a)}
                      className="rounded px-1 font-mono text-blue-300 hover:bg-canvas hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                    >
                      {a}
                    </button>
                  )}
                </span>
              ))}
              <span className="text-slate-400">({t.depth} hops)</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
