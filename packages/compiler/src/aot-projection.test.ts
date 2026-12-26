import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { compileProject, checkProject } from "./compile";
import { compileDataCatalog } from "./data-catalog";
import { FIXTURE_TSCONFIG } from "./fixtures/runtime-source";
import { createIncrementalCompiler } from "./incremental";
import {
  doctorProject,
  formatAotTrustReportText,
  formatGovernancePrSummaryMarkdown,
  inspectAotTrustReport,
} from "./inspect";
import { inspectAotCoverage } from "./route-schema-aot";
import { buildTrustAxiomsManifest } from "./trust-axioms";

async function linkProjectDeps(project: string): Promise<void> {
  await mkdir(join(project, "node_modules/@supacloud"), { recursive: true });
  await symlink(resolve(import.meta.dir, "../../host"), join(project, "node_modules/@supacloud/host"));
  await symlink(resolve(import.meta.dir, "../../app"), join(project, "node_modules/@supacloud/app"));
  await symlink(resolve(import.meta.dir, "../../contracts"), join(project, "node_modules/@supacloud/contracts"));
  await symlink(resolve(import.meta.dir, "../node_modules/typebox"), join(project, "node_modules/typebox"));
  await symlink(resolve(import.meta.dir, "../node_modules/@types"), join(project, "node_modules/@types"));
  await symlink(resolve(import.meta.dir, "../node_modules/bun-types"), join(project, "node_modules/bun-types"));
}

const ZMODEL_SOURCE = [
  "datasource db {",
  '  provider = "postgresql"',
  '  url = env("DATABASE_URL")',
  "}",
  "",
  "model Order {",
  "  id        String   @id @db.Uuid",
  "  code      String   @db.VarChar(24)",
  "  cents     Int",
  "  createdAt DateTime @db.Timestamptz",
  "}",
].join("\n");

const CONTRACTS_SOURCE = [
  'import { Type } from "typebox";',
  "",
  "export interface OrderRow {",
  "  id: string;",
  "  code: string;",
  "  cents: number;",
  "  createdAt: Date | string;",
  "}",
  "",
  "export const OrderChunkDto = Type.Object({",
  '  id: Type.String({ format: "uuid" }),',
  '  code: Type.String({ maxLength: 32, pattern: "^ORD-[0-9]+$" }),',
  "  cents: Type.Integer({ minimum: 0, maximum: 2147483647 }),",
  '  createdAt: Type.String({ format: "date-time" }),',
  "}, { additionalProperties: false });",
  "",
  "export const HeartbeatDto = Type.Object({",
  "  seq: Type.Integer({ minimum: 1 }),",
  "}, { additionalProperties: false });",
  "",
  "export const HealthFastDto = Type.Object({",
  "  ok: Type.Boolean(),",
  "}, { additionalProperties: false });",
].join("\n");

