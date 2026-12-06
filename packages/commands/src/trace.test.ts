import { describe, expect, test } from "bun:test";
import {
  createTraceContext,
  formatTraceparent,
  parseTraceparent,
  setPgTransactionTraceContext,
} from "./trace";

describe("W3C traceparent helpers", () => {
  test("parses valid traceparent and rejects malformed or all-zero IDs", () => {
    const valid = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    expect(parseTraceparent(valid)).toEqual({
      version: "00",
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: "01",
    });
    expect(parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01")).toBeNull();
    expect(parseTraceparent("00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01")).toBeNull();
    expect(parseTraceparent("not-a-traceparent")).toBeNull();
  });

  test("creates root and child trace contexts and writes transaction-local PG GUC", async () => {
    const root = createTraceContext();
    const formatted = formatTraceparent(root);
    expect(parseTraceparent(formatted)?.traceId).toBe(root.traceId);

    const child = createTraceContext(formatted);
    expect(child.traceId).toBe(root.traceId);
    expect(child.parentSpanId).toBe(root.spanId);
    expect(child.spanId).not.toBe(root.spanId);

    const calls: Array<{ sql: string; params: readonly unknown[] }> = [];
    await setPgTransactionTraceContext(
      {
        async query(sql, params = []) {
          calls.push({ sql, params });
          return [];
        },
      },
      formatTraceparent(child),
    );
    expect(calls).toEqual([
      {
        sql: "SELECT set_config('supacloud.traceparent', $1, true)",
        params: [formatTraceparent(child)],
      },
    ]);
    await expect(setPgTransactionTraceContext({ async query() { return []; } }, "invalid"))
      .rejects.toThrow(TypeError);
  });
});
