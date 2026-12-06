import type { TraceSpan } from "./tracing";

export interface EmittedTraceSpan extends TraceSpan {
  startedAtMs: number;
  functionId?: string;
}

export interface EdgeOtlpExporterOptions {
  endpoint?: string | null;
  headers?: Record<string, string>;
  serviceName?: string;
  maxBatchSize?: number;
  maxQueueSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface EdgeOtlpExporterStats {
  enabled: boolean;
  endpoint: string | null;
  queued: number;
  exported: number;
  dropped: number;
  failed: number;
}

export interface EdgeOtlpSpanExporter {
  readonly enabled: boolean;
  readonly endpoint: string | null;
  record(span: EmittedTraceSpan): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  stats(): EdgeOtlpExporterStats;
}

export function resolveEdgeOtlpTracesEndpoint(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const explicit = env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]?.trim();
  if (explicit) return explicit;
  const base = env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/v1/traces`;
}

export function parseEdgeOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  const headers: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      headers[key] = decodeURIComponent(value);
    } catch {
      headers[key] = value;
    }
  }
  return headers;
}

function toNano(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  return (BigInt(Math.round(safe)) * 1_000_000n).toString();
}

function positiveIntOption(raw: string | undefined, fallback: number, min = 1): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= min ? parsed : fallback;
}

export function encodeEdgeOtlpTracePayload(
  serviceName: string,
  spans: readonly EmittedTraceSpan[],
) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [{ key: "service.name", value: { stringValue: serviceName } }],
        },
        scopeSpans: [
          {
            scope: { name: "supacloud-edge-runtime", version: "1.0.0" },
            spans: spans.map((span) => {
              const startMs = Number.isFinite(span.startedAtMs) && span.startedAtMs > 0
                ? span.startedAtMs
                : Date.now();
              const endMs = startMs + Math.max(0, Number.isFinite(span.durationMs) ? span.durationMs : 0);
              const attrs: Array<{ key: string; value: { stringValue?: string; intValue?: string } }> = [
                { key: "supacloud.project_ref", value: { stringValue: span.projectRef } },
                { key: "supacloud.operation", value: { stringValue: span.operation } },
                { key: "http.status_code", value: { intValue: String(span.status) } },
              ];
              if (span.functionId) {
                attrs.push({ key: "supacloud.function_id", value: { stringValue: span.functionId } });
              }
              return {
                traceId: span.traceId,
                spanId: span.spanId,
                ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
                name: span.operation === "http.client" ? "edge.fetch" : "edge.function",
                kind: span.operation === "http.client" ? 3 : 2,
                startTimeUnixNano: toNano(startMs),
                endTimeUnixNano: toNano(Math.max(startMs, endMs)),
                attributes: attrs,
                status: { code: span.status >= 500 ? 2 : 1 },
              };
            }),
          },
        ],
      },
    ],
  };
}

export function createEdgeOtlpSpanExporter(
  options: EdgeOtlpExporterOptions = {},
): EdgeOtlpSpanExporter {
  const endpoint = options.endpoint !== undefined
    ? options.endpoint
    : resolveEdgeOtlpTracesEndpoint(process.env);
  const serviceName = options.serviceName?.trim()
    || process.env["OTEL_SERVICE_NAME"]?.trim()
    || "supacloud-edge-runtime";
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...parseEdgeOtlpHeaders(process.env["OTEL_EXPORTER_OTLP_HEADERS"]),
    ...parseEdgeOtlpHeaders(process.env["OTEL_EXPORTER_OTLP_TRACES_HEADERS"]),
    ...(options.headers ?? {}),
  };
  const maxBatchSize = options.maxBatchSize ?? positiveIntOption(process.env["SUPACLOUD_OTLP_BATCH_SIZE"], 64);
  const maxQueueSize = options.maxQueueSize ?? positiveIntOption(process.env["SUPACLOUD_OTLP_MAX_QUEUE_SIZE"], 1024);
  const flushIntervalMs = options.flushIntervalMs ?? positiveIntOption(process.env["SUPACLOUD_OTLP_FLUSH_INTERVAL_MS"], 5_000, 0);
  const timeoutMs = options.timeoutMs ?? positiveIntOption(process.env["OTEL_EXPORTER_OTLP_TIMEOUT"], 3_000);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const enabled = Boolean(endpoint) && typeof fetchImpl === "function";

  const queue: EmittedTraceSpan[] = [];
  let exported = 0;
  let dropped = 0;
  let failed = 0;
  let flushing: Promise<void> | null = null;
  let stopped = false;

  const timer = enabled && flushIntervalMs > 0
    ? setInterval(() => {
      void flush();
    }, flushIntervalMs)
    : undefined;
  if (timer && typeof timer === "object" && "unref" in timer && typeof timer.unref === "function") {
    timer.unref();
  }

  async function drain(): Promise<void> {
    if (!enabled || !endpoint) {
      queue.length = 0;
      return;
    }
    while (queue.length > 0) {
      const batch = queue.splice(0, maxBatchSize);
      const controller = new AbortController();
      const abortTimer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchImpl(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(encodeEdgeOtlpTracePayload(serviceName, batch)),
          signal: controller.signal,
        });
        if (!res.ok) {
          failed += batch.length;
        } else {
          exported += batch.length;
        }
      } catch {
        failed += batch.length;
      } finally {
        clearTimeout(abortTimer);
      }
    }
  }

  function flush(): Promise<void> {
    if (flushing) return flushing;
    flushing = drain().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  return {
    enabled,
    endpoint,
    record(span: EmittedTraceSpan): void {
      if (!enabled || stopped || !span.sampled) return;
      if (!/^[0-9a-f]{32}$/i.test(span.traceId) || !/^[0-9a-f]{16}$/i.test(span.spanId)) return;
      if (queue.length >= maxQueueSize) {
        queue.shift();
        dropped += 1;
      }
      queue.push(span);
      if (queue.length >= maxBatchSize) {
        void flush();
      }
    },
    flush,
    async shutdown(): Promise<void> {
      stopped = true;
      if (timer) clearInterval(timer);
      await flush();
    },
    stats(): EdgeOtlpExporterStats {
      return {
        enabled,
        endpoint,
        queued: queue.length,
        exported,
        dropped,
        failed,
      };
    },
  };
}
