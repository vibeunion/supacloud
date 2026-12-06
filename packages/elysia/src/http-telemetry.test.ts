import { describe, expect, test } from "bun:test";
import { Elysia } from "elysia";
import { createOtlpSpanExporter } from "@supacloud/commands";
import { createHttpTelemetry, createOtlpHttpTelemetryObserver, httpTraceContext, type HttpTelemetryEvent } from "./http-telemetry";

describe("createHttpTelemetry traceparent propagation", () => {
  test("inherits incoming W3C traceparent as parentSpanId and emits child span", async () => {
    const events: HttpTelemetryEvent[] = [];
    let capturedInsideRoute: ReturnType<typeof httpTraceContext>;
    const app = new Elysia()
      .use(createHttpTelemetry((event) => { events.push(event); }))
      .get("/orders", ({ request }) => {
        capturedInsideRoute = httpTraceContext(request);
        return { ok: true };
      });

    const incomingTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const incomingSpanId = "00f067aa0ba902b7";
    const response = await app.handle(new Request("http://local/orders", {
      headers: {
        traceparent: `00-${incomingTraceId}-${incomingSpanId}-01`,
        "x-request-id": "req-42",
      },
    }));

    expect(response.status).toBe(200);
    const outTraceparent = response.headers.get("traceparent");
    expect(outTraceparent).toBeTruthy();
    expect(outTraceparent?.startsWith(`00-${incomingTraceId}-`)).toBe(true);
    expect(capturedInsideRoute?.traceId).toBe(incomingTraceId);
    expect(capturedInsideRoute?.parentSpanId).toBe(incomingSpanId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      requestId: "req-42",
      traceId: incomingTraceId,
      parentSpanId: incomingSpanId,
      method: "GET",
      status: 200,
    });
  });

  test("generates fresh traceparent when header is absent or invalid", async () => {
    const events: HttpTelemetryEvent[] = [];
    const app = new Elysia()
      .use(createHttpTelemetry((event) => { events.push(event); }))
      .get("/health", () => ({ ok: true }));

    const response = await app.handle(new Request("http://local/health", {
      headers: { traceparent: "invalid-header" },
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get("traceparent")).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
    expect(events).toHaveLength(1);
    expect(events[0]?.parentSpanId).toBeUndefined();
    expect(events[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
  });

  test("bridges HTTP telemetry events into batched OTLP/HTTP trace payload", async () => {
    const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
    const exporter = createOtlpSpanExporter({
      serviceName: "elysia-app",
      endpoint: "http://otlp.local:4318/v1/traces",
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        posted.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });
    const app = new Elysia()
      .use(createHttpTelemetry(createOtlpHttpTelemetryObserver(exporter)))
      .get("/items", () => ({ ok: true }));

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const parentSpanId = "00f067aa0ba902b7";
    await app.handle(new Request("http://local/items", {
      headers: { traceparent: `00-${traceId}-${parentSpanId}-01` },
    }));
    await exporter.shutdown();

    expect(posted).toHaveLength(1);
    expect(exporter.stats().exported).toBe(1);
    const resourceSpans = posted[0]!.body.resourceSpans as Array<Record<string, unknown>>;
    const scopeSpans = resourceSpans[0]!.scopeSpans as Array<Record<string, unknown>>;
    const spans = scopeSpans[0]!.spans as Array<Record<string, unknown>>;
    expect(spans[0]).toMatchObject({
      traceId,
      parentSpanId,
      kind: 2,
      status: { code: 1 },
    });
  });
});
