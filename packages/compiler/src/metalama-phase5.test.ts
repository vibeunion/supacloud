import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runAspectTestScenario } from "./aspect-testing";
import { compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig } from "./config";
import { applyDiagnosticFix } from "./fixes";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { createSemanticSnapshot, diffSemanticSnapshots } from "./semantic";
import { verifySelfContainedZeroEvalBundle } from "./zero-eval-bundle";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function linkWorkspacePackages(projectDir: string): void {
  mkdirSync(join(projectDir, "node_modules/@supacloud"), { recursive: true });
  symlinkSync(join(import.meta.dir, "../../app"), join(projectDir, "node_modules/@supacloud/app"));
  symlinkSync(join(import.meta.dir, "../../contracts"), join(projectDir, "node_modules/@supacloud/contracts"));
}

describe("Metalama Phase-5 Convergence: 6-Tier Hierarchical Options, Controller & Inherited Cascade, Structural Selectors + ifEligible, Experimental SC4039, Outbound SC4217/SC4216 & Per-Rule SC4230 Ratchet", () => {
  test("Slice 1: resolves 6-tier specificity cascade with recursive compile-time optionsStrategy='merge' vs 'replace', hoists single monomorphic constant, bundles zero-eval, and preserves @Command Object.is ledger identity", async () => {
    const files: Record<string, string> = {
      "src/aspects/hierarchical.ts": `
import { defineStaticAspectFactory } from "@supacloud/app";

export interface HierarchicalEnvelopeOptions {
  readonly env?: string;
  readonly region?: string;
  readonly moduleTier?: string;
  readonly baseTier?: string;
  readonly controllerTier?: string;
  readonly operationTier?: string;
  readonly timeoutMs?: number;
  readonly headers?: Readonly<Record<string, string | boolean>>;
}

export const observedEnvelopes: Array<{ op: string; cfg: HierarchicalEnvelopeOptions }> = [];
export const observedQuotas: Array<{ op: string; rpm: number; burst?: number }> = [];

export const hierarchicalEnvelopeFactory = defineStaticAspectFactory<HierarchicalEnvelopeOptions>(
  {
    effectKind: "observer",
    role: "telemetry",
    optionsStrategy: "merge",
    inheritable: true,
    order: { before: ["replaceQuotaFactory"] },
    stateful: { reason: "Test fixture records merged hierarchical envelope options in observedEnvelopes." },
  },
  (cfg) => async (ctx, next) => {
    observedEnvelopes.push({ op: ctx.name, cfg });
    return await next();
  },
);

export const replaceQuotaFactory = defineStaticAspectFactory<{ readonly rpm: number; readonly burst?: number }>(
  {
    effectKind: "guard",
    role: "backpressure",
    optionsStrategy: "replace",
    inheritable: true,
    stateful: { reason: "Test fixture records replaced quota options in observedQuotas." },
  },
  (cfg) => async (ctx, next) => {
    observedQuotas.push({ op: ctx.name, ...cfg });
    return await next();
  },
);
`,
      "src/orders/base.ts": `
import { Controller } from "@supacloud/app";
import { hierarchicalEnvelopeFactory, replaceQuotaFactory } from "../aspects/hierarchical";

@Controller({
  aspects: [
    hierarchicalEnvelopeFactory({
      baseTier: "AuditedBase",
      timeoutMs: 3000,
      headers: { xSource: "inherited", xInherited: true },
    }),
    replaceQuotaFactory({ rpm: 300, burst: 30 }),
  ],
})
export abstract class AuditedControllerBase {}

export abstract class AuditedCommandBase {
  static readonly aspects = [
    hierarchicalEnvelopeFactory({
      baseTier: "CommandBase",
      headers: { xCommandInherited: true, xSource: "cmd-inherited" },
    }),
  ];
}
`,
      "src/orders/orders.module.ts": `
import {
  Command,
  Controller,
  Get,
  Injectable,
  Module,
  Post,
  defineModuleFabric,
} from "@supacloud/app";
import { hierarchicalEnvelopeFactory, replaceQuotaFactory } from "../aspects/hierarchical";
import { AuditedCommandBase, AuditedControllerBase } from "./base";

@Injectable()
@Command({
  name: "orders.capture",
  permission: "orders:capture",
  transaction: "required",
  idempotency: "required",
  audit: "orders.captured",
  aspects: [
    hierarchicalEnvelopeFactory({
      operationTier: "capture-cmd",
      timeoutMs: 900,
      headers: { xOperation: "capture" },
    }),
  ],
})
export class CaptureOrderCommand extends AuditedCommandBase {
  async execute(input: { readonly orderId: string }) {
    return { captured: true, nested: { orderId: input.orderId } };
  }
}

@Controller({
  path: "/orders",
  aspects: [
    hierarchicalEnvelopeFactory({
      controllerTier: "OrdersController",
      timeoutMs: 1500,
      headers: { xSource: "controller", xController: "orders" },
    }),
    replaceQuotaFactory({ rpm: 400 }),
  ],
})
export class OrdersController extends AuditedControllerBase {
  @Get("/priority", {
    auth: "authenticated",
    effect: false,
    aspects: [
      hierarchicalEnvelopeFactory({
        operationTier: "priority-route",
        headers: { xSource: "route", xPriority: "high" },
      }),
      replaceQuotaFactory({ rpm: 900 }),
    ],
  })
  async priority() {
    return { ok: true };
  }

  @Get("/standard", {
    auth: "authenticated",
    effect: false,
  })
  async standard() {
    return { ok: "standard" };
  }

  @Post("/capture", {
    permission: "orders:capture",
    command: CaptureOrderCommand,
  })
  async capture() {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  tags: ["domain:commerce"],
  providers: [CaptureOrderCommand],
  controllers: [OrdersController],
  commands: [CaptureOrderCommand],
  fabric: defineModuleFabric({
    weave: [
      {
        id: "orders-mod-envelope",
        target: "route",
        aspect: {
          name: "hierarchicalEnvelopeFactory",
          from: "../aspects/hierarchical.ts",
          args: [{ moduleTier: "orders-module", timeoutMs: 4000, headers: { xSource: "module-fabric", xModule: "orders" } }],
        },
      },
      {
        id: "orders-mod-quota",
        target: "route",
        aspect: {
          name: "replaceQuotaFactory",
          from: "../aspects/hierarchical.ts",
          args: [{ rpm: 200, burst: 20 }],
        },
      },
      {
        id: "orders-cmd-mod-envelope",
        target: "command",
        aspect: {
          name: "hierarchicalEnvelopeFactory",
          from: "../aspects/hierarchical.ts",
          args: [{ moduleTier: "orders-cmd-module", headers: { xModule: "orders" } }],
        },
      },
    ],
  }),
})
export class OrdersModule {}
`,
    };

    const config = {
      defaultAspects: {
        route: [
          {
            name: "hierarchicalEnvelopeFactory",
            from: "./src/aspects/hierarchical.ts",
            args: [{ env: "prod", timeoutMs: 8000, headers: { xSource: "default", xDefault: true } }],
          },
          {
            name: "replaceQuotaFactory",
            from: "./src/aspects/hierarchical.ts",
            args: [{ rpm: 50, burst: 5 }],
          },
        ],
        command: [
          {
            name: "hierarchicalEnvelopeFactory",
            from: "./src/aspects/hierarchical.ts",
            args: [{ env: "prod", timeoutMs: 6000, headers: { xDefault: true } }],
          },
        ],
      },
      fabrics: [
        {
          id: "commerce-project-fabric",
          match: { tags: ["domain:commerce"] },
          weave: [
            {
              id: "commerce-route-envelope",
              target: "route" as const,
              aspect: {
                name: "hierarchicalEnvelopeFactory",
                from: "./src/aspects/hierarchical.ts",
                args: [{ region: "ap-southeast-1", timeoutMs: 5000, headers: { xSource: "project-fabric", xFabric: "commerce" } }],
              },
            },
            {
              id: "commerce-route-quota",
              target: "route" as const,
              aspect: {
                name: "replaceQuotaFactory",
                from: "./src/aspects/hierarchical.ts",
                args: [{ rpm: 100, burst: 10 }],
              },
            },
            {
              id: "commerce-cmd-envelope",
              target: "command" as const,
              aspect: {
                name: "hierarchicalEnvelopeFactory",
                from: "./src/aspects/hierarchical.ts",
                args: [{ region: "ap-southeast-1", headers: { xFabric: "commerce" } }],
              },
            },
          ],
        },
      ],
    };

    const scenario = await runAspectTestScenario({ files, config });
    // Tier 2 moduleFabric overrides Tier 1 project fabric without emitting SC4033!
    expect(scenario.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(scenario.ok).toBe(true);

    const priorityTarget = scenario.targets.find((t) => t.operation === "GET /orders/priority")!;
    expect(priorityTarget.executionMode).toBe("monomorphic-unrolled");
    // Only ONE woven instance per aspect name after 6-tier cascade!
    expect(priorityTarget.aspects.map((a) => a.name)).toEqual([
      "hierarchicalEnvelopeFactory",
      "replaceQuotaFactory",
    ]);
    expect(priorityTarget.aspects[0]!.declaredBy).toBe("route");
    expect(priorityTarget.aspects[0]!.factoryArgs).toEqual([
      {
        env: "prod",
        region: "ap-southeast-1",
        moduleTier: "orders-module",
        baseTier: "AuditedBase",
        controllerTier: "OrdersController",
        operationTier: "priority-route",
        timeoutMs: 1500,
        headers: {
          xDefault: true,
          xFabric: "commerce",
          xModule: "orders",
          xInherited: true,
          xController: "orders",
          xPriority: "high",
          xSource: "route",
        },
      },
    ]);
    // optionsStrategy: "replace" drops burst from lower tiers and keeps exact winning route args { rpm: 900 }
    expect(priorityTarget.aspects[1]!.factoryArgs).toEqual([{ rpm: 900 }]);

    const standardTarget = scenario.targets.find((t) => t.operation === "GET /orders/standard")!;
    expect(standardTarget.aspects[0]!.declaredBy).toBe("controller");
    expect(standardTarget.aspects[1]!.declaredBy).toBe("controller");
    expect(standardTarget.aspects[1]!.factoryArgs).toEqual([{ rpm: 400 }]);

    // Compile on disk, verify zero-eval AOT bundle, and execute runtime pipelines
    const execRoot = await makeTempDir("supacloud-metalama-phase5-exec-");
    await writeFile(
      join(execRoot, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            exactOptionalPropertyTypes: true,
            experimentalDecorators: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    linkWorkspacePackages(execRoot);
    for (const [rel, content] of Object.entries(files)) {
      const target = join(execRoot, rel);
      mkdirSync(join(target, ".."), { recursive: true });
      await writeFile(target, content, "utf8");
    }

    const compiled = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
          ...config,
        }),
        execRoot,
      ),
    );
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const generatedAppFile = join(execRoot, "generated/application.ts");
    const bundled = await Bun.build({
      entrypoints: [generatedAppFile],
      target: "bun",
      format: "esm",
    });
    expect(bundled.success).toBe(true);
    verifySelfContainedZeroEvalBundle(await bundled.outputs[0]!.text(), {
      label: "metalama-phase5-hierarchical-options",
    });

    const aspectMod = (await import(
      pathToFileURL(join(execRoot, "src/aspects/hierarchical.ts")).href
    )) as {
      observedEnvelopes: Array<{ op: string; cfg: Record<string, unknown> }>;
      observedQuotas: Array<{ op: string; rpm: number; burst?: number }>;
    };
    const generatedRuntime = (await import(pathToFileURL(generatedAppFile).href)) as {
      createCompiledModules(): Array<{
        name: string;
        createServices(
          deps: Record<string, unknown>,
          imported: Record<string, Record<string, unknown>>,
        ): Record<string, unknown>;
        controllers: Array<{
          routes: Array<{
            path: string;
            aspectPipeline?: (
              ctx: Record<string, unknown>,
              next: () => unknown | Promise<unknown>,
            ) => Promise<unknown>;
          }>;
        }>;
        commands: Array<{
          name: string;
          aspectPipeline?: (
            ctx: Record<string, unknown>,
            next: () => unknown | Promise<unknown>,
          ) => Promise<unknown>;
        }>;
      }>;
    };

    const ordersRuntime = generatedRuntime.createCompiledModules().find((m) => m.name === "orders")!;
    const services = ordersRuntime.createServices({}, {});
    const priorityRoute = ordersRuntime.controllers[0]!.routes.find((r) => r.path === "/priority")!;
    await priorityRoute.aspectPipeline!(
      { kind: "route", name: "GET /orders/priority", input: {}, services },
      () => ({ ok: true }),
    );
    expect(aspectMod.observedQuotas).toEqual([{ op: "GET /orders/priority", rpm: 900 }]);
    expect(aspectMod.observedEnvelopes[0]?.cfg).toMatchObject({
      env: "prod",
      region: "ap-southeast-1",
      moduleTier: "orders-module",
      baseTier: "AuditedBase",
      controllerTier: "OrdersController",
      operationTier: "priority-route",
      timeoutMs: 1500,
    });

    // Execute @Command pipeline and verify strict Object.is frozen ledger identity
    aspectMod.observedEnvelopes.length = 0;
    const captureCmd = ordersRuntime.commands.find((c) => c.name === "orders.capture")!;
    const rawCmdResult = { captured: true, nested: { orderId: "ord_901" } };
    const cmdOut = await captureCmd.aspectPipeline!(
      { kind: "command", name: "orders.capture", input: { orderId: "ord_901" }, services },
      () => rawCmdResult,
    );
    expect(cmdOut).toBe(rawCmdResult);
    expect(Object.isFrozen(rawCmdResult)).toBe(true);
    expect(Object.isFrozen(rawCmdResult.nested)).toBe(true);
    expect(aspectMod.observedEnvelopes[0]?.cfg).toEqual({
      env: "prod",
      region: "ap-southeast-1",
      moduleTier: "orders-cmd-module",
      baseTier: "CommandBase",
      operationTier: "capture-cmd",
      timeoutMs: 900,
      headers: {
        xDefault: true,
        xFabric: "commerce",
        xModule: "orders",
        xCommandInherited: true,
        xSource: "cmd-inherited",
        xOperation: "capture",
      },
    });

    // Same-tier policy conflict (two Tier-2 moduleFabric weave rules for same aspect) MUST still emit SC4033!
    const sameTierConflict = await runAspectTestScenario({
      files: {
        "src/aspects/hierarchical.ts": files["src/aspects/hierarchical.ts"]!,
        "src/dup/dup.module.ts": `
import { Controller, Get, Module, defineModuleFabric } from "@supacloud/app";

@Controller("/dup")
export class DupController {
  @Get("/", { auth: "public", effect: false })
  ping() { return { ok: true }; }
}

@Module({
  name: "dup",
  controllers: [DupController],
  fabric: defineModuleFabric({
    weave: [
      {
        id: "mod-a",
        target: "route",
        aspect: { name: "replaceQuotaFactory", from: "../aspects/hierarchical.ts", args: [{ rpm: 10 }] },
      },
      {
        id: "mod-b",
        target: "route",
        aspect: { name: "replaceQuotaFactory", from: "../aspects/hierarchical.ts", args: [{ rpm: 20 }] },
      },
    ],
  }),
})
export class DupModule {}
`,
      },
    });
    expect(sameTierConflict.ok).toBe(false);
    expect(sameTierConflict.diagnostics.some((d) => d.errorCode === "SC4033")).toBe(true);
  }, 35_000);

  test("Slice 2: cascades @Controller({ aspects, skipAspects }) and multi-level extends [Inherited] aspects across Controllers, Commands, and Jobs while honoring route skipAspects without SC4032", async () => {
    const scenario = await runAspectTestScenario({
      files: {
        "src/aspects/inheritance.ts": `
import { defineStaticAspect } from "@supacloud/app";

export const defaultAuditAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (_ctx, next) => next(),
);

export const grandInheritableAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry", inheritable: true },
  async (_ctx, next) => next(),
);

export const nonInheritableBaseAspect = defineStaticAspect(
  { effectKind: "guard", role: "authz" },
  async (_ctx, next) => next(),
);

export const parentInheritableAspect = defineStaticAspect(
  { effectKind: "guard", role: "authz", inheritable: true },
  async (_ctx, next) => next(),
);

export const controllerRateAspect = defineStaticAspect(
  { effectKind: "guard", role: "backpressure" },
  async (_ctx, next) => next(),
);

export const inheritableJobAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry", inheritable: true },
  async (_ctx, next) => next(),
);
`,
        "src/catalog/hierarchy.ts": `
import { Controller } from "@supacloud/app";
import {
  grandInheritableAspect,
  inheritableJobAspect,
  nonInheritableBaseAspect,
  parentInheritableAspect,
} from "../aspects/inheritance";

export abstract class GrandBaseController {
  static readonly aspects = [grandInheritableAspect, nonInheritableBaseAspect];
}

@Controller({
  aspects: [parentInheritableAspect],
})
export abstract class ParentCatalogController extends GrandBaseController {}

export abstract class BaseSyncJob {
  static readonly aspects = [inheritableJobAspect, nonInheritableBaseAspect];
}
`,
        "src/catalog/catalog.module.ts": `
import { Controller, Get, Injectable, Job, Module } from "@supacloud/app";
import { controllerRateAspect } from "../aspects/inheritance";
import { BaseSyncJob, ParentCatalogController } from "./hierarchy";

@Injectable({ scope: "job" })
@Job({ name: "catalog.reindex" })
export class ReindexCatalogJob extends BaseSyncJob {
  async run() {
    return { indexed: 42 };
  }
}

@Controller({
  path: "/catalog",
  aspects: [controllerRateAspect],
  skipAspects: [{ name: "defaultAuditAspect", reason: "catalog uses dedicated controller telemetry" }],
})
export class CatalogController extends ParentCatalogController {
  @Get("/items", { auth: "public", effect: false })
  async listItems() {
    return [];
  }

  @Get("/health", {
    auth: "public",
    effect: false,
    skipAspects: [
      { name: "grandInheritableAspect", reason: "probe skips ancestor telemetry" },
      { name: "parentInheritableAspect", reason: "probe skips parent authz" },
      { name: "controllerRateAspect", reason: "probe skips controller rate limit" },
    ],
  })
  async health() {
    return { ok: true };
  }
}

@Module({
  name: "catalog",
  providers: [ReindexCatalogJob],
  controllers: [CatalogController],
  jobs: [ReindexCatalogJob],
})
export class CatalogModule {}
`,
      },
      config: {
        defaultAspects: {
          route: [{ name: "defaultAuditAspect", from: "./src/aspects/inheritance.ts" }],
        },
      },
    });

    expect(scenario.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(scenario.diagnostics.some((d) => d.errorCode === "SC4032")).toBe(false);
    expect(scenario.ok).toBe(true);

    // /catalog/items inherits grandInheritableAspect -> parentInheritableAspect -> controllerRateAspect,
    // excludes nonInheritableBaseAspect, and skips defaultAuditAspect via @Controller({ skipAspects })!
    const itemsTarget = scenario.targets.find((t) => t.operation === "GET /catalog/items")!;
    expect(itemsTarget.aspects.map((a) => `${a.name}:${a.declaredBy}`)).toEqual([
      "grandInheritableAspect:inherited",
      "parentInheritableAspect:inherited",
      "controllerRateAspect:controller",
    ]);

    // /catalog/health skips all inherited & controller aspects cleanly -> direct execution mode with 0 aspects!
    const healthTarget = scenario.targets.find((t) => t.operation === "GET /catalog/health")!;
    expect(healthTarget.aspects).toEqual([]);
    expect(healthTarget.executionMode).toBe("direct");

    // ReindexCatalogJob inherits inheritableJobAspect (declaredBy: "inherited") and ignores nonInheritableBaseAspect
    const jobTarget = scenario.targets.find((t) => t.operation === "catalog.reindex")!;
    expect(jobTarget.aspects.map((a) => `${a.name}:${a.declaredBy}`)).toEqual([
      "inheritableJobAspect:inherited",
    ]);
  }, 30_000);

  test("Slice 3: filters declarative Fabric structural selectors (exclude*, httpMethods, pathPrefixes, operationPrefixes, auth, transactional, streaming) and silently skips ineligible targets under ifEligible=true without SC4035 or false SC4033", async () => {
    const scenario = await runAspectTestScenario({
      files: {
        "src/Schemas.ts": `
export const ChunkSchema = {
  type: "object",
  properties: { seq: { type: "number" } },
  required: ["seq"],
  additionalProperties: false,
} as const;
`,
        "src/aspects/selective.ts": `
import { defineStaticAspect } from "@supacloud/app";

export const readCacheEligibleAspect = defineStaticAspect(
  {
    effectKind: "interceptor",
    role: "read-cache",
    eligibility: {
      allowedTargets: ["route"],
      httpMethods: ["GET"],
      readOnlyOnly: true,
    },
  },
  async (_ctx, next) => next(),
);

export const nonTxRetryAspect = defineStaticAspect(
  {
    effectKind: "interceptor",
    role: "custom",
    eligibility: {
      forbidInsideTransaction: true,
      requireIdempotency: true,
    },
  },
  async (_ctx, next) => next(),
);

export const streamTelemetryAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (_ctx, next) => next(),
);

export const protectedAdminAspect = defineStaticAspect(
  { effectKind: "guard", role: "authz" },
  async (_ctx, next) => next(),
);

export const txAuditAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (_ctx, next) => next(),
);
`,
        "src/ledger/ledger.module.ts": `
import {
  Command,
  Controller,
  Get,
  Injectable,
  Module,
  Ndjson,
  Post,
} from "@supacloud/app";
import { ChunkSchema } from "../Schemas";

@Injectable()
@Command({
  name: "ledger.settle",
  permission: "ledger:settle",
  transaction: "required",
  idempotency: "required",
  audit: "ledger.settled",
})
export class SettleLedgerCommand {
  async execute() {
    return { settled: true };
  }
}

@Injectable()
@Command({
  name: "ledger.notifyWebhook",
  permission: "ledger:notify",
  transaction: "none",
  idempotency: "required",
  audit: "ledger.notified",
})
export class NotifyWebhookCommand {
  async execute() {
    return { notified: true };
  }
}

@Controller("/ledger")
export class LedgerController {
  @Get("/public/rates", { auth: "public", effect: false })
  async publicRates() {
    return { usd: 1 };
  }

  @Get("/admin/summary", { permission: "ledger:admin", effect: false })
  async adminSummary() {
    return { total: 100 };
  }

  @Post("/admin/settle", { permission: "ledger:settle", command: SettleLedgerCommand })
  async settle() {
    return { ok: true };
  }

  @Ndjson("/events", { auth: "authenticated", ndjson: ChunkSchema, effect: false })
  async *events() {
    yield { seq: 1 };
  }
}

@Module({
  name: "ledger",
  tags: ["domain:finance"],
  providers: [SettleLedgerCommand, NotifyWebhookCommand],
  controllers: [LedgerController],
  commands: [SettleLedgerCommand, NotifyWebhookCommand],
})
export class LedgerModule {}
`,
        "src/sandbox/sandbox.module.ts": `
import { Controller, Get, Module } from "@supacloud/app";

@Controller("/sandbox")
export class SandboxController {
  @Get("/admin/ping", { permission: "sandbox:admin", effect: false })
  async ping() {
    return { ok: true };
  }
}

@Module({
  name: "sandbox",
  tags: ["domain:finance", "env:sandbox"],
  controllers: [SandboxController],
})
export class SandboxModule {}
`,
      },
      config: {
        commandCapabilities: {
          requirePersistentAdapters: false,
          permission: true,
          audit: true,
          idempotency: true,
          transaction: true,
        },
        fabrics: [
          {
            id: "finance-selective-fabric",
            match: {
              tags: ["domain:finance"],
              excludeTags: ["env:sandbox"],
            },
            weave: [
              // 1. ifEligible=true across ALL routes in ledger: only GET routes match; POST /ledger/admin/settle is silently skipped without SC4035!
              {
                id: "eligible-read-cache",
                target: "route",
                ifEligible: true,
                streaming: false,
                aspect: { name: "readCacheEligibleAspect", from: "./src/aspects/selective.ts" },
              },
              // 2. Disjoint eligibility via ifEligible=true with same aspect name from two policies does NOT emit false SC4033!
              {
                id: "eligible-non-tx-retry",
                target: "command",
                ifEligible: true,
                aspect: { name: "nonTxRetryAspect", from: "./src/aspects/selective.ts" },
              },
              // 3. Streaming-only selector
              {
                id: "sse-stream-telemetry",
                target: "route",
                streaming: true,
                aspect: { name: "streamTelemetryAspect", from: "./src/aspects/selective.ts" },
              },
              // 4. Path prefix + non-public auth + HTTP method selector
              {
                id: "admin-guard",
                target: "route",
                pathPrefixes: ["/ledger/admin"],
                auth: ["authenticated", "permission"],
                httpMethods: ["GET", "POST"],
                excludeOperations: ["POST /ledger/admin/excluded"],
                aspect: { name: "protectedAdminAspect", from: "./src/aspects/selective.ts" },
              },
              // 5. Transactional + operationPrefixes command selector
              {
                id: "tx-command-audit",
                target: "command",
                transactional: true,
                operationPrefixes: ["ledger."],
                aspect: { name: "txAuditAspect", from: "./src/aspects/selective.ts" },
              },
            ],
          },
        ],
      },
    });

    expect(scenario.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(scenario.diagnostics.some((d) => d.errorCode === "SC4035")).toBe(false);
    expect(scenario.ok).toBe(true);

    const aspectsOf = (op: string) =>
      scenario.targets.find((t) => t.operation === op)!.aspects.map((a) => a.name);

    // Public non-streaming GET gets readCacheEligibleAspect, NOT protectedAdminAspect or streamTelemetryAspect
    expect(aspectsOf("GET /ledger/public/rates")).toEqual(["readCacheEligibleAspect"]);
    // Protected admin GET gets both readCacheEligibleAspect and protectedAdminAspect
    expect(aspectsOf("GET /ledger/admin/summary")).toEqual([
      "readCacheEligibleAspect",
      "protectedAdminAspect",
    ]);
    // POST /ledger/admin/settle skips readCacheEligibleAspect silently (ifEligible=true!), gets protectedAdminAspect + bound command txAuditAspect
    expect(aspectsOf("POST /ledger/admin/settle")).toEqual([
      "protectedAdminAspect",
      "txAuditAspect",
    ]);
    // SSE streaming route gets streamTelemetryAspect, and skips readCacheEligibleAspect (streaming: false)
    expect(aspectsOf("GET /ledger/events")).toEqual(["streamTelemetryAspect"]);
    // Transactional command gets txAuditAspect and silently skips nonTxRetryAspect (forbidInsideTransaction + ifEligible)
    expect(aspectsOf("ledger.settle")).toEqual(["txAuditAspect"]);
    // Non-transactional idempotent command gets nonTxRetryAspect, NOT txAuditAspect
    expect(aspectsOf("ledger.notifyWebhook")).toEqual(["nonTxRetryAspect"]);
    // Excluded tag `env:sandbox` receives zero woven aspects
    expect(aspectsOf("GET /sandbox/admin/ping")).toEqual([]);
  }, 30_000);

  test("Slice 4: enforces SC4039 [Experimental] opt-in across modules/providers/root/aspects, SC4217 outbound dependencies (+ QuickFix), SC4216 namingConventions, and synchronous AST per-rule SC4230 governance ratchets", async () => {
    // 1. SC4039 Experimental gate: blocks unapproved cross-module import, imported/root DI provider, and cross-module aspect; passes intra-module and with allowExperimental
    const experimentalBaseFiles: Record<string, string> = {
      "src/labs/experimental-aspect.ts": `
import { defineStaticAspect } from "@supacloud/app";

export const experimentalTraceAspect = defineStaticAspect(
  {
    effectKind: "observer",
    role: "telemetry",
    experimental: "Tracing v2 wire format unstable",
  },
  async (_ctx, next) => next(),
);
`,
      "src/labs/ai-labs.module.ts": `
import { Controller, Get, Injectable, Module } from "@supacloud/app";
import { experimentalTraceAspect } from "./experimental-aspect";

@Injectable({ experimental: "Prompt ranker weights changing weekly" })
export class ExperimentalRankerService {}

@Injectable({ providedIn: "root", experimental: "Global vector cache preview" })
export class ExperimentalRootVectorCache {}

@Controller("/labs")
export class LabsController {
  constructor(readonly localRanker: ExperimentalRankerService) {}

  @Get("/ping", { auth: "public", effect: false, aspects: [experimentalTraceAspect] })
  ping() {
    return { ok: true };
  }
}

@Module({
  name: "ai-labs",
  experimental: "AI Labs preview module",
  providers: [ExperimentalRankerService, ExperimentalRootVectorCache],
  controllers: [LabsController],
  exports: [ExperimentalRankerService],
})
export class AiLabsModule {}
`,
    };

    const blockedExperimental = await runAspectTestScenario({
      files: {
        ...experimentalBaseFiles,
        "src/checkout/checkout.module.ts": `
import { Controller, Get, Injectable, Module } from "@supacloud/app";
import {
  AiLabsModule,
  ExperimentalRankerService,
  ExperimentalRootVectorCache,
} from "../labs/ai-labs.module";
import { experimentalTraceAspect } from "../labs/experimental-aspect";

@Injectable()
export class CheckoutScoringAdapter {
  constructor(
    readonly ranker: ExperimentalRankerService,
    readonly rootCache: ExperimentalRootVectorCache,
  ) {}
}

@Controller("/checkout")
export class CheckoutController {
  constructor(readonly scoring: CheckoutScoringAdapter) {}

  @Get("/quote", { auth: "public", effect: false, aspects: [experimentalTraceAspect] })
  quote() {
    return { ok: true };
  }
}

@Module({
  name: "checkout",
  imports: [AiLabsModule],
  providers: [CheckoutScoringAdapter],
  controllers: [CheckoutController],
})
export class CheckoutModule {}
`,
      },
    });

    expect(blockedExperimental.ok).toBe(false);
    const sc4039ForCheckout = blockedExperimental.diagnostics.filter(
      (d) => d.errorCode === "SC4039" && d.file?.includes("checkout"),
    );
    // Fires for experimental module AiLabsModule, imported provider ExperimentalRankerService, root provider ExperimentalRootVectorCache, and aspect experimentalTraceAspect — while intra-module AiLabsModule has 0 SC4039!
    expect(sc4039ForCheckout.length).toBeGreaterThanOrEqual(4);
    expect(
      blockedExperimental.diagnostics.filter((d) => d.errorCode === "SC4039" && d.file?.includes("ai-labs")),
    ).toEqual([]);

    // Adding explicit allowExperimental clears all SC4039 errors
    const optedInExperimental = await runAspectTestScenario({
      files: {
        ...experimentalBaseFiles,
        "src/checkout/checkout.module.ts": `
import { Controller, Get, Injectable, Module } from "@supacloud/app";
import {
  AiLabsModule,
  ExperimentalRankerService,
  ExperimentalRootVectorCache,
} from "../labs/ai-labs.module";
import { experimentalTraceAspect } from "../labs/experimental-aspect";

@Injectable()
export class CheckoutScoringAdapter {
  constructor(
    readonly ranker: ExperimentalRankerService,
    readonly rootCache: ExperimentalRootVectorCache,
  ) {}
}

@Controller("/checkout")
export class CheckoutController {
  constructor(readonly scoring: CheckoutScoringAdapter) {}

  @Get("/quote", { auth: "public", effect: false, aspects: [experimentalTraceAspect] })
  quote() {
    return { ok: true };
  }
}

@Module({
  name: "checkout",
  allowExperimental: [
    "ai-labs",
    "ExperimentalRankerService",
    "ExperimentalRootVectorCache",
    "experimentalTraceAspect",
  ],
  imports: [AiLabsModule],
  providers: [CheckoutScoringAdapter],
  controllers: [CheckoutController],
})
export class CheckoutModule {}
`,
      },
    });
    expect(optedInExperimental.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(optedInExperimental.ok).toBe(true);

    // Semantic snapshot records experimental & allowExperimental changes deterministically
    const snapBlocked = createSemanticSnapshot(blockedExperimental.graph);
    const snapOptedIn = createSemanticSnapshot(optedInExperimental.graph);
    const semDiff = diffSemanticSnapshots(snapBlocked, snapOptedIn);
    expect(semDiff.changes.some((c) => c.id === "module:checkout" && c.reasons.some((r) => r.includes("allowExperimental")))).toBe(true);

    // 2. SC4217 outbound module dependencies (+ remove_module_import QuickFix) and SC4216 namingConventions
    const govRoot = await makeTempDir("supacloud-metalama-phase5-gov-");
    linkWorkspacePackages(govRoot);
    await writeFile(
      join(govRoot, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            experimentalDecorators: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    mkdirSync(join(govRoot, "src/legacy"), { recursive: true });
    mkdirSync(join(govRoot, "src/billing"), { recursive: true });
    await writeFile(
      join(govRoot, "src/legacy/legacy.module.ts"),
      `
import { Module } from "@supacloud/app";

@Module({
  name: "legacy-soap",
  tags: ["tier:legacy"],
})
export class LegacySoapModule {}
`,
      "utf8",
    );
    const billingPath = join(govRoot, "src/billing/billing.module.ts");
    await writeFile(
      billingPath,
      `
import { Command, Controller, Get, Injectable, Module, defineModuleFabric } from "@supacloud/app";
import { LegacySoapModule } from "../legacy/legacy.module";

@Injectable()
@Command({
  name: "wrongPrefix.charge",
  permission: "billing:charge",
})
export class BadChargeHandler {
  async execute() {
    return { ok: true };
  }
}

@Controller("/wrong-prefix")
export class BillingResource {
  @Get("/ping", { auth: "public", effect: false })
  ping() {
    return { ok: true };
  }
}

@Module({
  name: "billing",
  imports: [LegacySoapModule],
  providers: [BadChargeHandler],
  controllers: [BillingResource],
  commands: [BadChargeHandler],
  fabric: defineModuleFabric({
    verify: {
      forbidDependOnModules: ["legacy-soap"],
      forbidDependOnModulesWithTags: ["tier:legacy"],
      namingConventions: {
        controllerClassPattern: "Controller$",
        commandClassPattern: "Command$",
        commandNamePrefixMode: "module",
        routePathPrefix: "/billing",
      },
    },
  }),
})
export class BillingModule {}
`,
      "utf8",
    );

    const govCompiled = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
        }),
        govRoot,
      ),
    );
    const sc4217 = govCompiled.diagnostics.find((d) => d.errorCode === "SC4217" && d.fix?.type === "remove_module_import")!;
    expect(sc4217).toBeDefined();
    const sc4216List = govCompiled.diagnostics.filter((d) => d.errorCode === "SC4216");
    // Fires for BillingResource (Controller$), BadChargeHandler (Command$), wrongPrefix.charge (billing.), and /wrong-prefix/ping (/billing)
    expect(sc4216List).toHaveLength(4);

    // Apply remove_module_import QuickFix from SC4217 and verify clean removal
    const previewFix = await applyDiagnosticFix(sc4217.fix!, {
      rootDir: join(govRoot, "src"),
      dryRun: true,
    });
    expect(previewFix.changed).toBe(true);
    expect(previewFix.content).not.toContain("imports: [LegacySoapModule]");

    // 3. Synchronous AST-level per-rule SC4230 governance ratchet
    const baseConfigText = `
import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  governance: "standard",
  defaultAspects: {
    route: [
      { name: "traceAspect", from: "./src/aspects/trace.ts" },
      { name: "rateAspect", from: "./src/aspects/rate.ts" },
    ],
  },
  architectureRules: [
    { id: "no-axios", kind: "forbid-import", forbidPattern: "^axios$" },
    { id: "no-moment", kind: "forbid-import", forbidPattern: "^moment$" },
  ],
  aspectPolicies: [
    { id: "pol-a", target: "route", aspect: { name: "aAspect", from: "./src/a.ts" } },
    { id: "pol-b", target: "command", aspect: { name: "bAspect", from: "./src/b.ts" } },
  ],
  aspectRules: {
    traceAspect: { before: ["rateAspect"] },
    rateAspect: { eligibility: { requireAuth: true } },
  },
  fabrics: [
    {
      id: "pci-fabric",
      match: { tags: ["tier:pci"] },
      verify: {
        forbidControllerWriteSql: true,
        forbidDependOnModules: ["legacy-soap"],
        namingConventions: { controllerClassPattern: "Controller$" },
      },
      weave: [
        { id: "pci-w1", target: "route", aspect: { name: "pciGuard", from: "./src/pci.ts" } },
        { id: "pci-w2", target: "command", aspect: { name: "pciAudit", from: "./src/pci.ts" } },
      ],
    },
    {
      id: "pii-fabric",
      match: { tags: ["tier:pii"] },
      weave: [
        { id: "pii-w1", target: "route", aspect: { name: "piiRedact", from: "./src/pii.ts" } },
      ],
    },
  ],
});
`;

    // 3a. Purely additive changes (enterprise promotion + extra fabric + extra policy + extra rule) MUST PASS
    const additiveConfigText = baseConfigText
      .replace('governance: "standard"', 'governance: "enterprise"')
      .replace(
        '{ id: "no-moment", kind: "forbid-import", forbidPattern: "^moment$" },',
        '{ id: "no-moment", kind: "forbid-import", forbidPattern: "^moment$" },\n    { id: "no-lodash", kind: "forbid-import", forbidPattern: "^lodash$" },',
      );
    expect(
      checkGovernanceRatchet({
        baseConfigSource: baseConfigText,
        currentConfigSource: additiveConfigText,
      }).ok,
    ).toBe(true);

    // 3b. Partial deletions / weakenings inside non-empty collections MUST ALL FAIL with SC4230
    const piiFabricBlock = [
      "    {",
      '      id: "pii-fabric",',
      '      match: { tags: ["tier:pii"] },',
      "      weave: [",
      '        { id: "pii-w1", target: "route", aspect: { name: "piiRedact", from: "./src/pii.ts" } },',
      "      ],",
      "    },",
    ].join("\n");

    const partialMutations: Array<{ label: string; mutated: string; expectedSubstring: string }> = [
      {
        label: "deleting 1 of 2 fabrics (pii-fabric)",
        mutated: baseConfigText.replace(piiFabricBlock, ""),
        expectedSubstring: 'fabrics entry "pii-fabric"',
      },
      {
        label: "deleting 1 of 2 weave rules inside pci-fabric (pci-w2)",
        mutated: baseConfigText.replace(
          '{ id: "pci-w2", target: "command", aspect: { name: "pciAudit", from: "./src/pci.ts" } },',
          "",
        ),
        expectedSubstring: 'weave rule "pci-w2"',
      },
      {
        label: "weakening pci-fabric verify.forbidControllerWriteSql to false",
        mutated: baseConfigText.replace(
          "forbidControllerWriteSql: true",
          "forbidControllerWriteSql: false",
        ),
        expectedSubstring: "forbidControllerWriteSql",
      },
      {
        label: "removing pci-fabric verify.namingConventions",
        mutated: baseConfigText.replace(
          'namingConventions: { controllerClassPattern: "Controller$" },',
          "",
        ),
        expectedSubstring: "namingConventions",
      },
      {
        label: "deleting 1 of 2 aspectPolicies (pol-b)",
        mutated: baseConfigText.replace(
          '{ id: "pol-b", target: "command", aspect: { name: "bAspect", from: "./src/b.ts" } },',
          "",
        ),
        expectedSubstring: '"pol-b"',
      },
      {
        label: "deleting 1 of 2 aspectRules keys (rateAspect)",
        mutated: baseConfigText.replace(
          'rateAspect: { eligibility: { requireAuth: true } },',
          "",
        ),
        expectedSubstring: '"rateAspect"',
      },
      {
        label: "deleting 1 of 2 defaultAspects.route entries (rateAspect)",
        mutated: baseConfigText.replace(
          '{ name: "rateAspect", from: "./src/aspects/rate.ts" },',
          "",
        ),
        expectedSubstring: "defaultAspects.route",
      },
      {
        label: "deleting 1 of 2 architectureRules entries (no-moment)",
        mutated: baseConfigText.replace(
          '{ id: "no-moment", kind: "forbid-import", forbidPattern: "^moment$" },',
          "",
        ),
        expectedSubstring: '"no-moment"',
      },
    ];

    for (const testCase of partialMutations) {
      expect(testCase.mutated).not.toBe(baseConfigText);
      const res = checkGovernanceRatchet({
        baseConfigSource: baseConfigText,
        currentConfigSource: testCase.mutated,
      });
      expect(res.ok).toBe(false);
      expect(
        res.diagnostics.some(
          (d) => d.errorCode === "SC4230" && d.message.includes(testCase.expectedSubstring),
        ),
      ).toBe(true);
    }
  }, 35_000);
});
