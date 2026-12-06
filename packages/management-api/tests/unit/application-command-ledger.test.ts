import { expect, test } from "bun:test";
import { createApplicationRoutes } from "../../src/routes/applications";
import {
  readApplicationCommandLedger,
  type CommandLedgerSqlLike,
} from "../../src/services/application-command-ledger.service";

test("readApplicationCommandLedger returns uninstalled gracefully when execution_receipts is absent", async () => {
  const queries: string[] = [];
  const fakeDb: CommandLedgerSqlLike = {
    async unsafe<T = Record<string, unknown>>(sql: string): Promise<T[]> {
      queries.push(sql);
      return [{ reg: null }] as T[];
    },
  };

  const res = await readApplicationCommandLedger("proj123", {}, async () => fakeDb);
  expect(res.installed).toBe(false);
  expect(res.summary.total).toBe(0);
  expect(res.items).toEqual([]);
  expect(queries[0]).toContain("supacloud_commands.execution_receipts");
  expect(queries.some((q) => q.includes("supacloud_commands.receipts"))).toBe(false);
});

test("readApplicationCommandLedger queries execution_receipts joined with execution_audit and truncates large payloads", async () => {
  const executedSql: Array<{ sql: string; params?: unknown[] }> = [];
  const fakeDb: CommandLedgerSqlLike = {
    async unsafe<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      executedSql.push({ sql, params });
      if (sql.includes("to_regclass")) return [{ reg: "supacloud_commands.execution_receipts" }] as T[];
      if (sql.includes("COUNT(*)::int AS total")) {
        return [{ total: 3, confirmed: 2, rejected: 1, pending: 0, unknown: 0 }] as T[];
      }
      return [
        {
          tenant_id: "tenant-1",
          actor_id: "user-1",
          command: "orders.create",
          operation_key: "op-123",
          kind: "transactional",
          input_fingerprint: "a".repeat(64),
          dispatch_key: "00000000-0000-4000-8000-000000000001",
          status: "confirmed",
          audit_state: "complete",
          result: { big: "x".repeat(3000) },
          created_at: "2026-12-06T01:00:00Z",
          updated_at: "2026-12-06T01:00:01Z",
          audit_event: "command.confirmed",
          audit_details: { orderId: "ord-1" },
          audit_created_at: "2026-12-06T01:00:01Z",
        },
      ] as T[];
    },
  };

  const res = await readApplicationCommandLedger(
    "proj123",
    { command: "orders", status: "confirmed", limit: 25 },
    async () => fakeDb,
  );
  expect(res.installed).toBe(true);
  expect(res.summary).toEqual({ total: 3, confirmed: 2, rejected: 1, pending: 0, unknown: 0 });
  expect(res.items).toHaveLength(1);
  expect(res.items[0]?.result_truncated).toBe(true);
  expect(res.items[0]?.audit_event).toBe("command.confirmed");
  expect(executedSql.some((q) => /\bsupacloud_commands\.receipts\b/.test(q.sql))).toBe(false);
});

test("GET /v1/projects/:ref/applications/command-ledger authorizes request and delegates filters", async () => {
  const seenFilters: unknown[] = [];
  const routes = createApplicationRoutes({
    authorize: async () => undefined,
    projectExists: async () => true,
    commandLedger: async (ref, filter) => {
      seenFilters.push({ ref, filter });
      return {
        installed: true,
        project_ref: ref,
        summary: { total: 1, confirmed: 1, rejected: 0, pending: 0, unknown: 0 },
        items: [],
      };
    },
  });

  const response = await routes.handle(
    new Request("http://localhost/v1/projects/proj123/applications/command-ledger?command=billing&status=confirmed&limit=10"),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as { installed: boolean; project_ref: string };
  expect(body.installed).toBe(true);
  expect(seenFilters[0]).toEqual({
    ref: "proj123",
    filter: {
      command: "billing",
      status: "confirmed",
      actor_id: undefined,
      tenant_id: undefined,
      operation_key: undefined,
      limit: 10,
      offset: undefined,
    },
  });
});
