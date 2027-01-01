import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createInMemoryReadCacheStore,
  createLayeredReadCacheStore,
  createPgRedisCacheStore,
  expandTransitiveCacheTags,
  type LayeredCacheReadPreference,
} from "../../app/src/aspects";
import {
  CLOSED_METADATA,
  Closed,
  getClosedMeta,
} from "../../app/src/decorators";
import { scanAspectImmutability } from "./aspect-immutability";
import { checkProject, compileProject } from "./compile";
import { compileContractValidator } from "./contract-codegen";
import { checkGovernanceRatchet } from "./governance-ratchet";
import { applyCompileTimeCacheProfiles } from "./infra-governance";
import { clearRustAstEngineCache, disposeRustAstWorker } from "./rust-ast-engine";
import { analyzeStaticRegexReDoS } from "./static-regex-redos";
import { scanProductionSource } from "./type-safety";
import {
  COMPILER_MCP_TOOL_DEFINITIONS,
  aggregateWorkspaceAspectIntrospection,
  executeCompilerMcpTool,
  formatWorkspaceAspectIntrospectionText,
  validatePlatformRequirements,
  verifyVcsCleanSourceTree,
} from "./workspace-and-platform";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env["SUPACLOUD_DISABLE_RUST_AST"];
  clearRustAstEngineCache();
  disposeRustAstWorker();
});

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function scaffoldProject(prefix: string): Promise<{ dir: string; srcDir: string; outDir: string }> {
  const dir = await makeTempDir(prefix);
  const srcDir = join(dir, "src");
  const outDir = join(dir, "generated");
  const appPkgDir = resolve(import.meta.dir, "../../app");
  const compilerPkgDir = resolve(import.meta.dir, "..");
  await mkdir(join(dir, "node_modules", "@supacloud"), { recursive: true });
  await symlink(appPkgDir, join(dir, "node_modules", "@supacloud", "app"));
  await symlink(compilerPkgDir, join(dir, "node_modules", "@supacloud", "compiler"));
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    join(dir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ESNext",
        lib: ["ESNext", "DOM"],
        module: "ESNext",
        moduleResolution: "bundler",
        strict: true,
        experimentalDecorators: true,
        skipLibCheck: true,
      },
      include: ["src/**/*.ts", "generated/**/*.ts"],
    }),
  );
  return { dir, srcDir, outDir };
}

