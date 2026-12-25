import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createApplicationDevelopmentContext,
  parseApplicationDevelopmentContext,
} from "./application-development";
import { runAspectTestScenario } from "./aspect-testing";
import { checkProject, compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig, loadSupacloudConfig } from "./config";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { SupaCloudLanguageServer, type JsonRpcNotification } from "./lsp";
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

describe("Metalama Phase-4 Convergence: Transitive/Re-Export/Root Fabric Boundaries, Parameterized DI Aspect Factories, LSP/CLI Woven Parity & Fabric QuickFixes", () => {
  test("compiles, deduplicates, typechecks, bundles zero-eval, and executes defineInjectableAspectFactory and defineStaticAspectFactory + defineInjectableAspect with distinct parameter tuples", async () => {
    const scenarioFiles: Record<string, string> = {
      "src/aspects/di-factories.ts": `
import {
  Injectable,
  InjectionToken,
  defineInjectableAspect,
  defineInjectableAspectFactory,
  defineStaticAspectFactory,
} from "@supacloud/app";

export const traceEvents: string[] = [];

@Injectable()
export class QuotaLedgerStore {
  private readonly counts = new Map<string, number>();

  increment(bucket: string): number {
    const next = (this.counts.get(bucket) ?? 0) + 1;
    this.counts.set(bucket, next);
    return next;
  }
}

export const REQUEST_TENANT_TIER = new InjectionToken<string>("REQUEST_TENANT_TIER", {
  scope: "request",
});

export interface TierQuotaConfig {
  readonly tier: string;
  readonly maxCalls: number;
}

export const tieredDiQuotaFactory = defineInjectableAspectFactory<
  TierQuotaConfig,
  [typeof QuotaLedgerStore, typeof REQUEST_TENANT_TIER]
>(
  {
    deps: [QuotaLedgerStore, REQUEST_TENANT_TIER],
    scope: "request",
    effectKind: "guard",
    role: "backpressure",
    stateful: { reason: "Test fixture records quota invocations in traceEvents." },
  },
  (cfg, store, runtimeTenant) => async (ctx, next) => {
    const count = store.increment(\`\${runtimeTenant}:\${cfg.tier}:\${ctx.name}\`);
    traceEvents.push(\`quota:\${runtimeTenant}:\${cfg.tier}:\${count}/\${cfg.maxCalls}:\${ctx.target?.module ?? "none"}\`);
    if (count > cfg.maxCalls) {
      throw new Error(\`DI_QUOTA_EXCEEDED:\${cfg.tier}:\${runtimeTenant}\`);
    }
    return await next();
  },
);

export const namespacedTelemetryFactory = defineStaticAspectFactory<{ readonly ns: string }>(
  {
    effectKind: "observer",
    role: "telemetry",
    order: { before: ["tieredDiQuotaFactory"] },
    stateful: { reason: "Test fixture records telemetry invocations in traceEvents." },
  },
  (cfg) =>
    defineInjectableAspect(
      {
        deps: [QuotaLedgerStore],
        scope: "application",
        effectKind: "observer",
        role: "telemetry",
        stateful: { reason: "Test fixture records telemetry invocations in traceEvents." },
      },
      (store) => async (ctx, next) => {
        const seq = store.increment(\`telemetry:\${cfg.ns}\`);
        traceEvents.push(\`telemetry:\${cfg.ns}:#\${seq}:\${ctx.name}\`);
        return await next();
      },
    ),
);
`,
      "src/orders/orders.module.ts": `
import {
  Command,
  Controller,
  Get,
  Injectable,
  Module,
  Post,
} from "@supacloud/app";
import {
  QuotaLedgerStore,
  REQUEST_TENANT_TIER,
  namespacedTelemetryFactory,
  tieredDiQuotaFactory,
} from "../aspects/di-factories";

let activeTenant: string = "tenant-alpha";
export function setActiveTenant(next: string): void {
  activeTenant = next;
}
export function resolveActiveTenant(): string {
  return activeTenant;
}

const FREE_QUOTA_ALT_KEY_ORDER = { maxCalls: 1, tier: "free" } as const;

@Injectable()
@Command({
  name: "orders.submit",
  permission: "orders:submit",
  transaction: "required",
  idempotency: "required",
  audit: "orders.submitted",
  aspects: [
    tieredDiQuotaFactory({ tier: "cmd", maxCalls: 2 }),
    namespacedTelemetryFactory({ ns: "orders.write" }),
  ],
})
export class SubmitOrderCommand {
  async execute(input: { readonly totalCents: number }) {
    return { accepted: true, payload: { totalCents: input.totalCents } };
  }
}

@Controller("/orders")
export class OrdersController {
  @Get("/free-a", {
    auth: "authenticated",
    effect: false,
    aspects: [
      tieredDiQuotaFactory({ tier: "free", maxCalls: 1 }),
      namespacedTelemetryFactory({ ns: "orders.read" }),
    ],
  })
  async freeA() {
    return { tier: "free-a" };
  }

  @Get("/free-b", {
    auth: "authenticated",
    effect: false,
    aspects: [tieredDiQuotaFactory(FREE_QUOTA_ALT_KEY_ORDER)],
  })
  async freeB() {
    return { tier: "free-b" };
  }

  @Get("/pro", {
    auth: "authenticated",
    effect: false,
    aspects: [
      tieredDiQuotaFactory({ tier: "pro", maxCalls: 3 }),
      namespacedTelemetryFactory({ ns: "orders.read" }),
    ],
  })
  async pro() {
    return { tier: "pro" };
  }

  @Post("/submit", {
    permission: "orders:submit",
    command: SubmitOrderCommand,
  })
  async submit() {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  providers: [
    QuotaLedgerStore,
    SubmitOrderCommand,
    {
      provide: REQUEST_TENANT_TIER,
      scope: "request",
      useFactory: resolveActiveTenant,
    },
  ],
  controllers: [OrdersController],
  commands: [SubmitOrderCommand],
})
export class OrdersModule {}
`,
    };

    const scenario = await runAspectTestScenario({ files: scenarioFiles });
    expect(scenario.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(scenario.ok).toBe(true);
    const appCode = scenario.applicationCode!;

    // 1. Canonical argument deduplication for DI-backed factory constants & hashed DI slots:
    // tieredDiQuotaFactory has 3 distinct canonical configs: free(1), pro(3), cmd(2) (free-a and free-b share one!)
    const quotaConsts = appCode.match(/const __configuredAspect_Orders_tieredDiQuotaFactory_[0-9a-f]{8} =/g) ?? [];
    expect(quotaConsts).toHaveLength(3);
    const telemetryConsts =
      appCode.match(/const __configuredAspect_Orders_namespacedTelemetryFactory_[0-9a-f]{8} =/g) ?? [];
    expect(telemetryConsts).toHaveLength(2);
    // Hoisted DI-backed configured constants must NOT carry `: CompiledAspect` annotation that would erase `.instantiate(...)`
    expect(appCode).not.toMatch(/__configuredAspect_Orders_tieredDiQuotaFactory_[0-9a-f]{8}:\s*CompiledAspect/);
    expect(appCode).toMatch(
      /= __configuredAspect_Orders_tieredDiQuotaFactory_[0-9a-f]{8}\.instantiate\(/,
    );
    expect(appCode).toMatch(
      /Object\.defineProperty\(scope, "__aspect_tieredDiQuotaFactory_[0-9a-f]{8}"/,
    );

    // 2. Topological order (`namespacedTelemetryFactory` runs before `tieredDiQuotaFactory`) + monomorphic unrolling
    const freeATarget = scenario.targets.find((t) => t.operation === "GET /orders/free-a")!;
    expect(freeATarget.executionMode).toBe("monomorphic-unrolled");
    expect(freeATarget.aspects.map((a) => a.name)).toEqual([
      "namespacedTelemetryFactory",
      "tieredDiQuotaFactory",
    ]);

    // 3. Full strict compilation, generated TypeScript typecheck, zero-eval AOT bundle, and live DI execution
    const execRoot = await makeTempDir("supacloud-metalama-phase4-exec-");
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
    const bundled = await Bun.build({
      entrypoints: [generatedAppFile],
      target: "bun",
      format: "esm",
    });
    expect(bundled.success).toBe(true);
    verifySelfContainedZeroEvalBundle(await bundled.outputs[0]!.text(), {
      label: "metalama-phase4-parameterized-di-aspects",
    });

    const diAspectsRuntime = (await import(
      pathToFileURL(join(execRoot, "src/aspects/di-factories.ts")).href
    )) as { traceEvents: string[] };
    const ordersModuleSource = (await import(
      pathToFileURL(join(execRoot, "src/orders/orders.module.ts")).href
    )) as { setActiveTenant(next: string): void };
    const generatedRuntime = (await import(pathToFileURL(generatedAppFile).href)) as {
      createCompiledModules(): Array<{
        name: string;
        createServices(
          deps: Record<string, unknown>,
          imported: Record<string, Record<string, unknown>>,
        ): Record<string, unknown>;
        createRequestScope?(
          appServices: Record<string, unknown>,
          ctx: unknown,
          imported?: Record<string, Record<string, unknown>>,
        ): Promise<Record<string, unknown>>;
        destroyRequestScope?(scope: Record<string, unknown>): Promise<void>;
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

    const ordersMod = generatedRuntime.createCompiledModules().find((m) => m.name === "orders")!;
    const appServices = ordersMod.createServices({}, {});
    // Non-enumerable hidden aspect slots must never pollute Object.keys(services)
    expect(Object.keys(appServices).some((k) => k.startsWith("__aspect_"))).toBe(false);

    ordersModuleSource.setActiveTenant("tenant-alpha");
    const reqScope1 = await ordersMod.createRequestScope!(appServices, {}, {});
    expect(Object.keys(reqScope1).some((k) => k.startsWith("__aspect_"))).toBe(false);

    const freeARoute = ordersMod.controllers[0]!.routes.find((r) => r.path === "/free-a")!;
    const proRoute = ordersMod.controllers[0]!.routes.find((r) => r.path === "/pro")!;

    expect(
      await freeARoute.aspectPipeline!(
        { kind: "route", name: "GET /orders/free-a", input: {}, services: appServices, scope: reqScope1 },
        () => ({ tier: "free-a" }),
      ),
    ).toEqual({ tier: "free-a" });

    // Second call on free-a for tenant-alpha exceeds maxCalls: 1
    await expect(
      freeARoute.aspectPipeline!(
        { kind: "route", name: "GET /orders/free-a", input: {}, services: appServices, scope: reqScope1 },
        () => ({ tier: "unreachable" }),
      ),
    ).rejects.toThrow("DI_QUOTA_EXCEEDED:free:tenant-alpha");

    // Pro route has its own parameterized DI slot (maxCalls: 3) sharing the same singleton QuotaLedgerStore
    expect(
      await proRoute.aspectPipeline!(
        { kind: "route", name: "GET /orders/pro", input: {}, services: appServices, scope: reqScope1 },
        () => ({ tier: "pro" }),
      ),
    ).toEqual({ tier: "pro" });
    expect(
      await proRoute.aspectPipeline!(
        { kind: "route", name: "GET /orders/pro", input: {}, services: appServices, scope: reqScope1 },
        () => ({ tier: "pro" }),
      ),
    ).toEqual({ tier: "pro" });

    // Switching request-scoped tenant token gives tenant-beta an isolated request scope
    ordersModuleSource.setActiveTenant("tenant-beta");
    const reqScopeBeta = await ordersMod.createRequestScope!(appServices, {}, {});
    expect(
      await freeARoute.aspectPipeline!(
        { kind: "route", name: "GET /orders/free-a", input: {}, services: appServices, scope: reqScopeBeta },
        () => ({ tier: "free-a-beta" }),
      ),
    ).toEqual({ tier: "free-a-beta" });

    // @Command boundary preserves exact Object.is identity and recursive freeze
    diAspectsRuntime.traceEvents.length = 0;
    const submitCmd = ordersMod.commands.find((c) => c.name === "orders.submit")!;
    const rawLedgerResult = { accepted: true, payload: { totalCents: 9900 } };
    const cmdOut = await submitCmd.aspectPipeline!(
      {
        kind: "command",
        name: "orders.submit",
        input: { totalCents: 9900 },
        services: appServices,
        scope: reqScopeBeta,
      },
      () => rawLedgerResult,
    );
    expect(cmdOut).toBe(rawLedgerResult);
    expect(Object.isFrozen(rawLedgerResult)).toBe(true);
    expect(Object.isFrozen(rawLedgerResult.payload)).toBe(true);
    expect(diAspectsRuntime.traceEvents).toEqual([
      "telemetry:orders.write:#1:orders.submit",
      "quota:tenant-beta:cmd:1/2:orders",
    ]);

    await ordersMod.destroyRequestScope!(reqScope1);
    await ordersMod.destroyRequestScope!(reqScopeBeta);

    // 4. Verify DI scope-violation (SC1002) when weaving request-scoped defineInjectableAspectFactory onto @Job
    const jobScopeViolation = await runAspectTestScenario({
      files: {
        "src/aspects/req-factory.ts": scenarioFiles["src/aspects/di-factories.ts"]!,
        "src/worker/worker.module.ts": `
import { Injectable, Job, Module } from "@supacloud/app";
import { QuotaLedgerStore, REQUEST_TENANT_TIER, tieredDiQuotaFactory } from "../aspects/req-factory";

@Injectable({ scope: "job" })
@Job({
  name: "worker.sync",
  aspects: [tieredDiQuotaFactory({ tier: "job", maxCalls: 5 })],
})
export class SyncWorkerJob {
  async run() {
    return { synced: true };
  }
}

@Module({
  name: "worker",
  providers: [
    QuotaLedgerStore,
    SyncWorkerJob,
    { provide: REQUEST_TENANT_TIER, scope: "request", useValue: "t1" },
  ],
  jobs: [SyncWorkerJob],
})
export class WorkerModule {}
`,
      },
    });
    expect(jobScopeViolation.ok).toBe(false);
    expect(jobScopeViolation.diagnostics.some((d) => d.errorCode === "SC1002")).toBe(true);
  }, 35_000);

  test("enforces SC4037 and verify.scope='module-and-importers' across whole-module re-exports, provider token re-exports, providedIn:'root' resolution, forbidModules, and includeTransitive while allowing encapsulated facades", async () => {
    // 1. Legitimate encapsulated facade: PaymentsModule imports VaultModule privately and exports only PaymentsFacade -> CheckoutModule passes with 0 errors!
    const validFacadeScenario = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultHsmService {}

@Module({
  name: "vault",
  providers: [VaultHsmService],
  exports: [VaultHsmService],
  fabric: defineModuleFabric({
    importers: { onlyModules: ["payments"] },
  }),
})
export class VaultModule {}
`,
        "src/payments/payments.module.ts": `
import { Injectable, Module } from "@supacloud/app";
import { VaultHsmService, VaultModule } from "../vault/vault.module";

@Injectable()
export class PaymentsFacadeService {
  constructor(readonly hsm: VaultHsmService) {}
}

@Module({
  name: "payments",
  imports: [VaultModule],
  providers: [PaymentsFacadeService],
  exports: [PaymentsFacadeService],
})
export class PaymentsModule {}
`,
        "src/checkout/checkout.module.ts": `
import { Injectable, Module } from "@supacloud/app";
import { PaymentsFacadeService, PaymentsModule } from "../payments/payments.module";

@Injectable()
export class CheckoutOrchestrator {
  constructor(readonly payments: PaymentsFacadeService) {}
}

@Module({
  name: "checkout",
  imports: [PaymentsModule],
  providers: [CheckoutOrchestrator],
})
export class CheckoutModule {}
`,
      },
    });
    expect(validFacadeScenario.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(validFacadeScenario.ok).toBe(true);

    // 2a. Whole-module re-export bypass (`exports: [VaultModule]`) -> blocks unauthorized MarketingModule with SC4037
    const moduleReExportBypass = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultHsmService {}

@Module({
  name: "vault",
  providers: [VaultHsmService],
  exports: [VaultHsmService],
  fabric: defineModuleFabric({
    importers: { onlyModules: ["payments"] },
  }),
})
export class VaultModule {}
`,
        "src/payments/payments.module.ts": `
import { Module } from "@supacloud/app";
import { VaultModule } from "../vault/vault.module";

@Module({
  name: "payments",
  imports: [VaultModule],
  exports: [VaultModule],
})
export class PaymentsModule {}
`,
        "src/marketing/marketing.module.ts": `
import { Module } from "@supacloud/app";
import { PaymentsModule } from "../payments/payments.module";

@Module({
  name: "marketing",
  imports: [PaymentsModule],
})
export class MarketingModule {}
`,
      },
    });
    expect(moduleReExportBypass.ok).toBe(false);
    const reExportSc4037 = moduleReExportBypass.diagnostics.find((d) => d.errorCode === "SC4037")!;
    expect(reExportSc4037).toBeDefined();
    expect(reExportSc4037.message).toContain("marketing -> payments -> vault");

    // 2b. Authorized re-export consumer inherits verify.scope='module-and-importers' (SC4201)
    const authorizedReExportVerify = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultHsmService {}

@Module({
  name: "vault",
  providers: [VaultHsmService],
  exports: [VaultHsmService],
  fabric: defineModuleFabric({
    importers: { onlyModules: ["payments", "marketing"] },
    verify: {
      scope: "module-and-importers",
      forbidImports: ["raw-untrusted-socket"],
    },
  }),
})
export class VaultModule {}
`,
        "src/payments/payments.module.ts": `
import { Module } from "@supacloud/app";
import { VaultModule } from "../vault/vault.module";

@Module({
  name: "payments",
  imports: [VaultModule],
  exports: [VaultModule],
})
export class PaymentsModule {}
`,
        "src/marketing/raw-untrusted-socket.ts": `
export const socketName = "raw";
`,
        "src/marketing/marketing.module.ts": `
import { Module } from "@supacloud/app";
import { PaymentsModule } from "../payments/payments.module";
import { socketName } from "./raw-untrusted-socket";

export const marker = socketName;

@Module({
  name: "marketing",
  imports: [PaymentsModule],
})
export class MarketingModule {}
`,
      },
    });
    expect(authorizedReExportVerify.ok).toBe(false);
    expect(authorizedReExportVerify.diagnostics.some((d) => d.errorCode === "SC4037")).toBe(false);
    expect(authorizedReExportVerify.diagnostics.some((d) => d.errorCode === "SC4201")).toBe(true);

    // 3. Provider token re-export bypass (`exports: [VaultHsmService]`) -> emits SC4037 when unauthorized module injects VaultHsmService
    const tokenReExportBypass = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultHsmService {}

@Module({
  name: "vault",
  providers: [VaultHsmService],
  exports: [VaultHsmService],
  fabric: defineModuleFabric({
    importers: { onlyModules: ["payments"] },
  }),
})
export class VaultModule {}
`,
        "src/payments/payments.module.ts": `
import { Module } from "@supacloud/app";
import { VaultHsmService, VaultModule } from "../vault/vault.module";

@Module({
  name: "payments",
  imports: [VaultModule],
  exports: [VaultHsmService],
})
export class PaymentsModule {}
`,
        "src/marketing/marketing.module.ts": `
import { Injectable, Module } from "@supacloud/app";
import { PaymentsModule } from "../payments/payments.module";
import { VaultHsmService } from "../vault/vault.module";

@Injectable()
export class MarketingCampaignService {
  constructor(readonly leakedHsm: VaultHsmService) {}
}

@Module({
  name: "marketing",
  imports: [PaymentsModule],
  providers: [MarketingCampaignService],
})
export class MarketingModule {}
`,
      },
    });
    expect(tokenReExportBypass.ok).toBe(false);
    const tokenSc4037 = tokenReExportBypass.diagnostics.find((d) => d.errorCode === "SC4037")!;
    expect(tokenSc4037).toBeDefined();
    expect(tokenSc4037.message).toContain('re-exported provider "VaultHsmService"');

    // 4. providedIn: "root" cross-module resolution bypass (zero module imports!) -> emits SC4037
    const rootProviderBypass = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable({ providedIn: "root" })
export class VaultRootSecretProvider {}

@Module({
  name: "vault",
  providers: [VaultRootSecretProvider],
  fabric: defineModuleFabric({
    importers: { onlyModules: ["payments"] },
  }),
})
export class VaultModule {}
`,
        "src/marketing/marketing.module.ts": `
import { Injectable, Module } from "@supacloud/app";
import { VaultRootSecretProvider } from "../vault/vault.module";

@Injectable()
export class MarketingSpyService {
  constructor(readonly secret: VaultRootSecretProvider) {}
}

@Module({
  name: "marketing",
  providers: [MarketingSpyService],
})
export class MarketingModule {}
`,
      },
    });
    expect(rootProviderBypass.ok).toBe(false);
    const rootSc4037 = rootProviderBypass.diagnostics.find((d) => d.errorCode === "SC4037")!;
    expect(rootSc4037).toBeDefined();
    expect(rootSc4037.message).toContain('providedIn: "root" provider "VaultRootSecretProvider"');

    // 5. forbidModules + includeTransitive: true blocks multi-hop transitive dependency even through private facade, and SC4230 guards against weakening
    const transitiveForbidScenario = await runAspectTestScenario({
      files: {
        "src/vault/vault.module.ts": `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultHsmService {}

@Module({
  name: "vault",
  providers: [VaultHsmService],
  exports: [VaultHsmService],
  fabric: defineModuleFabric({
    importers: {
      forbidModules: ["legacy-admin"],
      includeTransitive: true,
    },
  }),
})
export class VaultModule {}
`,
        "src/payments/payments.module.ts": `
import { Injectable, Module } from "@supacloud/app";
import { VaultHsmService, VaultModule } from "../vault/vault.module";

@Injectable()
export class PaymentsFacade {
  constructor(readonly hsm: VaultHsmService) {}
}

@Module({
  name: "payments",
  imports: [VaultModule],
  providers: [PaymentsFacade],
  exports: [PaymentsFacade],
})
export class PaymentsModule {}
`,
        "src/legacy-admin/legacy-admin.module.ts": `
import { Module } from "@supacloud/app";
import { PaymentsModule } from "../payments/payments.module";

@Module({
  name: "legacy-admin",
  imports: [PaymentsModule],
})
export class LegacyAdminModule {}
`,
      },
    });
    expect(transitiveForbidScenario.ok).toBe(false);
    const transSc4037 = transitiveForbidScenario.diagnostics.find((d) => d.errorCode === "SC4037")!;
    expect(transSc4037).toBeDefined();
    expect(transSc4037.message).toContain("legacy-admin -> payments -> vault");
    expect(transSc4037.message).toContain("forbidModules");
    expect(transitiveForbidScenario.snapshot).toContain("forbidModules=[legacy-admin]");
    expect(transitiveForbidScenario.snapshot).toContain("includeTransitive=true");

    // Weakening includeTransitive: true -> false or dropping forbidModules triggers SC4230
    const weakenedGraph = structuredClone(transitiveForbidScenario.graph);
    const weakenedVault = weakenedGraph.modules.find((m) => m.name === "vault")!;
    weakenedVault.fabric = {
      importers: {
        onlyModules: ["payments"],
        includeTransitive: false,
      },
    };
    const ratchet = checkGovernanceRatchet({
      baseGraph: transitiveForbidScenario.graph,
      currentGraph: weakenedGraph,
    });
    expect(ratchet.ok).toBe(false);
    expect(
      ratchet.diagnostics.some(
        (d) =>
          d.errorCode === "SC4230"
          && d.message.includes("importers.forbidModules")
          && d.message.includes("importers.includeTransitive"),
      ),
    ).toBe(true);
  }, 35_000);

  test("unifies project supacloud.config.ts fabrics across SupaCloudLanguageServer, supacloud-compiler CLI (aot & dev-context), delivery repair schemas, and live QuickFixes (SC4033 & SC4037)", async () => {
    const projectRoot = await makeTempDir("supacloud-metalama-phase4-lsp-cli-");
    mkdirSync(join(projectRoot, "src/aspects"), { recursive: true });
    mkdirSync(join(projectRoot, "src/vault"), { recursive: true });
    mkdirSync(join(projectRoot, "src/billing"), { recursive: true });
    linkWorkspacePackages(projectRoot);

    await writeFile(
      join(projectRoot, "tsconfig.json"),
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

    await writeFile(
      join(projectRoot, "src/aspects/envelope.ts"),
      `
import { defineStaticAspect, defineStaticAspectFactory } from "@supacloud/app";

export const billingEnvelopeAspect = defineStaticAspect(
  { effectKind: "interceptor", role: "custom" },
  async (_ctx, next) => await next(),
);

export const rateTierFactory = defineStaticAspectFactory<{ readonly rpm: number }>(
  { effectKind: "guard", role: "backpressure" },
  (_cfg) => async (_ctx, next) => await next(),
);
`,
      "utf8",
    );

    await writeFile(
      join(projectRoot, "src/vault/vault.module.ts"),
      `
import { Injectable, Module, defineModuleFabric } from "@supacloud/app";

@Injectable()
export class VaultService {}

@Module({
  name: "vault",
  providers: [VaultService],
  exports: [VaultService],
  fabric: defineModuleFabric({
    importers: { onlyModules: ["treasury"] },
  }),
})
export class VaultModule {}
`,
      "utf8",
    );

    await writeFile(
      join(projectRoot, "src/billing/raw-pg-driver.ts"),
      `export const rawDriver = true;\n`,
      "utf8",
    );

    const billingFile = join(projectRoot, "src/billing/billing.module.ts");
    const initialBillingSource = [
      'import { Controller, Get, Module } from "@supacloud/app";',
      'import { VaultModule } from "../vault/vault.module";',
      'import { rawDriver } from "./raw-pg-driver";',
      "",
      '@Controller("/billing")',
      "export class BillingController {",
      '  @Get("/invoices", { auth: "authenticated", effect: false })',
      "  async listInvoices() {",
      "    return { ok: rawDriver };",
      "  }",
      "}",
      "",
      "@Module({",
      '  name: "billing",',
      '  tags: ["domain:finance"],',
      "  imports: [VaultModule],",
      "  controllers: [BillingController],",
      "})",
      "export class BillingModule {}",
      "",
    ].join("\n");
    await writeFile(billingFile, initialBillingSource, "utf8");

    const configFile = join(projectRoot, "supacloud.config.ts");
    const initialConfigSource = [
      'import { defineSupacloudConfig } from "@supacloud/compiler";',
      "",
      "export default defineSupacloudConfig({",
      '  root: "src",',
      '  outDir: "generated",',
      '  governance: "starter",',
      "  requireRouteContracts: false,",
      "  detectOrphanModules: false,",
      "  fabrics: [",
      "    {",
      '      id: "finance-governance",',
      '      match: { tags: ["domain:finance"] },',
      '      verify: { forbidImports: ["raw-pg-driver"] },',
      "      weave: [",
      '        { id: "finance-envelope", target: "route", aspect: { name: "billingEnvelopeAspect", from: "./src/aspects/envelope.ts" } },',
      '        { id: "finance-rate-a", target: "route", aspect: { name: "rateTierFactory", from: "./src/aspects/envelope.ts", args: [{ rpm: 60 }] } },',
      '        { id: "finance-rate-dup", target: "route", aspect: { name: "rateTierFactory", from: "./src/aspects/envelope.ts", args: [{ rpm: 120 }] } },',
      "      ],",
      "    },",
      "  ],",
      "});",
      "",
    ].join("\n");
    await writeFile(configFile, initialConfigSource, "utf8");

    // 1. Verify @supacloud/delivery wire contract accepts remove_fabric_weave_rule and remove_module_import repairs
    const checked = await checkProject(
      compileOptionsFromConfig(
        await loadSupacloudConfig(projectRoot),
        projectRoot,
      ),
    );
    const devContext = createApplicationDevelopmentContext({
      ...checked.graph,
      diagnostics: checked.diagnostics,
    });
    const parsedWireContext = parseApplicationDevelopmentContext(devContext);
    const repairTypes = parsedWireContext.diagnostics
      .map((d) => d.repair?.type)
      .filter((t): t is string => Boolean(t));
    expect(repairTypes).toContain("remove_fabric_weave_rule");
    expect(repairTypes).toContain("remove_module_import");

    // 2. Real SupaCloudLanguageServer (no custom analyze mock!) loads supacloud.config.ts, publishes SC4201 + SC4037 + SC4033, previews fabric pipeline, and applies both QuickFixes
    const notifications: JsonRpcNotification[] = [];
    const lsp = new SupaCloudLanguageServer({
      rootDir: projectRoot,
      onNotification: (n) => notifications.push(n),
    });

    await lsp.handleMessage({
      id: 1,
      method: "initialize",
      params: { rootUri: pathToFileURL(projectRoot).toString() },
    });

    // Completion includes defineInjectableAspectFactory
    const completionResp = await lsp.handleMessage({
      id: 2,
      method: "textDocument/completion",
      params: {
        textDocument: { uri: pathToFileURL(billingFile).toString() },
        position: { line: 0, character: 10 },
      },
    });
    const completionLabels = (
      (completionResp?.result as { items: Array<{ label: string }> })?.items ?? []
    ).map((i) => i.label);
    expect(completionLabels).toContain("defineInjectableAspectFactory");

    // Opening billing.module.ts surfaces SC4201 (from supacloud.config.ts fabrics) and SC4037 (colocated module fabric)
    await lsp.handleMessage({
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: pathToFileURL(billingFile).toString(),
          text: initialBillingSource,
        },
      },
    });
    const billingNotif = [...notifications]
      .reverse()
      .find(
        (n) =>
          n.method === "textDocument/publishDiagnostics"
          && (n.params as { uri: string }).uri === pathToFileURL(billingFile).toString(),
      )!;
    const billingCodes = (
      billingNotif.params as { diagnostics: Array<{ code: string }> }
    ).diagnostics.map((d) => d.code);
    expect(billingCodes).toContain("SC4201");
    expect(billingCodes).toContain("SC4037");

    // Expanded AOP preview in LSP reflects fabrics woven from supacloud.config.ts
    const previewResp = await lsp.handleMessage({
      id: 3,
      method: "workspace/executeCommand",
      params: {
        command: "supacloud.previewExpandedPipeline",
        arguments: [{ subject: "BillingController", uri: pathToFileURL(billingFile).toString() }],
      },
    });
    const previewCode = (previewResp?.result as { code: string }).code;
    expect(previewCode).toContain("billingEnvelopeAspect");
    expect(previewCode).toContain("finance-governance");

    // CodeAction on billing.module.ts offers remove_module_import QuickFix and applies it
    const billingActionsResp = await lsp.handleMessage({
      id: 4,
      method: "textDocument/codeAction",
      params: { textDocument: { uri: pathToFileURL(billingFile).toString() } },
    });
    const billingActions = billingActionsResp?.result as Array<{
      title: string;
      command: { command: string; arguments: unknown[] };
    }>;
    const removeImportAction = billingActions.find((a) => a.title === "Apply remove_module_import")!;
    expect(removeImportAction).toBeDefined();
    await lsp.handleMessage({
      id: 5,
      method: "workspace/executeCommand",
      params: {
        command: removeImportAction.command.command,
        arguments: removeImportAction.command.arguments,
      },
    });
    expect(await readFile(billingFile, "utf8")).not.toContain("imports: [VaultModule]");

    // Opening supacloud.config.ts in LSP publishes SC4033 and offers remove_fabric_weave_rule QuickFix
    await lsp.handleMessage({
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: pathToFileURL(configFile).toString(),
          text: initialConfigSource,
        },
      },
    });
    const configActionsResp = await lsp.handleMessage({
      id: 6,
      method: "textDocument/codeAction",
      params: { textDocument: { uri: pathToFileURL(configFile).toString() } },
    });
    const configActions = configActionsResp?.result as Array<{
      title: string;
      command: { command: string; arguments: unknown[] };
    }>;
    const removeWeaveAction = configActions.find((a) => a.title === "Apply remove_fabric_weave_rule")!;
    expect(removeWeaveAction).toBeDefined();
    await lsp.handleMessage({
      id: 7,
      method: "workspace/executeCommand",
      params: {
        command: removeWeaveAction.command.command,
        arguments: removeWeaveAction.command.arguments,
      },
    });
    const fixedConfigText = await readFile(configFile, "utf8");
    expect(fixedConfigText).toContain('"finance-rate-a"');
    expect(fixedConfigText).not.toContain('"finance-rate-dup"');

    await lsp.dispose();

    // Remove the raw-pg-driver import so the project is 100% clean, then verify supacloud-compiler CLI `aot --json` & `dev-context --json`
    await writeFile(
      billingFile,
      [
        'import { Controller, Get, Module } from "@supacloud/app";',
        "",
        '@Controller("/billing")',
        "export class BillingController {",
        '  @Get("/invoices", { auth: "authenticated", effect: false })',
        "  async listInvoices() {",
        "    return { ok: true };",
        "  }",
        "}",
        "",
        "@Module({",
        '  name: "billing",',
        '  tags: ["domain:finance"],',
        "  controllers: [BillingController],",
        "})",
        "export class BillingModule {}",
        "",
      ].join("\n"),
      "utf8",
    );

    const cliScript = join(import.meta.dir, "cli.ts");
    const aotProc = Bun.spawnSync([process.execPath, cliScript, "aot", "--json"], {
      cwd: projectRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(aotProc.exitCode).toBe(0);
    const aotReport = JSON.parse(aotProc.stdout.toString()) as {
      routes: Array<{
        method: string;
        path: string;
        executionMode: string;
        pipelineReasons: string[];
      }>;
    };
    const invoicesRoute = aotReport.routes.find(
      (r) => r.method === "GET" && r.path === "/billing/invoices",
    )!;
    expect(invoicesRoute).toBeDefined();
    // Because billingEnvelopeAspect (interceptor) is woven via supacloud.config.ts fabrics, CLI `aot` must report "pipeline" (not "direct")!
    expect(invoicesRoute.executionMode).toBe("pipeline");
    expect(invoicesRoute.pipelineReasons).toContain("route-aspects");

    const devCtxProc = Bun.spawnSync([process.execPath, cliScript, "dev-context", "--json"], {
      cwd: projectRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(devCtxProc.exitCode).toBe(0);
    const cliDevCtx = JSON.parse(devCtxProc.stdout.toString()) as {
      routes: Array<{ path: string; aspects: string[] }>;
    };
    const devInvoices = cliDevCtx.routes.find((r) => r.path === "/billing/invoices")!;
    expect(devInvoices.aspects).toEqual(["billingEnvelopeAspect", "rateTierFactory"]);
  }, 35_000);
});
