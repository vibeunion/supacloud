export type OtlpSpanKind = "INTERNAL" | "SERVER" | "CLIENT" | "PRODUCER" | "CONSUMER";
export type OtlpSpanStatusCode = "UNSET" | "OK" | "ERROR";
export type OtlpAttributeValue = string | number | boolean;

export interface OtlpSpanRecord {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
  readonly name: string;
  readonly kind?: OtlpSpanKind;
  readonly startTimeMs: number;
  readonly endTimeMs: number;
  readonly statusCode?: OtlpSpanStatusCode;
  readonly statusMessage?: string;
  readonly attributes?: Readonly<Record<string, OtlpAttributeValue>>;
}

export interface OtlpExporterOptions {
  readonly serviceName?: string;
  readonly endpoint?: string | null;
  readonly headers?: Readonly<Record<string, string>>;
  readonly resourceAttributes?: Readonly<Record<string, OtlpAttributeValue>>;
  readonly maxQueueSize?: number;
  readonly maxBatchSize?: number;
  readonly flushIntervalMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface OtlpExporterStats {
  readonly queued: number;
  readonly exported: number;
  readonly dropped: number;
  readonly failed: number;
}

export interface OtlpSpanExporter {
  readonly enabled: boolean;
  readonly endpoint: string | null;
  record(span: OtlpSpanRecord): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  stats(): OtlpExporterStats;
}

const SPAN_KIND_CODE: Record<OtlpSpanKind, number> = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
};

const STATUS_CODE: Record<OtlpSpanStatusCode, number> = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
};

function toNanoString(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  return (BigInt(Math.round(safeMs)) * 1_000_000n).toString();
}

function encodeAttribute(key: string, value: OtlpAttributeValue) {
  if (typeof value === "boolean") return { key, value: { boolValue: value } };
  if (typeof value === "number") {
    return Number.isInteger(value)
      ? { key, value: { intValue: String(value) } }
      : { key, value: { doubleValue: value } };
  }
  return { key, value: { stringValue: value } };
}

function encodeAttributes(attrs?: Readonly<Record<string, OtlpAttributeValue>>) {
  if (!attrs) return [];
  return Object.entries(attrs)
    .filter(([, value]) => value !== undefined && (typeof value !== "number" || Number.isFinite(value)))
    .map(([key, value]) => encodeAttribute(key, value));
}

/** Parses comma-separated `OTEL_EXPORTER_OTLP_HEADERS` (`k1=v1,k2=v2`). */
export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw || !raw.trim()) return {};
  const result: Record<string, string> = {};
  for (const part of raw.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(val);
    } catch {
      result[key] = val;
    }
  }
  return result;
}

function readGlobalProcessEnv(): Readonly<Record<string, string | undefined>> {
  const proc = (globalThis as { process?: { env?: Readonly<Record<string, string | undefined>> } }).process;
  return proc?.env ?? {};
}

/** Resolves the OTLP/HTTP traces URL from standard `OTEL_*` environment variables. */
export function resolveOtlpTracesEndpoint(
  env: Readonly<Record<string, string | undefined>> = readGlobalProcessEnv(),
): string | null {
  const explicit = env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]?.trim();
  if (explicit) return explicit;
  const base = env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/v1/traces`;
}

/** Encodes spans into the standard OTLP/HTTP JSON `ExportTraceServiceRequest` shape. */
export function encodeOtlpTracePayload(
  serviceName: string,
  spans: readonly OtlpSpanRecord[],
  resourceAttributes?: Readonly<Record<string, OtlpAttributeValue>>,
) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: encodeAttributes({
            "service.name": serviceName,
            ...resourceAttributes,
          }),
        },
        scopeSpans: [
          {
            scope: { name: "@supacloud/commands", version: "1.0.0" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: SPAN_KIND_CODE[span.kind ?? "INTERNAL"],
              startTimeUnixNano: toNanoString(span.startTimeMs),
              endTimeUnixNano: toNanoString(Math.max(span.startTimeMs, span.endTimeMs)),
              attributes: encodeAttributes(span.attributes),
              status: {
                code: STATUS_CODE[span.statusCode ?? "UNSET"],
                ...(span.statusMessage ? { message: span.statusMessage } : {}),
              },
            })),
          },
        ],
      },
    ],
  };
}

/**
 * Zero-dependency OTLP/HTTP JSON batching span exporter.
 * Silently drops when unconfigured and never throws into application paths.
 */
export function createOtlpSpanExporter(options: OtlpExporterOptions = {}): OtlpSpanExporter {
  const env = readGlobalProcessEnv();
  const endpoint = options.endpoint === undefined ? resolveOtlpTracesEndpoint(env) : options.endpoint;
  const serviceName = options.serviceName ?? env["OTEL_SERVICE_NAME"]?.trim() ?? "supacloud-service";
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...parseOtlpHeaders(env["OTEL_EXPORTER_OTLP_HEADERS"]),
    ...options.headers,
  };
  const maxQueueSize = Math.max(1, options.maxQueueSize ?? 512);
  const maxBatchSize = Math.max(1, options.maxBatchSize ?? 64);
  const flushIntervalMs = Math.max(50, options.flushIntervalMs ?? 5_000);
  const timeoutMs = Math.max(100, options.timeoutMs ?? 3_000);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const enabled = Boolean(endpoint && typeof fetchImpl === "function");

  const queue: OtlpSpanRecord[] = [];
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
  unrefTimer(timer);

  function unrefTimer(candidate: unknown): void {
    if (candidate !== undefined && candidate !== null && typeof candidate === "object") {
      const unref: unknown = Reflect.get(candidate, "unref");
      if (typeof unref === "function") {
        (unref as () => void).call(candidate);
      }
    }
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
          body: JSON.stringify(encodeOtlpTracePayload(serviceName, batch, options.resourceAttributes)),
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
    record(span: OtlpSpanRecord): void {
      if (!enabled || stopped) return;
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
    stats(): OtlpExporterStats {
      return {
        queued: queue.length,
        exported,
        dropped,
        failed,
      };
    },
  };
}
