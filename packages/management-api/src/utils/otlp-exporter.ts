export type ManagementOtlpSpanKind = "INTERNAL" | "SERVER" | "CLIENT" | "PRODUCER" | "CONSUMER";
export type ManagementOtlpStatusCode = "UNSET" | "OK" | "ERROR";
export type ManagementOtlpAttrValue = string | number | boolean;

export interface ManagementOtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string | null;
  name: string;
  kind?: ManagementOtlpSpanKind;
  startTimeMs: number;
  endTimeMs: number;
  statusCode?: ManagementOtlpStatusCode;
  attributes?: Readonly<Record<string, ManagementOtlpAttrValue | null | undefined>>;
}

export interface ManagementOtlpStats {
  enabled: boolean;
  endpoint: string | null;
  queued: number;
  exported: number;
  dropped: number;
  failed: number;
}

interface ExporterConfig {
  endpoint: string | null;
  serviceName: string;
  headers: Record<string, string>;
  maxQueueSize: number;
  maxBatchSize: number;
  flushIntervalMs: number;
  timeoutMs: number;
  fetchImpl: typeof fetch;
}

const SPAN_KIND: Record<ManagementOtlpSpanKind, number> = {
  INTERNAL: 1,
  SERVER: 2,
  CLIENT: 3,
  PRODUCER: 4,
  CONSUMER: 5,
};

const STATUS_CODE: Record<ManagementOtlpStatusCode, number> = {
  UNSET: 0,
  OK: 1,
  ERROR: 2,
};

function parseHeaders(raw: string | undefined): Record<string, string> {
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

export function resolveManagementOtlpEndpoint(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  const explicit = env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]?.trim();
  if (explicit) return explicit;
  const base = env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (!base) return null;
  return `${base.replace(/\/+$/, "")}/v1/traces`;
}

function defaultConfig(): ExporterConfig {
  return {
    endpoint: resolveManagementOtlpEndpoint(process.env),
    serviceName: process.env["OTEL_SERVICE_NAME"]?.trim() || "supacloud-management-api",
    headers: {
      "content-type": "application/json",
      ...parseHeaders(process.env["OTEL_EXPORTER_OTLP_HEADERS"]),
    },
    maxQueueSize: 1024,
    maxBatchSize: 64,
    flushIntervalMs: 5_000,
    timeoutMs: 3_000,
    fetchImpl: globalThis.fetch,
  };
}

function toNano(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  return (BigInt(Math.round(safe)) * 1_000_000n).toString();
}

function encodeAttrs(attrs?: Readonly<Record<string, ManagementOtlpAttrValue | null | undefined>>) {
  if (!attrs) return [];
  const encoded: Array<{ key: string; value: Record<string, string | number | boolean> }> = [];
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined || val === null) continue;
    if (typeof val === "boolean") encoded.push({ key, value: { boolValue: val } });
    else if (typeof val === "number") {
      if (!Number.isFinite(val)) continue;
      encoded.push({ key, value: Number.isInteger(val) ? { intValue: String(val) } : { doubleValue: val } });
    } else {
      encoded.push({ key, value: { stringValue: val } });
    }
  }
  return encoded;
}

export function encodeManagementOtlpPayload(serviceName: string, spans: readonly ManagementOtlpSpan[]) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: encodeAttrs({ "service.name": serviceName }),
        },
        scopeSpans: [
          {
            scope: { name: "supacloud-management-api", version: "1.0.0" },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: SPAN_KIND[span.kind ?? "INTERNAL"],
              startTimeUnixNano: toNano(span.startTimeMs),
              endTimeUnixNano: toNano(Math.max(span.startTimeMs, span.endTimeMs)),
              attributes: encodeAttrs(span.attributes),
              status: { code: STATUS_CODE[span.statusCode ?? "UNSET"] },
            })),
          },
        ],
      },
    ],
  };
}

let activeConfig: ExporterConfig = defaultConfig();
const queue: ManagementOtlpSpan[] = [];
let exported = 0;
let dropped = 0;
let failed = 0;
let flushing: Promise<void> | null = null;
let flushTimer: ReturnType<typeof setInterval> | null = null;

function ensureTimer(): void {
  if (flushTimer || !activeConfig.endpoint || activeConfig.flushIntervalMs <= 0) return;
  flushTimer = setInterval(() => {
    void flushManagementOtlpSpans();
  }, activeConfig.flushIntervalMs);
  if (typeof flushTimer === "object" && "unref" in flushTimer && typeof flushTimer.unref === "function") {
    flushTimer.unref();
  }
}

export function recordManagementOtlpSpan(span: ManagementOtlpSpan): void {
  if (!activeConfig.endpoint || typeof activeConfig.fetchImpl !== "function") return;
  if (!/^[0-9a-f]{32}$/i.test(span.traceId) || !/^[0-9a-f]{16}$/i.test(span.spanId)) return;
  ensureTimer();
  if (queue.length >= activeConfig.maxQueueSize) {
    queue.shift();
    dropped += 1;
  }
  queue.push(span);
  if (queue.length >= activeConfig.maxBatchSize) {
    void flushManagementOtlpSpans();
  }
}

async function drainQueue(): Promise<void> {
  const endpoint = activeConfig.endpoint;
  const fetchImpl = activeConfig.fetchImpl;
  if (!endpoint || typeof fetchImpl !== "function") {
    queue.length = 0;
    return;
  }
  while (queue.length > 0) {
    const batch = queue.splice(0, activeConfig.maxBatchSize);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), activeConfig.timeoutMs);
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: activeConfig.headers,
        body: JSON.stringify(encodeManagementOtlpPayload(activeConfig.serviceName, batch)),
        signal: controller.signal,
      });
      if (!response.ok) failed += batch.length;
      else exported += batch.length;
    } catch {
      failed += batch.length;
    } finally {
      clearTimeout(timer);
    }
  }
}

export function flushManagementOtlpSpans(): Promise<void> {
  if (flushing) return flushing;
  flushing = drainQueue().finally(() => {
    flushing = null;
  });
  return flushing;
}

export async function shutdownManagementOtlpExporter(): Promise<void> {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  await flushManagementOtlpSpans();
}

export function getManagementOtlpStats(): ManagementOtlpStats {
  return {
    enabled: Boolean(activeConfig.endpoint),
    endpoint: activeConfig.endpoint,
    queued: queue.length,
    exported,
    dropped,
    failed,
  };
}

export function configureManagementOtlpExporterForTests(
  overrides?: Partial<ExporterConfig> | null,
): void {
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  queue.length = 0;
  exported = 0;
  dropped = 0;
  failed = 0;
  flushing = null;
  activeConfig = overrides ? { ...defaultConfig(), ...overrides } : defaultConfig();
}
