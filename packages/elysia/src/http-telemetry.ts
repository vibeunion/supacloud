import { Elysia, StatusMap } from "elysia";
import { createTraceContext, formatTraceparent, parseTraceparent, type OtlpSpanExporter } from "@supacloud/commands";

export interface HttpTraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceFlags: string;
  traceparent: string;
}

const requestIds = new WeakMap<Request, string>();
const requestTraces = new WeakMap<Request, HttpTraceContext>();

export function httpRequestId(request: Request): string | undefined {
  return requestIds.get(request);
}

export function httpTraceContext(request: Request): HttpTraceContext | undefined {
  return requestTraces.get(request);
}

export interface HttpTelemetryEvent {
  requestId: string;
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceparent: string;
  method: string;
  /** Static route template only. Query strings and concrete paths are excluded. */
  route: string;
  status: number;
  durationMs: number;
}

export type HttpTelemetryObserver = (event: Readonly<HttpTelemetryEvent>) => void | Promise<void>;

/** Request tracing is best effort, not a durable business audit. */
export function createHttpTelemetry(observe: HttpTelemetryObserver) {
  const starts = new WeakMap<Request, { time: number; requestId: string; trace: HttpTraceContext }>();
  return new Elysia()
    .onRequest(({ request, set }) => {
      const supplied = request.headers.get("x-request-id");
      const requestId = supplied && /^[A-Za-z0-9._:-]{1,128}$/.test(supplied) ? supplied : crypto.randomUUID();
      const incomingTrace = parseTraceparent(request.headers.get("traceparent"));
      const ctx = createTraceContext(incomingTrace);
      const trace: HttpTraceContext = {
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        ...(ctx.parentSpanId ? { parentSpanId: ctx.parentSpanId } : {}),
        traceFlags: ctx.traceFlags,
        traceparent: formatTraceparent(ctx),
      };
      starts.set(request, { time: performance.now(), requestId, trace });
      requestIds.set(request, requestId);
      requestTraces.set(request, trace);
      set.headers["x-request-id"] = requestId;
      set.headers["traceparent"] = trace.traceparent;
    })
    // Elysia's fast 404 path skips afterResponse without a registered error hook.
    .onError(() => undefined)
    .onAfterResponse(async ({ request, responseValue: response, set, route }) => {
      const start = starts.get(request);
      if (!start) return;
      starts.delete(request);
      const status = response instanceof Response ? response.status
        : typeof set.status === "number" ? set.status : StatusMap[set.status ?? "OK"];
      try {
        await observe(Object.freeze({
          requestId: start.requestId,
          traceId: start.trace.traceId,
          spanId: start.trace.spanId,
          ...(start.trace.parentSpanId ? { parentSpanId: start.trace.parentSpanId } : {}),
          traceparent: start.trace.traceparent,
          method: request.method,
          route: route ?? "<unmatched>",
          status,
          durationMs: performance.now() - start.time,
        }));
      } catch {
        // Observability outages cannot change a completed response or command outcome.
      }
    }).as("global");
}

/**
 * Bridges HTTP telemetry events into an OTLP/HTTP span exporter (`SERVER` spans),
 * preserving incoming W3C `traceId` & `parentSpanId` for distributed waterfalls.
 */
export function createOtlpHttpTelemetryObserver(
  exporter: OtlpSpanExporter,
  options: { readonly spanPrefix?: string } = {},
): HttpTelemetryObserver {
  const prefix = options.spanPrefix ? `${options.spanPrefix} ` : "";
  return (event) => {
    const endTimeMs = Date.now();
    const startTimeMs = Math.max(0, endTimeMs - event.durationMs);
    exporter.record({
      traceId: event.traceId,
      spanId: event.spanId,
      ...(event.parentSpanId ? { parentSpanId: event.parentSpanId } : {}),
      name: `${prefix}${event.method} ${event.route}`,
      kind: "SERVER",
      startTimeMs,
      endTimeMs,
      statusCode: event.status >= 500 ? "ERROR" : "OK",
      attributes: {
        "http.request.method": event.method,
        "http.route": event.route,
        "http.response.status_code": event.status,
        "supacloud.request_id": event.requestId,
      },
    });
  };
}
