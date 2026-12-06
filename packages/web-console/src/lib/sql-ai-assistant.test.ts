import { expect, test } from "bun:test";
import {
  buildSqlAssistantMessages,
  extractSqlFromAiResponse,
  formatTraceForAiDiagnosis,
  parseSseChatDelta,
} from "./sql-ai-assistant";
import type { TraceGroup } from "./trace-waterfall";

test("buildSqlAssistantMessages includes preset instruction, schema, current SQL, error context, and multi-turn history", () => {
  const messages = buildSqlAssistantMessages({
    preset: "fix_error",
    prompt: "Fix the missing group by column",
    currentSql: "SELECT user_id, count(*) FROM public.orders;",
    lastError: 'column "orders.user_id" must appear in the GROUP BY clause',
    schemaSummary: "public.orders(id uuid, user_id uuid, total int)",
    history: [
      { role: "user", content: "Show orders per user" },
      { role: "assistant", content: "Try grouping by user_id." },
    ],
  });

  expect(messages).toHaveLength(4);
  expect(messages[0]?.role).toBe("system");
  expect(messages[1]).toEqual({ role: "user", content: "Show orders per user" });
  expect(messages[2]).toEqual({ role: "assistant", content: "Try grouping by user_id." });
  expect(messages[3]?.content).toContain("public.orders(id uuid");
  expect(messages[3]?.content).toContain("SELECT user_id, count(*) FROM public.orders;");
  expect(messages[3]?.content).toContain("GROUP BY clause");
});

test("extractSqlFromAiResponse unwraps fenced SQL blocks cleanly", () => {
  const response = [
    "Here is the corrected query:",
    "",
    "```sql",
    "SELECT user_id, count(*) FROM public.orders GROUP BY user_id;",
    "```",
  ].join("\n");

  expect(extractSqlFromAiResponse(response)).toBe(
    "SELECT user_id, count(*) FROM public.orders GROUP BY user_id;",
  );
  expect(extractSqlFromAiResponse("SELECT 1;")).toBe("SELECT 1;");
});

test("parseSseChatDelta decodes OpenAI SSE chunks, [DONE], and ignores malformed lines", () => {
  expect(parseSseChatDelta('data: {"choices":[{"delta":{"content":"SELECT "}}]}')).toEqual({
    content: "SELECT ",
    done: false,
  });
  expect(parseSseChatDelta("data: [DONE]")).toEqual({
    content: "",
    done: true,
  });
  expect(parseSseChatDelta(": keep-alive")).toEqual({
    content: "",
    done: false,
  });
  expect(parseSseChatDelta("data: {not-json")).toEqual({
    content: "",
    done: false,
  });
});

test("formatTraceForAiDiagnosis summarizes TraceGroup spans for diagnose_trace prompts", () => {
  const group: TraceGroup = {
    traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
    startedAt: "2026-12-06T00:00:00.000Z",
    totalDurationMs: 412,
    spanCount: 2,
    hasErrors: true,
    services: ["api", "database"],
    spans: [
      {
        id: "1",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        service: "api",
        lane: "gateway",
        name: "POST /rest/v1/orders",
        timestamp: "2026-12-06T00:00:00.000Z",
        startMs: 1000,
        offsetMs: 0,
        durationMs: 412,
        leftPercent: 0,
        widthPercent: 100,
        depth: 0,
        severity: "info",
        rawMessage: "POST /rest/v1/orders 500",
      },
      {
        id: "2",
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "b7ad6b7169203331",
        parentSpanId: "00f067aa0ba902b7",
        service: "database",
        lane: "database",
        name: "pg.query",
        timestamp: "2026-12-06T00:00:00.020Z",
        startMs: 1020,
        offsetMs: 20,
        durationMs: 380,
        leftPercent: 5,
        widthPercent: 92,
        depth: 1,
        severity: "error",
        rawMessage: "ERROR: seq scan timeout on public.orders",
      },
    ],
  };

  const formatted = formatTraceForAiDiagnosis(group);
  expect(formatted).toContain("Trace ID: 4bf92f3577b34da6a3ce929d0e0e4736");
  expect(formatted).toContain("Has Errors: yes");
  expect(formatted).toContain("[database/database] (error) pg.query");

  const msgs = buildSqlAssistantMessages({
    preset: "diagnose_trace",
    prompt: "Why did this trace fail?",
    currentSql: "",
    extraContext: formatted,
  });
  expect(msgs[1]?.content).toContain("seq scan timeout");
});
