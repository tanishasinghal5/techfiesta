import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { FreezeSimulatorBar, MAX_FREEZE_IDS, togglePick } from "./components/FreezeSimulatorBar";
import { GraphCanvas } from "./components/GraphCanvas";
import { NodeInspectorDrawer } from "./components/NodeInspectorDrawer";
import { ReplayControls } from "./components/ReplayControls";
import { ThresholdPanel } from "./components/ThresholdPanel";
import { applyFeedbackResponse, expectedStatus, setAnalystStatus } from "./lib/feedback";
import { TopBar } from "./components/TopBar";
import { TriageSidebar } from "./components/TriageSidebar";
import { describeProblem, formatCount, formatInr, patternLabel } from "./lib/format";
import { ApiError, api, isAbortError } from "./services/apiClient";
import { downloadStr } from "./services/strDownload";
import type {
  AnalysisResult,
  AnalysisSource,
  FreezeResponse,
  PresetInfo,
  ThresholdsOut,
  Verdict,
} from "./types/api";

export const DEFAULT_PRESET = "combined_demo";
const MAX_BANNER_PROBLEMS = 3;

interface Banner {
  title: string;
  problems: string[];
  more: number;
}

function toBanner(err: unknown): Banner {
  if (err instanceof ApiError) {
    const problems = err.details.slice(0, MAX_BANNER_PROBLEMS).map(describeProblem);
    return { title: err.message, problems, more: Math.max(0, err.details.length - problems.length) };
  }
  return { title: "Something went wrong. Please try again.", problems: [], more: 0 };
}

function isExpiredSession(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === "SESSION_NOT_FOUND";
}

