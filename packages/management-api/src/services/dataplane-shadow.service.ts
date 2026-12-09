import { normalizeProjectConfig } from "../utils/project-config";

export interface DataPlaneShadowConfig {
  enabled: boolean;
  sample_rate: number;
  timeout_ms: number;
}

export type ShadowSurface = "rest" | "graphql";

export type ShadowMismatchReason =
  | "status_mismatch"
  | "content_type_mismatch"
  | "content_range_mismatch"
  | "content_profile_mismatch"
  | "body_mismatch";

export interface ShadowResponseSnapshot {
  status: number;
  contentType?: string | null;
  contentRange?: string | null;
  contentProfile?: string | null;
  bodyText: string;
}

export interface ShadowComparisonOutcome {
  matched: boolean;
  reasons: ShadowMismatchReason[];
}

export interface ShadowDiffSummary {
  surface: ShadowSurface;
  method: string;
  pathname: string;
  primary_status: number;
  shadow_status: number | null;
  reasons: ShadowMismatchReason[];
  error?: string;
  primary_duration_ms: number;
  shadow_duration_ms: number;
  timestamp: string;
}

export interface DataPlaneShadowReport {
  total: number;
  matched: number;
  mismatched: number;
  errors: number;
  last_observed_at: string | null;
  last_mismatch_at: string | null;
  recent_diffs: ShadowDiffSummary[];
}

const DEFAULT_SHADOW_SAMPLE_RATE = 1;
const DEFAULT_SHADOW_TIMEOUT_MS = 3_000;
const MIN_SHADOW_TIMEOUT_MS = 200;
const MAX_SHADOW_TIMEOUT_MS = 10_000;
const MAX_RECENT_DIFFS = 50;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailers",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

interface MutableShadowReport {
  total: number;
  matched: number;
  mismatched: number;
  errors: number;
  last_observed_at: string | null;
  last_mismatch_at: string | null;
  recent_diffs: ShadowDiffSummary[];
}

const shadowReports = new Map<string, MutableShadowReport>();

function getOrCreateReport(projectRef: string): MutableShadowReport {
  let report = shadowReports.get(projectRef);
  if (!report) {
    report = {
      total: 0,
      matched: 0,
      mismatched: 0,
      errors: 0,
      last_observed_at: null,
      last_mismatch_at: null,
      recent_diffs: [],
    };
    shadowReports.set(projectRef, report);
  }
  return report;
}

export function parseDataPlaneShadowConfig(projectConfig: unknown): DataPlaneShadowConfig {
  const cfg = normalizeProjectConfig(projectConfig);
  const raw = cfg["dataplane_shadow"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      enabled: false,
      sample_rate: DEFAULT_SHADOW_SAMPLE_RATE,
      timeout_ms: DEFAULT_SHADOW_TIMEOUT_MS,
    };
  }
  const record = raw as Record<string, unknown>;
  const enabled = record["enabled"] === true;

  const rawRate = Number(record["sample_rate"]);
  const sample_rate = Number.isFinite(rawRate)
    ? Math.min(1, Math.max(0, rawRate))
    : DEFAULT_SHADOW_SAMPLE_RATE;

  const rawTimeout = Number(record["timeout_ms"]);
  const timeout_ms = Number.isFinite(rawTimeout)
    ? Math.min(MAX_SHADOW_TIMEOUT_MS, Math.max(MIN_SHADOW_TIMEOUT_MS, Math.trunc(rawTimeout)))
    : DEFAULT_SHADOW_TIMEOUT_MS;

  return { enabled, sample_rate, timeout_ms };
}

export function isShadowEligibleRestRequest(method: string): boolean {
  const upper = method.toUpperCase();
  return upper === "GET" || upper === "HEAD";
}

export function isShadowEligibleGraphqlRequest(
  method: string,
  operationType?: string | null,
): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET") return true;
  if (upper === "POST" && operationType === "query") return true;
  return false;
}

export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

