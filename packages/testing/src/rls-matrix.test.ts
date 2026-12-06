import { expect, test } from "bun:test";
import type { SqlExecutor } from "./db";
import {
  assertRlsMatrix,
  buildRlsMatrixFromCatalog,
  formatRlsMatrixFailures,
  runRlsMatrix,
} from "./rls-matrix";

function createRlsFakeExecutor(): SqlExecutor {
  let currentRole = "postgres";
  let currentClaims: Record<string, unknown> = {};

  return {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      if (sql === "BEGIN" || sql === "ROLLBACK" || sql.startsWith("SAVEPOINT ")) {
        if (sql === "ROLLBACK") {
          currentRole = "postgres";
          currentClaims = {};
        }
        return [];
      }
      const roleMatch = sql.match(/^SET LOCAL ROLE "([^"]+)"$/);
      if (roleMatch) {
        currentRole = roleMatch[1]!;
        return [];
      }
      if (sql.startsWith("SELECT set_config('request.jwt.claims'")) {
        currentClaims = JSON.parse(String(params?.[0] ?? "{}")) as Record<string, unknown>;
        return [];
      }
      if (sql.includes('FROM "public"."invoices"')) {
        if (currentRole === "anon") throw new Error("permission denied for table invoices");
        if (currentRole === "authenticated" && currentClaims.sub === "user-a") {
          return [{ id: "inv-1", owner_id: "user-a" }] as T[];
        }
        return [] as T[];
      }
      if (sql.includes('INSERT INTO "public"."invoices"')) {
        if (currentRole === "anon") throw new Error("new row violates row-level security policy");
        return [{ id: "inv-2" }] as T[];
      }
      return [];
    },
  };
}

test("runRlsMatrix verifies multi-role expectations inside isolated rollback transactions", async () => {
  const executor = createRlsFakeExecutor();
  const spec = buildRlsMatrixFromCatalog(
    {
      models: [
        { name: "Invoice", schema: "public", table: "invoices", fields: [], ignored: false },
        { name: "Internal", schema: "public", table: "internal", fields: [], ignored: true },
      ],
    },
    [
      { label: "anon", role: "anon" },
      { label: "ownerA", role: "authenticated", jwtClaims: { sub: "user-a" } },
      { label: "otherUserB", role: "authenticated", jwtClaims: { sub: "user-b" } },
    ],
    {
      overridesByTable: {
        "public.invoices": {
          probes: {
            insert: { sql: 'INSERT INTO "public"."invoices" (id) VALUES ($1) RETURNING id', params: ["inv-2"] },
          },
          expectations: {
            anon: { select: "deny", insert: "deny" },
            ownerA: { select: "allow", insert: "allow" },
            otherUserB: { select: "empty" },
          },
        },
      },
    },
  );

  expect(spec.tables).toHaveLength(1);
  const report = await assertRlsMatrix(executor, spec);
  expect(report.passed).toBe(true);
  expect(report.total).toBe(5);
});

test("runRlsMatrix reports descriptive mismatches when policy drifts", async () => {
  const executor = createRlsFakeExecutor();
  const report = await runRlsMatrix(executor, {
    roles: [{ label: "ownerA", role: "authenticated", jwtClaims: { sub: "user-a" } }],
    tables: [
      {
        schema: "public",
        table: "invoices",
        probes: {},
        expectations: { ownerA: { select: "deny" } },
      },
    ],
  });

  expect(report.passed).toBe(false);
  expect(report.failedCount).toBe(1);
  expect(formatRlsMatrixFailures(report)).toContain("public.invoices [ownerA (authenticated)] SELECT: expected=deny, actual=allowed");
});
