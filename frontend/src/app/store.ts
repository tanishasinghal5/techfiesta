/**
 * Global app store: dataset, analysis result, thresholds, saved cases, freeze set, toasts.
 * A tiny external store read through useSyncExternalStore with selectors, so a page only
 * re-renders when the slice it reads changes. Durable slices are mirrored to localStorage.
 */
import { useSyncExternalStore } from "react";

import { describeProblem } from "../lib/format";
import { ApiError, api, isAbortError } from "../services/apiClient";
import type {
  AnalysisResult,
  FreezeResponse,
  PresetInfo,
  SavedCase,
  StoredSource,
  Summary,
  ThresholdsOut,
  Verdict,
} from "../types/api";
import { applyFeedbackResponse } from "../lib/feedback";

export const DEFAULT_THRESHOLDS: ThresholdsOut = {
  risk_threshold: 75,
  dwell_threshold_mins: 10,
  pass_through_threshold: 0.85,
};
export const DEFAULT_PRESET = "combined_demo";
export const MAX_FREEZE = 5;
/** Uploaded CSV text is kept for refresh-restore only when it is at most this size. */
const MAX_STORED_CSV = 2_500_000;

export type CaseStatus = SavedCase["status"];
export const CASE_STATUSES: { id: CaseStatus; label: string }[] = [
  { id: "NEW", label: "New" },
  { id: "UNDER_REVIEW", label: "Under review" },
  { id: "ESCALATED", label: "Escalated" },
  { id: "STR_FILED", label: "STR filed" },
];

export interface Toast {
  id: number;
  kind: "info" | "success" | "error";
  title: string;
  body?: string;
}

export interface ErrorInfo {
  title: string;
  problems: string[];
  code: string;
}

export interface State {
  auth: boolean;
  theme: "dark" | "light";
  presets: PresetInfo[] | null;
  source: StoredSource | null;
  thresholds: ThresholdsOut;
  result: AnalysisResult | null;
  previous: Summary | null;
  /** A full analysis (new dataset) is in flight. */
  analysing: boolean;
  /** A threshold re-score is in flight. */
  rescoring: boolean;
  restoring: boolean;
  error: ErrorInfo | null;
  backendDown: boolean;
  analysedAt: string | null;
  /** Saved case of each ring in the current analysis, by ring id. Kept by the server. */
  cases: Record<string, SavedCase>;
  freezeSet: string[];
  freezeResult: FreezeResponse | null;
  freezeRing: string | null;
  toasts: Toast[];
  sidebarCollapsed: boolean;
}

// --------------------------------------------------------------------------- persistence

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function write(key: string, value: unknown): void {
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage full or disabled: the app still works for this tab */
  }
}

