import { describe, expect, test } from "bun:test";
import { createTransactionalCommand } from "./transactional";
import { plaintextCommandInput } from "./context";
import { createTraceContext } from "./trace";
import type { CommandStore, StoredCommand } from "./store";
import {
  createOtlpSpanExporter,
  encodeOtlpTracePayload,
  parseOtlpHeaders,
  resolveOtlpTracesEndpoint,
  type OtlpSpanRecord,
} from "./otlp";

describe("OTLP/HTTP span exporter", () => {
  test("parses OTLP headers, endpoints, and encodes standard ExportTraceServiceRequest JSON", () => {
    expect(parseOtlpHeaders("Authorization=Bearer%20tok-1, x-tenant=demo ")).toEqual({
      Authorization: "Bearer tok-1",
      "x-tenant": "demo",
    });
    expect(resolveOtlpTracesEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://victoria:4318/" }))
      .toBe("http://victoria:4318/v1/traces");
    expect(resolveOtlpTracesEndpoint({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://ignored:4318",
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://custom:4318/traces",
    })).toBe("http://custom:4318/traces");

    const payload = encodeOtlpTracePayload("supacloud-api", [
      {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        parentSpanId: "1122334455667788",
        name: "POST /orders",
        kind: "SERVER",
        startTimeMs: 1700000000000,
        endTimeMs: 1700000000125,
        statusCode: "OK",
        attributes: { "http.response.status_code": 200, "supacloud.cached": false },
      },
    ]);

    expect(payload.resourceSpans[0]?.scopeSpans[0]?.spans[0]).toMatchObject({
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      parentSpanId: "1122334455667788",
      kind: 2,
      startTimeUnixNano: "1700000000000000000",
      endTimeUnixNano: "1700000000125000000",
      status: { code: 1 },
    });
  });

  test("batches, flushes, tracks dropped/failed spans, and never throws on export failure", async () => {
    const requests: Array<{ url: string; body: string }> = [];
    const exporter = createOtlpSpanExporter({
      serviceName: "orders-worker",
      endpoint: "http://otlp.local:4318/v1/traces",
      maxQueueSize: 2,
      maxBatchSize: 10,
      flushIntervalMs: 60_000,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(url), body: String(init?.body ?? "") });
        return new Response("{}", { status: 200 });
      }) as unknown as typeof fetch,
    });

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    exporter.record({ traceId, spanId: "0000000000000001", name: "s1", startTimeMs: 1000, endTimeMs: 1010 });
    exporter.record({ traceId, spanId: "0000000000000002", name: "s2", startTimeMs: 1010, endTimeMs: 1020 });
    exporter.record({ traceId, spanId: "0000000000000003", name: "s3", startTimeMs: 1020, endTimeMs: 1030 });
    await exporter.shutdown();

    expect(requests).toHaveLength(1);
    expect(exporter.stats()).toEqual({ queued: 0, exported: 2, dropped: 1, failed: 0 });

    const failingExporter = createOtlpSpanExporter({
      endpoint: "http://otlp.local:4318/v1/traces",
      fetchImpl: (async () => new Response("err", { status: 503 })) as unknown as typeof fetch,
    });
    failingExporter.record({ traceId, spanId: "0000000000000004", name: "s4", startTimeMs: 1000, endTimeMs: 1005 });
    await failingExporter.shutdown();
    expect(failingExporter.stats()).toEqual({ queued: 0, exported: 0, dropped: 0, failed: 1 });
  });

  test("emits child spans for lock/authorize, receipt lookup, handler, and ledger write without affecting outcome", async () => {
    const records = new Map<string, StoredCommand>();
    const store: CommandStore<{ txId: string }> = {
      async transaction(run) {
        return run({
          transaction: { txId: "tx-1" },
          async lock() {},
          async read(ref) {
            return records.get(`${ref.command}:${ref.operationId}`) ?? null;
          },
          async insert(stored) {
            records.set(`${stored.receipt.command}:${stored.receipt.operationId}`, stored);
          },
          async confirm() {},
          async markUnknown() {},
          async audit() {},
          async completeAudit() {},
        });
      },
    };

    const emitted: OtlpSpanRecord[] = [];
    const cmd = createTransactionalCommand({
      store,
      name: "orders.create",
      inputCodec: plaintextCommandInput,
      input: (value) => value as { amount: number },
      result: (value) => value as { accepted: boolean },
      authorize: () => "allow",
      audit: { event: "orders.created", details: (_input, res) => res },
      telemetry: {
        onSpan(span) {
          emitted.push(span);
          throw new Error("sink error must not fail command");
        },
      },
      async execute() {
        return { accepted: true };
      },
    });

    const trace = createTraceContext("00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01");
    const receipt = await cmd.execute(
      { tenantId: "tenant_a", actorId: "user_1" },
      "op_1234567890",
      { amount: 10 },
      undefined,
      trace,
    );

    expect(receipt.status).toBe("confirmed");
    expect(emitted.map((s) => s.name)).toEqual([
      "command.lock_and_authorize",
      "command.receipt_lookup",
      "command.handler",
      "command.ledger_write",
      "command.execute",
    ]);
    const rootSpan = emitted.find((s) => s.name === "command.execute")!;
    expect(rootSpan.traceId).toBe(trace.traceId);
    expect(rootSpan.parentSpanId).toBe(trace.spanId);
    for (const child of emitted.slice(0, 4)) {
      expect(child.parentSpanId).toBe(rootSpan.spanId);
      expect(child.traceId).toBe(trace.traceId);
    }
  });
});
