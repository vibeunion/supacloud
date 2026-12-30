import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SQL } from "bun";
import { CompiledQuery, Kysely } from "kysely";
import type { CommandIdentity } from "@supacloud/contracts";
import type { CompiledModule } from "@supacloud/app/execution";
import {
  COMMAND_LEDGER_SQL,
  COMMAND_PERSISTENCE_SQL,
  createPostgresCommandStore,
} from "@supacloud/db";
import {
  BUN_SESSION_SQL,
  PGMQ_SQL,
  createBunCommandDatabase,
  createBunPgmqQueuePort,
  createBunReadDatabase,
  createBunSqlHost,
} from "@supacloud/db/bun";
import {
  createGovernedQueueWorker,
  isQueueWorkerRetrySettlement,
  type WorkerClaim,
} from "../../host/src/worker";
import { startStarterPostgres } from "../../../scripts/lib/starter-postgres";
import {
  BUN_POSTGRES_DIALECT_CAPABILITIES,
  BunPostgresDialect,
  BunSqlCursorStreamingUnsupportedError,
  ZENSTACK_SESSION_SQL,
  createPostgresModelDatabase,
  type BunSqlConnection,
  type BunSqlPool,
  type BunSqlRows,
} from "./index";
import { schema } from "../tests/fixtures/model/generated/schema";

interface PgliteEngineLike {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; affectedRows?: number }>;
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
}

async function loadInMemoryPostgresEngine(): Promise<PgliteEngineLike> {
  const engineModulePath = resolve(
    import.meta.dir,
    "../../testing/src/pglite-harness.ts",
  );
  const mod = (await import(pathToFileURL(engineModulePath).href)) as {
    createPgliteTestEngine(dataDir?: string): Promise<PgliteEngineLike>;
  };
  return mod.createPgliteTestEngine();
}

function toBunSqlRows(
  sqlText: string,
  rows: Record<string, unknown>[],
  affectedRows?: number,
): BunSqlRows {
  const verbMatch = /^\s*([A-Za-z]+)/.exec(sqlText);
  const command = verbMatch?.[1]?.toUpperCase() ?? "SELECT";
  const result = [...rows] as unknown as Record<string, unknown>[] & {
    command?: string;
    count?: number;
  };
  Object.defineProperty(result, "command", { value: command, enumerable: false });
  if (affectedRows !== undefined) {
    Object.defineProperty(result, "count", { value: affectedRows, enumerable: false });
  }
  return result;
}

function createEmbeddedPostgresBunBridge(engine: PgliteEngineLike) {
  let queue: Promise<void> = Promise.resolve();

  const acquireSlot = async (): Promise<() => void> => {
    let releaseSlot!: () => void;
    const next = new Promise<void>((resolveSlot) => {
      releaseSlot = resolveSlot;
    });
    const prev = queue;
    queue = queue.then(() => next);
    await prev;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        releaseSlot();
      }
    };
  };

  const runUnsafe = async (text: string, parameters: unknown[] = []): Promise<BunSqlRows> => {
    const trimmed = text.trim();
    if (parameters.length === 0 && trimmed.includes(";") && trimmed.slice(0, -1).includes(";")) {
      await engine.exec(text);
      return toBunSqlRows(text, [], 0);
    }
    const res = await engine.query<Record<string, unknown>>(text, parameters);
    return toBunSqlRows(text, res.rows, res.affectedRows);
  };

  const pool: BunSqlPool = {
    async reserve(): Promise<BunSqlConnection> {
      const releaseSlot = await acquireSlot();
      return {
        unsafe(text: string, parameters: unknown[] = []) {
          return runUnsafe(text, parameters);
        },
        release() {
          releaseSlot();
        },
      };
    },
    async close() {
      await engine.close();
    },
  };

  const sqlLike = {
    unsafe<T = Record<string, unknown>[]>(text: string, parameters: unknown[] = []): Promise<T> {
      return (async () => {
        const releaseSlot = await acquireSlot();
        try {
          return (await runUnsafe(text, parameters)) as unknown as T;
        } finally {
          releaseSlot();
        }
      })();
    },
    async begin<T>(
      fn: (tx: {
        unsafe<R = Record<string, unknown>[]>(
          text: string,
          parameters?: unknown[],
        ): Promise<R>;
      }) => Promise<T>,
    ): Promise<T> {
      const releaseSlot = await acquireSlot();
      try {
        await engine.exec("BEGIN");
        try {
          const out = await fn({
            async unsafe<R = Record<string, unknown>[]>(
              text: string,
              parameters: unknown[] = [],
            ): Promise<R> {
              return (await runUnsafe(text, parameters)) as unknown as R;
            },
          });
          await engine.exec("COMMIT");
          return out;
        } catch (err) {
          await engine.exec("ROLLBACK").catch(() => {});
          throw err;
        }
      } finally {
        releaseSlot();
      }
    },
  } as unknown as SQL;

  return { pool, sql: sqlLike };
}

