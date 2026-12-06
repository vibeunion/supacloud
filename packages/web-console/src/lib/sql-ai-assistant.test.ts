import { expect, test } from "bun:test";
import { buildSqlAssistantMessages, extractSqlFromAiResponse } from "./sql-ai-assistant";

test("buildSqlAssistantMessages includes preset instruction, schema, current SQL, and error context", () => {
  const messages = buildSqlAssistantMessages({
    preset: "fix_error",
    prompt: "Fix the missing group by column",
    currentSql: "SELECT user_id, count(*) FROM public.orders;",
    lastError: 'column "orders.user_id" must appear in the GROUP BY clause',
    schemaSummary: "public.orders(id uuid, user_id uuid, total int)",
  });

  expect(messages).toHaveLength(2);
  expect(messages[0]?.role).toBe("system");
  expect(messages[1]?.content).toContain("public.orders(id uuid");
  expect(messages[1]?.content).toContain("SELECT user_id, count(*) FROM public.orders;");
  expect(messages[1]?.content).toContain("GROUP BY clause");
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
