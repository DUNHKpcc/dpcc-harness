/**
 * Lists model ids from an OpenAI-compatible `/v1/models` endpoint. Shared by the
 * account panel (DPCC account models) and the Current Config panel (per-engine
 * effective-upstream models).
 */

import { extractErrorMessage } from "./error-utils";

const REQUEST_TIMEOUT_MS = 8_000;

export type UpstreamModelErrorCode =
  | "upstream_timeout"
  | "upstream_rate_limited"
  | "upstream_bad_gateway"
  | "upstream_service_unavailable"
  | "upstream_gateway_timeout"
  | "upstream_http_error"
  | "upstream_network_error"
  | "invalid_response";

export interface UpstreamModelFetchResult {
  models: string[];
  error: string | null;
  /** Explicit per-model token capacity, when supplied by the upstream. */
  contextWindows?: Record<string, number>;
  errorCode?: UpstreamModelErrorCode;
  httpStatus?: number;
  retryAfterMs?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const MAX_UPSTREAM_ERROR_DETAIL = 300;

function sanitizeUpstreamErrorDetail(raw: string): string | undefined {
  const cleaned = raw
    .replace(/((?:authorization|proxy-authorization)\s*[:=]\s*)(?:bearer|basic)\s+[^\s,;"]+/gi, "$1[REDACTED]")
    .replace(/((?:api[-_]?key|access[-_]?token|refresh[-_]?token|password|secret)\s*[:=]\s*)[^\s,;&]+/gi, "$1[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_UPSTREAM_ERROR_DETAIL
    ? `${cleaned.slice(0, MAX_UPSTREAM_ERROR_DETAIL - 1)}…`
    : cleaned;
}

function extractUpstreamHttpErrorDetail(rawBody: string): string | undefined {
  const trimmed = rawBody.trim();
  if (!trimmed) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isRecord(parsed)) {
      const nestedError = isRecord(parsed.error) ? parsed.error : undefined;
      const candidate = [
        nestedError?.message,
        typeof parsed.error === "string" ? parsed.error : undefined,
        parsed.message,
        parsed.detail,
      ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
      if (candidate) return sanitizeUpstreamErrorDetail(candidate);
    }
  } catch {
    /* non-JSON body — fall back to plain text below */
  }
  if (/^<!doctype\s+html|^<html\b/i.test(trimmed)) return undefined;
  return sanitizeUpstreamErrorDetail(trimmed);
}

function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Math.min(Number(value) * 1000, 60_000);
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return undefined;
  return Math.max(0, Math.min(timestamp - Date.now(), 60_000));
}

/** Normalize to a host root with no trailing slash or `/v1` suffix. */
export function normalizeModelsRoot(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/, "");
}

/** GET {root}/v1/models with a bearer token. Returns ids + an error string on failure. */
export async function fetchUpstreamModels(
  baseUrl: string,
  token: string,
): Promise<UpstreamModelFetchResult> {
  const root = normalizeModelsRoot(baseUrl);
  if (!root) return { models: [], error: "no_endpoint" };
  if (!token) return { models: [], error: "no_token" };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${root}/v1/models`, {
      redirect: "error",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: controller.signal,
    });
    if (!res.ok) {
      const retryAfterMs = parseRetryAfterMs(res.headers?.get?.("retry-after") ?? null);
      const rawBody = typeof res.text === "function"
        ? await res.text().catch(() => "")
        : "";
      const detail = extractUpstreamHttpErrorDetail(rawBody);
      const statusText = (res.statusText ?? "").trim();
      const baseError = statusText ? `${res.status} ${statusText}` : String(res.status);
      const errorCode = res.status === 429
        ? "upstream_rate_limited"
        : res.status === 502
          ? "upstream_bad_gateway"
          : res.status === 503
            ? "upstream_service_unavailable"
            : res.status === 504
              ? "upstream_gateway_timeout"
              : "upstream_http_error";
      return {
        models: [],
        error: detail ? `${baseError}: ${detail}` : baseError,
        errorCode,
        httpStatus: res.status,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
    const body: unknown = await res.json();
    if (!isRecord(body) || !Array.isArray(body.data)) {
      return { models: [], error: "invalid_response" };
    }
    const models = body.data
      .filter(isRecord)
      .map((model) => (typeof model.id === "string" ? model.id : ""))
      .filter(Boolean);
    const contextWindows: Record<string, number> = Object.create(null);
    for (const model of body.data.filter(isRecord)) {
      if (typeof model.id !== "string" || !model.id) continue;
      const capacity = [model.context_window, model.contextWindow, model.context_length]
        .find((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0);
      if (typeof capacity === "number") contextWindows[model.id] = capacity;
    }
    return {
      models, error: null,
      ...(Object.keys(contextWindows).length > 0 ? { contextWindows } : {}),
    };
  } catch (e) {
    const timedOut = controller.signal.aborted;
    return {
      models: [],
      error: timedOut ? "Upstream model catalog request timed out" : extractErrorMessage(e),
      errorCode: timedOut ? "upstream_timeout" : "upstream_network_error",
    };
  } finally {
    clearTimeout(timeout);
  }
}
