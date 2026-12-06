#!/usr/bin/env bun
import { createOtlpSpanExporter } from "../packages/commands/src/otlp";
import { createEdgeOtlpSpanExporter } from "../packages/edge-runtime/otlp-exporter";
import {
  configureManagementOtlpExporterForTests,
  flushManagementOtlpSpans,
  getManagementOtlpStats,
  recordManagementOtlpSpan,
  shutdownManagementOtlpExporter,
} from "../packages/management-api/src/utils/otlp-exporter";

interface ReceivedBatch {
  serviceName: string;
  spanNames: string[];
  traceIds: string[];
}

function resolveTargetEndpoint(): string | null {
  const traces = process.env["OTEL_EXPORTER_OTLP_TRACES_ENDPOINT"]?.trim();
  if (traces) return traces;
  const base = process.env["OTEL_EXPORTER_OTLP_ENDPOINT"]?.trim();
  if (base) return `${base.replace(/\/+$/, "")}/v1/traces`;
  return null;
}

function validateOtlpBatch(payload: unknown): ReceivedBatch {
  if (!payload || typeof payload !== "object") throw new Error("Invalid OTLP JSON payload");
  const root = payload as { resourceSpans?: unknown[] };
  if (!Array.isArray(root.resourceSpans) || root.resourceSpans.length === 0) {
    throw new Error("Missing resourceSpans");
  }
  const rs = root.resourceSpans[0] as {
    resource?: { attributes?: Array<{ key?: string; value?: { stringValue?: string } }> };
    scopeSpans?: Array<{ spans?: Array<{ name?: string; traceId?: string; spanId?: string }> }>;
  };
  const serviceAttr = rs.resource?.attributes?.find((a) => a.key === "service.name");
  const serviceName = serviceAttr?.value?.stringValue ?? "";
  const spans = rs.scopeSpans?.[0]?.spans ?? [];
  if (!serviceName || !Array.isArray(spans) || spans.length === 0) {
    throw new Error("Missing service.name or spans");
  }
  for (const span of spans) {
    if (!span.traceId || !/^[0-9a-f]{32}$/i.test(span.traceId)) {
      throw new Error(`Invalid traceId: ${String(span.traceId)}`);
    }
    if (!span.spanId || !/^[0-9a-f]{16}$/i.test(span.spanId)) {
      throw new Error(`Invalid spanId: ${String(span.spanId)}`);
    }
  }
  return {
    serviceName,
    spanNames: spans.map((s) => String(s.name ?? "")),
    traceIds: spans.map((s) => String(s.traceId ?? "")),
  };
}

async function run(): Promise<void> {
  const selfTest = process.argv.includes("--self-test");
  const received: ReceivedBatch[] = [];
  let server: ReturnType<typeof Bun.serve> | null = null;
  let endpoint = resolveTargetEndpoint();

  if (selfTest) {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (new URL(req.url).pathname !== "/v1/traces" || req.method !== "POST") {
          return new Response("Not found", { status: 404 });
        }
        const payload = (await req.json()) as unknown;
        received.push(validateOtlpBatch(payload));
        return Response.json({ partialSuccess: {} });
      },
    });
    endpoint = `http://127.0.0.1:${server.port}/v1/traces`;
  }

  if (!endpoint) {
    throw new Error("Set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT / OTEL_EXPORTER_OTLP_ENDPOINT or pass --self-test");
  }

  const now = Date.now();
  const traceId = "0123456789abcdef0123456789abcdef";
  const mgmtSpanId = "1111111111111111";
  const edgeSpanId = "2222222222222222";
  const cmdSpanId = "3333333333333333";

  configureManagementOtlpExporterForTests({
    endpoint,
    serviceName: "supacloud-management-api",
    flushIntervalMs: 0,
  });

  const edgeExporter = createEdgeOtlpSpanExporter({
    endpoint,
    serviceName: "supacloud-edge-runtime",
    flushIntervalMs: 0,
  });

  const cmdExporter = createOtlpSpanExporter({
    endpoint,
    serviceName: "supacloud-commands",
    flushIntervalMs: 0,
  });

  try {
    recordManagementOtlpSpan({
      traceId,
      spanId: mgmtSpanId,
      name: "http.server",
      kind: "SERVER",
      startTimeMs: now,
      endTimeMs: now + 18,
      statusCode: "OK",
      attributes: { "http.method": "POST", "http.route": "/functions/v1/checkout" },
    });

    edgeExporter.record({
      schema: "supacloud.trace-span.v1",
      projectRef: "ci_smoke",
      traceId,
      spanId: edgeSpanId,
      parentSpanId: mgmtSpanId,
      sampled: true,
      operation: "function",
      durationMs: 12,
      status: 200,
      startedAtMs: now + 2,
      functionId: "ci_smoke/checkout",
    });

    cmdExporter.record({
      traceId,
      spanId: cmdSpanId,
      parentSpanId: edgeSpanId,
      name: "command.execute",
      kind: "INTERNAL",
      startTimeMs: now + 4,
      endTimeMs: now + 11,
      statusCode: "OK",
      attributes: { "supacloud.command": "checkout.submit" },
    });

    await Promise.all([
      flushManagementOtlpSpans(),
      edgeExporter.flush(),
      cmdExporter.flush(),
    ]);

    const mgmtStats = getManagementOtlpStats();
    const edgeStats = edgeExporter.stats();
    const cmdStats = cmdExporter.stats();

    if (
      mgmtStats.exported !== 1 || mgmtStats.failed !== 0 || mgmtStats.dropped !== 0
      || edgeStats.exported !== 1 || edgeStats.failed !== 0 || edgeStats.dropped !== 0
      || cmdStats.exported !== 1 || cmdStats.failed !== 0 || cmdStats.dropped !== 0
    ) {
      throw new Error(
        `OTLP verification failed: ${JSON.stringify({ mgmtStats, edgeStats, cmdStats })}`,
      );
    }

    if (selfTest) {
      const services = received.map((b) => b.serviceName).sort();
      if (JSON.stringify(services) !== JSON.stringify([
        "supacloud-commands",
        "supacloud-edge-runtime",
        "supacloud-management-api",
      ])) {
        throw new Error(`Unexpected services received in self-test: ${JSON.stringify(received)}`);
      }
    }

    console.log(JSON.stringify({
      ok: true,
      endpoint,
      selfTest,
      traceId,
      stats: { mgmtStats, edgeStats, cmdStats },
      ...(selfTest ? { received } : {}),
    }, null, 2));
  } finally {
    await Promise.all([
      shutdownManagementOtlpExporter(),
      edgeExporter.shutdown(),
      cmdExporter.shutdown(),
    ]);
    configureManagementOtlpExporterForTests(null);
    server?.stop(true);
  }
}

await run();
