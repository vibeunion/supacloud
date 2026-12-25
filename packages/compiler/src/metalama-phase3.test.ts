import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  classifyAspectPipelineExecutionMode,
  formatAspectTestSnapshot,
  runAspectTestScenario,
} from "./aspect-testing";
import { compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig } from "./config";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { formatAspectInspectionText, inspectApplicationAspects } from "./inspect";
import { SupaCloudLanguageServer, renderExpandedStaticPipeline, type JsonRpcNotification } from "./lsp";
import { createSemanticSnapshot } from "./semantic";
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

describe("Metalama Phase-3 Alignment: Boundary Advice, Parameterized Static Factories, Colocated Module Fabrics, AspectTesting, LSP & Governance Ratchet", () => {
  test("compiles, deduplicates, unrolls, bundles zero-eval, and executes defineBoundaryAdvice, defineStaticAspectFactory, and colocated defineModuleFabric with real @supacloud/app contracts", async () => {
    const scenarioFiles: Record<string, string> = {
      "src/aspects/phase3-aspects.ts": `
import {
  defineBoundaryAdvice,
  defineStaticAspectFactory,
} from "@supacloud/app";

export const lifecycleLog: string[] = [];

export const boundaryAuditObserver = defineBoundaryAdvice({
  role: "telemetry",
  order: { before: ["quotaGuardFactory", "createRedactionAspect"] },
  stateful: { reason: "Test fixture records boundary lifecycle events in lifecycleLog." },
  afterSuccess(ctx, result) {
    lifecycleLog.push(\`observer:ok:\${ctx.name}:\${typeof result}\`);
  },
  afterError(ctx, error) {
    lifecycleLog.push(\`observer:err:\${ctx.name}:\${error instanceof Error ? error.message : String(error)}\`);
  },
  finally(ctx) {
    lifecycleLog.push(\`observer:finally:\${ctx.name}:\${ctx.target?.module ?? "none"}\`);
  },
});

export const boundaryHeaderGuard = defineBoundaryAdvice({
  role: "authz",
  stateful: { reason: "Test fixture records boundary lifecycle events in lifecycleLog." },
  before(ctx) {
    lifecycleLog.push(\`guard:before:\${ctx.name}\`);
    const payload = ctx.input;
    if (typeof payload === "object" && payload !== null && "deny" in payload && payload.deny === true) {
      throw new Error("BOUNDARY_DENIED");
    }
  },
  afterError(ctx, err) {
    lifecycleLog.push(\`guard:err:\${ctx.name}:\${err instanceof Error ? err.message : String(err)}\`);
  },
  finally(ctx) {
    lifecycleLog.push(\`guard:finally:\${ctx.name}\`);
  },
});

export interface QuotaFactoryConfig {
  readonly maxCalls: number;
  readonly tier: string;
}

export const quotaGuardFactory = defineStaticAspectFactory<QuotaFactoryConfig>(
  {
    effectKind: "guard",
    role: "backpressure",
    stateful: { reason: "Test fixture keeps per-aspect invocation counters and logs quota events." },
  },
  (cfg) => {
    let seen: number = 0;
    return async (ctx, next) => {
      seen += 1;
      lifecycleLog.push(\`quota:\${cfg.tier}:\${seen}/\${cfg.maxCalls}:\${ctx.name}\`);
      if (seen > cfg.maxCalls) {
        throw new Error(\`QUOTA_EXCEEDED:\${cfg.tier}\`);
      }
      return await next();
    };
  },
);
`,
      "src/features/settlements/settlements.module.ts": `
import {
  Command,
  Controller,
  Get,
  Injectable,
  Module,
  Post,
  defineModuleFabric,
} from "@supacloud/app";
import { createRedactionAspect } from "@supacloud/app/aspects";
import {
  boundaryAuditObserver,
  boundaryHeaderGuard,
  quotaGuardFactory,
} from "../../aspects/phase3-aspects";

const GOLD_QUOTA_REORDERED = { tier: "gold", maxCalls: 2 } as const;

export const settlementsFabric = defineModuleFabric({
  importers: {
    onlyModules: ["treasury"],
    forbidModulesWithTags: ["tier:public-edge"],
  },
  verify: {
    scope: "module-and-importers",
    forbidImports: ["forbidden-raw-pg-driver"],
  },
  weave: [
    {
      id: "settlements-audit",
      target: "route",
      aspect: boundaryAuditObserver,
    },
    {
      id: "settlements-log-redaction-observer",
      target: "route",
      aspect: createRedactionAspect({ fields: [], redactResponse: false }),
    },
    {
      id: "settlements-default-quota",
      target: "route",
      aspect: quotaGuardFactory({ maxCalls: 5, tier: "default" }),
    },
    {
      id: "settlements-cmd-advice",
      target: "command",
      aspect: boundaryHeaderGuard,
    },
  ],
});

@Injectable()
@Command({
  name: "settlements.capture",
  permission: "settlements:capture",
  transaction: "required",
  idempotency: "required",
  audit: "settlements.captured",
  aspects: [boundaryAuditObserver],
})
export class CaptureSettlementCommand {
  async execute(input: { readonly amountCents: number; readonly deny?: boolean }) {
    return { settled: true, nested: { amountCents: input.amountCents } };
  }
}

@Controller("/settlements")
export class SettlementsController {
  @Get("/vip-a", {
    auth: "authenticated",
    effect: false,
    aspects: [quotaGuardFactory({ maxCalls: 2, tier: "gold" }), boundaryHeaderGuard],
  })
  async listVipA() {
    return { route: "vip-a" };
  }

  @Get("/vip-b", {
    auth: "authenticated",
    effect: false,
    aspects: [quotaGuardFactory(GOLD_QUOTA_REORDERED)],
  })
  async listVipB() {
    return { route: "vip-b" };
  }

  @Get("/standard", {
    auth: "authenticated",
    effect: false,
  })
  async listStandard() {
    return { route: "standard" };
  }

  @Post("/capture", {
    permission: "settlements:capture",
    command: CaptureSettlementCommand,
  })
  async capture() {
    return { ok: true };
  }
}

@Module({
  name: "settlements",
  tags: ["domain:finance", "type:data-access"],
  fabric: settlementsFabric,
  providers: [CaptureSettlementCommand],
  controllers: [SettlementsController],
  commands: [CaptureSettlementCommand],
})
export class SettlementsModule {}
`,
      "src/features/treasury/treasury.module.ts": `
import { Module } from "@supacloud/app";
import { SettlementsModule } from "../settlements/settlements.module";

@Module({
  name: "treasury",
  tags: ["domain:finance", "type:feature"],
  imports: [SettlementsModule],
})
export class TreasuryModule {}
`,
    };

    const scenario = await runAspectTestScenario({ files: scenarioFiles });
    const errors = scenario.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);
    expect(scenario.ok).toBe(true);
    expect(scenario.applicationCode).toBeDefined();
    const appCode = scenario.applicationCode!;

    // 1. Verify executionMode classification & createRedactionAspect({ redactResponse: false }) -> observer refinement
    const vipATarget = scenario.targets.find((t) => t.operation === "GET /settlements/vip-a")!;
    expect(vipATarget.executionMode).toBe("monomorphic-unrolled");
    expect(vipATarget.aspects.map((a) => ({
      name: a.name,
      declaredBy: a.declaredBy,
      effectKind: a.effectKind,
      factoryArgs: a.factoryArgs,
    }))).toEqual([
      {
        name: "boundaryAuditObserver",
        declaredBy: "moduleFabric",
        effectKind: "observer",
        factoryArgs: undefined,
      },
      {
        name: "createRedactionAspect",
        declaredBy: "moduleFabric",
        effectKind: "observer",
        factoryArgs: [{ fields: [], redactResponse: false }],
      },
      {
        name: "quotaGuardFactory",
        declaredBy: "route",
        effectKind: "guard",
        factoryArgs: [{ maxCalls: 2, tier: "gold" }],
      },
      {
        name: "boundaryHeaderGuard",
        declaredBy: "route",
        effectKind: "guard",
        factoryArgs: undefined,
      },
    ]);

    const standardTarget = scenario.targets.find((t) => t.operation === "GET /settlements/standard")!;
    expect(standardTarget.executionMode).toBe("monomorphic-unrolled");
    expect(standardTarget.aspects.find((a) => a.name === "quotaGuardFactory")?.factoryArgs).toEqual([
      { maxCalls: 5, tier: "default" },
    ]);

    const captureCmdTarget = scenario.targets.find(
      (t) => t.kind === "command" && t.operation === "settlements.capture",
    )!;
    expect(captureCmdTarget.executionMode).toBe("strict-ledger");

    // 2. Canonical factory argument deduplication: vip-a and vip-b share one hoisted gold constant + one default constant
    const goldConstMatches = appCode.match(/const __configuredAspect_Settlements_quotaGuardFactory_[0-9a-f]{8}/g) ?? [];
    expect(goldConstMatches).toHaveLength(2);

    // 3. Snapshot, inspect text, and LSP static expansion formatting
    expect(scenario.snapshot).toContain("Colocated Module Fabrics (1):");
    expect(scenario.snapshot).toContain(
      'module "settlements": importers(onlyModules=[treasury]; forbidTags=[tier:public-edge]) | verify(scope=module-and-importers) | weave(4 rule(s))',
    );
    expect(scenario.snapshot).toContain(
      'quotaGuardFactory({"maxCalls":2,"tier":"gold"}) [explicit/route] {effect=guard, role=backpressure}',
    );

    const inspectText = formatAspectInspectionText(inspectApplicationAspects(scenario.graph));
    expect(inspectText).toContain("moduleFabric:module:settlements");
    expect(inspectText).toContain('quotaGuardFactory({"maxCalls":2,"tier":"gold"})');

    const lspPreview = renderExpandedStaticPipeline(scenario.graph, "SettlementsController");
    expect(lspPreview).toContain('quotaGuardFactory({"maxCalls":2,"tier":"gold"})');
    expect(lspPreview).toContain("policy/moduleFabric:module:settlements");

    // 4. Execute generated application.ts at runtime AND verify self-contained Zero-Eval AOT bundle
    const execRoot = await makeTempDir("supacloud-metalama-phase3-exec-");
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

    const { mkdirSync, symlinkSync } = await import("node:fs");
    mkdirSync(join(execRoot, "node_modules/@supacloud"), { recursive: true });
    symlinkSync(join(import.meta.dir, "../../app"), join(execRoot, "node_modules/@supacloud/app"));
    symlinkSync(join(import.meta.dir, "../../contracts"), join(execRoot, "node_modules/@supacloud/contracts"));

    for (const [rel, content] of Object.entries(scenarioFiles)) {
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
        }),
        execRoot,
      ),
    );
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const generatedAppFile = join(execRoot, "generated/application.ts");
    const buildOut = await Bun.build({
      entrypoints: [generatedAppFile],
      target: "bun",
      format: "esm",
    });
    expect(buildOut.success).toBe(true);
    const bundledJs = await buildOut.outputs[0]!.text();
    const zeroEvalSummary = verifySelfContainedZeroEvalBundle(bundledJs, {
      label: "metalama-phase3-generated-application",
    });
    expect(Array.isArray(zeroEvalSummary.runtimeImports)).toBe(true);

    const aspectsRuntime = (await import(
      pathToFileURL(join(execRoot, "src/aspects/phase3-aspects.ts")).href
    )) as { lifecycleLog: string[] };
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
            method: string;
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

    const settlementsMod = generatedRuntime
      .createCompiledModules()
      .find((m) => m.name === "settlements")!;
    const services = settlementsMod.createServices({}, {});
    const vipARoute = settlementsMod.controllers[0]!.routes.find((r) => r.path === "/vip-a")!;
    const vipBRoute = settlementsMod.controllers[0]!.routes.find((r) => r.path === "/vip-b")!;

    const resA = await vipARoute.aspectPipeline!(
      { kind: "route", name: "GET /settlements/vip-a", input: {}, services },
      () => ({ route: "vip-a" }),
    );
    expect(resA).toEqual({ route: "vip-a" });

    const resB = await vipBRoute.aspectPipeline!(
      { kind: "route", name: "GET /settlements/vip-b", input: {}, services },
      () => ({ route: "vip-b" }),
    );
    expect(resB).toEqual({ route: "vip-b" });

    await expect(
      vipARoute.aspectPipeline!(
        { kind: "route", name: "GET /settlements/vip-a", input: {}, services },
        () => ({ route: "unreachable" }),
      ),
    ).rejects.toThrow("QUOTA_EXCEEDED:gold");

    expect(aspectsRuntime.lifecycleLog).toContain("quota:gold:1/2:GET /settlements/vip-a");
    expect(aspectsRuntime.lifecycleLog).toContain("quota:gold:2/2:GET /settlements/vip-b");
    expect(aspectsRuntime.lifecycleLog).toContain("observer:err:GET /settlements/vip-a:QUOTA_EXCEEDED:gold");
    expect(aspectsRuntime.lifecycleLog).toContain("observer:finally:GET /settlements/vip-a:settlements");

    aspectsRuntime.lifecycleLog.length = 0;
    const captureCmd = settlementsMod.commands.find((c) => c.name === "settlements.capture")!;

    await expect(
      captureCmd.aspectPipeline!(
        { kind: "command", name: "settlements.capture", input: { amountCents: 100, deny: true }, services },
        () => ({ settled: true }),
      ),
    ).rejects.toThrow("BOUNDARY_DENIED");
    expect(aspectsRuntime.lifecycleLog).toEqual([
      "guard:before:settlements.capture",
      "guard:err:settlements.capture:BOUNDARY_DENIED",
      "guard:finally:settlements.capture",
    ]);

    aspectsRuntime.lifecycleLog.length = 0;
    const rawCmdResult = { settled: true, nested: { amountCents: 2500 } };
    const finalCmdResult = await captureCmd.aspectPipeline!(
      { kind: "command", name: "settlements.capture", input: { amountCents: 2500 }, services },
      () => rawCmdResult,
    );
    expect(finalCmdResult).toBe(rawCmdResult);
    expect(Object.isFrozen(rawCmdResult)).toBe(true);
    expect(Object.isFrozen(rawCmdResult.nested)).toBe(true);
    expect(aspectsRuntime.lifecycleLog).toEqual([
      "guard:before:settlements.capture",
      "observer:ok:settlements.capture:object",
      "observer:finally:settlements.capture:settlements",
      "guard:finally:settlements.capture",
    ]);
  }, 30_000);

  test("enforces SC4037 fabric importer boundaries, colocated fabric.verify (SC4201/SC4209), and parameterized factory diagnostics (SC4010, SC4011, SC4033)", async () => {
    // Part A1: Colocated fabric importer boundary violation (SC4037 blocks stage-1 static compilation)
    const importerViolationScenario = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultSignerService {}

@Module({
  name: "vault",
  tags: ["domain:security", "type:data-access"],
  providers: [VaultSignerService],
  exports: [VaultSignerService],
  fabric: defineModuleFabric({
    importers: {
      onlyModules: ["payments"],
      onlyModulesWithTags: ["tier:pci"],
      forbidModulesWithTags: ["tier:public-edge"],
      message: "Vault keys are restricted to PCI payment modules",
    },
  }),
})
export class VaultModule {}
`,
        "src/marketing/marketing.module.ts": `
import { Module } from "@supacloud/app";
import { VaultModule } from "../vault/vault.module";

@Module({
  name: "marketing",
  tags: ["tier:public-edge", "type:feature"],
  imports: [VaultModule],
})
export class MarketingModule {}
`,
      },
    });

    expect(importerViolationScenario.ok).toBe(false);
    const sc4037List = importerViolationScenario.diagnostics.filter((d) => d.errorCode === "SC4037");
    expect(sc4037List).toHaveLength(3);
    expect(sc4037List.some((d) => d.message.includes("onlyModules"))).toBe(true);
    expect(sc4037List.some((d) => d.message.includes("onlyModulesWithTags"))).toBe(true);
    expect(sc4037List.some((d) => d.message.includes("forbidModulesWithTags"))).toBe(true);

    // Part A2: Authorized importer violates VaultModule's colocated fabric.verify (scope: "module-and-importers" -> SC4201 + SC4209)
    const importerVerifyScenario = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultSignerService {}

@Module({
  name: "vault",
  tags: ["domain:security", "type:data-access"],
  providers: [VaultSignerService],
  exports: [VaultSignerService],
  fabric: defineModuleFabric({
    importers: {
      onlyModules: ["payments"],
      onlyModulesWithTags: ["tier:pci"],
    },
    verify: {
      scope: "module-and-importers",
      forbidImports: ["untrusted-third-party-sdk"],
      forbidUnguardedMutationRoute: true,
    },
  }),
})
export class VaultModule {}
`,
        "src/payments/untrusted-third-party-sdk.ts": `
export const sdkVersion = "1.0.0";
`,
        "src/payments/payments.module.ts": `
import { Controller, Module, Post } from "@supacloud/app";
import { VaultModule } from "../vault/vault.module";
import { sdkVersion } from "./untrusted-third-party-sdk";

@Controller("/payments")
export class PaymentsController {
  @Post("/raw-charge", { auth: "authenticated" })
  async rawCharge() {
    return { sdkVersion };
  }
}

@Module({
  name: "payments",
  tags: ["tier:pci", "type:feature"],
  imports: [VaultModule],
  controllers: [PaymentsController],
})
export class PaymentsModule {}
`,
      },
    });

    expect(importerVerifyScenario.ok).toBe(false);
    const verifyErrorCodes = importerVerifyScenario.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => d.errorCode);
    expect(verifyErrorCodes).toContain("SC4201");
    expect(verifyErrorCodes).toContain("SC4209");

    // Part B: Parameterized static factory misuse diagnostics (SC4010 dynamic args, SC4011 uncalled factory, SC4033 arg conflict)
    const factoryDiagScenario = await runAspectTestScenario({
      config: defineSupacloudConfig({
        aspectPolicies: [
          {
            id: "policy-quota-low",
            target: "route",
            aspect: { name: "quotaFactory", from: "./aspects/factories.ts", args: [{ limit: 5 }] },
            match: { modules: ["orders"] },
          },
          {
            id: "policy-quota-high",
            target: "route",
            aspect: { name: "quotaFactory", from: "./aspects/factories.ts", args: [{ limit: 50 }] },
            match: { tags: ["domain:commerce"] },
          },
        ],
      }),
      files: {
        "src/aspects/factories.ts": `
import { defineStaticAspect, defineStaticAspectFactory } from "@supacloud/app";

export const quotaFactory = defineStaticAspectFactory<{ readonly limit: number }>(
  { effectKind: "guard", role: "backpressure" },
  (_cfg) => async (_ctx, next) => await next(),
);

export const plainObserverAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (_ctx, next) => await next(),
);
`,
        "src/orders/orders.module.ts": `
import { Controller, Get, Module } from "@supacloud/app";
import { plainObserverAspect, quotaFactory } from "../aspects/factories";

let runtimeLimit = 10;

@Controller("/orders")
export class OrdersController {
  @Get("/dynamic-arg", {
    auth: "authenticated",
    effect: false,
    aspects: [quotaFactory({ limit: runtimeLimit })],
  })
  async dynamicArg() {
    return { ok: true };
  }

  @Get("/uncalled-factory", {
    auth: "authenticated",
    effect: false,
    aspects: [quotaFactory as unknown as typeof plainObserverAspect],
  })
  async uncalledFactory() {
    return { ok: true };
  }

  @Get("/policy-conflict", {
    auth: "authenticated",
    effect: false,
  })
  async policyConflict() {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  tags: ["domain:commerce"],
  controllers: [OrdersController],
})
export class OrdersModule {}
`,
      },
    });

    expect(factoryDiagScenario.ok).toBe(false);
    const errorCodesB = factoryDiagScenario.diagnostics
      .filter((d) => d.severity === "error")
      .map((d) => d.errorCode);
    expect(errorCodesB).toContain("SC4010");
    expect(errorCodesB).toContain("SC4011");
    expect(errorCodesB).toContain("SC4033");
    const sc4033 = factoryDiagScenario.diagnostics.find((d) => d.errorCode === "SC4033")!;
    expect(sc4033.message).toContain('args: [{"limit":5}] vs [{"limit":50}]');
  }, 30_000);

  test("tracks factoryArgs and colocated module.fabric in semantic snapshots, live LSP diagnostics, and SC4230 governance ratchets", async () => {
    const baseScenario = await runAspectTestScenario({
      files: {
        "src/aspects/rate.ts": `
import { defineStaticAspectFactory } from "@supacloud/app";

export const rateAspect = defineStaticAspectFactory<{ readonly rpm: number }>(
  { effectKind: "guard", role: "backpressure" },
  (_cfg) => async (_ctx, next) => await next(),
);
`,
        "src/catalog/catalog.module.ts": `
import { Controller, Get, Module, defineModuleFabric } from "@supacloud/app";
import { rateAspect } from "../aspects/rate";

@Controller("/catalog")
export class CatalogController {
  @Get("/", {
    auth: "public",
    effect: false,
    aspects: [rateAspect({ rpm: 100 })],
  })
  async list() {
    return [];
  }
}

@Module({
  name: "catalog",
  fabric: defineModuleFabric({
    importers: { onlyModules: ["storefront"] },
    verify: { forbidImports: ["internal-admin-db"] },
  }),
  controllers: [CatalogController],
})
export class CatalogModule {}
`,
      },
    });
    expect(baseScenario.ok).toBe(true);

    const modifiedArgsScenario = await runAspectTestScenario({
      files: {
        "src/aspects/rate.ts": `
import { defineStaticAspectFactory } from "@supacloud/app";

export const rateAspect = defineStaticAspectFactory<{ readonly rpm: number }>(
  { effectKind: "guard", role: "backpressure" },
  (_cfg) => async (_ctx, next) => await next(),
);
`,
        "src/catalog/catalog.module.ts": `
import { Controller, Get, Module, defineModuleFabric } from "@supacloud/app";
import { rateAspect } from "../aspects/rate";

@Controller("/catalog")
export class CatalogController {
  @Get("/", {
    auth: "public",
    effect: false,
    aspects: [rateAspect({ rpm: 250 })],
  })
  async list() {
    return [];
  }
}

@Module({
  name: "catalog",
  fabric: defineModuleFabric({
    importers: { onlyModules: ["storefront"] },
    verify: { forbidImports: ["internal-admin-db"] },
  }),
  controllers: [CatalogController],
})
export class CatalogModule {}
`,
      },
    });
    expect(modifiedArgsScenario.ok).toBe(true);

    const strippedFabricScenario = await runAspectTestScenario({
      files: {
        "src/aspects/rate.ts": `
import { defineStaticAspectFactory } from "@supacloud/app";

export const rateAspect = defineStaticAspectFactory<{ readonly rpm: number }>(
  { effectKind: "guard", role: "backpressure" },
  (_cfg) => async (_ctx, next) => await next(),
);
`,
        "src/catalog/catalog.module.ts": `
import { Controller, Get, Module } from "@supacloud/app";
import { rateAspect } from "../aspects/rate";

@Controller("/catalog")
export class CatalogController {
  @Get("/", {
    auth: "public",
    effect: false,
    aspects: [rateAspect({ rpm: 100 })],
  })
  async list() {
    return [];
  }
}

@Module({
  name: "catalog",
  controllers: [CatalogController],
})
export class CatalogModule {}
`,
      },
    });
    expect(strippedFabricScenario.ok).toBe(true);

    // 1. Semantic snapshot hashes change when factoryArgs or colocated module.fabric changes
    const snapBase = createSemanticSnapshot(baseScenario.graph);
    const snapModifiedArgs = createSemanticSnapshot(modifiedArgsScenario.graph);
    const snapStrippedFabric = createSemanticSnapshot(strippedFabricScenario.graph);
    expect(snapBase.semanticHash).not.toBe(snapModifiedArgs.semanticHash);
    expect(snapBase.semanticHash).not.toBe(snapStrippedFabric.semanticHash);

    // 2. Governance Ratchet (SC4230) rejects removing fabrics/aspectPolicies/aspectRules or colocated module.fabric
    const configRatchet = checkGovernanceRatchet({
      baseConfigSource: `
export default defineSupacloudConfig({
  governance: "standard",
  aspectRules: { auditAspect: { before: ["rateAspect"] } },
  aspectPolicies: [{ id: "p1", target: "route", aspect: { name: "auditAspect", from: "./a.ts" } }],
  fabrics: [{ id: "f1", match: { modules: ["catalog"] }, verify: { forbidImports: ["raw-pg"] } }],
});
`,
      currentConfigSource: `
export default defineSupacloudConfig({
  governance: "standard",
});
`,
      baseGraph: baseScenario.graph,
      currentGraph: strippedFabricScenario.graph,
    });

    expect(configRatchet.ok).toBe(false);
    const sc4230Messages = configRatchet.diagnostics
      .filter((d) => d.errorCode === "SC4230")
      .map((d) => d.message);
    expect(sc4230Messages.some((m) => m.includes("fabrics"))).toBe(true);
    expect(sc4230Messages.some((m) => m.includes("aspectPolicies"))).toBe(true);
    expect(sc4230Messages.some((m) => m.includes("aspectRules"))).toBe(true);
    expect(sc4230Messages.some((m) => m.includes('module "catalog"'))).toBe(true);

    // 3. Live SupaCloudLanguageServer publishes colocated fabric.verify SC4201 diagnostics on didOpen
    const lspRoot = await makeTempDir("supacloud-metalama-phase3-lsp-");
    const catalogFile = join(lspRoot, "src/catalog/catalog.module.ts");
    const badText = `import { db } from "./internal-admin-db";\nexport class CatalogController {}\n`;
    await writeFile(join(lspRoot, "tsconfig.json"), "{}", "utf8");

    const lspGraph = structuredClone(baseScenario.graph);
    lspGraph.modules[0]!.file = catalogFile;
    lspGraph.modules[0]!.controllers[0]!.file = catalogFile;

    const notifications: JsonRpcNotification[] = [];
    const server = new SupaCloudLanguageServer({
      rootDir: lspRoot,
      onNotification: (n) => notifications.push(n),
      analyze: async () => ({ graph: lspGraph, diagnostics: lspGraph.diagnostics ?? [] }),
    });
    await server.handleMessage({
      id: 1,
      method: "initialize",
      params: { rootUri: pathToFileURL(lspRoot).toString() },
    });
    await server.handleMessage({
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: pathToFileURL(catalogFile).toString(),
          languageId: "typescript",
          version: 1,
          text: badText,
        },
      },
    });

    const diagNotif = notifications.find((n) => n.method === "textDocument/publishDiagnostics");
    expect(diagNotif).toBeDefined();
    const published = (diagNotif!.params as { diagnostics: Array<{ code?: string; message: string }> }).diagnostics;
    expect(published.some((d) => d.code === "SC4201" && d.message.includes("internal-admin-db"))).toBe(true);

    expect(
      classifyAspectPipelineExecutionMode({
        kind: "route",
        moduleAspects: [],
        targetAspects: [],
      }),
    ).toBe("direct");
    expect(
      formatAspectTestSnapshot({
        diagnostics: [],
        targets: [],
      }),
    ).toContain("Targets (0):");
  }, 30_000);
});
