import { expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  BUN_SESSION_SQL,
  bindTransactionJwtClaims,
  createBunCommandDatabase,
  createBunReadDatabase,
  createBunSqlHost,
  extractSqlOperation,
  serializeJwtClaims,
  type SqlSpanRecord,
} from "./command-bun";

test("Bun SQL host validates and owns the runtime connection settings", async () => {
  const host = createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app" },
    max: 2,
    connectionTimeout: 1,
  });
  expect(host.pool).toBeDefined();
  await host.close();
  await host.close();
});

test("Bun SQL host bounds idle connection retention and validates lifecycle settings", async () => {
  const host = createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app" },
    idleTimeout: 15,
    maxLifetime: 300,
  });
  expect(host.pool).toBeDefined();
  await host.close();
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app" },
    idleTimeout: -1,
  })).toThrow("Invalid idleTimeout");
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app" },
    maxLifetime: 1.5,
  })).toThrow("Invalid maxLifetime");
});

test("Bun SQL host rejects conflicting or invalid connection settings", () => {
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1/app", DATABASE_SOCKET_PATH: "/tmp/app.sock" },
  })).toThrow("Conflicting database connection settings");
  expect(() => createBunSqlHost({ env: { DATABASE_URL: "https://example.test/db" } }))
    .toThrow("Invalid database URL");
});

test("bindTransactionJwtClaims validates and sets transaction-local request.jwt.claims", async () => {
  const calls: Array<{ text: string; params: readonly unknown[] }> = [];
  await bindTransactionJwtClaims(
    {
      async query(text, params = []) {
        calls.push({ text, params });
        return [];
      },
    },
    { sub: "user-1", role: "authenticated" },
  );
  expect(calls).toHaveLength(1);
  expect(calls[0]?.text).toBe("SELECT set_config('request.jwt.claims', $1, true)");
  expect(calls[0]?.params).toEqual(['{"sub":"user-1","role":"authenticated"}']);
  expect(() => serializeJwtClaims(["bad"] as unknown as Record<string, unknown>)).toThrow(TypeError);
});

test("createBunCommandDatabase and createBunReadDatabase emit sanitized SQL spans and bind traceparent", async () => {
  const executed: Array<{ text: string; params: unknown[] }> = [];
  const makeConnection = () => {
    const conn = Object.assign(
      (strings: TemplateStringsArray, ...values: unknown[]) => {
        const text = strings.join("$");
        executed.push({ text, params: values });
        const p = Promise.resolve([] as unknown[]) as Promise<unknown[]> & { cancel(): void };
        p.cancel = () => {};
        return p;
      },
      {
        unsafe(text: string, params: unknown[] = []) {
          executed.push({ text, params });
          const p = Promise.resolve([{ ok: 1 }]) as Promise<unknown[]> & { cancel(): void };
          p.cancel = () => {};
          return p;
        },
      },
    );
    return conn;
  };
  const fakePool = {
    async begin(fn: (conn: ReturnType<typeof makeConnection>) => Promise<unknown>) {
      return fn(makeConnection());
    },
  } as unknown as SQL;

  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
  const spans: SqlSpanRecord[] = [];
  const cmdDb = createBunCommandDatabase(fakePool, {
    jwtClaims: { sub: "user-1", role: "authenticated" },
    traceparent,
    onSqlSpan: (span) => spans.push(span),
  });

  await cmdDb.transaction(async (tx) => {
    await tx.query("INSERT INTO orders (id, secret_note) VALUES ($1, $2)", ["ord-1", "private-secret"]);
  });

  const readDb = createBunReadDatabase(fakePool, 3000, {
    traceparent,
    onSqlSpan: (span) => spans.push(span),
  });
  await readDb.query("SELECT id FROM orders WHERE id = $1", ["ord-1"]);

  const sessionContext = executed.find((c) => c.text === BUN_SESSION_SQL.setSessionContext);
  expect(sessionContext?.params[0]).toBeNull();
  expect(sessionContext?.params[1]).toBe('{"sub":"user-1","role":"authenticated"}');
  expect(sessionContext?.params[2]).toBe(traceparent);
  const readSessionContext = executed.find((c) => c.text === BUN_SESSION_SQL.setReadSessionContext);
  expect(readSessionContext?.params).toEqual(["3000", traceparent]);
  expect(spans).toHaveLength(2);
  expect(spans[0]).toMatchObject({ operation: "INSERT", ok: true, parameterCount: 2, inTransaction: true, traceparent });
  expect(spans[1]).toMatchObject({ operation: "SELECT", ok: true, parameterCount: 1, inTransaction: true, traceparent });
  expect(JSON.stringify(spans)).not.toContain("private-secret");
  expect(extractSqlOperation("  /* note */ -- comment\n  with cte as (select 1) select * from cte")).toBe("WITH");

  executed.length = 0;
  const rlsReadDb = createBunReadDatabase(fakePool, 2500, {
    localRole: "authenticated",
    jwtClaims: { sub: "user-42", role: "authenticated" },
    traceparent,
  });
  await rlsReadDb.query("SELECT id FROM orders WHERE id = $1", ["ord-42"]);
  expect(executed[0]?.text).toBe(BUN_SESSION_SQL.setReadOnlyTransaction);
  expect(executed[1]?.text).toBe('SET LOCAL ROLE "authenticated"');
  expect(executed[2]?.text).toBe(BUN_SESSION_SQL.setSessionContext);
  expect(executed[2]?.params).toEqual([
    "2500",
    '{"sub":"user-42","role":"authenticated"}',
    traceparent,
  ]);
});

test("createBunRealtimeDirtyHub aborts in-flight RLS read on close()", async () => {
  const { createBunRealtimeDirtyHub } = await import("./command-bun");
  const hub = createBunRealtimeDirtyHub({} as unknown as SQL, {
    enablePgListen: false,
    coalesceWindowMs: 0,
  });

  let observedSignal: AbortSignal | undefined;
  let readStartedResolve!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    readStartedResolve = resolve;
  });

  const subIter = hub.subscribe({
    tenantId: "t1",
    topic: "orders",
    rlsScopeKey: "authenticated:u1",
    emitInitialRead: true,
    read: async (sig) => {
      observedSignal = sig;
      readStartedResolve();
      return await new Promise<string>((_res, rej) => {
        sig.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
      });
    },
  });

  const nextPromise = subIter.next();
  await readStarted;
  expect(observedSignal?.aborted).toBe(false);
  await hub.close();
  expect(observedSignal?.aborted).toBe(true);
  const doneRes = await nextPromise;
  expect(doneRes.done).toBe(true);
});



