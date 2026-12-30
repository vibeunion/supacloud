import { CompiledQuery, Kysely } from "kysely";
import { expect, test } from "bun:test";
import { BunPostgresDialect, type BunSqlPool } from "./bun-dialect";
import { createZenStackDatabase } from "./zenstack";
import { schema } from "../tests/fixtures/model/generated/schema";

test("native driver parameters, counts, savepoints and lifetime", async () => {
  const calls: Array<{ sql: string; args: unknown[] }> = []; let releases = 0, closes = 0;
  const pool: BunSqlPool = { reserve: async () => ({ unsafe: async (sql, args) => { calls.push({ sql, args }); return Object.assign([], { count: 2, command: "UPDATE" }); }, release: () => { releases++; } }), close: async () => { closes++; } };
  const factory: unknown = createZenStackDatabase;
  if (typeof factory !== "function") throw new Error("Missing model factory");
  expect(() => Reflect.apply(factory, undefined, [schema, pool, { validateInput: false }])).toThrow("cannot be overridden");
  const dialect = new BunPostgresDialect(pool);
  const driver = dialect.createDriver(); const connection = await driver.acquireConnection();
  await driver.beginTransaction(connection, { isolationLevel: "serializable", accessMode: "read write" });
  expect((await connection.executeQuery(CompiledQuery.raw("update note set value=$1", [2]))).numAffectedRows).toBe(2n);
  if (!driver.savepoint) throw new Error("Missing native savepoint support");
  const compiler = dialect.createQueryCompiler();
  await driver.savepoint(connection, 'a"b', compiler.compileQuery.bind(compiler));
  await driver.rollbackTransaction(connection);
  await driver.releaseConnection(connection); await driver.releaseConnection(connection);
  await expect(connection.executeQuery(CompiledQuery.raw("SELECT 1"))).rejects.toThrow("released");
  await driver.destroy(); expect(releases).toBe(1); expect(closes).toBe(0);
  expect(calls.map(c => c.sql)).toEqual(["BEGIN ISOLATION LEVEL serializable read write", "update note set value=$1", 'SAVEPOINT "a""b"', "ROLLBACK"]);
  expect(calls[1]?.args).toEqual([2]);
});

import { ExpressionUtils, type AttributeApplication, type SchemaDef } from "@zenstackhq/schema";
import { ZenStackClient } from "@zenstackhq/orm";
import { extractZenStackJsonColumns } from "./bun-dialect";