function makeOrdersModuleSource(returnProvenanceBacked: boolean): string {
  const orderReturnType = returnProvenanceBacked
    ? "OrderRow"
    : "{ id: string; code: string; cents: number; createdAt: string }";
  const createdVal = returnProvenanceBacked
    ? 'new Date("2026-12-22T08:00:00.000Z")'
    : '"2026-12-22T08:00:00.000Z"';
  return [
    'import { Controller, Get, Injectable, Module, Ndjson, Sse, sseEvent } from "@supacloud/app";',
    'import { HealthFastDto, HeartbeatDto, OrderChunkDto, type OrderRow } from "./contracts";',
    "",
    '@Injectable({ scope: "application" })',
    '@Controller("/orders")',
    "export class OrdersProjectionController {",
    '  @Sse("/events", {',
    "    effect: false,",
    "    sse: {",
    "      orderCreated: OrderChunkDto,",
    "      manualPreview: OrderChunkDto,",
    "      heartbeat: HeartbeatDto,",
    "    },",
    "  })",
    "  async *streamEvents() {",
    `    const row: ${orderReturnType} = {`,
    '      id: "550e8400-e29b-41d4-a716-446655440000",',
    '      code: "ORD-100",',
    "      cents: 1200,",
    `      createdAt: ${createdVal},`,
    "    };",
    '    yield sseEvent("orderCreated", row);',
    '    yield sseEvent("manualPreview", {',
    '      id: "550e8400-e29b-41d4-a716-446655440001",',
    '      code: "ORD-101",',
    "      cents: 500,",
    '      createdAt: "2026-12-22T08:01:00.000Z",',
    "    });",
    '    yield sseEvent("heartbeat", { seq: 1 });',
    "  }",
    "",
    '  @Ndjson("/ndjson", { effect: false, ndjson: OrderChunkDto })',
    `  async *streamNdjson(): AsyncGenerator<${orderReturnType}> {`,
    "    yield {",
    '      id: "550e8400-e29b-41d4-a716-446655440002",',
    '      code: "ORD-200",',
    "      cents: 2400,",
    `      createdAt: ${createdVal},`,
    "    };",
    "  }",
    "",
    '  @Get("/manual-health", {',
    "    effect: false,",
    "    responses: { 200: HealthFastDto },",
    '    contract: { response: "trusted-json", evidence: "orders.health.bench.ts" },',
    "  })",
    "  getHealth(): { ok: boolean } {",
    "    return { ok: true };",
    "  }",
    "}",
    "",
    "@Module({",
    '  name: "orders_proj",',
    "  controllers: [OrdersProjectionController],",
    "})",
    "export class OrdersProjectionModule {}",
  ].join("\n");
}

