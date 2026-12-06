/**
 * Real PostgreSQL 18 integration test for `@supacloud/testing`:
 * - Model factories & seedModels inside rollback transactions
 * - Multi-role RLS matrix (`SET LOCAL ROLE` + `request.jwt.claims`)
 * - Durable Command idempotency & rollback atomicity with `execution_receipts` triggers
 *
 * Skips cleanly unless `SUPACLOUD_TEST_PG_URL` is configured.
 */
import { describe, expect, test } from "bun:test";
import { SQL } from "bun";
import { COMMAND_RECEIPT_SQL } from "../../db/src/command-schema";
import {
  assertRlsMatrix,
  defineModelFactory,
  runDurableCommandContractSuite,
  withRollbackTransaction,
  type DurableCommandRunner,
  type SqlExecutor,
} from "./index";

const PG_URL = process.env["SUPACLOUD_TEST_PG_URL"];
const runRealPgTest = PG_URL ? test : test.skip;

function adaptBunSql(db: SQL): SqlExecutor {
  return {
    async query<T = Record<string, unknown>>(statement: string, params?: unknown[]): Promise<T[]> {
      if (params && params.length > 0) {
        return (await db.unsafe(statement, params)) as unknown as T[];
      }
      return (await db.unsafe(statement)) as unknown as T[];
    },
  };
}