test("schema-bound BunPostgresDialect casts scalar Json & @json TypeDef writes as ($N::text)::jsonb without double-encoding in Bun.SQL", async () => {
  const mappedAttrs = (name: "@map" | "@@map", target: string): readonly AttributeApplication[] => [
    { name, args: [{ name: "name", value: ExpressionUtils.literal(target) }] },
  ];

  const extendedSchema: SchemaDef = {
    ...schema,
    models: {
      ...schema.models,
      Article: {
        name: "Article",
        attributes: mappedAttrs("@@map", "articles"),
        fields: {
          id: { name: "id", type: "String", id: true, attributes: [{ name: "@id" }] },
          title: { name: "title", type: "String" },
          sections: { name: "sections", type: "Json", attributes: mappedAttrs("@map", "content_sections") },
          legacyMeta: { name: "legacyMeta", type: "Json", optional: true, attributes: [{ name: "@db.Json" }] },
          authorMeta: { name: "authorMeta", type: "AuthorBadge", optional: true },
        },
        idFields: ["id"],
        uniqueFields: { id: { type: "String" } },
      },
    },
    typeDefs: {
      ...schema.typeDefs,
      AuthorBadge: {
        name: "AuthorBadge",
        fields: {
          role: { name: "role", type: "String" },
        },
      },
    },
  };

  const jsonCols = extractZenStackJsonColumns(extendedSchema);
  expect(jsonCols.get("Note")?.get("steps")).toBe("jsonb");
  expect(jsonCols.get("Article")?.get("sections")).toBe("jsonb");
  expect(jsonCols.get("articles")?.get("content_sections")).toBe("jsonb");
  expect(jsonCols.get("articles")?.get("legacyMeta")).toBe("json");
  expect(jsonCols.get("articles")?.get("authorMeta")).toBe("jsonb");
  expect(jsonCols.get("articles")?.has("title")).toBe(false);

  const executed: Array<{ sql: string; args: unknown[]; wireDecodedJson: unknown[] }> = [];
  const pool: BunSqlPool = {
    reserve: async () => ({
      unsafe: async (sql, args) => {
        // Simulate Bun.SQL OID-3802 vs OID-25 wire protocol:
        // If a parameter is NOT cast via ($N::text)::json(b), Bun.SQL OID-3802 calls JSON.stringify(arg) on strings,
        // which would double-encode ZenStack pre-serialized strings. With ($N::text)::json(b), PG receives OID-25 text
        // and parses JSON once.
        const wireDecodedJson = args.map((arg, i) => {
          const idx = i + 1;
          const isTextToJsonCast = new RegExp(`\\(\\$${idx}::text\\)::jsonb?\\b`).test(sql);
          if (isTextToJsonCast) {
            return arg === null ? null : JSON.parse(String(arg));
          }
          return arg;
        });
        executed.push({ sql, args, wireDecodedJson });
        return Object.assign(
          [{ id: "a1", title: "[raw-title]", sections: [{ heading: "正文" }], legacyMeta: null, authorMeta: { role: "editor" } }],
          { count: 1, command: "INSERT" },
        );
      },
      release: () => {},
    }),
    close: async () => {},
  };

  const client = new ZenStackClient(extendedSchema, {
    dialect: new BunPostgresDialect(pool, { schema: extendedSchema }),
  }) as unknown as {
    article: {
      create(args: unknown): Promise<unknown>;
      update(args: unknown): Promise<unknown>;
      upsert(args: unknown): Promise<unknown>;
    };
  };

  // 1. CREATE with JSON array, @db.Json object, @json TypeDef, and JSON-looking String column
  await client.article.create({
    data: {
      id: "a1",
      title: "[raw-title]",
      sections: [{ heading: "正文", body: "Hello" }],
      legacyMeta: { v: 1 },
      authorMeta: { role: "editor" },
    },
  });

  const insertCall = executed[0]!;
  expect(insertCall.sql).toContain("::text)::jsonb");
  expect(insertCall.sql).toContain("::text)::json");
  // Title ($2) is a String column and must NEVER be cast to jsonb
  expect(insertCall.sql).not.toContain("($2::text)::json");
  expect(insertCall.wireDecodedJson[1]).toBe("[raw-title]");
  expect(insertCall.wireDecodedJson[2]).toEqual([{ heading: "正文", body: "Hello" }]);
  expect(insertCall.wireDecodedJson[3]).toEqual({ v: 1 });
  expect(insertCall.wireDecodedJson[4]).toEqual({ role: "editor" });

  // 2. UPDATE with JSON scalar string and scalar number (which ZenStack pre-stringifies to '"draft"' and '42')
  await client.article.update({
    where: { id: "a1" },
    data: {
      title: "{\"literal\":true}",
      sections: "draft-scalar",
      legacyMeta: 42,
    },
  });

  const updateCall = executed[1]!;
  expect(updateCall.wireDecodedJson[0]).toBe("{\"literal\":true}");
  expect(updateCall.wireDecodedJson[1]).toBe("draft-scalar");
  expect(updateCall.wireDecodedJson[2]).toBe(42);

  // 3. UPSERT (ON CONFLICT DO UPDATE) casts both INSERT values and DO UPDATE SET values
  await client.article.upsert({
    where: { id: "a1" },
    create: {
      id: "a1",
      title: "t",
      sections: ["s1"],
    },
    update: {
      sections: ["s2"],
    },
  });

  const zenstackUpsertMutation = executed.slice(2).find((c) => /^(insert|update)\b/i.test(c.sql))!;
  expect(zenstackUpsertMutation.sql).toContain("::text)::jsonb");
  expect(zenstackUpsertMutation.wireDecodedJson).toContainEqual(["s2"]);

  // 4. Direct Kysely INSERT ... ON CONFLICT DO UPDATE casts both VALUES and DO UPDATE SET parameters
  const beforeKyselyCount = executed.length;
  const kysely = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: new BunPostgresDialect(pool, { schema: extendedSchema }),
  });
  await kysely
    .insertInto("articles")
    .values({ id: "a2", title: "k", content_sections: JSON.stringify(["ins"]) })
    .onConflict((oc) => oc.column("id").doUpdateSet({ content_sections: JSON.stringify(["upd"]) }))
    .execute();
  const onConflictCall = executed[beforeKyselyCount]!;
  expect(onConflictCall.sql).toContain("on conflict");
  expect(onConflictCall.wireDecodedJson).toContainEqual(["ins"]);
  expect(onConflictCall.wireDecodedJson).toContainEqual(["upd"]);
  await kysely.destroy();
});
