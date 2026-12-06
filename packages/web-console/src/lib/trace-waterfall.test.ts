import { describe, expect, test } from "bun:test";
import { buildTraceWaterfalls } from "./trace-waterfall";
import type { ProjectLogEntry } from "./project-logs";

describe("trace-waterfall", () => {
  test("groups structured JSON spans and W3C traceparent logs into hierarchical waterfall", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const entries: ProjectLogEntry[] = [
      {
        id: "log-1",
        timestamp: "2026-12-06T00:00:00.000Z",
        service: "gateway",
        severity: "info",
        event_message: JSON.stringify({
          schema: "supacloud.trace-span.v1",
          trace_id: traceId,
          span_id: "00f067aa0ba902b7",
          route: "/functions/v1/checkout",
          method: "POST",
          duration_ms: 120,
        }),
      },
      {
        id: "log-2",
        timestamp: "2026-12-06T00:00:00.025Z",
        service: "functions",
        severity: "info",
        event_message: JSON.stringify({
          schema: "supacloud.trace-span.v1",
          trace_id: traceId,
          span_id: "aa11bb22cc33dd44",
          parent_span_id: "00f067aa0ba902b7",
          span_name: "command.orders.create",
          duration_ms: 65,
        }),
      },
      {
        id: "log-3",
        timestamp: "2026-12-06T00:00:00.040Z",
        service: "database",
        severity: "info",
        event_message: `pgmq.send traceparent=00-${traceId}-ee55ff6600112233-01 duration_ms=18`,
      },
    ];

    const groups = buildTraceWaterfalls(entries);
    expect(groups).toHaveLength(1);
    const trace = groups[0]!;
    expect(trace.traceId).toBe(traceId);
    expect(trace.spanCount).toBe(3);
    expect(trace.spans[0]?.depth).toBe(0);
    expect(trace.spans[1]?.depth).toBe(1);
    expect(trace.spans[1]?.offsetMs).toBe(25);
    expect(trace.spans[2]?.lane).toBe("pgmq");
  });
});
