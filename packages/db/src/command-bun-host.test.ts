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
  expect(() => createBunSqlHost({ env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/" } }))
    .toThrow("missing or invalid database name");
  expect(() => createBunSqlHost({ env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app#frag" } }))
    .toThrow("fragment is not allowed");
  expect(() => createBunSqlHost({ env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:99999/app" } }))
    .toThrow("Invalid database URL");
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app?options=-c%20search_path=evil" },
  })).toThrow('disallowed query parameter "options"');
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app?database=other" },
  })).toThrow('disallowed query parameter "database"');
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app?host=/tmp" },
  })).toThrow('disallowed query parameter "host"');
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app?sslmode=bogus" },
  })).toThrow("invalid sslmode");
});

test("Bun SQL host allows safe query params and enforces expectedDatabase boundaries", async () => {
  const safeHost = createBunSqlHost({
    env: {
      DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/supa_proj1?sslmode=require&application_name=billing&connect_timeout=5",
      SUPACLOUD_DB_EXPECTED_DATABASE: "supa_proj1",
    },
  });
  expect(safeHost.settings.database).toBe("supa_proj1");
  await safeHost.close();

  const customParamHost = createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/supa_proj1?target_session_attrs=read-write" },
    allowedQueryParams: ["target_session_attrs"],
  });
  await customParamHost.close();

  expect(() => createBunSqlHost({
    env: {
      DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/other_db",
      SUPACLOUD_DB_EXPECTED_DATABASE: "supa_proj1",
    },
  })).toThrow('Database name mismatch: expected "supa_proj1"');

  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/other_db" },
    expectedDatabase: "supa_proj1",
  })).toThrow('Database name mismatch: expected "supa_proj1"');

  expect(() => createBunSqlHost({
    env: {
      DATABASE_SOCKET_PATH: "/tmp/app.sock",
      DATABASE_NAME: "wrong_db",
      DATABASE_USER: "app_user",
    },
    expectedDatabase: "supa_proj1",
  })).toThrow('Database name mismatch: expected "supa_proj1"');
});

test("Bun SQL host resolves env-governed pool settings and clamps closeTimeout to SHUTDOWN_TIMEOUT_MS", async () => {
  const envHost = createBunSqlHost({
    env: {
      DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app",
      SUPACLOUD_DB_POOL_MAX: "6",
      SUPACLOUD_DB_IDLE_TIMEOUT: "30",
      SUPACLOUD_DB_MAX_LIFETIME: "900",
      SUPACLOUD_DB_CONNECTION_TIMEOUT: "8",
      SUPACLOUD_DB_CLOSE_TIMEOUT: "4",
    },
  });
  expect(envHost.settings).toEqual({
    database: "app",
    max: 6,
    idleTimeout: 30,
    maxLifetime: 900,
    connectionTimeout: 8,
    closeTimeout: 4,
    prepare: true,
  });
  await envHost.close();

  const overrideHost = createBunSqlHost({
    env: {
      DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app",
      SUPACLOUD_DB_POOL_MAX: "6",
      SHUTDOWN_TIMEOUT_MS: "10000",
    },
    max: 4,
    closeTimeout: 30,
  });
  expect(overrideHost.settings.max).toBe(4);
  expect(overrideHost.settings.closeTimeout).toBe(9);
  await overrideHost.close();

  const derivedShutdownHost = createBunSqlHost({
    env: {
      DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app",
      SHUTDOWN_TIMEOUT_MS: "10000",
    },
  });
  expect(derivedShutdownHost.settings.closeTimeout).toBe(5);
  await derivedShutdownHost.close();

  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app" },
    max: 0,
  })).toThrow("Invalid max");
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app" },
    connectionTimeout: 0,
  })).toThrow("Invalid connectionTimeout");
  expect(() => createBunSqlHost({
    env: { DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app" },
    closeTimeout: 301,
  })).toThrow("Invalid closeTimeout");
  expect(() => createBunSqlHost({
    env: {
      DATABASE_URL: "postgres://user:secret@127.0.0.1:5432/app",
      SHUTDOWN_TIMEOUT_MS: "0",
    },
  })).toThrow("Invalid SHUTDOWN_TIMEOUT_MS");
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