function initialState(): State {
  const theme = (() => {
    try {
      return localStorage.getItem("mt.theme") === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  })();
  return {
    auth: read("mt.auth", false),
    theme,
    presets: null,
    source: read<StoredSource | null>("mt.source", null),
    thresholds: { ...DEFAULT_THRESHOLDS, ...read<Partial<ThresholdsOut>>("mt.thresholds", {}) },
    result: null,
    previous: null,
    analysing: false,
    rescoring: false,
    restoring: false,
    error: null,
    backendDown: false,
    analysedAt: null,
    cases: {},
    freezeSet: [],
    freezeResult: null,
    freezeRing: null,
    toasts: [],
    sidebarCollapsed: read("mt.sidebar", false),
  };
}

let state: State = initialState();
const listeners = new Set<() => void>();

export function getState(): State {
  return state;
}

export function setState(patch: Partial<State> | ((s: State) => Partial<State>)): void {
  const next = typeof patch === "function" ? patch(state) : patch;
  state = { ...state, ...next };
  for (const l of listeners) l();
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useStore<T>(selector: (s: State) => T): T {
  return useSyncExternalStore(subscribe, () => selector(state), () => selector(state));
}

/** Test helper: reset to a fresh state (reads localStorage again). */
export function resetStore(patch: Partial<State> = {}): void {
  state = { ...initialState(), ...patch };
  for (const l of listeners) l();
}

// --------------------------------------------------------------------------- helpers

export function sourceKey(source: StoredSource | null): string {
  if (!source) return "none";
  return source.kind === "preset" ? source.presetId : `upload:${source.name}`;
}

export function sourceLabel(source: StoredSource | null, presets: PresetInfo[] | null): string {
  if (!source) return "No dataset";
  if (source.kind === "upload") return source.name;
  return presets?.find((p) => p.id === source.presetId)?.name ?? source.presetId;
}

export function toErrorInfo(err: unknown): ErrorInfo {
  if (err instanceof ApiError) {
    return {
      title: err.message,
      problems: err.details.slice(0, 6).map(describeProblem),
      code: err.code,
    };
  }
  return { title: "Something went wrong. Please try again.", problems: [], code: "UNKNOWN" };
}

let toastSeq = 0;
export function toast(kind: Toast["kind"], title: string, body?: string): void {
  const id = ++toastSeq;
  setState((s) => ({ toasts: [...s.toasts.slice(-3), { id, kind, title, body }] }));
  window.setTimeout(() => dismissToast(id), kind === "error" ? 8000 : 5000);
}

export function dismissToast(id: number): void {
  setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

function noteNetwork(err: unknown): void {
  if (err instanceof ApiError && err.code === "NETWORK_ERROR") setState({ backendDown: true });
}

// --------------------------------------------------------------------------- actions

export function login(): void {
  write("mt.auth", true);
  setState({ auth: true });
}

export function logout(): void {
  write("mt.auth", null);
  setState({ auth: false });
}

export function setTheme(theme: "dark" | "light"): void {
  try {
    localStorage.setItem("mt.theme", theme);
  } catch {
    /* ignore */
  }
  document.documentElement.dataset.theme = theme;
  setState({ theme });
}

export function toggleSidebar(): void {
  const next = !state.sidebarCollapsed;
  write("mt.sidebar", next);
  setState({ sidebarCollapsed: next });
}

export async function loadPresets(): Promise<void> {
  if (state.presets) return;
  try {
    const presets = await api.presets();
    setState({ presets, backendDown: false });
  } catch (err) {
    noteNetwork(err);
  }
}

export async function checkBackend(): Promise<boolean> {
  try {
    await api.health();
    setState({ backendDown: false });
    return true;
  } catch {
    setState({ backendDown: true });
    return false;
  }
}

function fileFromSource(source: StoredSource): File | null {
  if (source.kind !== "upload" || source.csv === null) return null;
  return new File([source.csv], source.name, { type: "text/csv" });
}

async function fetchAnalysis(
  source: StoredSource,
  thresholds: ThresholdsOut,
  signal?: AbortSignal,
  file?: File,
): Promise<AnalysisResult> {
  if (source.kind === "preset") {
    return api.analyze({ preset_id: source.presetId, thresholds }, signal);
  }
  const upload = file ?? fileFromSource(source);
  if (!upload) throw new ApiError("SOURCE_UNAVAILABLE", 0, "The uploaded file is no longer available. Upload it again.");
  return api.upload(upload, thresholds, signal);
}

/**
 * Run a full analysis for a dataset. The intake page drives the progress view from the
 * returned promise; the store keeps the result, and the source.
 */
/** Each run takes a number; only the newest run may commit its result (a slow refresh-restore
 * finishing after a newer run must not overwrite it). */
let runSeq = 0;

export async function runAnalysis(
  source: StoredSource,
  options: { signal?: AbortSignal; file?: File } = {},
): Promise<AnalysisResult> {
  const seq = ++runSeq;
  setState({ analysing: true, error: null });
  try {
    const result = await fetchAnalysis(source, state.thresholds, options.signal, options.file);
    if (seq !== runSeq) return result;
    const cases = await casesFor(result.session_id);
    if (seq !== runSeq) return result;
    const stored: StoredSource =
      source.kind === "upload" && source.csv !== null && source.csv.length > MAX_STORED_CSV
        ? { ...source, csv: null }
        : source;
    write("mt.source", stored);
    setState({
      result,
      source: stored,
      previous: null,
      analysedAt: new Date().toISOString(),
      backendDown: false,
      freezeSet: [],
      freezeResult: null,
      freezeRing: null,
      cases,
    });
    return result;
  } catch (err) {
    if (!isAbortError(err) && seq === runSeq) {
      noteNetwork(err);
      setState({ error: toErrorInfo(err) });
    }
    throw err;
  } finally {
    if (seq === runSeq) setState({ analysing: false });
  }
}

/** Re-run the stored source after a refresh (or an expired session). */
export async function restore(): Promise<void> {
  const { source, result, restoring } = state;
  if (!source || result || restoring) return;
  if (source.kind === "upload" && source.csv === null) return;
  setState({ restoring: true });
  try {
    await runAnalysis(source);
  } catch {
    /* error state already recorded */
  } finally {
    setState({ restoring: false });
  }
}

function isExpired(err: unknown): boolean {
  return err instanceof ApiError && err.status === 404 && err.code === "SESSION_NOT_FOUND";
}

/**
 * Call a session-scoped endpoint; if the backend evicted the session (LRU of 5), re-run the
 * analysis once with the same source and thresholds, then retry against the new session.
 */
export async function withSession<T>(fn: (sessionId: string) => Promise<T>): Promise<T> {
  const current = state.result;
  if (!current) throw new ApiError("NO_ANALYSIS", 0, "Run an analysis first.");
  try {
    return await fn(current.session_id);
  } catch (err) {
    noteNetwork(err);
    if (!isExpired(err) || !state.source) throw err;
    const fresh = await fetchAnalysis(state.source, state.thresholds);
    setState({ result: fresh, cases: await casesFor(fresh.session_id) });
    return fn(fresh.session_id);
  }
}

function highCount(r: AnalysisResult): number {
  return r.nodes.filter((n) => n.risk_tier === "HIGH").length;
}

function diffLine(label: string, before: number, after: number): string | null {
  return before === after ? null : `${label} ${before} → ${after}`;
}

/** Apply new thresholds: re-score the session (no graph rebuild) and toast the diff. */
export async function applyThresholds(next: ThresholdsOut): Promise<void> {
  const before = state.result?.summary ?? null;
  const highBefore = state.result ? highCount(state.result) : 0;
  write("mt.thresholds", next);
  setState({ thresholds: next });
  if (!state.result) return;
  setState({ rescoring: true });
  try {
    const result = await withSession((sid) => api.analyze({ session_id: sid, thresholds: next }));
    setState({ result, previous: before, analysedAt: new Date().toISOString(), freezeResult: null, cases: await casesFor(result.session_id) });
    if (before) {
      const a = result.summary;
      const lines = [
        diffLine("Flagged accounts", before.flagged_accounts, a.flagged_accounts),
        diffLine("Fraud rings", before.detected_rings, a.detected_rings),
        diffLine("Circular loops", before.detected_cycles, a.detected_cycles),
        diffLine("High-risk accounts", highBefore, highCount(result)),
      ].filter(Boolean);
      toast("success", "Recalculated", lines.length ? lines.join(" · ") : "No change in flagged, high-risk, rings or loops");
    }
  } catch (err) {
    toast("error", "Recalculation failed", toErrorInfo(err).title);
  } finally {
    setState({ rescoring: false });
  }
}

/** Saved cases of an analysis, fetched before it is shown so no page flashes an empty case. */
async function casesFor(sessionId: string): Promise<Record<string, SavedCase>> {
  try {
    return (await api.sessionCases(sessionId)).cases;
  } catch (err) {
    toast("error", "Saved cases could not be loaded", toErrorInfo(err).title);
    return {};
  }
}

/** Save a ring's status or notes. Returns false (with a toast) when it was not saved. */
export async function saveCase(ringId: string, patch: { status?: CaseStatus; notes?: string }): Promise<boolean> {
  const dataset = sourceKey(state.source);
  try {
    const saved = await withSession((sid) => api.saveCase(sid, ringId, patch));
    if (sourceKey(state.source) === dataset) setState((s) => ({ cases: { ...s.cases, [ringId]: saved } }));
    return true;
  } catch (err) {
    toast("error", "The case was not saved", toErrorInfo(err).title);
    return false;
  }
}

/** Notes written before cases moved to the server (v1.2) stay in this browser under this key. */
export function browserNote(source: StoredSource | null, ringId: string): string {
  const old = read<Record<string, { notes?: string }>>("mt.cases", {});
  return old[`${sourceKey(source)}::${ringId}`]?.notes ?? "";
}

export function addToFreeze(id: string): boolean {
  if (state.freezeSet.includes(id)) return true;
  if (state.freezeSet.length >= MAX_FREEZE) {
    toast("error", `Freeze set is full (${MAX_FREEZE} accounts)`, "Remove an account before adding another.");
    return false;
  }
  setState({ freezeSet: [...state.freezeSet, id], freezeResult: null });
  return true;
}

export function removeFromFreeze(id: string): void {
  setState({ freezeSet: state.freezeSet.filter((x) => x !== id), freezeResult: null });
}

export function setFreezeSet(ids: string[]): void {
  setState({ freezeSet: ids.slice(0, MAX_FREEZE), freezeResult: null });
}

export function clearFreeze(): void {
  setState({ freezeSet: [], freezeResult: null, freezeRing: null });
}

export async function runFreeze(ringId: string | null): Promise<void> {
  if (!state.freezeSet.length) return;
  const ids = [...state.freezeSet];
  try {
    const freezeResult = await withSession((sid) => api.simulateFreeze(sid, { account_ids: ids }));
    setState({ freezeResult, freezeRing: ringId });
  } catch (err) {
    toast("error", "Simulation failed", toErrorInfo(err).title);
  }
}

/** Save a verdict on the server. `quiet` skips the success toast (used by the review list). */
export async function sendFeedback(accountId: string, verdict: Verdict, quiet = false): Promise<boolean> {
  try {
    const response = await withSession((sid) => api.feedback(sid, { account_id: accountId, verdict }));
    const result = state.result;
    if (result) setState({ result: applyFeedbackResponse(result, response) });
    if (!quiet) toast("success", verdict === "FALSE_POSITIVE" ? "Marked as false positive" : "Confirmed as fraud", accountId);
    return true;
  } catch (err) {
    toast("error", "Feedback failed", toErrorInfo(err).title);
    return false;
  }
}
