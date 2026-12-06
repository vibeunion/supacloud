import { logger } from "../utils/logger";

export type TraceQueryBackend =
  | "victoriatraces"
  | "jaeger"
  | "tempo"
  | "victorialogs_fallback";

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

export interface NativeTraceSpan {
  readonly id: string;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly service: string;
  readonly lane: TraceServiceLane;
  readonly name: string;
  readonly timestamp: string;
  readonly startMs: number;
  readonly offsetMs: number;
  readonly durationMs: number;
  readonly leftPercent: number;
  readonly widthPercent: number;
  readonly depth: number;
  readonly severity: "info" | "warning" | "error";
  readonly rawMessage: string;
  readonly attributes?: Readonly<Record<string, string | number | boolean>>;
}

export interface NativeTraceGroup {
  readonly traceId: string;
  readonly startedAt: string;
  readonly totalDurationMs: number;
  readonly spanCount: number;
  readonly hasErrors: boolean;
  readonly services: readonly string[];
  readonly spans: readonly NativeTraceSpan[];
}

export interface TraceQueryResult {
  readonly configured: boolean;
  readonly backend: TraceQueryBackend;
  readonly traces: readonly NativeTraceGroup[];
  readonly warning?: string;
}

export interface ProjectTraceQuery {
  readonly service?: string;
  readonly search?: string;
  readonly start?: string;
  readonly end?: string;
  readonly limit?: number;
}

export interface TraceQueryOptions {
  readonly endpoint?: string;
  readonly backend?: Exclude<TraceQueryBackend, "victorialogs_fallback">;
  readonly fetcher?: typeof fetch;
  readonly timeoutMs?: number;
}

function classifyLane(service: string, name: string): TraceServiceLane {
  const s = service.toLowerCase();
  const n = name.toLowerCase();
  if (s.includes("gateway") || n.startsWith("http.")) return "gateway";
  if (s.includes("function") || n.includes("edge-runtime")) return "functions";
  if (s.includes("command") || n.startsWith("command.")) return "command";
  if (s.includes("pgmq") || n.includes("pgmq")) return "pgmq";
  if (s.includes("database") || s.includes("postgres") || n.includes("sql")) return "database";
  if (s.includes("auth") || s.includes("gotrue")) return "auth";
  if (s.includes("storage")) return "storage";
  if (s.includes("api") || s.includes("postrust")) return "api";
  return "other";
}

function resolveTraceBackendConfig(options: TraceQueryOptions = {}): {
  endpoint: string;
  backend: Exclude<TraceQueryBackend, "victorialogs_fallback">;
} | null {
  if (options.endpoint) {
    const inferred = options.backend
      ?? (options.endpoint.includes("victoria") || options.endpoint.includes("/select/jaeger")
        ? "victoriatraces"
        : options.endpoint.includes("tempo")
          ? "tempo"
          : "jaeger");
    return { endpoint: options.endpoint.replace(/\/+$/, ""), backend: inferred };
  }

  const vt = process.env["VICTORIA_TRACES_URL"]?.trim();
  if (vt) return { endpoint: vt.replace(/\/+$/, ""), backend: "victoriatraces" };

  const otelQuery = process.env["OTEL_TRACES_QUERY_URL"]?.trim();
  if (otelQuery) {
    const backend = otelQuery.includes("tempo")
      ? "tempo"
      : otelQuery.includes("jaeger") && !otelQuery.includes("victoria")
        ? "jaeger"
        : "victoriatraces";
    return { endpoint: otelQuery.replace(/\/+$/, ""), backend };
  }

  const tempo = process.env["TEMPO_URL"]?.trim();
  if (tempo) return { endpoint: tempo.replace(/\/+$/, ""), backend: "tempo" };

  const jaeger = process.env["JAEGER_QUERY_URL"]?.trim();
  if (jaeger) return { endpoint: jaeger.replace(/\/+$/, ""), backend: "jaeger" };

  return null;
}

function parseJaegerTags(tags: unknown): {
  attrs: Record<string, string | number | boolean>;
  hasError: boolean;
} {
  const attrs: Record<string, string | number | boolean> = {};
  let hasError = false;
  if (!Array.isArray(tags)) return { attrs, hasError };
  for (const tag of tags) {
    if (!tag || typeof tag !== "object") continue;
    const t = tag as { key?: unknown; value?: unknown };
    if (typeof t.key !== "string") continue;
    if (typeof t.value === "string" || typeof t.value === "number" || typeof t.value === "boolean") {
      attrs[t.key] = t.value;
      if (t.key === "error" && (t.value === true || t.value === "true")) hasError = true;
      if (t.key === "otel.status_code" && t.value === "ERROR") hasError = true;
    }
  }
  return { attrs, hasError };
}