describe("P0-P2 AOT & Streaming Field-Trust Projections", () => {
  test("P0: inspectAotTrustReport, CLI `supacloud-compiler aot`, PR Governance Scorecard, and doctorProject surface per-event trust & detect tampered trust-axioms", async () => {
    const project = await mkdtemp(join(tmpdir(), "sc-aot-projection-p0-"));
    try {
      await linkProjectDeps(project);
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "aot-projection-p0", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );
      await writeFile(join(project, "schema.zmodel"), ZMODEL_SOURCE, "utf8");
      await writeFile(join(project, "src/contracts.ts"), CONTRACTS_SOURCE, "utf8");
      await writeFile(join(project, "src/orders.module.ts"), makeOrdersModuleSource(true), "utf8");

      const outDir = join(project, "generated");
      const compiled = await compileProject({
        rootDir: join(project, "src"),
        outDir,
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        requireStaticAot: true,
        requireRouteContracts: true,
        strict: false,
      });
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const catalog = await compileDataCatalog({
        source: ZMODEL_SOURCE,
        schemaPath: "schema.zmodel",
        restExecution: "postrust",
        emitRestTypes: true,
      });

      // 1. Programmatic inspectAotTrustReport + formatAotTrustReportText
      const report = inspectAotTrustReport(compiled.graph, { catalog });
      expect(report.summary).toMatchObject({
        totalRoutes: 3,
        autoPromotedRoutes: 2,
        autoPromotedSelectorCount: 2,
        manualAxiomCount: 1,
        fallbackCount: 0,
      });
      const sseRoute = report.routes.find((r) => r.path === "/orders/events");
      expect(sseRoute?.selectors.map((s) => [s.selector, s.trustMode])).toEqual([
        ["sse.heartbeat", "strict"],
        ["sse.manualPreview", "strict"],
        ["sse.orderCreated", "catalog-auto-trusted"],
      ]);
      const orderEventSel = sseRoute?.selectors.find((s) => s.selector === "sse.orderCreated");
      expect(orderEventSel?.catalogModels).toEqual(["Order"]);
      expect(orderEventSel?.dateConvertedPaths).toEqual(["/createdAt(date-time)"]);
      expect(orderEventSel?.elidedChecks).toContain("format:uuid");
      expect(orderEventSel?.retainedResidualChecks).toEqual(
        expect.arrayContaining(["integerFinite", "minimum:0", "pattern"]),
      );

      const formattedText = formatAotTrustReportText(report);
      expect(formattedText).toContain("[sse.orderCreated] OrderChunkDto -> catalog-auto-trusted");
      expect(formattedText).toContain("[sse.manualPreview] OrderChunkDto -> strict");
      expect(formattedText).toContain("retained-residual:");

      // 2. CLI `supacloud-compiler aot` (--json and human-readable text with --target filter)
      const cliPath = join(import.meta.dir, "cli.ts");
      const cliJsonProc = Bun.spawn(
        [process.execPath, "--no-env-file", cliPath, "aot", join(project, "src"), "--out", outDir, "--target", "/orders/events", "--json"],
        { cwd: project, stdout: "pipe", stderr: "pipe" },
      );
      const [cliCode, cliStdout, cliStderr] = await Promise.all([
        cliJsonProc.exited,
        new Response(cliJsonProc.stdout).text(),
        new Response(cliJsonProc.stderr).text(),
      ]);
      expect(cliCode).toBe(0);
      expect(cliStderr).toBe("");
      const cliReport = JSON.parse(cliStdout) as ReturnType<typeof inspectAotTrustReport>;
      expect(cliReport.routes).toHaveLength(1);
      expect(cliReport.routes[0]?.path).toBe("/orders/events");

      // 3. PR Governance Scorecard renders AOT summary + manual user-axiom review table
      const aotCoverage = inspectAotCoverage(compiled.graph, { catalog });
      const trustAxioms = buildTrustAxiomsManifest(compiled.graph, { catalog });
      const scorecard = formatGovernancePrSummaryMarkdown({
        ok: true,
        profile: "enterprise",
        diagnostics: [],
        ratchetOk: true,
        aotCoverage,
        trustAxioms,
      });
      expect(scorecard).toContain("**Static AOT & Streaming Trust**: static=3/3 route(s)");
      expect(scorecard).toContain("catalog-auto-trusted=2 selector(s)");
      expect(scorecard).toContain("| `orders_proj` | `GET /orders/manual-health` | `trusted-json` | `orders.health.bench.ts` |");

      // 4. doctorProject verifies trust-axioms.manifest.json digest & catches tampering
      const checked = await checkProject({
        rootDir: join(project, "src"),
        outDir,
        zmodel: "schema.zmodel",
        generateTrustAxioms: true,
        hostTarget: "bun-native",
        requireRouteContracts: true,
        strict: false,
      });
      const cleanDoctor = doctorProject(project, outDir, checked.graph, checked.upToDate, checked.diagnostics, { catalog });
      expect(cleanDoctor.errors).toBe(0);
      expect(cleanDoctor.checks.find((c) => c.name === "trust-axioms-manifest")?.ok).toBe(true);

      const manifestPath = join(outDir, "trust-axioms.manifest.json");
      const originalManifest = await readFile(manifestPath, "utf8");
      await writeFile(manifestPath, originalManifest.replace(trustAxioms.digest, "0".repeat(64)), "utf8");
      const tamperedDoctor = doctorProject(project, outDir, checked.graph, true, [], { catalog });
      expect(tamperedDoctor.checks.find((c) => c.name === "trust-axioms-manifest")?.ok).toBe(false);
      expect(tamperedDoctor.errors).toBe(1);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);

  test("P2: OpenAPI emits x-supacloud.streaming by default, preserves Roslyn Stage-4 cache short-circuiting when includeAotMetadata is false, and projects sanitized x-supacloud.aot when enabled", async () => {
    const project = await mkdtemp(join(tmpdir(), "sc-openapi-aot-p2-"));
    try {
      await linkProjectDeps(project);
      await mkdir(join(project, "src"), { recursive: true });
      await writeFile(
        join(project, "package.json"),
        JSON.stringify({ name: "openapi-aot-p2", private: true, type: "module" }),
        "utf8",
      );
      await writeFile(
        join(project, "tsconfig.json"),
        FIXTURE_TSCONFIG.replace('"strict": true', '"strict": true, "skipLibCheck": true, "types": ["bun"]'),
        "utf8",
      );
      await writeFile(join(project, "schema.zmodel"), ZMODEL_SOURCE, "utf8");
      await writeFile(join(project, "src/contracts.ts"), CONTRACTS_SOURCE, "utf8");
      await writeFile(join(project, "src/orders.module.ts"), makeOrdersModuleSource(true), "utf8");

      const outDir = join(project, "generated");
      const incremental = createIncrementalCompiler();

      // 1. Default OpenAPI (includeAotMetadata omitted/false): emits x-supacloud.streaming, omits x-supacloud.aot
      const first = await incremental.compile({
        rootDir: join(project, "src"),
        outDir,
        zmodel: "schema.zmodel",
        generateOpenApi: true,
        hostTarget: "bun-native",
        requireRouteContracts: true,
        strict: false,
      });
      expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const loadOpenApiDoc = async () => {
        const mod = (await import(`${pathToFileURL(join(outDir, "openapi.ts")).href}?t=${Date.now()}-${Math.random()}`)) as {
          createOpenApiDocument: () => { paths: Record<string, Record<string, Record<string, unknown>>> };
        };
        return mod.createOpenApiDocument();
      };

      const defaultDoc = await loadOpenApiDoc();
      const defaultEventsMeta = defaultDoc.paths["/orders/events"]?.["get"]?.["x-supacloud"] as Record<string, unknown>;
      const defaultNdjsonMeta = defaultDoc.paths["/orders/ndjson"]?.["get"]?.["x-supacloud"] as Record<string, unknown>;
      expect(defaultEventsMeta["streaming"]).toEqual({
        protocol: "w3c-sse",
        discriminated: true,
        events: ["heartbeat", "manualPreview", "orderCreated"],
        midStreamErrorFraming: "sse-error-event",
      });
      expect(defaultEventsMeta["aot"]).toBeUndefined();
      expect(defaultNdjsonMeta["streaming"]).toEqual({
        protocol: "ndjson",
        discriminated: false,
        midStreamErrorFraming: "connection-abort",
      });

      // 2. Mutating ONLY internal handler return provenance (OrderRow -> plain object) without changing HTTP DTOs
      // MUST short-circuit Stage 4 (`public-contracts` reused, openapi.ts NOT rewritten)!
      await writeFile(join(project, "src/orders.module.ts"), makeOrdersModuleSource(false), "utf8");
      const second = await incremental.compile(
        {
          rootDir: join(project, "src"),
          outDir,
          zmodel: "schema.zmodel",
          generateOpenApi: true,
          hostTarget: "bun-native",
          requireRouteContracts: true,
          strict: false,
        },
        ["orders.module.ts"],
      );
      expect(second.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(second.stats.reusedStages).toContain("public-contracts");
      expect(second.written).not.toContain(join(outDir, "openapi.ts"));

      // 3. Opt-in `openApi: { includeAotMetadata: true }` projects sanitized x-supacloud.aot and updates when provenance changes
      await writeFile(join(project, "src/orders.module.ts"), makeOrdersModuleSource(true), "utf8");
      const third = await incremental.compile({
        rootDir: join(project, "src"),
        outDir,
        zmodel: "schema.zmodel",
        generateOpenApi: true,
        openApi: { includeAotMetadata: true },
        hostTarget: "bun-native",
        requireRouteContracts: true,
        strict: false,
      });
      expect(third.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(third.written).toContain(join(outDir, "openapi.ts"));

      const aotDoc = await loadOpenApiDoc();
      const aotEventsMeta = aotDoc.paths["/orders/events"]?.["get"]?.["x-supacloud"] as Record<string, unknown>;
      expect(aotEventsMeta["aot"]).toEqual({
        executionMode: "direct",
        serializerTrustMode: "catalog-auto-trusted",
        sseEventTrustModes: {
          heartbeat: "strict",
          manualPreview: "strict",
          orderCreated: "catalog-auto-trusted",
        },
        promotedPathCount: 5,
        fallbackCount: 0,
      });
      const aotNdjsonMeta = aotDoc.paths["/orders/ndjson"]?.["get"]?.["x-supacloud"] as Record<string, unknown>;
      expect(aotNdjsonMeta["aot"]).toMatchObject({
        executionMode: "direct",
        serializerTrustMode: "catalog-auto-trusted",
        promotedPathCount: 5,
      });
      const aotManualMeta = aotDoc.paths["/orders/manual-health"]?.["get"]?.["x-supacloud"] as Record<string, unknown>;
      expect(aotManualMeta["aot"]).toMatchObject({
        serializerTrustMode: "manual-trusted",
        promotedPathCount: 0,
      });
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  }, 60_000);
});
