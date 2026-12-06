import { expect, test } from "bun:test";
import { defineModelFactory, seedModels } from "./factory";
import type { SqlExecutor } from "./db";

test("defineModelFactory builds deterministic catalog-derived rows with traits and inserts via parameterized SQL", async () => {
  const queries: Array<{ sql: string; params?: unknown[] }> = [];
  const executor: SqlExecutor = {
    async query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> {
      queries.push({ sql, params });
      return [{ id: params?.[0], email: params?.[1], role: params?.[2] }] as T[];
    },
  };

  const userFactory = defineModelFactory<
    { id: string; email: string; role: string; bio?: string },
    "admin"
  >(
    {
      name: "User",
      schema: "public",
      table: "users",
      fields: [
        { name: "id", column: "id", typeName: "String", kind: "scalar", optional: false, array: false, id: true, unique: true },
        { name: "email", column: "email", typeName: "String", kind: "scalar", optional: false, array: false, id: false, unique: true },
        { name: "role", column: "role", typeName: "String", kind: "scalar", optional: false, array: false, id: false, unique: false },
        { name: "bio", column: "bio", typeName: "String", kind: "scalar", optional: true, array: false, id: false, unique: false },
      ],
    },
    {
      defaults: { role: "member" },
      traits: { admin: { role: "admin" } },
      seedPrefix: "user",
    },
  );

  const built = userFactory.build();
  expect(built.email).toBe("user.1@example.test");
  expect(built.role).toBe("member");
  expect(built.bio).toBeUndefined();

  const admin = userFactory.build({}, "admin");
  expect(admin.email).toBe("user.2@example.test");
  expect(admin.role).toBe("admin");

  userFactory.reset();
  const created = await seedModels(executor, [{ factory: userFactory, count: 2 }]);
  expect(created).toHaveLength(1);
  expect(created[0]?.rows).toHaveLength(2);
  expect(queries).toHaveLength(2);
  expect(queries[0]?.sql).toBe('INSERT INTO "public"."users" ("id", "email", "role") VALUES ($1, $2, $3) RETURNING *');
  expect(queries[0]?.params?.[1]).toBe("user.1@example.test");
  expect(queries[1]?.params?.[1]).toBe("user.2@example.test");
});

test("defineModelFactory rejects invalid SQL identifiers", () => {
  expect(() =>
    defineModelFactory({ schema: "public; DROP TABLE users", table: "users" }),
  ).toThrow("Invalid PostgreSQL schema");
});