export default function App() {
  const [presets, setPresets] = useState<PresetInfo[]>([]);
  const [source, setSource] = useState<AnalysisSource | null>(null);
  const [result, setResult] = useState<AnalysisResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [selectedRingId, setSelectedRingId] = useState<string | null>(null);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const inflight = useRef<AbortController | null>(null);
  const [replayEpoch, setReplayEpoch] = useState<number | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [pickMode, setPickMode] = useState(false);
  const [freeze, setFreeze] = useState<FreezeResponse | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  /** Cancel any previous request and start a new one; returns its signal. */
  const begin = useCallback((): AbortSignal => {
    inflight.current?.abort();
    const controller = new AbortController();
    inflight.current = controller;
    setLoading(true);
    setBanner(null);
    return controller.signal;
  }, []);

  const fromSource = useCallback((src: AnalysisSource, signal: AbortSignal) => {
    return src.kind === "preset"
      ? api.analyze({ preset_id: src.presetId }, signal)
      : api.upload(src.file, undefined, signal);
  }, []);

  const run = useCallback(
    async (src: AnalysisSource) => {
      const signal = begin();
      try {
        const next = await fromSource(src, signal);
        setSource(src);
        setResult(next);
        setSelectedRingId(null);
        setSelectedAccountId(null);
        setPicked([]);
        setPickMode(false);
      } catch (err) {
        if (isAbortError(err)) return;
        setBanner(toBanner(err));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [begin, fromSource],
  );

  /**
   * Re-score the current session (optionally with new thresholds), keeping selection and
   * filters. An expired session (404) re-runs the last source once, then re-applies thresholds.
   */
  const rescore = useCallback(
    async (thresholds?: ThresholdsOut) => {
      if (!result || !source) return;
      const signal = begin();
      try {
        try {
          setResult(await api.analyze({ session_id: result.session_id, thresholds }, signal));
        } catch (err) {
          if (!isExpiredSession(err)) throw err;
          const fresh = await fromSource(source, signal);
          setResult(
            thresholds ? await api.analyze({ session_id: fresh.session_id, thresholds }, signal) : fresh,
          );
        }
      } catch (err) {
        if (isAbortError(err)) return;
        setBanner(toBanner(err));
      } finally {
        if (!signal.aborted) setLoading(false);
      }
    },
    [begin, fromSource, result, source],
  );

  /** Optimistic analyst verdict: status first, then the server's scores; rolled back on failure. */
  const sendFeedback = useCallback(
    async (accountId: string, verdict: Verdict) => {
      if (!result) return;
      const before = result.nodes.find((n) => n.id === accountId)?.analyst_status ?? "UNREVIEWED";
      setResult((r) => (r ? setAnalystStatus(r, accountId, expectedStatus(before, verdict)) : r));
      try {
        const response = await api.feedback(result.session_id, { account_id: accountId, verdict });
        setResult((r) => (r && r.session_id === result.session_id ? applyFeedbackResponse(r, response) : r));
      } catch (err) {
        setResult((r) => (r ? setAnalystStatus(r, accountId, before) : r));
        const message =
          err instanceof ApiError && err.code === "SESSION_NOT_FOUND"
            ? "This session expired. Use Refresh scores, then review again."
            : err instanceof ApiError
              ? `Feedback was not saved: ${err.message}`
              : "Feedback was not saved. Please try again.";
        throw new Error(message);
      }
    },
    [result],
  );

  // One-click demo: list presets and auto-load combined_demo on first render.
  useEffect(() => {
    const controller = new AbortController();
    api
      .presets(controller.signal)
      .then(setPresets)
      .catch((err: unknown) => {
        if (!isAbortError(err)) setBanner(toBanner(err));
      });
    void run({ kind: "preset", presetId: DEFAULT_PRESET });
    return () => {
      controller.abort();
      inflight.current?.abort();
    };
  }, [run]);

  const selectedPresetId = source?.kind === "preset" ? source.presetId : source ? null : DEFAULT_PRESET;
  const summary = result?.summary ?? null;
  const onSelectPreset = useCallback((presetId: string) => void run({ kind: "preset", presetId }), [run]);
  const onUpload = useCallback((file: File) => void run({ kind: "upload", file }), [run]);
  const onRefresh = useCallback(() => void rescore(), [rescore]);
  const onApplyThresholds = useCallback((t: ThresholdsOut) => void rescore(t), [rescore]);
  const onSelectRing = useCallback((id: string) => setSelectedRingId((cur) => (cur === id ? null : id)), []);

  const onGraphSelect = useCallback(
    (id: string) => {
      if (!pickMode) {
        setSelectedAccountId(id);
        return;
      }
      const next = togglePick(picked, id);
      setNotice(next === null ? `You can freeze at most ${MAX_FREEZE_IDS} accounts at once.` : null);
      if (next) setPicked(next);
    },
    [pickMode, picked],
  );

  const frozenIds = useMemo(() => new Set(freeze?.frozen_ids ?? []), [freeze]);
  const blockedEdgeIds = useMemo(
    () => new Set([...(freeze?.severed_edge_ids ?? []), ...(freeze?.starved_edge_ids ?? [])]),
    [freeze],
  );
  const pickedIds = useMemo(() => new Set(picked), [picked]);

  const onDownloadRing = useCallback(
    async (ringId: string) => {
      if (!result) return;
      try {
        await downloadStr({ result, ringId, freeze, generatedAt: new Date() });
        setNotice(null);
      } catch (err) {
        setNotice(err instanceof Error ? `Could not create the PDF: ${err.message}` : "Could not create the PDF.");
      }
    },
    [result, freeze],
  );

  const selectedRing = result?.rings.find((r) => r.ring_id === selectedRingId) ?? null;
  const selectedNode = result?.nodes.find((n) => n.id === selectedAccountId) ?? null;
  const ringLabelOf = (ringId: string | null) =>
    ringId ? (result?.rings.find((r) => r.ring_id === ringId)?.label ?? ringId) : null;
  const datasetName =
    source?.kind === "upload"
      ? source.file.name
      : presets.find((p) => p.id === selectedPresetId)?.name ?? selectedPresetId ?? "";

  return (
    <div className="flex h-full flex-col bg-canvas text-slate-100">
      <a
        href="#investigation"
        className="sr-only z-30 rounded bg-accent px-3 py-2 text-sm font-medium text-white focus:not-sr-only focus:fixed focus:left-3 focus:top-3"
      >
        Skip to investigation
      </a>
      <TopBar
        presets={presets}
        selectedPresetId={selectedPresetId}
        summary={summary}
        loading={loading}
        onSelectPreset={onSelectPreset}
        onUpload={onUpload}
        onRefresh={onRefresh}
        canRefresh={result !== null}
      />

      {banner && (
        <div role="alert" className="border-b border-risk-high/40 bg-risk-high/10 px-4 py-3 text-sm">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className="font-semibold text-red-200">{banner.title}</p>
              {banner.problems.length > 0 && (
                <ul className="mt-1 list-disc pl-5 text-red-100" data-testid="banner-problems">
                  {banner.problems.map((p) => (
                    <li key={p}>{p}</li>
                  ))}
                </ul>
              )}
              {banner.more > 0 && <p className="mt-1 text-red-200/80">and {banner.more} more problem(s)</p>}
            </div>
            <button
              type="button"
              className="text-red-200 hover:text-white focus:outline-none focus-visible:ring-2 focus-visible:ring-red-300"
              aria-label="Dismiss error"
              onClick={() => setBanner(null)}
            >
              ✕
            </button>
          </div>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <TriageSidebar
          rings={result?.rings ?? []}
          nodes={result?.nodes ?? []}
          loading={loading}
          selectedRingId={selectedRingId}
          selectedAccountId={selectedAccountId}
          onSelectRing={onSelectRing}
          onSelectAccount={setSelectedAccountId}
          onDownloadRing={(id) => void onDownloadRing(id)}
        />

        <main
          id="investigation"
          tabIndex={-1}
          className="flex min-w-0 flex-1 flex-col gap-3 overflow-hidden p-3 focus:outline-none"
          aria-label="Investigation"
        >
          {!result && !loading ? (
            <p className="text-sm text-slate-400">Choose a dataset or upload a CSV to start an investigation.</p>
          ) : result ? (
            <>
              <div className="flex flex-wrap items-baseline gap-x-3 text-xs text-slate-400">
                <h2 className="text-sm font-semibold text-white">{datasetName}</h2>
                <span>
                  {formatCount(result.summary.total_transactions)} transactions ·{" "}
                  {formatCount(result.summary.total_accounts)} accounts · analysed in{" "}
                  {Math.round(result.summary.processing_time_ms)} ms · model {result.summary.model_version}
                </span>
                {selectedRing && (
                  <span data-testid="ring-detail" className="text-slate-200">
                    Focus: {selectedRing.label} · {patternLabel(selectedRing.pattern_type)} ·{" "}
                    {selectedRing.account_ids.length} accounts · {formatInr(selectedRing.total_volume)}
                  </span>
                )}
                {result.summary.warnings.length > 0 && (
                  <span className="text-amber-300">{result.summary.warnings.join(" · ")}</span>
                )}
              </div>
              <ThresholdPanel current={result.summary.thresholds} busy={loading} onApply={onApplyThresholds} />
              <ReplayControls result={result} ringId={selectedRingId} onEpochChange={setReplayEpoch} />
              <FreezeSimulatorBar
                result={result}
                focusRingId={selectedRingId}
                picked={picked}
                onPickedChange={setPicked}
                pickMode={pickMode}
                onPickModeChange={setPickMode}
                onResult={setFreeze}
              />
              {notice && (
                <p role="status" className="text-xs text-amber-300">
                  {notice}
                </p>
              )}
              <div className="min-h-0 flex-1">
                <GraphCanvas
                  result={result}
                  selectedId={selectedAccountId}
                  focusRingId={selectedRingId}
                  onSelect={onGraphSelect}
                  replayEpoch={replayEpoch}
                  frozenIds={frozenIds}
                  blockedEdgeIds={blockedEdgeIds}
                  pickedIds={pickedIds}
                />
              </div>
            </>
          ) : (
            <div className="h-full motion-safe:animate-pulse rounded border border-border bg-panel" data-testid="graph-skeleton" />
          )}
        </main>
      </div>

      {result && selectedNode && (
        <NodeInspectorDrawer
          key={selectedNode.id}
          node={selectedNode}
          sessionId={result.session_id}
          ringLabel={ringLabelOf(selectedNode.ring_id)}
          onClose={() => setSelectedAccountId(null)}
          onSelectAccount={setSelectedAccountId}
          onFeedback={sendFeedback}
        />
      )}
    </div>
  );
}
