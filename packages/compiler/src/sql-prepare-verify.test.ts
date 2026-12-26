import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  extractStaticSqlQueriesFromSource,
  renderTypedSqlQueriesModule,
  verifySqlQueriesAgainstPostgres,
  type SqlPrepareExecutor,
} from "./sql-prepare-verify";
import { generateSqlRowMappersFromCatalog } from "./data-catalog-generators";
import type { DataCatalogDocument } from "./data-catalog";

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

test("renderTypedSqlQueriesModule emits monomorphic object/tuple decoders and executeTypedSqlQuery", async () => {
  const queries = extractStaticSqlQueriesFromSource([
    {
      file: "src/ledger.ts",
      content: `db.query("SELECT id, amount_cents, created_at, note FROM public.ledger WHERE id = $1", ["l1"]);`,
    },
  ]);
  const verified = await verifySqlQueriesAgainstPostgres({
    queries,
    executor: {
      async prepare() {
        return {
          ok: true,
          paramTypes: ["uuid"],
          columns: [
            { name: "id", typeOid: 2950, nullable: false },
            { name: "amount_cents", typeOid: 20, nullable: false },
            { name: "created_at", typeOid: 1184, nullable: false },
            { name: "note", typeOid: 25, nullable: true },
          ],
        };
      },
    },
  });
  const tsModule = renderTypedSqlQueriesModule({ cache: verified.cache, queries });
  expect(tsModule).not.toMatch(/\bany\b/);
  expect(tsModule).not.toMatch(/\beval\s*\(/);
  expect(tsModule).not.toContain("new Function");

  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const jsCode = transpiler.transformSync(tsModule);
  const mod = await import(`data:text/javascript;base64,${Buffer.from(jsCode, "utf8").toString("base64")}`) as {
    SQL_PREPARE_QUERY_CONTRACTS: Record<string, {
      columns: readonly string[];
      isRow: (v: unknown) => boolean;
      decodeRow: (v: unknown) => Record<string, unknown>;
      decodeTupleRow: (t: readonly unknown[]) => Record<string, unknown>;
      decodeRows: (rows: readonly unknown[]) => Record<string, unknown>[];
      decodeTupleRows: (rows: readonly (readonly unknown[])[]) => Record<string, unknown>[];
    }>;
    executeTypedSqlQuery: (
      client: { unsafe: (sql: string, params?: unknown[]) => unknown },
      id: string,
      params?: readonly unknown[],
    ) => Promise<Record<string, unknown>[]>;
  };

  const contract = mod.SQL_PREPARE_QUERY_CONTRACTS["src/ledger.ts#1"]!;
  expect(contract.columns).toEqual(["id", "amount_cents", "created_at", "note"]);
  const now = new Date("2026-12-25T10:00:00.000Z");

  // Reversed property order on input row still emits fixed column order
  const objRow = contract.decodeRow({ note: null, created_at: now, amount_cents: 4200n, id: "id-1" });
  expect(Object.keys(objRow)).toEqual(["id", "amount_cents", "created_at", "note"]);
  expect(objRow).toEqual({
    id: "id-1",
    amount_cents: "4200",
    created_at: "2026-12-25T10:00:00.000Z",
    note: null,
  });

  // Ordinal tuple decoder matches Bun.SQL .values()
  const tupleRow = contract.decodeTupleRow(["id-2", 9900, now, "ok"]);
  expect(Object.keys(tupleRow)).toEqual(["id", "amount_cents", "created_at", "note"]);
  expect(tupleRow).toEqual({
    id: "id-2",
    amount_cents: "9900",
    created_at: "2026-12-25T10:00:00.000Z",
    note: "ok",
  });

  expect(() => contract.decodeRow({ id: 123, amount_cents: "1", created_at: "2026-01-01", note: null })).toThrow(TypeError);
  expect(() => contract.decodeTupleRow(["only-one"])).toThrow(TypeError);

  // isRow keeps strict raw contract (rejects numeric int8)
  expect(contract.isRow({ id: "id-1", amount_cents: 4200, created_at: "2026-01-01", note: null })).toBe(false);

  // executeTypedSqlQuery prefers .values() when present
  let usedValues = false;
  const viaValues = await mod.executeTypedSqlQuery(
    {
      unsafe() {
        const p = Promise.resolve([{ id: "wrong", amount_cents: "0", created_at: "2026-01-01", note: null }]);
        return Object.assign(p, {
          values: () => {
            usedValues = true;
            return Promise.resolve([["id-3", 7n, now, "via-values"]]);
          },
        });
      },
    },
    "src/ledger.ts#1",
    ["id-3"],
  );
  expect(usedValues).toBe(true);
  expect(viaValues).toEqual([{
    id: "id-3",
    amount_cents: "7",
    created_at: "2026-12-25T10:00:00.000Z",
    note: "via-values",
  }]);

  // executeTypedSqlQuery falls back to object rows when .values() is absent
  const viaObjects = await mod.executeTypedSqlQuery(
    {
      unsafe() {
        return Promise.resolve([{ id: "id-4", amount_cents: "11", created_at: now, note: null }]);
      },
    },
    "src/ledger.ts#1",
    ["id-4"],
  );
  expect(viaObjects).toEqual([{
    id: "id-4",
    amount_cents: "11",
    created_at: "2026-12-25T10:00:00.000Z",
    note: null,
  }]);
});

test("generateSqlRowMappersFromCatalog emits snake_case -> camelCase mappers preserving flat TS interfaces", async () => {
  const catalog = {
    version: 1,
    models: [
      {
        name: "OrderRecord",
        schema: "public",
        table: "order_records",
        ignored: false,
        fields: [
          { name: "id", column: "id", typeName: "String", kind: "scalar", optional: false, array: false, id: true, ignored: false, unique: true },
          { name: "totalCents", column: "total_cents", typeName: "BigInt", kind: "scalar", optional: false, array: false, id: false, ignored: false, unique: false },
          { name: "status", column: "status", typeName: "OrderStatus", kind: "enum", optional: false, array: false, id: false, ignored: false, unique: false },
          { name: "createdAt", column: "created_at", typeName: "DateTime", kind: "scalar", optional: false, array: false, id: false, ignored: false, unique: false },
          { name: "tags", column: "tags", typeName: "String", kind: "scalar", optional: true, array: true, id: false, ignored: false, unique: false },
        ],
      },
    ],
    enums: [
      {
        name: "OrderStatus",
        values: [{ name: "PENDING", value: "PENDING" }, { name: "PAID", value: "PAID" }],
      },
    ],
  } as unknown as DataCatalogDocument;

  const code = generateSqlRowMappersFromCatalog(catalog);
  expect(code).not.toMatch(/\bany\b/);
  expect(code).not.toMatch(/\beval\s*\(/);
  expect(code).toContain("export interface OrderRecordSqlRow");
  expect(code).toContain("export interface OrderRecordMappedRow");
  expect(code).toContain('"total_cents", "status", "created_at", "tags"');

  const tmp = await mkdtemp(join(tmpdir(), "supacloud-sql-mappers-"));
  try {
    const mapperPath = join(tmp, "sql-mappers.ts");
    await writeFile(mapperPath, code, "utf8");
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const jsCode = transpiler.transformSync(code);
    const mod = await import(`data:text/javascript;base64,${Buffer.from(jsCode, "utf8").toString("base64")}`) as {
      ORDER_RECORD_SQL_COLUMNS: readonly string[];
      ORDER_RECORD_SQL_SELECT_LIST: string;
      decodeOrderRecordSqlRow: (row: unknown) => Record<string, unknown>;
      decodeOrderRecordTupleRow: (tuple: readonly unknown[]) => Record<string, unknown>;
      decodeOrderRecordSqlRows: (rows: readonly unknown[]) => Record<string, unknown>[];
      decodeOrderRecordTupleRows: (rows: readonly (readonly unknown[])[]) => Record<string, unknown>[];
    };
    const dt = new Date("2026-12-25T12:34:56.000Z");
    expect(mod.ORDER_RECORD_SQL_COLUMNS).toEqual(["id", "total_cents", "status", "created_at", "tags"]);
    expect(mod.ORDER_RECORD_SQL_SELECT_LIST).toBe('"id", "total_cents", "status", "created_at", "tags"');
    const obj = mod.decodeOrderRecordSqlRow({
      tags: ["vip"],
      created_at: dt,
      status: "PAID",
      total_cents: 15000n,
      id: "ord-1",
    });
    expect(Object.keys(obj)).toEqual(["id", "totalCents", "status", "createdAt", "tags"]);
    expect(obj).toEqual({
      id: "ord-1",
      totalCents: "15000",
      status: "PAID",
      createdAt: "2026-12-25T12:34:56.000Z",
      tags: ["vip"],
    });
    const tup = mod.decodeOrderRecordTupleRow(["ord-2", 2500, "PENDING", dt, null]);
    expect(tup).toEqual({
      id: "ord-2",
      totalCents: "2500",
      status: "PENDING",
      createdAt: "2026-12-25T12:34:56.000Z",
      tags: null,
    });
    expect(() => mod.decodeOrderRecordTupleRow(["ord-3", "10", "BOGUS", dt, null])).toThrow(TypeError);
    expect(mod.decodeOrderRecordTupleRows([["ord-4", "1", "PAID", dt, null]])).toHaveLength(1);
    expect(mod.decodeOrderRecordSqlRows([{ id: "ord-5", total_cents: "2", status: "PAID", created_at: dt, tags: null }])).toHaveLength(1);

    // Ensure raw TS source stays valid with interface declarations preserved for .aot.ts consumption
    const bunBuild = await Bun.build({
      entrypoints: [mapperPath],
      target: "bun",
      format: "esm",
    });
    expect(bunBuild.success).toBe(true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
