import { expect, test } from "bun:test";
import {
  extractStaticSqlQueriesFromSource,
  verifySqlQueriesAgainstPostgres,
  type SqlPrepareExecutor,
} from "./sql-prepare-verify";

test("extractStaticSqlQueriesFromSource extracts sql templates and parameterized .query calls cleanly", () => {
  const specs = extractStaticSqlQueriesFromSource([
    {
      file: "src/orders.repo.ts",
      content: `
        export async function findOrders(db: { query: (sql: string, args: unknown[]) => Promise<unknown> }, orgId: string, status: string) {
          const a = await sql\`SELECT id, total_cents FROM public.orders WHERE org_id = \${orgId} AND status = \${status}\`;
          const b = await db.query("INSERT INTO public.orders (org_id, status) VALUES ($1, $2) RETURNING id", [orgId, status]);
          return [a, b];
        }
      `,
    },
  ]);

  expect(specs).toHaveLength(2);
  expect(specs[0]?.sql).toBe(
    "SELECT id, total_cents FROM public.orders WHERE org_id = $1 AND status = $2",
  );
  expect(specs[1]?.sql).toBe(
    "INSERT INTO public.orders (org_id, status) VALUES ($1, $2) RETURNING id",
  );
});

test("verifySqlQueriesAgainstPostgres builds offline cache in live mode and flags misses/drift in offline CI mode", async () => {
  const queries = extractStaticSqlQueriesFromSource([
    {
      file: "src/users.ts",
      content: `db.query("SELECT id, email FROM public.users WHERE id = $1", ["u1"]);`,
    },
  ]);

  const goodExecutor: SqlPrepareExecutor = {
    async prepare(sql) {
      expect(sql).toContain("FROM public.users");
      return {
        ok: true,
        paramTypes: ["text"],
        columns: [{ name: "id" }, { name: "email" }],
      };
    },
  };

  const live = await verifySqlQueriesAgainstPostgres({
    queries,
    executor: goodExecutor,
    schemaHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  });
  expect(live.ok).toBe(true);
  expect(live.mode).toBe("live");
  expect(live.verifiedCount).toBe(1);

  const offlineHit = await verifySqlQueriesAgainstPostgres({
    queries,
    cache: live.cache,
    offline: true,
    schemaHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  });
  expect(offlineHit.ok).toBe(true);
  expect(offlineHit.mode).toBe("offline");
  expect(offlineHit.verifiedCount).toBe(1);

  const alteredQueries = extractStaticSqlQueriesFromSource([
    {
      file: "src/users.ts",
      content: `db.query("SELECT id, phone FROM public.users WHERE id = $1", ["u1"]);`,
    },
  ]);
  const offlineMiss = await verifySqlQueriesAgainstPostgres({
    queries: alteredQueries,
    cache: live.cache,
    offline: true,
    schemaHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  });
  expect(offlineMiss.ok).toBe(false);
  expect(offlineMiss.diagnostics.some((d) => d.errorCode === "SC6011")).toBe(true);
  expect(offlineMiss.diagnostics.some((d) => d.errorCode === "SC6010")).toBe(true);
});

test("verifySqlQueriesAgainstPostgres emits SC6009 when PG PREPARE rejects SQL", async () => {
  const queries = extractStaticSqlQueriesFromSource([
    {
      file: "src/broken.ts",
      content: `db.query("SELECT nope FROM public.users", []);`,
    },
  ]);

  const badExecutor: SqlPrepareExecutor = {
    async prepare() {
      return {
        ok: false,
        code: "42703",
        error: 'column "nope" does not exist',
      };
    },
  };

  const result = await verifySqlQueriesAgainstPostgres({
    queries,
    executor: badExecutor,
  });
  expect(result.ok).toBe(false);
  expect(result.diagnostics[0]?.errorCode).toBe("SC6009");
  expect(result.diagnostics[0]?.message).toContain('column "nope" does not exist');
});
