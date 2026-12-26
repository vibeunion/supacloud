import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { compileProject } from "./compile";
import { compileOptionsFromConfig, defineSupacloudConfig, type SupaCloudConfig } from "./config";
import { lintAspectUsage } from "./deep-diagnostics";
import { writeFixtureProject } from "./fixtures/helpers";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "./fixtures/runtime-source";
import {
  createExecutionPlans,
  formatAspectInspectionText,
  inspectApplicationAspects,
} from "./inspect";
import { renderExpandedStaticPipeline } from "./lsp";
import type { ApplicationGraph } from "./types";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const PHASE2_RUNTIME_SOURCE = RUNTIME_SOURCE
  .replace(
    "export class InjectionToken<T = unknown> {",
    "export class InjectionToken<T = unknown> {\n  readonly __tokenType?: T;",
  )
  .replace(
    "export function Injectable(_options: { scope?: string; deps?: unknown[] } = {})",
    'export function Injectable(_options: { scope?: string; deps?: unknown[]; providedIn?: "root" } = {})',
  ) + `
export const Type = {
  Object: <T extends Record<string, unknown>>(props: T): { readonly kind: "object"; readonly props: T } => ({ kind: "object", props }),
  String: (): { readonly kind: "string" } => ({ kind: "string" }),
  Boolean: (): { readonly kind: "boolean" } => ({ kind: "boolean" }),
};

export interface StaticAspectTargetMeta {
  readonly kind: "route" | "command" | "job";
  readonly name: string;
  readonly module: string;
  readonly moduleTags: readonly string[];
  readonly controller?: string;
  readonly handler?: string;
  readonly httpMethod?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";
  readonly routePath?: string;
  readonly auth?: "public" | "authenticated" | "permission";
  readonly permission?: string;
  readonly idempotency: "required" | "none";
  readonly transaction: "required" | "none";
  readonly audit?: string;
  readonly cacheTags: readonly string[];
  readonly invalidateTags: readonly string[];
}

export interface TestAspectContext {
  readonly kind: "route" | "command" | "job";
  readonly name: string;
  readonly input: unknown;
  readonly target?: StaticAspectTargetMeta;
}

export type TestAspect = (ctx: TestAspectContext, next: () => Promise<unknown>) => unknown | Promise<unknown>;

export function defineStaticAspect(_meta: Record<string, unknown>, run: TestAspect): TestAspect {
  return (ctx, next) => run(ctx, next);
}

type TokenOrClass<T = unknown> =
  | (abstract new (...args: never[]) => T)
  | InjectionToken<T>;

type DepEntry<T = unknown> =
  | TokenOrClass<T>
  | { readonly token: TokenOrClass<T>; readonly optional?: boolean; readonly self?: boolean; readonly skipSelf?: boolean };

type InferSingleDep<D> =
  D extends { readonly token: infer Inner; readonly optional: true }
    ? (Inner extends abstract new (...args: never[]) => infer C ? C | null : Inner extends InjectionToken<infer V> ? V | null : unknown)
    : D extends { readonly token: infer Inner }
      ? (Inner extends abstract new (...args: never[]) => infer C ? C : Inner extends InjectionToken<infer V> ? V : unknown)
      : D extends abstract new (...args: never[]) => infer C
        ? C
        : D extends InjectionToken<infer V>
          ? V
          : unknown;

type InferDeps<T extends readonly unknown[]> = { [K in keyof T]: InferSingleDep<T[K]> };

export function defineInjectableAspect<const TDeps extends readonly DepEntry[]>(
  _options: { readonly deps: TDeps; readonly scope?: "application" | "request" | "job" } & Record<string, unknown>,
  factory: (...deps: InferDeps<TDeps>) => TestAspect,
): TestAspect & { instantiate(...deps: InferDeps<TDeps>): TestAspect } {
  const uninstantiated: TestAspect = () => {
    throw Object.assign(new Error("ASPECT_DI_NOT_INSTANTIATED"), { code: "ASPECT_DI_NOT_INSTANTIATED" });
  };
  return Object.assign(uninstantiated, {
    instantiate: (...deps: InferDeps<TDeps>): TestAspect => factory(...deps),
  });
}
`;

