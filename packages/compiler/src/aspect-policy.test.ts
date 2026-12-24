import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createApplicationDevelopmentContext,
  parseApplicationDevelopmentContext,
} from "./application-development";
import { checkProject, compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig, loadSupacloudConfig, type SupaCloudConfig } from "./config";
import { serializedExecutionSnapshot } from "./execution-snapshot";
import { applyDiagnosticFix } from "./fixes";
import { writeFixtureProject } from "./fixtures/helpers";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "./fixtures/runtime-source";
import { createIncrementalCompiler } from "./incremental";
import {
  createExecutionPlans,
  formatAspectInspectionText,
  inspectApplicationAspects,
} from "./inspect";
import { renderExpandedStaticPipeline } from "./lsp";
import { createDiagnosticRepairPlan } from "./repair-plan";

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

const ASPECTS_FIXTURE_SOURCE = `
export const callLog: string[] = [];

export async function defaultRouteAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("default-route:" + ctx.name);
  return await next();
}

export async function defaultCommandAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("default-cmd:" + ctx.name);
  return await next();
}

export async function defaultJobAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("default-job:" + ctx.name);
  return await next();
}

export async function globalRoutePolicyAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("policy-global-route:" + ctx.name);
  return await next();
}

export async function pciTagPolicyAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("policy-pci-tag:" + ctx.name);
  return await next();
}

export async function ordersModuleRouteAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("policy-orders-mod:" + ctx.name);
  return await next();
}

export async function postOrdersOpAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("policy-post-orders-op:" + ctx.name);
  return await next();
}

export async function captureCommandPolicyAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("policy-cmd-capture:" + ctx.name);
  return await next();
}

export async function syncJobPolicyAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("policy-job-sync:" + ctx.name);
  return await next();
}

export async function explicitRouteAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("explicit-route:" + ctx.name);
  return await next();
}

export async function explicitCommandAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("explicit-cmd:" + ctx.name);
  return await next();
}

export async function explicitJobAspect(ctx: { kind: string; name: string }, next: () => Promise<unknown>) {
  callLog.push("explicit-job:" + ctx.name);
  return await next();
}

async function unexportedInternalAspect(_ctx: unknown, next: () => Promise<unknown>) {
  return await next();
}
void unexportedInternalAspect;
`;

