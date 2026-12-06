import { expect, test } from "bun:test";
import { bindTransactionJwtClaims, createBunSqlHost, serializeJwtClaims } from "./command-bun";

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

