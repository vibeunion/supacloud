import type { ProjectLogEntry } from "./project-logs";

export type TraceServiceLane =
  | "gateway"
  | "functions"
  | "command"
  | "database"
  | "pgmq"
  | "auth"
  | "api"
  | "storage"
  | "other";

export interface TraceSpanItem {
  id: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  service: string;
  lane: TraceServiceLane;
  name: string;
  timestamp: string;
  startMs: number;
  offsetMs: number;
  durationMs: number;
  leftPercent: number;
  widthPercent: number;
  depth: number;
  severity: ProjectLogEntry["severity"];
  rawMessage: string;
}

export interface TraceGroup {
  traceId: string;
  startedAt: string;
  totalDurationMs: number;
  spanCount: number;
  hasErrors: boolean;
  services: string[];
  spans: TraceSpanItem[];
}

const TRACEPARENT_IN_TEXT = /00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}/i;
const TRACE_ID_IN_TEXT = /(?:trace_id|traceId)["'=:\s]+([0-9a-f]{16,32}|[A-Za-z0-9._:-]{6,64})/i;
const REQUEST_ID_IN_TEXT = /(?:request_id|requestId|x-request-id)["'=:\s]+([A-Za-z0-9._:-]{4,64})/i;

function classifyLane(service: string, message: string): TraceServiceLane {
  const s = service.toLowerCase();
  const m = message.toLowerCase();
  if (s.includes("gateway")) return "gateway";
  if (s.includes("function") || m.includes("edge-runtime")) return "functions";
  if (s.includes("command") || m.includes("supacloud_commands")) return "command";
  if (s.includes("pgmq") || m.includes("pgmq.")) return "pgmq";
  if (s.includes("database") || s.includes("postgres") || m.includes("sql")) return "database";
  if (s.includes("auth") || s.includes("gotrue")) return "auth";
  if (s.includes("storage")) return "storage";
  if (s.includes("api") || s.includes("postrust")) return "api";
  return "other";
}

function tryParseJsonSpan(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    return null;
  }
  return null;
}

/** Extracts `traceId`, `spanId`, `parentSpanId`, duration and span name from a log entry. */
export function extractTraceMetadata(entry: ProjectLogEntry): {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  durationMs: number;
} | null {
  const json = tryParseJsonSpan(entry.event_message);
  if (json) {
    const traceId = typeof json.trace_id === "string" && json.trace_id
      ? json.trace_id
      : typeof json.traceId === "string" && json.traceId
        ? json.traceId
        : typeof json.request_id === "string" && json.request_id
          ? json.request_id
          : null;
    const tp = typeof json.traceparent === "string" ? TRACEPARENT_IN_TEXT.exec(json.traceparent) : null;
    const resolvedTraceId = tp ? tp[1]!.toLowerCase() : traceId;
    if (resolvedTraceId) {
      const spanId = typeof json.span_id === "string" && json.span_id
        ? json.span_id
        : typeof json.spanId === "string" && json.spanId
          ? json.spanId
          : tp?.[2]?.toLowerCase() ?? entry.id.slice(0, 16);
      const parentSpanId = typeof json.parent_span_id === "string" && json.parent_span_id
        ? json.parent_span_id
        : typeof json.parentSpanId === "string" && json.parentSpanId
          ? json.parentSpanId
          : undefined;
      const durationMs = typeof json.duration_ms === "number" && Number.isFinite(json.duration_ms)
        ? Math.max(0, json.duration_ms)
        : typeof json.durationMs === "number" && Number.isFinite(json.durationMs)
          ? Math.max(0, json.durationMs)
          : 1;
      const name = typeof json.span_name === "string" && json.span_name
        ? json.span_name
        : typeof json.route === "string" && json.route
          ? `${typeof json.method === "string" ? `${json.method} ` : ""}${json.route}`
          : typeof json.event === "string" && json.event
            ? json.event
            : entry.service;
      return {
        traceId: resolvedTraceId,
        spanId,
        ...(parentSpanId ? { parentSpanId } : {}),
        name,
        durationMs,
      };
    }
  }

  const tpMatch = TRACEPARENT_IN_TEXT.exec(entry.event_message);
  if (tpMatch) {
    const durMatch = /duration(?:_ms|Ms)?["'=:\s]+([0-9]+(?:\.[0-9]+)?)/i.exec(entry.event_message);
    return {
      traceId: tpMatch[1]!.toLowerCase(),
      spanId: tpMatch[2]!.toLowerCase(),
      name: entry.event_message.slice(0, 64),
      durationMs: durMatch ? Math.max(1, Number(durMatch[1])) : 1,
    };
  }

  const traceMatch = TRACE_ID_IN_TEXT.exec(entry.event_message) ?? REQUEST_ID_IN_TEXT.exec(entry.event_message);
  if (traceMatch) {
    const durMatch = /duration(?:_ms|Ms)?["'=:\s]+([0-9]+(?:\.[0-9]+)?)/i.exec(entry.event_message);
    return {
      traceId: traceMatch[1]!,
      spanId: entry.id.slice(0, 16),
      name: entry.event_message.slice(0, 64),
      durationMs: durMatch ? Math.max(1, Number(durMatch[1])) : 1,
    };
  }

  return null;
}

/** Groups log entries into chronological OpenTelemetry-style Trace Waterfall trees. */
export function buildTraceWaterfalls(entries: readonly ProjectLogEntry[]): TraceGroup[] {
  const byTrace = new Map<string, Array<{ entry: ProjectLogEntry; meta: NonNullable<ReturnType<typeof extractTraceMetadata>>; ts: number }>>();

  for (const entry of entries) {
    const meta = extractTraceMetadata(entry);
    if (!meta) continue;
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) continue;
    const list = byTrace.get(meta.traceId) ?? [];
    list.push({ entry, meta, ts });
    byTrace.set(meta.traceId, list);
  }

  const groups: TraceGroup[] = [];
  for (const [traceId, items] of byTrace.entries()) {
    items.sort((a, b) => a.ts - b.ts);
    const minStart = Math.min(...items.map((item) => item.ts));
    const maxEnd = Math.max(...items.map((item) => item.ts + Math.max(1, item.meta.durationMs)));
    const totalDurationMs = Math.max(1, Math.round((maxEnd - minStart) * 100) / 100);

    const spanDepth = new Map<string, number>();
    const bySpanId = new Map(items.map((item) => [item.meta.spanId, item]));
    const computeDepth = (spanId: string, seen = new Set<string>()): number => {
      if (spanDepth.has(spanId)) return spanDepth.get(spanId)!;
      if (seen.has(spanId)) return 0;
      seen.add(spanId);
      const item = bySpanId.get(spanId);
      const parentId = item?.meta.parentSpanId;
      const depth = parentId && bySpanId.has(parentId) ? computeDepth(parentId, seen) + 1 : 0;
      spanDepth.set(spanId, depth);
      return depth;
    };

    const spans: TraceSpanItem[] = items.map((item) => {
      const offsetMs = Math.max(0, item.ts - minStart);
      const durationMs = Math.max(1, Math.round(item.meta.durationMs * 100) / 100);
      const leftPercent = Math.min(96, Math.max(0, (offsetMs / totalDurationMs) * 100));
      const widthPercent = Math.min(100 - leftPercent, Math.max(2, (durationMs / totalDurationMs) * 100));
      return {
        id: item.entry.id,
        traceId,
        spanId: item.meta.spanId,
        ...(item.meta.parentSpanId ? { parentSpanId: item.meta.parentSpanId } : {}),
        service: item.entry.service,
        lane: classifyLane(item.entry.service, item.entry.event_message),
        name: item.meta.name,
        timestamp: item.entry.timestamp,
        startMs: item.ts,
        offsetMs,
        durationMs,
        leftPercent,
        widthPercent,
        depth: computeDepth(item.meta.spanId),
        severity: item.entry.severity,
        rawMessage: item.entry.event_message,
      };
    });

    const services = [...new Set(spans.map((s) => s.service))];
    groups.push({
      traceId,
      startedAt: new Date(minStart).toISOString(),
      totalDurationMs,
      spanCount: spans.length,
      hasErrors: spans.some((s) => s.severity === "error"),
      services,
      spans,
    });
  }

  return groups.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

export function normalizeNativeTraceGroups(raw: unknown): TraceGroup[] {
  if (!Array.isArray(raw)) return [];
  const groups: TraceGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Partial<TraceGroup>;
    if (typeof obj.traceId !== "string" || !Array.isArray(obj.spans) || obj.spans.length === 0) continue;
    groups.push({
      traceId: obj.traceId,
      startedAt: typeof obj.startedAt === "string" ? obj.startedAt : new Date().toISOString(),
      totalDurationMs: typeof obj.totalDurationMs === "number" ? obj.totalDurationMs : 1,
      spanCount: obj.spans.length,
      hasErrors: Boolean(obj.hasErrors),
      services: Array.isArray(obj.services) ? obj.services.map(String) : [],
      spans: obj.spans,
    });
  }
  return groups;
}

export function mergeTraceGroups(
  nativeGroups: readonly TraceGroup[],
  logGroups: readonly TraceGroup[],
): TraceGroup[] {
  const byId = new Map<string, TraceGroup>();
  for (const g of logGroups) {
    byId.set(g.traceId, g);
  }
  for (const g of nativeGroups) {
    // Prefer richer native OTLP spans when traceId exists in both stores.
    byId.set(g.traceId, g);
  }
  return [...byId.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}