export function normalizeJaegerTraces(
  payload: unknown,
  projectRef: string,
): NativeTraceGroup[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];

  const groups: NativeTraceGroup[] = [];
  for (const rawTrace of data) {
    if (!rawTrace || typeof rawTrace !== "object") continue;
    const t = rawTrace as {
      traceID?: unknown;
      spans?: unknown;
      processes?: Record<string, { serviceName?: unknown }>;
    };
    const traceId = typeof t.traceID === "string" ? t.traceID : "";
    const rawSpans = Array.isArray(t.spans) ? t.spans : [];
    if (!traceId || rawSpans.length === 0) continue;

    const processes = t.processes ?? {};
    interface IntermediateSpan {
      spanId: string;
      parentSpanId?: string;
      service: string;
      name: string;
      startMs: number;
      durationMs: number;
      severity: "info" | "warning" | "error";
      attrs: Record<string, string | number | boolean>;
    }
    const items: IntermediateSpan[] = [];
    for (const entry of rawSpans) {
      if (!entry || typeof entry !== "object") continue;
      const sp = entry as {
        spanID?: unknown;
        operationName?: unknown;
        startTime?: unknown;
        duration?: unknown;
        processID?: unknown;
        references?: Array<{ refType?: unknown; spanID?: unknown }>;
        tags?: unknown;
      };
      const spanId = typeof sp.spanID === "string" ? sp.spanID : "";
      if (!spanId) continue;
      const startMicros = Number(sp.startTime ?? 0);
      const durMicros = Number(sp.duration ?? 0);
      const startMs = Number.isFinite(startMicros) ? startMicros / 1000 : Date.now();
      const durationMs = Math.max(0.1, Number.isFinite(durMicros) ? durMicros / 1000 : 1);
      const procId = typeof sp.processID === "string" ? sp.processID : "";
      const service = typeof processes[procId]?.serviceName === "string"
        ? String(processes[procId]!.serviceName)
        : "supacloud";
      const parentRef = Array.isArray(sp.references)
        ? sp.references.find((r) => r.refType === "CHILD_OF" && typeof r.spanID === "string")
        : undefined;
      const parsedTags = parseJaegerTags(sp.tags);
      items.push({
        spanId,
        parentSpanId: typeof parentRef?.spanID === "string" ? parentRef.spanID : undefined,
        service,
        name: typeof sp.operationName === "string" ? sp.operationName : "span",
        startMs,
        durationMs,
        severity: parsedTags.hasError ? "error" : "info",
        attrs: parsedTags.attrs,
      });
    }

    if (items.length === 0) continue;
    // Project-isolation guard: if spans carry supacloud.project_ref, keep only matching projectRef.
    const taggedProjects = items
      .map((item) => item.attrs["supacloud.project_ref"])
      .filter((v): v is string => typeof v === "string");
    if (taggedProjects.length > 0 && !taggedProjects.includes(projectRef)) {
      continue;
    }

    items.sort((a, b) => a.startMs - b.startMs);
    const minStart = Math.min(...items.map((item) => item.startMs));
    const maxEnd = Math.max(...items.map((item) => item.startMs + item.durationMs));
    const totalDurationMs = Math.max(1, Math.round((maxEnd - minStart) * 100) / 100);

    const bySpanId = new Map(items.map((item) => [item.spanId, item]));
    const depthCache = new Map<string, number>();
    const depthOf = (spanId: string, seen = new Set<string>()): number => {
      if (depthCache.has(spanId)) return depthCache.get(spanId)!;
      if (seen.has(spanId)) return 0;
      seen.add(spanId);
      const item = bySpanId.get(spanId);
      const parent = item?.parentSpanId;
      const d = parent && bySpanId.has(parent) ? depthOf(parent, seen) + 1 : 0;
      depthCache.set(spanId, d);
      return d;
    };

    const spans: NativeTraceSpan[] = items.map((item) => {
      const offsetMs = Math.max(0, Math.round((item.startMs - minStart) * 100) / 100);
      const durationMs = Math.max(0.1, Math.round(item.durationMs * 100) / 100);
      const leftPercent = Math.min(96, Math.max(0, (offsetMs / totalDurationMs) * 100));
      const widthPercent = Math.min(100 - leftPercent, Math.max(2, (durationMs / totalDurationMs) * 100));
      return {
        id: `${traceId}:${item.spanId}`,
        traceId,
        spanId: item.spanId,
        ...(item.parentSpanId ? { parentSpanId: item.parentSpanId } : {}),
        service: item.service,
        lane: classifyLane(item.service, item.name),
        name: item.name,
        timestamp: new Date(item.startMs).toISOString(),
        startMs: item.startMs,
        offsetMs,
        durationMs,
        leftPercent,
        widthPercent,
        depth: depthOf(item.spanId),
        severity: item.severity,
        rawMessage: JSON.stringify({
          schema: "supacloud.otlp-span.v1",
          service: item.service,
          span: item.name,
          duration_ms: durationMs,
          attributes: item.attrs,
        }),
        attributes: item.attrs,
      };
    });

    groups.push({
      traceId,
      startedAt: new Date(minStart).toISOString(),
      totalDurationMs,
      spanCount: spans.length,
      hasErrors: spans.some((s) => s.severity === "error"),
      services: [...new Set(spans.map((s) => s.service))],
      spans,
    });
  }

  return groups.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