async function writeMultiModuleFixture(root: string): Promise<void> {
  await writeFixtureProject(root, {
    "tsconfig.json": FIXTURE_TSCONFIG,
    "src/runtime.ts": RUNTIME_SOURCE + SIMPLE_CONTRACT_HELPERS + `
export type Effect<A, E, R> = { readonly _effect: A; readonly _error?: E; readonly _requirements?: R };
export function Job(_options?: Record<string, unknown>) {
  return (_target: unknown) => {};
}
`,
    "src/aspects/policies.ts": ASPECTS_FIXTURE_SOURCE,
    "src/features/orders/orders.module.ts": `
import { Body, Command, Controller, Get, Injectable, Job, Module, Post, Type, type Effect } from "../../runtime";
import {
  explicitCommandAspect,
  explicitJobAspect,
  explicitRouteAspect,
  globalRoutePolicyAspect,
} from "../../aspects/policies";

const OrderInput = Type.Object({ title: Type.String() });
const OrderOk = Type.Object({ ok: Type.Boolean() });
export { OrderInput, OrderOk };

@Injectable()
@Command({
  name: "orders.capture",
  permission: "orders:capture",
  transaction: "required",
  idempotency: "required",
  audit: "orders.captured",
  aspects: [explicitCommandAspect],
})
export class CaptureOrderCommand {
  async execute() {
    return { ok: true };
  }
}

@Injectable({ scope: "job" })
@Job({
  name: "orders.sync",
  mode: "task",
  aspects: [explicitJobAspect],
})
export class SyncOrdersJob {
  async run() {
    return { ok: true };
  }
}

@Controller("/orders")
export class OrdersController {
  @Post("/", {
    body: OrderInput,
    responses: { 200: OrderOk },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
    permission: "orders:write",
    idempotency: "required",
    aspects: [explicitRouteAspect],
  })
  create(@Body() _body: { title: string }): Effect<{ ok: boolean }, never, never> {
    return { _effect: { ok: true } };
  }

  @Get("/override", {
    responses: { 200: OrderOk },
    effect: false,
    aspects: [explicitRouteAspect, globalRoutePolicyAspect],
  })
  async overrideOrder() {
    return { ok: true };
  }

  @Get("/probe", {
    responses: { 200: OrderOk },
    effect: false,
    skipAspects: [
      { name: "defaultRouteAspect", reason: "internal probe skips default trace" },
      { name: "globalRoutePolicyAspect", reason: "internal probe skips global policy" },
      { name: "ordersModuleRouteAspect", reason: "internal probe skips module policy" },
      { name: "pciTagPolicyAspect", reason: "internal probe skips pci policy" },
    ],
  })
  async probe() {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  tags: ["type:feature", "scope:commerce", "tier:pci"],
  providers: [CaptureOrderCommand, SyncOrdersJob],
  controllers: [OrdersController],
  commands: [CaptureOrderCommand],
  jobs: [SyncOrdersJob],
})
export class OrdersModule {}
`,
    "src/features/billing/billing.module.ts": `
import { Command, Controller, Get, Injectable, Module, Type } from "../../runtime";

const BillingOk = Type.Object({ ok: Type.Boolean() });
export { BillingOk };

@Injectable()
@Command({
  name: "billing.settle",
  permission: "billing:settle",
  transaction: "required",
  idempotency: "required",
  audit: "billing.settled",
})
export class SettleBillingCommand {
  async execute() {
    return { ok: true };
  }
}

@Controller("/billing")
export class BillingController {
  @Get("/summary", {
    responses: { 200: BillingOk },
    effect: false,
  })
  async summary() {
    return { ok: true };
  }
}

@Module({
  name: "billing",
  tags: ["type:feature", "tier:pci"],
  providers: [SettleBillingCommand],
  controllers: [BillingController],
  commands: [SettleBillingCommand],
})
export class BillingModule {}
`,
    "src/features/public/public.module.ts": `
import { Controller, Get, Module, Type } from "../../runtime";

const PublicOk = Type.Object({ ok: Type.Boolean() });
export { PublicOk };

@Controller("/public")
export class PublicController {
  @Get("/ping", {
    responses: { 200: PublicOk },
    effect: false,
  })
  async ping() {
    return { ok: true };
  }
}

@Module({
  name: "public",
  tags: ["type:feature"],
  controllers: [PublicController],
})
export class PublicModule {}
`,
    "src/app.module.ts": `
import { Module } from "./runtime";
import { BillingModule } from "./features/billing/billing.module";
import { OrdersModule } from "./features/orders/orders.module";
import { PublicModule } from "./features/public/public.module";

@Module({
  name: "app",
  tags: ["type:app"],
  imports: [OrdersModule, BillingModule, PublicModule],
})
export class AppModule {}
`,
  });
}