describe("Metalama Phase-2 Alignment: Intrinsic Metadata, Static DI Aspects, Pre-Frozen ctx.target, Transitive requires, Monomorphic Unrolling, and SC4036 Contracts", () => {
  test("compiles and executes defineStaticAspect, defineInjectableAspect (application + request scope), transitive requires, pre-frozen ctx.target, and monomorphic pipeline unrolling", async () => {
    const root = await makeTempDir("supacloud-metalama-phase2-e2e-");

    await writeFixtureProject(root, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/runtime.ts": PHASE2_RUNTIME_SOURCE,
      "src/contracts/invoices.contracts.ts": `
import { Type } from "../runtime";

export const InvoiceInput = Type.Object({ amount: Type.String() });
export const InvoiceOut = Type.Object({ ok: Type.Boolean() });
`,
      "src/aspects/prereqs.ts": `
import { defineStaticAspect, type StaticAspectTargetMeta } from "../runtime";

export const traceEvents: string[] = [];
export const observedTargets: Array<StaticAspectTargetMeta | undefined> = [];

export const correlationAspect = defineStaticAspect(
  {
    effectKind: "observer",
    role: "telemetry",
    stateful: { reason: "Test fixture records aspect invocations in traceEvents and observedTargets." },
  },
  async (ctx, next) => {
    traceEvents.push("correlation:" + ctx.name + ":" + (ctx.target?.module ?? "none"));
    observedTargets.push(ctx.target);
    return await next();
  },
);

export const tenantGuardAspect = defineStaticAspect(
  {
    effectKind: "guard",
    role: "authz",
    requires: [{ name: "correlationAspect", from: "./prereqs" }],
    stateful: { reason: "Test fixture records aspect invocations in traceEvents." },
  },
  async (ctx, next) => {
    traceEvents.push("tenant-guard:" + ctx.name);
    return await next();
  },
);
`,
      "src/aspects/di-aspects.ts": `
import { Injectable, InjectionToken, defineInjectableAspect, defineStaticAspect } from "../runtime";
import { traceEvents } from "./prereqs";

@Injectable({ providedIn: "root" })
export class RootTelemetrySink {
  readonly records: string[] = [];
  record(entry: string): void {
    this.records.push(entry);
  }
}

@Injectable({ scope: "request" })
export class RequestCorrelationStore {
  private static seq = 0;
  readonly requestSeq = ++RequestCorrelationStore.seq;
}

export const OPTIONAL_REGION_TOKEN = new InjectionToken<string>("supacloud.test.optional-region");

export const appTelemetryAspect = defineInjectableAspect(
  {
    deps: [RootTelemetrySink],
    scope: "application",
    effectKind: "observer",
    role: "telemetry",
    order: { before: ["correlationAspect"] },
    stateful: { reason: "Test fixture records aspect invocations in traceEvents." },
  },
  (sink) => async (ctx, next) => {
    sink.record((ctx.target?.httpMethod ?? ctx.kind) + ":" + (ctx.target?.routePath ?? ctx.name));
    traceEvents.push("app-di:" + ctx.name);
    return await next();
  },
);

export const requestAuditAspect = defineInjectableAspect(
  {
    deps: [RequestCorrelationStore, { token: OPTIONAL_REGION_TOKEN, optional: true }],
    scope: "request",
    effectKind: "observer",
    role: "telemetry",
    requires: [{ name: "tenantGuardAspect", from: "./prereqs" }],
    stateful: { reason: "Test fixture records aspect invocations in traceEvents." },
  },
  (reqStore, region) => async (ctx, next) => {
    traceEvents.push("req-di:" + reqStore.requestSeq + ":" + String(region) + ":" + (ctx.target?.handler ?? "unknown"));
    return await next();
  },
);

export const commandComplianceAspect = defineStaticAspect(
  {
    effectKind: "interceptor",
    role: "custom",
    requireTargetContract: {
      requireAudit: true,
      requireModuleTags: ["domain:billing"],
    },
    stateful: { reason: "Test fixture records aspect invocations in traceEvents." },
  },
  async (ctx, next) => {
    traceEvents.push("cmd-compliance:" + (ctx.target?.audit ?? "no-audit"));
    return await next();
  },
);
`,
      "src/features/invoices/invoices.module.ts": `
import { Body, Command, Controller, Get, Injectable, Module, Post } from "../../runtime";
import { InvoiceInput, InvoiceOut } from "../../contracts/invoices.contracts";
import {
  RequestCorrelationStore,
  appTelemetryAspect,
  commandComplianceAspect,
  requestAuditAspect,
} from "../../aspects/di-aspects";

@Injectable()
@Command({
  name: "invoices.issue",
  permission: "invoices:issue",
  transaction: "required",
  idempotency: "required",
  audit: "invoices.issued",
  aspects: [commandComplianceAspect],
})
export class IssueInvoiceCommand {
  async execute() {
    return { ok: true };
  }
}

@Controller("/invoices")
export class InvoicesController {
  @Get("/", {
    auth: "authenticated",
    responses: { 200: InvoiceOut },
    tags: ["invoices:list"],
    effectMode: "simple",
    aspects: [requestAuditAspect, appTelemetryAspect],
  })
  async list() {
    return { ok: true };
  }

  @Post("/", {
    permission: "invoices:issue",
    command: IssueInvoiceCommand,
    body: InvoiceInput,
    responses: { 200: InvoiceOut },
    invalidateTags: ["invoices:list"],
    effectMode: "simple",
  })
  async issue(@Body() _body: { amount: string }) {
    return { ok: true };
  }
}

@Module({
  name: "invoices",
  tags: ["domain:billing", "type:feature"],
  providers: [RequestCorrelationStore, IssueInvoiceCommand],
  controllers: [InvoicesController],
  commands: [IssueInvoiceCommand],
})
export class InvoicesModule {}
`,
    });

    const config: SupaCloudConfig = defineSupacloudConfig({
      root: "src",
      outDir: "generated",
      governance: "starter",
      detectOrphanModules: false,
      treeShakeUnusedProviders: true,
    });
    const compileOpts = compileOptionsFromConfig(config, root);
    const result = await compileProject(compileOpts);
    const errors = result.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);

    // RootTelemetrySink is consumed solely by appTelemetryAspect; SC5001 must NOT flag or tree-shake it away
    expect(result.diagnostics.some((d) => d.code === "unused-root-provider")).toBe(false);

    // Verify transitive requires + intrinsic order:
    // appTelemetryAspect (before correlationAspect) -> correlationAspect (<- tenantGuardAspect) -> tenantGuardAspect (<- requestAuditAspect) -> requestAuditAspect
    const plans = createExecutionPlans(result.graph);
    const listPlan = plans.find((p) => p.kind === "route" && p.name === "GET /invoices");
    expect(listPlan?.stages).toEqual([
      "route.aspect[0]:appTelemetryAspect",
      "route.aspect[1]:correlationAspect",
      "route.aspect[2]:tenantGuardAspect",
      "route.aspect[3]:requestAuditAspect",
      "handler",
    ]);
    expect(listPlan?.aspectProvenance).toEqual([
      {
        name: "appTelemetryAspect",
        binding: "explicit",
        declaredBy: "route",
        boundary: "route",
      },
      {
        name: "correlationAspect",
        binding: "explicit",
        declaredBy: "route",
        boundary: "route",
        requiredBy: "tenantGuardAspect",
      },
      {
        name: "tenantGuardAspect",
        binding: "explicit",
        declaredBy: "route",
        boundary: "route",
        requiredBy: "requestAuditAspect",
      },
      {
        name: "requestAuditAspect",
        binding: "explicit",
        declaredBy: "route",
        boundary: "route",
      },
    ]);

    const inspectionText = formatAspectInspectionText(inspectApplicationAspects(result.graph));
    expect(inspectionText).toContain("correlationAspect [explicit/route <- tenantGuardAspect]");
    expect(inspectionText).toContain("tenantGuardAspect [explicit/route <- requestAuditAspect]");

    const lspPreview = renderExpandedStaticPipeline(result.graph, "InvoicesController");
    expect(lspPreview).toContain("correlationAspect (explicit/route <- tenantGuardAspect)");

    // Inspect generated application.ts code structure
    const generatedAppPath = join(root, "generated", "application.ts");
    const generatedCode = await readFile(generatedAppPath, "utf8");
    // 1. Pre-frozen static target metadata constants emitted at module top-level
    expect(generatedCode).toContain("__aspectTarget_Invoices_1: CompiledAspectTargetMeta = Object.freeze(");
    // 2. DI aspects instantiated via .instantiate(...) in static factories
    expect(generatedCode).toContain("appTelemetryAspect.instantiate(");
    expect(generatedCode).toContain("requestAuditAspect.instantiate(");
    // 3. Non-command GET route with observer/guard aspects emits unrolled monomorphic fast path
    expect(generatedCode).toContain('if (observe === undefined && context.kind !== "command")');

    // Dynamically import generated/application.ts and execute at runtime!
    const prereqsMod = (await import(pathToFileURL(join(root, "src/aspects/prereqs.ts")).href)) as {
      traceEvents: string[];
      observedTargets: Array<Record<string, unknown> | undefined>;
    };
    const diAspectsMod = (await import(pathToFileURL(join(root, "src/aspects/di-aspects.ts")).href)) as {
      RootTelemetrySink: new () => { records: string[] };
    };
    const generatedMod = (await import(pathToFileURL(generatedAppPath).href)) as {
      createCompiledModules(): Array<{
        name: string;
        createServices(deps: Record<string, unknown>, imported: Record<string, Record<string, unknown>>): Record<string, unknown>;
        createRequestScope?(
          services: Record<string, unknown>,
          ctx: unknown,
          imported?: Record<string, Record<string, unknown>>,
        ): Promise<Record<string, unknown>>;
        controllers: Array<{
          routes: Array<{
            method: string;
            aspectPipeline?: (
              ctx: Record<string, unknown>,
              next: () => unknown | Promise<unknown>,
              observe?: (stage: string, run: () => unknown | Promise<unknown>) => unknown | Promise<unknown>,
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

    const compiledModules = generatedMod.createCompiledModules();
    const rootMod = compiledModules.find((m) => m.name !== "invoices");
    const invoicesMod = compiledModules.find((m) => m.name === "invoices")!;
    const rootServices = rootMod ? rootMod.createServices({}, {}) : {};
    const importedMap = rootMod ? { [rootMod.name]: rootServices } : {};
    const invoicesServices = invoicesMod.createServices({}, importedMap);

    // Non-enumerable DI aspect slots must NOT pollute Object.keys(services)
    expect(Object.keys(invoicesServices).some((k) => k.startsWith("__aspect_"))).toBe(false);

    const getRoute = invoicesMod.controllers[0]!.routes.find((r) => r.method === "GET")!;
    expect(getRoute.aspectPipeline).toBeDefined();
    expect(invoicesMod.createRequestScope).toBeDefined();

    // Execute Request #1 on unrolled fast path (`observe === undefined`)
    const reqScope1 = await invoicesMod.createRequestScope!(invoicesServices, { reqId: "r1" }, importedMap);
    expect(Object.keys(reqScope1).some((k) => k.startsWith("__aspect_"))).toBe(false);
    const out1 = await getRoute.aspectPipeline!(
      {
        kind: "route",
        name: "GET /invoices",
        input: {},
        services: invoicesServices,
        scope: reqScope1,
      },
      () => ({ items: [1, 2] }),
    );
    expect(out1).toEqual({ items: [1, 2] });

    // Execute Request #2 with a fresh request scope to prove per-request DI aspect isolation + zero-allocation target reuse
    const reqScope2 = await invoicesMod.createRequestScope!(invoicesServices, { reqId: "r2" }, importedMap);
    await getRoute.aspectPipeline!(
      {
        kind: "route",
        name: "GET /invoices",
        input: {},
        services: invoicesServices,
        scope: reqScope2,
      },
      () => ({ items: [3] }),
    );

    expect(prereqsMod.traceEvents).toEqual([
      "app-di:GET /invoices",
      "correlation:GET /invoices:invoices",
      "tenant-guard:GET /invoices",
      "req-di:1:null:list",
      "app-di:GET /invoices",
      "correlation:GET /invoices:invoices",
      "tenant-guard:GET /invoices",
      "req-di:2:null:list",
    ]);

    // Pre-frozen ctx.target has exact referential identity across requests (zero per-request allocation)
    const target1 = prereqsMod.observedTargets[0]!;
    const target2 = prereqsMod.observedTargets[1]!;
    expect(target1).toBe(target2);
    expect(Object.isFrozen(target1)).toBe(true);
    expect(Object.isFrozen(target1["moduleTags"])).toBe(true);
    expect(target1).toMatchObject({
      kind: "route",
      name: "GET /invoices",
      module: "invoices",
      moduleTags: ["domain:billing", "type:feature"],
      controller: "InvoicesController",
      handler: "list",
      httpMethod: "GET",
      routePath: "/invoices",
      auth: "authenticated",
      cacheTags: ["invoices:list"],
    });

    // RootTelemetrySink singleton accumulated both requests
    const rootSink = rootServices["rootTelemetrySink"] as InstanceType<typeof diAspectsMod.RootTelemetrySink>;
    expect(rootSink.records).toEqual(["GET:/invoices", "GET:/invoices"]);

    // Execute Request #3 WITH `observe` callback to prove traced fallback path still reports every stage
    const observedStages: string[] = [];
    const reqScope3 = await invoicesMod.createRequestScope!(invoicesServices, { reqId: "r3" }, importedMap);
    await getRoute.aspectPipeline!(
      {
        kind: "route",
        name: "GET /invoices",
        input: {},
        services: invoicesServices,
        scope: reqScope3,
      },
      () => ({ ok: true }),
      async (stage, run) => {
        observedStages.push(stage);
        return await run();
      },
    );
    expect(observedStages).toEqual([
      "aspect[0]:appTelemetryAspect",
      "aspect[1]:correlationAspect",
      "aspect[2]:tenantGuardAspect",
      "aspect[3]:requestAuditAspect",
    ]);

    // Execute @Command aspectPipeline and verify ctx.target + strict frozen command result ledger invariant
    prereqsMod.traceEvents.length = 0;
    const issueCmd = invoicesMod.commands.find((c) => c.name === "invoices.issue")!;
    const cmdPayload = { invoiceId: "inv_1", nested: { cents: 500 } };
    const cmdResult = await issueCmd.aspectPipeline!(
      {
        kind: "command",
        name: "invoices.issue",
        input: { amount: "5.00" },
        services: invoicesServices,
      },
      () => cmdPayload,
    );
    expect(cmdResult).toBe(cmdPayload);
    expect(Object.isFrozen(cmdPayload)).toBe(true);
    expect(Object.isFrozen(cmdPayload.nested)).toBe(true);
    expect(prereqsMod.traceEvents).toEqual(["cmd-compliance:invoices.issued"]);
  }, 30_000);

  test("enforces compile-time aspect DI graph errors (SC1003 private module boundary, SC2004 self-dependency, SC1002 scope violations) and SC4036 target contract assertions", async () => {
    const rootViolations = await makeTempDir("supacloud-metalama-phase2-di-and-sc4036-");

    await writeFixtureProject(rootViolations, {
      "tsconfig.json": FIXTURE_TSCONFIG,
      "src/runtime.ts": PHASE2_RUNTIME_SOURCE,
      "src/contracts/bad.contracts.ts": `
import { Type } from "../runtime";

export const BadOut = Type.Object({ ok: Type.Boolean() });
`,
      "src/features/vault/vault.module.ts": `
import { Injectable, Module } from "../../runtime";

@Injectable()
export class PrivateVaultSigner {}

@Module({
  name: "vault",
  providers: [PrivateVaultSigner],
})
export class VaultModule {}
`,
      "src/aspects/contracts.ts": `
import { Injectable, defineInjectableAspect, defineStaticAspect } from "../runtime";
import { PrivateVaultSigner } from "../features/vault/vault.module";

export class UnprovidedLocalPort {}

@Injectable({ scope: "request" })
export class RequestOnlyContext {}

export const brokenBoundaryDepAspect = defineInjectableAspect(
  {
    deps: [PrivateVaultSigner],
    scope: "application",
    effectKind: "observer",
  },
  (_signer) => async (_ctx, next) => await next(),
);

export const brokenSelfDepAspect = defineInjectableAspect(
  {
    deps: [{ token: UnprovidedLocalPort, self: true }],
    scope: "application",
    effectKind: "observer",
  },
  (_local) => async (_ctx, next) => await next(),
);

export const brokenScopeDepAspect = defineInjectableAspect(
  {
    deps: [RequestOnlyContext],
    scope: "application",
    effectKind: "observer",
  },
  (_req) => async (_ctx, next) => await next(),
);

export const requestAspectOnJob = defineInjectableAspect(
  {
    deps: [RequestOnlyContext],
    scope: "request",
    effectKind: "observer",
  },
  (_req) => async (_ctx, next) => await next(),
);

export const strictPublicForbiddenAspect = defineStaticAspect(
  {
    effectKind: "guard",
    role: "authz",
    requireTargetContract: {
      forbidPublicAuth: true,
      requireCacheTags: true,
      message: "Protected cached endpoints must authenticate and declare cache tags",
    },
  },
  async (_ctx, next) => await next(),
);
`,
      "src/features/bad/bad.module.ts": `
import { Controller, Get, Injectable, Job, Module } from "../../runtime";
import { BadOut } from "../../contracts/bad.contracts";
import {
  RequestOnlyContext,
  brokenBoundaryDepAspect,
  brokenScopeDepAspect,
  brokenSelfDepAspect,
  requestAspectOnJob,
  strictPublicForbiddenAspect,
} from "../../aspects/contracts";

@Injectable({ scope: "job" })
@Job({
  name: "bad.sync",
  idempotency: "required",
  aspects: [requestAspectOnJob],
})
export class BadSyncJob {
  async run() {
    return { ok: true };
  }
}

@Controller("/bad")
export class BadController {
  @Get("/", {
    auth: "public",
    responses: { 200: BadOut },
    effectMode: "simple",
    aspects: [brokenBoundaryDepAspect, brokenSelfDepAspect, brokenScopeDepAspect, strictPublicForbiddenAspect],
  })
  async openEndpoint() {
    return { ok: true };
  }
}

@Module({
  name: "bad",
  providers: [RequestOnlyContext, BadSyncJob],
  controllers: [BadController],
  jobs: [BadSyncJob],
})
export class BadModule {}
`,
    });

    const compiled = await compileProject(
      compileOptionsFromConfig(
        defineSupacloudConfig({
          root: "src",
          outDir: "generated",
          governance: "starter",
          detectOrphanModules: false,
        }),
        rootViolations,
      ),
    );

    // Blocking errors must prevent writing invalid generated artifacts
    expect(compiled.written).toEqual([]);
    const errorCodes = compiled.diagnostics.filter((d) => d.severity === "error").map((d) => d.errorCode);
    expect(errorCodes).toContain("SC1003"); // PrivateVaultSigner module-boundary violation
    expect(errorCodes).toContain("SC2004"); // UnprovidedLocalPort @Self() violation
    expect(errorCodes).toContain("SC1002"); // Application aspect -> request provider & request aspect on @Job
    expect(errorCodes).toContain("SC4036"); // strictPublicForbiddenAspect target contract violation

    const sc4036 = compiled.diagnostics.find((d) => d.errorCode === "SC4036");
    expect(sc4036?.code).toBe("aspect-target-contract-violation");
    expect(sc4036?.message).toContain("forbidPublicAuth");
    expect(sc4036?.message).toContain("Protected cached endpoints must authenticate and declare cache tags");
  }, 30_000);

  test("eliminates substring regex false positives in lintAspectUsage (SC4105/SC4106) via intrinsic role metadata", () => {
    const graph: ApplicationGraph = {
      externalTokens: [],
      modules: [
        {
          name: "ledger",
          className: "LedgerModule",
          file: "ledger/ledger.module.ts",
          line: 1,
          imports: [],
          exports: [],
          providers: [],
          queries: [],
          controllers: [],
          commands: [
            {
              name: "ledger.post",
              className: "PostLedgerCommand",
              permission: "ledger:post",
              transaction: "required",
              idempotency: "required",
              audit: "ledger.posted",
              aspects: [
                // Substring "Cache" in identifier, but intrinsic role is "telemetry" -> MUST NOT false-positive SC4105!
                {
                  name: "queryCacheHitRatioTelemetryAspect",
                  expression: "queryCacheHitRatioTelemetryAspect",
                  effectKind: "observer",
                  role: "telemetry",
                },
                // Neutral identifier without "cache" substring, but intrinsic role is "read-cache" -> MUST trigger SC4105!
                {
                  name: "memoizedSnapshotInterceptor",
                  expression: "memoizedSnapshotInterceptor",
                  effectKind: "interceptor",
                  role: "read-cache",
                },
              ],
            },
          ],
        },
      ],
    };

    const diags = lintAspectUsage(graph);
    expect(diags).toHaveLength(1);
    expect(diags[0]?.errorCode).toBe("SC4105");
    expect(diags[0]?.message).toContain("memoizedSnapshotInterceptor");
    expect(diags[0]?.message).not.toContain("queryCacheHitRatioTelemetryAspect");
  });
});
