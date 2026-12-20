import { Elysia, StatusMap } from "elysia";
import {
  beginHttpRequestTelemetry,
  createOtlpHttpTelemetryObserver,
  httpRequestId,
  httpTraceContext,
  type HttpTelemetryEvent,
  type HttpTelemetryObserver,
  type HttpTraceContext,
} from "./runtime-core";

export {
  beginHttpRequestTelemetry,
  createOtlpHttpTelemetryObserver,
  httpRequestId,
  httpTraceContext,
  type HttpTelemetryEvent,
  type HttpTelemetryObserver,
  type HttpTraceContext,
};

/** Request tracing is best effort, not a durable business audit. */
export function createHttpTelemetry(observe: HttpTelemetryObserver) {
  const starts = new WeakMap<Request, { time: number; requestId: string; trace: HttpTraceContext }>();
  return new Elysia()
    .onRequest(({ request, set }) => {
      const started = beginHttpRequestTelemetry(request);
      starts.set(request, {
        time: started.startedAt,
        requestId: started.requestId,
        trace: started.trace,
      });
      set.headers["x-request-id"] = started.requestId;
      set.headers["traceparent"] = started.trace.traceparent;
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