const RLS_AND_RPC_FIXTURE_SQL = `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_authenticated') THEN
      CREATE ROLE app_authenticated NOLOGIN;
    END IF;
  END
  $$;

  CREATE TABLE IF NOT EXISTS "Note" (
    id text PRIMARY KEY,
    owner text NOT NULL,
    value integer NOT NULL,
    steps jsonb NOT NULL DEFAULT '[]'::jsonb
  );

  ALTER TABLE "Note" ENABLE ROW LEVEL SECURITY;
  ALTER TABLE "Note" FORCE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS note_owner_rls ON "Note";
  CREATE POLICY note_owner_rls ON "Note"
    FOR ALL
    TO app_authenticated
    USING (owner = (COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'id'))
    WITH CHECK (owner = (COALESCE(NULLIF(current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'id'));

  GRANT USAGE ON SCHEMA public TO app_authenticated;
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "Note" TO app_authenticated;
  GRANT USAGE ON SCHEMA supacloud_commands TO app_authenticated;
  GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA supacloud_commands TO app_authenticated;

  CREATE OR REPLACE FUNCTION public.bump_note_value(note_id text, payload jsonb)
  RETURNS jsonb
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
  AS $fn$
  DECLARE
    caller text;
    delta integer;
    next_val integer;
  BEGIN
    caller := COALESCE(NULLIF(pg_catalog.current_setting('request.jwt.claims', true), ''), '{}')::jsonb ->> 'id';
    delta := COALESCE((payload ->> 'delta')::integer, 0);
    UPDATE public."Note"
       SET value = value + delta
     WHERE id = note_id AND owner = caller
     RETURNING value INTO next_val;
    IF next_val IS NULL THEN
      RAISE EXCEPTION 'note_not_found_or_forbidden';
    END IF;
    RETURN pg_catalog.jsonb_build_object('id', note_id, 'value', next_val);
  END;
  $fn$;

  GRANT EXECUTE ON FUNCTION public.bump_note_value(text, jsonb) TO app_authenticated;
`;