function normalizeMediaType(value: string | null | undefined): string {
  if (!value) return "";
  return value.split(";")[0]?.trim().toLowerCase() ?? "";
}

function normalizeHeader(value: string | null | undefined): string {
  return value ? value.trim() : "";
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(trimmed) as unknown };
  } catch {
    return { ok: false };
  }
}

export function compareShadowResponses(
  primary: ShadowResponseSnapshot,
  shadow: ShadowResponseSnapshot,
): ShadowComparisonOutcome {
  const reasons: ShadowMismatchReason[] = [];

  if (primary.status !== shadow.status) {
    reasons.push("status_mismatch");
  }

  const primaryType = normalizeMediaType(primary.contentType);
  const shadowType = normalizeMediaType(shadow.contentType);
  if (primaryType !== shadowType) {
    reasons.push("content_type_mismatch");
  }

  if (normalizeHeader(primary.contentRange) !== normalizeHeader(shadow.contentRange)) {
    reasons.push("content_range_mismatch");
  }

  if (normalizeHeader(primary.contentProfile) !== normalizeHeader(shadow.contentProfile)) {
    reasons.push("content_profile_mismatch");
  }

  const primaryJson = tryParseJson(primary.bodyText);
  const shadowJson = tryParseJson(shadow.bodyText);
  if (primaryJson.ok && shadowJson.ok) {
    const a = JSON.stringify(canonicalizeJsonValue(primaryJson.value));
    const b = JSON.stringify(canonicalizeJsonValue(shadowJson.value));
    if (a !== b) reasons.push("body_mismatch");
  } else if (primary.bodyText !== shadow.bodyText) {
    reasons.push("body_mismatch");
  }

  return {
    matched: reasons.length === 0,
    reasons,
  };
}

function sanitizePathname(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl, "http://localhost");
    return parsed.pathname.slice(0, 200);
  } catch {
    return "/";
  }
}

export function recordShadowObservation(
  projectRef: string,
  entry: {
    surface: ShadowSurface;
    method: string;
    pathname: string;
    primaryStatus: number;
    shadowStatus: number | null;
    reasons: ShadowMismatchReason[];
    error?: string;
    primaryDurationMs: number;
    shadowDurationMs: number;
    timestamp?: string;
  },
): void {
  const report = getOrCreateReport(projectRef);
  const timestamp = entry.timestamp ?? new Date().toISOString();
  report.total += 1;
  report.last_observed_at = timestamp;

  if (entry.error) {
    report.errors += 1;
    report.last_mismatch_at = timestamp;
  } else if (entry.reasons.length === 0) {
    report.matched += 1;
  } else {
    report.mismatched += 1;
    report.last_mismatch_at = timestamp;
  }

  if (entry.error || entry.reasons.length > 0) {
    const summary: ShadowDiffSummary = {
      surface: entry.surface,
      method: entry.method.toUpperCase(),
      pathname: sanitizePathname(entry.pathname),
      primary_status: entry.primaryStatus,
      shadow_status: entry.shadowStatus,
      reasons: [...entry.reasons],
      ...(entry.error ? { error: entry.error.slice(0, 240) } : {}),
      primary_duration_ms: Math.max(0, Math.round(entry.primaryDurationMs)),
      shadow_duration_ms: Math.max(0, Math.round(entry.shadowDurationMs)),
      timestamp,
    };
    report.recent_diffs.push(summary);
    if (report.recent_diffs.length > MAX_RECENT_DIFFS) {
      report.recent_diffs.splice(0, report.recent_diffs.length - MAX_RECENT_DIFFS);
    }
  }
}

export function getShadowReport(projectRef: string): DataPlaneShadowReport {
  const report = shadowReports.get(projectRef);
  if (!report) {
    return {
      total: 0,
      matched: 0,
      mismatched: 0,
      errors: 0,
      last_observed_at: null,
      last_mismatch_at: null,
      recent_diffs: [],
    };
  }
  return {
    total: report.total,
    matched: report.matched,
    mismatched: report.mismatched,
    errors: report.errors,
    last_observed_at: report.last_observed_at,
    last_mismatch_at: report.last_mismatch_at,
    recent_diffs: [...report.recent_diffs],
  };
}

