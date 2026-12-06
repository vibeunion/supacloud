import { afterEach, describe, expect, test } from "bun:test";
import {
  configureManagementOtlpExporterForTests,
  flushManagementOtlpSpans,
  getManagementOtlpStats,
  recordManagementOtlpSpan,
  resolveManagementOtlpEndpoint,
} from "../../src/utils/otlp-exporter";

afterEach(() => {
  configureManagementOtlpExporterForTests(null);
});

describe("management-api OTLP exporter", () => {
  test("resolves OTLP trace endpoint and flushes batched spans without throwing on HTTP errors", async () => {
    expect(resolveManagementOtlpEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "http://tempo:4318" }))
      .toBe("http://tempo:4318/v1/traces");

    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    configureManagementOtlpExporterForTests({
      endpoint: "http://tempo:4318/v1/traces",
      serviceName: "supacloud-management-api",
      maxBatchSize: 10,
      maxQueueSize: 2,
      fetchImpl: (async (url: RequestInfo | URL, init?: RequestInit) => {
        requests.push({ url: String(url), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
        return new Response("{}", { status: 200 });
      }) as typeof fetch,
    });

    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    recordManagementOtlpSpan({
      traceId,
      spanId: "0000000000000001",
      name: "management.request",
      kind: "SERVER",
      startTimeMs: 1000,
      endTimeMs: 1020,
      statusCode: "OK",
      attributes: { "http.response.status_code": 200 },
    });
    recordManagementOtlpSpan({
      traceId,
      spanId: "0000000000000002",
      parentSpanId: "0000000000000001",
      name: "background.attempt",
      kind: "CONSUMER",
      startTimeMs: 1025,
      endTimeMs: 1085,
      statusCode: "ERROR",
      attributes: { "supacloud.project_ref": "demo-app" },
    });

    await flushManagementOtlpSpans();
    expect(requests).toHaveLength(1);
    expect(getManagementOtlpStats()).toMatchObject({ enabled: true, exported: 2, dropped: 0, failed: 0 });
  });
});
