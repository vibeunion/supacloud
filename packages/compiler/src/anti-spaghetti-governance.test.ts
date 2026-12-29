import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { lintArchitectureRules } from "./architecture-governance";
import { checkProject, compileProject } from "./compile";
import { compileOptionsFromConfig, DEFAULT_SUPACLOUD_CONFIG, defineSupacloudConfig, GOVERNANCE_PROFILES } from "./config";
import { applyDiagnosticFix } from "./fixes";
import { checkGovernanceRatchet, runGitGovernanceRatchet } from "./governance-ratchet";
import {
  createContextPack,
  createExecutionPlans,
  formatAspectInspectionText,
  formatGovernancePrSummaryMarkdown,
  inspectApplicationAspects,
} from "./inspect";
import { createDiagnosticRepairPlan } from "./repair-plan";
import { lintSliceHygiene } from "./slice-hygiene";
import type { ApplicationGraph } from "./types";
import { writeFixtureProject } from "./fixtures/helpers";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "./fixtures/runtime-source";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const SIMPLE_CONTRACT_HELPERS = `
export type Static<T> = T extends { __type: infer U } ? U : unknown;
export const Type = {
  Object: <T extends Record<string, unknown>>(props: T) => ({ kind: "object", props }) as unknown as { __type: { [K in keyof T]: unknown } },
  String: () => ({ kind: "string" }) as unknown as { __type: string },
  Boolean: () => ({ kind: "boolean" }) as unknown as { __type: boolean },
};
`;

