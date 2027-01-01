import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  analyzePostgresExplainJson,
  createPgQueryExplainExecutor,
  extractStaticSqlQueriesFromSource,
  renderTypedSqlQueriesModule,
  verifySqlQueriesAgainstPostgres,
  type SqlPrepareExecutor,
} from "./sql-prepare-verify";
import { lintLinqQueryIndexes } from "./rls-index-lint";
import { clearRustAstEngineCache, disposeRustAstWorker } from "./rust-ast-engine";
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

test("analyzePostgresExplainJson detects high-cardinality Seq Scan & External Disk Sort while sparing post-aggregation group sorts", () => {
  const externalDiskPlan = [
    {
      Plan: {
        "Node Type": "Limit",
        "Total Cost": 412.5,
        "Plan Rows": 20,
        Plans: [
          {
            "Node Type": "Sort",
            "Total Cost": 410.0,
            "Plan Rows": 12000,
            "Sort Key": ["o.total_cents DESC"],
            "Sort Method": "external merge",
            "Sort Space Type": "Disk",
            Plans: [
              {
                "Node Type": "Seq Scan",
                Schema: "public",
                "Relation Name": "orders",
                "Total Cost": 220.0,
                "Plan Rows": 12000,
                Filter: "(tenant_id = $1)",
              },
            ],
          },
        ],
      },
    },
  ];

  const badSummary = analyzePostgresExplainJson(externalDiskPlan, { minHighCardinalityRows: 1000 });
  expect(badSummary?.issues.map((i) => i.kind)).toEqual(["seq-scan", "external-sort"]);

  // Post-aggregation Sort over 4 HashAggregate groups on an indexed table scan must NOT trigger explicit-sort false positive
  const healthyPostAggSortPlan = [
    {
      Plan: {
        "Node Type": "Sort",
        "Total Cost": 45.2,
        "Plan Rows": 4,
        "Sort Key": ["(sum(o.total_cents)) DESC"],
        "Sort Space Type": "Memory",
        Plans: [
          {
            "Node Type": "HashAggregate",
            "Total Cost": 44.8,
            "Plan Rows": 4,
            Plans: [
              {
                "Node Type": "Index Scan",
                Schema: "public",
                "Relation Name": "orders",
                "Index Name": "idx_orders_tenant_status",
                "Total Cost": 32.0,
                "Plan Rows": 2500,
              },
            ],
          },
        ],
      },
    },
  ];

  const cleanSummary = analyzePostgresExplainJson(healthyPostAggSortPlan, {
    highCardinalityTables: ["public.orders"],
    minHighCardinalityRows: 1000,
  });
  expect(cleanSummary?.indexScans).toEqual(["idx_orders_tenant_status"]);
  expect(cleanSummary?.issues).toEqual([]);
});

