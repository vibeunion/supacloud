import { expect, test } from "bun:test";
import type { BunSqlPool, BunSqlRows } from "./bun-dialect";
import { createPostgresModelDatabase } from "./index";
import { schema } from "../tests/fixtures/model/generated/schema";

function createFakePool(): BunSqlPool & { queries: Array<{ text: string; values: readonly unknown[] }> } {
  const queries: Array<{ text: string; values: readonly unknown[] }> = [];
  return {
    queries,
    async reserve() {
      return {
        async unsafe(text: string, parameters: unknown[]): Promise<BunSqlRows> {
          queries.push({ text, values: parameters });
          return Object.assign([], { command: "SELECT", count: 0 });
        },
        release() {},
      };
    },
    async close() {},
  };
}

test("createPostgresModelDatabase exposes ModelHost-compatible forIdentity and defaults bindJwtClaims to true", async () => {
  const pool = createFakePool();
  const db = createPostgresModelDatabase(schema, pool);
  expect(Object.isFrozen(db)).toBe(true);

  const scoped = db.forIdentity({ id: "user-1" });
  expect(Object.isFrozen(scoped)).toBe(true);
  expect(typeof scoped.models.note.findMany).toBe("function");
  expect(typeof scoped.commandStore.transaction).toBe("function");

  await scoped.commandStore.transaction(async () => "ok");
  expect(
    pool.queries.some((q) => q.text.includes("set_config('request.jwt.claims'") && q.values[0] === JSON.stringify({ id: "user-1" })),
  ).toBe(true);

  await db.dispose();
  expect(() => db.forIdentity({ id: "user-1" })).toThrow("Database is disposed");
});

test("createPostgresModelDatabase respects bindJwtClaims: false", async () => {
  const pool = createFakePool();
  const db = createPostgresModelDatabase(schema, pool, { bindJwtClaims: false });
  const scoped = db.forIdentity({ id: "user-2" });
  await scoped.commandStore.transaction(async () => "ok");
  expect(pool.queries.some((q) => q.text.includes("set_config('request.jwt.claims'"))).toBe(false);
  await db.dispose();
});

test("ZENSTACK_SESSION_SQL binds only canonical transaction-local GUCs without legacy tenant/org keys", async () => {
  const { ZENSTACK_SESSION_SQL } = await import("./zenstack");
  for (const template of Object.values(ZENSTACK_SESSION_SQL)) {
    expect(template).not.toContain("app.current_tenant_id");
    expect(template).not.toContain("app.current_org_id");
    if (template.includes("set_config(")) {
      expect(template).toContain(", true)");
    }
  }
});