describe.serial("PostgreSQL Bun.sql static templates, PGMQ worker & BunPostgresDialect hardening", () => {
  let engine: PgliteEngineLike;
  let bridge: ReturnType<typeof createEmbeddedPostgresBunBridge>;

  beforeAll(async () => {
    engine = await loadInMemoryPostgresEngine();
    bridge = createEmbeddedPostgresBunBridge(engine);
    const coreLedgerDdl = COMMAND_PERSISTENCE_SQL.slice(
      COMMAND_PERSISTENCE_SQL.indexOf("CREATE SCHEMA"),
      COMMAND_PERSISTENCE_SQL.indexOf(
        "CREATE OR REPLACE FUNCTION supacloud_commands.enqueue_execution_recovery",
      ),
    );
    await engine.exec("CREATE EXTENSION IF NOT EXISTS pgmq;");
    await engine.exec(coreLedgerDdl);
    await engine.exec("SELECT pgmq.create('invoice_jobs');");
    await engine.exec(RLS_AND_RPC_FIXTURE_SQL);
  }, 30_000);

  afterAll(async () => {
    await bridge?.pool.close();
  }, 15_000);

  test("freezes constant SQL templates and resolves DATABASE_PREPARE for PgBouncer transaction pooling", () => {
    expect(Object.isFrozen(COMMAND_LEDGER_SQL)).toBe(true);
    expect(Object.isFrozen(BUN_SESSION_SQL)).toBe(true);
    expect(Object.isFrozen(PGMQ_SQL)).toBe(true);
    expect(Object.isFrozen(ZENSTACK_SESSION_SQL)).toBe(true);
    expect(Object.keys(COMMAND_LEDGER_SQL).length).toBeGreaterThanOrEqual(12);

    const defaultHost = createBunSqlHost({
      env: { DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/app" },
    });
    const pgbouncerHost = createBunSqlHost({
      env: {
        DATABASE_URL: "postgres://user:pass@127.0.0.1:6432/app",
        DATABASE_PREPARE: "false",
      },
    });
    expect(defaultHost.prepare).toBe(true);
    expect(pgbouncerHost.prepare).toBe(false);
    expect(() =>
      createBunSqlHost({
        env: {
          DATABASE_URL: "postgres://user:pass@127.0.0.1:6432/app",
          DATABASE_PREPARE: "invalid",
        },
      }),
    ).toThrow(/DATABASE_PREPARE/);
  });

  test("executes COMMAND_LEDGER_SQL atomically and enforces terminal & DEFERRABLE rejection audit triggers", async () => {
    const spans: string[] = [];
    const commandDb = createBunCommandDatabase(bridge.sql, {
      localRole: "app_authenticated",
      statementTimeoutMs: 5_000,
      jwtClaims: { id: "alice", role: "authenticated" },
      traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      onSqlSpan: (span) => spans.push(span.operation),
    });
    const store = createPostgresCommandStore(commandDb);
    const identity: CommandIdentity = { tenantId: "t-ledger", actorId: "alice" };
    const ref = { ...identity, command: "note.ledger", operationId: "op-1" };
    const fpA = "a".repeat(64);

    await store.transaction(async (session) => {
      await session.lock(ref);
      expect(await session.read(ref)).toBeNull();
      await session.insert({
        receipt: {
          ...ref,
          dispatchKey: crypto.randomUUID(),
          status: "confirmed",
          audit: "complete",
          result: { saved: true, count: 1 },
        },
        kind: "transactional",
        inputFingerprint: fpA,
        inputPayload: null,
      });
      await session.audit(ref, "command.confirmed", { source: "pg-test" });
    });

    await store.transaction(async (session) => {
      const stored = await session.read(ref);
      expect(stored?.receipt.status).toBe("confirmed");
      expect(stored?.receipt.result).toEqual({ saved: true, count: 1 });
      expect(stored?.inputFingerprint).toBe(fpA);
    });

    // Rollback atomicity when downstream business logic fails
    const rollbackRef = { ...identity, command: "note.ledger", operationId: "op-rollback" };
    await expect(
      store.transaction(async (session) => {
        await session.insert({
          receipt: {
            ...rollbackRef,
            dispatchKey: crypto.randomUUID(),
            status: "confirmed",
            audit: "complete",
            result: { saved: true },
          },
          kind: "transactional",
          inputFingerprint: fpA,
          inputPayload: null,
        });
        throw new Error("simulated_business_failure");
      }),
    ).rejects.toThrow();

    await store.transaction(async (session) => {
      expect(await session.read(rollbackRef)).toBeNull();
    });

    // Trigger 1: execution_terminal_guard blocks mutating confirmed receipts
    await expect(
      bridge.sql.unsafe(
        `UPDATE supacloud_commands.execution_receipts
            SET status = 'pending', audit_state = 'pending', result = NULL
          WHERE tenant_id = $1 AND actor_id = $2 AND command = $3 AND operation_key = $4`,
        [ref.tenantId, ref.actorId, ref.command, ref.operationId],
      ),
    ).rejects.toThrow(/SUPACLOUD_COMMAND_TERMINAL_RECEIPT/);

    // Trigger 2: DEFERRABLE INITIALLY DEFERRED execution_rejection_audit aborts COMMIT without audit row
    const unAuditedKey = crypto.randomUUID();
    await bridge.sql.unsafe(
      `INSERT INTO supacloud_commands.execution_receipts
         (tenant_id, actor_id, command, operation_key, kind, input_fingerprint, dispatch_key, status, audit_state, result)
       VALUES ($1, $2, 'ext.cmd', 'op-unaudited', 'external', $3, $4::uuid, 'pending', 'pending', NULL)`,
      [identity.tenantId, identity.actorId, fpA, unAuditedKey],
    );
    await expect(
      bridge.sql.begin(async (tx) => {
        await tx.unsafe(
          `UPDATE supacloud_commands.execution_receipts
              SET status = 'rejected', audit_state = 'complete', result = NULL
            WHERE dispatch_key = $1::uuid`,
          [unAuditedKey],
        );
      }),
    ).rejects.toThrow(/SUPACLOUD_COMMAND_REJECTION_AUDIT_REQUIRED/);

    expect(spans).toContain("SELECT");
    expect(spans).toContain("INSERT");
  });

  test("drives real PGMQ extension queue + @supacloud/host createGovernedQueueWorker retry & dead-letter flows", async () => {
    const queue = createBunPgmqQueuePort(bridge.sql, {
      queueName: "invoice_jobs",
      defaultVisibilityTimeoutSec: 5,
      settings: { max_attempts: 2, default_visibility_timeout_sec: 5 },
    });

    const processed: string[] = [];
    let transientFailures = 0;

    const jobModule: CompiledModule = {
      name: "InvoiceModule",
      providers: [],
      imports: [],
      exports: ["InvoiceJob"],
      controllers: [],
      routes: [],
      commands: [],
      jobs: [
        {
          className: "InvoiceJob",
          name: "invoice.process",
          serviceKey: "InvoiceJob",
          scope: "job",
        },
      ],
      createServices: () => ({}),
      createJobScope: () => ({
        InvoiceJob: {
          execute: async (input: unknown) => {
            const job = input as { invoiceId: string; mode: "flaky" | "poison" };
            if (job.mode === "flaky" && transientFailures === 0) {
              transientFailures += 1;
              throw new Error("transient_upstream_502");
            }
            if (job.mode === "poison") {
              throw new Error("permanent_schema_mismatch");
            }
            processed.push(job.invoiceId);
            return { settled: job.invoiceId };
          },
        },
      }),
    };

    const governed = await createGovernedQueueWorker({
      queue,
      modules: [jobModule],
      retry: { maxAttempts: 2, delaySeconds: 0, deadLetter: true },
      pollIntervalMs: 5_000,
      decodeClaim: (msg): WorkerClaim => ({
        id: String(msg.id),
        jobName: "invoice.process",
        input: msg.payload,
        ...(msg.readCount !== undefined ? { attempt: msg.readCount } : {}),
      }),
      messageId: (claim) => claim.id,
    });

    // Claim via governed transport and execute deterministically via processClaim (after initializing services)
    const signal = new AbortController().signal;
    await governed.worker.start();
    try {
      // Wait cleanly for initial idle poll cycle
      await queue.send({ invoiceId: "inv-201", mode: "flaky" });
      const claim1 = await governed.transport.claim(signal);
      expect(claim1?.attempt).toBe(1);
      const res1 = await governed.worker.processClaim(claim1!);
      expect(res1.status).toBe("failed");
      expect(isQueueWorkerRetrySettlement(res1.receipt)).toBe(true);

      const claim2 = await governed.transport.claim(signal);
      expect(claim2?.attempt).toBe(2);
      const res2 = await governed.worker.processClaim(claim2!);
      expect(res2.status).toBe("acknowledged");
      expect(processed).toEqual(["inv-201"]);

      // Poison message exceeds maxAttempts=2 -> archived to PGMQ archive table pgmq.a_invoice_jobs
      const poisonMsgId = await queue.send({ invoiceId: "inv-poison", mode: "poison" });
      const pClaim1 = await governed.transport.claim(signal);
      const pRes1 = await governed.worker.processClaim(pClaim1!);
      expect(isQueueWorkerRetrySettlement(pRes1.receipt)).toBe(true);

      const pClaim2 = await governed.transport.claim(signal);
      const pRes2 = await governed.worker.processClaim(pClaim2!);
      expect(pRes2.status).toBe("failed");
      expect(pRes2.receipt).toBe(true);

      expect(await governed.transport.claim(signal)).toBeNull();
      const archived = await bridge.sql.unsafe<Record<string, unknown>[]>(
        "SELECT msg_id::text AS msg_id FROM pgmq.a_invoice_jobs WHERE msg_id = $1::bigint",
        [poisonMsgId],
      );
      expect(archived[0]?.["msg_id"]).toBe(poisonMsgId);
    } finally {
      await governed.worker.stop();
    }
  });

  test("enforces PostgreSQL FORCE RLS + ZenStack policy, JSONB/arrays, real driver savepoints, RPC policy, and explicit cursor streaming rejection", async () => {
    expect(BUN_POSTGRES_DIALECT_CAPABILITIES).toEqual({
      transactions: true,
      savepoints: true,
      transactionalRlsSessionContext: true,
      jsonbParameters: true,
      arrayParameters: true,
      cursorStreaming: false,
    });

    const dialect = new BunPostgresDialect(bridge.pool);
    const driver = dialect.createDriver();
    const conn = await driver.acquireConnection();
    try {
      await driver.beginTransaction(conn, {});
      await conn.executeQuery(
        CompiledQuery.raw(
          `INSERT INTO "Note" (id, owner, value, steps) VALUES ($1, $2, $3, $4::jsonb)`,
          ["note-sp-keep", "alice", 10, JSON.stringify(["init", "committed"])],
        ),
      );
      await driver.savepoint!(conn, "inner_sp", dialect.createQueryCompiler().compileQuery.bind(dialect.createQueryCompiler()));
      await conn.executeQuery(
        CompiledQuery.raw(
          `INSERT INTO "Note" (id, owner, value, steps) VALUES ($1, $2, $3, $4::jsonb)`,
          ["note-sp-drop", "alice", 99, JSON.stringify(["rolled-back"])],
        ),
      );
      await driver.rollbackToSavepoint!(conn, "inner_sp", dialect.createQueryCompiler().compileQuery.bind(dialect.createQueryCompiler()));
      await driver.releaseSavepoint!(conn, "inner_sp", dialect.createQueryCompiler().compileQuery.bind(dialect.createQueryCompiler()));
      await driver.commitTransaction(conn);
    } finally {
      await driver.releaseConnection(conn);
      await driver.destroy();
    }

    const savedIds = await bridge.sql.unsafe<Record<string, unknown>[]>(
      `SELECT id FROM "Note" WHERE id IN ('note-sp-keep', 'note-sp-drop') ORDER BY id`,
    );
    expect(savedIds.map((r) => r["id"])).toEqual(["note-sp-keep"]);

    const arrayRows = await engine.query<Record<string, unknown>>(
      "SELECT $1::text[] AS tags, $2::int4[] AS versions",
      [["bytecode", "trim"], [18, 19]],
    );
    expect(arrayRows.rows[0]?.["tags"]).toEqual(["bytecode", "trim"]);
    expect(arrayRows.rows[0]?.["versions"]).toEqual([18, 19]);

    const kysely = new Kysely<Record<string, Record<string, unknown>>>({
      dialect: new BunPostgresDialect(bridge.pool),
    });
    try {
      const iterator = kysely.selectFrom("Note").selectAll().stream()[Symbol.asyncIterator]();
      try {
        await iterator.next();
        throw new Error("Expected BunSqlCursorStreamingUnsupportedError");
      } catch (err) {
        expect(err).toBeInstanceOf(BunSqlCursorStreamingUnsupportedError);
        expect((err as BunSqlCursorStreamingUnsupportedError).code).toBe(
          "BUN_SQL_CURSOR_STREAMING_UNSUPPORTED",
        );
      }
    } finally {
      await kysely.destroy();
    }

    const currentOwnerRows = await bridge.sql.unsafe<Record<string, unknown>[]>(
      "SELECT current_user::text AS owner_name",
    );
    const procOwner = String(currentOwnerRows[0]?.["owner_name"] ?? "postgres");

    const modelDb = createPostgresModelDatabase(schema, bridge.pool, {
      bindJwtClaims: true,
      localRole: "app_authenticated",
      statementTimeoutMs: 5_000,
      callFunction: {
        schemas: ["public"],
        owners: [procOwner],
      },
    });

    try {
      const alice = modelDb.forIdentity({ id: "alice" });
      const bob = modelDb.forIdentity({ id: "bob" });

      await alice.commandStore.transaction(async ({ transaction }) => {
        const created = await transaction.db.note.create({
          data: {
            id: "note-rls-1",
            owner: "alice",
            value: 100,
            steps: [{ step: 1, tag: "draft" }, { step: 2, tag: "published" }],
          },
        });
        expect(created.steps).toEqual([
          { step: 1, tag: "draft" },
          { step: 2, tag: "published" },
        ]);

        const bumped = await transaction.callFunction(
          "public.bump_note_value",
          ["note-rls-1", { delta: 35 }],
          { volatility: "volatile" },
        );
        expect(bumped).toEqual({ id: "note-rls-1", value: 135 });
      });

      await bob.commandStore.transaction(async ({ transaction }) => {
        const visibleToBob = await transaction.db.note.findMany();
        expect(visibleToBob).toEqual([]);

        await expect(
          transaction.callFunction(
            "public.bump_note_value",
            ["note-rls-1", { delta: 1 }],
            { volatility: "volatile" },
          ),
        ).rejects.toThrow(/note_not_found_or_forbidden/);
      });

      const afterRoleRows = await bridge.sql.unsafe<Record<string, unknown>[]>(
        "SELECT current_user::text AS active_role",
      );
      expect(afterRoleRows[0]?.["active_role"]).toBe(procOwner);
    } finally {
      await modelDb.dispose();
    }
  });
});

const externalPostgresBin = process.env["SUPACLOUD_STARTER_POSTGRES_BIN"];
test.skipIf(!externalPostgresBin)(
  "native Bun.sql cluster acceptance (prepare=true/false, statement_timeout cancellation, RLS & ledger)",
  async () => {
    const server = await startStarterPostgres(externalPostgresBin!);
    try {
      const coreLedgerDdl = COMMAND_PERSISTENCE_SQL.slice(
        COMMAND_PERSISTENCE_SQL.indexOf("CREATE SCHEMA"),
        COMMAND_PERSISTENCE_SQL.indexOf(
          "CREATE OR REPLACE FUNCTION supacloud_commands.enqueue_execution_recovery",
        ),
      );
      await server.exec(coreLedgerDdl);
      await server.exec(RLS_AND_RPC_FIXTURE_SQL);

      await server.withConnection(async (url) => {
        const ownerRows = await new SQL(url, { max: 1 }).unsafe<Record<string, unknown>[]>(
          "SELECT current_user::text AS owner_name",
        );
        const ownerName = String(ownerRows[0]?.["owner_name"] ?? "starter_test");

        for (const prepareMode of [true, false]) {
          const sqlHost = createBunSqlHost({
            env: {
              DATABASE_URL: url,
              DATABASE_PREPARE: String(prepareMode),
            },
            max: 4,
          });
          expect(sqlHost.prepare).toBe(prepareMode);

          const modelDb = createPostgresModelDatabase(schema, sqlHost.pool, {
            bindJwtClaims: true,
            localRole: "app_authenticated",
            callFunction: { schemas: ["public"], owners: [ownerName] },
          });

          try {
            const noteId = `note-native-${prepareMode}`;
            const alice = modelDb.forIdentity({ id: "alice" });
            await alice.commandStore.transaction(async ({ transaction }) => {
              await transaction.db.note.create({
                data: {
                  id: noteId,
                  owner: "alice",
                  value: 50,
                  steps: ["native", String(prepareMode)],
                },
              });
              const bumped = await transaction.callFunction(
                "public.bump_note_value",
                [noteId, { delta: 10 }],
                { volatility: "volatile" },
              );
              expect(bumped).toEqual({ id: noteId, value: 60 });
            });

            const readDb = createBunReadDatabase(sqlHost.pool, 60);
            await expect(readDb.query("SELECT pg_sleep(1.2)")).rejects.toThrow(
              /statement timeout|canceling statement/i,
            );

            const found = await alice.models.note.findUnique({ where: { id: noteId } });
            expect(found?.value).toBe(60);
            expect(found?.steps).toEqual(["native", String(prepareMode)]);
          } finally {
            await modelDb.dispose();
            await sqlHost.close();
          }
        }
      });
    } finally {
      await server.close();
    }
  },
  30_000,
);
