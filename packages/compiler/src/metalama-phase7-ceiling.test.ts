import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  applyDiagnosticFix,
  checkGovernanceRatchet,
  compileOptionsFromConfig,
  compileProject,
  defineSupacloudConfig,
  runAspectTestScenario,
  SupaCloudLanguageServer,
  validateContractsAgainstGraph,
  verifySelfContainedZeroEvalBundle,
} from "./index";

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

describe("Metalama Wave 7 — Transitive Fabrics, DI Built-in Aspects, Schema-Grounded Contracts & Ceiling Convergence", () => {
  test("Slice 1 & 3: defineTransitiveModuleFabric propagates weave & verify across multi-hop importers, composes 7-tier merge cascade with DI-backed injectable*Aspect, bundles zero-eval, and executes end-to-end", async () => {
    const dir = await makeTempDir("sc-metalama-w7-sdk-");
    linkWorkspacePackages(dir);
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            strict: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    const files: Record<string, string> = {
      "src/sdk/platform.module.ts": `
import { Module } from "@supacloud/app/core";
import {
  METRICS_COLLECTOR,
  READ_CACHE_STORE,
  createInMemoryMetricsCollector,
  createInMemoryReadCacheStore,
  defineTransitiveModuleFabric,
} from "@supacloud/app/aspects";

export const sharedCacheStore = createInMemoryReadCacheStore();
export const sharedMetrics = createInMemoryMetricsCollector();

export const platformSdkFabric = defineTransitiveModuleFabric({
  verify: {
    forbidControllerWriteSql: true,
  },
  weave: [
    {
      id: "sdk-metrics",
      target: "route",
      aspect: { name: "injectableMetricsAspect", from: "@supacloud/app/aspects" },
    },
    {
      id: "sdk-read-cache",
      target: "route",
      ifEligible: true,
      aspect: {
        name: "injectableReadCacheAspect",
        from: "@supacloud/app/aspects",
        args: [{ ttlSeconds: 20, excludeKeyFields: ["traceId"] }],
      },
    },
    {
      id: "sdk-cache-invalidate",
      target: "command",
      aspect: { name: "injectableCacheInvalidationAspect", from: "@supacloud/app/aspects" },
    },
  ],
});

@Module({
  name: "platform-sdk",
  fabric: platformSdkFabric,
  providers: [
    { provide: READ_CACHE_STORE, useValue: sharedCacheStore },
    { provide: METRICS_COLLECTOR, useValue: sharedMetrics },
  ],
  exports: [READ_CACHE_STORE, METRICS_COLLECTOR],
})
export class PlatformSdkModule {}
`,
      // Zero-consumer SDK module: verify.scope="importers" rules must NOT leak globally onto unrelated modules
      "src/orphan-sdk/unused.module.ts": `
import { Module } from "@supacloud/app/core";
import { defineTransitiveModuleFabric } from "@supacloud/app/aspects";

const unusedSdkFabric = defineTransitiveModuleFabric({
  verify: {
    forbidUnguardedMutationRoute: true,
    namingConventions: { routePathPrefix: "/never-imported-prefix" },
  },
});

@Module({
  name: "unused-sdk",
  fabric: unusedSdkFabric,
})
export class UnusedSdkModule {}
`,
      // Intermediate bridge module testing multi-hop transitive propagation (platform-sdk <- commerce-shared <- orders)
      "src/mid/commerce-shared.module.ts": `
import { Module } from "@supacloud/app/core";
import { METRICS_COLLECTOR, READ_CACHE_STORE } from "@supacloud/app/aspects";
import { PlatformSdkModule } from "../sdk/platform.module";

@Module({
  name: "commerce-shared",
  imports: [PlatformSdkModule],
  exports: [READ_CACHE_STORE, METRICS_COLLECTOR],
})
export class CommerceSharedModule {}
`,
      // Consumer module with Tier-3 colocated defineModuleFabric overriding ttlSeconds via optionsStrategy="merge"
      "src/orders/orders.module.ts": `
import { Command, Controller, Get, Injectable, Module, Post, Query } from "@supacloud/app/core";
import { defineModuleFabric, injectableReadCacheAspect } from "@supacloud/app/aspects";
import { CommerceSharedModule } from "../mid/commerce-shared.module";

const ordersLocalFabric = defineModuleFabric({
  weave: [
    {
      id: "orders-cache-override",
      target: "route",
      httpMethods: ["GET"],
      aspect: injectableReadCacheAspect({ ttlSeconds: 90 }),
    },
  ],
});

@Injectable()
@Command({
  name: "orders.create",
  permission: "orders:write",
  transaction: "required",
  idempotency: "required",
  audit: "orders.created",
})
export class CreateOrderCommand {
  async execute(input: { readonly sku: string }) {
    return { id: "ord-1", sku: input.sku };
  }
}

@Controller("/orders")
export class OrdersController {
  @Get("/list", {
    auth: "authenticated",
    effect: false,
    tags: ["orders:list"],
  })
  async list(@Query("traceId") traceId?: string) {
    return { items: ["ord-1"], traceId: traceId ?? "none" };
  }

  @Post("/create", {
    permission: "orders:write",
    command: CreateOrderCommand,
    invalidateTags: ["orders:list"],
  })
  async create() {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  imports: [CommerceSharedModule],
  controllers: [OrdersController],
  commands: [CreateOrderCommand],
  providers: [CreateOrderCommand],
  fabric: ordersLocalFabric,
})
export class OrdersModule {}
`,
    };

    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      await writeFile(abs, content, "utf8");
    }

    const compiled = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
          commandCapabilities: {
            requirePersistentAdapters: false,
            permission: true,
            audit: true,
            idempotency: true,
            transaction: true,
          },
        }),
        dir,
      ),
    );

    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const ordersMod = compiled.graph.modules.find((m) => m.name === "orders")!;
    const listRoute = ordersMod.controllers[0]!.routes.find((r) => r.path === "/list")!;
    const createRoute = ordersMod.controllers[0]!.routes.find((r) => r.path === "/create")!;
    const createCmd = ordersMod.commands[0]!;

    expect(listRoute.aspects?.map((a) => a.name)).toEqual([
      "injectableMetricsAspect",
      "injectableReadCacheAspect",
    ]);
    const cacheRef = listRoute.aspects!.find((a) => a.name === "injectableReadCacheAspect")!;
    expect(cacheRef.declaredBy).toBe("moduleFabric");
    expect(cacheRef.factoryArgs).toEqual([{ ttlSeconds: 90, excludeKeyFields: ["traceId"] }]);

    const metricsRef = listRoute.aspects!.find((a) => a.name === "injectableMetricsAspect")!;
    expect(metricsRef.declaredBy).toBe("transitiveModuleFabric");
    expect(metricsRef.fabricId).toBe("transitive-module:platform-sdk");

    // ifEligible: true skipped injectableReadCacheAspect on POST /orders/create without SC4035
    expect(createRoute.aspects?.map((a) => a.name)).toEqual(["injectableMetricsAspect"]);
    expect(createCmd.aspects?.map((a) => a.name)).toEqual(["injectableCacheInvalidationAspect"]);

    // Verify zero-eval self-contained bundle on generated/application.ts
    const generatedAppFile = join(dir, "generated/application.ts");
    const bundled = await Bun.build({
      entrypoints: [generatedAppFile],
      target: "bun",
      format: "esm",
    });
    expect(bundled.success).toBe(true);
    const zeroEvalSummary = verifySelfContainedZeroEvalBundle(await bundled.outputs[0]!.text(), {
      label: "metalama-wave7-transitive-di-aspects",
    });
    expect(zeroEvalSummary).toBeDefined();

    // Execute generated runtime pipelines end-to-end: cache hit ignoring traceId -> command invalidation -> cache refresh + metrics
    const sdkMod = (await import(pathToFileURL(join(dir, "src/sdk/platform.module.ts")).href)) as {
      sharedMetrics: { snapshot(): ReadonlyArray<{ total: number; ok: number }> };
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

    const runtimeMods = generatedRuntime.createCompiledModules();
    const sdkServices = runtimeMods.find((m) => m.name === "platform-sdk")!.createServices({}, {});
    const midServices = runtimeMods
      .find((m) => m.name === "commerce-shared")!
      .createServices({}, { "platform-sdk": sdkServices });
    const ordersRuntime = runtimeMods.find((m) => m.name === "orders")!;
    const ordersServices = ordersRuntime.createServices(
      {},
      { "platform-sdk": sdkServices, "commerce-shared": midServices },
    );

    const runtimeListRoute = ordersRuntime.controllers[0]!.routes.find((r) => r.path === "/list")!;
    let listExecutions = 0;
    const firstList = await runtimeListRoute.aspectPipeline!(
      { kind: "route", name: "GET /orders/list", input: { page: 1, traceId: "req-a" }, services: ordersServices },
      () => {
        listExecutions += 1;
        return { version: 1 };
      },
    );
    const secondList = await runtimeListRoute.aspectPipeline!(
      { kind: "route", name: "GET /orders/list", input: { page: 1, traceId: "req-b" }, services: ordersServices },
      () => {
        listExecutions += 1;
        return { version: 2 };
      },
    );
    expect(firstList).toEqual({ version: 1 });
    expect(secondList).toEqual({ version: 1 });
    expect(listExecutions).toBe(1);
    expect(sdkMod.sharedMetrics.snapshot()[0]?.ok).toBe(2);

    // Execute @Command with woven injectableCacheInvalidationAspect & verify Object.is identity + tag eviction
    const runtimeCreateCmd = ordersRuntime.commands.find((c) => c.name === "orders.create")!;
    const rawCmdOut = { id: "ord-99", sku: "SKU-1" };
    const cmdResult = await runtimeCreateCmd.aspectPipeline!(
      {
        kind: "command",
        name: "orders.create",
        input: { sku: "SKU-1" },
        services: ordersServices,
        target: Object.freeze({
          kind: "command",
          name: "orders.create",
          module: "orders",
          moduleTags: Object.freeze([]),
          invalidateTags: Object.freeze(["orders:list"]),
        }),
      },
      () => rawCmdOut,
    );
    expect(Object.is(cmdResult, rawCmdOut)).toBe(true);

    const thirdList = await runtimeListRoute.aspectPipeline!(
      { kind: "route", name: "GET /orders/list", input: { page: 1, traceId: "req-c" }, services: ordersServices },
      () => {
        listExecutions += 1;
        return { version: 3 };
      },
    );
    expect(thirdList).toEqual({ version: 3 });
    expect(listExecutions).toBe(2);

    // Competing Tier-2 SDK TransitiveModuleFabrics weaving the same aspect onto a consumer emit SC4033!
    const competingSdks = await runAspectTestScenario({
      files: {
        "src/sdk-a.module.ts": `
import { Module } from "@supacloud/app/core";
import { defineTransitiveModuleFabric } from "@supacloud/app/aspects";

@Module({
  name: "sdk-a",
  fabric: defineTransitiveModuleFabric({
    weave: [
      { id: "a-rl", target: "route", aspect: { name: "defaultRateLimitAspect", from: "@supacloud/app/aspects" } },
    ],
  }),
})
export class SdkAModule {}
`,
        "src/sdk-b.module.ts": `
import { Module } from "@supacloud/app/core";
import { defineTransitiveModuleFabric } from "@supacloud/app/aspects";

@Module({
  name: "sdk-b",
  fabric: defineTransitiveModuleFabric({
    weave: [
      { id: "b-rl", target: "route", aspect: { name: "defaultRateLimitAspect", from: "@supacloud/app/aspects" } },
    ],
  }),
})
export class SdkBModule {}
`,
        "src/consumer.module.ts": `
import { Controller, Get, Module } from "@supacloud/app/core";
import { SdkAModule } from "./sdk-a.module";
import { SdkBModule } from "./sdk-b.module";

@Controller("/c")
export class ConsumerController {
  @Get("/", { auth: "public", effect: false })
  ping() { return { ok: true }; }
}

@Module({
  name: "consumer",
  imports: [SdkAModule, SdkBModule],
  controllers: [ConsumerController],
})
export class ConsumerModule {}
`,
      },
    });
    expect(competingSdks.ok).toBe(false);
    expect(competingSdks.diagnostics.some((d) => d.errorCode === "SC4033")).toBe(true);
  }, 35_000);

  test("Slice 2: emits SC4038 (warn by default, error with strictExplicitAspectOrder) and applies reorder_explicit_aspects QuickFix cleanly", async () => {
    const dir = await makeTempDir("sc-metalama-w7-order-");
    linkWorkspacePackages(dir);
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            strict: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(dir, "src"), { recursive: true });
    await writeFile(
      join(dir, "src/app.module.ts"),
      `import { Controller, Get, Module } from "@supacloud/app/core";
import { defineStaticAspect } from "@supacloud/app/aspects";

export const outerTrace = defineStaticAspect(
  { effectKind: "observer", role: "telemetry", order: { before: ["innerGuard"] } },
  async (_ctx, next) => await next(),
);

export const innerGuard = defineStaticAspect(
  { effectKind: "guard", role: "backpressure" },
  async (_ctx, next) => await next(),
);

@Controller("/items")
export class ItemsController {
  @Get("/", { auth: "public", effect: false, aspects: [innerGuard, outerTrace] })
  async list() {
    return { ok: true };
  }
}

@Module({
  name: "items",
  controllers: [ItemsController],
})
export class ItemsModule {}
`,
      "utf8",
    );

    const warnRes = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
        }),
        dir,
      ),
    );
    expect(warnRes.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const sc4038Warn = warnRes.diagnostics.find((d) => d.errorCode === "SC4038");
    expect(sc4038Warn).toBeDefined();
    expect(sc4038Warn?.severity).toBe("warn");
    expect(sc4038Warn?.fix).toEqual({
      type: "reorder_explicit_aspects",
      targetFile: "app.module.ts",
      ownerKind: "route",
      ownerClass: "ItemsController",
      routeHandler: "list",
      expectedOrder: ["outerTrace", "innerGuard"],
    });

    const strictRes = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
          strictExplicitAspectOrder: true,
        }),
        dir,
      ),
    );
    const sc4038Err = strictRes.diagnostics.find((d) => d.errorCode === "SC4038");
    expect(sc4038Err?.severity).toBe("error");

    const applied = await applyDiagnosticFix(sc4038Err!.fix!, { rootDir: join(dir, "src"), dryRun: false });
    expect(applied.changed).toBe(true);

    const cleanRes = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
          strictExplicitAspectOrder: true,
        }),
        dir,
      ),
    );
    expect(cleanRes.diagnostics.find((d) => d.errorCode === "SC4038")).toBeUndefined();
  }, 30_000);

  test("Slice 4 & 5: validates schema-grounded ContractValidatorSpec.target (SC6014/SC6015), LSP live contract completions, and SC4230 per-constraint contract/fabric ratchet", async () => {
    const dir = await makeTempDir("sc-metalama-w7-contracts-");
    linkWorkspacePackages(dir);
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            strict: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    mkdirSync(join(dir, "src"), { recursive: true });
    await writeFile(
      join(dir, "src/trade.schemas.ts"),
      `export const PlaceTradeBody = {
  type: "object",
  properties: {
    symbol: { type: "string" },
    lotSize: { type: "number" },
    minPrice: { type: "number" },
    maxPrice: { type: "number" },
  },
  required: ["symbol", "lotSize", "minPrice", "maxPrice"],
  additionalProperties: false,
} as const;

export const PlaceTradeResponse = {
  type: "object",
  properties: {
    tradeId: { type: "string" },
    filledLots: { type: "number" },
  },
  required: ["tradeId", "filledLots"],
  additionalProperties: false,
} as const;
`,
      "utf8",
    );

    await writeFile(
      join(dir, "src/trade.module.ts"),
      `import { Body, Command, Controller, Injectable, Module, Post } from "@supacloud/app/core";
import { PlaceTradeBody, PlaceTradeResponse } from "./trade.schemas";

@Injectable()
@Command({
  name: "trades.place",
  permission: "trades:write",
  transaction: "required",
  idempotency: "required",
  audit: "trades.placed",
})
export class PlaceTradeCommand {
  async execute(input: { readonly symbol: string; readonly lotSize: number; readonly minPrice: number; readonly maxPrice: number }) {
    return { tradeId: "tr-1", filledLots: input.lotSize };
  }
}

@Controller("/trades")
export class TradesController {
  @Post("/place", {
    permission: "trades:write",
    command: PlaceTradeCommand,
    body: PlaceTradeBody,
    responses: { 200: PlaceTradeResponse },
  })
  async place(@Body() body: { readonly symbol: string; readonly lotSize: number; readonly minPrice: number; readonly maxPrice: number }) {
    return { tradeId: "tr-1", filledLots: body.lotSize };
  }
}

@Module({
  name: "trades",
  controllers: [TradesController],
  commands: [PlaceTradeCommand],
  providers: [PlaceTradeCommand],
})
export class TradesModule {}
`,
      "utf8",
    );

    const okCompiled = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          detectOrphanModules: false,
          commandCapabilities: {
            requirePersistentAdapters: false,
            permission: true,
            audit: true,
            idempotency: true,
            transaction: true,
          },
          contracts: [
            {
              name: "placeTrade",
              target: { module: "trades", route: "POST /trades/place" },
              fields: [
                { path: "symbol", required: true, pattern: "^[A-Z]{3,8}$", notOneOf: ["INVALID"] },
                { path: "lotSize", positive: true, multipleOf: 100 },
                { path: "minPrice", lessThanOrEqualField: "maxPrice" },
                { path: "filledLots", phase: "postcondition", positive: true, multipleOf: 100 },
              ],
            },
          ],
        }),
        dir,
      ),
    );
    expect(okCompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // Invalid path (SC6014) and incompatible rule type (SC6015: numeric rule on string field "symbol")
    const schemaDiags = validateContractsAgainstGraph(
      [
        {
          name: "badTrade",
          target: { route: "POST /trades/place" },
          fields: [
            { path: "nonExistentField", required: true },
            { path: "symbol", positive: true },
          ],
        },
      ],
      okCompiled.graph,
    );
    expect(schemaDiags.map((d) => d.errorCode)).toEqual(["SC6014", "SC6015"]);

    // Verify LSP completions include Wave 7 symbols
    const lsp = new SupaCloudLanguageServer({ rootDir: dir });
    const initRes = await lsp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { rootPath: dir },
    });
    expect(initRes?.error).toBeUndefined();
    const tradeUri = pathToFileURL(join(dir, "src/trade.module.ts")).href;
    await lsp.handleMessage({
      jsonrpc: "2.0",
      method: "textDocument/didOpen",
      params: {
        textDocument: {
          uri: tradeUri,
          languageId: "typescript",
          version: 1,
          text: 'import { defineTransitiveModuleFabric } from "@supacloud/app/aspects";\ndefine',
        },
      },
    });
    const compRes = await lsp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "textDocument/completion",
      params: {
        textDocument: { uri: tradeUri },
        position: { line: 1, character: 6 },
      },
    });
    const rawResult = compRes?.result as { items?: Array<{ label: string }> } | Array<{ label: string }> | undefined;
    const items = Array.isArray(rawResult) ? rawResult : (rawResult?.items ?? []);
    const labels = items.map((i) => i.label);
    expect(labels).toContain("defineTransitiveModuleFabric");
    expect(labels).toContain("injectableReadCacheAspect");
    expect(labels).toContain("READ_CACHE_STORE");

    // Verify SC4230 governance ratchet catches per-constraint contract weakening (min: 100 -> 10, dropping required: true, relaxing multipleOf: 100 -> 50)
    const baseCfg = `export default {
  governance: "standard",
  contracts: [
    {
      name: "placeTrade",
      fields: [
        { path: "lotSize", required: true, min: 100, multipleOf: 100 },
      ],
    },
  ],
};`;
    const weakenedCfg = `export default {
  governance: "standard",
  contracts: [
    {
      name: "placeTrade",
      fields: [
        { path: "lotSize", min: 10, multipleOf: 50 },
      ],
    },
  ],
};`;
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: baseCfg,
      currentConfigSource: weakenedCfg,
    });
    expect(ratchet.ok).toBe(false);
    const sc4230Msgs = ratchet.diagnostics.filter((d) => d.errorCode === "SC4230").map((d) => d.message);
    expect(sc4230Msgs.some((m) => m.includes('disabling "required"'))).toBe(true);
    expect(sc4230Msgs.some((m) => m.includes('lowering "min"'))).toBe(true);
    expect(sc4230Msgs.some((m) => m.includes('relaxing "multipleOf"'))).toBe(true);
  }, 30_000);

  test("Review fixes: transitive weave QuickFix, injectable cache SC4044/SC4045, notOneOf SC6015, and hardened SC4230 ratchet", async () => {
    const dir = await makeTempDir("sc-metalama-w7-fixes-");
    linkWorkspacePackages(dir);
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            strict: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );

    const files: Record<string, string> = {
      // Anonymous weave rule & scope: "module-and-importers" rule in defineTransitiveModuleFabric
      "src/sdk-a.module.ts": `import { Module } from "@supacloud/app/core";
import { defineTransitiveModuleFabric } from "@supacloud/app/aspects";

@Module({
  name: "sdk-a",
  fabric: defineTransitiveModuleFabric({
    weave: [
      { target: "route", aspect: { name: "defaultRateLimitAspect", from: "@supacloud/app/aspects" } },
    ],
  }),
})
export class SdkAModule {}
`,
      "src/sdk-b.module.ts": `import { Module } from "@supacloud/app/core";
import { defineTransitiveModuleFabric } from "@supacloud/app/aspects";

@Module({
  name: "sdk-b",
  fabric: defineTransitiveModuleFabric({
    weave: [
      { id: "shared-rl", scope: "module-and-importers", target: "route", aspect: { name: "defaultRateLimitAspect", from: "@supacloud/app/aspects" } },
    ],
  }),
})
export class SdkBModule {}
`,
      "src/consumer.module.ts": `import { Controller, Get, Module } from "@supacloud/app/core";
import { SdkAModule } from "./sdk-a.module";
import { SdkBModule } from "./sdk-b.module";

@Controller("/c")
export class ConsumerController {
  @Get("/", { auth: "public", effect: false })
  ping() { return { ok: true }; }
}

@Module({
  name: "consumer",
  imports: [SdkAModule, SdkBModule],
  controllers: [ConsumerController],
})
export class ConsumerModule {}
`,
    };
    for (const [rel, content] of Object.entries(files)) {
      const abs = join(dir, rel);
      mkdirSync(join(abs, ".."), { recursive: true });
      await writeFile(abs, content, "utf8");
    }

    const conflictRes = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
        }),
        dir,
      ),
    );
    const sc4033 = conflictRes.diagnostics.find((d) => d.errorCode === "SC4033");
    expect(sc4033).toBeDefined();
    expect(sc4033?.fix?.type).toBe("remove_fabric_weave_rule");
    const fixedB = await applyDiagnosticFix(sc4033!.fix!, { rootDir: join(dir, "src"), dryRun: false });
    expect(fixedB.changed).toBe(true);

    // Also verify anonymous weave rule removal on sdk-a works directly
    const fixedA = await applyDiagnosticFix(
      {
        type: "remove_fabric_weave_rule",
        targetFile: "sdk-a.module.ts",
        policyId: "module:sdk-a#0",
        fabricId: "transitive-module:sdk-a",
        targetModule: "sdk-a",
      },
      { rootDir: join(dir, "src"), dryRun: true },
    );
    expect(fixedA.changed).toBe(true);
    expect(fixedA.content).not.toContain("defaultRateLimitAspect");

    // Verify SC4044 & SC4045 fire on injectableReadCacheAspect / injectableCacheInvalidationAspect
    const cacheDir = await makeTempDir("sc-metalama-w7-cache-gov-");
    linkWorkspacePackages(cacheDir);
    await writeFile(
      join(cacheDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            strict: true,
            skipLibCheck: true,
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ),
      "utf8",
    );
    mkdirSync(join(cacheDir, "src"), { recursive: true });
    await writeFile(
      join(cacheDir, "src/cache.schemas.ts"),
      `export const ItemBody = {
  type: "object",
  properties: { symbol: { type: "string" } },
  required: ["symbol"],
  additionalProperties: false,
} as const;
`,
      "utf8",
    );
    await writeFile(
      join(cacheDir, "src/cache.module.ts"),
      `import { Body, Controller, Get, Module, Post } from "@supacloud/app/core";
import {
  READ_CACHE_STORE,
  createInMemoryReadCacheStore,
  injectableCacheInvalidationAspect,
  injectableReadCacheAspect,
} from "@supacloud/app/aspects";
import { ItemBody } from "./cache.schemas";

@Controller("/items")
export class ItemsController {
  @Get("/", {
    auth: "authenticated",
    effect: false,
    aspects: [injectableReadCacheAspect({ ttlSeconds: 0, varyBy: "public" })],
  })
  async list() { return { ok: true }; }

  @Post("/", {
    auth: "authenticated",
    effect: false,
    body: ItemBody,
    aspects: [injectableCacheInvalidationAspect({ tags: ["items:*"] })],
  })
  async create(@Body() body: { readonly symbol: string }) { return body; }
}

@Module({
  name: "items",
  controllers: [ItemsController],
  providers: [{ provide: READ_CACHE_STORE, useValue: createInMemoryReadCacheStore() }],
})
export class ItemsModule {}
`,
      "utf8",
    );

    const cacheRes = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
        }),
        cacheDir,
      ),
    );
    expect(cacheRes.diagnostics.some((d) => d.errorCode === "SC4044" && d.message.includes("ttlSeconds"))).toBe(true);
    expect(cacheRes.diagnostics.some((d) => d.errorCode === "SC4044" && d.message.includes('varyBy: "public"'))).toBe(true);
    expect(cacheRes.diagnostics.some((d) => d.errorCode === "SC4045" && d.message.includes("items:*"))).toBe(true);

    // Verify SC6015 for incompatible notOneOf literal type against schema
    const notOneOfDiags = validateContractsAgainstGraph(
      [
        {
          name: "badNotOneOf",
          target: { route: "POST /items" },
          fields: [{ path: "symbol", notOneOf: [123] }],
        },
      ],
      cacheRes.graph,
    );
    expect(notOneOfDiags.some((d) => d.errorCode === "SC6015" && d.message.includes("notOneOf"))).toBe(true);

    // Verify hardened SC4230 ratchet checks: multipleOf: 0, widening oneOf, shrinking notOneOf, strictExplicitAspectOrder
    const ratchetBase = `export default {
  governance: "standard",
  strictExplicitAspectOrder: true,
  contracts: [
    {
      name: "orders",
      fields: [
        { path: "qty", multipleOf: 10 },
        { path: "status", oneOf: ["open", "closed"], notOneOf: ["banned", "legacy"] },
      ],
    },
  ],
};`;
    const ratchetWeak = `export default {
  governance: "standard",
  strictExplicitAspectOrder: false,
  contracts: [
    {
      name: "orders",
      fields: [
        { path: "qty", multipleOf: 0 },
        { path: "status", oneOf: ["open", "closed", "override"], notOneOf: ["banned"] },
      ],
    },
  ],
};`;
    const ratchetRes = checkGovernanceRatchet({
      baseConfigSource: ratchetBase,
      currentConfigSource: ratchetWeak,
    });
    expect(ratchetRes.ok).toBe(false);
    const msgs = ratchetRes.diagnostics.filter((d) => d.errorCode === "SC4230").map((d) => d.message);
    expect(msgs.some((m) => m.includes("strictExplicitAspectOrder"))).toBe(true);
    expect(msgs.some((m) => m.includes('relaxing "multipleOf"'))).toBe(true);
    expect(msgs.some((m) => m.includes('widening or removing "oneOf"'))).toBe(true);
    expect(msgs.some((m) => m.includes('shrinking or removing "notOneOf"'))).toBe(true);
  }, 35_000);
});
