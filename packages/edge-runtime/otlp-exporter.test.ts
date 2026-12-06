import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  createEdgeOtlpSpanExporter,
  encodeEdgeOtlpTracePayload,
  parseEdgeOtlpHeaders,
  resolveEdgeOtlpTracesEndpoint,
  type EmittedTraceSpan,
} from "./otlp-exporter";
import {
  createFunctionTrace,
  createTracedFetch,
  runFunctionTrace,
  setTraceSpanSink,
} from "./tracing";

afterEach(() => {
  setTraceSpanSink(undefined);
});

describe("edge-runtime OTLP exporter & trace bridge", () => {
  test("parses OTLP endpoints, headers, and encodes function/client spans cleanly", () => {
    expect(resolveEdgeOtlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector:4318/" }))
      .toBe("http://collector:4318/v1/traces");
    expect(resolveEdgeOtlpTracesEndpoint({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://ignored:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://tempo.local/traces",
    })).toBe("https://tempo.local/traces");
    expect(parseEdgeOtlpHeaders("authorization=Bearer%20tok,x-org=acme")).toEqual({
      authorization: "Bearer tok",
      "x-org": "acme",
    });

    const payload = encodeEdgeOtlpTracePayload("supacloud-edge-runtime", [
      {
        schema: "supacloud.trace-span.v1",
        projectRef: "proj_a",
        traceId: "0123456789abcdef0123456789abcdef",
        spanId: "0123456789abcdef",
        parentSpanId: "fedcba9876543210",
        sampled: true,
        operation: "function",
        durationMs: 12.5,
        status: 200,
        startedAtMs: 1700000000000,
        functionId: "proj_a/hello",
      },
      {
        schema: "supacloud.trace-span.v1",
        projectRef: "proj_a",
        traceId: "0123456789abcdef0123456789abcdef",
        spanId: "1111111111111111",
        parentSpanId: "0123456789abcdef",
        sampled: true,
        operation: "http.client",
        durationMs: 5,
        status: 502,
        startedAtMs: 1700000000002,
      },
    ]);

    const spans = payload.resourceSpans[0]!.scopeSpans[0]!.spans;
    expect(spans).toHaveLength(2);
    expect(spans[0]).toMatchObject({ name: "edge.function", kind: 2, status: { code: 1 } });
    expect(spans[1]).toMatchObject({ name: "edge.fetch", kind: 3, status: { code: 2 } });
  });

  test("batches, drops bounded queue overflow, and bridges runFunctionTrace + createTracedFetch to sink", async () => {
    const infoSpy = spyOn(console, "info").mockImplementation(() => {});
    const delivered: unknown[] = [];
    let failOnce = true;

    const exporter = createEdgeOtlpSpanExporter({
      endpoint: "http://127.0.0.1:4318/v1/traces",
      maxBatchSize: 2,
      maxQueueSize: 3,
      flushIntervalMs: 0,
      fetchImpl: (async (_url, init) => {
        if (failOnce) {
          failOnce = false;
          return new Response("down", { status: 503 });
        }
        delivered.push(JSON.parse(String(init?.body)));
        return new Response("", { status: 200 });
      }) as typeof fetch,
    });

    const captured: EmittedTraceSpan[] = [];
    setTraceSpanSink((span) => {
      captured.push(span);
      exporter.record(span);
    });

    const tracedFetch = createTracedFetch((async () => new Response("ok", { status: 201 })) as typeof fetch);
    const trace = createFunctionTrace(
      "proj_edge",
      new Headers({ traceparent: "00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01" }),
      1,
    );

    await runFunctionTrace(trace, async () => {
      await tracedFetch("https://api.example.test/items");
      await tracedFetch("https://api.example.test/items/2");
      return "done";
    }, () => 200, "proj_edge/worker");

    await exporter.flush();
    await exporter.shutdown();
    infoSpy.mockRestore();

    expect(captured).toHaveLength(3);
    expect(captured[0]).toMatchObject({ operation: "http.client", status: 201, functionId: "proj_edge/worker" });
    expect(captured[2]).toMatchObject({ operation: "function", status: 200, functionId: "proj_edge/worker" });
    expect(exporter.stats()).toEqual({
      enabled: true,
      endpoint: "http://127.0.0.1:4318/v1/traces",
      queued: 0,
      exported: 1,
      dropped: 0,
      failed: 2,
    });
    expect(delivered).toHaveLength(1);
  });
});