describe("P0–P2 anti-spaghetti compiler governance", () => {
  test("DEFAULT_SUPACLOUD_CONFIG is unchanged when governance is omitted, while starter/standard/enterprise resolve cleanly", () => {
    const bare = defineSupacloudConfig();
    expect(bare).toMatchObject(DEFAULT_SUPACLOUD_CONFIG);
    expect(bare.governance).toBeUndefined();

    const starter = defineSupacloudConfig({ governance: "starter" });
    expect(starter.effect?.requireRouteEffects).toBe(false);
    expect(starter.hygiene).toMatchObject({ enabled: true, severity: "warn" });
    expect(starter.architectureRules?.some((r) => r.kind === "forbid-shared-business-io")).toBe(true);

    const standard = defineSupacloudConfig({ governance: "standard" });
    expect(standard.effect?.requireRouteEffects).toBe(true);
    expect(standard.architectureRules?.find((r) => r.kind === "forbid-unowned-src-files")?.severity).toBe("error");

    const enterprise = defineSupacloudConfig({ governance: "enterprise" });
    expect(enterprise.databaseGovernance).toEqual({ mode: "check", ownership: "enforce" });
    expect(enterprise.hygiene).toMatchObject({ enabled: true, severity: "error" });
    expect(enterprise.architectureRules?.some((r) => r.kind === "require-command-governance")).toBe(true);
    expect(Object.keys(GOVERNANCE_PROFILES)).toEqual(["starter", "standard", "enterprise"]);
  });

  test("unified compileProject and checkProject catch SC4105, SC4203, SC4204, SC4205, SC4206, and SC4213", async () => {
    const root = await makeTempDir("anti-spaghetti-unified-");
    await writeFixtureProject(root, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/runtime.ts": RUNTIME_SOURCE + SIMPLE_CONTRACT_HELPERS,
      "src/aspects/read-cache.ts": `export async function readCacheAspect(_ctx: unknown, next: () => Promise<unknown>) { return await next(); }\n`,
      "src/shared/sneaky-db.ts": `import { createBunSqlHost } from "@supacloud/db/bun";\nexport const leaked = createBunSqlHost;\n`,
      "src/utils/ghost-helper.ts": `export function bypassEverything() { return 42; }\n`,
      "src/features/orders/orders.module.ts": `
import { Body, Command, Controller, Module, Post, Type } from "../../runtime";
import { readCacheAspect } from "../../aspects/read-cache";

const OrderInput = Type.Object({ title: Type.String() });
const OrderOk = Type.Object({ ok: Type.Boolean() });

@Command({
  name: "orders.create",
  permission: "orders:write",
  transaction: "required",
  idempotency: "required",
  audit: "orders.created",
  aspects: [readCacheAspect],
})
export class CreateOrderCommand {}

@Controller("/orders")
export class OrdersController {
  @Post("/", {
    body: OrderInput,
    responses: { 200: OrderOk },
    command: CreateOrderCommand,
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  async create(@Body() _body: { title: string }) {
    const rawSql = "INSERT INTO orders (title) VALUES ('hack')";
    return rawSql;
  }
}

@Module({
  name: "orders",
  tags: ["type:feature"],
  controllers: [OrdersController],
  commands: [CreateOrderCommand],
})
export class OrdersModule {}
`,
      "src/app.module.ts": `
import { Module } from "./runtime";
import { OrdersModule } from "./features/orders/orders.module";

@Module({
  name: "app",
  tags: ["type:app"],
  imports: [OrdersModule],
})
export class AppModule {}
`,
      "web/src/admin-hack.ts": `
const key = process.env["SUPABASE_SERVICE_ROLE_KEY"];
export const url = "/_supacloud/control/model-tx";
export { key };
`,
    });

    const cfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "standard",
        root: "src",
        outDir: "generated",
        typeSafety: { exclude: ["runtime.ts"] },
        envSchema: {
          SUPABASE_SERVICE_ROLE_KEY: { required: false, secret: true },
        },
        architectureRules: [
          { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
          { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
          { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
          {
            id: "no-unowned-src-files",
            kind: "forbid-unowned-src-files",
            allowPaths: ["app.module.ts", "runtime.ts", "shared/", "aspects/"],
            severity: "error",
          },
        ],
      }),
      root,
    );

    const compiled = await compileProject(cfg);
    expect(compiled.written).toEqual([]);
    const compiledErrorCodes = new Set(compiled.diagnostics.map((d) => d.errorCode));
    expect(compiledErrorCodes.has("SC4105")).toBe(true);
    expect(compiledErrorCodes.has("SC4203")).toBe(true);
    expect(compiledErrorCodes.has("SC4204")).toBe(true);
    expect(compiledErrorCodes.has("SC4205")).toBe(true);
    expect(compiledErrorCodes.has("SC4206")).toBe(true);
    expect(compiledErrorCodes.has("SC4213")).toBe(true);

    const checked = await checkProject(cfg);
    const checkedErrorCodes = new Set(checked.diagnostics.map((d) => d.errorCode));
    expect(checkedErrorCodes.has("SC4105")).toBe(true);
    expect(checkedErrorCodes.has("SC4204")).toBe(true);
    expect(checkedErrorCodes.has("SC4205")).toBe(true);
    expect(checkedErrorCodes.has("SC4206")).toBe(true);
  });

  test("lintSliceHygiene flags oversized file (SC4220), oversized method (SC4221), and dead command (SC4222)", async () => {
    const bigLines = Array.from({ length: 12 }, (_, i) => `const x${i} = ${i};`).join("\n");
    const longMethodBody = Array.from({ length: 8 }, (_, i) => `const step${i} = ${i};`).join("\n");
    const diags = await lintSliceHygiene({
      graph: {
        externalTokens: [],
        modules: [{
          name: "orders",
          className: "OrdersModule",
          file: "features/orders/orders.module.ts",
          line: 1,
          imports: [],
          exports: [],
          providers: [],
          controllers: [],
          queries: [],
          commands: [
            {
              className: "UnusedGhostCommand",
              name: "orders.ghost",
              file: "features/orders/orders.commands.ts",
              transaction: "required",
              idempotency: "required",
            },
          ],
        }],
      },
      sourceFiles: [
        {
          file: "features/orders/orders.commands.ts",
          content: `
function Command(_opts: Record<string, unknown>) { return (..._args: unknown[]) => {}; }
@Command({ name: "orders.ghost" })
export class UnusedGhostCommand {
  async run() {
    ${longMethodBody}
    return { ok: true };
  }
}
${bigLines}
`,
        },
      ],
      options: { enabled: true, severity: "warn", maxFileLines: 15, maxMethodLines: 6, detectDeadCommands: true },
    });

    expect(diags.some((d) => d.errorCode === "SC4220" && d.severity === "warn")).toBe(true);
    expect(diags.some((d) => d.errorCode === "SC4221" && d.severity === "warn")).toBe(true);
    expect(diags.some((d) => d.errorCode === "SC4222" && d.severity === "warn")).toBe(true);

    const unregisteredDiags = await lintSliceHygiene({
      graph: {
        externalTokens: [],
        modules: [{
          name: "orders",
          className: "OrdersModule",
          file: "features/orders/orders.module.ts",
          line: 1,
          imports: [],
          exports: [],
          providers: [],
          controllers: [],
          queries: [],
          commands: [],
        }],
      },
      sourceFiles: [
        {
          file: "features/orders/orphan.commands.ts",
          content: `
function Command(_opts: Record<string, unknown>) { return (..._args: unknown[]) => {}; }
@Command({ name: "orders.orphan" })
export class UnregisteredOrphanCommand {
  async run() { return { ok: true }; }
}
@Command({ name: "orders.used" })
export class ReferencedUnregisteredCommand {
  async run() { return { ok: true }; }
}
`,
        },
        {
          file: "features/orders/orders.caller.ts",
          content: `
import { ReferencedUnregisteredCommand } from "./orphan.commands";
export function runIt(cmd: ReferencedUnregisteredCommand) { return cmd; }
`,
        },
      ],
      options: { enabled: true, severity: "warn", maxFileLines: 400, maxMethodLines: 100, detectDeadCommands: true },
    });
    expect(unregisteredDiags.filter((d) => d.errorCode === "SC4222").map((d) => d.message)).toEqual([
      expect.stringContaining("UnregisteredOrphanCommand"),
    ]);
  });

  test("governance ratchet blocks config downgrade (SC4230), tsconfig downgrade (SC4231), edited migration (SC4232), and escape hatches (SC4233)", async () => {
    const unit = checkGovernanceRatchet({
      baseConfigSource: `export default defineSupacloudConfig({
        governance: "standard",
        strict: true,
        databaseGovernance: { mode: "check", ownership: "enforce" },
        architectureRules: [{ id: "r1", kind: "forbid-controller-write-sql" }],
        defaultAspects: { route: [{ name: "otel", from: "./src/aspects/otel.ts" }] },
      });`,
      currentConfigSource: `export default defineSupacloudConfig({
        governance: "starter",
        strict: false,
        databaseGovernance: { mode: "off", ownership: "assist" },
        architectureRules: [],
      });`,
      baseTsconfigSource: JSON.stringify({ compilerOptions: { strict: true, noUncheckedIndexedAccess: true } }),
      currentTsconfigSource: JSON.stringify({ compilerOptions: { strict: false, noUncheckedIndexedAccess: false } }),
      changedFiles: ["supabase/migrations/20260101000000_init.sql"],
      diffAddedLinesByFile: {
        "src/features/orders/orders.module.ts": ["// @ts-ignore quick bypass"],
      },
    });
    expect(unit.ok).toBe(false);
    const codes = new Set(unit.diagnostics.map((d) => d.errorCode));
    expect(codes.has("SC4230")).toBe(true);
    expect(codes.has("SC4231")).toBe(true);
    expect(codes.has("SC4232")).toBe(true);
    expect(codes.has("SC4233")).toBe(true);

    // Git integration check: adding a new forward migration passes, modifying an existing one fails
    const gitRoot = await makeTempDir("ratchet-git-");
    await mkdir(join(gitRoot, "supabase", "migrations"), { recursive: true });
    await writeFile(join(gitRoot, "supacloud.config.ts"), 'export default { governance: "standard", strict: true };\n');
    await writeFile(join(gitRoot, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
    await writeFile(join(gitRoot, "supabase/migrations/20260101_init.sql"), "CREATE TABLE t(id text);\n");

    const runGit = (args: string[]) => Bun.spawnSync(["git", "-C", gitRoot, ...args], { stdout: "pipe", stderr: "pipe" });
    expect(runGit(["init"]).exitCode).toBe(0);
    expect(runGit(["config", "user.email", "ci@supacloud.test"]).exitCode).toBe(0);
    expect(runGit(["config", "user.name", "CI"]).exitCode).toBe(0);
    expect(runGit(["add", "."]).exitCode).toBe(0);
    expect(runGit(["commit", "-m", "init"]).exitCode).toBe(0);

    // Adding a brand-new forward migration must pass
    await writeFile(join(gitRoot, "supabase/migrations/20260102_add_col.sql"), "ALTER TABLE t ADD COLUMN note text;\n");
    const clean = await runGitGovernanceRatchet(gitRoot);
    expect(clean.ok).toBe(true);

    // Modifying the historical tracked migration must fail SC4232
    await writeFile(join(gitRoot, "supabase/migrations/20260101_init.sql"), "CREATE TABLE t(id int);\n");
    const dirty = await runGitGovernanceRatchet(gitRoot);
    expect(dirty.ok).toBe(false);
    expect(dirty.diagnostics.some((d) => d.errorCode === "SC4232")).toBe(true);
  });

  test("static defaultAspects weave outermost into generated application.ts, honor skipAspects, reject blank reason (SC4031), and surface in ContextPack", async () => {
    const root = await makeTempDir("default-aspects-");
    await writeFixtureProject(root, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/runtime.ts": RUNTIME_SOURCE + SIMPLE_CONTRACT_HELPERS,
      "src/aspects/trace.ts": `
export const traceLog: string[] = [];
export async function defaultTraceAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  traceLog.push("default:" + ctx.kind + ":" + ctx.name);
  return await next();
}
export async function customRouteAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  traceLog.push("custom:" + ctx.name);
  return await next();
}
`,
      "src/features/ping/ping.module.ts": `
import { Controller, Get, Module, Type } from "../../runtime";
import { customRouteAspect } from "../../aspects/trace";

const PingOk = Type.Object({ ok: Type.Boolean() });
export { PingOk };

@Controller("/ping")
export class PingController {
  @Get("/", {
    responses: { 200: PingOk },
    effect: false,
    aspects: [customRouteAspect],
  })
  async ping() {
    return { ok: true };
  }

  @Get("/health", {
    responses: { 200: PingOk },
    effect: false,
    skipAspects: [{ name: "defaultTraceAspect", reason: "liveness probe" }],
  })
  async health() {
    return { ok: true };
  }
}

@Module({
  name: "ping",
  tags: ["type:feature"],
  controllers: [PingController],
})
export class PingModule {}
`,
      "src/app.module.ts": `
import { Module } from "./runtime";
import { PingModule } from "./features/ping/ping.module";

@Module({
  name: "app",
  tags: ["type:app"],
  imports: [PingModule],
})
export class AppModule {}
`,
    });

    const cfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
        defaultAspects: {
          route: [{ name: "defaultTraceAspect", from: "./src/aspects/trace.ts" }],
        },
        architectureRules: [
          { id: "no-controller-write-sql", kind: "forbid-controller-write-sql", severity: "error" },
          { id: "no-shared-business-io", kind: "forbid-shared-business-io", severity: "error" },
          { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
          {
            id: "no-unowned-src-files",
            kind: "forbid-unowned-src-files",
            allowPaths: ["app.module.ts", "runtime.ts", "aspects/"],
            severity: "error",
          },
        ],
      }),
      root,
    );

    const compiled = await compileProject(cfg);
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(compiled.written.some((p) => p.endsWith("application.ts"))).toBe(true);

    // Execution plans show defaultTraceAspect outermost on GET /ping, skipped on GET /ping/health
    const plans = createExecutionPlans(compiled.graph);
    const pingPlan = plans.find((p) => p.kind === "route" && p.name === "GET /ping");
    const healthPlan = plans.find((p) => p.kind === "route" && p.name === "GET /ping/health");
    expect(pingPlan?.stages).toEqual([
      "route.aspect[0]:defaultTraceAspect",
      "route.aspect[1]:customRouteAspect",
      "handler",
    ]);
    expect(pingPlan?.aspectProvenance).toEqual([
      { name: "defaultTraceAspect", binding: "default", declaredBy: "defaultAspects", boundary: "route" },
      { name: "customRouteAspect", binding: "explicit", declaredBy: "route", boundary: "route" },
    ]);
    expect(healthPlan?.stages).toEqual(["handler"]);
    expect(healthPlan?.aspectProvenance).toBeUndefined();
    const compiledPingRoute = compiled.graph.modules
      .find((module) => module.name === "ping")?.controllers[0]?.routes.find((route) => route.path === "/");
    expect(compiledPingRoute?.aspects?.[0]).toMatchObject({
      name: "defaultTraceAspect",
      binding: "default",
      declaredBy: "defaultAspects",
    });

    // ContextPack carries effective defaultAspects and skippedAspects audit trail
    const pack = createContextPack(compiled.graph, "ping", undefined, {
      profile: cfg.governance,
      moduleBoundaryPreset: cfg.moduleBoundaryPreset,
      defaultAspects: cfg.defaultAspects,
      architectureRules: cfg.architectureRules,
      hygiene: cfg.hygiene,
    });
    expect(pack.governance).toMatchObject({
      profile: "starter",
      effectiveDefaultAspects: { route: ["defaultTraceAspect"], command: [], job: [] },
      skippedAspects: [{ kind: "route", operation: "GET /ping/health", aspect: "defaultTraceAspect", reason: "liveness probe" }],
    });

    // Actually execute generated application.ts route aspectPipelines to prove zero-proxy static weaving works
    const generatedMod = await import(pathToFileURL(join(root, "generated/application.ts")).href) as {
      createCompiledModules: () => Array<{
        name: string;
        controllers: Array<{
          routes: Array<{
            path: string;
            aspectPipeline?: (ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
          }>;
        }>;
      }>;
    };
    const traceMod = await import(pathToFileURL(join(root, "src/aspects/trace.ts")).href) as { traceLog: string[] };
    traceMod.traceLog.length = 0;
    const pingCompiled = generatedMod.createCompiledModules().find((m) => m.name === "ping");
    const pingRoute = pingCompiled?.controllers[0]?.routes.find((r) => r.path === "/");
    const healthRoute = pingCompiled?.controllers[0]?.routes.find((r) => r.path === "/health");
    expect(pingRoute?.aspectPipeline).toBeFunction();
    expect(healthRoute?.aspectPipeline).toBeUndefined();
    await pingRoute!.aspectPipeline!({ kind: "route", name: "GET /ping", input: {} }, async () => ({ ok: true }));
    expect(traceMod.traceLog).toEqual(["default:route:GET /ping", "custom:GET /ping"]);

    // Blank skip reason is rejected with SC4031
    await writeFile(
      join(root, "src/features/ping/ping.module.ts"),
      `
import { Controller, Get, Module, Type } from "../../runtime";
const PingOk = Type.Object({ ok: Type.Boolean() });
export { PingOk };
@Controller("/ping")
export class PingController {
  @Get("/health", {
    responses: { 200: PingOk },
    effect: false,
    skipAspects: [{ name: "defaultTraceAspect", reason: "   " }],
  })
  async health() { return { ok: true }; }
}
@Module({ name: "ping", tags: ["type:feature"], controllers: [PingController] })
export class PingModule {}
`,
    );
    const badSkip = await compileProject(cfg);
    expect(badSkip.diagnostics.some((d) => d.errorCode === "SC4031" && d.severity === "error")).toBe(true);
    expect(badSkip.written).toEqual([]);
  });

  test("SC4207 forbids cross-feature table writes while allowing own writes and tx-command modules", () => {
    const graph = {
      externalTokens: [],
      modules: [
        {
          name: "orders",
          className: "OrdersModule",
          file: "features/orders/orders.module.ts",
          line: 1,
          tags: ["type:feature"],
          imports: [],
          exports: [],
          providers: [],
          controllers: [],
          queries: [],
          commands: [],
        },
        {
          name: "invoices",
          className: "InvoicesModule",
          file: "features/invoices/invoices.module.ts",
          line: 1,
          tags: ["type:feature"],
          imports: [],
          exports: [],
          providers: [],
          controllers: [],
          queries: [],
          commands: [],
        },
        {
          name: "checkout",
          className: "CheckoutModule",
          file: "features/checkout/checkout.module.ts",
          line: 1,
          tags: ["type:feature", "type:tx-command"],
          imports: [],
          exports: [],
          providers: [],
          controllers: [],
          queries: [],
          commands: [],
        },
      ],
    };

    const diags = lintArchitectureRules({
      graph,
      rules: [{ id: "no-cross-table-write", kind: "forbid-cross-feature-table-write", severity: "error" }],
      sourceFiles: [
        {
          file: "features/orders/orders.commands.ts",
          content: `await ctx.db.order.updateMany({ where: { id: "1" }, data: { status: "approved" } });`,
        },
        {
          file: "features/invoices/invoices.commands.ts",
          content: `await ctx.db.order.updateMany({ where: { id: "1" }, data: { status: "paid" } });`,
        },
        {
          file: "features/checkout/checkout.commands.ts",
          content: `await tx.order.updateMany({ where: { id: "1" }, data: { status: "paid" } });`,
        },
      ],
    });

    expect(diags).toHaveLength(1);
    expect(diags[0]?.errorCode).toBe("SC4207");
    expect(diags[0]?.file).toBe("features/invoices/invoices.commands.ts");
  });

  test("inspectApplicationAspects, formatAspectInspectionText, and formatGovernancePrSummaryMarkdown report woven/skipped aspects", () => {
    const graph = {
      externalTokens: [],
      modules: [
        {
          name: "ping",
          className: "PingModule",
          file: "features/ping/ping.module.ts",
          line: 1,
          imports: [],
          exports: [],
          providers: [],
          controllers: [
            {
              className: "PingController",
              path: "/ping",
              file: "features/ping/ping.module.ts",
              importPath: "./features/ping/ping.module",
              line: 3,
              scope: "request" as const,
              deps: [],
              routes: [
                {
                  method: "GET" as const,
                  path: "/",
                  handler: "ping",
                  line: 5,
                  aspects: [{ name: "defaultTimingAspect", expression: "defaultTimingAspect", kind: "route" as const }],
                },
                {
                  method: "GET" as const,
                  path: "/health",
                  handler: "health",
                  line: 10,
                  aspects: [],
                  skipAspects: [{ name: "defaultTimingAspect", reason: "liveness probe" }],
                },
              ],
            },
          ],
          queries: [],
          commands: [],
        },
      ],
    };

    const report = inspectApplicationAspects(graph, {
      profile: "standard",
      defaultAspects: {
        route: [{ name: "defaultTimingAspect", from: "@supacloud/app/aspects" }],
      },
    });
    expect(report.totalSkippedCount).toBe(1);
    expect(report.operations).toHaveLength(2);
    expect(report.operations[0]?.defaultAspects).toEqual(["defaultTimingAspect"]);
    expect(report.operations[1]?.skippedAspects).toEqual([{ name: "defaultTimingAspect", reason: "liveness probe" }]);

    const text = formatAspectInspectionText(report);
    expect(text).toContain("GET /ping");
    expect(text).toContain("liveness probe");

    const md = formatGovernancePrSummaryMarkdown({
      ok: true,
      profile: "standard",
      changedFiles: ["src/features/ping/ping.module.ts"],
      affectedModules: ["ping"],
      diagnostics: [],
      ratchetOk: true,
      aspectReport: report,
    });
    expect(md).toContain("SupaCloud Governance Scorecard (PASS)");
    expect(md).toContain("Audited Aspect Skips**: 1");
    expect(md).toContain("liveness probe");
  });

  test("SC4222 attaches remove_unused_command fix preview and removes dead @Command cleanly", async () => {
    const root = await makeTempDir("dead-cmd-fix-");
    await writeFixtureProject(root, {
      "src/features/orders/orphan.commands.ts": `function Command(_opts: Record<string, unknown>) { return (..._args: unknown[]) => {}; }

@Command({ name: "orders.orphan" })
export class UnregisteredDeadCommand {
  async run() { return { ok: true }; }
}

export const ORDERS_OK = true;
`,
    });

    const sourceContent = await Bun.file(join(root, "src/features/orders/orphan.commands.ts")).text();
    const diags = await lintSliceHygiene({
      graph: { externalTokens: [], modules: [] },
      sourceFiles: [{ file: "src/features/orders/orphan.commands.ts", content: sourceContent }],
      options: { enabled: true, severity: "warn", detectDeadCommands: true },
    });
    const deadDiag = diags.find((d) => d.errorCode === "SC4222");
    expect(deadDiag?.fix).toEqual({
      type: "remove_unused_command",
      targetFile: "src/features/orders/orphan.commands.ts",
      command: "UnregisteredDeadCommand",
    });

    const plan = createDiagnosticRepairPlan(diags);
    expect(plan[0]?.readiness).toBe("preview");

    const applied = await applyDiagnosticFix(deadDiag!.fix!, { rootDir: root, dryRun: false });
    expect(applied.changed).toBe(true);
    expect(applied.content).not.toContain("UnregisteredDeadCommand");
    expect(applied.content).toContain("export const ORDERS_OK = true;");
  });

  test("Autofix-First attaches preview fixes and clears SC4205, SC4032, SC4206 (.ts and .svelte), and SC4233", async () => {
    const root = await makeTempDir("autofix-first-");
    await writeFixtureProject(root, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/runtime.ts": RUNTIME_SOURCE + SIMPLE_CONTRACT_HELPERS,
      "src/aspects/trace.ts": `export async function traceAspect(_ctx: unknown, next: () => unknown | Promise<unknown>) { return await next(); }\n`,
      "src/features/notes/notes.module.ts": `
import { Module } from "../../runtime";
@Module({ name: "notes", tags: ["type:feature"] })
export class NotesModule {}
`,
      "src/features/ping/ping.module.ts": `
import { Controller, Get, Module, Type } from "../../runtime";
const Ok = Type.Object({ ok: Type.Boolean() });
export { Ok };
@Controller("/ping")
export class PingController {
  @Get("/health", {
    responses: { 200: Ok },
    effect: false,
    skipAspects: [
      { name: "obsoleteAspect", reason: "stale skip entry" },
      { name: "traceAspect", reason: "keep valid skip" },
    ],
  })
  async health() { return { ok: true }; }
}
@Module({ name: "ping", tags: ["type:feature"], controllers: [PingController] })
export class PingModule {}
`,
      "src/app.module.ts": `
import { Module } from "./runtime";
import { PingModule } from "./features/ping/ping.module";
@Module({
  name: "app",
  tags: ["type:app"],
  imports: [PingModule],
})
export class AppModule {}
`,
      "web/src/client.ts": `export const k = process.env["SUPABASE_SERVICE_ROLE_KEY"];\n`,
      "web/src/Panel.svelte": `<script lang="ts">\nconst k = import.meta.env.SUPABASE_SERVICE_ROLE_KEY;\n</script>\n<div>{k}</div>\n`,
    });

    const cfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "standard",
        root: "src",
        outDir: "generated",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
        defaultAspects: {
          route: [{ name: "traceAspect", from: "./src/aspects/trace.ts" }],
        },
        architectureRules: [
          { id: "no-unowned-src-files", kind: "forbid-unowned-src-files", allowPaths: ["app.module.ts", "runtime.ts", "aspects/"], severity: "error" },
          { id: "no-client-write-bypass", kind: "forbid-client-write-bypass", severity: "error" },
        ],
      }),
      root,
    );

    const initial = await checkProject(cfg);
    const sc1005 = initial.diagnostics.find((d) => d.errorCode === "SC1005");
    const sc4032 = initial.diagnostics.find((d) => d.errorCode === "SC4032");
    const sc4206Ts = initial.diagnostics.find((d) => d.errorCode === "SC4206" && d.file?.endsWith("client.ts"));
    const sc4206Svelte = initial.diagnostics.find((d) => d.errorCode === "SC4206" && d.file?.endsWith("Panel.svelte"));

    expect(sc1005?.fix?.type).toBe("add_module_import");
    expect(sc4032?.fix?.type).toBe("remove_obsolete_skip_aspect");
    expect(sc4206Ts?.fix?.type).toBe("replace_client_service_role_env");
    expect(sc4206Svelte?.fix?.type).toBe("replace_client_service_role_env");

    // Also verify SC4205 attaches add_module_import when an @Module file isn't in graph.modules yet
    const sc4205Direct = lintArchitectureRules({
      graph: {
        externalTokens: [],
        modules: initial.graph.modules.filter((m) => m.name !== "notes"),
      },
      rules: [{ id: "no-unowned", kind: "forbid-unowned-src-files", allowPaths: ["app.module.ts", "runtime.ts", "aspects/"], severity: "error" }],
      sourceFiles: [
        {
          file: "features/notes/notes.module.ts",
          content: await Bun.file(join(root, "src/features/notes/notes.module.ts")).text(),
        },
      ],
    });
    expect(sc4205Direct.find((d) => d.errorCode === "SC4205")?.fix?.type).toBe("add_module_import");

    expect(createDiagnosticRepairPlan([sc1005!, sc4032!, sc4206Ts!, sc4206Svelte!]).every((r) => r.readiness === "preview")).toBe(true);

    // Note: sc1005 targetFile is relative to srcDir (`cfg.rootDir`); sc4206 client files live under project root (`root`).
    await applyDiagnosticFix(sc1005!.fix!, { rootDir: cfg.rootDir, dryRun: false });
    await applyDiagnosticFix(sc4032!.fix!, { rootDir: cfg.rootDir, dryRun: false });
    await applyDiagnosticFix(sc4206Ts!.fix!, { rootDir: root, dryRun: false });
    await applyDiagnosticFix(sc4206Svelte!.fix!, { rootDir: root, dryRun: false });

    const pingAfter = await Bun.file(join(root, "src/features/ping/ping.module.ts")).text();
    expect(pingAfter).not.toContain("obsoleteAspect");
    expect(pingAfter).toContain("traceAspect");

    const recheck = await checkProject(cfg);
    expect(recheck.diagnostics.some((d) => ["SC1005", "SC4205", "SC4032", "SC4206"].includes(d.errorCode ?? ""))).toBe(false);

    // Verify SC4233 ratchet fix strips added @ts-ignore comment cleanly
    const escapeFile = join(root, "src/features/notes/escaped.ts");
    await writeFile(escapeFile, `// @ts-ignore quick bypass\nexport const noteOk = true;\n`, "utf8");
    const ratchetRes = checkGovernanceRatchet({
      diffAddedLinesByFile: {
        "src/features/notes/escaped.ts": ["// @ts-ignore quick bypass"],
      },
    });
    const sc4233 = ratchetRes.diagnostics.find((d) => d.errorCode === "SC4233");
    expect(sc4233?.fix?.type).toBe("remove_escape_hatch_comment");
    const fixedEscape = await applyDiagnosticFix(sc4233!.fix!, { rootDir: root, dryRun: false });
    expect(fixedEscape.changed).toBe(true);
    expect(fixedEscape.content).not.toContain("@ts-ignore");
    expect(fixedEscape.content).toContain("export const noteOk = true;");
  });

  test("SC4208 blocks cross-feature deep imports while allowing contracts, module imports, import type, and tx-command", () => {
    const graph: ApplicationGraph = {
      modules: [
        {
          name: "orders",
          className: "OrdersModule",
          tags: ["type:feature"],
          file: "features/orders/orders.module.ts",
          line: 1,
          imports: [],
          providers: [],
          controllers: [],
          commands: [],
          queries: [],
          exports: [],
        },
        {
          name: "invoices",
          className: "InvoicesModule",
          tags: ["type:feature"],
          file: "features/invoices/invoices.module.ts",
          line: 1,
          imports: ["orders"],
          providers: [],
          controllers: [],
          commands: [],
          queries: [],
          exports: [],
        },
        {
          name: "checkout",
          className: "CheckoutModule",
          tags: ["type:tx-command"],
          file: "features/checkout/checkout.module.ts",
          line: 1,
          imports: ["orders", "invoices"],
          providers: [],
          controllers: [],
          commands: [],
          queries: [],
          exports: [],
        },
      ],
      externalTokens: [],
    };
    const diags = lintArchitectureRules({
      graph,
      rules: [{ id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "error" }],
      sourceFiles: [
        {
          file: "features/invoices/invoices.service.ts",
          content: [
            `import { OrdersModule } from "../orders/orders.module";`,
            `import { OrderBody } from "../orders/orders.contracts";`,
            `import type { OrderInternalType } from "../orders/orders.service";`,
            `import { DB_CLIENT } from "../shared/tokens";`,
            `import { computeInternalTotal } from "../orders/orders.service";`,
            `export { OrdersModule, OrderBody, DB_CLIENT, computeInternalTotal };`,
            `export type { OrderInternalType };`,
          ].join("\n"),
        },
        {
          file: "features/checkout/checkout.commands.ts",
          content: `import { computeInternalTotal } from "../orders/orders.service";\nexport { computeInternalTotal };`,
        },
      ],
    });
    expect(diags.filter((d) => d.errorCode === "SC4208")).toHaveLength(1);
    expect(diags[0]?.file).toBe("features/invoices/invoices.service.ts");
    expect(diags[0]?.message).toContain("../orders/orders.service");
  });

  test("SC4209 flags unguarded mutation routes without @Command while allowing @Command, @Get, and auth/webhooks", () => {
    const graph: ApplicationGraph = {
      modules: [
        {
          name: "orders",
          className: "OrdersModule",
          file: "features/orders/orders.module.ts",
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
              scope: "request",
              deps: [],
              file: "features/orders/orders.controller.ts",
              importPath: "./features/orders/orders.controller",
              routes: [
                { method: "GET", path: "/", handler: "list", effectMode: "simple" },
                { method: "POST", path: "/", handler: "create", command: "CreateOrderCommand" },
                { method: "PATCH", path: "/governed", handler: "governed", permission: "orders:write", idempotency: "required" },
                { method: "POST", path: "/unsafe-override", handler: "unsafeOverride" },
                { method: "DELETE", path: "/:id", handler: "remove" },
                { method: "POST", path: "/webhook/stripe", handler: "stripeWebhook" },
              ],
            },
          ],
        },
      ],
      externalTokens: [],
    };
    const diags = lintArchitectureRules({
      graph,
      rules: [{ id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "error" }],
      sourceFiles: [
        {
          file: "features/orders/orders.controller.ts",
          content: `@Post("/unsafe-override")\nunsafeOverride() {}\n@Delete("/:id")\nremove() {}`,
        },
      ],
    });
    const sc4209 = diags.filter((d) => d.errorCode === "SC4209");
    expect(sc4209).toHaveLength(2);
    expect(sc4209.map((d) => d.message).join("\n")).toContain("POST /orders/unsafe-override");
    expect(sc4209.map((d) => d.message).join("\n")).toContain("DELETE /orders/:id");
  });

  test("assessGovernanceUpgrade simulates graduation, detects compact slices, blocks downgrades (SC4230), and enriches PR scorecard", async () => {
    const root = await makeTempDir("upgrade-precheck-");
    await writeFixtureProject(root, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/shared/runtime.ts": RUNTIME_SOURCE + SIMPLE_CONTRACT_HELPERS + `\nexport type Effect<A, E, R> = { readonly _effect: A; readonly _error?: E; readonly _requirements?: R };\n`,
      "src/features/notes/notes.feature.ts": `import { Controller, Get, Module, Post, type Effect } from "../../shared/runtime";
const NoteOk = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } as const;
@Controller("/notes")
export class NotesController {
  @Get("/", { responses: { 200: NoteOk }, effect: false })
  async list() { return { ok: true }; }
  @Post("/raw", { responses: { 200: NoteOk }, effect: { required: true, dependencies: [], errors: [], retry: "none" } })
  rawCreate(): Effect<{ ok: boolean }, never, never> { return { _effect: { ok: true } }; }
}
@Module({ name: "notes", tags: ["type:feature"], controllers: [NotesController] })
export class NotesModule {}
`,
      "src/app.module.ts": `import { Module } from "./shared/runtime";
import { NotesModule } from "./features/notes/notes.feature";
@Module({ name: "app", tags: ["type:app"], imports: [NotesModule] })
export class AppModule {}
`,
    });

    const { assessGovernanceUpgrade, formatGovernancePrSummaryMarkdown, inspectApplicationAspects } = await import("./index");
    const stdAssess = await assessGovernanceUpgrade({
      projectDir: root,
      config: { governance: "starter", strict: false, typeSafety: { exclude: ["shared/runtime.ts"] } },
      targetGovernance: "standard",
    });
    expect(stdAssess.isDowngrade).toBe(false);
    expect(stdAssess.compactSliceTargets).toEqual(["notes"]);
    expect(stdAssess.blockers).toEqual([]);
    expect(stdAssess.ready).toBe(true);

    const entAssess = await assessGovernanceUpgrade({
      projectDir: root,
      config: { governance: "starter", strict: false, typeSafety: { exclude: ["shared/runtime.ts"] } },
      targetGovernance: "enterprise",
    });
    expect(entAssess.ready).toBe(false);
    expect(entAssess.blockers.some((d) => d.code === "database-source-contract")).toBe(true);

    const entRulesAssess = await assessGovernanceUpgrade({
      projectDir: root,
      config: {
        governance: "starter",
        strict: false,
        databaseGovernance: { mode: "off" },
        typeSafety: { exclude: ["shared/runtime.ts"] },
      },
      targetGovernance: "enterprise",
    });
    expect(entRulesAssess.ready).toBe(false);
    expect(entRulesAssess.blockers.some((d) => d.errorCode === "SC4209")).toBe(true);

    const downgradeAssess = await assessGovernanceUpgrade({
      projectDir: root,
      config: { governance: "standard" },
      targetGovernance: "starter",
    });
    expect(downgradeAssess.ready).toBe(false);
    expect(downgradeAssess.isDowngrade).toBe(true);
    expect(downgradeAssess.blockers[0]?.errorCode).toBe("SC4230");

    const md = formatGovernancePrSummaryMarkdown({
      ok: true,
      profile: "standard",
      changedFiles: ["src/features/notes/notes.feature.ts"],
      affectedModules: ["notes"],
      diagnostics: [{ severity: "warn", code: "arch-rule-no-unguarded-mutation-route", errorCode: "SC4209", message: "sample" }],
      ratchetOk: true,
      aspectReport: inspectApplicationAspects({ modules: [], externalTokens: [] }),
    });
    expect(md).toContain("Static AOP Coverage");
    expect(md).toContain("Anti-Spaghetti Breakdown");
  });

  test("SC4214 and SC4215 audit client-to-ZModel RLS gaps, governed table writes, and sensitive wildcard selects with autofix (.ts and .svelte)", async () => {
    const { lintClientDataQueries } = await import("./index");
    const zmodelText = `
model User {
  id String @id
  email String
  passwordHash String @map("password_hash") @password
  @@map("users")
  @@allow("read", auth() != null && id == auth().id)
}

model SecretNote {
  id String @id
  body String
  @@map("secret_notes")
}

model Order {
  id String @id
  title String
  @@map("orders")
  @@allow("read", auth() != null)
}
`;
    const root = await makeTempDir("client-query-lint-");
    await writeFixtureProject(root, {
      "web/src/users-panel.ts": `interface QueryBuilder {
  select: (cols?: string) => Promise<unknown>;
  insert: (row: Record<string, unknown>) => Promise<unknown>;
}
interface DbClient { from: (t: string) => QueryBuilder; }
export async function loadUsers(db: DbClient) {
  return db.from("users").select("*");
}
export async function loadSecrets(db: DbClient) {
  return db.from("secret_notes").select("id, body");
}
export async function writeOrderDirect(db: DbClient) {
  return db.from("orders").insert({ id: "o1", title: "bypass" });
}
`,
      "web/src/UsersWidget.svelte": `<script lang="ts">
  export let supabase: { from: (t: string) => { select: (cols?: string) => Promise<unknown> } };
  const load = () => supabase.from('users').select('*');
</script>
`,
      "web/src/explicit-leak.ts": `interface QueryBuilder { select: (cols?: string) => Promise<unknown>; }
export async function leakHash(db: { from: (t: string) => QueryBuilder }) {
  return db.from("users").select("id, password_hash");
}
export async function safeOrders(db: { from: (t: string) => QueryBuilder }) {
  return db.from("orders").select("id, title");
}
`,
    });

    const diags = lintClientDataQueries({
      clientFiles: [
        { file: "web/src/users-panel.ts", content: await Bun.file(join(root, "web/src/users-panel.ts")).text() },
        { file: "web/src/UsersWidget.svelte", content: await Bun.file(join(root, "web/src/UsersWidget.svelte")).text() },
        { file: "web/src/explicit-leak.ts", content: await Bun.file(join(root, "web/src/explicit-leak.ts")).text() },
      ],
      zmodelText,
      governedTables: ["orders"],
      governance: "standard",
    });

    expect(diags.some((d) => d.errorCode === "SC4214" && d.file === "web/src/users-panel.ts" && d.message.includes("secret_notes"))).toBe(true);
    expect(diags.some((d) => d.errorCode === "SC4214" && d.file === "web/src/users-panel.ts" && d.message.includes("orders"))).toBe(true);
    expect(diags.some((d) => d.errorCode === "SC4215" && d.file === "web/src/explicit-leak.ts" && d.severity === "error" && d.message.includes("password_hash"))).toBe(true);
    expect(diags.some((d) => d.message.includes("safeOrders"))).toBe(false);

    const wildcardTs = diags.find((d) => d.errorCode === "SC4215" && d.file === "web/src/users-panel.ts");
    const wildcardSvelte = diags.find((d) => d.errorCode === "SC4215" && d.file === "web/src/UsersWidget.svelte");
    expect(wildcardTs?.fix?.type).toBe("narrow_client_select_columns");
    expect(wildcardSvelte?.fix?.type).toBe("narrow_client_select_columns");

    const tsFixed = await applyDiagnosticFix(wildcardTs!.fix!, { rootDir: root, dryRun: false });
    const svelteFixed = await applyDiagnosticFix(wildcardSvelte!.fix!, { rootDir: root, dryRun: false });
    expect(tsFixed.changed).toBe(true);
    expect(tsFixed.content).toContain('.select("id, email")');
    expect(svelteFixed.changed).toBe(true);
    expect(svelteFixed.content).toContain('.select("id, email")');
  });

  test("governance ratchet parses JSONC tsconfig with @/* and src/**/*.ts path globs and counts test assertions via AST without string/comment false positives", () => {
    const baseTsconfig = `{
      // Strict compiler baseline with glob path mappings
      "compilerOptions": {
        "strict": true,
        "noUncheckedIndexedAccess": true,
        "paths": {
          "@/*": ["./src/**/*.ts"],
        },
      },
    }`;
    const weakenedTsconfig = `{
      // Attempting to weaken strict while keeping @/* and ./src/**/*.ts globs
      "compilerOptions": {
        "strict": false,
        "noUncheckedIndexedAccess": true,
        "paths": {
          "@/*": ["./src/**/*.ts"],
        },
      },
    }`;

    const res = checkGovernanceRatchet({
      baseTsconfigSource: baseTsconfig,
      currentTsconfigSource: weakenedTsconfig,
      changedFiles: ["src/features/orders/orders.service.ts", "src/features/orders/orders.test.ts"],
      baseTestSourcesByFile: {
        "src/features/orders/orders.test.ts": [
          'test("orders", () => {',
          "  expect(1).toBe(1);",
          "  expect(2).toBe(2);",
          "});",
        ].join("\n"),
      },
      currentTestSourcesByFile: {
        "src/features/orders/orders.test.ts": [
          'test("orders", () => {',
          "  // expect(2).toBe(2); commented out assertion cannot mask deletion",
          '  const fake = "expect(999) and test.skip(fake)";',
          "  expect(fake.length).toBeGreaterThan(0);",
          "});",
        ].join("\n"),
      },
    });

    expect(res.ok).toBe(false);
    expect(res.diagnostics.some((d) => d.errorCode === "SC4231" && d.message.includes("compilerOptions.strict"))).toBe(true);
    // Commented-out `expect(2)` and string `"expect(999)"` do not count as real assertions (2 -> 1 triggers SC4236),
    // and `"test.skip(fake)"` inside a string literal does NOT false-positive a `.skip` diagnostic!
    const sc4236 = res.diagnostics.filter((d) => d.errorCode === "SC4236");
    expect(sc4236).toHaveLength(1);
    expect(sc4236[0]?.message).toContain("net reduction in test assertions (2 -> 1)");
  });
});
