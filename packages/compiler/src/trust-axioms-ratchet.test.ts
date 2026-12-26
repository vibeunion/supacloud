import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Type, type TSchema } from "typebox";
import { checkProject, compileProject } from "./compile";
import { compileDataCatalog } from "./data-catalog";
import { FIXTURE_TSCONFIG } from "./fixtures/runtime-source";
import {
  checkAotCoverageRatchet,
  checkGovernanceRatchet,
  detectSchemaContractWeakening,
} from "./governance-ratchet";
import { inspectAotCoverage } from "./route-schema-aot";
import { buildTrustAxiomsManifest } from "./trust-axioms";
import type { ApplicationGraph } from "./types";

async function linkCompilerFixtureNodeModules(project: string): Promise<void> {
  await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
  await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
  await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
  await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
  await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
  await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
  await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));
}

describe("Contract Anti-Weakening Ratchet (SC4234-SC4236) & trust-axioms.manifest.json", () => {
  test("SC4234 detects contravariant input and covariant output schema weakenings while allowing safe contract strengthening", () => {
    const BaseInput = Type.Object(
      {
        email: Type.String({ format: "email", maxLength: 120 }),
        cents: Type.Integer({ minimum: 0, maximum: 100_000 }),
        tier: Type.Union([Type.Literal("starter"), Type.Literal("pro")]),
      },
      { additionalProperties: false },
    );

    // Safe evolution on input: widening accepted max, adding an accepted enum literal, or adding optional field
    const SafeEvolvedInput = Type.Object(
      {
        email: Type.String({ format: "email", maxLength: 120 }),
        cents: Type.Integer({ minimum: 0, maximum: 100_000 }),
        tier: Type.Union([Type.Literal("starter"), Type.Literal("pro"), Type.Literal("enterprise")]),
        coupon: Type.Optional(Type.String({ maxLength: 32 })),
      },
      { additionalProperties: false },
    );
    expect(
      detectSchemaContractWeakening("POST /orders", "input", "CreateOrderBody", BaseInput, SafeEvolvedInput),
    ).toEqual([]);

    // Weakened input: drops additionalProperties:false, drops format:"email", widens maxLength, adds required field, drops enum literal
    const WeakenedInput = Type.Object({
      email: Type.String({ maxLength: 500 }),
      cents: Type.Number({ minimum: -10, maximum: 100_000 }),
      tier: Type.Union([Type.Literal("pro")]),
      mandatoryNewField: Type.String(),
    });
    const inputFindings = detectSchemaContractWeakening(
      "POST /orders",
      "input",
      "CreateOrderBody",
      BaseInput,
      WeakenedInput,
    );
    expect(inputFindings.some((f) => f.reason.includes("additionalProperties: false"))).toBe(true);
    expect(inputFindings.some((f) => f.reason.includes("format"))).toBe(true);
    expect(inputFindings.some((f) => f.reason.includes("maxLength"))).toBe(true);
    expect(inputFindings.some((f) => f.reason.includes("type changed"))).toBe(true);
    expect(inputFindings.some((f) => f.reason.includes("dropped previously accepted literal"))).toBe(true);
    expect(inputFindings.some((f) => f.reason.includes("new required input property"))).toBe(true);

    // Weakened output: widens concrete branch to Type.Unknown, makes required field optional, widens output enum
    const BaseOutput = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),
        total: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    );
    const WeakenedOutput = Type.Object(
      {
        id: Type.Unknown(),
        status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID"), Type.Literal("MYSTERY")]),
        total: Type.Optional(Type.Integer({ minimum: 0 })),
      },
      { additionalProperties: false },
    );
    const outputFindings = detectSchemaContractWeakening(
      "GET /orders/:id",
      "output",
      "OrderResponse",
      BaseOutput,
      WeakenedOutput,
    );
    expect(outputFindings.some((f) => f.jsonPath === "/id" && f.reason.includes("Type.Any / Type.Unknown"))).toBe(true);
    expect(outputFindings.some((f) => f.jsonPath === "/status" && f.reason.includes("MYSTERY"))).toBe(true);
    expect(outputFindings.some((f) => f.jsonPath === "/total" && f.reason.includes("required output property"))).toBe(true);
  });

  test("SC4234, SC4235, and SC4236 trigger through checkGovernanceRatchet and honor waivedContractOwners", () => {
    const baseSchema = Type.Object(
      {
        id: Type.String({ format: "uuid" }),
        cents: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    );
    const weakenedSchema = Type.Object(
      {
        id: Type.String(),
        cents: Type.Integer({ minimum: -100 }),
      },
      { additionalProperties: false },
    );

    const makeGraph = (
      schema: TSchema,
      opts: { trustedManual?: boolean; skipReason?: string; useGuard?: boolean } = {},
    ): ApplicationGraph => ({
      modules: [
        {
          name: "orders",
          className: "OrdersModule",
          file: "orders.module.ts",
          line: 1,
          imports: [],
          providers: [],
          commands: [],
          queries: [],
          exports: [],
          controllers: [
            {
              className: "OrdersController",
              path: "/orders",
              scope: "application",
              deps: [],
              file: "orders.controller.ts",
              importPath: "orders.controller",
              schemaImports: { OrderDto: "contracts" },
              routes: [
                {
                  method: "GET",
                  path: "/:id",
                  handler: "getOne",
                  responses: { "200": "OrderDto" },
                  schemaKinds: { response: "declared" },
                  ...(opts.trustedManual ? { contract: { response: "trusted-json" } } : {}),
                  ...(opts.useGuard ? { guards: ["AuthGuard"] } : {}),
                },
              ],
            },
          ],
        },
      ],
      externalTokens: [],
      diagnostics: [],
      tokenNames: {},
      ...(opts.skipReason
        ? { routeSchemaSkips: { "contracts:OrderDto": opts.skipReason } }
        : { routeSchemas: { "contracts:OrderDto": { ...schema } } }),
    });

    const baseGraph = makeGraph(baseSchema);
    const regressedGraph = makeGraph(weakenedSchema, { trustedManual: true, useGuard: true });

    const ratchet = checkGovernanceRatchet({
      baseGraph,
      currentGraph: regressedGraph,
      changedFiles: ["src/orders.controller.ts", "src/orders.test.ts"],
      baseTestSourcesByFile: {
        "src/orders.test.ts": [
          'test("validates order", () => {',
          "  expect(1).toBe(1);",
          "  expect(2).toBe(2);",
          "  expect(3).toBe(3);",
          "});",
        ].join("\n"),
      },
      currentTestSourcesByFile: {
        "src/orders.test.ts": [
          'test.skip("validates order", () => {',
          "  expect(1).toBe(1);",
          "});",
        ].join("\n"),
      },
    });

    expect(ratchet.ok).toBe(false);
    const errorCodes = new Set(ratchet.diagnostics.map((d) => d.errorCode));
    expect(errorCodes.has("SC4234")).toBe(true);
    expect(errorCodes.has("SC4235")).toBe(true);
    expect(errorCodes.has("SC4236")).toBe(true);

    // Also verify AOT static-to-fallback regression triggers SC4235
    const fallbackGraph = makeGraph(baseSchema, { skipReason: "dynamic-expression" });
    const aotRegressed = checkAotCoverageRatchet(
      inspectAotCoverage(baseGraph),
      inspectAotCoverage(fallbackGraph),
    );
    expect(aotRegressed.some((d) => d.errorCode === "SC4235")).toBe(true);

    // Explicit waiver suppresses SC4234 & SC4235 for that route
    const waived = checkGovernanceRatchet({
      baseGraph,
      currentGraph: regressedGraph,
      waivedContractOwners: ["GET /orders/:id"],
    });
    expect(waived.ok).toBe(true);

    // Verify SC4234 also guards @Sse streaming `sse` boundary schemas independently
    const makeSseGraph = (schema: TSchema): ApplicationGraph => ({
      modules: [
        {
          name: "orders_sse",
          className: "OrdersSseModule",
          file: "orders.sse.module.ts",
          line: 1,
          imports: [],
          providers: [],
          commands: [],
          queries: [],
          exports: [],
          controllers: [
            {
              className: "OrdersSseController",
              path: "/orders",
              scope: "application",
              deps: [],
              file: "orders.sse.controller.ts",
              importPath: "orders.sse.controller",
              schemaImports: { OrderChunkDto: "contracts" },
              routes: [
                {
                  method: "GET",
                  path: "/stream",
                  handler: "stream",
                  sse: "OrderChunkDto",
                  schemaKinds: { sse: "declared" },
                },
              ],
            },
          ],
        },
      ],
      externalTokens: [],
      diagnostics: [],
      tokenNames: {},
      routeSchemas: { "contracts:OrderChunkDto": { ...schema } },
    });
    const sseRatchet = checkGovernanceRatchet({
      baseGraph: makeSseGraph(baseSchema),
      currentGraph: makeSseGraph(weakenedSchema),
    });
    expect(sseRatchet.ok).toBe(false);
    expect(
      sseRatchet.diagnostics.some(
        (d) => d.errorCode === "SC4234" && d.message.includes("GET /orders/stream (sse OrderChunkDto"),
      ),
    ).toBe(true);

    // Verify SC4234 also guards discriminated `sse.<eventName>` and `ndjson` boundaries independently
    const heartbeatSchema = Type.Object({ seq: Type.Integer({ minimum: 1 }) }, { additionalProperties: false });
    const makeStreamingMapGraph = (
      orderEventSchema: TSchema,
      opts: { dropHeartbeat?: boolean; ndjsonSchema?: TSchema } = {},
    ): ApplicationGraph => ({
      modules: [
        {
          name: "orders_streaming",
          className: "OrdersStreamingModule",
          file: "orders.streaming.module.ts",
          line: 1,
          imports: [],
          providers: [],
          commands: [],
          queries: [],
          exports: [],
          controllers: [
            {
              className: "OrdersStreamingController",
              path: "/orders",
              scope: "application",
              deps: [],
              file: "orders.streaming.controller.ts",
              importPath: "orders.streaming.controller",
              schemaImports: {
                OrderChunkDto: "contracts",
                HeartbeatDto: "contracts",
                NdjsonChunkDto: "contracts",
              },
              routes: [
                {
                  method: "GET",
                  path: "/events",
                  handler: "streamEvents",
                  sse: opts.dropHeartbeat
                    ? { orderCreated: "OrderChunkDto" }
                    : { orderCreated: "OrderChunkDto", heartbeat: "HeartbeatDto" },
                  schemaKinds: { sse: "declared" },
                },
                {
                  method: "GET",
                  path: "/ndjson",
                  handler: "streamNdjson",
                  ...(opts.ndjsonSchema === undefined
                    ? {}
                    : { ndjson: "NdjsonChunkDto", schemaKinds: { ndjson: "declared" as const } }),
                },
              ],
            },
          ],
        },
      ],
      externalTokens: [],
      diagnostics: [],
      tokenNames: {},
      routeSchemas: {
        "contracts:OrderChunkDto": { ...orderEventSchema },
        "contracts:HeartbeatDto": { ...heartbeatSchema },
        ...(opts.ndjsonSchema === undefined ? {} : { "contracts:NdjsonChunkDto": { ...opts.ndjsonSchema } }),
      },
    });

    const baseStreamMapGraph = makeStreamingMapGraph(baseSchema, { ndjsonSchema: baseSchema });
    const weakenedStreamMapGraph = makeStreamingMapGraph(weakenedSchema, {
      dropHeartbeat: true,
      ndjsonSchema: weakenedSchema,
    });
    const streamMapRatchet = checkGovernanceRatchet({
      baseGraph: baseStreamMapGraph,
      currentGraph: weakenedStreamMapGraph,
    });
    expect(streamMapRatchet.ok).toBe(false);
    expect(
      streamMapRatchet.diagnostics.some(
        (d) =>
          d.errorCode === "SC4234"
          && d.message.includes("GET /orders/events (sse.orderCreated OrderChunkDto"),
      ),
    ).toBe(true);
    expect(
      streamMapRatchet.diagnostics.some(
        (d) =>
          d.errorCode === "SC4234"
          && d.message.includes('removal of sse.heartbeat schema "HeartbeatDto" on GET /orders/events'),
      ),
    ).toBe(true);
    expect(
      streamMapRatchet.diagnostics.some(
        (d) => d.errorCode === "SC4234" && d.message.includes("GET /orders/ndjson (ndjson NdjsonChunkDto"),
      ),
    ).toBe(true);

    // Dropping ndjson contract altogether on an active route also triggers SC4234
    const droppedNdjsonRatchet = checkGovernanceRatchet({
      baseGraph: baseStreamMapGraph,
      currentGraph: makeStreamingMapGraph(baseSchema),
    });
    expect(
      droppedNdjsonRatchet.diagnostics.some(
        (d) =>
          d.errorCode === "SC4234"
          && d.message.includes('removal of ndjson schema "NdjsonChunkDto" on GET /orders/ndjson'),
      ),
    ).toBe(true);
  });

  test("compileProject + checkProject emit deterministic trust-axioms.manifest.json recording manual trusted-json axioms, catalog auto-promoted field proofs, opaque boundaries, and skippedAspects", async () => {
    const project = await mkdtemp(join(tmpdir(), "compiler-trust-axioms-e2e-"));
    try {
      await linkCompilerFixtureNodeModules(project);
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "trust-axioms-e2e", private: true, type: "module" }),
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
        "  CANCELLED",
        "}",
        "",
        "model Order {",
        "  id         String      @id @db.Uuid",
        "  sku        String      @db.VarChar(24)",
        "  buyerEmail String",
        "  cents      Int",
        "  status     OrderStatus",
        "  createdAt  DateTime    @db.Timestamptz",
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
          "export function Post(_p?: string, _o?: unknown): MethodDecorator { return () => {}; }",
          "export function Command(_o?: unknown): ClassDecorator { return () => {}; }",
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
          "  sku: string;",
          "  buyerEmail: string;",
          "  cents: number;",
          '  status: "DRAFT" | "PAID" | "CANCELLED";',
          "  createdAt: Date | string;",
          "}",
          "",
          "export const AutoOrderDto = Type.Object({",
          '  id: Type.String({ format: "uuid" }),',
          '  sku: Type.String({ maxLength: 32, pattern: "^SKU-[0-9]+$" }),',
          '  buyerEmail: Type.String({ format: "email" }),',
          "  cents: Type.Integer({ minimum: 0, maximum: 2147483647 }),",
          '  status: Type.Union([Type.Literal("DRAFT"), Type.Literal("PAID")]),',
          '  createdAt: Type.String({ format: "date-time" }),',
          "}, { additionalProperties: false });",
          "",
          "export const ManualFastDto = Type.Object({",
          "  ok: Type.Boolean(),",
          "}, { additionalProperties: false });",
          "",
          "export const OpaqueWebhookBody = Type.Unknown();",
        ].join("\n"),
        "utf8",
      );
      await writeFile(
        join(project, "src/orders.module.ts"),
        [
          'import { Command, Controller, Get, Injectable, Module, Post } from "./runtime";',
          'import { AutoOrderDto, ManualFastDto, OpaqueWebhookBody, type OrderRow } from "./contracts";',
          "",
          "@Command({",
          '  name: "orders.syncExternal",',
          '  permission: "orders:write",',
          '  audit: "orders.synced",',
          '  rpc: "sync_orders_rpc",',
          '  transaction: "none",',
          '  idempotency: "required",',
          "})",
          "export class SyncExternalOrdersCommand {",
          "  execute() { return { ok: true }; }",
          "}",
          "",
          '@Injectable({ scope: "application" })',
          '@Controller("/orders")',
          "export class OrdersController {",
          '  @Get("/auto", { effect: false, responses: { 200: AutoOrderDto } })',
          "  getAuto(): OrderRow {",
          "    return {",
          '      id: "550e8400-e29b-41d4-a716-446655440000",',
          '      sku: "SKU-100",',
          '      buyerEmail: "ops@supacloud.io",',
          "      cents: 500,",
          '      status: "PAID",',
          "      createdAt: new Date(),",
          "    };",
          "  }",
          "",
          '  @Get("/manual-fast", {',
          "    effect: false,",
          "    responses: { 200: ManualFastDto },",
          '    contract: { response: "trusted-json", evidence: "benchmark-verified-internal-health" },',
          '    skipAspects: [{ name: "auditAspect", reason: "high-frequency internal readiness probe" }],',
          "  })",
          "  getManualFast(): { ok: boolean } {",
          "    return { ok: true };",
          "  }",
          "",
          '  @Post("/webhook", {',
          "    command: SyncExternalOrdersCommand,",
          "    body: OpaqueWebhookBody,",
          "    responses: { 200: ManualFastDto },",
          "  })",
          "  ingestWebhook(): { ok: boolean } {",
          "    return { ok: true };",
          "  }",
          "}",
          "",
          "@Module({",
          '  name: "orders",',
          "  controllers: [OrdersController],",
          "  commands: [SyncExternalOrdersCommand],",
          "})",
          "export class OrdersModule {}",
        ].join("\n"),
        "utf8",
      );

      const commandCapabilities = {
        requirePersistentAdapters: true,
        permission: true,
        rpc: {
          sync_orders_rpc: {
            boundary: "external" as const,
            audit: true,
            idempotency: true,
            reconcile: true,
          },
        },
      };

      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        commandCapabilities,
        requireRouteContracts: false,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const manifestPath = join(project, "generated/trust-axioms.manifest.json");
      expect(compiled.written).toContain(manifestPath);

      const rawJson = await readFile(manifestPath, "utf8");
      const manifest = JSON.parse(rawJson) as ReturnType<typeof buildTrustAxiomsManifest>;

      expect(manifest.version).toBe(1);
      expect(manifest.catalogDigest).toBeTruthy();
      expect(manifest.summary).toEqual({
        manualAxiomCount: 1,
        autoPromotedRouteCount: 1,
        autoPromotedFieldCount: 6,
        opaqueBoundaryCount: 1,
        skippedAspectCount: 1,
        externalBoundaryCount: 1,
        aotFallbackCount: 0,
      });

      // 1. Manual trusted-json route recorded under manualTrustedRoutes with evidence
      expect(manifest.manualTrustedRoutes).toEqual([
        {
          kind: "user-axiom",
          module: "orders",
          controller: "OrdersController",
          handler: "getManualFast",
          method: "GET",
          path: "/orders/manual-fast",
          contractResponse: "trusted-json",
          evidence: "benchmark-verified-internal-health",
          file: "orders.module.ts",
        },
      ]);

      // 2. Auto-promoted route recorded with both elidedChecks and retainedResidualChecks
      const autoProof = manifest.autoPromotedRoutes[0];
      expect(autoProof?.path).toBe("/orders/auto");
      expect(autoProof?.kind).toBe("compiler-catalog-proof");

      const idProof = autoProof?.fieldProofs.find((p) => p.jsonPath === "/id");
      expect(idProof?.elidedChecks).toEqual(["format:uuid", "jsonStringEscapeScan"]);
      expect(idProof?.retainedResidualChecks).toEqual([]);

      const skuProof = autoProof?.fieldProofs.find((p) => p.jsonPath === "/sku");
      expect(skuProof?.elidedChecks).toEqual(["maxLength"]);
      expect(skuProof?.retainedResidualChecks).toEqual(["pattern"]);

      const centsProof = autoProof?.fieldProofs.find((p) => p.jsonPath === "/cents");
      expect(centsProof?.elidedChecks).toEqual(["int4Maximum"]);
      expect(centsProof?.retainedResidualChecks).toEqual(["integerFinite", "minimum:0"]);

      const statusProof = autoProof?.fieldProofs.find((p) => p.jsonPath === "/status");
      expect(statusProof?.elidedChecks).toEqual(["jsonStringEscapeScan"]);
      expect(statusProof?.retainedResidualChecks).toEqual(["subsetEnumMembership"]);

      const createdProof = autoProof?.fieldProofs.find((p) => p.jsonPath === "/createdAt");
      expect(createdProof?.dateEncoding).toBe("date-time");
      expect(createdProof?.elidedChecks).toEqual(["format:date-time"]);

      // Plain String buyerEmail (format:email) has 0 DB-proved elisions and remains strictly unpromoted
      expect(autoProof?.fieldProofs.find((p) => p.jsonPath === "/buyerEmail")).toBeUndefined();

      // 3. Opaque boundaries, skippedAspects, and external RPC commands all captured
      expect(manifest.opaqueBoundaries[0]).toMatchObject({
        owner: "route:POST /orders/webhook",
        boundary: "body",
        schemaSymbol: "OpaqueWebhookBody",
      });
      expect(manifest.skippedAspects[0]).toMatchObject({
        owner: "route:GET /orders/manual-fast",
        aspect: "auditAspect",
      });
      expect(manifest.externalBoundaries[0]).toMatchObject({
        module: "orders",
        command: "orders.syncExternal",
        rpc: "sync_orders_rpc",
      });

      // 4. Determinism & checkProject drift detection
      const catalog = await compileDataCatalog({
        source: zmodelSource,
        schemaPath: "schema.zmodel",
        restExecution: "postrust",
        emitRestTypes: true,
      });
      const rebuilt = buildTrustAxiomsManifest(compiled.graph, { catalog });
      expect(rebuilt.digest).toBe(manifest.digest);

      const checkClean = await checkProject({
        rootDir: join(project, "src"),
        outDir: join(project, "generated"),
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        commandCapabilities,
        requireRouteContracts: false,
        strict: false,
      });
      expect(checkClean.upToDate).toBe(true);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);
});
