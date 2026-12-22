/**
 * Microbenchmark comparing @supacloud/compiler response serialization modes:
 * 1. TypeBox Runtime Baseline (Date normalization + Value.Clean + Value.Check + JSON.stringify)
 * 2. AOT Strict (compileStaticResponseSerializer without catalog trust plan)
 * 3. AOT Catalog-Auto-Trusted (DataCatalogDocument field-level auto-promotion with Date & residual checks)
 * 4. AOT Manual Trusted-JSON (unproved manual projection upper bound)
 *
 * Workloads:
 * - single-row: Single OrderDto with 3 extra internal DB columns stripped under normalize=true
 * - list-20-rows: { total, items: OrderDto[20] } with extra internal DB columns stripped
 * - nested-include: ZenStack Order + 1:1 nullable Customer + 1:N OrderItem[4] + 2nd-hop nullable Product
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Type, type TSchema } from "typebox";
import { Value } from "typebox/value";
import { compileDataCatalog } from "../src/data-catalog";
import {
  buildCatalogFieldTrustPlan,
  compileStaticResponseSerializer,
} from "../src/response-serializer-aot";
import type { RouteReturnProvenanceNode } from "../src/types";

type CompiledSerializerFn = (value: unknown, normalize?: boolean) => string | undefined;
type WorkloadKind = "single-row" | "list-20-rows" | "nested-include";

interface BenchModeResult {
  readonly mode: string;
  readonly workload: WorkloadKind;
  readonly medianOpsPerSec: number;
  readonly medianNsPerOp: number;
  readonly bytesPerOp: number;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted[mid] ?? 0;
}

function normalizeDatesForRuntimeBaseline(
  value: unknown,
  dateOnlyKeys: ReadonlySet<string>,
  currentKey?: string,
): unknown {
  if (value instanceof Date) {
    const iso = value.toISOString();
    return currentKey !== undefined && dateOnlyKeys.has(currentKey) ? iso.slice(0, 10) : iso;
  }
  if (Array.isArray(value)) {
    const out = new Array<unknown>(value.length);
    for (let i = 0; i < value.length; i += 1) {
      out[i] = normalizeDatesForRuntimeBaseline(value[i], dateOnlyKeys);
    }
    return out;
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      out[key] = normalizeDatesForRuntimeBaseline(record[key], dateOnlyKeys, key);
    }
    return out;
  }
  return value;
}

function createRuntimeBaselineSerializer(
  schema: TSchema,
  dateOnlyKeys: ReadonlySet<string> = new Set(),
): CompiledSerializerFn {
  return (value: unknown, normalize = true): string | undefined => {
    const dateNormalized = normalizeDatesForRuntimeBaseline(value, dateOnlyKeys);
    const cleaned = normalize ? Value.Clean(schema, dateNormalized) : dateNormalized;
    if (!Value.Check(schema, cleaned)) {
      return undefined;
    }
    return JSON.stringify(cleaned);
  };
}

function runTimedBenchmark(
  mode: string,
  workload: WorkloadKind,
  fn: () => string | undefined,
  warmupIterations: number,
  iterationsPerRound: number,
  rounds: number,
): BenchModeResult {
  let sinkLength = 0;
  for (let i = 0; i < warmupIterations; i += 1) {
    const out = fn();
    if (out === undefined) {
      throw new Error(`Serializer returned undefined during warm-up for ${mode} (${workload})`);
    }
    sinkLength ^= out.length;
  }

  const sampleOut = fn();
  if (sampleOut === undefined) {
    throw new Error(`Serializer returned undefined on sample check for ${mode} (${workload})`);
  }
  const bytesPerOp = Buffer.byteLength(sampleOut, "utf8");

  const opsSamples: number[] = [];
  const nsSamples: number[] = [];

  for (let r = 0; r < rounds; r += 1) {
    const startNs = Bun.nanoseconds();
    for (let i = 0; i < iterationsPerRound; i += 1) {
      const out = fn();
      if (out !== undefined) {
        sinkLength += out.length;
      }
    }
    const elapsedNs = Math.max(1, Bun.nanoseconds() - startNs);
    const nsPerOp = elapsedNs / iterationsPerRound;
    const opsPerSec = (iterationsPerRound * 1_000_000_000) / elapsedNs;
    nsSamples.push(nsPerOp);
    opsSamples.push(opsPerSec);
  }

  if (sinkLength === -1) {
    process.stdout.write("");
  }

  return {
    mode,
    workload,
    medianOpsPerSec: Math.round(median(opsSamples)),
    medianNsPerOp: Number(median(nsSamples).toFixed(1)),
    bytesPerOp,
  };
}

async function main(): Promise<void> {
  const zmodelSource = [
    "datasource db {",
    '  provider = "postgresql"',
    '  url = env("DATABASE_URL")',
    "}",
    "",
    "enum OrderStatus {",
    "  DRAFT",
    "  PAID",
    "  SHIPPED",
    "  CANCELLED",
    "}",
    "",
    "enum VipTier {",
    "  STANDARD",
    "  GOLD",
    "  PLATINUM",
    "}",
    "",
    "model Customer {",
    "  id        String   @id @db.Uuid",
    "  code      String   @db.VarChar(24)",
    "  vipTier   VipTier",
    "  joinedAt  DateTime @db.Timestamptz",
    "  orders    Order[]",
    "}",
    "",
    "model Product {",
    "  id           String      @id @db.Uuid",
    "  sku          String      @db.VarChar(24)",
    "  releasedDate DateTime    @db.Date",
    "  items        OrderItem[]",
    "}",
    "",
    "model OrderItem {",
    "  id        String   @id @db.Uuid",
    "  quantity  Int",
    "  unitCents Int",
    "  createdAt DateTime @db.Timestamptz",
    "  product   Product?",
    "}",
    "",
    "model Order {",
    "  id         String      @id @db.Uuid",
    "  code       String      @db.VarChar(24)",
    "  sku        String      @db.VarChar(32)",
    "  cents      Int",
    "  netOffset  Int",
    "  status     OrderStatus",
    "  createdAt  DateTime    @db.Timestamptz",
    "  memo       String?     @db.VarChar(80)",
    "  active     Boolean",
    "  customer   Customer?",
    "  items      OrderItem[]",
    "}",
  ].join("\n");

  const catalog = await compileDataCatalog({
    source: zmodelSource,
    schemaPath: "schema.zmodel",
    restExecution: "postrust",
    emitRestTypes: true,
  });

  const OrderDtoSchema = Type.Object(
    {
      id: Type.String({ format: "uuid" }),
      code: Type.String({ minLength: 1, maxLength: 32 }),
      sku: Type.String({ maxLength: 64, pattern: "^SKU-[0-9]{4}$" }),
      cents: Type.Integer({ minimum: 0 }),
      netOffset: Type.Integer({ minimum: -2147483648, maximum: 2147483647 }),
      status: Type.Union([
        Type.Literal("DRAFT"),
        Type.Literal("PAID"),
        Type.Literal("SHIPPED"),
        Type.Literal("CANCELLED"),
      ]),
      createdAt: Type.String({ format: "date-time" }),
      memo: Type.Union([Type.String({ maxLength: 100 }), Type.Null()]),
      active: Type.Boolean(),
    },
    { additionalProperties: false },
  );

  const OrderListEnvelopeSchema = Type.Object(
    {
      total: Type.Integer({ minimum: 0 }),
      items: Type.Array(OrderDtoSchema),
    },
    { additionalProperties: false },
  );

  const CustomerNestedSchema = Type.Object(
    {
      id: Type.String({ format: "uuid" }),
      code: Type.String({ maxLength: 32 }),
      vipTier: Type.Union([
        Type.Literal("STANDARD"),
        Type.Literal("GOLD"),
        Type.Literal("PLATINUM"),
      ]),
      joinedAt: Type.String({ format: "date-time" }),
    },
    { additionalProperties: false },
  );

  const ProductNestedSchema = Type.Object(
    {
      id: Type.String({ format: "uuid" }),
      sku: Type.String({ maxLength: 32, pattern: "^PRD-[0-9]{4}$" }),
      releasedDate: Type.String({ format: "date" }),
    },
    { additionalProperties: false },
  );

  const OrderItemNestedSchema = Type.Object(
    {
      id: Type.String({ format: "uuid" }),
      quantity: Type.Integer({ minimum: 1, maximum: 2147483647 }),
      unitCents: Type.Integer({ minimum: 0 }),
      createdAt: Type.String({ format: "date-time" }),
      product: Type.Union([ProductNestedSchema, Type.Null()]),
    },
    { additionalProperties: false },
  );

  const OrderNestedIncludeSchema = Type.Object(
    {
      id: Type.String({ format: "uuid" }),
      code: Type.String({ minLength: 1, maxLength: 32 }),
      cents: Type.Integer({ minimum: 0 }),
      status: Type.Union([
        Type.Literal("DRAFT"),
        Type.Literal("PAID"),
        Type.Literal("SHIPPED"),
        Type.Literal("CANCELLED"),
      ]),
      createdAt: Type.String({ format: "date-time" }),
      customer: Type.Union([CustomerNestedSchema, Type.Null()]),
      items: Type.Array(OrderItemNestedSchema),
    },
    { additionalProperties: false },
  );

  const rowProvenance: RouteReturnProvenanceNode = {
    kind: "catalog-row",
    modelName: "Order",
    keyDomain: "field",
    fields: {
      id: { domain: "string", array: false, nullable: false, optional: false },
      code: { domain: "string", array: false, nullable: false, optional: false },
      sku: { domain: "string", array: false, nullable: false, optional: false },
      cents: { domain: "number", array: false, nullable: false, optional: false },
      netOffset: { domain: "number", array: false, nullable: false, optional: false },
      status: { domain: "string", array: false, nullable: false, optional: false },
      createdAt: { domain: "string-or-date", array: false, nullable: false, optional: false },
      memo: { domain: "string", array: false, nullable: true, optional: false },
      active: { domain: "boolean", array: false, nullable: false, optional: false },
    },
  };

  const listProvenance: RouteReturnProvenanceNode = {
    kind: "object",
    properties: {
      items: { kind: "array", element: rowProvenance },
    },
    fields: {
      total: { domain: "number", array: false, nullable: false, optional: false },
    },
  };

  const nestedIncludeProvenance: RouteReturnProvenanceNode = {
    kind: "catalog-row",
    modelName: "Order",
    keyDomain: "field",
    fields: {
      id: { domain: "string", array: false, nullable: false, optional: false },
      code: { domain: "string", array: false, nullable: false, optional: false },
      cents: { domain: "number", array: false, nullable: false, optional: false },
      status: { domain: "string", array: false, nullable: false, optional: false },
      createdAt: { domain: "string-or-date", array: false, nullable: false, optional: false },
      customer: { domain: "unknown", array: false, nullable: true, optional: false },
      items: { domain: "unknown", array: true, nullable: false, optional: false },
    },
    relations: {
      customer: {
        node: {
          kind: "catalog-row",
          modelName: "Customer",
          keyDomain: "field",
          fields: {
            id: { domain: "string", array: false, nullable: false, optional: false },
            code: { domain: "string", array: false, nullable: false, optional: false },
            vipTier: { domain: "string", array: false, nullable: false, optional: false },
            joinedAt: { domain: "string-or-date", array: false, nullable: false, optional: false },
          },
        },
        nullable: true,
        optional: false,
      },
      items: {
        node: {
          kind: "array",
          element: {
            kind: "catalog-row",
            modelName: "OrderItem",
            keyDomain: "field",
            fields: {
              id: { domain: "string", array: false, nullable: false, optional: false },
              quantity: { domain: "number", array: false, nullable: false, optional: false },
              unitCents: { domain: "number", array: false, nullable: false, optional: false },
              createdAt: { domain: "string-or-date", array: false, nullable: false, optional: false },
              product: { domain: "unknown", array: false, nullable: true, optional: false },
            },
            relations: {
              product: {
                node: {
                  kind: "object",
                  properties: {},
                  fields: {
                    id: { domain: "string", array: false, nullable: false, optional: false },
                    sku: { domain: "string", array: false, nullable: false, optional: false },
                    releasedDate: { domain: "string-or-date", array: false, nullable: false, optional: false },
                  },
                },
                nullable: true,
                optional: false,
              },
            },
          },
        },
        nullable: false,
        optional: false,
      },
    },
  };

  const singleTrustPlan = buildCatalogFieldTrustPlan(OrderDtoSchema, rowProvenance, catalog);
  const listTrustPlan = buildCatalogFieldTrustPlan(OrderListEnvelopeSchema, listProvenance, catalog);
  const nestedTrustPlan = buildCatalogFieldTrustPlan(OrderNestedIncludeSchema, nestedIncludeProvenance, catalog);

  const singleStrictCode = compileStaticResponseSerializer(OrderDtoSchema, {
    exportName: "serializeSingleStrict",
  }).code;
  const singleAutoCode = compileStaticResponseSerializer(OrderDtoSchema, {
    exportName: "serializeSingleAuto",
    trustPlan: singleTrustPlan,
  }).code;
  const singleManualCode = compileStaticResponseSerializer(OrderDtoSchema, {
    exportName: "serializeSingleManual",
    trusted: true,
  }).code;

  const listStrictCode = compileStaticResponseSerializer(OrderListEnvelopeSchema, {
    exportName: "serializeListStrict",
  }).code;
  const listAutoCode = compileStaticResponseSerializer(OrderListEnvelopeSchema, {
    exportName: "serializeListAuto",
    trustPlan: listTrustPlan,
  }).code;
  const listManualCode = compileStaticResponseSerializer(OrderListEnvelopeSchema, {
    exportName: "serializeListManual",
    trusted: true,
  }).code;

  const nestedStrictCode = compileStaticResponseSerializer(OrderNestedIncludeSchema, {
    exportName: "serializeNestedStrict",
  }).code;
  const nestedAutoCode = compileStaticResponseSerializer(OrderNestedIncludeSchema, {
    exportName: "serializeNestedAuto",
    trustPlan: nestedTrustPlan,
  }).code;
  const nestedManualCode = compileStaticResponseSerializer(OrderNestedIncludeSchema, {
    exportName: "serializeNestedManual",
    trusted: true,
  }).code;

  const tempDir = await mkdtemp(join(tmpdir(), "sc-serializer-bench-"));
  try {
    const files: Readonly<Record<string, string>> = {
      "single-strict.ts": singleStrictCode,
      "single-auto.ts": singleAutoCode,
      "single-manual.ts": singleManualCode,
      "list-strict.ts": listStrictCode,
      "list-auto.ts": listAutoCode,
      "list-manual.ts": listManualCode,
      "nested-strict.ts": nestedStrictCode,
      "nested-auto.ts": nestedAutoCode,
      "nested-manual.ts": nestedManualCode,
    };
    for (const [name, content] of Object.entries(files)) {
      await writeFile(join(tempDir, name), content, "utf8");
    }

    const singleStrictMod = (await import(pathToFileURL(join(tempDir, "single-strict.ts")).href)) as {
      serializeSingleStrict: CompiledSerializerFn;
    };
    const singleAutoMod = (await import(pathToFileURL(join(tempDir, "single-auto.ts")).href)) as {
      serializeSingleAuto: CompiledSerializerFn;
    };
    const singleManualMod = (await import(pathToFileURL(join(tempDir, "single-manual.ts")).href)) as {
      serializeSingleManual: CompiledSerializerFn;
    };
    const listStrictMod = (await import(pathToFileURL(join(tempDir, "list-strict.ts")).href)) as {
      serializeListStrict: CompiledSerializerFn;
    };
    const listAutoMod = (await import(pathToFileURL(join(tempDir, "list-auto.ts")).href)) as {
      serializeListAuto: CompiledSerializerFn;
    };
    const listManualMod = (await import(pathToFileURL(join(tempDir, "list-manual.ts")).href)) as {
      serializeListManual: CompiledSerializerFn;
    };
    const nestedStrictMod = (await import(pathToFileURL(join(tempDir, "nested-strict.ts")).href)) as {
      serializeNestedStrict: CompiledSerializerFn;
    };
    const nestedAutoMod = (await import(pathToFileURL(join(tempDir, "nested-auto.ts")).href)) as {
      serializeNestedAuto: CompiledSerializerFn;
    };
    const nestedManualMod = (await import(pathToFileURL(join(tempDir, "nested-manual.ts")).href)) as {
      serializeNestedManual: CompiledSerializerFn;
    };

    const makeIsoRow = (idx: number) => ({
      id: `550e8400-e29b-41d4-a716-4466554400${String(idx % 100).padStart(2, "0")}`,
      code: `ORD-2026-${String(idx + 1).padStart(4, "0")}`,
      sku: `SKU-${String(1000 + (idx % 9000))}`,
      cents: 12500 + idx * 50,
      netOffset: -240 + idx,
      status: idx % 3 === 0 ? "PAID" : idx % 3 === 1 ? "SHIPPED" : "DRAFT",
      createdAt: "2026-12-21T09:30:15.123Z",
      memo: idx % 2 === 0 ? null : "Priority fulfillment batch",
      active: true,
      _tenantId: "tnt_enterprise_01",
      _rlsOwnerSeq: 1042 + idx,
      _rowVersionHash: "9f86d081884c7d65",
    });

    const makeDateRow = (idx: number) => ({
      ...makeIsoRow(idx),
      createdAt: new Date("2026-12-21T09:30:15.123Z"),
    });

    const makeNestedOrder = (useDate: boolean) => ({
      id: "550e8400-e29b-41d4-a716-446655440000",
      code: "ORD-2026-9001",
      cents: 42800,
      status: "PAID",
      createdAt: useDate ? new Date("2026-12-22T01:15:00.000Z") : "2026-12-22T01:15:00.000Z",
      _tenantId: "tnt_enterprise_01",
      customer: {
        id: "123e4567-e89b-42d3-a456-426614174000",
        code: "CUST-VIP-01",
        vipTier: "GOLD",
        joinedAt: useDate ? new Date("2026-01-10T08:00:00.000Z") : "2026-01-10T08:00:00.000Z",
        _customerSecret: "cust_internal_hash",
      },
      items: Array.from({ length: 4 }, (_, idx) => ({
        id: `f47ac10b-58cc-4372-a567-0e02b2c3d4${String(idx).padStart(2, "0")}`,
        quantity: idx + 1,
        unitCents: 10700,
        createdAt: useDate ? new Date("2026-12-22T01:16:00.000Z") : "2026-12-22T01:16:00.000Z",
        _itemFkOrderId: "550e8400-e29b-41d4-a716-446655440000",
        product:
          idx === 3
            ? null
            : {
                id: `9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb${String(idx).padStart(2, "0")}`,
                sku: `PRD-${String(2000 + idx)}`,
                releasedDate: useDate ? new Date("2026-11-01T00:00:00.000Z") : "2026-11-01",
                _productCost: 5100,
              },
      })),
    });

    const singleIsoRow = makeIsoRow(0);
    const singleDateRow = makeDateRow(0);
    const listIsoEnvelope = {
      total: 20,
      items: Array.from({ length: 20 }, (_, i) => makeIsoRow(i)),
    };
    const listDateEnvelope = {
      total: 20,
      items: Array.from({ length: 20 }, (_, i) => makeDateRow(i)),
    };
    const nestedIsoGraph = makeNestedOrder(false);
    const nestedDateGraph = makeNestedOrder(true);

    const runtimeSingle = createRuntimeBaselineSerializer(OrderDtoSchema);
    const runtimeList = createRuntimeBaselineSerializer(OrderListEnvelopeSchema);
    const runtimeNested = createRuntimeBaselineSerializer(
      OrderNestedIncludeSchema,
      new Set(["releasedDate"]),
    );

    const expectedNestedJson = nestedStrictMod.serializeNestedStrict(nestedIsoGraph, true);
    const autoIsoNestedJson = nestedAutoMod.serializeNestedAuto(nestedIsoGraph, true);
    const autoDateNestedJson = nestedAutoMod.serializeNestedAuto(nestedDateGraph, true);
    const manualNestedJson = nestedManualMod.serializeNestedManual(nestedIsoGraph, true);
    const runtimeNestedJson = runtimeNested(nestedDateGraph, true);

    if (
      !expectedNestedJson
      || autoIsoNestedJson !== expectedNestedJson
      || autoDateNestedJson !== expectedNestedJson
      || manualNestedJson !== expectedNestedJson
      || JSON.stringify(JSON.parse(runtimeNestedJson ?? "{}")) !== JSON.stringify(JSON.parse(expectedNestedJson))
    ) {
      throw new Error("Wire equivalence check failed on nested-include payload");
    }

    const results: BenchModeResult[] = [
      runTimedBenchmark(
        "TypeBox Runtime (Clean+Check+stringify)",
        "single-row",
        () => runtimeSingle(singleIsoRow, true),
        10_000,
        40_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Strict",
        "single-row",
        () => singleStrictMod.serializeSingleStrict(singleIsoRow, true),
        40_000,
        250_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Catalog-Auto-Trusted (Date row)",
        "single-row",
        () => singleAutoMod.serializeSingleAuto(singleDateRow, true),
        40_000,
        250_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Catalog-Auto-Trusted (ISO string row)",
        "single-row",
        () => singleAutoMod.serializeSingleAuto(singleIsoRow, true),
        40_000,
        250_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Manual Trusted-JSON",
        "single-row",
        () => singleManualMod.serializeSingleManual(singleIsoRow, true),
        40_000,
        250_000,
        7,
      ),
      runTimedBenchmark(
        "TypeBox Runtime (Clean+Check+stringify)",
        "nested-include",
        () => runtimeNested(nestedIsoGraph, true),
        3_000,
        10_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Strict",
        "nested-include",
        () => nestedStrictMod.serializeNestedStrict(nestedIsoGraph, true),
        10_000,
        60_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Catalog-Auto-Trusted (Date graph)",
        "nested-include",
        () => nestedAutoMod.serializeNestedAuto(nestedDateGraph, true),
        10_000,
        60_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Catalog-Auto-Trusted (ISO string graph)",
        "nested-include",
        () => nestedAutoMod.serializeNestedAuto(nestedIsoGraph, true),
        10_000,
        60_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Manual Trusted-JSON",
        "nested-include",
        () => nestedManualMod.serializeNestedManual(nestedIsoGraph, true),
        10_000,
        60_000,
        7,
      ),
      runTimedBenchmark(
        "TypeBox Runtime (Clean+Check+stringify)",
        "list-20-rows",
        () => runtimeList(listIsoEnvelope, true),
        1_500,
        4_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Strict",
        "list-20-rows",
        () => listStrictMod.serializeListStrict(listIsoEnvelope, true),
        5_000,
        25_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Catalog-Auto-Trusted (Date rows)",
        "list-20-rows",
        () => listAutoMod.serializeListAuto(listDateEnvelope, true),
        5_000,
        25_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Catalog-Auto-Trusted (ISO string rows)",
        "list-20-rows",
        () => listAutoMod.serializeListAuto(listIsoEnvelope, true),
        5_000,
        25_000,
        7,
      ),
      runTimedBenchmark(
        "AOT Manual Trusted-JSON",
        "list-20-rows",
        () => listManualMod.serializeListManual(listIsoEnvelope, true),
        5_000,
        25_000,
        7,
      ),
    ];

    console.log(
      JSON.stringify(
        {
          bunVersion: Bun.version,
          arch: process.arch,
          platform: process.platform,
          singlePromotedFieldCount: singleTrustPlan.size,
          listPromotedFieldCount: listTrustPlan.size,
          nestedPromotedFieldCount: nestedTrustPlan.size,
          results,
        },
        null,
        2,
      ),
    );
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

await main();