export function resetShadowReport(projectRef: string): void {
  shadowReports.delete(projectRef);
}

export interface DispatchShadowComparisonInput {
  projectRef: string;
  surface: ShadowSurface;
  dataplanePort: number;
  shadowConfig: DataPlaneShadowConfig;
  method: string;
  targetPathWithSearch: string;
  requestHeaders: Headers;
  requestBodyText?: string;
  graphqlOperationType?: string | null;
  primarySnapshot: ShadowResponseSnapshot;
  primaryDurationMs: number;
  fetcher?: typeof fetch;
  randomFn?: () => number;
}

export async function dispatchReadOnlyShadowComparison(
  input: DispatchShadowComparisonInput,
): Promise<ShadowComparisonOutcome | null> {
  if (!input.shadowConfig.enabled || input.shadowConfig.sample_rate <= 0) {
    return null;
  }

  const eligible = input.surface === "rest"
    ? isShadowEligibleRestRequest(input.method)
    : isShadowEligibleGraphqlRequest(input.method, input.graphqlOperationType);
  if (!eligible) {
    return null;
  }

  const rng = input.randomFn ?? Math.random;
  if (input.shadowConfig.sample_rate < 1 && rng() > input.shadowConfig.sample_rate) {
    return null;
  }

  const normalizedPath = input.targetPathWithSearch.startsWith("/")
    ? input.targetPathWithSearch
    : `/${input.targetPathWithSearch}`;
  const shadowPath = input.surface === "rest"
    ? (normalizedPath.startsWith("/rest/v1") ? normalizedPath : `/rest/v1${normalizedPath}`)
    : (normalizedPath.startsWith("/graphql/v1") ? normalizedPath : `/graphql/v1${normalizedPath}`);
  const shadowUrl = `http://127.0.0.1:${input.dataplanePort}${shadowPath}`;

  const forwardedHeaders = new Headers();
  input.requestHeaders.forEach((value, key) => {
    if (!HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      forwardedHeaders.set(key, value);
    }
  });

  const fetcher = input.fetcher ?? fetch;
  const startedAt = performance.now();
  try {
    const methodUpper = input.method.toUpperCase();
    const shadowRes = await fetcher(shadowUrl, {
      method: methodUpper,
      headers: forwardedHeaders,
      ...(methodUpper === "POST" && input.requestBodyText !== undefined ? { body: input.requestBodyText } : {}),
      signal: AbortSignal.timeout(input.shadowConfig.timeout_ms),
    });
    const shadowBody = methodUpper === "HEAD" ? "" : await shadowRes.text();
    const shadowDurationMs = performance.now() - startedAt;
    const outcome = compareShadowResponses(input.primarySnapshot, {
      status: shadowRes.status,
      contentType: shadowRes.headers.get("content-type"),
      contentRange: shadowRes.headers.get("content-range"),
      contentProfile: shadowRes.headers.get("content-profile"),
      bodyText: shadowBody,
    });
    recordShadowObservation(input.projectRef, {
      surface: input.surface,
      method: methodUpper,
      pathname: shadowPath,
      primaryStatus: input.primarySnapshot.status,
      shadowStatus: shadowRes.status,
      reasons: outcome.reasons,
      primaryDurationMs: input.primaryDurationMs,
      shadowDurationMs,
    });
    return outcome;
  } catch (error: unknown) {
    const shadowDurationMs = performance.now() - startedAt;
    recordShadowObservation(input.projectRef, {
      surface: input.surface,
      method: input.method,
      pathname: shadowPath,
      primaryStatus: input.primarySnapshot.status,
      shadowStatus: null,
      reasons: [],
      error: error instanceof Error ? error.message : String(error),
      primaryDurationMs: input.primaryDurationMs,
      shadowDurationMs,
    });
    return null;
  }
}