describe("Metalama Ecosystem & Roslyn NetAnalyzers Wave 6 — Endgame Non-Invasive Convergence", () => {
  test("Feature 1 (Metalama.Mcp 2027.0): COMPILER_MCP_TOOL_DEFINITIONS, executeCompilerMcpTool (introspect, preview_diff, syntax_pattern_search, diagnostics_sarif, diagnostic_explain, code_metrics), and CLI mcp-tool bridge", async () => {
    expect(COMPILER_MCP_TOOL_DEFINITIONS.map((t) => t.name)).toEqual([
      "app_aspect_introspect",
      "app_aspect_preview_diff",
      "app_syntax_pattern_search",
      "app_compiler_diagnostics_sarif",
      "app_diagnostic_explain",
      "app_code_metrics",
    ]);

    const { dir, srcDir } = await scaffoldProject("sc-wave6-mcp-");
    await writeFile(
      join(dir, "supacloud.config.ts"),
      `export default {
  root: "src",
  outDir: "generated",
  governance: "starter",
  requireRouteContracts: false,
  effect: { requireRouteEffects: false },
};
`,
    );
    await writeFile(
      join(srcDir, "app.module.ts"),
      `import { Controller, Get, Injectable, Module, defineStaticAspect } from "@supacloud/app";

export const traceOrderAspect = defineStaticAspect(
  { effectKind: "observer", role: "telemetry" },
  async (_ctx, next) => await next(),
);

function auditTrace(event: string, payload: string): string {
  return \`\${event}:\${payload}\`;
}

@Injectable()
export class OrderQueryService {
  fetchAll(): readonly string[] {
    const a = auditTrace("order.listed", "ok");
    const b = auditTrace("billing.charged", "skip");
    return [a, b];
  }
}

@Controller("/orders")
export class OrdersController {
  constructor(private readonly svc: OrderQueryService) {}

  @Get("/", { auth: "public", aspects: [traceOrderAspect] })
  list() {
    return { items: this.svc.fetchAll() };
  }
}

@Module({
  name: "orders",
  providers: [OrderQueryService],
  controllers: [OrdersController],
})
export class OrdersModule {}
`,
    );

    const introspectRes = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_aspect_introspect",
      arguments: { aspect: "traceOrderAspect" },
    });
    expect(introspectRes.isError).toBeUndefined();
    const manifest = introspectRes.payload as {
      readonly schema: string;
      readonly targets: ReadonlyArray<{ readonly name: string }>;
      readonly aspectUsageIndex: Readonly<Record<string, readonly string[]>>;
    };
    expect(manifest.schema).toBe("supacloud.aspects.introspection.v1");
    expect(manifest.targets.length).toBe(1);
    expect(Object.keys(manifest.aspectUsageIndex)).toContain("traceOrderAspect");

    const diffRes = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_aspect_preview_diff",
      arguments: { adeMarkdown: true },
    });
    const diffPayload = diffRes.payload as { readonly adeMarkdown?: string; readonly entries: readonly unknown[] };
    expect(diffPayload.entries.length).toBe(1);
    expect(diffPayload.adeMarkdown).toContain("traceOrderAspect");

    const searchRes = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_syntax_pattern_search",
      arguments: {
        pattern: "auditTrace($(evt), $(status))",
        where: { evt: '^"order\\.' },
      },
    });
    const searchPayload = searchRes.payload as {
      readonly ok: boolean;
      readonly matchCount: number;
      readonly matches: ReadonlyArray<{ readonly bindings: Readonly<Record<string, string>> }>;
    };
    expect(searchPayload.ok).toBe(true);
    expect(searchPayload.matchCount).toBe(1);
    expect(searchPayload.matches[0]?.bindings["evt"]).toBe('"order.listed"');

    const sarifRes = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_compiler_diagnostics_sarif",
    });
    const sarifLog = sarifRes.payload as { readonly version: string; readonly runs: readonly unknown[] };
    expect(sarifLog.version).toBe("2.1.0");
    expect(sarifLog.runs.length).toBe(1);

    const explainBySlug = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_diagnostic_explain",
      arguments: { code: "internal-only-implement-violation" },
    });
    expect(explainBySlug.isError).toBeUndefined();
    const explainPayload = explainBySlug.payload as {
      readonly ok: boolean;
      readonly code: string;
      readonly offlineDocFound: boolean;
      readonly markdown?: string;
    };
    expect(explainPayload.ok).toBe(true);
    expect(explainPayload.code).toBe("SC4258");
    expect(explainPayload.offlineDocFound).toBe(true);
    expect(explainPayload.markdown).toContain("# SC4258:");

    const explainGovCode = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_diagnostic_explain",
      arguments: { code: "ratchet-governance-downgrade" },
    });
    expect((explainGovCode.payload as { readonly code: string }).code).toBe("SC4230");

    const unknownDiag = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_diagnostic_explain",
      arguments: { code: "SC9999" },
    });
    expect(unknownDiag.isError).toBe(true);

    const metricsRes = await executeCompilerMcpTool({
      projectDir: dir,
      toolName: "app_code_metrics",
      arguments: { module: "orders", kind: "route" },
    });
    expect(metricsRes.isError).toBeUndefined();
    const metricsPayload = metricsRes.payload as {
      readonly modules: ReadonlyArray<{ readonly module: string }>;
      readonly operations: ReadonlyArray<{ readonly kind: string; readonly cyclomaticComplexity: number }>;
      readonly totals: { readonly operationCount: number };
    };
    expect(metricsPayload.modules.map((m) => m.module)).toEqual(["orders"]);
    expect(metricsPayload.totals.operationCount).toBe(1);
    expect(metricsPayload.operations[0]?.kind).toBe("route");
    expect(metricsPayload.operations[0]?.cyclomaticComplexity).toBeGreaterThanOrEqual(1);

    const cliPath = resolve(import.meta.dir, "cli.ts");
    const spawned = Bun.spawnSync(
      [process.execPath, cliPath, "mcp-tool", "app_aspect_introspect", "--cwd", dir, "--args", '{"kind":"route"}'],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(spawned.exitCode).toBe(0);
    const cliEnvelope = JSON.parse(spawned.stdout.toString().trim()) as {
      readonly payload: { readonly targets: readonly unknown[] };
    };
    expect(cliEnvelope.payload.targets.length).toBe(1);
  });

  test("Feature 2 (LayeredReadCacheStore & Cascading Tag Dependency DAG SC4057 + SC4230): L1+L2 prefer-primary consistency, transitive tag eviction, compile-time DAG cycle & orphan detection, and static invalidation tag expansion", async () => {
    let clockMs = 5_000_000;
    const l1 = createInMemoryReadCacheStore(() => clockMs);
    const l2 = createInMemoryReadCacheStore(() => clockMs);
    const l2Reads: Array<{ readonly key: string; readonly pref: LayeredCacheReadPreference }> = [];

    const layered = createLayeredReadCacheStore({
      l1,
      l2,
      l1MaxTtlSeconds: 2,
      invalidationMaxConcurrency: 4,
      tagDependencies: {
        tenant: ["cases"],
        cases: ["cases:list", "cases:detail"],
      },
      onL2Read: (key, pref) => {
        l2Reads.push({ key, pref });
      },
    });
    expect(layered.readPreference).toBe("prefer-primary");

    expect(
      expandTransitiveCacheTags(["tenant"], {
        tenant: ["cases"],
        cases: ["cases:list", "tenant"], // runtime helper stays cycle-safe
      }),
    ).toEqual(["tenant", "cases", "cases:list"]);

    await layered.set("k:list", { rows: [1, 2] }, 60);
    await layered.registerTags!("k:list", ["cases:list"]);
    await layered.set("k:detail", { id: 1 }, 60);
    await layered.registerTags!("k:detail", ["cases:detail"]);

    // Hot L1 hit does not touch L2
    expect(await layered.get("k:list")).toEqual({ rows: [1, 2] });
    expect(l2Reads.length).toBe(0);

    // Advance past L1 2s max TTL (while L2 60s TTL remains valid) -> reads L2 with prefer-primary and repopulates L1
    clockMs += 3_000;
    expect(await layered.get("k:list")).toEqual({ rows: [1, 2] });
    expect(l2Reads).toEqual([{ key: "k:list", pref: "prefer-primary" }]);

    // Invalidating root "tenant" cascades through "cases" -> ["cases:list", "cases:detail"] across both L2 and L1
    const evicted = await layered.invalidateTag!("tenant");
    expect(evicted).toBeGreaterThanOrEqual(2);
    expect(await layered.get("k:list")).toBeUndefined();
    expect(await layered.get("k:detail")).toBeUndefined();

    // Compile-time SC4057 cycle + orphan checks
    const { srcDir, outDir } = await scaffoldProject("sc-wave6-cache-dag-");
    await writeFile(
      join(srcDir, "cases.module.ts"),
      `import { Controller, Get, Module, Post } from "@supacloud/app";

@Controller("/cases")
export class CasesController {
  @Get("/", { auth: "public", tags: ["cases:list"] })
  list() { return []; }

  @Get("/detail", { auth: "public", tags: ["cases:detail"] })
  detail() { return {}; }

  @Post("/", { auth: "public", invalidateTags: ["cases"] })
  create() { return { ok: true }; }
}

@Module({ name: "cases", controllers: [CasesController] })
export class CasesModule {}
`,
    );

    const cyclicCheck = await checkProject({
      rootDir: srcDir,
      outDir,
      governance: "starter",
      requireRouteContracts: false,
      effect: { requireRouteEffects: false },
      cacheGovernance: {
        requireTagClosure: true,
        tagDependencies: {
          cases: ["cases:list"],
          "cases:list": ["cases"],
        },
      },
    });
    expect(cyclicCheck.diagnostics.some((d) => d.errorCode === "SC4057")).toBe(true);

    const orphanCheck = await checkProject({
      rootDir: srcDir,
      outDir,
      governance: "starter",
      requireRouteContracts: false,
      effect: { requireRouteEffects: false },
      cacheGovernance: {
        requireTagClosure: true,
        tagDependencies: {
          cases: ["cases:list", "cases:typo_orphan"],
        },
      },
    });
    expect(orphanCheck.diagnostics.some((d) => d.errorCode === "SC4057")).toBe(true);

    const validCompile = await compileProject({
      rootDir: srcDir,
      outDir,
      governance: "starter",
      requireRouteContracts: false,
      effect: { requireRouteEffects: false },
      cacheGovernance: {
        requireTagClosure: true,
        tagDependencies: {
          cases: ["cases:list", "cases:detail"],
        },
      },
    });
    expect(validCompile.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const expandedGraph = applyCompileTimeCacheProfiles(validCompile.graph, undefined, {
      cases: ["cases:list", "cases:detail"],
    });
    const postRoute = expandedGraph.modules[0]?.controllers[0]?.routes.find((r) => r.method === "POST");
    expect(postRoute?.invalidateTags).toEqual(["cases", "cases:list", "cases:detail"]);

    // SC4230 ratchet prevents dropping tagDependencies edges
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: `export default {
  cacheGovernance: {
    requireTagClosure: true,
    tagDependencies: { cases: ["cases:list", "cases:detail"] },
  },
};`,
      currentConfigSource: `export default {
  cacheGovernance: {
    requireTagClosure: true,
    tagDependencies: { cases: ["cases:list"] },
  },
};`,
      changedFiles: ["supacloud.config.ts"],
      deletedFiles: [],
    });
    expect(ratchet.ok).toBe(false);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230")).toBe(true);
  });

  test("Feature 3 (@Closed / InternalOnlyImplement SC4258, derived-naming-convention SC4243, & Viral @Experimental SC4039): cross-module DI allowed vs inheritance blocked, derived naming enforced, and experimental-to-experimental exempted", async () => {
    @Closed({ reason: "Core settlement adapter sealed to billing", allowModules: ["billing"] })
    class SealedRuntimePort {}
    expect(getClosedMeta(SealedRuntimePort)).toEqual({
      reason: "Core settlement adapter sealed to billing",
      allowModules: ["billing"],
    });
    expect((SealedRuntimePort as unknown as Record<string, unknown>)[CLOSED_METADATA]).toBeDefined();

    const { srcDir, outDir } = await scaffoldProject("sc-wave6-closed-exp-");
    await mkdir(join(srcDir, "core"), { recursive: true });
    await mkdir(join(srcDir, "billing"), { recursive: true });
    await mkdir(join(srcDir, "orders"), { recursive: true });
    await mkdir(join(srcDir, "labs"), { recursive: true });

    await writeFile(
      join(srcDir, "core", "core.module.ts"),
      `import { Closed, Injectable, Module } from "@supacloud/app";

@Closed({ reason: "Sealed payment gateway base", allowModules: ["billing"] })
@Injectable()
export class PaymentGatewayBase {
  charge(): string { return "ok"; }
}

/** @internalImplement Core audit sink interface sealed to core */
export interface CoreAuditSink {
  write(msg: string): void;
}

export interface DomainEventHandler {
  handle(): void;
}

/** @experimental Preview AI risk scorer */
@Injectable()
export class ExperimentalRiskScorer {
  score(): number { return 0.1; }
}

@Module({
  name: "core",
  providers: [PaymentGatewayBase, ExperimentalRiskScorer],
  exports: [PaymentGatewayBase, ExperimentalRiskScorer],
})
export class CoreModule {}
`,
    );

    // BillingModule is authorized in @Closed({ allowModules: ["billing"] }) -> extending PaymentGatewayBase succeeds!
    await writeFile(
      join(srcDir, "billing", "billing.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";
import { CoreModule, DomainEventHandler, PaymentGatewayBase } from "../core/core.module";

@Injectable()
export class StripeBillingGateway extends PaymentGatewayBase {}

@Injectable()
export class InvoicePaidEventHandler implements DomainEventHandler {
  handle(): void {}
}

@Module({
  name: "billing",
  imports: [CoreModule],
  providers: [StripeBillingGateway, InvoicePaidEventHandler],
})
export class BillingModule {}
`,
    );

    // LabsModule is itself @Experimental -> injecting ExperimentalRiskScorer succeeds without allowExperimental (viral)!
    await writeFile(
      join(srcDir, "labs", "labs.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";
import { CoreModule, ExperimentalRiskScorer } from "../core/core.module";

@Injectable()
export class LabsCopilotService {
  constructor(private readonly scorer: ExperimentalRiskScorer) {}
  eval(): number { return this.scorer.score(); }
}

@Module({
  name: "labs",
  experimental: "Labs v2 sandbox",
  imports: [CoreModule],
  providers: [LabsCopilotService],
})
export class LabsModule {}
`,
    );

    // OrdersModule (Phase A: verify viral @Experimental passes with 0 SC4039 while SC4258 & SC4243 fire in deep governance)
    await writeFile(
      join(srcDir, "orders", "orders.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";
import { BillingModule } from "../billing/billing.module";
import { CoreAuditSink, CoreModule, DomainEventHandler, ExperimentalRiskScorer, PaymentGatewayBase } from "../core/core.module";
import { LabsModule } from "../labs/labs.module";

@Injectable()
export class LegitOrdersCheckout {
  constructor(private readonly gateway: PaymentGatewayBase) {}
  pay(): string { return this.gateway.charge(); }
}

/** @experimental Viral experimental service inside stable module */
@Injectable()
export class ViralExperimentalOrdersConsumer {
  constructor(private readonly scorer: ExperimentalRiskScorer) {}
  eval(): number { return this.scorer.score(); }
}

export class RogueOrdersGateway extends PaymentGatewayBase {}

export class RogueAuditSink implements CoreAuditSink {
  write(_msg: string): void {}
}

@Injectable()
export class OrderCreatedSubscriber implements DomainEventHandler {
  handle(): void {}
}

@Module({
  name: "orders",
  allowExperimental: ["labs"],
  imports: [CoreModule, BillingModule, LabsModule],
  providers: [LegitOrdersCheckout, ViralExperimentalOrdersConsumer, OrderCreatedSubscriber],
})
export class OrdersModule {}
`,
    );

    const checked = await checkProject({
      rootDir: srcDir,
      outDir,
      governance: "starter",
      requireRouteContracts: false,
      effect: { requireRouteEffects: false },
      architectureRules: [
        {
          id: "event-handler-suffix",
          kind: "derived-naming-convention",
          baseContracts: ["DomainEventHandler"],
          suffix: "EventHandler",
        },
      ],
    });

    expect(checked.diagnostics.filter((d) => d.errorCode === "SC4039")).toEqual([]);

    const sc4258 = checked.diagnostics.filter((d) => d.errorCode === "SC4258");
    expect(sc4258.length).toBe(2);
    expect(sc4258.some((d) => d.message.includes("RogueOrdersGateway"))).toBe(true);
    expect(sc4258.some((d) => d.message.includes("RogueAuditSink"))).toBe(true);
    expect(sc4258.some((d) => d.message.includes("StripeBillingGateway"))).toBe(false);

    const sc4243 = checked.diagnostics.filter((d) => d.errorCode === "SC4243");
    expect(sc4243.length).toBe(1);
    expect(sc4243[0]?.message).toContain("OrderCreatedSubscriber");

    // Phase B: non-experimental consumer injecting ExperimentalRiskScorer MUST still emit SC4039
    await writeFile(
      join(srcDir, "orders", "orders.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";
import { CoreModule, ExperimentalRiskScorer } from "../core/core.module";

@Injectable()
export class StableOrderRiskConsumer {
  constructor(private readonly scorer: ExperimentalRiskScorer) {}
}

@Module({
  name: "orders",
  imports: [CoreModule],
  providers: [StableOrderRiskConsumer],
})
export class OrdersModule {}
`,
    );
    const checkedNonViral = await checkProject({
      rootDir: srcDir,
      outDir,
      governance: "starter",
      requireRouteContracts: false,
      effect: { requireRouteEffects: false },
    });
    const sc4039 = checkedNonViral.diagnostics.filter((d) => d.errorCode === "SC4039");
    expect(sc4039.length).toBe(1);
    expect(sc4039[0]?.message).toContain('Module "orders" injects experimental provider "ExperimentalRiskScorer"');

    // SC4230 ratchet protects internal-only-implement and derived-naming-convention rules
    const archRatchet = checkGovernanceRatchet({
      baseConfigSource: `export default {
  architectureRules: [
    { id: "seal-port", kind: "internal-only-implement", contracts: ["PaymentGatewayBase"], allowModules: ["billing"] },
    { id: "handler-suffix", kind: "derived-naming-convention", baseContracts: ["DomainEventHandler"], suffix: "EventHandler" },
  ],
};`,
      currentConfigSource: `export default {
  architectureRules: [
    { id: "seal-port", kind: "internal-only-implement", contracts: ["PaymentGatewayBase"], allowModules: ["billing", "orders"] },
    { id: "handler-suffix", kind: "derived-naming-convention", baseContracts: ["DomainEventHandler"], suffix: "Subscriber" },
  ],
};`,
      changedFiles: ["supacloud.config.ts"],
      deletedFiles: [],
    });
    expect(archRatchet.ok).toBe(false);
    expect(archRatchet.diagnostics.filter((d) => d.errorCode === "SC4230").length).toBe(2);
  });

  test("Feature 4 (SC4051 Fabric Immutability & [Durable] AST Handle Leak Check + SC6028 Static Regex ReDoS Gate): fabric mutation, ts.Program/TypeChecker pinning, governed regex literals, and ContractFieldRule.pattern", async () => {
    const immutDiags = await scanAspectImmutability([
      {
        file: "src/bad-fabric.ts",
        content: `import * as ts from "@supacloud/db/typescript";
import { defineModuleFabric, defineStaticAspect } from "@supacloud/app";

let fabricCounter = 0;
let retainedProgram: ts.Program | undefined;

export function buildLeakyFabric() {
  fabricCounter += 1;
  return defineModuleFabric({
    verify: { requireCommandGovernance: { requirePermission: true } },
  });
}

export const astPinningAspect = defineStaticAspect(
  { effectKind: "observer" },
  async (_ctx, next) => {
    void retainedProgram;
    return await next();
  },
);
`,
      },
    ]);
    expect(immutDiags.filter((d) => d.errorCode === "SC4051").length).toBe(2);
    expect(immutDiags.some((d) => d.message.includes("mutates outer closure state"))).toBe(true);
    expect(immutDiags.some((d) => d.message.includes("[Durable] violation"))).toBe(true);

    // Direct unit checks on analyzeStaticRegexReDoS
    expect(analyzeStaticRegexReDoS("^(a+)+$")?.kind).toBe("nested-quantifier");
    expect(analyzeStaticRegexReDoS("^(a|aa)+$")?.kind).toBe("overlapping-alternation");
    expect(analyzeStaticRegexReDoS("^[a-z][a-z0-9_-]*(?:\\.[a-z0-9_-]+)+$")).toBeNull();
    expect(analyzeStaticRegexReDoS("^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", "i")).toBeNull();

    // ContractFieldRule.pattern compile-time SC6028 gate
    const badContract = compileContractValidator({
      name: "unsafeSlugInput",
      phase: "precondition",
      fields: [{ path: "slug", pattern: "^([a-z]+)+$" }],
    });
    expect(badContract.diagnostics.some((d) => d.errorCode === "SC6028")).toBe(true);

    const safeContract = compileContractValidator({
      name: "safeSlugInput",
      phase: "precondition",
      fields: [{ path: "slug", pattern: "^[a-z0-9]+(?:-[a-z0-9]+)*$" }],
    });
    expect(safeContract.diagnostics).toEqual([]);

    // Source semantic SC6028 gate inside governed @Controller
    const { srcDir } = await scaffoldProject("sc-wave6-redos-");
    await writeFile(
      join(srcDir, "slug.controller.ts"),
      `import { Controller, Get } from "@supacloud/app";

const EVIL_TOP_RE = /^([a-zA-Z]+)*$/;

@Controller("/slugs")
export class SlugController {
  @Get("/check")
  check(slug: string): boolean {
    const inlineEvil = new RegExp("(a|aa)+$");
    const safeSlug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
    return EVIL_TOP_RE.test(slug) || inlineEvil.test(slug) || safeSlug.test(slug);
  }
}
`,
    );
    const sourceDiags = await scanProductionSource({ rootDir: srcDir });
    const sc6028 = sourceDiags.filter((d) => d.errorCode === "SC6028");
    expect(sc6028.length).toBe(2);
  });

  test("Feature 5 (Workspace Multi-App Aspect Introspection, Platform Compatibility Matrix SC4058 + SC4230, & Hermetic VCS Clean-Source Gate --vcs-clean)", async () => {
    // 1. Multi-app workspace introspection
    const wsDir = await makeTempDir("sc-wave6-workspace-");
    const appPkgDir = resolve(import.meta.dir, "../../app");
    await mkdir(join(wsDir, "node_modules", "@supacloud"), { recursive: true });
    await symlink(appPkgDir, join(wsDir, "node_modules", "@supacloud", "app"));

    for (const appId of ["orders-api", "billing-api"] as const) {
      const appDir = join(wsDir, "apps", appId);
      await mkdir(join(appDir, "src"), { recursive: true });
      await writeFile(
        join(appDir, "supacloud.config.ts"),
        `export default { root: "src", outDir: "generated", governance: "starter", requireRouteContracts: false, effect: { requireRouteEffects: false } };\n`,
      );
      await writeFile(
        join(appDir, "src", "app.module.ts"),
        `import { Controller, Get, Module } from "@supacloud/app";
import { defaultTimingAspect } from "@supacloud/app/aspects";

@Controller("/${appId}")
export class AppController {
  @Get("/ping", { auth: "public", aspects: [defaultTimingAspect] })
  ping() { return { app: "${appId}" }; }
}

@Module({ name: "${appId}", controllers: [AppController] })
export class AppModule {}
`,
      );
    }
    await writeFile(
      join(wsDir, "supacloud.workspace.json"),
      JSON.stringify({
        schema: "supacloud.workspace.v1",
        applications: [
          { id: "orders-api", path: "apps/orders-api" },
          { id: "billing-api", path: "apps/billing-api" },
        ],
      }),
    );

    const wsReport = await aggregateWorkspaceAspectIntrospection({ workspaceDir: wsDir });
    expect(wsReport.schema).toBe("supacloud.workspace.aspects.introspection.v1");
    expect(wsReport.summary.applications).toBe(2);
    expect(wsReport.summary.routes).toBe(2);
    expect(wsReport.aspectUsageIndex["defaultTimingAspect"]?.length).toBe(2);
    expect(formatWorkspaceAspectIntrospectionText(wsReport)).toContain("orders-api");

    // 2. Platform Compatibility Matrix Gate (SC4058) + SC4230 Ratchet
    const okMatrix = validatePlatformRequirements(
      {
        minBunVersion: "1.3.0",
        minCompilerVersion: "0.160.0",
        minTypeScriptVersion: "5.5.0",
        postgresMajor: [18, 19],
      },
      {
        bunVersion: "1.5.0",
        compilerVersion: "0.162.3",
        typescriptVersion: "5.8.2",
        postgresMajor: 19,
      },
    );
    expect(okMatrix).toEqual([]);

    const mismatchMatrix = validatePlatformRequirements(
      {
        minBunVersion: "2.0.0",
        postgresMajor: 19,
      },
      {
        bunVersion: "1.5.0",
        postgresMajor: 17,
      },
    );
    expect(mismatchMatrix.filter((d) => d.errorCode === "SC4058").length).toBe(2);

    const prRatchet = checkGovernanceRatchet({
      baseConfigSource: `export default {
  platformRequirements: { minBunVersion: "1.5.0", postgresMajor: [19] },
};`,
      currentConfigSource: `export default {
  platformRequirements: { minBunVersion: "1.3.0", postgresMajor: [18, 19] },
};`,
      changedFiles: ["supacloud.config.ts"],
      deletedFiles: [],
    });
    expect(prRatchet.ok).toBe(false);
    expect(prRatchet.diagnostics.filter((d) => d.errorCode === "SC4230").length).toBe(2);

    // 3. Hermetic VCS Clean-Source Gate (--vcs-clean / FailOnChange)
    const { dir: gitDir, srcDir: gitSrc } = await scaffoldProject("sc-wave6-vcs-");
    await writeFile(
      join(gitDir, "supacloud.config.ts"),
      `export default { root: "src", outDir: "generated", governance: "starter", requireRouteContracts: false, effect: { requireRouteEffects: false } };\n`,
    );
    await writeFile(
      join(gitSrc, "app.module.ts"),
      `import { Controller, Get, Module } from "@supacloud/app";
@Controller("/health")
export class HealthController {
  @Get("/", { auth: "public" })
  ok() { return { ok: true }; }
}
@Module({ name: "health", controllers: [HealthController] })
export class HealthModule {}
`,
    );
    Bun.spawnSync(["git", "init"], { cwd: gitDir });
    Bun.spawnSync(["git", "config", "user.email", "ci@supacloud.local"], { cwd: gitDir });
    Bun.spawnSync(["git", "config", "user.name", "SupaCloud CI"], { cwd: gitDir });
    Bun.spawnSync(["git", "add", "supacloud.config.ts", "tsconfig.json", "src/app.module.ts"], { cwd: gitDir });
    Bun.spawnSync(["git", "commit", "-m", "initial"], { cwd: gitDir });

    // Untracked file must NOT fail FailOnChange
    await writeFile(join(gitDir, "scratch.untracked.txt"), "temp");
    expect(verifyVcsCleanSourceTree(gitDir)).toEqual({
      ok: true,
      insideWorkTree: true,
      modifiedTrackedFiles: [],
    });

    // Modifying a tracked file MUST fail --vcs-clean with exit code 1
    await writeFile(
      join(gitSrc, "app.module.ts"),
      `import { Controller, Get, Module } from "@supacloud/app";
@Controller("/health")
export class HealthController {
  @Get("/", { auth: "public" })
  ok() { return { ok: true, dirty: true }; }
}
@Module({ name: "health", controllers: [HealthController] })
export class HealthModule {}
`,
    );
    const dirtyVcs = verifyVcsCleanSourceTree(gitDir);
    expect(dirtyVcs.ok).toBe(false);
    expect(dirtyVcs.modifiedTrackedFiles).toEqual(["src/app.module.ts"]);

    const cliPath = resolve(import.meta.dir, "cli.ts");
    const dirtyCli = Bun.spawnSync([process.execPath, cliPath, "check", gitSrc, "--vcs-clean", "--json"], {
      cwd: gitDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(dirtyCli.exitCode).toBe(1);
    expect(dirtyCli.stdout.toString()).toContain('"vcsClean": false');
  });

  test("Feature 6 (ReferenceValidator.IncludeDerivedTypes SC4240/SC4251 + SC4230 Ratchet & createPgRedisCacheStore Redis Cluster {hashTag} Slot Co-location + Write Retry)", async () => {
    // 1. Sharded Redis Cluster {hashTag} co-location & write retry resilience
    const extractClusterHashSlotTag = (key: string): string => {
      const open = key.indexOf("{");
      const close = open >= 0 ? key.indexOf("}", open + 1) : -1;
      return open >= 0 && close > open + 1 ? key.slice(open + 1, close) : key;
    };
    const kv = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const delBatches: Array<readonly string[]> = [];
    let remainingSetTransientFailures = 2;
    let remainingDelTransientFailures = 1;

    const shardedClient = {
      async get(key: string): Promise<string | null> {
        return kv.get(key) ?? null;
      },
      async set(key: string, value: string): Promise<void> {
        if (remainingSetTransientFailures > 0) {
          remainingSetTransientFailures -= 1;
          throw new Error("ECONNRESET transient pgredis write");
        }
        kv.set(key, value);
      },
      async del(...keys: string[]): Promise<number> {
        const slots = new Set(keys.map(extractClusterHashSlotTag));
        if (slots.size > 1) {
          throw new Error("CROSSSLOT Keys in request don't hash to the same slot");
        }
        if (remainingDelTransientFailures > 0) {
          remainingDelTransientFailures -= 1;
          throw new Error("ETIMEDOUT transient pgredis del");
        }
        delBatches.push(keys);
        let removed = 0;
        for (const k of keys) {
          if (kv.delete(k)) removed += 1;
          if (sets.delete(k)) removed += 1;
        }
        return removed;
      },
      async sadd(key: string, ...members: string[]): Promise<number> {
        let bucket = sets.get(key);
        if (!bucket) {
          bucket = new Set<string>();
          sets.set(key, bucket);
        }
        for (const m of members) bucket.add(m);
        return members.length;
      },
      async smembers(key: string): Promise<readonly string[]> {
        return [...(sets.get(key) ?? [])];
      },
    };

    expect(() => createPgRedisCacheStore(shardedClient, { clusterHashTag: "   " })).toThrow(RangeError);
    expect(() => createPgRedisCacheStore(shardedClient, { clusterHashTag: "bad{nest}" })).toThrow(RangeError);

    const clusterStore = createPgRedisCacheStore(shardedClient, {
      clusterHashTag: "{orders-shard}",
      writeRetryAttempts: 2,
      writeRetryDelayMs: 1,
    });
    await clusterStore.set("tenant:t1:order:1", { id: 1, total: 99 }, 30);
    await clusterStore.registerTags!("tenant:t1:order:1", ["orders:list"]);
    await clusterStore.set("tenant:t1:order:2", { id: 2, total: 42 }, 30);
    await clusterStore.registerTags!("tenant:t1:order:2", ["orders:list"]);

    expect(kv.has("{orders-shard}:tenant:t1:order:1")).toBe(true);
    expect(sets.has("{orders-shard}:tag:orders:list")).toBe(true);
    expect(await clusterStore.get("tenant:t1:order:1")).toEqual({ id: 1, total: 99 });

    const evictedCount = await clusterStore.invalidateTag!("orders:list");
    expect(evictedCount).toBe(2);
    expect(delBatches.length).toBe(1);
    expect(delBatches[0]).toEqual([
      "{orders-shard}:tenant:t1:order:1",
      "{orders-shard}:tenant:t1:order:2",
      "{orders-shard}:tag:orders:list",
    ]);
    expect(await clusterStore.get("tenant:t1:order:1")).toBeUndefined();

    // 2. includeDerivedTypes transitive propagation across SC4240 & SC4251 + SC4230 ratchet
    const { srcDir, outDir } = await scaffoldProject("sc-wave6-derived-types-");
    await mkdir(join(srcDir, "vault"), { recursive: true });
    await mkdir(join(srcDir, "billing"), { recursive: true });
    await mkdir(join(srcDir, "orders"), { recursive: true });
    await mkdir(join(srcDir, "ui"), { recursive: true });

    await writeFile(
      join(srcDir, "vault", "vault.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";

@Injectable()
export class SecretVaultBase {
  readSecret(): string { return "s3cr3t"; }
}

@Injectable()
export class RawPgPoolBase {
  query(): string { return "sql"; }
}

@Module({
  name: "vault",
  providers: [SecretVaultBase, RawPgPoolBase],
  exports: [SecretVaultBase, RawPgPoolBase],
})
export class VaultModule {}
`,
    );

    await writeFile(
      join(srcDir, "billing", "billing.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";
import { RawPgPoolBase, SecretVaultBase, VaultModule } from "../vault/vault.module";

@Injectable()
export class StripeSecretVault extends SecretVaultBase {}

@Injectable()
export class AnalyticsPgPool extends RawPgPoolBase {}

@Module({
  name: "billing",
  imports: [VaultModule],
  providers: [StripeSecretVault, AnalyticsPgPool],
  exports: [StripeSecretVault, AnalyticsPgPool],
})
export class BillingModule {}
`,
    );

    await writeFile(
      join(srcDir, "orders", "orders.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";
import { BillingModule, StripeSecretVault } from "../billing/billing.module";

@Injectable()
export class OrdersCheckoutService {
  constructor(private readonly vault: StripeSecretVault) {}
  pay(): string { return this.vault.readSecret(); }
}

@Module({
  name: "orders",
  imports: [BillingModule],
  providers: [OrdersCheckoutService],
})
export class OrdersModule {}
`,
    );

    await writeFile(
      join(srcDir, "ui", "ui.module.ts"),
      `import { Injectable, Module } from "@supacloud/app";
import { AnalyticsPgPool, BillingModule } from "../billing/billing.module";

@Injectable()
export class UiDashboardPresenter {
  constructor(private readonly pool: AnalyticsPgPool) {}
  load(): string { return this.pool.query(); }
}

@Module({
  name: "ui",
  imports: [BillingModule],
  providers: [UiDashboardPresenter],
})
export class UiModule {}
`,
    );

    // Without includeDerivedTypes, derived StripeSecretVault & AnalyticsPgPool are not flagged
    const withoutDerived = await checkProject({
      rootDir: srcDir,
      outDir,
      governance: "starter",
      requireRouteContracts: false,
      effect: { requireRouteEffects: false },
      architectureRules: [
        {
          id: "vault-only-billing",
          kind: "can-only-be-used-from",
          targetTokens: ["SecretVaultBase"],
          allowedModules: ["vault", "billing"],
        },
        {
          id: "no-pg-pool-in-ui",
          kind: "cannot-be-used-from",
          targetTokens: ["RawPgPoolBase"],
          forbiddenModules: ["ui"],
        },
      ],
    });
    expect(withoutDerived.diagnostics.filter((d) => d.errorCode === "SC4240" || d.errorCode === "SC4251")).toEqual([]);

    // With includeDerivedTypes: true, restrictions propagate transitively to StripeSecretVault & AnalyticsPgPool!
    const withDerived = await checkProject({
      rootDir: srcDir,
      outDir,
      governance: "starter",
      requireRouteContracts: false,
      effect: { requireRouteEffects: false },
      architectureRules: [
        {
          id: "vault-only-billing",
          kind: "can-only-be-used-from",
          targetTokens: ["SecretVaultBase"],
          includeDerivedTypes: true,
          allowedModules: ["vault", "billing"],
        },
        {
          id: "no-pg-pool-in-ui",
          kind: "cannot-be-used-from",
          targetTokens: ["RawPgPoolBase"],
          includeDerivedTypes: true,
          forbiddenModules: ["ui"],
        },
      ],
    });
    const sc4240 = withDerived.diagnostics.filter((d) => d.errorCode === "SC4240");
    const sc4251 = withDerived.diagnostics.filter((d) => d.errorCode === "SC4251");
    expect(sc4240.length).toBe(1);
    expect(sc4240[0]?.message).toContain('"StripeSecretVault" (derived from "SecretVaultBase")');
    expect(sc4251.length).toBe(1);
    expect(sc4251[0]?.message).toContain('"AnalyticsPgPool" (derived from "RawPgPoolBase")');

    // SC4230 ratchet rejects disabling or removing includeDerivedTypes: true
    const derivedRatchet = checkGovernanceRatchet({
      baseConfigSource: `export default {
  architectureRules: [
    { id: "r1", kind: "can-only-be-used-from", targetTokens: ["SecretVaultBase"], includeDerivedTypes: true, allowedModules: ["billing"] },
    { id: "r2", kind: "cannot-be-used-from", targetTokens: ["RawPgPoolBase"], includeDerivedTypes: true, forbiddenModules: ["ui"] },
  ],
};`,
      currentConfigSource: `export default {
  architectureRules: [
    { id: "r1", kind: "can-only-be-used-from", targetTokens: ["SecretVaultBase"], includeDerivedTypes: false, allowedModules: ["billing"] },
    { id: "r2", kind: "cannot-be-used-from", targetTokens: ["RawPgPoolBase"], forbiddenModules: ["ui"] },
  ],
};`,
      changedFiles: ["supacloud.config.ts"],
      deletedFiles: [],
    });
    expect(derivedRatchet.ok).toBe(false);
    expect(derivedRatchet.diagnostics.filter((d) => d.errorCode === "SC4230").length).toBe(2);
  });
});
