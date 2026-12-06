import { expect, test } from "bun:test";
import { computeProjectPulse } from "./pulse-aggregator";
import type { TraceGroup } from "./trace-waterfall";

test("computeProjectPulse ranks slow operations, error hotspots, and N+1 suspects", () => {
  const repeatedSpans = Array.from({ length: 6 }, (_, i) => ({
    id: `db-${i}`,
    traceId: "trace-n1",
    spanId: `span-${i}`,
    service: "database",
    lane: "database" as const,
    name: "SELECT * FROM public.items WHERE order_id = $1",
    timestamp: "2026-12-06T00:00:00.000Z",
    startMs: 1000 + i * 20,
    offsetMs: i * 20,
    durationMs: 45,
    leftPercent: 0,
    widthPercent: 10,
    depth: 1,
    severity: "info" as const,
    rawMessage: "SELECT * FROM public.items",
  }));

  const traces: TraceGroup[] = [
    {
      traceId: "trace-slow-err",
      startedAt: "2026-12-06T00:00:00.000Z",
      totalDurationMs: 1200,
      spanCount: 1,
      hasErrors: true,
      services: ["functions"],
      spans: [
        {
          id: "fn-1",
          traceId: "trace-slow-err",
          spanId: "fn-span-1",
          service: "functions",
          lane: "functions",
          name: "POST /functions/v1/checkout",
          timestamp: "2026-12-06T00:00:00.000Z",
          startMs: 1000,
          offsetMs: 0,
          durationMs: 1200,
          leftPercent: 0,
          widthPercent: 100,
          depth: 0,
          severity: "error",
          rawMessage: "500 Internal error calling Stripe",
        },
      ],
    },
    {
      traceId: "trace-n1",
      startedAt: "2026-12-06T00:01:00.000Z",
      totalDurationMs: 280,
      spanCount: 6,
      hasErrors: false,
      services: ["database"],
      spans: repeatedSpans,
    },
  ];

  const pulse = computeProjectPulse({ traces, slowThresholdMs: 300, nPlusOneThreshold: 5 });
  expect(pulse.totalSpans).toBe(7);
  expect(pulse.totalErrors).toBe(1);
  expect(pulse.slowOperations[0]?.operation).toBe("POST /functions/v1/checkout");
  expect(pulse.slowOperations[0]?.p95Ms).toBe(1200);
  expect(pulse.errorHotspots[0]?.operation).toBe("POST /functions/v1/checkout");
  expect(pulse.nPlusOneSuspects).toHaveLength(1);
  expect(pulse.nPlusOneSuspects[0]?.traceId).toBe("trace-n1");
  expect(pulse.nPlusOneSuspects[0]?.repeatCount).toBe(6);
});