describe("PG18 real integration (@supacloud/testing)", () => {
  runRealPgTest("verifies factory seedModels, multi-role RLS matrix, and execution_receipts rollback atomicity", async () => {
    const db = new SQL(PG_URL!);
    const executor = adaptBunSql(db);
    try {
      await db.unsafe(COMMAND_RECEIPT_SQL);
      await db.unsafe(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS test_suite;
        DROP TABLE IF EXISTS test_suite.notes CASCADE;
        CREATE TABLE test_suite.notes (
          id text PRIMARY KEY,
          owner_id text NOT NULL,
          title text NOT NULL
        );
        ALTER TABLE test_suite.notes ENABLE ROW LEVEL SECURITY;
        GRANT USAGE ON SCHEMA test_suite TO authenticated;
        GRANT SELECT, INSERT ON test_suite.notes TO authenticated;
        CREATE POLICY "notes_owner_select" ON test_suite.notes
          FOR SELECT TO authenticated
          USING (owner_id = (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'));
        CREATE POLICY "notes_owner_insert" ON test_suite.notes
          FOR INSERT TO authenticated
          WITH CHECK (owner_id = (NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'));
      `);

      const noteFactory = defineModelFactory<{ id: string; owner_id: string; title: string }>({
        schema: "test_suite",
        table: "notes",
        fields: [
          { name: "id", column: "id", typeName: "String", kind: "scalar", optional: false, array: false, id: true, unique: true },
          { name: "owner_id", column: "owner_id", typeName: "String", kind: "scalar", optional: false, array: false, id: false, unique: false },
          { name: "title", column: "title", typeName: "String", kind: "scalar", optional: false, array: false, id: false, unique: false },
        ],
      });

      await withRollbackTransaction(executor, async (tx) => {
        const created = await noteFactory.create(tx, { owner_id: "user-a", title: "Secret A" });
        expect(created.owner_id).toBe("user-a");
      });

      const leaked = await db.unsafe(`SELECT count(*)::int AS cnt FROM test_suite.notes`);
      expect(Number((leaked as unknown as Array<{ cnt: number }>)[0]?.cnt ?? 0)).toBe(0);

      const matrix = await assertRlsMatrix(executor, {
        roles: [
          { label: "anon", role: "anon" },
          { label: "userA", role: "authenticated", jwtClaims: { sub: "user-a" } },
          { label: "userB", role: "authenticated", jwtClaims: { sub: "user-b" } },
        ],
        tables: [
          {
            schema: "test_suite",
            table: "notes",
            seedSql: {
              sql: `INSERT INTO test_suite.notes (id, owner_id, title) VALUES ('n-1', 'user-a', 'Owned by A')`,
            },
            probes: {
              select: { sql: `SELECT * FROM test_suite.notes` },
              insert: {
                sql: `INSERT INTO test_suite.notes (id, owner_id, title) VALUES ('n-2', 'user-a', 'By A') RETURNING id`,
              },
            },
            expectations: {
              anon: { select: "deny", insert: "deny" },
              userA: { select: "allow", insert: "allow" },
              userB: { select: "empty", insert: "deny" },
            },
          },
        ],
      });
      expect(matrix.passed).toBe(true);

      let executions = 0;
      const runner: DurableCommandRunner<{ ownerId: string; title: string; fail?: boolean }, { id: string }> = {
        async execute(inv) {
          return await db.begin(async (tx) => {
            const existing = (await tx.unsafe(
              `SELECT input_fingerprint, result FROM supacloud_commands.execution_receipts WHERE tenant_id = $1 AND actor_id = $2 AND command = $3 AND operation_key = $4 FOR UPDATE`,
              [inv.tenantId, inv.actorId, inv.command, inv.operationKey],
            )) as unknown as Array<{ input_fingerprint: string; result: { id: string } }>;
            const fp = "a".repeat(64).slice(0, 63) + (inv.input.title.length % 9);
            if (existing[0]) {
              if (existing[0].input_fingerprint !== fp) throw new Error("IDEMPOTENCY_CONFLICT");
              return existing[0].result;
            }
            executions += 1;
            const noteId = `cmd-${inv.operationKey}`;
            await tx.unsafe(
              `INSERT INTO test_suite.notes (id, owner_id, title) VALUES ($1, $2, $3)`,
              [noteId, inv.input.ownerId, inv.input.title],
            );
            const result = { id: noteId };
            await tx.unsafe(
              `INSERT INTO supacloud_commands.execution_receipts (tenant_id, actor_id, command, operation_key, kind, input_fingerprint, status, audit_state, result) VALUES ($1,$2,$3,$4,'transactional',$5,'confirmed','complete',$6::jsonb)`,
              [inv.tenantId, inv.actorId, inv.command, inv.operationKey, fp, JSON.stringify(result)],
            );
            await tx.unsafe(
              `INSERT INTO supacloud_commands.execution_audit (tenant_id, actor_id, command, operation_key, event, details) VALUES ($1,$2,$3,$4,'command.confirmed',$5::jsonb)`,
              [inv.tenantId, inv.actorId, inv.command, inv.operationKey, JSON.stringify({ noteId })],
            );
            if (inv.input.fail) throw new Error("MID_TX_FAILURE");
            return result;
          });
        },
      };

      const suite = await runDurableCommandContractSuite({
        runner,
        executor,
        baseInvocation: { tenantId: "t1", actorId: "a1", command: "notes.create", operationKey: "k1", input: { ownerId: "user-a", title: "Hello" } },
        conflictingInput: { ownerId: "user-a", title: "Changed!" },
        concurrencyInvocation: { tenantId: "t1", actorId: "a1", command: "notes.create", operationKey: "k-conc", input: { ownerId: "user-a", title: "Parallel" } },
        failingInvocation: { tenantId: "t1", actorId: "a1", command: "notes.create", operationKey: "k-fail", input: { ownerId: "user-a", title: "Rollback", fail: true } },
        getExecutionCount: () => executions,
        resetExecutionCount: () => { executions = 0; },
        countBusinessSideEffects: async (tx) => {
          const rows = await tx.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM test_suite.notes WHERE id = 'cmd-k-fail'`);
          return Number(rows[0]?.cnt ?? 0);
        },
      });
      expect(suite.rollback.leakedReceiptCount).toBe(0);
      expect(suite.rollback.leakedAuditCount).toBe(0);
      expect(suite.rollback.leakedBusinessRowCount).toBe(0);
    } finally {
      await db.close();
    }
  });
});
