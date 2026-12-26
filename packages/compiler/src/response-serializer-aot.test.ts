import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { compileProject } from "./compile";
import { compileDataCatalog } from "./data-catalog";
import { FIXTURE_TSCONFIG } from "./fixtures/runtime-source";
import {
  buildCatalogFieldTrustPlan,
  canCompileStaticResponseSerializer,
  compileStaticResponseSerializer,
  renderInlineResponseSerializersBlock,
} from "./response-serializer-aot";
import { expandNonRecursiveJsonRefs, inspectAotCoverage } from "./route-schema-aot";
import { scanGeneratedArtifacts } from "./type-safety";
import type { RouteReturnProvenanceNode } from "./types";

describe("compileStaticResponseSerializer", () => {
  test("serializes typed objects, primitives, formats, arrays, optional fields, unions, and non-recursive $ref in a single pass with zero type-safety diagnostics", async () => {
    const TagSchema = Type.Object(
      {
        code: Type.String({ minLength: 2, maxLength: 16 }),
        weight: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { $id: "Tag", additionalProperties: false },
    );

    const RawSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        email: Type.String({ format: "email" }),
        website: Type.String({ format: "uri" }),
        title: Type.String({ minLength: 1, maxLength: 120 }),
        count: Type.Integer({ minimum: 0, maximum: 1000 }),
        ratio: Type.Number({ minimum: 0, maximum: 1 }),
        active: Type.Boolean(),
        role: Type.Union([Type.Literal("admin"), Type.Literal("member")]),
        nullableNote: Type.Union([Type.String(), Type.Null()]),
        tags: Type.Array(Type.Ref("Tag"), { minItems: 1, maxItems: 5 }),
        optionalNote: Type.Optional(Type.String()),
      },
      {
        additionalProperties: false,
        $defs: { Tag: TagSchema },
      },
    );

    const expanded = expandNonRecursiveJsonRefs(RawSchema);
    expect(expanded).toBeDefined();
    if (!expanded) throw new Error("Expected RawSchema $ref expansion to succeed");

    expect(canCompileStaticResponseSerializer(expanded)).toBe(true);

    const compiled = compileStaticResponseSerializer(expanded, {
      exportName: "SerializeOrderSummary",
    });
    expect(compiled.exportName).toBe("SerializeOrderSummary");
    expect(compiled.code).toContain("export function SerializeOrderSummary");

    const inlineBlock = renderInlineResponseSerializersBlock([
      { exportName: "__aotSerialize_OrderSummary", schema: expanded },
    ]);
    expect(inlineBlock).toContain("function __aotSerialize_OrderSummary");

    const tempDir = await mkdtemp(join(tmpdir(), "sc-resp-serializer-aot-"));
    try {
      const modPath = join(tempDir, "serializer.ts");
      await writeFile(modPath, compiled.code, "utf8");

      const safety = await scanGeneratedArtifacts({ "serializer.ts": compiled.code }, true);
      expect(safety).toEqual([]);

      const mod = (await import(pathToFileURL(modPath).href)) as {
        SerializeOrderSummary: (value: unknown) => string | undefined;
      };

      const validPayload = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        email: "user@example.com",
        website: "https://example.com/orders/42",
        title: 'Order "Alpha"\nLine 2\t\u0007',
        count: 42,
        ratio: 0.75,
        active: true,
        role: "admin",
        nullableNote: null,
        tags: [{ code: "AOT" }, { code: "BUN", weight: 5 }],
      };

      const rawJson = mod.SerializeOrderSummary(validPayload);
      expect(rawJson).toBeDefined();
      const parsed: unknown = JSON.parse(rawJson ?? "{}");
      expect(parsed).toEqual(validPayload);

      expect(mod.SerializeOrderSummary({ ...validPayload, email: "not-an-email" })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, count: 9999 })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, ratio: Number.NaN })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, role: "guest" })).toBeUndefined();
      expect(mod.SerializeOrderSummary({ ...validPayload, unexpected: true })).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("rejects runtime codec schemas and cyclic recursive $ref cleanly", () => {
    const CodecSchema = Type.Object({
      trimmed: Type.Codec(Type.String())
        .Decode((v) => v.trim())
        .Encode((v) => v),
    });
    expect(canCompileStaticResponseSerializer(CodecSchema)).toBe(false);

    const CyclicNode = {
      $id: "Node",
      type: "object",
      properties: {
        name: { type: "string" },
        next: { $ref: "Node" },
      },
      required: ["name"],
      $defs: {
        Node: {
          type: "object",
          properties: {
            name: { type: "string" },
            next: { $ref: "Node" },
          },
          required: ["name"],
        },
      },
    } as unknown as Parameters<typeof expandNonRecursiveJsonRefs>[0];
    const expanded = expandNonRecursiveJsonRefs(CyclicNode);
    expect(expanded).toBeUndefined();
  });

  test("trusted mode emits single-pass O(K) projection skipping redundant bounds/regex/Object.keys checks while guarding NaN and escaping", async () => {
    const TrustedOrderRow = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        createdDate: Type.String({ format: "date" }),
        code: Type.String({ pattern: "^[A-Z0-9_-]+$", minLength: 3, maxLength: 32 }),
        title: Type.String({ minLength: 1, maxLength: 200 }),
        cents: Type.Integer({ minimum: 0, maximum: 1_000_000 }),
        active: Type.Boolean(),
        memo: Type.Union([Type.String({ maxLength: 100 }), Type.Null()]),
      },
      { additionalProperties: false },
    );

    const strictCompiled = compileStaticResponseSerializer(TrustedOrderRow, {
      exportName: "SerializeOrderStrict",
    });
    const trustedCompiled = compileStaticResponseSerializer(TrustedOrderRow, {
      exportName: "SerializeOrderTrusted",
      trusted: true,
    });

    // Trusted mode must omit extra-key scans, hasOwnProperty checks, regex tests, and length/range bounds
    expect(strictCompiled.code).toContain("__scSerOwnKeyCount(");
    expect(trustedCompiled.code).not.toContain("__scSerOwnKeyCount(");
    expect(trustedCompiled.code).not.toContain("Object.keys(");
    expect(trustedCompiled.code).not.toContain("hasOwnProperty");
    expect(trustedCompiled.code).not.toContain(".test(");
    expect(trustedCompiled.code).not.toContain("1000000");

    const inlineTrusted = renderInlineResponseSerializersBlock([
      { exportName: "__aotSerializeTrusted_OrderRow", schema: TrustedOrderRow, trusted: true },
    ]);
    expect(inlineTrusted).toContain("function __aotSerializeTrusted_OrderRow");
    expect(inlineTrusted).not.toContain("Object.keys(");

    const safety = await scanGeneratedArtifacts({ "trusted-serializer.ts": trustedCompiled.code }, true);
    expect(safety).toEqual([]);

    const tempDir = await mkdtemp(join(tmpdir(), "sc-trusted-resp-aot-"));
    try {
      const modPath = join(tempDir, "trusted.ts");
      await writeFile(modPath, trustedCompiled.code, "utf8");
      const mod = (await import(pathToFileURL(modPath).href)) as {
        SerializeOrderTrusted: (value: unknown, normalize?: boolean) => string | undefined;
      };

      const dbRowWithInternalColumns = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        createdDate: "2026-12-21",
        code: "ORD_2026_99",
        title: 'Trusted "Fast" Row\nLine 2',
        cents: 12800,
        active: true,
        memo: null,
        _internal_tenant_seq: 9912,
        _rls_owner_uid: "usr_secret",
      };

      // Even with normalize=false, trusted projection strips undeclared DB columns in O(K)
      const json = mod.SerializeOrderTrusted(dbRowWithInternalColumns, false);
      expect(json).toBeDefined();
      expect(JSON.parse(json ?? "{}")).toEqual({
        id: "550e8400-e29b-41d4-a716-446655440000",
        createdDate: "2026-12-21",
        code: "ORD_2026_99",
        title: 'Trusted "Fast" Row\nLine 2',
        cents: 12800,
        active: true,
        memo: null,
      });

      const withMemoJson = mod.SerializeOrderTrusted({
        ...dbRowWithInternalColumns,
        memo: 'Note "A"',
      });
      expect(JSON.parse(withMemoJson ?? "{}")).toMatchObject({ memo: 'Note "A"' });

      // Still guards non-finite numbers and missing required fields
      expect(mod.SerializeOrderTrusted({ ...dbRowWithInternalColumns, cents: Number.NaN })).toBeUndefined();
      expect(mod.SerializeOrderTrusted({ ...dbRowWithInternalColumns, cents: Number.POSITIVE_INFINITY })).toBeUndefined();
      expect(mod.SerializeOrderTrusted({ ...dbRowWithInternalColumns, title: undefined })).toBeUndefined();
      expect(mod.SerializeOrderTrusted(null)).toBeUndefined();
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("auto-promotes DataCatalogDocument invariants per field: handles Date instances, retains residual constraints, strips undeclared columns, and passes 2,000-sample differential fuzzing", async () => {
    const zmodel = [
      "datasource db {",
      '  provider = "postgresql"',
      '  url = env("DATABASE_URL")',
      "}",
      "",
      "enum OrderStatus {",
      "  DRAFT",
      "  PAID",
      "  CANCELLED",
      "}",
      "",
      "model Order {",
      "  id           String      @id @db.Uuid",
      "  legacyToken  String      @default(uuid())",
      "  sku          String      @db.VarChar(32)",
      "  buyerEmail   String",
      "  cents        Int",
      "  netOffset    Int",
      "  status       OrderStatus",
      "  activeStatus OrderStatus",
      "  createdAt    DateTime    @db.Timestamptz",
      "  billingDate  DateTime    @db.Date",
      "  memo         String?     @db.VarChar(80)",
      "  active       Boolean",
      "}",
    ].join("\n");

    const catalog = await compileDataCatalog({
      source: zmodel,
      schemaPath: "schema.zmodel",
      restExecution: "postrust",
      emitRestTypes: true,
    });

    const OrderModel = catalog.models.find((m) => m.name === "Order");
    expect(OrderModel).toBeDefined();
    expect(OrderModel?.fields.find((f) => f.name === "id")?.nativeDbType).toBe("uuid");
    expect(OrderModel?.fields.find((f) => f.name === "legacyToken")?.nativeDbType).toBeUndefined();
    expect(OrderModel?.fields.find((f) => f.name === "sku")?.nativeDbType).toBe("varchar");
    expect(OrderModel?.fields.find((f) => f.name === "sku")?.maxChars).toBe(32);
    expect(OrderModel?.fields.find((f) => f.name === "createdAt")?.nativeDbType).toBe("timestamptz");
    expect(OrderModel?.fields.find((f) => f.name === "billingDate")?.nativeDbType).toBe("date");

    const OrderResponseSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        legacyToken: Type.String({ format: "uuid" }),
        sku: Type.String({ maxLength: 64, pattern: "^SKU-[0-9]{4}$" }),
        buyerEmail: Type.String({ format: "email", maxLength: 120 }),
        cents: Type.Integer({ minimum: 0 }),
        netOffset: Type.Integer({ minimum: -2147483648, maximum: 2147483647 }),
        status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID"), Type.Literal("CANCELLED")]),
        activeStatus: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),
        createdAt: Type.String({ format: "date-time" }),
        billingDate: Type.String({ format: "date" }),
        memo: Type.Union([Type.String({ maxLength: 100 }), Type.Null()]),
        active: Type.Boolean(),
      },
      { additionalProperties: false },
    );

    const validProvenance: RouteReturnProvenanceNode = {
      kind: "catalog-row",
      modelName: "Order",
      keyDomain: "field",
      fields: {
        id: { domain: "string", array: false, nullable: false, optional: false },
        legacyToken: { domain: "string", array: false, nullable: false, optional: false },
        sku: { domain: "string", array: false, nullable: false, optional: false },
        buyerEmail: { domain: "string", array: false, nullable: false, optional: false },
        cents: { domain: "number", array: false, nullable: false, optional: false },
        netOffset: { domain: "number", array: false, nullable: false, optional: false },
        status: { domain: "string", array: false, nullable: false, optional: false },
        activeStatus: { domain: "string", array: false, nullable: false, optional: false },
        createdAt: { domain: "string-or-date", array: false, nullable: false, optional: false },
        billingDate: { domain: "date", array: false, nullable: false, optional: false },
        memo: { domain: "string", array: false, nullable: true, optional: false },
        active: { domain: "boolean", array: false, nullable: false, optional: false },
      },
    };

    // Conflicting local interface domain (id: number vs ZModel String) must fail closed with 0 promoted paths
    const conflictingProvenance: RouteReturnProvenanceNode = {
      ...validProvenance,
      fields: {
        ...validProvenance.fields,
        id: { domain: "number", array: false, nullable: false, optional: false },
      },
    };
    expect(buildCatalogFieldTrustPlan(OrderResponseSchema, conflictingProvenance, catalog).size).toBe(0);

    const trustPlan = buildCatalogFieldTrustPlan(OrderResponseSchema, validProvenance, catalog);
    expect(trustPlan.size).toBeGreaterThan(0);

    // Verify field-level trust derivations:
    // 1. @db.Uuid elides uuid format + escape loop, whereas @default(uuid()) does NOT elide uuid format
    expect(trustPlan.get("/id")).toMatchObject({
      kind: "catalog-scalar",
      elideFormat: "uuid",
      guaranteedJsonSafeAscii: true,
    });
    expect(trustPlan.get("/legacyToken")).toBeUndefined();
    // 2. @db.VarChar(32) elides maxLength <= 64, while residual pattern stays enforced in codegen
    expect(trustPlan.get("/sku")).toMatchObject({
      kind: "catalog-scalar",
      elideMaxLength: true,
    });
    // 3. Full enum elides branch checks + escape loop, while subset enum activeStatus retains check
    expect(trustPlan.get("/status")).toMatchObject({
      kind: "catalog-scalar",
      elideEnumCheck: true,
      guaranteedJsonSafeAscii: true,
    });
    expect(trustPlan.get("/activeStatus")?.kind === "catalog-scalar" && trustPlan.get("/activeStatus")).not.toMatchObject({
      elideEnumCheck: true,
    });
    // 4. DateTime fields accept Date instances
    expect(trustPlan.get("/createdAt")).toMatchObject({
      kind: "catalog-scalar",
      dateEncoding: "date-time",
      elideFormat: "date-time",
    });
    expect(trustPlan.get("/billingDate")).toMatchObject({
      kind: "catalog-scalar",
      dateEncoding: "date",
      elideFormat: "date",
    });

    const autoCompiled = compileStaticResponseSerializer(OrderResponseSchema, {
      exportName: "SerializeOrderAuto",
      trustPlan,
    });
    const strictCompiled = compileStaticResponseSerializer(OrderResponseSchema, {
      exportName: "SerializeOrderStrictRef",
    });

    // Generated code must support instanceof Date and zero hasOwnProperty on guaranteed row keys
    expect(autoCompiled.code).toContain("instanceof Date");
    expect(autoCompiled.code).not.toContain("hasOwnProperty");
    const safety = await scanGeneratedArtifacts({ "auto.ts": autoCompiled.code }, true);
    expect(safety).toEqual([]);

    const tempDir = await mkdtemp(join(tmpdir(), "sc-catalog-auto-trust-"));
    try {
      const autoModPath = join(tempDir, "auto.ts");
      const strictModPath = join(tempDir, "strict.ts");
      await writeFile(autoModPath, autoCompiled.code, "utf8");
      await writeFile(strictModPath, strictCompiled.code, "utf8");
      const autoMod = (await import(pathToFileURL(autoModPath).href)) as {
        SerializeOrderAuto: (value: unknown, normalize?: boolean) => string | undefined;
      };
      const strictMod = (await import(pathToFileURL(strictModPath).href)) as {
        SerializeOrderStrictRef: (value: unknown, normalize?: boolean) => string | undefined;
      };
      const mod = {
        SerializeOrderAuto: autoMod.SerializeOrderAuto,
        SerializeOrderStrictRef: strictMod.SerializeOrderStrictRef,
      };

      const baseRow = {
        id: "550e8400-e29b-41d4-a716-446655440000",
        legacyToken: "123e4567-e89b-42d3-a456-426614174000",
        sku: "SKU-2048",
        buyerEmail: "alice@supacloud.dev",
        cents: 4500,
        netOffset: -120,
        status: "PAID",
        activeStatus: "PAID",
        createdAt: new Date("2026-12-21T08:30:15.123Z"),
        billingDate: new Date("2026-12-21T00:00:00.000Z"),
        memo: 'Fast "Catalog" Row\nOK',
        active: true,
        _internalTenantId: "tnt_99",
        _rlsOwnerSeq: 77,
      };

      // Normalize=true (host response mode) strips undeclared DB columns in O(K) and formats Date instances
      const serialized = mod.SerializeOrderAuto(baseRow, true);
      expect(serialized).toBeDefined();
      expect(JSON.parse(serialized ?? "{}")).toEqual({
        id: "550e8400-e29b-41d4-a716-446655440000",
        legacyToken: "123e4567-e89b-42d3-a456-426614174000",
        sku: "SKU-2048",
        buyerEmail: "alice@supacloud.dev",
        cents: 4500,
        netOffset: -120,
        status: "PAID",
        activeStatus: "PAID",
        createdAt: "2026-12-21T08:30:15.123Z",
        billingDate: "2026-12-21",
        memo: 'Fast "Catalog" Row\nOK',
        active: true,
      });

      // Normalize=false (default) rejects extra undeclared properties, matching strict mode semantics
      expect(mod.SerializeOrderAuto(baseRow, false)).toBeUndefined();
      const exactKeysRow = { ...baseRow };
      delete (exactKeysRow as Record<string, unknown>)["_internalTenantId"];
      delete (exactKeysRow as Record<string, unknown>)["_rlsOwnerSeq"];
      expect(mod.SerializeOrderAuto(exactKeysRow, false)).toBe(serialized);

      // Invalid Date must return undefined cleanly without throwing RangeError
      expect(mod.SerializeOrderAuto({ ...baseRow, createdAt: new Date(Number.NaN) }, true)).toBeUndefined();
      expect(mod.SerializeOrderAuto({ ...baseRow, billingDate: new Date(Number.NaN) }, true)).toBeUndefined();

      // Residual constraints MUST still reject invalid DB rows:
      // - @default(uuid()) column without @db.Uuid still checks format: "uuid"
      expect(mod.SerializeOrderAuto({ ...baseRow, legacyToken: "manual-non-uuid-text" }, true)).toBeUndefined();
      // - @db.VarChar(32) elides maxLength: 64, but residual pattern ^SKU-[0-9]{4}$ still rejects
      expect(mod.SerializeOrderAuto({ ...baseRow, sku: "BAD-SKU" }, true)).toBeUndefined();
      // - Plain String column still checks format: "email" and maxLength: 120
      expect(mod.SerializeOrderAuto({ ...baseRow, buyerEmail: "not-an-email" }, true)).toBeUndefined();
      expect(mod.SerializeOrderAuto({ ...baseRow, buyerEmail: `${"a".repeat(115)}@example.com` }, true)).toBeUndefined();
      // - Int column still checks residual minimum: 0 and Number.isInteger
      expect(mod.SerializeOrderAuto({ ...baseRow, cents: -1 }, true)).toBeUndefined();
      expect(mod.SerializeOrderAuto({ ...baseRow, cents: 12.5 }, true)).toBeUndefined();
      expect(mod.SerializeOrderAuto({ ...baseRow, cents: Number.NaN }, true)).toBeUndefined();
      // - Subset enum activeStatus (DRAFT | PAID) still rejects DB value "CANCELLED"
      expect(mod.SerializeOrderAuto({ ...baseRow, activeStatus: "CANCELLED" }, true)).toBeUndefined();

      // 2,000-sample deterministic differential fuzzing against TypeBox Value.Clean + Value.Check + JSON.stringify
      // and strict AOT reference serializer on catalog-invariant-conforming rows
      let seed = 0x5eed2026;
      const nextRand = (): number => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(items: readonly T[]): T => items[Math.floor(nextRand() * items.length)]!;

      const validUuids = [
        "550e8400-e29b-41d4-a716-446655440000",
        "123e4567-e89b-42d3-a456-426614174000",
        "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      ];
      const legacyTokens = [...validUuids, "legacy_manual_insert", ""];
      const skus = ["SKU-0001", "SKU-9999", "SKU-42", "INVALID_SKU", 'SKU-"quote"'];
      const emails = [
        "user@example.com",
        "ops+tag@supacloud.io",
        "broken-email",
        `${"x".repeat(120)}@supacloud.io`,
      ];
      const statuses = ["DRAFT", "PAID", "CANCELLED"] as const;
      const memos: Array<string | null> = [
        null,
        "",
        'Quote " & backslash \\ & newline \n\r\t\u0007',
        "Unicode CJK 订单备注 🚀",
        "m".repeat(78),
      ];

      for (let sampleIdx = 0; sampleIdx < 2000; sampleIdx += 1) {
        const normalize = nextRand() < 0.75;
        const useDateForCreated = nextRand() < 0.6;
        const useInvalidCreatedDate = useDateForCreated && nextRand() < 0.08;
        const createdMs = 1700000000000 + Math.floor(nextRand() * 100_000_000_000);
        const createdAtVal: Date | string = useDateForCreated
          ? (useInvalidCreatedDate ? new Date(Number.NaN) : new Date(createdMs))
          : new Date(createdMs).toISOString();

        const useDateForBilling = nextRand() < 0.6;
        const useInvalidBillingDate = useDateForBilling && nextRand() < 0.08;
        const billingDateIso = new Date(createdMs).toISOString().slice(0, 10);
        const billingDateVal: Date | string = useDateForBilling
          ? (useInvalidBillingDate ? new Date(Number.NaN) : new Date(`${billingDateIso}T00:00:00.000Z`))
          : billingDateIso;

        const centsRoll = nextRand();
        const centsVal =
          centsRoll < 0.7
            ? Math.floor(nextRand() * 500_000)
            : centsRoll < 0.85
              ? -Math.floor(nextRand() * 500) - 1
              : centsRoll < 0.93
                ? 19.75
                : Number.NaN;

        const netOffsetVal = Math.floor((nextRand() - 0.5) * 2_000_000);
        const row: Record<string, unknown> = {
          id: pick(validUuids),
          legacyToken: pick(legacyTokens),
          sku: pick(skus),
          buyerEmail: pick(emails),
          cents: centsVal,
          netOffset: netOffsetVal,
          status: pick(statuses),
          activeStatus: pick(statuses),
          createdAt: createdAtVal,
          billingDate: billingDateVal,
          memo: pick(memos),
          active: nextRand() < 0.5,
        };
        if (nextRand() < 0.45) {
          row["_extraColA"] = sampleIdx;
          row["_extraColB"] = "internal";
        }
        if (nextRand() < 0.05) {
          delete row["buyerEmail"];
        }

        const actualJson = mod.SerializeOrderAuto(row, normalize);

        // Compute reference oracle result: convert valid Date instances to their wire string form first
        const createdInvalid = createdAtVal instanceof Date && !Number.isFinite(createdAtVal.getTime());
        const billingInvalid = billingDateVal instanceof Date && !Number.isFinite(billingDateVal.getTime());
        if (createdInvalid || billingInvalid) {
          expect(actualJson).toBeUndefined();
          continue;
        }

        const oracleInput: Record<string, unknown> = {
          ...row,
          createdAt: createdAtVal instanceof Date ? createdAtVal.toISOString() : createdAtVal,
          billingDate: billingDateVal instanceof Date ? billingDateVal.toISOString().slice(0, 10) : billingDateVal,
        };

        const strictRefJson = mod.SerializeOrderStrictRef(oracleInput, normalize);
        expect(actualJson).toBe(strictRefJson);

        // Cross-check against TypeBox Value.Clean + Value.Check when Value.Check agrees with format semantics
        const candidateForTypeBox = normalize
          ? (Value.Clean(OrderResponseSchema, structuredClone(oracleInput)) as Record<string, unknown>)
          : oracleInput;
        const typeBoxPasses = Value.Check(OrderResponseSchema, candidateForTypeBox);
        if (!typeBoxPasses) {
          expect(actualJson).toBeUndefined();
        } else if (actualJson !== undefined) {
          expect(JSON.parse(actualJson)).toEqual(candidateForTypeBox);
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("auto-promotes ZModel catalog routes end-to-end in compileProject without manual trusted-json and isolates shared DTO schemas across untrusted routes", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-catalog-auto-promote-e2e-"));
    try {
      await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
      await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
      await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
      await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));

      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "catalog-auto-promote-e2e", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );
      await writeFile(
        join(project, "schema.zmodel"),
        [
          "datasource db {",
          '  provider = "postgresql"',
          '  url = env("DATABASE_URL")',
          "}",
          "",
          "enum OrderStatus {",
          "  DRAFT",
          "  PAID",
          "}",
          "",
          "model Order {",
          "  id        String      @id @db.Uuid",
          "  code      String      @db.VarChar(24)",
          "  cents     Int",
          "  status    OrderStatus",
          "  createdAt DateTime    @db.Timestamptz",
          "}",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/runtime.ts"),
        [
          "export function Module(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Injectable(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Controller(_p?: string, _o?: unknown): ClassDecorator { return () => {}; }",
          "export function Get(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "",
          "export interface OrderRow {",
          "  id: string;",
          "  code: string;",
          "  cents: number;",
          '  status: "DRAFT" | "PAID";',
          "  createdAt: Date | string;",
          "}",
          "",
          "export const PublicOrderDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          "  cents: Type.Integer({ minimum: 0 }),",
          '  status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),',
          '  createdAt: Type.String({ format: "date-time" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderListDto = Type.Object({",
          "  total: Type.Integer({ minimum: 0 }),",
          "  items: Type.Array(PublicOrderDto),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/orders.module.ts"),
        [
          'import { Controller, Get, Injectable, Module } from "./runtime";',
          'import { type OrderRow, PublicOrderDto, PublicOrderListDto } from "./contracts";',
          "",
          "export const runtimeState = {",
          "  negativeCents: false,",
          "  externalBadUuid: false,",
          "};",
          "",
          '@Injectable({ scope: "application" })',
          '@Controller("/orders")',
          "export class OrdersController {",
          '  @Get("/single", { effect: false, responses: { 200: PublicOrderDto } })',
          "  getCatalogOrder(): OrderRow {",
          "    return {",
          '      id: "550e8400-e29b-41d4-a716-446655440000",',
          '      code: "ORD-2026",',
          "      cents: runtimeState.negativeCents ? -50 : 9800,",
          '      status: "PAID",',
          '      createdAt: new Date("2026-12-21T09:15:00.000Z"),',
          '      _secretHash: "DO_NOT_LEAK",',
          "    } as OrderRow;",
          "  }",
          "",
          '  @Get("/list", { effect: false, responses: { 200: PublicOrderListDto } })',
          "  listCatalogOrders(): { total: number; items: OrderRow[] } {",
          "    return {",
          "      total: 1,",
          "      items: [this.getCatalogOrder()],",
          "    };",
          "  }",
          "",
          "  // Shares PublicOrderDto with /single, but returns an untrusted plain object (NOT OrderRow)",
          '  @Get("/external", { effect: false, responses: { 200: PublicOrderDto } })',
          "  getExternalOrder(): { id: string; code: string; cents: number; status: string; createdAt: string } {",
          "    return {",
          '      id: runtimeState.externalBadUuid ? "not-a-uuid" : "123e4567-e89b-42d3-a456-426614174000",',
          '      code: "EXT-1",',
          "      cents: 1200,",
          '      status: "DRAFT",',
          '      createdAt: "2026-12-21T10:00:00.000Z",',
          "    };",
          "  }",
          "}",
          "",
          "@Module({",
          '  name: "orders",',
          "  controllers: [OrdersController],",
          "})",
          "export class OrdersModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: "schema.zmodel",
        hostTarget: "bun-native",
        requireStaticAot: true,
        requireRouteContracts: true,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const catalog = await compileDataCatalog({
        source: await readFile(join(project, "schema.zmodel"), "utf8"),
        schemaPath: "schema.zmodel",
        restExecution: "postrust",
        emitRestTypes: true,
      });
      const coverage = inspectAotCoverage(compiled.graph, { catalog });
      expect(coverage.summary.autoPromotedRoutes).toBe(2);
      expect(coverage.summary.manualTrustedRoutes).toBe(0);

      const singleCov = coverage.routes.find((r) => r.path === "/orders/single");
      const listCov = coverage.routes.find((r) => r.path === "/orders/list");
      const externalCov = coverage.routes.find((r) => r.path === "/orders/external");
      expect(singleCov?.serializerTrustMode).toBe("catalog-auto-trusted");
      expect(singleCov?.autoPromotedPaths).toContain("/id");
      expect(listCov?.serializerTrustMode).toBe("catalog-auto-trusted");
      expect(listCov?.autoPromotedPaths).toContain("/items/*/id");
      expect(externalCov?.serializerTrustMode).toBe("strict");

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      const generatedSafety = await scanGeneratedArtifacts({ "application.ts": appCode }, false);
      expect(generatedSafety).toEqual([]);

      // Shared PublicOrderDto MUST emit BOTH __aotSerializeAuto_PublicOrderDto (for /orders/single)
      // AND __aotSerialize_PublicOrderDto (for /orders/external) without cross-route pollution!
      expect(appCode).toContain("__aotSerializeAuto_PublicOrderDto");
      expect(appCode).toContain("__aotSerialize_PublicOrderDto");
      expect(appCode).toContain("__aotSerializeAuto_PublicOrderListDto");

      const ordersSourceMod = (await import(pathToFileURL(join(project, "src/orders.module.ts")).href)) as {
        runtimeState: { negativeCents: boolean; externalBadUuid: boolean };
      };
      const generatedApp = (await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`)) as {
        createCompiledModules: () => readonly unknown[];
      };
      const hostMod = (await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href)) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
        };
      };

      const app = hostMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
      });
      await app.initialize();
      try {
        // 1. Auto-promoted route serializes Date instance & strips _secretHash in O(K)
        const singleRes = await app.fetch(new Request("http://localhost/orders/single"));
        expect(singleRes.status).toBe(200);
        const singleBody = await singleRes.json();
        expect(singleBody).toEqual({
          id: "550e8400-e29b-41d4-a716-446655440000",
          code: "ORD-2026",
          cents: 9800,
          status: "PAID",
          createdAt: "2026-12-21T09:15:00.000Z",
        });

        // 2. Auto-promoted envelope list route works on nested items[]
        const listRes = await app.fetch(new Request("http://localhost/orders/list"));
        expect(listRes.status).toBe(200);
        expect(await listRes.json()).toEqual({
          total: 1,
          items: [singleBody],
        });

        // 3. Residual minimum: 0 constraint on Int cents is still enforced on auto-promoted route!
        ordersSourceMod.runtimeState.negativeCents = true;
        const negRes = await app.fetch(new Request("http://localhost/orders/single"));
        ordersSourceMod.runtimeState.negativeCents = false;
        expect(negRes.status).toBe(500);
        expect(await negRes.json()).toMatchObject({ code: "RESPONSE_VALIDATION_ERROR" });

        // 4. Untrusted route sharing PublicOrderDto still enforces UUID regex strictly!
        ordersSourceMod.runtimeState.externalBadUuid = true;
        const extBadRes = await app.fetch(new Request("http://localhost/orders/external"));
        ordersSourceMod.runtimeState.externalBadUuid = false;
        expect(extBadRes.status).toBe(500);
        expect(await extBadRes.json()).toMatchObject({ code: "RESPONSE_VALIDATION_ERROR" });
      } finally {
        await app.destroy();
      }
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("auto-promotes ZenStack nested 1:1 nullable and 1:N array include/select relations, fails closed on relation mismatches, and passes 2,500-sample differential fuzzing", async () => {
    const zmodel = [
      "datasource db {",
      '  provider = "postgresql"',
      '  url = env("DATABASE_URL")',
      "}",
      "",
      "enum OrderStatus {",
      "  DRAFT",
      "  PAID",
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
      "  id       String   @id @db.Uuid",
      "  code     String   @db.VarChar(24)",
      "  email    String",
      "  vipTier  VipTier",
      "  joinedAt DateTime @db.Timestamptz",
      "  orders   Order[]",
      "}",
      "",
      "model Product {",
      "  id           String      @id @db.Uuid",
      "  sku          String      @db.VarChar(24)",
      "  title        String      @db.VarChar(80)",
      "  releasedDate DateTime    @db.Date",
      "  items        OrderItem[]",
      "}",
      "",
      "model OrderItem {",
      "  id        String   @id @db.Uuid",
      "  orderId   String   @db.Uuid",
      "  productId String?  @db.Uuid",
      "  quantity  Int",
      "  unitCents Int",
      "  createdAt DateTime @db.Timestamptz",
      "  product   Product?",
      "}",
      "",
      "model Order {",
      "  id         String      @id @db.Uuid",
      "  customerId String?     @db.Uuid",
      "  code       String      @db.VarChar(24)",
      "  totalCents Int",
      "  status     OrderStatus",
      "  createdAt  DateTime    @db.Timestamptz",
      "  customer   Customer?",
      "  items      OrderItem[]",
      "}",
    ].join("\n");

    const catalog = await compileDataCatalog({
      source: zmodel,
      schemaPath: "schema.zmodel",
      restExecution: "postrust",
      emitRestTypes: true,
    });

    const CustomerIncludeSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        code: Type.String({ maxLength: 32 }),
        email: Type.String({ format: "email", maxLength: 100 }),
        vipTier: Type.Union([Type.Literal("STANDARD"), Type.Literal("GOLD")]),
        joinedAt: Type.String({ format: "date-time" }),
      },
      { additionalProperties: false },
    );

    const ProductSelectSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        sku: Type.String({ maxLength: 32, pattern: "^PRD-[0-9]{4}$" }),
        releasedDate: Type.String({ format: "date" }),
      },
      { additionalProperties: false },
    );

    const OrderItemIncludeSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        quantity: Type.Integer({ minimum: 1, maximum: 2147483647 }),
        unitCents: Type.Integer({ minimum: 0 }),
        createdAt: Type.String({ format: "date-time" }),
        product: Type.Union([ProductSelectSchema, Type.Null()]),
      },
      { additionalProperties: false },
    );

    const OrderDetailSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        code: Type.String({ maxLength: 32 }),
        totalCents: Type.Integer({ minimum: 0 }),
        status: Type.Union([
          Type.Literal("DRAFT"),
          Type.Literal("PAID"),
          Type.Literal("CANCELLED"),
        ]),
        createdAt: Type.String({ format: "date-time" }),
        customer: Type.Union([CustomerIncludeSchema, Type.Null()]),
        items: Type.Array(OrderItemIncludeSchema, { maxItems: 3 }),
      },
      { additionalProperties: false },
    );

    const customerProv: RouteReturnProvenanceNode = {
      kind: "catalog-row",
      modelName: "Customer",
      keyDomain: "field",
      fields: {
        id: { domain: "string", array: false, nullable: false, optional: false },
        code: { domain: "string", array: false, nullable: false, optional: false },
        email: { domain: "string", array: false, nullable: false, optional: false },
        vipTier: { domain: "string", array: false, nullable: false, optional: false },
        joinedAt: { domain: "string-or-date", array: false, nullable: false, optional: false },
      },
    };

    // Structural anonymous `select` projection for 2nd-hop 1:1 nullable `product`
    const productSelectProv: RouteReturnProvenanceNode = {
      kind: "object",
      properties: {},
      fields: {
        id: { domain: "string", array: false, nullable: false, optional: false },
        sku: { domain: "string", array: false, nullable: false, optional: false },
        releasedDate: { domain: "string-or-date", array: false, nullable: false, optional: false },
      },
      nullable: true,
    };

    const orderItemProv: RouteReturnProvenanceNode = {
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
        product: { node: productSelectProv, nullable: true, optional: false },
      },
    };

    const orderWithRelationsProv: RouteReturnProvenanceNode = {
      kind: "catalog-row",
      modelName: "Order",
      keyDomain: "field",
      fields: {
        id: { domain: "string", array: false, nullable: false, optional: false },
        code: { domain: "string", array: false, nullable: false, optional: false },
        totalCents: { domain: "number", array: false, nullable: false, optional: false },
        status: { domain: "string", array: false, nullable: false, optional: false },
        createdAt: { domain: "string-or-date", array: false, nullable: false, optional: false },
        customer: { domain: "unknown", array: false, nullable: true, optional: false },
        items: { domain: "unknown", array: true, nullable: false, optional: false },
      },
      relations: {
        customer: { node: customerProv, nullable: true, optional: false },
        items: {
          node: { kind: "array", element: orderItemProv },
          nullable: false,
          optional: false,
        },
      },
    };

    // Fail-closed guard 1: wrong branded model on relation (`Product` on `Order.customer`)
    const wrongModelRelationProv: RouteReturnProvenanceNode = {
      ...orderWithRelationsProv,
      relations: {
        ...orderWithRelationsProv.relations,
        customer: {
          node: { ...customerProv, modelName: "Product" },
          nullable: true,
          optional: false,
        },
      },
    };
    expect(buildCatalogFieldTrustPlan(OrderDetailSchema, wrongModelRelationProv, catalog).size).toBe(0);

    // Fail-closed guard 2: cardinality mismatch (array on 1:1 `customer`, or single object on 1:N `items`)
    const wrongCardinalityProv: RouteReturnProvenanceNode = {
      ...orderWithRelationsProv,
      relations: {
        ...orderWithRelationsProv.relations,
        customer: {
          node: { kind: "array", element: customerProv },
          nullable: false,
          optional: false,
        },
      },
    };
    expect(buildCatalogFieldTrustPlan(OrderDetailSchema, wrongCardinalityProv, catalog).size).toBe(0);

    // Fail-closed guard 3: alien non-catalog property on unbranded structural `select` projection refuses to promote that child
    const alienProductProv: RouteReturnProvenanceNode = {
      ...orderWithRelationsProv,
      relations: {
        ...orderWithRelationsProv.relations,
        items: {
          node: {
            kind: "array",
            element: {
              ...orderItemProv,
              relations: {
                product: {
                  node: {
                    kind: "object",
                    properties: {},
                    fields: {
                      ...productSelectProv.fields,
                      computedMockField: { domain: "string", array: false, nullable: false, optional: false },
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
    const alienPlan = buildCatalogFieldTrustPlan(OrderDetailSchema, alienProductProv, catalog);
    expect(alienPlan.get("/id")).toBeDefined();
    expect(alienPlan.get("/items/*/id")).toBeDefined();
    expect(alienPlan.get("/items/*/product")).toBeUndefined();
    expect(alienPlan.get("/items/*/product/id")).toBeUndefined();

    // Valid multi-hop plan promotes root Order, 1:1 nullable Customer, 1:N OrderItem, and 2nd-hop 1:1 nullable Product
    const trustPlan = buildCatalogFieldTrustPlan(OrderDetailSchema, orderWithRelationsProv, catalog);
    expect(trustPlan.get("")).toMatchObject({ kind: "catalog-row", model: "Order" });
    expect(trustPlan.get("/customer")).toMatchObject({ kind: "catalog-row", model: "Customer" });
    expect(trustPlan.get("/customer/id")).toMatchObject({ kind: "catalog-scalar", model: "Customer", elideFormat: "uuid" });
    expect(trustPlan.get("/customer/joinedAt")).toMatchObject({ kind: "catalog-scalar", model: "Customer", dateEncoding: "date-time" });
    expect(trustPlan.get("/items/*")).toMatchObject({ kind: "catalog-row", model: "OrderItem" });
    expect(trustPlan.get("/items/*/id")).toMatchObject({ kind: "catalog-scalar", model: "OrderItem", elideFormat: "uuid" });
    expect(trustPlan.get("/items/*/quantity")).toMatchObject({ kind: "catalog-scalar", model: "OrderItem", elideMaxBound: true });
    expect(trustPlan.get("/items/*/product")).toMatchObject({ kind: "catalog-row", model: "Product" });
    expect(trustPlan.get("/items/*/product/id")).toMatchObject({ kind: "catalog-scalar", model: "Product", elideFormat: "uuid" });
    expect(trustPlan.get("/items/*/product/sku")).toMatchObject({ kind: "catalog-scalar", model: "Product", elideMaxLength: true });
    expect(trustPlan.get("/items/*/product/releasedDate")).toMatchObject({
      kind: "catalog-scalar",
      model: "Product",
      dateEncoding: "date",
      elideFormat: "date",
    });

    const autoCompiled = compileStaticResponseSerializer(OrderDetailSchema, {
      exportName: "SerializeOrderWithRelationsAuto",
      trustPlan,
    });
    const strictCompiled = compileStaticResponseSerializer(OrderDetailSchema, {
      exportName: "SerializeOrderWithRelationsStrict",
    });

    // Zero hasOwnProperty across root Order, nested Customer, nested OrderItem, and nested Product
    expect(autoCompiled.code).not.toContain("hasOwnProperty");
    expect(await scanGeneratedArtifacts({ "auto-rel.ts": autoCompiled.code }, true)).toEqual([]);

    const tempDir = await mkdtemp(join(tmpdir(), "sc-nested-rel-fuzz-"));
    try {
      const autoPath = join(tempDir, "auto-rel.ts");
      const strictPath = join(tempDir, "strict-rel.ts");
      await writeFile(autoPath, autoCompiled.code, "utf8");
      await writeFile(strictPath, strictCompiled.code, "utf8");
      const autoMod = (await import(pathToFileURL(autoPath).href)) as {
        SerializeOrderWithRelationsAuto: (value: unknown, normalize?: boolean) => string | undefined;
      };
      const strictMod = (await import(pathToFileURL(strictPath).href)) as {
        SerializeOrderWithRelationsStrict: (value: unknown, normalize?: boolean) => string | undefined;
      };

      let seed = 0x77a12026;
      const nextRand = (): number => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const pick = <T>(arr: readonly T[]): T => arr[Math.floor(nextRand() * arr.length)]!;

      const uuids = [
        "550e8400-e29b-41d4-a716-446655440000",
        "123e4567-e89b-42d3-a456-426614174000",
        "f47ac10b-58cc-4372-a567-0e02b2c3d479",
      ];
      const orderStatuses = ["DRAFT", "PAID", "CANCELLED"] as const;
      const vipTiers = ["STANDARD", "GOLD", "PLATINUM"] as const;
      const emails = ["vip@supacloud.io", "buyer+1@example.com", "invalid-email"];
      const productSkus = ["PRD-1001", "PRD-8899", "BAD-PRD", 'PRD-"quote"'];

      const makeDateOrIso = (mode: "date-time" | "date"): { raw: Date | string; invalid: boolean } => {
        const ms = 1700000000000 + Math.floor(nextRand() * 90_000_000_000);
        if (nextRand() < 0.55) {
          if (nextRand() < 0.05) {
            return { raw: new Date(Number.NaN), invalid: true };
          }
          const d = mode === "date"
            ? new Date(`${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`)
            : new Date(ms);
          return { raw: d, invalid: false };
        }
        const s = mode === "date" ? new Date(ms).toISOString().slice(0, 10) : new Date(ms).toISOString();
        return { raw: s, invalid: false };
      };

      for (let idx = 0; idx < 2500; idx += 1) {
        const normalize = nextRand() < 0.75;
        let hasInvalidDate = false;

        const orderCreated = makeDateOrIso("date-time");
        if (orderCreated.invalid) hasInvalidDate = true;

        // 1:1 Left Join nullable customer (35% null, 65% populated)
        let customerRaw: Record<string, unknown> | null = null;
        let customerOracle: Record<string, unknown> | null = null;
        if (nextRand() >= 0.35) {
          const joined = makeDateOrIso("date-time");
          if (joined.invalid) hasInvalidDate = true;
          customerRaw = {
            id: pick(uuids),
            code: `CUST-${String(idx % 500)}`,
            email: pick(emails),
            vipTier: pick(vipTiers),
            joinedAt: joined.raw,
          };
          if (nextRand() < 0.4) {
            customerRaw["_customerTenantHash"] = "secret_cust";
          }
          customerOracle = {
            ...customerRaw,
            joinedAt: joined.raw instanceof Date && !joined.invalid ? joined.raw.toISOString() : joined.raw,
          };
        }

        // 1:N child array items (0..4 items, testing empty [], 1..3 valid, and 4 exceeding maxItems: 3)
        const itemCount = Math.floor(nextRand() * 5);
        const itemsRaw: Array<Record<string, unknown>> = [];
        const itemsOracle: Array<Record<string, unknown>> = [];
        for (let itemIdx = 0; itemIdx < itemCount; itemIdx += 1) {
          const itemCreated = makeDateOrIso("date-time");
          if (itemCreated.invalid) hasInvalidDate = true;

          let productRaw: Record<string, unknown> | null = null;
          let productOracle: Record<string, unknown> | null = null;
          if (nextRand() >= 0.4) {
            const relDate = makeDateOrIso("date");
            if (relDate.invalid) hasInvalidDate = true;
            productRaw = {
              id: pick(uuids),
              sku: pick(productSkus),
              releasedDate: relDate.raw,
            };
            if (nextRand() < 0.35) {
              productRaw["_productCostCents"] = 99;
            }
            productOracle = {
              ...productRaw,
              releasedDate:
                relDate.raw instanceof Date && !relDate.invalid
                  ? relDate.raw.toISOString().slice(0, 10)
                  : relDate.raw,
            };
          }

          const qtyRoll = nextRand();
          const quantity = qtyRoll < 0.8 ? Math.floor(nextRand() * 10) + 1 : qtyRoll < 0.92 ? 0 : -2;
          const unitRoll = nextRand();
          const unitCents = unitRoll < 0.88 ? Math.floor(nextRand() * 50_000) : -50;

          const itemObj: Record<string, unknown> = {
            id: pick(uuids),
            quantity,
            unitCents,
            createdAt: itemCreated.raw,
            product: productRaw,
          };
          if (nextRand() < 0.35) {
            itemObj["_orderIdFk"] = pick(uuids);
          }
          itemsRaw.push(itemObj);
          itemsOracle.push({
            ...itemObj,
            createdAt:
              itemCreated.raw instanceof Date && !itemCreated.invalid
                ? itemCreated.raw.toISOString()
                : itemCreated.raw,
            product: productOracle,
          });
        }

        const totalRoll = nextRand();
        const totalCents =
          totalRoll < 0.85 ? Math.floor(nextRand() * 200_000) : totalRoll < 0.95 ? -10 : Number.NaN;

        const orderRaw: Record<string, unknown> = {
          id: pick(uuids),
          code: `ORD-${String(idx)}`,
          totalCents,
          status: pick(orderStatuses),
          createdAt: orderCreated.raw,
          customer: customerRaw,
          items: itemsRaw,
        };
        if (nextRand() < 0.4) {
          orderRaw["_rlsTenantSeq"] = idx;
        }

        const actualJson = autoMod.SerializeOrderWithRelationsAuto(orderRaw, normalize);
        if (hasInvalidDate) {
          expect(actualJson).toBeUndefined();
          continue;
        }

        const orderOracle: Record<string, unknown> = {
          ...orderRaw,
          createdAt:
            orderCreated.raw instanceof Date ? orderCreated.raw.toISOString() : orderCreated.raw,
          customer: customerOracle,
          items: itemsOracle,
        };

        const strictRefJson = strictMod.SerializeOrderWithRelationsStrict(orderOracle, normalize);
        expect(actualJson).toBe(strictRefJson);

        const candidateForTypeBox = normalize
          ? (Value.Clean(OrderDetailSchema, structuredClone(orderOracle)) as Record<string, unknown>)
          : orderOracle;
        const typeBoxPasses = Value.Check(OrderDetailSchema, candidateForTypeBox);
        if (!typeBoxPasses) {
          expect(actualJson).toBeUndefined();
        } else if (actualJson !== undefined) {
          expect(JSON.parse(actualJson)).toEqual(candidateForTypeBox);
        }
      }
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  test("auto-promotes ZenStack nested 1:1 nullable & 1:N include routes end-to-end across intersection, interface extends, and OrderGetPayload aliases while recording nested fieldProofs in trust-axioms.manifest.json", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-nested-relations-e2e-"));
    try {
      await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
      await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
      await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
      await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));

      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "nested-relations-e2e", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );

      const zmodelSource = [
        "datasource db {",
        '  provider = "postgresql"',
        '  url = env("DATABASE_URL")',
        "}",
        "",
        "enum OrderStatus {",
        "  DRAFT",
        "  PAID",
        "}",
        "",
        "model Customer {",
        "  id       String   @id @db.Uuid",
        "  code     String   @db.VarChar(24)",
        "  email    String",
        "  joinedAt DateTime @db.Timestamptz",
        "  orders   Order[]",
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
        "  totalCents Int",
        "  status     OrderStatus",
        "  createdAt  DateTime    @db.Timestamptz",
        "  customer   Customer?",
        "  items      OrderItem[]",
        "}",
      ].join("\n");
      await writeFile(join(project, "schema.zmodel"), zmodelSource, "utf8");

      await writeFile(
        join(project, "src/runtime.ts"),
        [
          "export function Module(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Injectable(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Controller(_p?: string, _o?: unknown): ClassDecorator { return () => {}; }",
          "export function Get(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "",
          "export interface CustomerRow {",
          "  id: string;",
          "  code: string;",
          "  email: string;",
          "  joinedAt: Date | string;",
          "}",
          "",
          "export interface OrderItemRow {",
          "  id: string;",
          "  quantity: number;",
          "  unitCents: number;",
          "  createdAt: Date | string;",
          "}",
          "",
          "export interface OrderRow {",
          "  id: string;",
          "  code: string;",
          "  totalCents: number;",
          '  status: "DRAFT" | "PAID";',
          "  createdAt: Date | string;",
          "}",
          "",
          "// Simulates ZenStack CLI generated `<Model>GetPayload<Args>` mapped plain result",
          "export type OrderGetPayload<_Args> = {",
          "  id: string;",
          "  code: string;",
          "  totalCents: number;",
          '  status: "DRAFT" | "PAID";',
          "  createdAt: Date;",
          "  customer: { id: string; code: string; email: string; joinedAt: Date } | null;",
          "  items: Array<{",
          "    id: string;",
          "    quantity: number;",
          "    unitCents: number;",
          "    createdAt: Date;",
          "    product: { id: string; sku: string; releasedDate: Date } | null;",
          "  }>;",
          "};",
          "",
          "export interface OrderWithCustomerExtends extends OrderRow {",
          '  customer: Pick<CustomerRow, "id" | "code" | "email" | "joinedAt"> | null;',
          "}",
          "",
          "export const PublicCustomerDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          '  email: Type.String({ format: "email" }),',
          '  joinedAt: Type.String({ format: "date-time" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicProductDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          '  sku: Type.String({ maxLength: 32, pattern: "^PRD-[0-9]{4}$" }),',
          '  releasedDate: Type.String({ format: "date" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderItemDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  quantity: Type.Integer({ minimum: 1 }),",
          "  unitCents: Type.Integer({ minimum: 0 }),",
          '  createdAt: Type.String({ format: "date-time" }),',
          "  product: Type.Union([PublicProductDto, Type.Null()]),",
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderDetailDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          "  totalCents: Type.Integer({ minimum: 0 }),",
          '  status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),',
          '  createdAt: Type.String({ format: "date-time" }),',
          "  customer: Type.Union([PublicCustomerDto, Type.Null()]),",
          "  items: Type.Array(PublicOrderItemDto),",
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderCustomerOnlyDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          "  totalCents: Type.Integer({ minimum: 0 }),",
          '  status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),',
          '  createdAt: Type.String({ format: "date-time" }),',
          "  customer: Type.Union([PublicCustomerDto, Type.Null()]),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        join(project, "src/orders.module.ts"),
        [
          'import { Controller, Get, Injectable, Module } from "./runtime";',
          "import {",
          "  type CustomerRow,",
          "  type OrderGetPayload,",
          "  type OrderItemRow,",
          "  type OrderRow,",
          "  type OrderWithCustomerExtends,",
          "  PublicOrderCustomerOnlyDto,",
          "  PublicOrderDetailDto,",
          '} from "./contracts";',
          "",
          "export const nestedState = {",
          "  nullCustomer: false,",
          "  badCustomerEmail: false,",
          "  zeroItemQty: false,",
          "  badProductSku: false,",
          "};",
          "",
          "type OrderIncludeIntersection = OrderRow & {",
          "  customer: CustomerRow | null;",
          "  items: Array<OrderItemRow & {",
          "    product: { id: string; sku: string; releasedDate: Date | string } | null;",
          "  }>;",
          "};",
          "",
          '@Injectable({ scope: "application" })',
          '@Controller("/orders")',
          "export class OrdersController {",
          '  @Get("/detail-intersection", { effect: false, responses: { 200: PublicOrderDetailDto } })',
          "  getIntersectionDetail(): OrderIncludeIntersection {",
          "    return {",
          '      id: "550e8400-e29b-41d4-a716-446655440000",',
          '      code: "ORD-REL-1",',
          "      totalCents: 18600,",
          '      status: "PAID",',
          '      createdAt: new Date("2026-12-22T01:00:00.000Z"),',
          '      _orderSecret: "STRIP_ME_ROOT",',
          "      customer: nestedState.nullCustomer",
          "        ? null",
          "        : ({",
          '            id: "123e4567-e89b-42d3-a456-426614174000",',
          '            code: "CUST-01",',
          '            email: nestedState.badCustomerEmail ? "not-an-email" : "alice@supacloud.io",',
          '            joinedAt: new Date("2026-01-15T12:00:00.000Z"),',
          '            _customerSecret: "STRIP_ME_CUSTOMER",',
          "          } as CustomerRow),",
          "      items: [",
          "        {",
          '          id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",',
          "          quantity: nestedState.zeroItemQty ? 0 : 2,",
          "          unitCents: 9300,",
          '          createdAt: new Date("2026-12-22T01:05:00.000Z"),',
          '          _itemSecret: "STRIP_ME_ITEM",',
          "          product: {",
          '            id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",',
          '            sku: nestedState.badProductSku ? "INVALID" : "PRD-2048",',
          '            releasedDate: new Date("2026-11-01T00:00:00.000Z"),',
          '            _productSecret: "STRIP_ME_PRODUCT",',
          "          } as { id: string; sku: string; releasedDate: Date },",
          "        } as OrderItemRow & { product: { id: string; sku: string; releasedDate: Date } },",
          "        {",
          '          id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6e",',
          "          quantity: 1,",
          "          unitCents: 0,",
          '          createdAt: new Date("2026-12-22T01:06:00.000Z"),',
          "          product: null,",
          "        },",
          "      ],",
          "    } as OrderIncludeIntersection;",
          "  }",
          "",
          '  @Get("/detail-getpayload", { effect: false, responses: { 200: PublicOrderDetailDto } })',
          "  getZenStackPayload(): OrderGetPayload<{ include: { customer: true; items: { include: { product: true } } } }> {",
          "    return this.getIntersectionDetail() as OrderGetPayload<{ include: { customer: true; items: { include: { product: true } } } }>;",
          "  }",
          "",
          '  @Get("/detail-extends", { effect: false, responses: { 200: PublicOrderCustomerOnlyDto } })',
          "  getInterfaceExtends(): OrderWithCustomerExtends {",
          "    const detail = this.getIntersectionDetail();",
          "    return {",
          "      id: detail.id,",
          "      code: detail.code,",
          "      totalCents: detail.totalCents,",
          "      status: detail.status,",
          "      createdAt: detail.createdAt,",
          "      customer: detail.customer,",
          "    };",
          "  }",
          "}",
          "",
          "@Module({",
          '  name: "orders",',
          "  controllers: [OrdersController],",
          "})",
          "export class OrdersModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        requireStaticAot: true,
        requireRouteContracts: true,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const catalog = await compileDataCatalog({
        source: zmodelSource,
        schemaPath: "schema.zmodel",
        restExecution: "postrust",
        emitRestTypes: true,
      });
      const coverage = inspectAotCoverage(compiled.graph, { catalog });
      expect(coverage.summary.autoPromotedRoutes).toBe(3);

      for (const routePath of ["/orders/detail-intersection", "/orders/detail-getpayload"]) {
        const cov = coverage.routes.find((r) => r.path === routePath);
        expect(cov?.serializerTrustMode).toBe("catalog-auto-trusted");
        expect(cov?.autoPromotedPaths).toContain("/customer");
        expect(cov?.autoPromotedPaths).toContain("/customer/id");
        expect(cov?.autoPromotedPaths).toContain("/items/*");
        expect(cov?.autoPromotedPaths).toContain("/items/*/id");
        expect(cov?.autoPromotedPaths).toContain("/items/*/product");
        expect(cov?.autoPromotedPaths).toContain("/items/*/product/id");
        expect(cov?.autoPromotedPaths).toContain("/items/*/product/releasedDate");
      }

      const extendsCov = coverage.routes.find((r) => r.path === "/orders/detail-extends");
      expect(extendsCov?.serializerTrustMode).toBe("catalog-auto-trusted");
      expect(extendsCov?.autoPromotedPaths).toContain("/customer/id");

      // Verify trust-axioms.manifest.json records all 4 models (Order, Customer, OrderItem, Product)
      const manifestRaw = await readFile(join(project, "generated/trust-axioms.manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw) as {
        autoPromotedRoutes: Array<{
          path: string;
          fieldProofs: Array<{
            jsonPath: string;
            catalogModel: string;
            catalogField?: string;
            elidedChecks: string[];
            retainedResidualChecks: string[];
            dateEncoding?: string;
          }>;
        }>;
      };
      const intersectionProof = manifest.autoPromotedRoutes.find((r) => r.path === "/orders/detail-intersection");
      expect(intersectionProof).toBeDefined();
      expect(intersectionProof?.fieldProofs.find((p) => p.jsonPath === "/customer")?.catalogModel).toBe("Customer");
      expect(intersectionProof?.fieldProofs.find((p) => p.jsonPath === "/items/*")?.catalogModel).toBe("OrderItem");
      expect(intersectionProof?.fieldProofs.find((p) => p.jsonPath === "/items/*/product")?.catalogModel).toBe("Product");
      expect(intersectionProof?.fieldProofs.find((p) => p.jsonPath === "/items/*/product/sku")).toMatchObject({
        catalogModel: "Product",
        catalogField: "sku",
        elidedChecks: ["maxLength"],
        retainedResidualChecks: ["pattern"],
      });

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(await scanGeneratedArtifacts({ "application.ts": appCode }, false)).toEqual([]);

      const ordersMod = (await import(pathToFileURL(join(project, "src/orders.module.ts")).href)) as {
        nestedState: {
          nullCustomer: boolean;
          badCustomerEmail: boolean;
          zeroItemQty: boolean;
          badProductSku: boolean;
        };
      };
      const generatedApp = (await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`)) as {
        createCompiledModules: () => readonly unknown[];
      };
      const hostMod = (await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href)) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
        };
      };

      const app = hostMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
      });
      await app.initialize();
      try {
        // 1. Populated 1:1 customer + 1:N items (with both non-null and null 2nd-hop product), stripping all _*Secret keys
        const res1 = await app.fetch(new Request("http://localhost/orders/detail-intersection"));
        expect(res1.status).toBe(200);
        const body1 = await res1.json();
        expect(body1).toEqual({
          id: "550e8400-e29b-41d4-a716-446655440000",
          code: "ORD-REL-1",
          totalCents: 18600,
          status: "PAID",
          createdAt: "2026-12-22T01:00:00.000Z",
          customer: {
            id: "123e4567-e89b-42d3-a456-426614174000",
            code: "CUST-01",
            email: "alice@supacloud.io",
            joinedAt: "2026-01-15T12:00:00.000Z",
          },
          items: [
            {
              id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
              quantity: 2,
              unitCents: 9300,
              createdAt: "2026-12-22T01:05:00.000Z",
              product: {
                id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
                sku: "PRD-2048",
                releasedDate: "2026-11-01",
              },
            },
            {
              id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6e",
              quantity: 1,
              unitCents: 0,
              createdAt: "2026-12-22T01:06:00.000Z",
              product: null,
            },
          ],
        });

        // 2. OrderGetPayload route produces identical byte-exact wire JSON
        const payloadRes = await app.fetch(new Request("http://localhost/orders/detail-getpayload"));
        expect(payloadRes.status).toBe(200);
        expect(await payloadRes.json()).toEqual(body1);

        // 3. Left Join null 1:1 customer serializes cleanly on both intersection and interface-extends routes
        ordersMod.nestedState.nullCustomer = true;
        const nullCustRes = await app.fetch(new Request("http://localhost/orders/detail-extends"));
        ordersMod.nestedState.nullCustomer = false;
        expect(nullCustRes.status).toBe(200);
        expect(await nullCustRes.json()).toMatchObject({ customer: null });

        // 4. Residual constraints at every nested hop still reject invalid data with 500 RESPONSE_VALIDATION_ERROR
        ordersMod.nestedState.badCustomerEmail = true;
        const badEmailRes = await app.fetch(new Request("http://localhost/orders/detail-intersection"));
        ordersMod.nestedState.badCustomerEmail = false;
        expect(badEmailRes.status).toBe(500);

        ordersMod.nestedState.zeroItemQty = true;
        const badQtyRes = await app.fetch(new Request("http://localhost/orders/detail-intersection"));
        ordersMod.nestedState.zeroItemQty = false;
        expect(badQtyRes.status).toBe(500);

        ordersMod.nestedState.badProductSku = true;
        const badSkuRes = await app.fetch(new Request("http://localhost/orders/detail-getpayload"));
        ordersMod.nestedState.badProductSku = false;
        expect(badSkuRes.status).toBe(500);
      } finally {
        await app.destroy();
      }
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("auto-promotes @Sse streaming routes returning AsyncIterable<OrderRow & { ... }>, custom AsyncIterable classes, and multi-yield async generators while recording selector 'sse' proofs in trust-axioms.manifest.json", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-sse-nested-relations-e2e-"));
    try {
      await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
      await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
      await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
      await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));

      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "sse-nested-relations-e2e", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );

      const zmodelSource = [
        "datasource db {",
        '  provider = "postgresql"',
        '  url = env("DATABASE_URL")',
        "}",
        "",
        "enum OrderStatus {",
        "  DRAFT",
        "  PAID",
        "}",
        "",
        "model Customer {",
        "  id       String   @id @db.Uuid",
        "  code     String   @db.VarChar(24)",
        "  email    String",
        "  joinedAt DateTime @db.Timestamptz",
        "  orders   Order[]",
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
        "  totalCents Int",
        "  status     OrderStatus",
        "  createdAt  DateTime    @db.Timestamptz",
        "  customer   Customer?",
        "  items      OrderItem[]",
        "}",
      ].join("\n");
      await writeFile(join(project, "schema.zmodel"), zmodelSource, "utf8");

      await writeFile(
        join(project, "src/runtime.ts"),
        [
          "export function Module(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Injectable(_o?: unknown): ClassDecorator { return () => {}; }",
          "export function Controller(_p?: string, _o?: unknown): ClassDecorator { return () => {}; }",
          "export function Sse(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "",
          "export interface CustomerRow {",
          "  id: string;",
          "  code: string;",
          "  email: string;",
          "  joinedAt: Date | string;",
          "}",
          "",
          "export interface OrderItemRow {",
          "  id: string;",
          "  quantity: number;",
          "  unitCents: number;",
          "  createdAt: Date | string;",
          "}",
          "",
          "export interface OrderRow {",
          "  id: string;",
          "  code: string;",
          "  totalCents: number;",
          '  status: "DRAFT" | "PAID";',
          "  createdAt: Date | string;",
          "}",
          "",
          "export const PublicCustomerDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          '  email: Type.String({ format: "email" }),',
          '  joinedAt: Type.String({ format: "date-time" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicProductDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          '  sku: Type.String({ maxLength: 32, pattern: "^PRD-[0-9]{4}$" }),',
          '  releasedDate: Type.String({ format: "date" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderItemDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  quantity: Type.Integer({ minimum: 1 }),",
          "  unitCents: Type.Integer({ minimum: 0 }),",
          '  createdAt: Type.String({ format: "date-time" }),',
          "  product: Type.Union([PublicProductDto, Type.Null()]),",
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderSseChunkDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          "  totalCents: Type.Integer({ minimum: 0 }),",
          '  status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),',
          '  createdAt: Type.String({ format: "date-time" }),',
          "  customer: Type.Union([PublicCustomerDto, Type.Null()]),",
          "  items: Type.Array(PublicOrderItemDto),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        join(project, "src/orders.module.ts"),
        [
          'import { Controller, Injectable, Module, Sse } from "./runtime";',
          "import {",
          "  type CustomerRow,",
          "  type OrderItemRow,",
          "  type OrderRow,",
          "  PublicOrderSseChunkDto,",
          '} from "./contracts";',
          "",
          "export const sseState = {",
          "  badSecondChunkQty: false,",
          "  untrustedBadUuid: false,",
          "};",
          "",
          "type NestedOrderChunk = OrderRow & {",
          "  customer: CustomerRow | null;",
          "  items: Array<OrderItemRow & {",
          "    product: { id: string; sku: string; releasedDate: Date | string } | null;",
          "  }>;",
          "};",
          "",
          "class CustomOrderChunkStream implements AsyncIterable<NestedOrderChunk> {",
          "  constructor(private readonly chunks: readonly NestedOrderChunk[]) {}",
          "  async *[Symbol.asyncIterator](): AsyncIterator<NestedOrderChunk> {",
          "    for (const chunk of this.chunks) {",
          "      yield chunk;",
          "    }",
          "  }",
          "}",
          "",
          '@Injectable({ scope: "application" })',
          '@Controller("/orders")',
          "export class OrdersSseController {",
          "  // 1. Explicit AsyncIterable<OrderRow & { ... }> return signature on @Sse",
          '  @Sse("/stream-iterable", { effect: false, sse: PublicOrderSseChunkDto })',
          "  streamIterable(): AsyncIterable<NestedOrderChunk> {",
          "    const firstChunk = {",
          '      id: "550e8400-e29b-41d4-a716-446655440000",',
          '      code: "ORD-SSE-1",',
          "      totalCents: 9900,",
          '      status: "PAID",',
          '      createdAt: new Date("2026-12-22T02:00:00.000Z"),',
          '      _rootSecret: "STRIP_ROOT",',
          "      customer: {",
          '        id: "123e4567-e89b-42d3-a456-426614174000",',
          '        code: "CUST-SSE",',
          '        email: "stream@supacloud.io",',
          '        joinedAt: new Date("2026-03-01T10:00:00.000Z"),',
          '        _custSecret: "STRIP_CUST",',
          "      } as CustomerRow,",
          "      items: [",
          "        {",
          '          id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",',
          "          quantity: 1,",
          "          unitCents: 9900,",
          '          createdAt: new Date("2026-12-22T02:01:00.000Z"),',
          '          _itemSecret: "STRIP_ITEM",',
          "          product: {",
          '            id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",',
          '            sku: "PRD-7788",',
          '            releasedDate: new Date("2026-10-15T00:00:00.000Z"),',
          '            _prodSecret: "STRIP_PROD",',
          "          } as { id: string; sku: string; releasedDate: Date },",
          "        } as OrderItemRow & { product: { id: string; sku: string; releasedDate: Date } },",
          "      ],",
          "    } as NestedOrderChunk;",
          "    const secondChunk = {",
          '      id: "550e8400-e29b-41d4-a716-446655440001",',
          '      code: "ORD-SSE-2",',
          "      totalCents: 0,",
          '      status: "DRAFT",',
          '      createdAt: new Date("2026-12-22T02:02:00.000Z"),',
          "      customer: null,",
          "      items: sseState.badSecondChunkQty",
          "        ? [",
          "            {",
          '              id: "f47ac10b-58cc-4372-a567-0e02b2c3d480",',
          "              quantity: 0,",
          "              unitCents: 100,",
          '              createdAt: new Date("2026-12-22T02:02:00.000Z"),',
          "              product: null,",
          "            },",
          "          ]",
          "        : [],",
          "    } as NestedOrderChunk;",
          "    return new CustomOrderChunkStream([firstChunk, secondChunk]);",
          "  }",
          "",
          "  // 2. Custom AsyncIterable class return type + @Sse `{ response: Schema }` shorthand + multi-yield generator",
          '  @Sse("/stream-custom", { effect: false, response: PublicOrderSseChunkDto })',
          "  streamCustomClass(): CustomOrderChunkStream {",
          "    return this.streamIterable() as CustomOrderChunkStream;",
          "  }",
          "",
          "  // 3. Unannotated multi-yield async generator yielding two distinct union branches (customer vs null)",
          '  @Sse("/stream-multi-yield", { effect: false, sse: PublicOrderSseChunkDto })',
          "  async *streamMultiYield() {",
          "    const withCustomer: OrderRow & {",
          "      customer: CustomerRow;",
          "      items: Array<OrderItemRow & { product: { id: string; sku: string; releasedDate: Date } }>;",
          "    } = {",
          '      id: "550e8400-e29b-41d4-a716-446655440010",',
          '      code: "ORD-GEN-1",',
          "      totalCents: 3000,",
          '      status: "PAID",',
          '      createdAt: new Date("2026-12-22T03:00:00.000Z"),',
          "      customer: {",
          '        id: "123e4567-e89b-42d3-a456-426614174000",',
          '        code: "CUST-GEN",',
          '        email: "gen@supacloud.io",',
          '        joinedAt: new Date("2026-04-01T00:00:00.000Z"),',
          "      },",
          "      items: [",
          "        {",
          '          id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",',
          "          quantity: 1,",
          "          unitCents: 3000,",
          '          createdAt: new Date("2026-12-22T03:01:00.000Z"),',
          "          product: {",
          '            id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",',
          '            sku: "PRD-3000",',
          '            releasedDate: new Date("2026-09-01T00:00:00.000Z"),',
          "          },",
          "        },",
          "      ],",
          "    };",
          "    yield withCustomer;",
          "    const withoutCustomer: OrderRow & { customer: null; items: never[] } = {",
          '      id: "550e8400-e29b-41d4-a716-446655440011",',
          '      code: "ORD-GEN-2",',
          "      totalCents: 0,",
          '      status: "DRAFT",',
          '      createdAt: new Date("2026-12-22T03:02:00.000Z"),',
          "      customer: null,",
          "      items: [],",
          "    };",
          "    yield withoutCustomer;",
          "  }",
          "",
          "  // 4. Untrusted @Sse route sharing PublicOrderSseChunkDto must remain strict",
          '  @Sse("/stream-untrusted", { effect: false, sse: PublicOrderSseChunkDto })',
          "  async *streamUntrusted(): AsyncIterable<{",
          "    id: string;",
          "    code: string;",
          "    totalCents: number;",
          "    status: string;",
          "    createdAt: string;",
          "    customer: null;",
          "    items: never[];",
          "  }> {",
          "    yield {",
          '      id: sseState.untrustedBadUuid ? "not-a-uuid" : "550e8400-e29b-41d4-a716-446655440099",',
          '      code: "EXT-SSE",',
          "      totalCents: 100,",
          '      status: "DRAFT",',
          '      createdAt: "2026-12-22T04:00:00.000Z",',
          "      customer: null,",
          "      items: [],",
          "    };",
          "  }",
          "}",
          "",
          "@Module({",
          '  name: "orders_sse",',
          "  controllers: [OrdersSseController],",
          "})",
          "export class OrdersSseModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        requireStaticAot: true,
        requireRouteContracts: true,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const catalog = await compileDataCatalog({
        source: zmodelSource,
        schemaPath: "schema.zmodel",
        restExecution: "postrust",
        emitRestTypes: true,
      });
      const coverage = inspectAotCoverage(compiled.graph, { catalog });
      expect(coverage.summary.autoPromotedRoutes).toBe(3);

      for (const routePath of ["/orders/stream-iterable", "/orders/stream-custom", "/orders/stream-multi-yield"]) {
        const cov = coverage.routes.find((r) => r.path === routePath);
        expect(cov?.staticSerializers).toEqual(["sse"]);
        expect(cov?.serializerTrustMode).toBe("catalog-auto-trusted");
        expect(cov?.autoPromotedPaths).toContain("/customer");
        expect(cov?.autoPromotedPaths).toContain("/customer/id");
        expect(cov?.autoPromotedPaths).toContain("/items/*");
        expect(cov?.autoPromotedPaths).toContain("/items/*/id");
        expect(cov?.autoPromotedPaths).toContain("/items/*/product");
        expect(cov?.autoPromotedPaths).toContain("/items/*/product/id");
        expect(cov?.autoPromotedPaths).toContain("/items/*/product/releasedDate");
      }

      const untrustedCov = coverage.routes.find((r) => r.path === "/orders/stream-untrusted");
      expect(untrustedCov?.staticSerializers).toEqual(["sse"]);
      expect(untrustedCov?.serializerTrustMode).toBe("strict");

      // Verify trust-axioms.manifest.json records selector: "sse" and all 4 nested models
      const manifestRaw = await readFile(join(project, "generated/trust-axioms.manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw) as {
        summary: { autoPromotedRouteCount: number };
        autoPromotedRoutes: Array<{
          path: string;
          selector: string;
          schemaSymbol: string;
          fieldProofs: Array<{
            jsonPath: string;
            catalogModel: string;
            catalogField?: string;
            elidedChecks: string[];
            retainedResidualChecks: string[];
            dateEncoding?: string;
          }>;
        }>;
      };
      expect(manifest.summary.autoPromotedRouteCount).toBe(3);
      for (const routePath of ["/orders/stream-iterable", "/orders/stream-custom", "/orders/stream-multi-yield"]) {
        const sseProof = manifest.autoPromotedRoutes.find((r) => r.path === routePath);
        expect(sseProof?.selector).toBe("sse");
        expect(sseProof?.schemaSymbol).toBe("PublicOrderSseChunkDto");
        expect(sseProof?.fieldProofs.find((p) => p.jsonPath === "/")?.catalogModel).toBe("Order");
        expect(sseProof?.fieldProofs.find((p) => p.jsonPath === "/customer")?.catalogModel).toBe("Customer");
        expect(sseProof?.fieldProofs.find((p) => p.jsonPath === "/items/*")?.catalogModel).toBe("OrderItem");
        expect(sseProof?.fieldProofs.find((p) => p.jsonPath === "/items/*/product")?.catalogModel).toBe("Product");
        expect(sseProof?.fieldProofs.find((p) => p.jsonPath === "/items/*/product/releasedDate")).toMatchObject({
          catalogModel: "Product",
          catalogField: "releasedDate",
          dateEncoding: "date",
          elidedChecks: ["format:date", "jsonStringEscapeScan"],
        });
      }

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(await scanGeneratedArtifacts({ "application.ts": appCode }, false)).toEqual([]);
      // Both auto-trusted and strict SSE serializers emitted without cross-route pollution
      expect(appCode).toContain("__aotSerializeAuto_PublicOrderSseChunkDto");
      expect(appCode).toContain("__aotSerialize_PublicOrderSseChunkDto");

      const ordersMod = (await import(pathToFileURL(join(project, "src/orders.module.ts")).href)) as {
        sseState: { badSecondChunkQty: boolean; untrustedBadUuid: boolean };
      };
      const generatedApp = (await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`)) as {
        createCompiledModules: () => readonly unknown[];
      };
      const hostMod = (await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href)) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
        };
      };

      const parseSseDataPayloads = (rawStreamText: string): unknown[] =>
        rawStreamText
          .split("\n\n")
          .map((block) => block.trim())
          .filter((block) => block.startsWith("data: "))
          .map((block) => JSON.parse(block.slice("data: ".length)));

      const app = hostMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
      });
      await app.initialize();
      try {
        // 1. @Sse AsyncIterable<OrderRow & { ... }> streams text/event-stream frames with nested Date encoding & stripped secrets
        const sseRes = await app.fetch(new Request("http://localhost/orders/stream-iterable"));
        expect(sseRes.status).toBe(200);
        expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
        const sseFrames = parseSseDataPayloads(await sseRes.text());
        expect(sseFrames).toEqual([
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            code: "ORD-SSE-1",
            totalCents: 9900,
            status: "PAID",
            createdAt: "2026-12-22T02:00:00.000Z",
            customer: {
              id: "123e4567-e89b-42d3-a456-426614174000",
              code: "CUST-SSE",
              email: "stream@supacloud.io",
              joinedAt: "2026-03-01T10:00:00.000Z",
            },
            items: [
              {
                id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
                quantity: 1,
                unitCents: 9900,
                createdAt: "2026-12-22T02:01:00.000Z",
                product: {
                  id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
                  sku: "PRD-7788",
                  releasedDate: "2026-10-15",
                },
              },
            ],
          },
          {
            id: "550e8400-e29b-41d4-a716-446655440001",
            code: "ORD-SSE-2",
            totalCents: 0,
            status: "DRAFT",
            createdAt: "2026-12-22T02:02:00.000Z",
            customer: null,
            items: [],
          },
        ]);

        // 2. Custom AsyncIterable class + @Sse `{ response: ... }` shorthand streams identical frames
        const customRes = await app.fetch(new Request("http://localhost/orders/stream-custom"));
        expect(customRes.status).toBe(200);
        expect(parseSseDataPayloads(await customRes.text())).toEqual(sseFrames);

        // 3. Multi-yield unannotated async generator streams both customer and null-customer frames
        const multiRes = await app.fetch(new Request("http://localhost/orders/stream-multi-yield"));
        expect(multiRes.status).toBe(200);
        const multiFrames = parseSseDataPayloads(await multiRes.text());
        expect(multiFrames.length).toBe(2);
        expect(multiFrames[0]).toMatchObject({
          code: "ORD-GEN-1",
          customer: { code: "CUST-GEN", joinedAt: "2026-04-01T00:00:00.000Z" },
          items: [{ product: { sku: "PRD-3000", releasedDate: "2026-09-01" } }],
        });
        expect(multiFrames[1]).toMatchObject({
          code: "ORD-GEN-2",
          customer: null,
          items: [],
        });

        // 4. Residual nested minimum: 1 constraint on items[].quantity emits structured SSE __error frame without leaking invalid second chunk
        ordersMod.sseState.badSecondChunkQty = true;
        const badStreamRes = await app.fetch(new Request("http://localhost/orders/stream-iterable"));
        const badStreamText = await badStreamRes.text();
        expect(badStreamText).toContain("event: __error\n");
        expect(badStreamText).toContain('"code":"RESPONSE_VALIDATION_ERROR"');
        expect(badStreamText).not.toContain("ORD-SSE-0002");
        ordersMod.sseState.badSecondChunkQty = false;

        // 5. Untrusted @Sse route sharing PublicOrderSseChunkDto still enforces UUID format strictly via SSE __error frame
        ordersMod.sseState.untrustedBadUuid = true;
        const badUntrustedRes = await app.fetch(new Request("http://localhost/orders/stream-untrusted"));
        const badUntrustedText = await badUntrustedRes.text();
        expect(badUntrustedText).toContain("event: __error\n");
        expect(badUntrustedText).toContain('"code":"RESPONSE_VALIDATION_ERROR"');
        ordersMod.sseState.untrustedBadUuid = false;
      } finally {
        await app.destroy();
      }
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("auto-promotes discriminated multi-event @Sse routes per event name, unwraps SseEventPacket on single-schema @Sse, filters pre-flight Response branches, and records selector 'sse.<eventName>' proofs", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-discriminated-sse-e2e-"));
    try {
      await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
      await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
      await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
      await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));

      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "discriminated-sse-e2e", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );

      const zmodelSource = [
        "datasource db {",
        '  provider = "postgresql"',
        '  url = env("DATABASE_URL")',
        "}",
        "",
        "enum OrderStatus {",
        "  DRAFT",
        "  PAID",
        "}",
        "",
        "model Customer {",
        "  id       String   @id @db.Uuid",
        "  code     String   @db.VarChar(24)",
        "  email    String",
        "  joinedAt DateTime @db.Timestamptz",
        "  orders   Order[]",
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
        "  totalCents Int",
        "  status     OrderStatus",
        "  createdAt  DateTime    @db.Timestamptz",
        "  customer   Customer?",
        "  items      OrderItem[]",
        "}",
      ].join("\n");
      await writeFile(join(project, "schema.zmodel"), zmodelSource, "utf8");

      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "",
          "export interface CustomerRow {",
          "  id: string;",
          "  code: string;",
          "  email: string;",
          "  joinedAt: Date | string;",
          "}",
          "",
          "export interface OrderItemRow {",
          "  id: string;",
          "  quantity: number;",
          "  unitCents: number;",
          "  createdAt: Date | string;",
          "}",
          "",
          "export interface OrderRow {",
          "  id: string;",
          "  code: string;",
          "  totalCents: number;",
          '  status: "DRAFT" | "PAID";',
          "  createdAt: Date | string;",
          "}",
          "",
          "export const PublicCustomerDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          '  email: Type.String({ format: "email" }),',
          '  joinedAt: Type.String({ format: "date-time" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicProductDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          '  sku: Type.String({ maxLength: 32, pattern: "^PRD-[0-9]{4}$" }),',
          '  releasedDate: Type.String({ format: "date" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderItemDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  quantity: Type.Integer({ minimum: 1 }),",
          "  unitCents: Type.Integer({ minimum: 0 }),",
          '  createdAt: Type.String({ format: "date-time" }),',
          "  product: Type.Union([PublicProductDto, Type.Null()]),",
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderSseChunkDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          "  totalCents: Type.Integer({ minimum: 0 }),",
          '  status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),',
          '  createdAt: Type.String({ format: "date-time" }),',
          "  customer: Type.Union([PublicCustomerDto, Type.Null()]),",
          "  items: Type.Array(PublicOrderItemDto),",
          "}, { additionalProperties: false });",
          "",
          "export const HeartbeatDto = Type.Object({",
          "  seq: Type.Integer({ minimum: 1 }),",
          '  ts: Type.String({ format: "date-time" }),',
          "}, { additionalProperties: false });",
          "",
          "export const DeniedDto = Type.Object({",
          "  reason: Type.String({ minLength: 1 }),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        join(project, "src/orders.module.ts"),
        [
          'import { Controller, Injectable, Module, Sse, sseEvent } from "@supacloud/app";',
          "import {",
          "  type CustomerRow,",
          "  DeniedDto,",
          "  HeartbeatDto,",
          "  type OrderItemRow,",
          "  type OrderRow,",
          "  PublicOrderSseChunkDto,",
          '} from "./contracts";',
          "",
          "export const multiSseState = {",
          "  denyPreflight: false,",
          "  badCatalogItemQty: false,",
          "  badPreviewUuid: false,",
          "};",
          "",
          "type NestedOrderChunk = OrderRow & {",
          "  customer: CustomerRow | null;",
          "  items: Array<OrderItemRow & {",
          "    product: { id: string; sku: string; releasedDate: Date | string } | null;",
          "  }>;",
          "};",
          "",
          '@Injectable({ scope: "application" })',
          '@Controller("/orders")',
          "export class OrdersMultiSseController {",
          "  // 1. Discriminated multi-event SSE with pre-flight 403 Response branch and shared DTO across trusted/untrusted events",
          '  @Sse("/stream-events", {',
          "    effect: false,",
          "    sse: {",
          "      orderCreated: PublicOrderSseChunkDto,",
          "      manualPreview: PublicOrderSseChunkDto,",
          "      heartbeat: HeartbeatDto,",
          "    },",
          "    responses: { 403: DeniedDto },",
          "  })",
          "  streamDiscriminated() {",
          "    if (multiSseState.denyPreflight) {",
          '      return Response.json({ reason: "subscription_denied" }, { status: 403 });',
          "    }",
          "    return (async function* () {",
          "      const catalogOrder = {",
          '        id: "550e8400-e29b-41d4-a716-446655440101",',
          '        code: "ORD-DISC-1",',
          "        totalCents: 6400,",
          '        status: "PAID",',
          '        createdAt: new Date("2026-12-22T06:00:00.000Z"),',
          '        _rootSecret: "DO_NOT_LEAK_ROOT",',
          "        customer: {",
          '          id: "123e4567-e89b-42d3-a456-426614174000",',
          '          code: "CUST-DISC",',
          '          email: "disc@supacloud.io",',
          '          joinedAt: new Date("2026-05-01T00:00:00.000Z"),',
          '          _custSecret: "DO_NOT_LEAK_CUST",',
          "        } as CustomerRow,",
          "        items: [",
          "          {",
          '            id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",',
          "            quantity: multiSseState.badCatalogItemQty ? 0 : 2,",
          "            unitCents: 3200,",
          '            createdAt: new Date("2026-12-22T06:01:00.000Z"),',
          '            _itemSecret: "DO_NOT_LEAK_ITEM",',
          "            product: {",
          '              id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",',
          '              sku: "PRD-6400",',
          '              releasedDate: new Date("2026-08-20T00:00:00.000Z"),',
          '              _prodSecret: "DO_NOT_LEAK_PROD",',
          "            } as { id: string; sku: string; releasedDate: Date },",
          "          } as OrderItemRow & { product: { id: string; sku: string; releasedDate: Date } },",
          "        ],",
          "      } as NestedOrderChunk;",
          '      yield sseEvent("orderCreated", catalogOrder, { id: "ev-order-1" });',
          "",
          "      const untrustedPreview: {",
          "        id: string;",
          "        code: string;",
          "        totalCents: number;",
          "        status: string;",
          "        createdAt: string;",
          "        customer: null;",
          "        items: never[];",
          "      } = {",
          '        id: multiSseState.badPreviewUuid ? "not-a-uuid" : "550e8400-e29b-41d4-a716-446655440102",',
          '        code: "ORD-PREVIEW-1",',
          "        totalCents: 500,",
          '        status: "DRAFT",',
          '        createdAt: "2026-12-22T06:02:00.000Z",',
          "        customer: null,",
          "        items: [],",
          "      };",
          '      yield sseEvent("manualPreview", untrustedPreview, { id: "ev-preview-1" });',
          '      yield sseEvent("heartbeat", { seq: 1, ts: "2026-12-22T06:03:00.000Z" });',
          "    })();",
          "  }",
          "",
          "  // 2. Single-schema @Sse yielding SseEventPacket('message', catalogOrder, { id })",
          '  @Sse("/stream-single-packet", { effect: false, sse: PublicOrderSseChunkDto })',
          "  async *streamSinglePacket() {",
          "    const pktOrder: NestedOrderChunk = {",
          '      id: "550e8400-e29b-41d4-a716-446655440199",',
          '      code: "ORD-PKT-1",',
          "      totalCents: 1200,",
          '      status: "PAID",',
          '      createdAt: new Date("2026-12-22T06:10:00.000Z"),',
          "      customer: null,",
          "      items: [],",
          "    };",
          '    yield sseEvent("message", pktOrder, { id: "pkt-1" });',
          "  }",
          "}",
          "",
          "@Module({",
          '  name: "orders_disc_sse",',
          "  controllers: [OrdersMultiSseController],",
          "})",
          "export class OrdersMultiSseModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        requireStaticAot: true,
        requireRouteContracts: true,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const catalog = await compileDataCatalog({
        source: zmodelSource,
        schemaPath: "schema.zmodel",
        restExecution: "postrust",
        emitRestTypes: true,
      });
      const coverage = inspectAotCoverage(compiled.graph, { catalog });
      expect(coverage.summary.autoPromotedRoutes).toBe(2);

      const discCov = coverage.routes.find((r) => r.path === "/orders/stream-events");
      expect(discCov?.staticValidators).toEqual([
        "responses.403",
        "sse.heartbeat",
        "sse.manualPreview",
        "sse.orderCreated",
      ]);
      expect(discCov?.staticSerializers).toEqual([
        "sse.heartbeat",
        "sse.manualPreview",
        "sse.orderCreated",
      ]);
      expect(discCov?.serializerTrustMode).toBe("catalog-auto-trusted");
      expect(discCov?.sseEventTrustModes).toEqual({
        heartbeat: "strict",
        manualPreview: "strict",
        orderCreated: "catalog-auto-trusted",
      });
      expect(discCov?.autoPromotedPaths).toContain("/sse.orderCreated/customer/id");
      expect(discCov?.autoPromotedPaths).toContain("/sse.orderCreated/items/*/product/releasedDate");
      expect(discCov?.autoPromotedPaths?.some((p) => p.startsWith("/sse.manualPreview"))).toBe(false);
      expect(discCov?.autoPromotedPaths?.some((p) => p.startsWith("/sse.heartbeat"))).toBe(false);

      const pktCov = coverage.routes.find((r) => r.path === "/orders/stream-single-packet");
      expect(pktCov?.staticSerializers).toEqual(["sse"]);
      expect(pktCov?.serializerTrustMode).toBe("catalog-auto-trusted");

      // Verify trust-axioms.manifest.json records selector: "sse.orderCreated" + "sse", and omits manualPreview & heartbeat
      const manifestRaw = await readFile(join(project, "generated/trust-axioms.manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw) as {
        summary: { autoPromotedRouteCount: number };
        autoPromotedRoutes: Array<{
          path: string;
          selector: string;
          schemaSymbol: string;
          fieldProofs: Array<{ jsonPath: string; catalogModel: string }>;
        }>;
      };
      expect(manifest.summary.autoPromotedRouteCount).toBe(2);
      const discProof = manifest.autoPromotedRoutes.find(
        (r) => r.path === "/orders/stream-events" && r.selector === "sse.orderCreated",
      );
      expect(discProof).toBeDefined();
      expect(discProof?.schemaSymbol).toBe("PublicOrderSseChunkDto");
      expect(discProof?.fieldProofs.find((p) => p.jsonPath === "/customer")?.catalogModel).toBe("Customer");
      expect(discProof?.fieldProofs.find((p) => p.jsonPath === "/items/*/product")?.catalogModel).toBe("Product");
      expect(
        manifest.autoPromotedRoutes.find((r) => r.selector === "sse.manualPreview" || r.selector === "sse.heartbeat"),
      ).toBeUndefined();

      const singlePktProof = manifest.autoPromotedRoutes.find((r) => r.path === "/orders/stream-single-packet");
      expect(singlePktProof?.selector).toBe("sse");

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(await scanGeneratedArtifacts({ "application.ts": appCode }, false)).toEqual([]);
      expect(appCode).toContain('"orderCreated": __aotSerializeAuto_PublicOrderSseChunkDto');
      expect(appCode).toContain('"manualPreview": __aotSerialize_PublicOrderSseChunkDto');
      expect(appCode).toContain('"heartbeat": __aotSerialize_HeartbeatDto');

      const ordersMod = (await import(pathToFileURL(join(project, "src/orders.module.ts")).href)) as {
        multiSseState: {
          denyPreflight: boolean;
          badCatalogItemQty: boolean;
          badPreviewUuid: boolean;
        };
      };
      const generatedApp = (await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`)) as {
        createCompiledModules: () => readonly unknown[];
      };
      const hostMod = (await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href)) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
        };
      };

      const app = hostMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
      });
      await app.initialize();
      try {
        // 1. Pre-flight Response.json(..., { status: 403 }) works cleanly on discriminated @Sse route
        ordersMod.multiSseState.denyPreflight = true;
        const deniedRes = await app.fetch(new Request("http://localhost/orders/stream-events"));
        ordersMod.multiSseState.denyPreflight = false;
        expect(deniedRes.status).toBe(403);
        expect(await deniedRes.json()).toEqual({ reason: "subscription_denied" });

        // 2. Discriminated SSE stream emits event frames with Date formatting & stripped _*Secret columns
        const okRes = await app.fetch(new Request("http://localhost/orders/stream-events"));
        expect(okRes.status).toBe(200);
        expect(okRes.headers.get("content-type")).toContain("text/event-stream");
        const rawText = await okRes.text();
        expect(rawText).toContain("id: ev-order-1\nevent: orderCreated\n");
        expect(rawText).toContain("id: ev-preview-1\nevent: manualPreview\n");
        expect(rawText).toContain("event: heartbeat\n");
        expect(rawText).not.toContain("DO_NOT_LEAK");
        expect(rawText).toContain('"releasedDate":"2026-08-20"');

        // 3. Single-schema @Sse yielding SseEventPacket unwraps item.data and formats Date
        const pktRes = await app.fetch(new Request("http://localhost/orders/stream-single-packet"));
        expect(pktRes.status).toBe(200);
        const pktText = await pktRes.text();
        expect(pktText).toContain("id: pkt-1\n");
        expect(pktText).toContain('"code":"ORD-PKT-1"');
        expect(pktText).toContain('"createdAt":"2026-12-22T06:10:00.000Z"');

        // 4. Residual minimum: 1 on auto-promoted orderCreated event emits SSE __error frame
        ordersMod.multiSseState.badCatalogItemQty = true;
        const badQtyText = await (await app.fetch(new Request("http://localhost/orders/stream-events"))).text();
        ordersMod.multiSseState.badCatalogItemQty = false;
        expect(badQtyText).toContain("event: __error\n");
        expect(badQtyText).toContain('"code":"RESPONSE_VALIDATION_ERROR"');

        // 5. Untrusted manualPreview event sharing PublicOrderSseChunkDto still enforces UUID format strictly!
        ordersMod.multiSseState.badPreviewUuid = true;
        const badUuidText = await (await app.fetch(new Request("http://localhost/orders/stream-events"))).text();
        ordersMod.multiSseState.badPreviewUuid = false;
        expect(badUuidText).toContain("event: __error\n");
        expect(badUuidText).toContain('"code":"RESPONSE_VALIDATION_ERROR"');
        expect(badUuidText).not.toContain("ORD-PREVIEW-1");
      } finally {
        await app.destroy();
      }
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("auto-promotes @Ndjson typed streaming routes ({ ndjson } and { response } shorthand), records selector 'ndjson' proofs, and aborts stream on mid-stream validation errors", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-ndjson-auto-promote-e2e-"));
    try {
      await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
      await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
      await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
      await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
      await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
      await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
      await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));

      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "ndjson-auto-promote-e2e", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );

      const zmodelSource = [
        "datasource db {",
        '  provider = "postgresql"',
        '  url = env("DATABASE_URL")',
        "}",
        "",
        "enum OrderStatus {",
        "  DRAFT",
        "  PAID",
        "}",
        "",
        "model Customer {",
        "  id       String   @id @db.Uuid",
        "  code     String   @db.VarChar(24)",
        "  email    String",
        "  joinedAt DateTime @db.Timestamptz",
        "  orders   Order[]",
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
        "  totalCents Int",
        "  status     OrderStatus",
        "  createdAt  DateTime    @db.Timestamptz",
        "  customer   Customer?",
        "  items      OrderItem[]",
        "}",
      ].join("\n");
      await writeFile(join(project, "schema.zmodel"), zmodelSource, "utf8");

      await writeFile(
        join(project, "src/contracts.ts"),
        [
          'import { Type } from "typebox";',
          "",
          "export interface CustomerRow {",
          "  id: string;",
          "  code: string;",
          "  email: string;",
          "  joinedAt: Date | string;",
          "}",
          "",
          "export interface OrderItemRow {",
          "  id: string;",
          "  quantity: number;",
          "  unitCents: number;",
          "  createdAt: Date | string;",
          "}",
          "",
          "export interface OrderRow {",
          "  id: string;",
          "  code: string;",
          "  totalCents: number;",
          '  status: "DRAFT" | "PAID";',
          "  createdAt: Date | string;",
          "}",
          "",
          "export const PublicCustomerDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          '  email: Type.String({ format: "email" }),',
          '  joinedAt: Type.String({ format: "date-time" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicProductDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          '  sku: Type.String({ maxLength: 32, pattern: "^PRD-[0-9]{4}$" }),',
          '  releasedDate: Type.String({ format: "date" }),',
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderItemDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  quantity: Type.Integer({ minimum: 1 }),",
          "  unitCents: Type.Integer({ minimum: 0 }),",
          '  createdAt: Type.String({ format: "date-time" }),',
          "  product: Type.Union([PublicProductDto, Type.Null()]),",
          "}, { additionalProperties: false });",
          "",
          "export const PublicOrderNdjsonChunkDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          "  code: Type.String({ maxLength: 32 }),",
          "  totalCents: Type.Integer({ minimum: 0 }),",
          '  status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),',
          '  createdAt: Type.String({ format: "date-time" }),',
          "  customer: Type.Union([PublicCustomerDto, Type.Null()]),",
          "  items: Type.Array(PublicOrderItemDto),",
          "}, { additionalProperties: false });",
          "",
          "export const DeniedDto = Type.Object({",
          "  reason: Type.String({ minLength: 1 }),",
          "}, { additionalProperties: false });",
        ].join("\n"),
        "utf8",
      );

      await writeFile(
        join(project, "src/orders.module.ts"),
        [
          'import { Controller, Injectable, Module, Ndjson } from "@supacloud/app";',
          "import {",
          "  type CustomerRow,",
          "  DeniedDto,",
          "  type OrderItemRow,",
          "  type OrderRow,",
          "  PublicOrderNdjsonChunkDto,",
          '} from "./contracts";',
          "",
          "export const ndjsonState = {",
          "  denyPreflight: false,",
          "  badSecondChunkQty: false,",
          "  untrustedBadUuid: false,",
          "};",
          "",
          "type NestedOrderChunk = OrderRow & {",
          "  customer: CustomerRow | null;",
          "  items: Array<OrderItemRow & {",
          "    product: { id: string; sku: string; releasedDate: Date | string } | null;",
          "  }>;",
          "};",
          "",
          '@Injectable({ scope: "application" })',
          '@Controller("/orders")',
          "export class OrdersNdjsonController {",
          "  // 1. Explicit { ndjson: Schema, responses: { 403 } } with pre-flight Response branch",
          '  @Ndjson("/stream-ndjson", {',
          "    effect: false,",
          "    ndjson: PublicOrderNdjsonChunkDto,",
          "    responses: { 403: DeniedDto },",
          "  })",
          "  streamNdjson(): Response | AsyncIterable<NestedOrderChunk> {",
          "    if (ndjsonState.denyPreflight) {",
          '      return Response.json({ reason: "ndjson_denied" }, { status: 403 });',
          "    }",
          "    return this.streamNdjsonShorthand();",
          "  }",
          "",
          "  // 2. @Ndjson { response: Schema } shorthand + multi-yield async generator",
          '  @Ndjson("/stream-ndjson-shorthand", { effect: false, response: PublicOrderNdjsonChunkDto })',
          "  async *streamNdjsonShorthand(): AsyncGenerator<NestedOrderChunk> {",
          "    yield {",
          '      id: "550e8400-e29b-41d4-a716-446655440201",',
          '      code: "ORD-NDJSON-1",',
          "      totalCents: 4400,",
          '      status: "PAID",',
          '      createdAt: new Date("2026-12-22T07:00:00.000Z"),',
          '      _rootSecret: "STRIP_NDJSON_ROOT",',
          "      customer: {",
          '        id: "123e4567-e89b-42d3-a456-426614174000",',
          '        code: "CUST-NDJ",',
          '        email: "ndjson@supacloud.io",',
          '        joinedAt: new Date("2026-06-01T00:00:00.000Z"),',
          '        _custSecret: "STRIP_NDJSON_CUST",',
          "      } as CustomerRow,",
          "      items: [",
          "        {",
          '          id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",',
          "          quantity: 1,",
          "          unitCents: 4400,",
          '          createdAt: new Date("2026-12-22T07:01:00.000Z"),',
          '          _itemSecret: "STRIP_NDJSON_ITEM",',
          "          product: {",
          '            id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",',
          '            sku: "PRD-4400",',
          '            releasedDate: new Date("2026-07-10T00:00:00.000Z"),',
          '            _prodSecret: "STRIP_NDJSON_PROD",',
          "          } as { id: string; sku: string; releasedDate: Date },",
          "        } as OrderItemRow & { product: { id: string; sku: string; releasedDate: Date } },",
          "      ],",
          "    } as NestedOrderChunk;",
          "    yield {",
          '      id: "550e8400-e29b-41d4-a716-446655440202",',
          '      code: "ORD-NDJSON-2",',
          "      totalCents: 0,",
          '      status: "DRAFT",',
          '      createdAt: new Date("2026-12-22T07:02:00.000Z"),',
          "      customer: null,",
          "      items: ndjsonState.badSecondChunkQty",
          "        ? [",
          "            {",
          '              id: "f47ac10b-58cc-4372-a567-0e02b2c3d480",',
          "              quantity: 0,",
          "              unitCents: 100,",
          '              createdAt: new Date("2026-12-22T07:02:00.000Z"),',
          "              product: null,",
          "            },",
          "          ]",
          "        : [],",
          "    } as NestedOrderChunk;",
          "  }",
          "",
          "  // 3. Untrusted @Ndjson route sharing PublicOrderNdjsonChunkDto stays strict",
          '  @Ndjson("/stream-ndjson-untrusted", { effect: false, ndjson: PublicOrderNdjsonChunkDto })',
          "  async *streamNdjsonUntrusted(): AsyncIterable<{",
          "    id: string;",
          "    code: string;",
          "    totalCents: number;",
          "    status: string;",
          "    createdAt: string;",
          "    customer: null;",
          "    items: never[];",
          "  }> {",
          "    yield {",
          '      id: ndjsonState.untrustedBadUuid ? "bad-uuid" : "550e8400-e29b-41d4-a716-446655440299",',
          '      code: "EXT-NDJSON",',
          "      totalCents: 200,",
          '      status: "DRAFT",',
          '      createdAt: "2026-12-22T07:05:00.000Z",',
          "      customer: null,",
          "      items: [],",
          "    };",
          "  }",
          "}",
          "",
          "@Module({",
          '  name: "orders_ndjson",',
          "  controllers: [OrdersNdjsonController],",
          "})",
          "export class OrdersNdjsonModule {}",
        ].join("\n"),
        "utf8",
      );

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        requireStaticAot: true,
        requireRouteContracts: true,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const catalog = await compileDataCatalog({
        source: zmodelSource,
        schemaPath: "schema.zmodel",
        restExecution: "postrust",
        emitRestTypes: true,
      });
      const coverage = inspectAotCoverage(compiled.graph, { catalog });
      expect(coverage.summary.autoPromotedRoutes).toBe(2);

      const ndjsonCov = coverage.routes.find((r) => r.path === "/orders/stream-ndjson");
      expect(ndjsonCov?.staticValidators).toEqual(["responses.403", "ndjson"]);
      expect(ndjsonCov?.staticSerializers).toEqual(["ndjson"]);
      expect(ndjsonCov?.serializerTrustMode).toBe("catalog-auto-trusted");
      expect(ndjsonCov?.autoPromotedPaths).toContain("/customer/id");
      expect(ndjsonCov?.autoPromotedPaths).toContain("/items/*/product/releasedDate");

      const shorthandCov = coverage.routes.find((r) => r.path === "/orders/stream-ndjson-shorthand");
      expect(shorthandCov?.staticSerializers).toEqual(["ndjson"]);
      expect(shorthandCov?.serializerTrustMode).toBe("catalog-auto-trusted");

      const untrustedCov = coverage.routes.find((r) => r.path === "/orders/stream-ndjson-untrusted");
      expect(untrustedCov?.staticSerializers).toEqual(["ndjson"]);
      expect(untrustedCov?.serializerTrustMode).toBe("strict");

      // Verify trust-axioms.manifest.json records selector: "ndjson"
      const manifestRaw = await readFile(join(project, "generated/trust-axioms.manifest.json"), "utf8");
      const manifest = JSON.parse(manifestRaw) as {
        summary: { autoPromotedRouteCount: number };
        autoPromotedRoutes: Array<{
          path: string;
          selector: string;
          schemaSymbol: string;
          fieldProofs: Array<{ jsonPath: string; catalogModel: string }>;
        }>;
      };
      expect(manifest.summary.autoPromotedRouteCount).toBe(2);
      for (const routePath of ["/orders/stream-ndjson", "/orders/stream-ndjson-shorthand"]) {
        const proof = manifest.autoPromotedRoutes.find((r) => r.path === routePath);
        expect(proof?.selector).toBe("ndjson");
        expect(proof?.schemaSymbol).toBe("PublicOrderNdjsonChunkDto");
        expect(proof?.fieldProofs.find((p) => p.jsonPath === "/items/*/product")?.catalogModel).toBe("Product");
      }

      const appCode = await readFile(join(project, "generated/application.ts"), "utf8");
      expect(await scanGeneratedArtifacts({ "application.ts": appCode }, false)).toEqual([]);
      expect(appCode).toContain("ndjson: __aotSerializeAuto_PublicOrderNdjsonChunkDto");
      expect(appCode).toContain("ndjson: __aotSerialize_PublicOrderNdjsonChunkDto");

      const ordersMod = (await import(pathToFileURL(join(project, "src/orders.module.ts")).href)) as {
        ndjsonState: {
          denyPreflight: boolean;
          badSecondChunkQty: boolean;
          untrustedBadUuid: boolean;
        };
      };
      const generatedApp = (await import(`${pathToFileURL(join(project, "generated/application.ts")).href}?t=${Date.now()}`)) as {
        createCompiledModules: () => readonly unknown[];
      };
      const hostMod = (await import(pathToFileURL(resolve(import.meta.dir, "../../host/src/index.ts")).href)) as {
        createBunNativeApplication: (opts: {
          modules: readonly unknown[];
          requireStaticValidators?: boolean;
        }) => {
          initialize: () => Promise<void>;
          destroy: () => Promise<void>;
          fetch: (request: Request) => Response | Promise<Response>;
        };
      };

      const parseNdjsonLines = (text: string): unknown[] =>
        text
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));

      const app = hostMod.createBunNativeApplication({
        modules: generatedApp.createCompiledModules(),
        requireStaticValidators: true,
      });
      await app.initialize();
      try {
        // 1. Pre-flight 403 Response works on @Ndjson route
        ordersMod.ndjsonState.denyPreflight = true;
        const denied = await app.fetch(new Request("http://localhost/orders/stream-ndjson"));
        ordersMod.ndjsonState.denyPreflight = false;
        expect(denied.status).toBe(403);
        expect(await denied.json()).toEqual({ reason: "ndjson_denied" });

        // 2. Live NDJSON streaming formats Date fields and strips _*Secret keys
        const ndjRes = await app.fetch(new Request("http://localhost/orders/stream-ndjson"));
        expect(ndjRes.status).toBe(200);
        expect(ndjRes.headers.get("content-type")).toContain("application/x-ndjson");
        const lines = parseNdjsonLines(await ndjRes.text());
        expect(lines).toEqual([
          {
            id: "550e8400-e29b-41d4-a716-446655440201",
            code: "ORD-NDJSON-1",
            totalCents: 4400,
            status: "PAID",
            createdAt: "2026-12-22T07:00:00.000Z",
            customer: {
              id: "123e4567-e89b-42d3-a456-426614174000",
              code: "CUST-NDJ",
              email: "ndjson@supacloud.io",
              joinedAt: "2026-06-01T00:00:00.000Z",
            },
            items: [
              {
                id: "f47ac10b-58cc-4372-a567-0e02b2c3d479",
                quantity: 1,
                unitCents: 4400,
                createdAt: "2026-12-22T07:01:00.000Z",
                product: {
                  id: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
                  sku: "PRD-4400",
                  releasedDate: "2026-07-10",
                },
              },
            ],
          },
          {
            id: "550e8400-e29b-41d4-a716-446655440202",
            code: "ORD-NDJSON-2",
            totalCents: 0,
            status: "DRAFT",
            createdAt: "2026-12-22T07:02:00.000Z",
            customer: null,
            items: [],
          },
        ]);

        // 3. @Ndjson { responses: { 200: Schema } } shorthand streams identical NDJSON chunks
        const shortRes = await app.fetch(new Request("http://localhost/orders/stream-ndjson-shorthand"));
        expect(shortRes.status).toBe(200);
        expect(parseNdjsonLines(await shortRes.text())).toEqual(lines);

        // 4. Residual minimum: 1 violation mid-stream aborts NDJSON stream via controller.error
        ordersMod.ndjsonState.badSecondChunkQty = true;
        const badQtyRes = await app.fetch(new Request("http://localhost/orders/stream-ndjson"));
        await expect(badQtyRes.text()).rejects.toThrow();
        ordersMod.ndjsonState.badSecondChunkQty = false;

        // 5. Untrusted @Ndjson route sharing PublicOrderNdjsonChunkDto aborts stream on invalid UUID
        ordersMod.ndjsonState.untrustedBadUuid = true;
        const badUntrustedRes = await app.fetch(new Request("http://localhost/orders/stream-ndjson-untrusted"));
        await expect(badUntrustedRes.text()).rejects.toThrow();
        ordersMod.ndjsonState.untrustedBadUuid = false;
      } finally {
        await app.destroy();
      }
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("compiles DTOs containing nested opaque Json/Unknown/Any fields while keeping root opaque schemas rejected, and avoids Object.keys allocations", async () => {
    // Root opaque schemas remain rejected
    expect(canCompileStaticResponseSerializer(Type.Unknown())).toBe(false);
    expect(canCompileStaticResponseSerializer(Type.Any())).toBe(false);

    // Nested opaque fields (e.g. ZenStack Json columns) compile cleanly
    const AuditDto = Type.Object(
      {
        id: Type.String(),
        metadata: Type.Unknown(),
        payload: Type.Union([Type.Any(), Type.Null()]),
      },
      { additionalProperties: false },
    );
    expect(canCompileStaticResponseSerializer(AuditDto)).toBe(true);

    const code = renderInlineResponseSerializersBlock([
      { exportName: "serAudit", schema: AuditDto },
      { exportName: "serAuditTrusted", schema: AuditDto, trusted: true },
    ]);
    expect(code).toContain("__scSerOwnKeyCount");
    expect(code).not.toContain("Object.keys(");

    const compiledStrict = compileStaticResponseSerializer(AuditDto, { exportName: "serAudit" });
    const compiledTrusted = compileStaticResponseSerializer(AuditDto, {
      exportName: "serAuditTrusted",
      trusted: true,
    });
    expect(await scanGeneratedArtifacts({ "audit-strict.ts": compiledStrict.code }, true)).toEqual([]);
    expect(await scanGeneratedArtifacts({ "audit-trusted.ts": compiledTrusted.code }, true)).toEqual([]);

    const tempDir = await mkdtemp(join(tmpdir(), "sc-opaque-nested-"));
    try {
      const strictPath = join(tempDir, "audit-strict.ts");
      const trustedPath = join(tempDir, "audit-trusted.ts");
      await writeFile(strictPath, compiledStrict.code, "utf8");
      await writeFile(trustedPath, compiledTrusted.code, "utf8");
      const strictMod = (await import(pathToFileURL(strictPath).href)) as {
        serAudit: (v: unknown, normalize?: boolean) => string | undefined;
      };
      const trustedMod = (await import(pathToFileURL(trustedPath).href)) as {
        serAuditTrusted: (v: unknown, normalize?: boolean) => string | undefined;
      };

      const sample = {
        id: "evt_1",
        metadata: { nested: [1, "two", true], flag: null },
        payload: { raw: 42 },
      };
      const jsonStrict = strictMod.serAudit(sample, false);
      expect(jsonStrict).toBeDefined();
      expect(JSON.parse(jsonStrict!)).toEqual(sample);

      const jsonTrusted = trustedMod.serAuditTrusted(sample, false);
      expect(jsonTrusted).toBeDefined();
      expect(JSON.parse(jsonTrusted!)).toEqual(sample);

      // Strict additionalProperties: false still rejects extra keys when normalize=false and strips when normalize=true
      const withExtra = { ...sample, extra: "leak" };
      expect(strictMod.serAudit(withExtra, false)).toBeUndefined();
      const jsonNormalized = strictMod.serAudit(withExtra, true);
      expect(jsonNormalized).toBeDefined();
      expect(JSON.parse(jsonNormalized!)).toEqual(sample);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