describe("P1 declarative static aspectPolicies (Aspect Fabrics) & provenance/conflict diagnostics", () => {
  test("weaves default -> policy (declaration order) -> explicit across modules/tags/operations, executes in application.ts, and preserves delivery wire contracts", async () => {
    const root = await makeTempDir("aspect-policy-e2e-");
    await writeMultiModuleFixture(root);

    const supacloudCfg = defineSupacloudConfig({
      governance: "starter",
      root: "src",
      outDir: "generated",
      generateClient: false,
      generateOpenApi: false,
      generatePermissions: false,
      typeSafety: { exclude: ["runtime.ts"] },
      defaultAspects: {
        route: [{ name: "defaultRouteAspect", from: "./src/aspects/policies.ts" }],
        command: [{ name: "defaultCommandAspect", from: "./src/aspects/policies.ts" }],
        job: [{ name: "defaultJobAspect", from: "./src/aspects/policies.ts" }],
      },
      aspectPolicies: [
        {
          id: "global-route-fabric",
          target: "route",
          aspect: { name: "globalRoutePolicyAspect", from: "./src/aspects/policies.ts" },
        },
        {
          id: "pci-tag-routes",
          target: "route",
          aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },
          match: { tags: ["scope:finance", "tier:pci"] },
        },
        {
          id: "orders-module-routes",
          target: "route",
          aspect: { name: "ordersModuleRouteAspect", from: "./src/aspects/policies.ts" },
          match: { modules: ["orders"] },
        },
        {
          id: "orders-post-operation",
          target: "route",
          aspect: { name: "postOrdersOpAspect", from: "./src/aspects/policies.ts" },
          match: {
            modules: ["orders"],
            tags: ["scope:commerce"],
            operations: ["POST /orders"],
          },
        },
        {
          id: "literal-non-wildcard-check",
          target: "route",
          aspect: { name: "postOrdersOpAspect", from: "./src/aspects/policies.ts" },
          match: { modules: ["order*"] },
        },
        {
          id: "orders-capture-cmd",
          target: "command",
          aspect: { name: "captureCommandPolicyAspect", from: "./src/aspects/policies.ts" },
          match: {
            modules: ["orders"],
            tags: ["tier:pci"],
            operations: ["orders.capture"],
          },
        },
        {
          id: "orders-sync-job",
          target: "job",
          aspect: { name: "syncJobPolicyAspect", from: "./src/aspects/policies.ts" },
          match: {
            modules: ["orders"],
            operations: ["orders.sync"],
          },
        },
      ],
      architectureRules: [
        {
          id: "no-unowned-src-files",
          kind: "forbid-unowned-src-files",
          allowPaths: ["app.module.ts", "runtime.ts", "aspects/"],
          severity: "error",
        },
      ],
    });

    const cfg = compileOptionsFromConfig(supacloudCfg, root);
    const compiled = await compileProject(cfg);
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(compiled.diagnostics.filter((d) => d.errorCode === "SC4032")).toEqual([]);
    expect(compiled.written.some((p) => p.endsWith("application.ts"))).toBe(true);

    const checked = await checkProject(cfg);
    expect(checked.upToDate).toBe(true);
    expect(checked.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // 1. Verify execution plans & provenance ordering on POST /orders
    const plans = createExecutionPlans(compiled.graph);
    const postOrdersPlan = plans.find((p) => p.kind === "route" && p.name === "POST /orders");
    expect(postOrdersPlan?.stages).toEqual([
      "route.aspect[0]:defaultRouteAspect",
      "route.aspect[1]:globalRoutePolicyAspect",
      "route.aspect[2]:pciTagPolicyAspect",
      "route.aspect[3]:ordersModuleRouteAspect",
      "route.aspect[4]:postOrdersOpAspect",
      "route.aspect[5]:explicitRouteAspect",
      "handler",
    ]);
    expect(postOrdersPlan?.aspectProvenance).toEqual([
      { name: "defaultRouteAspect", binding: "default", declaredBy: "defaultAspects", boundary: "route" },
      { name: "globalRoutePolicyAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "global-route-fabric" },
      { name: "pciTagPolicyAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "pci-tag-routes" },
      { name: "ordersModuleRouteAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "orders-module-routes" },
      { name: "postOrdersOpAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "orders-post-operation" },
      { name: "explicitRouteAspect", binding: "explicit", declaredBy: "route", boundary: "route" },
    ]);

    // 2. Verify explicit same-name aspect overrides config policy aspect on GET /orders/override
    const overridePlan = plans.find((p) => p.kind === "route" && p.name === "GET /orders/override");
    expect(overridePlan?.aspectProvenance).toEqual([
      { name: "defaultRouteAspect", binding: "default", declaredBy: "defaultAspects", boundary: "route" },
      { name: "pciTagPolicyAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "pci-tag-routes" },
      { name: "ordersModuleRouteAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "orders-module-routes" },
      { name: "explicitRouteAspect", binding: "explicit", declaredBy: "route", boundary: "route" },
      { name: "globalRoutePolicyAspect", binding: "explicit", declaredBy: "route", boundary: "route" },
    ]);

    // 3. Verify skipAspects skips both defaultAspects and aspectPolicies on GET /orders/probe
    const probePlan = plans.find((p) => p.kind === "route" && p.name === "GET /orders/probe");
    expect(probePlan?.stages).toEqual(["handler"]);
    expect(probePlan?.aspectProvenance).toBeUndefined();

    // 4. Verify tag selector matched billing (tier:pci) but not public, and module/op selectors isolated orders
    const billingSummaryPlan = plans.find((p) => p.kind === "route" && p.name === "GET /billing/summary");
    expect(billingSummaryPlan?.aspectProvenance).toEqual([
      { name: "defaultRouteAspect", binding: "default", declaredBy: "defaultAspects", boundary: "route" },
      { name: "globalRoutePolicyAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "global-route-fabric" },
      { name: "pciTagPolicyAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "pci-tag-routes" },
    ]);

    const publicPingPlan = plans.find((p) => p.kind === "route" && p.name === "GET /public/ping");
    expect(publicPingPlan?.aspectProvenance).toEqual([
      { name: "defaultRouteAspect", binding: "default", declaredBy: "defaultAspects", boundary: "route" },
      { name: "globalRoutePolicyAspect", binding: "policy", declaredBy: "aspectPolicies", boundary: "route", policyId: "global-route-fabric" },
    ]);

    const settleCmdPlan = plans.find((p) => p.kind === "command" && p.name === "billing.settle");
    expect(settleCmdPlan?.aspectProvenance).toEqual([
      { name: "defaultCommandAspect", binding: "default", declaredBy: "defaultAspects", boundary: "command" },
    ]);

    // 5. Verify inspectApplicationAspects, formatAspectInspectionText, and LSP renderExpandedStaticPipeline
    const inspection = inspectApplicationAspects(compiled.graph, {
      profile: cfg.governance,
      defaultAspects: cfg.defaultAspects,
      aspectPolicies: cfg.aspectPolicies,
    });
    const postOrdersInspected = inspection.operations.find((op) => op.kind === "route" && op.operation === "POST /orders");
    expect(postOrdersInspected?.defaultAspects).toEqual(["defaultRouteAspect"]);
    expect(postOrdersInspected?.policyAspects).toEqual([
      "globalRoutePolicyAspect",
      "pciTagPolicyAspect",
      "ordersModuleRouteAspect",
      "postOrdersOpAspect",
    ]);
    expect(postOrdersInspected?.explicitAspects).toEqual(["explicitRouteAspect"]);

    const captureCmdInspected = inspection.operations.find((op) => op.kind === "command" && op.operation === "orders.capture");
    expect(captureCmdInspected?.defaultAspects).toEqual(["defaultCommandAspect"]);
    expect(captureCmdInspected?.policyAspects).toEqual(["captureCommandPolicyAspect"]);
    expect(captureCmdInspected?.explicitAspects).toEqual(["explicitCommandAspect"]);

    const syncJobInspected = inspection.operations.find((op) => op.kind === "job" && op.operation === "orders.sync");
    expect(syncJobInspected?.defaultAspects).toEqual(["defaultJobAspect"]);
    expect(syncJobInspected?.policyAspects).toEqual(["syncJobPolicyAspect"]);
    expect(syncJobInspected?.explicitAspects).toEqual(["explicitJobAspect"]);

    const inspectionText = formatAspectInspectionText(inspection);
    expect(inspectionText).toContain("aspectPolicies:");
    expect(inspectionText).toContain("globalRoutePolicyAspect [policy/aspectPolicies:global-route-fabric]");
    expect(inspectionText).toContain("postOrdersOpAspect [policy/aspectPolicies:orders-post-operation]");
    expect(inspectionText).toContain("captureCommandPolicyAspect [policy/aspectPolicies:orders-capture-cmd]");
    expect(inspectionText).toContain("syncJobPolicyAspect [policy/aspectPolicies:orders-sync-job]");

    const ctrlPreview = renderExpandedStaticPipeline(compiled.graph, "OrdersController");
    expect(ctrlPreview).toContain("globalRoutePolicyAspect (policy/aspectPolicies:global-route-fabric)");
    expect(ctrlPreview).toContain("postOrdersOpAspect (policy/aspectPolicies:orders-post-operation)");

    const cmdPreview = renderExpandedStaticPipeline(compiled.graph, "CaptureOrderCommand");
    expect(cmdPreview).toContain(
      "defaultCommandAspect (default/defaultAspects) -> captureCommandPolicyAspect (policy/aspectPolicies:orders-capture-cmd) -> explicitCommandAspect (explicit/command)",
    );

    const jobPreview = renderExpandedStaticPipeline(compiled.graph, "SyncOrdersJob");
    expect(jobPreview).toContain(
      "defaultJobAspect (default/defaultAspects) -> syncJobPolicyAspect (policy/aspectPolicies:orders-sync-job) -> explicitJobAspect (explicit/job)",
    );

    // 6. Verify strict delivery contracts (application-development & execution-snapshot) stay closed and valid
    const devCtx = createApplicationDevelopmentContext(compiled.graph);
    expect(() => parseApplicationDevelopmentContext(devCtx)).not.toThrow();
    expect(() => serializedExecutionSnapshot(compiled.graph)).not.toThrow();

    // 7. Execute generated/application.ts static pipelines to verify real runtime call order
    const generatedApp = await import(pathToFileURL(join(root, "generated/application.ts")).href) as {
      createCompiledModules: () => Array<{
        name: string;
        controllers: Array<{
          routes: Array<{
            path: string;
            aspectPipeline?: (ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
          }>;
        }>;
        commands: Array<{
          name: string;
          aspectPipeline?: (ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
        }>;
        jobs: Array<{
          name: string;
          aspectPipeline?: (ctx: unknown, next: () => Promise<unknown>) => Promise<unknown>;
        }>;
      }>;
    };
    const aspectsMod = await import(pathToFileURL(join(root, "src/aspects/policies.ts")).href) as { callLog: string[] };
    const ordersCompiled = generatedApp.createCompiledModules().find((m) => m.name === "orders");
    const postOrdersRoute = ordersCompiled?.controllers[0]?.routes.find((r) => r.path === "/");
    const probeRoute = ordersCompiled?.controllers[0]?.routes.find((r) => r.path === "/probe");
    const captureCommand = ordersCompiled?.commands.find((c) => c.name === "orders.capture");
    const syncJob = ordersCompiled?.jobs.find((j) => j.name === "orders.sync");

    expect(probeRoute?.aspectPipeline).toBeUndefined();

    aspectsMod.callLog.length = 0;
    await postOrdersRoute!.aspectPipeline!({ kind: "route", name: "POST /orders", input: {} }, async () => {
      aspectsMod.callLog.push("handler:POST /orders");
      return { ok: true };
    });
    expect(aspectsMod.callLog).toEqual([
      "default-route:POST /orders",
      "policy-global-route:POST /orders",
      "policy-pci-tag:POST /orders",
      "policy-orders-mod:POST /orders",
      "policy-post-orders-op:POST /orders",
      "explicit-route:POST /orders",
      "handler:POST /orders",
    ]);

    aspectsMod.callLog.length = 0;
    await captureCommand!.aspectPipeline!({ kind: "command", name: "orders.capture", input: {} }, async () => {
      aspectsMod.callLog.push("handler:orders.capture");
      return { ok: true };
    });
    expect(aspectsMod.callLog).toEqual([
      "default-cmd:orders.capture",
      "policy-cmd-capture:orders.capture",
      "explicit-cmd:orders.capture",
      "handler:orders.capture",
    ]);

    aspectsMod.callLog.length = 0;
    await syncJob!.aspectPipeline!({ kind: "job", name: "orders.sync", input: {} }, async () => {
      aspectsMod.callLog.push("handler:orders.sync");
      return { ok: true };
    });
    expect(aspectsMod.callLog).toEqual([
      "default-job:orders.sync",
      "policy-job-sync:orders.sync",
      "explicit-job:orders.sync",
      "handler:orders.sync",
    ]);
  });

  test("skipAspects recognizes policy-only aspect names without defaultAspects and flags unconfigured skips (SC4032)", async () => {
    const root = await makeTempDir("aspect-policy-skip-");
    await writeFixtureProject(root, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/runtime.ts": RUNTIME_SOURCE + SIMPLE_CONTRACT_HELPERS,
      "src/aspects/policies.ts": ASPECTS_FIXTURE_SOURCE,
      "src/features/ping/ping.module.ts": `
import { Controller, Get, Module, Type } from "../../runtime";
const Ok = Type.Object({ ok: Type.Boolean() });
export { Ok };

@Controller("/ping")
export class PingController {
  @Get("/live", {
    responses: { 200: Ok },
    effect: false,
    skipAspects: [{ name: "globalRoutePolicyAspect", reason: "liveness probe skips route policy" }],
  })
  async live() { return { ok: true }; }

  @Get("/stale", {
    responses: { 200: Ok },
    effect: false,
    skipAspects: [{ name: "nonExistentPolicyAspect", reason: "obsolete skip" }],
  })
  async stale() { return { ok: true }; }
}

@Module({ name: "ping", tags: ["type:feature"], controllers: [PingController] })
export class PingModule {}
`,
      "src/app.module.ts": `
import { Module } from "./runtime";
import { PingModule } from "./features/ping/ping.module";
@Module({ name: "app", tags: ["type:app"], imports: [PingModule] })
export class AppModule {}
`,
    });

    const cfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated",
        strict: false,
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
        aspectPolicies: [
          {
            id: "route-fabric",
            target: "route",
            aspect: { name: "globalRoutePolicyAspect", from: "./src/aspects/policies.ts" },
          },
        ],
        architectureRules: [],
      }),
      root,
    );

    const compiled = await compileProject(cfg);
    const sc4032 = compiled.diagnostics.filter((d) => d.errorCode === "SC4032");
    expect(sc4032).toHaveLength(1);
    expect(sc4032[0]?.message).toContain("nonExistentPolicyAspect");

    const plans = createExecutionPlans(compiled.graph);
    expect(plans.find((p) => p.name === "GET /ping/live")?.stages).toEqual(["handler"]);
    expect(plans.find((p) => p.name === "GET /ping/stale")?.stages).toEqual([
      "route.aspect[0]:globalRoutePolicyAspect",
      "handler",
    ]);
  });

  test("reports SC4033 aspect-policy-conflict when two policies weave the same aspect onto one target, while allowing disjoint targets", async () => {
    const root = await makeTempDir("aspect-policy-conflict-");
    await writeMultiModuleFixture(root);

    // Disjoint selectors weaving the same aspect onto orders vs public must succeed
    const disjointCfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
        aspectPolicies: [
          {
            id: "orders-audit",
            target: "route",
            aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },
            match: { modules: ["orders"] },
          },
          {
            id: "public-audit",
            target: "route",
            aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },
            match: { modules: ["public"] },
          },
        ],
        architectureRules: [],
      }),
      root,
    );
    const disjointCompiled = await compileProject(disjointCfg);
    expect(disjointCompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // Overlapping selectors (orders module + tier:pci tag) weaving the same aspect name onto POST /orders must fail with SC4033
    const conflictCfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated-conflict",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
        aspectPolicies: [
          {
            id: "orders-module-pci",
            target: "route",
            aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },
            match: { modules: ["orders"] },
          },
          {
            id: "pci-tag-wide",
            target: "route",
            aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },
            match: { tags: ["tier:pci"] },
          },
        ],
        architectureRules: [],
      }),
      root,
    );

    const conflictResult = await compileProject({ ...conflictCfg, writeOnError: true });
    expect(conflictResult.written).toEqual([]);
    const conflicts = conflictResult.diagnostics.filter((d) => d.errorCode === "SC4033");
    expect(conflicts.length).toBeGreaterThanOrEqual(1);
    expect(conflicts[0]).toMatchObject({
      severity: "error",
      code: "aspect-policy-conflict",
      errorCode: "SC4033",
      file: "supacloud.config.ts",
      fix: {
        type: "remove_aspect_policy",
        targetFile: "supacloud.config.ts",
        policyId: "pci-tag-wide",
      },
    });
    expect(conflicts[0]?.message).toContain("orders-module-pci");
    expect(conflicts[0]?.message).toContain("pci-tag-wide");
    expect(conflicts[0]?.message).toContain("pciTagPolicyAspect");
    expect(conflicts[0]?.suggestion).toBeTruthy();

    // Verify conflicts were NOT silently deduplicated in the intermediate woven graph
    const postOrders = conflictResult.graph.modules
      .find((m) => m.name === "orders")?.controllers[0]?.routes.find((r) => r.path === "/");
    expect(postOrders?.aspects?.filter((a) => a.name === "pciTagPolicyAspect")).toHaveLength(2);

    // Verify QuickFix end-to-end against a temporary project supacloud.config.ts without touching repo files
    const configPath = join(root, "supacloud.config.ts");
    const initialConfigText = [
      'import { defineSupacloudConfig } from "@supacloud/compiler";',
      "",
      "export default defineSupacloudConfig({",
      '  governance: "starter",',
      '  root: "src",',
      '  outDir: "generated-quickfix",',
      "  generateClient: false,",
      "  generateOpenApi: false,",
      "  generatePermissions: false,",
      '  typeSafety: { exclude: ["runtime.ts"] },',
      "  aspectPolicies: [",
      "    {",
      '      id: "orders-module-pci",',
      '      target: "route",',
      '      aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },',
      '      match: { modules: ["orders"] },',
      "    },",
      "    {",
      '      id: "pci-tag-wide",',
      '      target: "route",',
      '      aspect: { name: "pciTagPolicyAspect", from: "./src/aspects/policies.ts" },',
      '      match: { tags: ["tier:pci"] },',
      "    },",
      "    {",
      '      id: "orders-capture-cmd",',
      '      target: "command",',
      '      aspect: { name: "captureCommandPolicyAspect", from: "./src/aspects/policies.ts" },',
      '      match: { operations: ["orders.capture"] },',
      "    },",
      "  ],",
      "  architectureRules: [],",
      "});",
      "",
    ].join("\n");
    await writeFile(configPath, initialConfigText, "utf8");

    const loadedBefore = await loadSupacloudConfig(root);
    const beforeFixCompile = await compileProject(compileOptionsFromConfig(loadedBefore, root));
    const sc4033Diag = beforeFixCompile.diagnostics.find((d) => d.errorCode === "SC4033");
    expect(sc4033Diag?.fix).toEqual({
      type: "remove_aspect_policy",
      targetFile: "supacloud.config.ts",
      policyId: "pci-tag-wide",
    });
    const repairPlan = createDiagnosticRepairPlan([sc4033Diag!]);
    expect(repairPlan[0]?.readiness).toBe("preview");

    const previewFix = await applyDiagnosticFix(sc4033Diag!.fix!, { rootDir: root });
    expect(previewFix.changed).toBe(true);
    expect(await readFile(configPath, "utf8")).toBe(initialConfigText);

    await applyDiagnosticFix(sc4033Diag!.fix!, {
      rootDir: root,
      dryRun: false,
      expectedSourceHash: previewFix.sourceHash,
    });
    const updatedConfigText = await readFile(configPath, "utf8");
    expect(updatedConfigText).not.toContain('"pci-tag-wide"');
    expect(updatedConfigText).toContain('"orders-module-pci"');
    expect(updatedConfigText).toContain('"orders-capture-cmd"');

    const loadedAfter = await loadSupacloudConfig(root);
    const afterFixCompile = await compileProject(compileOptionsFromConfig(loadedAfter, root));
    expect(afterFixCompile.diagnostics.filter((d) => d.errorCode === "SC4033")).toEqual([]);
    expect(afterFixCompile.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(afterFixCompile.written.some((p) => p.endsWith("application.ts"))).toBe(true);
    const fixedPlans = createExecutionPlans(afterFixCompile.graph);
    expect(fixedPlans.find((p) => p.kind === "route" && p.name === "POST /orders")?.aspectProvenance).toEqual([
      {
        name: "pciTagPolicyAspect",
        binding: "policy",
        declaredBy: "aspectPolicies",
        boundary: "route",
        policyId: "orders-module-pci",
      },
      {
        name: "explicitRouteAspect",
        binding: "explicit",
        declaredBy: "route",
        boundary: "route",
      },
    ]);
  });

  test("reports SC4011 on supacloud.config.ts when a policy references a missing module or unexported symbol, and invalidates incremental cache on policy changes", async () => {
    const root = await makeTempDir("aspect-policy-sc4011-inc-");
    await writeMultiModuleFixture(root);

    const missingModuleCfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated-missing",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
        aspectPolicies: [
          {
            id: "missing-file-policy",
            target: "route",
            aspect: { name: "ghostAspect", from: "./src/aspects/does-not-exist.ts" },
          },
        ],
        architectureRules: [],
      }),
      root,
    );
    const missingRes = await compileProject(missingModuleCfg);
    expect(missingRes.written).toEqual([]);
    expect(missingRes.diagnostics.find((d) => d.errorCode === "SC4011")).toMatchObject({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: "SC4011",
      file: "supacloud.config.ts",
    });

    const unexportedCfg = compileOptionsFromConfig(
      defineSupacloudConfig({
        governance: "starter",
        root: "src",
        outDir: "generated-unexported",
        generateClient: false,
        generateOpenApi: false,
        generatePermissions: false,
        typeSafety: { exclude: ["runtime.ts"] },
        aspectPolicies: [
          {
            id: "unexported-symbol-policy",
            target: "command",
            aspect: { name: "unexportedInternalAspect", from: "./src/aspects/policies.ts" },
          },
        ],
        architectureRules: [],
      }),
      root,
    );
    const unexportedRes = await compileProject(unexportedCfg);
    expect(unexportedRes.written).toEqual([]);
    expect(unexportedRes.diagnostics.find((d) => d.errorCode === "SC4011")).toMatchObject({
      severity: "error",
      code: "invalid-aspect-reference",
      errorCode: "SC4011",
      file: "supacloud.config.ts",
    });

    // Incremental optionsKeyOf invalidation when aspectPolicies changes
    const inc = createIncrementalCompiler();
    try {
      const baseCfg = compileOptionsFromConfig(
        defineSupacloudConfig({
          governance: "starter",
          root: "src",
          outDir: "generated-inc",
          generateClient: false,
          generateOpenApi: false,
          generatePermissions: false,
          typeSafety: { exclude: ["runtime.ts"] },
          aspectPolicies: [
            {
              id: "p-v1",
              target: "command",
              aspect: { name: "captureCommandPolicyAspect", from: "./src/aspects/policies.ts" },
              match: { operations: ["orders.capture"] },
            },
          ],
          architectureRules: [],
        }),
        root,
      );
      const first = await inc.compile(baseCfg);
      expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

      const second = await inc.compile(baseCfg, []);
      expect(second.stats.cacheHit).toBe(true);

      const updatedCfg = {
        ...baseCfg,
        aspectPolicies: [
          {
            id: "p-v2",
            target: "command" as const,
            aspect: { name: "captureCommandPolicyAspect", from: "./src/aspects/policies.ts" },
            match: { operations: ["billing.settle"] },
          },
        ],
      };
      const third = await inc.compile(updatedCfg, []);
      expect(third.stats.cacheHit).toBe(false);
      const thirdPlans = createExecutionPlans(third.graph);
      expect(thirdPlans.find((p) => p.kind === "command" && p.name === "billing.settle")?.aspectProvenance).toEqual([
        {
          name: "captureCommandPolicyAspect",
          binding: "policy",
          declaredBy: "aspectPolicies",
          boundary: "command",
          policyId: "p-v2",
        },
      ]);
    } finally {
      await inc.reset();
    }
  });

  test("defineSupacloudConfig rejects malformed, dynamic, callback, RegExp, or duplicate-id aspectPolicies fail-closed", () => {
    const invalidConfigs: unknown[] = [
      { aspectPolicies: "not-an-array" },
      { aspectPolicies: [null] },
      { aspectPolicies: [{ id: "", target: "route", aspect: { name: "a", from: "pkg" } }] },
      {
        aspectPolicies: [
          { id: "dup", target: "route", aspect: { name: "a", from: "pkg" } },
          { id: "dup", target: "command", aspect: { name: "b", from: "pkg" } },
        ],
      },
      { aspectPolicies: [{ id: "p1", target: "module", aspect: { name: "a", from: "pkg" } }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "", from: "pkg" } }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "   " } }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg", extra: true } }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg" }, predicate: () => true }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg" }, match: /orders/ }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg" }, match: () => true }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg" }, match: { regex: "^orders" } }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg" }, match: { modules: [] } }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg" }, match: { tags: ["  "] } }] },
      { aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "a", from: "pkg" }, match: { operations: [/GET/] } }] },
    ];

    for (const candidate of invalidConfigs) {
      expect(() => defineSupacloudConfig(candidate as SupaCloudConfig)).toThrow();
    }
  });
});
