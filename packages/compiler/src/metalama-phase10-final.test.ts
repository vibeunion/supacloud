import { describe, expect, test } from "bun:test";
import { existsSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeProject } from "./analyze";
import { materializeProjectAspects, verifyAspectDivorceEquivalence } from "./aspect-diff";
import { runAspectTestScenario } from "./aspect-testing";
import { checkProject, compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig } from "./config";
import { resolveDefaultAspects } from "./default-aspects";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { createIncrementalCompiler, ModuleDependencyGraph } from "./incremental";
import { formatGovernancePrSummaryMarkdown } from "./inspect";
import { SupaCloudLanguageServer } from "./lsp";

async function createTempWorkspace(files: Readonly<Record<string, string>>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "supacloud-metalama-wave10-"));
  const compilerNm = resolve(import.meta.dir, "../node_modules");
  const rootNm = resolve(import.meta.dir, "../../../node_modules");
  const appRoot = resolve(import.meta.dir, "../../app");
  const contractsRoot = resolve(import.meta.dir, "../../contracts");

  const tempNm = join(dir, "node_modules");
  await mkdir(join(tempNm, "@supacloud"), { recursive: true });
  if (existsSync(appRoot)) symlinkSync(appRoot, join(tempNm, "@supacloud", "app"));
  if (existsSync(contractsRoot)) symlinkSync(contractsRoot, join(tempNm, "@supacloud", "contracts"));
  for (const baseNm of [compilerNm, rootNm]) {
    const tb = join(baseNm, "typebox");
    if (existsSync(tb) && !existsSync(join(tempNm, "typebox"))) {
      symlinkSync(tb, join(tempNm, "typebox"));
    }
  }

  if (!Object.hasOwn(files, "tsconfig.json")) {
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            experimentalDecorators: true,
            skipLibCheck: true,
            noEmit: true,
            types: [],
          },
          include: ["src/**/*.ts"],
          exclude: ["generated", "node_modules"],
        },
        null,
        2,
      ),
      "utf8",
    );
  }

  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

