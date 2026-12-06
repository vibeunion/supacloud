import { describe, expect, test } from "bun:test";
import {
  createPgmqConsumerTraceContext,
  enqueuePgmqInTransaction,
  extractTraceparentFromPgmqHeaders,
} from "./pgmq";

describe("enqueuePgmqInTransaction", () => {
  test("enqueues canonical JSON payload inside transaction without headers", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const receipt = await enqueuePgmqInTransaction(
      {
        async query(sql, params = []) {
          queries.push({ sql, params });
          return [{ msg_id: "42" }];
        },
      },
      {
        queue: "review_events",
        payload: { z: 2, a: 1 },
        delaySeconds: 15,
      },
    );

    expect(receipt).toEqual({ queue: "review_events", messageId: "42", delaySeconds: 15 });
    expect(queries).toHaveLength(1);
    expect(queries[0]).toEqual({
      sql: "SELECT pgmq.send($1::text, $2::jsonb, $3::integer)::text AS msg_id",
      params: ["review_events", '{"a":1,"z":2}', 15],
    });
  });

  test("passes serialized headers when headers option is provided", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const receipt = await enqueuePgmqInTransaction(
      {
        async query(sql, params = []) {
          queries.push({ sql, params });
          return [{ msg_id: "99" }];
        },
      },
      {
        queue: "webhook_jobs",
        payload: { id: "evt-1" },
        headers: { "x-idempotency-key": "op-123" },
      },
    );

    expect(receipt.messageId).toBe("99");
    expect(queries[0]).toEqual({
      sql: "SELECT pgmq.send($1::text, $2::jsonb, $3::jsonb, $4::integer)::text AS msg_id",
      params: ["webhook_jobs", '{"id":"evt-1"}', '{"x-idempotency-key":"op-123"}', 0],
    });
  });

  test("propagates validated W3C traceparent header into PGMQ message headers", async () => {
    const queries: Array<{ sql: string; params: readonly unknown[] }> = [];
    const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
    const receipt = await enqueuePgmqInTransaction(
      {
        async query(sql, params = []) {
          queries.push({ sql, params });
          return [{ msg_id: "101" }];
        },
      },
      {
        queue: "traced_jobs",
        payload: { event: "order.created" },
        headers: { "x-source": "command" },
        traceparent,
      },
    );

    expect(receipt.messageId).toBe("101");
    expect(queries[0]).toEqual({
      sql: "SELECT pgmq.send($1::text, $2::jsonb, $3::jsonb, $4::integer)::text AS msg_id",
      params: [
        "traced_jobs",
        '{"event":"order.created"}',
        `{"traceparent":"${traceparent}","x-source":"command"}`,
        0,
      ],
    });
    await expect(
      enqueuePgmqInTransaction({ async query() { return [{ msg_id: "1" }]; } }, {
        queue: "traced_jobs",
        payload: {},
        traceparent: "bad-header",
      }),
    ).rejects.toThrow(TypeError);

    const parsed = extractTraceparentFromPgmqHeaders(JSON.stringify({ traceparent }));
    expect(parsed?.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    const child = createPgmqConsumerTraceContext({ traceparent });
    expect(child.traceId).toBe("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(child.parentSpanId).toBe("00f067aa0ba902b7");
    expect(child.spanId).not.toBe("00f067aa0ba902b7");
  });

  test("fails closed on invalid queue names, invalid delays, non-JSON payloads, or missing msg_id", async () => {
    const noopTx = { async query() { return [{ msg_id: "1" }]; } };
    await expect(enqueuePgmqInTransaction(noopTx, { queue: "Invalid-Queue", payload: {} })).rejects.toThrow(TypeError);
    await expect(enqueuePgmqInTransaction(noopTx, { queue: "valid_queue", payload: {}, delaySeconds: -1 })).rejects.toThrow(RangeError);
    await expect(enqueuePgmqInTransaction(noopTx, { queue: "valid_queue", payload: {}, delaySeconds: 90000 })).rejects.toThrow(RangeError);
    await expect(enqueuePgmqInTransaction({ async query() { return []; } }, { queue: "valid_queue", payload: { ok: true } }))
      .rejects.toThrow(/unexpected msg_id/);
  });
});