test("bridges sql-prepare-verify & lintLinqQueryIndexes with live PGlite EXPLAIN (FORMAT JSON) to catch Seq Scan/Sort (SC4255) and clear after composite index creation", async () => {
  const pgliteCandidates = [
    resolve(import.meta.dir, "../../supacloud-js/node_modules/@electric-sql/pglite/dist/index.js"),
    resolve(import.meta.dir, "../../../../../packages/supacloud-js/node_modules/@electric-sql/pglite/dist/index.js"),
  ];
  const pgliteEntry = pgliteCandidates.find((p) => Bun.file(p).size > 0);
  expect(pgliteEntry).toBeDefined();
  const { PGlite } = (await import(pathToFileURL(pgliteEntry!).href)) as {
    PGlite: new () => {
      waitReady: Promise<void>;
      exec: (sql: string) => Promise<void>;
      query: <T = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<{ rows: T[] }>;
      close: () => Promise<void>;
    };
  };

  const pg = new PGlite();
  await pg.waitReady;

  const zmodel = [
    "datasource db {",
    '  provider = "postgresql"',
    "}",
    "model Order {",
    "  id         String @id",
    '  tenantId   String @map("tenant_id")',
    "  status     String",
    '  totalCents Int    @map("total_cents")',
    '  @@map("orders")',
    "}",
    "",
  ].join("\n");

  const linqCursorQuery = [
    'from("Order")',
    "  .where((o, p) => o.tenantId === p.tenantId)",
    "  .orderByDesc((o) => o.totalCents)",
    "  .thenByDesc((o) => o.id)",
    "  .afterCursor()",
    "  .limit(20)",
    "  .select((o) => ({ id: o.id, totalCents: o.totalCents }))",
    "",
  ].join("\n");

  // Expression predicate `lower(status) = $2` bypasses pure column-ref static AST lint,
  // proving live PGlite EXPLAIN (FORMAT JSON) catches planner Seq Scan degradations that syntax-only rules miss!
  const expressionReadSql = [
    "SELECT id, total_cents",
    "FROM public.orders",
    "WHERE lower(status) = :normStatus::text",
    "ORDER BY total_cents DESC",
    "LIMIT 15;",
    "",
  ].join("\n");

  try {
    await pg.exec(`
      CREATE TABLE public.orders (
        id text PRIMARY KEY,
        tenant_id text NOT NULL,
        status text NOT NULL,
        total_cents integer NOT NULL
      );
      INSERT INTO public.orders (id, tenant_id, status, total_cents)
      SELECT
        'ord_' || gs::text,
        'tenant_' || (gs % 20)::text,
        CASE WHEN gs % 3 = 0 THEN 'PAID' ELSE 'DRAFT' END,
        (gs * 100)
      FROM generate_series(1, 3000) AS gs;
      ANALYZE public.orders;
    `);

    const executor = createPgQueryExplainExecutor(pg);

    // 1. Live verifySqlQueriesAgainstPostgres with verifyExplainPlans catches Seq Scan + Sort & persists explainPlan into cache
    const liveVerify = await verifySqlQueriesAgainstPostgres({
      queries: [
        {
          id: "src/expr-orders.read.sql#1",
          file: "src/expr-orders.read.sql",
          line: 1,
          sql: expressionReadSql,
        },
      ],
      executor,
      verifyExplainPlans: {
        highCardinalityTables: ["public.orders"],
        minHighCardinalityRows: 100,
      },
    });
    expect(liveVerify.ok).toBe(true); // SC4255 defaults to warn unless strict: true
    const sc4255Live = liveVerify.diagnostics.filter((d) => d.errorCode === "SC4255");
    expect(sc4255Live.length).toBeGreaterThanOrEqual(1);
    expect(sc4255Live.some((d) => d.message.includes("Seq Scan on public.orders"))).toBe(true);

    // Offline CI replay (zero DB connection!) reproduces exact SC4255 from persisted explainPlan cache
    const offlineReplay = await verifySqlQueriesAgainstPostgres({
      queries: [
        {
          id: "src/expr-orders.read.sql#1",
          file: "src/expr-orders.read.sql",
          line: 1,
          sql: expressionReadSql,
        },
      ],
      cache: liveVerify.cache,
      offline: true,
      verifyExplainPlans: { strict: true },
    });
    expect(offlineReplay.ok).toBe(false);
    expect(offlineReplay.diagnostics.every((d) => d.errorCode === "SC4255" && d.severity === "error")).toBe(true);

    // 2. Unified lintLinqQueryIndexes deduplicates static E-S-R + live EXPLAIN on .linq AND catches expression Seq Scan on .read.sql
    const unifiedBefore = await lintLinqQueryIndexes({
      linqFiles: [{ file: "src/orders-cursor.linq", content: linqCursorQuery }],
      readSqlFiles: [{ file: "src/expr-orders.read.sql", content: expressionReadSql }],
      zmodelText: zmodel,
      zmodelFile: "schema.zmodel",
      explainExecutor: executor,
      explainOptions: {
        highCardinalityTables: ["public.orders"],
        minHighCardinalityRows: 100,
      },
    });

    const linqDiagsBefore = unifiedBefore.filter((d) => d.file === "src/orders-cursor.linq");
    const exprSqlDiagsBefore = unifiedBefore.filter((d) => d.file === "src/expr-orders.read.sql");
    expect(linqDiagsBefore).toHaveLength(1);
    expect(linqDiagsBefore[0]?.fix).toEqual({
      type: "add_zmodel_composite_index",
      targetFile: "schema.zmodel",
      modelName: "Order",
      fields: ["tenantId", "totalCents", "id"],
    });
    // Enriched with live PostgreSQL EXPLAIN evidence without duplicating the diagnostic!
    expect(linqDiagsBefore[0]?.evidence?.some((ev) => ev.detail.includes("PostgreSQL EXPLAIN detected"))).toBe(true);
    expect(exprSqlDiagsBefore.length).toBeGreaterThanOrEqual(1);

    // 3. Apply covering B-tree composite & expression indexes on live PGlite + ANALYZE -> 0 SC4255 warnings!
    const migrationDdl = `
      CREATE INDEX idx_orders_cursor_esr ON public.orders (tenant_id, total_cents DESC, id DESC);
      CREATE INDEX idx_orders_lower_status_total ON public.orders (lower(status), total_cents DESC);
    `;
    await pg.exec(`${migrationDdl}\nANALYZE public.orders;`);

    const unifiedAfter = await lintLinqQueryIndexes({
      linqFiles: [{ file: "src/orders-cursor.linq", content: linqCursorQuery }],
      readSqlFiles: [{ file: "src/expr-orders.read.sql", content: expressionReadSql }],
      zmodelText: zmodel,
      indexSql: migrationDdl,
      explainExecutor: executor,
      explainOptions: {
        highCardinalityTables: ["public.orders"],
        minHighCardinalityRows: 100,
      },
    });
    expect(unifiedAfter).toEqual([]);
  } finally {
    clearRustAstEngineCache();
    disposeRustAstWorker();
    await pg.close();
  }
});