describe("Metalama Wave 10 — Cross-Package Convergence & Final Bottleneck Closure", () => {
  test("Slice 2: enforces cannot-be-used-from (SC4251), layer-architecture.requireAllModulesLayered (SC4250), and SC4230 governance ratchets", async () => {
    const scenario = await runAspectTestScenario({
      files: {
        "src/billing.module.ts": `
          import { Injectable, Module } from "@supacloud/app";

          @Injectable()
          export class BillingVaultService {}

          @Module({
            name: "billing-internal",
            tags: ["layer:infra"],
            providers: [BillingVaultService],
            exports: [BillingVaultService],
          })
          export class BillingInternalModule {}
        `,
        "src/portal.module.ts": `
          import { Controller, Get, Module } from "@supacloud/app";
          import { BillingInternalModule, BillingVaultService } from "./billing.module";

          @Controller("/portal")
          export class PortalController {
            constructor(private readonly vault: BillingVaultService) {}
            @Get("/ping")
            ping() {
              void this.vault;
              return { ok: true };
            }
          }

          @Module({
            name: "public-portal",
            tags: ["public-surface", "layer:presentation"],
            imports: [BillingInternalModule],
            controllers: [PortalController],
          })
          export class PublicPortalModule {}
        `,
        "src/unlayered.module.ts": `
          import { Controller, Get, Module } from "@supacloud/app";

          @Controller("/rogue")
          export class RogueController {
            @Get("/")
            index() {
              return { rogue: true };
            }
          }

          @Module({
            name: "rogue-unlayered",
            controllers: [RogueController],
          })
          export class RogueUnlayeredModule {}
        `,
      },
      config: {
        architectureRules: [
          {
            id: "forbid-billing-in-public",
            kind: "cannot-be-used-from",
            targetModules: ["billing-internal"],
            targetTokens: ["BillingVaultService"],
            forbiddenTags: ["public-surface"],
          },
          {
            id: "strict-layers",
            kind: "layer-architecture",
            requireAllModulesLayered: true,
            layers: [
              { name: "presentation", matchTags: ["layer:presentation"], mayDependOnLayers: ["infra"] },
              { name: "infra", matchTags: ["layer:infra"], mayDependOnLayers: [] },
            ],
          },
        ],
      },
    });

    const codes = scenario.diagnostics.map((d) => d.errorCode);
    expect(codes).toContain("SC4251");
    expect(codes).toContain("SC4250");
    const sc4251 = scenario.diagnostics.find((d) => d.errorCode === "SC4251" && d.fix !== undefined);
    expect(sc4251?.fix?.type).toBe("remove_module_import");
    const sc4250Unassigned = scenario.diagnostics.find(
      (d) => d.errorCode === "SC4250" && d.message.includes("rogue-unlayered"),
    );
    expect(sc4250Unassigned).toBeDefined();

    // Governance ratchet anti-weakening verification (SC4230)
    const baseConfigSource = `export default defineSupacloudConfig({
      architectureRules: [
        {
          id: "forbid-billing-in-public",
          kind: "cannot-be-used-from",
          targetModules: ["billing-internal"],
          forbiddenModules: ["public-portal", "partner-edge"],
          forbiddenTags: ["public-surface"],
        },
        {
          id: "strict-layers",
          kind: "layer-architecture",
          requireAllModulesLayered: true,
          layers: [
            { name: "presentation", matchTags: ["layer:presentation"], mayDependOnLayers: ["infra"] },
            { name: "infra", matchTags: ["layer:infra"], mayDependOnLayers: [] },
          ],
        },
      ],
    });`;
    const currentConfigSource = `export default defineSupacloudConfig({
      architectureRules: [
        {
          id: "forbid-billing-in-public",
          kind: "cannot-be-used-from",
          targetModules: ["billing-internal"],
          forbiddenModules: ["public-portal"],
          forbiddenTags: ["public-surface"],
        },
        {
          id: "strict-layers",
          kind: "layer-architecture",
          requireAllModulesLayered: false,
          excludeModules: ["rogue-unlayered"],
          layers: [
            { name: "presentation", matchTags: ["layer:presentation"], mayDependOnLayers: ["infra"] },
            { name: "infra", matchTags: ["layer:infra"], mayDependOnLayers: [] },
          ],
        },
      ],
    });`;
    const ratchet = checkGovernanceRatchet({ baseConfigSource, currentConfigSource });
    expect(ratchet.ok).toBe(false);
    expect(ratchet.diagnostics.filter((d) => d.errorCode === "SC4230").length).toBeGreaterThanOrEqual(3);
  });

  test("Slice 2: supports role:<role> and wildcard * in skipAspects ([ExcludeAspect]) while preserving operation-explicit replacements", async () => {
    const scenario = await runAspectTestScenario({
      files: {
        "src/aspects.ts": `
          import { defineStaticAspect } from "@supacloud/app";

          export const defaultTelemetryAspect = defineStaticAspect(
            { role: "telemetry", effectKind: "observer" },
            async (_ctx, next) => next(),
          );
          export const defaultBackpressureAspect = defineStaticAspect(
            { role: "backpressure", effectKind: "guard" },
            async (_ctx, next) => next(),
          );
          export const customRouteBackpressureAspect = defineStaticAspect(
            { role: "backpressure", effectKind: "guard" },
            async (_ctx, next) => next(),
          );
          export const probeOnlyObserverAspect = defineStaticAspect(
            { role: "telemetry", effectKind: "observer" },
            async (_ctx, next) => next(),
          );
        `,
        "src/orders.module.ts": `
          import { Controller, Get, Module } from "@supacloud/app";
          import { customRouteBackpressureAspect, probeOnlyObserverAspect } from "./aspects";

          @Controller({
            path: "/orders",
            skipAspects: [{ name: "role:backpressure", reason: "controller uses custom route limiter" }],
          })
          export class OrdersController {
            @Get("/list", { aspects: [customRouteBackpressureAspect] })
            list() {
              return [];
            }

            @Get("/healthz", {
              skipAspects: [{ name: "*", reason: "bare liveness probe" }],
              aspects: [probeOnlyObserverAspect],
            })
            healthz() {
              return { ok: true };
            }
          }

          @Module({
            name: "orders",
            controllers: [OrdersController],
          })
          export class OrdersModule {}
        `,
      },
      config: {
        strict: false,
        defaultAspects: {
          route: [
            { name: "defaultTelemetryAspect", from: "./aspects" },
            { name: "defaultBackpressureAspect", from: "./aspects" },
          ],
        },
      },
    });

    expect(scenario.ok).toBe(true);
    const listTarget = scenario.targets.find((t) => t.operation === "GET /orders/list");
    expect(listTarget?.aspects.map((a) => a.name)).toEqual([
      "defaultTelemetryAspect",
      "customRouteBackpressureAspect",
    ]);

    const healthTarget = scenario.targets.find((t) => t.operation === "GET /orders/healthz");
    expect(healthTarget?.aspects.map((a) => a.name)).toEqual(["probeOnlyObserverAspect"]);
  });

  test("Slice 3: lossless metalama divorce materializes both config-bound and colocated contracts into src/aspects/contracts.materialized.ts", async () => {
    const dir = await createTempWorkspace({
      "supacloud.config.ts": `
        import { defineSupacloudConfig } from "@supacloud/compiler";

        export default defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          requireRouteContracts: false,
          detectOrphanModules: false,
          contracts: [
            {
              name: "orderSearchQuery",
              target: { module: "orders", route: "GET /orders" },
              fields: [{ path: "limit", positive: true, max: 100 }],
            },
          ],
        });
      `,
      "src/schemas.ts": `
        import { Type } from "typebox";

        export const SearchQuery = Type.Object({
          limit: Type.Number(),
        });
        export const CreateOrderBody = Type.Object({
          amount: Type.Number(),
          code: Type.String(),
        });
      `,
      "src/orders.module.ts": `
        import { Body, Command, Controller, Get, Module, Post, Query } from "@supacloud/app";
        import { CreateOrderBody, SearchQuery } from "./schemas";

        @Command({
          name: "orders.create",
          input: CreateOrderBody,
          permission: "orders:write",
          audit: "orders.created",
          idempotency: "required",
          transaction: "none",
          contracts: [
            { path: "amount", required: true, positive: true },
            { path: "code", required: true, trimmed: true, minLength: 3 },
          ],
        })
        export class CreateOrderCommand {
          execute(input: { amount: number; code: string }) {
            return { ok: true, amount: input.amount };
          }
        }

        @Controller("/orders")
        export class OrdersController {
          @Get("/", { query: SearchQuery })
          list(@Query("limit") _limit: number) {
            return [];
          }

          @Post("/", { body: CreateOrderBody, command: CreateOrderCommand })
          create(@Body() _body: { amount: number; code: string }) {
            return { ok: true };
          }
        }

        @Module({
          name: "orders",
          controllers: [OrdersController],
          commands: [CreateOrderCommand],
        })
        export class OrdersModule {}
      `,
    });

    try {
      const rootDir = join(dir, "src");
      const outDir = join(dir, "generated");
      const configuredContracts = [
        {
          name: "orderSearchQuery",
          target: { module: "orders", route: "GET /orders" },
          fields: [{ path: "limit", positive: true, max: 100 }],
        },
      ] as const;

      const beforeRaw = await analyzeProject(rootDir);
      const beforeWoven = await resolveDefaultAspects(beforeRaw, undefined, rootDir, undefined, undefined, {
        contracts: configuredContracts,
      });

      const materialized = await materializeProjectAspects({
        rootDir,
        projectDir: dir,
        outDir,
        contracts: configuredContracts,
        stripConfigPolicies: true,
        dryRun: false,
      });

      expect(materialized.operationsMaterialized).toBe(2);
      const materializedContractsPath = join(rootDir, "aspects", "contracts.materialized.ts");
      expect(existsSync(materializedContractsPath)).toBe(true);
      const strippedSrc = await readFile(join(rootDir, "orders.module.ts"), "utf8");
      expect(strippedSrc).not.toContain("contracts:");
      expect(strippedSrc).toContain("createOrderSearchQueryContractAspect()");

      const strippedConfig = await readFile(join(dir, "supacloud.config.ts"), "utf8");
      expect(strippedConfig).not.toContain("orderSearchQuery");

      // Re-analyze & compile cleanly from scratch without any implicit contracts config or pre-existing generated/ directory
      const afterRaw = await analyzeProject(rootDir);
      const afterWoven = await resolveDefaultAspects(afterRaw, undefined, rootDir);
      const eq = verifyAspectDivorceEquivalence(beforeWoven.graph, afterWoven.graph);
      expect(eq).toEqual({ equivalent: true, mismatches: [] });

      const baseCompileOpts = compileOptionsFromConfig(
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
      );
      const compiled = await compileProject(baseCompileOpts);
      expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      const checked = await checkProject(baseCompileOpts);
      expect(checked.upToDate).toBe(true);
      expect(checked.mismatches).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Slice 4: incremental compiler tracks contracts/storageBuckets optionsKey, cmd.schemaImports & job.file dependencies, and checkProject verifies storage-buckets.ts", async () => {
    const dir = await createTempWorkspace({
      "src/schemas.ts": `
        import { Type } from "typebox";

        export const CmdInput = Type.Object({
          amount: Type.Number(),
        });
      `,
      "src/sync.job.ts": `
        import { Job } from "@supacloud/app";

        @Job({
          name: "orders.sync",
          mode: "task",
          idempotency: "required",
          timeoutSec: 30,
        })
        export class OrdersSyncJob {
          run() {
            return { synced: 1 };
          }
        }
      `,
      "src/orders.module.ts": `
        import { Command, Controller, Get, InfraResource, Module } from "@supacloud/app";
        import { CmdInput } from "./schemas";
        import { OrdersSyncJob } from "./sync.job";

        @InfraResource({ name: "invoices", kind: "bucket" })
        export class InvoicesBucket {}

        @Command({
          name: "orders.charge",
          input: CmdInput,
          permission: "orders:charge",
          audit: "orders.charged",
          idempotency: "required",
          transaction: "none",
        })
        export class ChargeOrderCommand {
          execute(input: { amount: number }) {
            return { charged: input.amount };
          }
        }

        @Controller("/orders")
        export class OrdersController {
          @Get("/ping")
          ping() {
            return { ok: true };
          }
        }

        @Module({
          name: "orders",
          resources: [InvoicesBucket],
          controllers: [OrdersController],
          commands: [ChargeOrderCommand],
          jobs: [OrdersSyncJob],
        })
        export class OrdersModule {}
      `,
    });

    try {
      const inc = createIncrementalCompiler();
      const makeOpts = (extra: Record<string, unknown> = {}) =>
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
            storageBuckets: [
              {
                id: "invoices",
                pathPattern: "{auth.tenantId}/*",
                fileSizeLimit: 10_485_760,
                allowedMimeTypes: ["application/pdf", "image/*"],
              },
            ],
            ...extra,
          }),
          dir,
        );

      const first = await inc.compile(makeOpts());
      expect(first.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
      expect(first.stats.cacheHit).toBe(false);

      const depGraph = new ModuleDependencyGraph(first.graph.modules);
      expect(depGraph.getAffectedModules(["schemas.ts"])).toContain("orders");
      expect(depGraph.getAffectedModules(["sync.job.ts"])).toContain("orders");

      const second = await inc.compile(makeOpts(), []);
      expect(second.stats.cacheHit).toBe(true);

      // Mutating `contracts` in CompileOptions must invalidate optionsKey
      const third = await inc.compile(
        makeOpts({
          contracts: [
            {
              name: "chargeContract",
              target: { module: "orders", command: "orders.charge" },
              fields: [{ path: "amount", positive: true }],
            },
          ],
        }),
        [],
      );
      expect(third.stats.cacheHit).toBe(false);
      expect(existsSync(join(dir, "generated", "contracts.ts"))).toBe(true);

      // checkProject must verify storage-buckets.ts drift
      const bucketsArtifact = join(dir, "generated", "storage-buckets.ts");
      expect(existsSync(bucketsArtifact)).toBe(true);
      await writeFile(bucketsArtifact, "// drifted\n", "utf8");
      const driftCheck = await checkProject(
        makeOpts({
          contracts: [
            {
              name: "chargeContract",
              target: { module: "orders", command: "orders.charge" },
              fields: [{ path: "amount", positive: true }],
            },
          ],
        }),
      );
      expect(driftCheck.upToDate).toBe(false);
      expect(driftCheck.mismatches.some((m) => m.startsWith("storage-buckets.ts:"))).toBe(true);
      await inc.reset();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Slice 5: runAspectTestScenario resolves TypeBox & ControllerFabric, LSP serves Wave 8-10 hover/definition/codeLens/completions, and governance scorecard tallies Wave 8-10 codes", async () => {
    const scenario = await runAspectTestScenario({
      files: {
        "src/schemas.ts": `
          import { Type } from "typebox";

          export const ItemQuery = Type.Object({
            limit: Type.Number(),
          });
        `,
        "src/aspects.ts": `
          import { defineControllerFabric, defineStaticAspect } from "@supacloud/app";

          export const itemGuardAspect = defineStaticAspect(
            { role: "authz", effectKind: "guard" },
            async (_ctx, next) => next(),
          );

          export const itemCtrlFabric = defineControllerFabric({
            verify: { forbidControllerWriteSql: true },
            weave: [{ aspect: itemGuardAspect }],
          });
        `,
        "src/items.module.ts": `
          import { Command, Controller, Get, Module, Query } from "@supacloud/app";
          import { ItemQuery } from "./schemas";
          import { itemCtrlFabric } from "./aspects";

          @Command({
            name: "items.archive",
            permission: "items:write",
            audit: "items.archived",
            idempotency: "required",
            transaction: "none",
          })
          export class ArchiveItemCommand {
            execute() {
              return { archived: true };
            }
          }

          @Controller({ path: "/items", fabric: itemCtrlFabric })
          export class ItemsController {
            @Get("/", {
              query: ItemQuery,
              contracts: [{ path: "limit", positive: true }],
            })
            listItems(@Query("limit") _limit: number) {
              return [];
            }
          }

          @Module({
            name: "items",
            controllers: [ItemsController],
            commands: [ArchiveItemCommand],
          })
          export class ItemsModule {}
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
      },
    });

    expect(scenario.ok).toBe(true);
    expect(scenario.controllerFabrics.length).toBe(1);
    expect(scenario.effectiveContracts.length).toBe(1);
    expect(scenario.snapshot).toContain("Colocated Controller Fabrics (1):");

    // Live LSP verification
    const dir = await createTempWorkspace({
      "src/aspects.ts": `
        import { defineControllerFabric, defineStaticAspect } from "@supacloud/app";

        export const itemGuardAspect = defineStaticAspect(
          { role: "authz", effectKind: "guard" },
          async (_ctx, next) => next(),
        );
        export const itemCtrlFabric = defineControllerFabric({
          verify: { forbidControllerWriteSql: true },
          weave: [{ aspect: itemGuardAspect }],
        });
      `,
      "src/items.module.ts": [
        'import { Command, Controller, Get, Module } from "@supacloud/app";',
        'import { itemCtrlFabric, itemGuardAspect } from "./aspects";',
        "",
        '@Command({ name: "items.archive", permission: "items:write", audit: "items.archived", idempotency: "required", transaction: "none" })',
        "export class ArchiveItemCommand {",
        "  execute() { return { ok: true }; }",
        "}",
        "",
        '@Controller({ path: "/items", fabric: itemCtrlFabric })',
        "export class ItemsController {",
        '  @Get("/", { aspects: [itemGuardAspect], contracts: [{ path: "id", required: true }] })',
        "  listItems() { return ArchiveItemCommand; }",
        "}",
        "",
        '@Module({ name: "items", controllers: [ItemsController], commands: [ArchiveItemCommand] })',
        "export class ItemsModule {}",
      ].join("\n"),
    });

    try {
      const lsp = new SupaCloudLanguageServer({ rootDir: join(dir, "src") });
      const modFile = join(dir, "src", "items.module.ts");
      const modUri = pathToFileURL(modFile).toString();
      const modText = await readFile(modFile, "utf8");

      await lsp.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: { rootPath: join(dir, "src") } });
      await lsp.handleMessage({
        jsonrpc: "2.0",
        method: "textDocument/didOpen",
        params: { textDocument: { uri: modUri, text: modText } },
      });

      const hoverCtrl = await lsp.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "textDocument/hover",
        params: { textDocument: { uri: modUri }, position: { line: 9, character: 16 } },
      });
      expect(JSON.stringify(hoverCtrl?.result)).toContain("TypeFabric");

      const hoverRoute = await lsp.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "textDocument/hover",
        params: { textDocument: { uri: modUri }, position: { line: 11, character: 4 } },
      });
      expect(JSON.stringify(hoverRoute?.result)).toContain("Colocated Contracts: 1 rule(s)");

      const defCmd = await lsp.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "textDocument/definition",
        params: { textDocument: { uri: modUri }, position: { line: 11, character: 26 } },
      });
      expect(JSON.stringify(defCmd?.result)).toContain("items.module.ts");

      const defAspect = await lsp.handleMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "textDocument/definition",
        params: { textDocument: { uri: modUri }, position: { line: 10, character: 26 } },
      });
      expect(JSON.stringify(defAspect?.result)).toContain("aspects.ts");

      const lenses = await lsp.handleMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "textDocument/codeLens",
        params: { textDocument: { uri: modUri } },
      });
      const lensArr = (lenses?.result ?? []) as Array<{ command: { title: string; arguments: Array<{ subject?: string }> } }>;
      expect(lensArr.some((l) => l.command.title === "Diff Woven AOP" && l.command.arguments[0]?.subject === "GET /items")).toBe(true);

      const completions = await lsp.handleMessage({
        jsonrpc: "2.0",
        id: 7,
        method: "textDocument/completion",
        params: { textDocument: { uri: modUri }, position: { line: 10, character: 55 } },
      });
      const compLabels = ((completions?.result as { items: Array<{ label: string }> })?.items ?? []).map((i) => i.label);
      expect(compLabels).toContain("createRoutePermissionAspect");
      expect(compLabels).toContain("positive");

      await lsp.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const md = formatGovernancePrSummaryMarkdown({
      ok: false,
      diagnostics: [
        { severity: "error", code: "arch-cannot-be-used-from", errorCode: "SC4251", message: "forbidden usage" },
        { severity: "error", code: "aspect-mutable-module-state", errorCode: "SC4051", message: "mutable state" },
      ],
      ratchetOk: true,
    });
    expect(md).toContain("boundary/mutation=1, hygiene=1");
  });
});
