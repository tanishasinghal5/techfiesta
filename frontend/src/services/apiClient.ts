/**
 * The single typed HTTP client. Every call goes through request<T>(), which supports
 * cancellation (AbortSignal), maps the backend error envelope to ApiError, and honours
 * VITE_API_BASE_URL (empty in development, where Vite proxies /api to :8000).
 */
import type {
  AnalysisResult,
  AnalyzeRequest,
  ErrorEnvelope,
  FeedbackRequest,
  FeedbackResponse,
  FreezeRequest,
  FreezeResponse,
  PresetInfo,
  ThresholdsIn,
  TrailResponse,
} from "../types/api";

export const API_BASE_URL: string = (import.meta.env.VITE_API_BASE_URL ?? "").replace(/\/+$/, "");

/** Client-side mirror of the server's upload cap (backend Limits.max_upload_bytes). */
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

export class ApiError extends Error {
  readonly code: string;
  readonly status: number;
  readonly details: unknown[];

  constructor(code: string, status: number, message: string, details: unknown[] = []) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

function isErrorEnvelope(value: unknown): value is ErrorEnvelope {
  if (typeof value !== "object" || value === null || !("error" in value)) return false;
  const error = (value as { error: unknown }).error;
  return (
    typeof error === "object" &&
    error !== null &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { message?: unknown }).message === "string"
  );
}

export interface RequestOptions {
  method?: "GET" | "POST";
  json?: unknown;
  body?: FormData;
  signal?: AbortSignal;
}

export async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { method = "GET", json, body, signal } = options;
  const headers: Record<string, string> = { Accept: "application/json" };
  let payload: BodyInit | undefined = body;
  if (json !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(json);
  }
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, { method, headers, body: payload, signal });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiError("NETWORK_ERROR", 0, "Cannot reach the MuleTrace API. Is the backend running?");
  }
  let data: unknown = null;
  const text = await response.text();
  if (text) {
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      data = null;
    }
  }
  if (!response.ok) {
    if (isErrorEnvelope(data)) {
      const { code, message, details } = data.error;
      throw new ApiError(code, response.status, message, Array.isArray(details) ? details : []);
    }
    throw new ApiError("HTTP_ERROR", response.status, `Request failed with status ${response.status}`);
  }
  if (data === null) {
    throw new ApiError("BAD_RESPONSE", response.status, "The API returned an empty or invalid body");
  }
  return data as T;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

// --------------------------------------------------------------------------- endpoints

export const api = {
  presets: (signal?: AbortSignal) => request<PresetInfo[]>("/api/presets", { signal }),

  analyze: (body: AnalyzeRequest, signal?: AbortSignal) =>
    request<AnalysisResult>("/api/analyze", { method: "POST", json: body, signal }),

  upload: (file: File, thresholds?: ThresholdsIn, signal?: AbortSignal) => {
    const form = new FormData();
    form.append("file", file, file.name);
    if (thresholds) {
      for (const [key, value] of Object.entries(thresholds)) {
        if (value !== null && value !== undefined) form.append(key, String(value));
      }
    }
    return request<AnalysisResult>("/api/upload", { method: "POST", body: form, signal });
  },

  trail: (sessionId: string, accountId: string, maxDepth = 5, signal?: AbortSignal) =>
    request<TrailResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/nodes/${encodeURIComponent(accountId)}/trail?max_depth=${maxDepth}`,
      { signal },
    ),

  simulateFreeze: (sessionId: string, body: FreezeRequest, signal?: AbortSignal) =>
    request<FreezeResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/simulate-freeze`, {
      method: "POST",
      json: body,
      signal,
    }),

  feedback: (sessionId: string, body: FeedbackRequest, signal?: AbortSignal) =>
    request<FeedbackResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/feedback`, {
      method: "POST",
      json: body,
      signal,
    }),
};

/** Client-side upload checks before any network call: .csv extension and the 10 MB cap. */
export function validateCsvFile(file: File): string | null {
  if (!/\.csv$/i.test(file.name)) return "Only .csv files can be analysed.";
  if (file.size === 0) return "The file is empty.";
  if (file.size > MAX_UPLOAD_BYTES) return "The file is larger than the 10 MB limit.";
  return null;
}