function buildSearchParams(projectRef: string, query: ProjectTraceQuery): URLSearchParams {
  const params = new URLSearchParams();
  const limit = Math.min(100, Math.max(1, Math.trunc(query.limit ?? 30)));
  params.set("limit", String(limit));
  if (query.service && query.service !== "all") {
    params.set("service", query.service);
  }
  if (query.start) {
    const startMs = Date.parse(query.start);
    if (Number.isFinite(startMs)) params.set("start", String(Math.floor(startMs * 1000)));
  }
  if (query.end) {
    const endMs = Date.parse(query.end);
    if (Number.isFinite(endMs)) params.set("end", String(Math.floor(endMs * 1000)));
  }
  params.set("tags", JSON.stringify({ "supacloud.project_ref": projectRef }));
  if (query.search?.trim()) {
    params.set("operation", query.search.trim());
  }
  return params;
}

export async function queryProjectNativeTraces(
  projectRef: string,
  query: ProjectTraceQuery = {},
  options: TraceQueryOptions = {},
): Promise<TraceQueryResult> {
  const cfg = resolveTraceBackendConfig(options);
  if (!cfg) {
    return {
      configured: false,
      backend: "victorialogs_fallback",
      traces: [],
    };
  }

  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? 5_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (cfg.backend === "tempo") {
      const searchParams = new URLSearchParams({
        limit: String(Math.min(50, Math.max(1, Math.trunc(query.limit ?? 20)))),
        q: `{ resource.supacloud.project_ref="${projectRef}"${query.service && query.service !== "all" ? ` && resource.service.name="${query.service}"` : ""} }`,
      });
      const searchRes = await fetcher(`${cfg.endpoint}/api/search?${searchParams.toString()}`, {
        signal: controller.signal,
      });
      if (!searchRes.ok) {
        return {
          configured: true,
          backend: "tempo",
          traces: [],
          warning: `Tempo search returned HTTP ${searchRes.status}`,
        };
      }
      const searchPayload = (await searchRes.json()) as {
        traces?: Array<{
          traceID?: string;
          rootServiceName?: string;
          rootTraceName?: string;
          startTimeUnixNano?: string;
          durationMs?: number;
        }>;
      };
      const summaries = Array.isArray(searchPayload.traces) ? searchPayload.traces : [];
      const traces: NativeTraceGroup[] = summaries
        .filter((item) => typeof item.traceID === "string" && item.traceID.length > 0)
        .map((item) => {
          const traceId = item.traceID!;
          const ns = Number(item.startTimeUnixNano ?? 0);
          const startMs = Number.isFinite(ns) && ns > 0 ? ns / 1_000_000 : Date.now();
          const durMs = Math.max(1, Number(item.durationMs ?? 1));
          const svc = item.rootServiceName || "supacloud";
          const name = item.rootTraceName || "trace";
          return {
            traceId,
            startedAt: new Date(startMs).toISOString(),
            totalDurationMs: durMs,
            spanCount: 1,
            hasErrors: false,
            services: [svc],
            spans: [
              {
                id: `${traceId}:root`,
                traceId,
                spanId: traceId.slice(0, 16),
                service: svc,
                lane: classifyLane(svc, name),
                name,
                timestamp: new Date(startMs).toISOString(),
                startMs,
                offsetMs: 0,
                durationMs: durMs,
                leftPercent: 0,
                widthPercent: 100,
                depth: 0,
                severity: "info",
                rawMessage: JSON.stringify({ schema: "supacloud.tempo-trace.v1", trace_id: traceId, service: svc, name, duration_ms: durMs }),
              },
            ],
          };
        });
      return { configured: true, backend: "tempo", traces };
    }

    const basePath = cfg.backend === "victoriatraces" && !cfg.endpoint.includes("/select/jaeger")
      ? `${cfg.endpoint}/select/jaeger/api/traces`
      : `${cfg.endpoint}/api/traces`;
    const params = buildSearchParams(projectRef, query);
    const res = await fetcher(`${basePath}?${params.toString()}`, {
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        configured: true,
        backend: cfg.backend,
        traces: [],
        warning: `${cfg.backend} query returned HTTP ${res.status}`,
      };
    }
    const json = (await res.json()) as unknown;
    let traces = normalizeJaegerTraces(json, projectRef);
    if (query.search?.trim()) {
      const q = query.search.trim().toLowerCase();
      traces = traces.filter(
        (tr) => tr.traceId.toLowerCase().includes(q)
          || tr.spans.some((sp) => sp.name.toLowerCase().includes(q) || sp.service.toLowerCase().includes(q)),
      );
    }
    return {
      configured: true,
      backend: cfg.backend,
      traces,
    };
  } catch (error) {
    logger.warn("[TraceQuery] Native trace backend unavailable; falling back to VictoriaLogs", {
      backend: cfg.backend,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      configured: true,
      backend: cfg.backend,
      traces: [],
      warning: error instanceof Error ? error.message : String(error),
    };
  } finally {
    clearTimeout(timer);
  }
}
