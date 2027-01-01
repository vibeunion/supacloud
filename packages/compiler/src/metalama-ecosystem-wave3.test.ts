import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_MAX_CACHE_KEY_LENGTH,
  applyCacheSchemaVersion,
  compressLongCacheKey,
  deepFreezeCacheSnapshot,
} from "../../app/src/memoization";
import { Internal } from "../../app/src/decorators";
import {
  READ_CACHE_STORE,
  type ReadCacheStore,
  createInMemoryReadCacheStore,
  createReadCacheAspect,
} from "../../app/src/aspects";
import {
  type AspectIntrospectionManifest,
  formatAspectIntrospectionText,
  queryAspectIntrospectionManifest,
} from "./aspect-introspection";
import { checkProject, compileProject } from "./compile";
import { checkDiagnosticSuppressionRatchet } from "./diagnostic-suppressions";
import { applyDiagnosticFix } from "./fixes";
import { clearRustAstEngineCache, disposeRustAstWorker } from "./rust-ast-engine";
import { scanProductionSource } from "./type-safety";
import type { ApplicationGraph } from "./types";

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

const TYPEBOX_STUB = `
export interface TSchema { readonly [key: string]: unknown; }
export const Type = {
  Object: (properties: Record<string, unknown>, opts?: Record<string, unknown>): TSchema => ({
    type: "object",
    properties,
    required: Object.entries(properties)
      .filter(([, v]) => !(typeof v === "object" && v !== null && (v as Record<string, unknown>)["~optional"] === true))
      .map(([k]) => k),
    additionalProperties: false,
    ...(opts ?? {}),
  }),
  Optional: (schema: Record<string, unknown>): TSchema => ({ ...schema, "~optional": true }),
  Array: (items: Record<string, unknown>, opts?: Record<string, unknown>): TSchema => ({ type: "array", items, ...(opts ?? {}) }),
  String: (opts?: Record<string, unknown>): TSchema => ({ type: "string", ...(opts ?? {}) }),
  Number: (opts?: Record<string, unknown>): TSchema => ({ type: "number", ...(opts ?? {}) }),
  Boolean: (opts?: Record<string, unknown>): TSchema => ({ type: "boolean", ...(opts ?? {}) }),
};
`;

async function scaffoldRealAppProject(prefix: string): Promise<{ dir: string; srcDir: string; outDir: string }> {
  const dir = await makeTempDir(prefix);
  const srcDir = join(dir, "src");
  const outDir = join(dir, "generated");
  const appPkgDir = resolve(import.meta.dir, "../../app");
  await mkdir(join(dir, "node_modules", "@supacloud"), { recursive: true });
  await symlink(appPkgDir, join(dir, "node_modules", "@supacloud", "app"));
  await mkdir(join(dir, "node_modules", "typebox"), { recursive: true });
  await mkdir(srcDir, { recursive: true });
  await writeFile(
    join(dir, "node_modules", "typebox", "package.json"),
    JSON.stringify({ name: "typebox", version: "1.0.0", exports: "./index.ts" }),
  );
  await writeFile(join(dir, "node_modules", "typebox", "index.ts"), TYPEBOX_STUB);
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

describe("Metalama Ecosystem & Roslyn NetAnalyzers Wave 3 — Full Non-Invasive Parity", () => {
  test("Feature 1 (Metalama.Patterns.Caching 2026.1): 128-char SHA-256 key compression, schemaVersion, frozen L1 snapshots & fail-open distributed store resilience", async () => {
    expect(DEFAULT_MAX_CACHE_KEY_LENGTH).toBe(128);

    const longTenantKey = `tenant:t_acme:route:GET /orders:${"filter-segment-".repeat(16)}`;
    const compressed = compressLongCacheKey(longTenantKey);
    expect(compressed.length).toBeLessThanOrEqual(128);
    expect(compressed.startsWith("tenant:t_acme:")).toBe(true);
    expect(compressed).toContain("#h:");
    expect(compressLongCacheKey(longTenantKey)).toBe(compressed);

    const clusterSlotKey = `{tenant:t_99}:catalog:${"sku-list-".repeat(20)}`;
    const compressedCluster = compressLongCacheKey(clusterSlotKey);
    expect(compressedCluster.startsWith("{tenant:t_99}:")).toBe(true);
    expect(compressedCluster.length).toBeLessThanOrEqual(128);

    const versioned = applyCacheSchemaVersion("tenant:t_1:orders", "v2026.1");
    expect(versioned).toContain("v2026.1");

    const frozenObj = deepFreezeCacheSnapshot({ nested: { items: [1, 2] } });
    expect(Object.isFrozen(frozenObj)).toBe(true);
    expect(Object.isFrozen(frozenObj.nested)).toBe(true);
    expect(Object.isFrozen(frozenObj.nested.items)).toBe(true);

    const l1Store = createInMemoryReadCacheStore({ freezeSnapshots: true });
    await l1Store.set("k1", { profile: { role: "admin" } }, 60);
    const cachedHit = (await l1Store.get("k1")) as { profile: { role: string } };
    expect(Object.isFrozen(cachedHit)).toBe(true);
    expect(() => {
      cachedHit.profile.role = "tampered";
    }).toThrow();

    // Distributed store failure: onStoreError: "bypass" degrades gracefully while invoking onCacheError
    const observedErrors: Array<{ phase: string; key: string }> = [];
    const outageStore: ReadCacheStore = {
      async get() {
        throw new Error("redis ECONNRESET on get");
      },
      async set() {
        throw new Error("redis ECONNRESET on set");
      },
    };
    const resilientAspect = createReadCacheAspect({
      store: outageStore,
      ttlSeconds: 30,
      varyBy: "tenant",
      schemaVersion: "v3",
      maxKeyLength: 72,
      freezeSnapshots: true,
      onStoreError: "bypass",
      onCacheError: (_err, operation, cacheKey) => {
        observedErrors.push({ phase: operation, key: cacheKey });
      },
    });

    let originCalls = 0;
    const result = (await resilientAspect(
      {
        kind: "route",
        name: "GET /orders/very-long-catalog-listing-endpoint-path",
        input: { query: { filter: "x".repeat(100) } },
        requestContext: { tenantId: "t_alpha", principalId: "u_1" },
        services: { [READ_CACHE_STORE.name]: outageStore },
      },
      async () => {
        originCalls += 1;
        return { ok: true, items: ["ord_1"] };
      },
    )) as { ok: boolean; items: string[] };

    expect(originCalls).toBe(1);
    expect(result).toEqual({ ok: true, items: ["ord_1"] });
    expect(Object.isFrozen(result)).toBe(true);
    expect(observedErrors.map((e) => e.phase)).toEqual(["get", "set"]);
    expect(observedErrors[0]!.key.length).toBeLessThanOrEqual(72);

    // Fail-closed tenant identity protection is NEVER bypassed even when onStoreError === "bypass"
    await expect(
      resilientAspect(
        {
          kind: "route",
          name: "GET /orders",
          input: {},
          requestContext: {},
          services: { [READ_CACHE_STORE.name]: outageStore },
        },
        async () => ({ ok: true }),
      ),
    ).rejects.toThrow("ASPECT_CACHE_IDENTITY_REQUIRED");

    // Strict mode: onStoreError: "throw" propagates store error
    const strictStoreAspect = createReadCacheAspect({
      store: outageStore,
      ttlSeconds: 30,
      varyBy: "public",
      onStoreError: "throw",
    });
    await expect(
      strictStoreAspect(
        {
          kind: "route",
          name: "GET /public-feed",
          input: {},
          services: { [READ_CACHE_STORE.name]: outageStore },
        },
        async () => ({ ok: true }),
      ),
    ).rejects.toThrow("redis ECONNRESET on get");
  });

  test("Feature 2 (Metalama 2027.0 .mlsym): generates persistent .supacloud/aspects.introspection.json, detects drift in checkProject, supports O(1) usage queries & CLI --introspect", async () => {
    const { dir, srcDir, outDir } = await scaffoldRealAppProject("sc-wave3-introspect-");
    await writeFile(
      join(srcDir, "schemas.ts"),
      `
import { Type } from "typebox";
export const ItemQuery = Type.Object({ q: Type.Optional(Type.String()) });
export const ItemResponse = Type.Object({ items: Type.Array(Type.String()) });
`,
    );
    await writeFile(
      join(srcDir, "catalog.module.ts"),
      `
import { Command, Controller, Get, Injectable, Module, Query, READ_CACHE_STORE, readCacheAspect } from "@supacloud/app";
import { createInMemoryReadCacheStore } from "@supacloud/app/aspects";
import { ItemQuery, ItemResponse } from "./schemas";

export function makeStore() {
  return createInMemoryReadCacheStore();
}

@Injectable()
@Command({
  name: "catalog.reindex",
  permission: "catalog:reindex",
  transaction: "required",
  idempotency: "required",
  audit: "catalog.reindexed",
})
export class ReindexCatalogCommand {
  async execute() {
    return { ok: true };
  }
}

@Controller({ path: "/catalog" })
export class CatalogController {
  @Get("/items", {
    auth: "public",
    query: ItemQuery,
    responses: { 200: ItemResponse },
    aspects: [readCacheAspect({ ttlSeconds: 45, varyBy: "public", schemaVersion: "v1" })],
  })
  listItems(@Query() _q: unknown) {
    return { items: ["book"] };
  }

  @Get("/ping", {
    auth: "public",
    responses: { 200: ItemResponse },
  })
  ping() {
    return { items: [] };
  }
}

@Module({
  name: "catalog",
  tags: ["domain:catalog"],
  controllers: [CatalogController],
  providers: [ReindexCatalogCommand, { provide: READ_CACHE_STORE, useFactory: makeStore }],
})
export class CatalogModule {}
`,
    );

    const commandCapabilities = {
      requirePersistentAdapters: false,
      permission: true,
      audit: true,
      idempotency: true,
      transaction: true,
    } as const;

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      detectOrphanModules: false,
      commandCapabilities,
      generateAspectIntrospection: true,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const manifestPath = join(dir, ".supacloud", "aspects.introspection.json");
    expect(compiled.written.some((p) => p.endsWith("aspects.introspection.json"))).toBe(true);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as AspectIntrospectionManifest;
    expect(manifest.schema).toBe("supacloud.aspects.introspection.v1");
    expect(manifest.summary.modules).toBe(1);
    expect(manifest.summary.routes).toBe(2);
    expect(manifest.summary.commands).toBe(1);
    expect(manifest.summary.directRoutes).toBe(1);
    expect(manifest.summary.pipelineRoutes).toBe(1);
    expect(manifest.aspectUsageIndex["readCacheAspect"]).toEqual(["route:catalog:GET /catalog/items"]);

    const cachedRoutes = queryAspectIntrospectionManifest(manifest, { aspect: "readCacheAspect" });
    expect(cachedRoutes).toHaveLength(1);
    expect(cachedRoutes[0]?.compiledCacheKey).toBe(true);
    expect(cachedRoutes[0]?.executionMode).toBe("pipeline");

    const formattedText = formatAspectIntrospectionText(manifest, { target: "GET /catalog/items" });
    expect(formattedText).toContain("ASPECT INTROSPECTION (supacloud.aspects.introspection.v1)");
    expect(formattedText).toContain("compiledCacheKey");

    // checkProject passes cleanly before mutation and detects drift when .supacloud/aspects.introspection.json is tampered with
    const cleanCheck = await checkProject({
      rootDir: srcDir,
      outDir,
      detectOrphanModules: false,
      commandCapabilities,
      generateAspectIntrospection: true,
    });
    expect(cleanCheck.upToDate).toBe(true);

    const originalRaw = await readFile(manifestPath, "utf8");
    await writeFile(manifestPath, originalRaw.replace('"semanticHash":', '"semanticHash": "tampered", //'), "utf8");
    const driftedCheck = await checkProject({
      rootDir: srcDir,
      outDir,
      detectOrphanModules: false,
      commandCapabilities,
      generateAspectIntrospection: true,
    });
    expect(driftedCheck.upToDate).toBe(false);
    expect(driftedCheck.mismatches.some((m) => m.includes("aspects.introspection.json"))).toBe(true);
    await writeFile(manifestPath, originalRaw, "utf8");

    // CLI aspects --introspect --json parity
    const cliEntry = resolve(import.meta.dir, "./cli.ts");
    const cliProc = Bun.spawnSync(
      [process.execPath, cliEntry, "aspects", srcDir, "--out", outDir, "--introspect", "--target", "GET /catalog/items", "--json"],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    expect(cliProc.exitCode).toBe(0);
    const cliJson = JSON.parse(cliProc.stdout.toString()) as AspectIntrospectionManifest;
    expect(cliJson.schema).toBe("supacloud.aspects.introspection.v1");
    expect(cliJson.targets).toHaveLength(1);
    expect(cliJson.targets[0]?.id).toBe("route:catalog:GET /catalog/items");
  });

  test("Feature 3 (Metalama 2024.2 Argument-Filtered Suppressions): target-filtered suppressDiagnostics, stale SC4052 QuickFix & SC4233 anti-widening ratchet", async () => {
    const { dir, srcDir, outDir } = await scaffoldRealAppProject("sc-wave3-suppressions-");
    await mkdir(join(dir, "node_modules", "legacy-sdk"), { recursive: true });
    await writeFile(join(dir, "node_modules", "legacy-sdk", "index.ts"), "export const legacyVal = 1;\n");
    await mkdir(join(dir, "node_modules", "forbidden-sdk"), { recursive: true });
    await writeFile(join(dir, "node_modules", "forbidden-sdk", "index.ts"), "export const forbiddenVal = 2;\n");

    const modFile = join(srcDir, "orders.module.ts");
    await writeFile(
      modFile,
      `
import { Controller, defineModuleFabric, Get, Module } from "@supacloud/app";
import { legacyVal } from "legacy-sdk";
import { forbiddenVal } from "forbidden-sdk";

@Controller({ path: "/orders" })
export class OrdersController {
  @Get("/", { auth: "public" })
  list() {
    return { legacyVal, forbiddenVal };
  }
}

@Module({
  name: "orders",
  controllers: [OrdersController],
  fabric: defineModuleFabric({
    verify: {
      forbidImports: ["legacy-sdk", "forbidden-sdk"],
    },
  }),
  suppressDiagnostics: [
    {
      code: "SC4201",
      target: "legacy-sdk",
      reason: "Tracked Q3 migration away from legacy-sdk",
    },
    {
      code: "SC4201",
      target: "obsolete-sdk",
      reason: "Already migrated away from obsolete-sdk",
    },
  ],
})
export class OrdersModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
      strict: true,
    });

    // Only forbidden-sdk SC4201 remains active; legacy-sdk SC4201 was suppressed; obsolete-sdk triggered stale SC4052!
    const sc4201 = compiled.diagnostics.filter((d) => d.errorCode === "SC4201");
    expect(sc4201).toHaveLength(1);
    expect(sc4201[0]?.message).toContain("forbidden-sdk");

    const sc4052 = compiled.diagnostics.filter((d) => d.errorCode === "SC4052");
    expect(sc4052).toHaveLength(1);
    expect(sc4052[0]?.message).toContain('target: "obsolete-sdk"');
    expect(sc4052[0]?.fix?.type).toBe("remove_diagnostic_suppression");

    // Apply QuickFix: removes ONLY obsolete-sdk entry while keeping legacy-sdk entry intact
    const fixApplied = await applyDiagnosticFix(sc4052[0]!.fix!, { rootDir: srcDir, dryRun: false });
    expect(fixApplied.changed).toBe(true);
    const updatedModText = await readFile(modFile, "utf8");
    expect(updatedModText).toContain('"legacy-sdk"');
    expect(updatedModText).not.toContain('"obsolete-sdk"');

    // SC4233 Anti-Widening Ratchet:
    const makeGraphWithSuppression = (target?: string): ApplicationGraph => ({
      modules: [
        {
          name: "orders",
          className: "OrdersModule",
          file: "orders.module.ts",
          line: 1,
          imports: [],
          providers: [],
          controllers: [],
          commands: [],
          queries: [],
          exports: [],
          suppressDiagnostics: [
            {
              code: "SC4201",
              ...(target !== undefined ? { target } : {}),
              reason: "legacy exemption",
            },
          ],
        },
      ],
      externalTokens: [],
    });

    // 1. Widening { code, target: "legacy-sdk" } -> { code } is blocked by SC4233
    const widened = checkDiagnosticSuppressionRatchet(
      makeGraphWithSuppression("legacy-sdk"),
      makeGraphWithSuppression(undefined),
    );
    expect(widened).toHaveLength(1);
    expect(widened[0]?.errorCode).toBe("SC4233");
    expect(widened[0]?.message).toContain("widening");

    // 2. Switching target "legacy-sdk" -> "other-sdk" is blocked by SC4233
    const switchedTarget = checkDiagnosticSuppressionRatchet(
      makeGraphWithSuppression("legacy-sdk"),
      makeGraphWithSuppression("other-sdk"),
    );
    expect(switchedTarget).toHaveLength(1);
    expect(switchedTarget[0]?.errorCode).toBe("SC4233");

    // 3. Narrowing unfiltered { code } -> { code, target: "legacy-sdk" } is permitted
    const narrowed = checkDiagnosticSuppressionRatchet(
      makeGraphWithSuppression(undefined),
      makeGraphWithSuppression("legacy-sdk"),
    );
    expect(narrowed).toEqual([]);
  });

  test("Feature 4 (SC4257): @Internal(...) & defineStaticAspect({ internal }) enforce symbol-level inbound visibility across modules", async () => {
    @Internal({ reason: "ledger-only", allowModules: ["billing"] })
    class RuntimeAnnotatedInternal {}
    expect(typeof RuntimeAnnotatedInternal).toBe("function");

    const { srcDir, outDir } = await scaffoldRealAppProject("sc-wave3-internal-");
    await mkdir(join(srcDir, "ledger"), { recursive: true });
    await mkdir(join(srcDir, "billing"), { recursive: true });
    await mkdir(join(srcDir, "orders"), { recursive: true });

    await writeFile(
      join(srcDir, "ledger", "ledger.module.ts"),
      `
import { defineStaticAspect, Injectable, Internal, Module } from "@supacloud/app";

export const internalLedgerAuditAspect = defineStaticAspect({
  name: "internalLedgerAuditAspect",
  internal: {
    reason: "Restricted to ledger & billing settlement",
    allowModules: ["ledger", "billing"],
  },
  apply: async (_ctx, next) => await next(),
});

@Internal({
  reason: "Raw double-entry settlement engine",
  allowModules: ["billing"],
})
@Injectable()
export class LedgerSettlementEngine {
  settle() {
    return "settled";
  }
}

@Injectable()
export class PublicLedgerFacade {
  constructor(private readonly engine: LedgerSettlementEngine) {}
  summary() {
    return this.engine.settle();
  }
}

@Module({
  name: "ledger",
  providers: [LedgerSettlementEngine, PublicLedgerFacade],
  exports: [LedgerSettlementEngine, PublicLedgerFacade],
})
export class LedgerModule {}
`,
    );

    await writeFile(
      join(srcDir, "billing", "billing.module.ts"),
      `
import { Controller, Get, Module } from "@supacloud/app";
import { internalLedgerAuditAspect, LedgerModule, LedgerSettlementEngine } from "../ledger/ledger.module";

@Controller({ path: "/billing" })
export class BillingController {
  constructor(private readonly engine: LedgerSettlementEngine) {}

  @Get("/settle", { auth: "public", aspects: [internalLedgerAuditAspect] })
  settle() {
    return { status: this.engine.settle() };
  }
}

@Module({
  name: "billing",
  imports: [LedgerModule],
  controllers: [BillingController],
})
export class BillingModule {}
`,
    );

    await writeFile(
      join(srcDir, "orders", "orders.module.ts"),
      `
import { Controller, Get, Module } from "@supacloud/app";
import { internalLedgerAuditAspect, LedgerModule, LedgerSettlementEngine } from "../ledger/ledger.module";

@Controller({ path: "/orders" })
export class OrdersController {
  constructor(private readonly engine: LedgerSettlementEngine) {}

  @Get("/illegal", { auth: "public", aspects: [internalLedgerAuditAspect] })
  illegal() {
    return { status: this.engine.settle() };
  }
}

@Module({
  name: "orders",
  imports: [LedgerModule],
  controllers: [OrdersController],
})
export class OrdersModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      requireRouteContracts: false,
      detectOrphanModules: false,
    });
    const sc4257 = compiled.diagnostics.filter((d) => d.errorCode === "SC4257");
    expect(sc4257).toHaveLength(2);
    expect(sc4257.every((d) => d.message.includes('Module "orders"'))).toBe(true);
    expect(sc4257.some((d) => d.message.includes("LedgerSettlementEngine"))).toBe(true);
    expect(sc4257.some((d) => d.message.includes("internalLedgerAuditAspect"))).toBe(true);
    expect(sc4257.some((d) => d.message.includes('Module "billing"'))).toBe(false);
    expect(sc4257.some((d) => d.message.includes('Module "ledger"'))).toBe(false);
  });

  test("Feature 5 (SC6019 CA1849 & SC6020 CA1068): flags sync blocking I/O in async handlers & missing AbortSignal on @Injectable async I/O, repairing cleanly via QuickFix chain", async () => {
    const { dir, srcDir } = await scaffoldRealAppProject("sc-wave3-roslyn-async-");
    const serviceFile = join(srcDir, "invoice.service.ts");
    await writeFile(
      serviceFile,
      `
import { readFileSync } from "node:fs";
import * as fs from "node:fs";
import { Controller, Get, Injectable } from "@supacloud/app";

const BOOTSTRAP_TEMPLATE = readFileSync("/tmp/bootstrap.txt", "utf8");

@Injectable()
export class InvoiceGatewayService {
  async onInit(): Promise<void> {
    await Promise.resolve(BOOTSTRAP_TEMPLATE.length);
  }

  private async internalPing(endpoint: string): Promise<Response> {
    return await fetch(endpoint);
  }

  async fetchRemoteInvoice(endpoint: string): Promise<number> {
    const res = await fetch(endpoint);
    const priv = await this.internalPing(endpoint);
    return res.status + priv.status;
  }
}

@Controller({ path: "/invoices" })
export class InvoicesController {
  @Get("/export", { auth: "public" })
  async exportInvoice() {
    const raw = readFileSync("/tmp/invoice.json", "utf8");
    fs.writeFileSync("/tmp/invoice.out", raw);
    return { size: raw.length };
  }
}
`,
    );

    const initialDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    const sc6019 = initialDiags.filter((d) => d.errorCode === "SC6019");
    const sc6020 = initialDiags.filter((d) => d.errorCode === "SC6020");

    // Top-level BOOTSTRAP_TEMPLATE readFileSync is allowed; the 2 calls inside async exportInvoice are flagged!
    expect(sc6019).toHaveLength(2);
    // Only public async fetchRemoteInvoice is flagged by SC6020 (private internalPing & onInit are skipped)
    expect(sc6020).toHaveLength(1);
    expect(sc6020[0]?.message).toContain("InvoiceGatewayService.fetchRemoteInvoice");

    // Apply SC6019 replace_sync_io_call QuickFixes + SC6020 add_abort_signal_parameter QuickFix
    for (const d of [...sc6019, ...sc6020]) {
      expect(d.fix).toBeDefined();
      const applied = await applyDiagnosticFix(d.fix!, { rootDir: dir, dryRun: false });
      expect(applied.changed).toBe(true);
    }

    const midText = await readFile(serviceFile, "utf8");
    expect(midText).toContain('import { readFile } from "node:fs/promises";');
    expect(midText).toContain('await readFile("/tmp/invoice.json", "utf8")');
    expect(midText).toContain('await fs.promises.writeFile("/tmp/invoice.out", raw)');
    expect(midText).toContain("async fetchRemoteInvoice(endpoint: string, options?: { readonly signal?: AbortSignal })");

    // Second pass: SC6019 and SC6020 are now 0, and SC6017 (CA2016) guides forwarding options?.signal into fetch(endpoint)!
    const secondPassDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    expect(secondPassDiags.filter((d) => d.errorCode === "SC6019")).toEqual([]);
    expect(secondPassDiags.filter((d) => d.errorCode === "SC6020")).toEqual([]);
    const sc6017 = secondPassDiags.filter((d) => d.errorCode === "SC6017");
    expect(sc6017).toHaveLength(1);
    expect(sc6017[0]?.fix?.type).toBe("forward_abort_signal");

    const forwarded = await applyDiagnosticFix(sc6017[0]!.fix!, { rootDir: dir, dryRun: false });
    expect(forwarded.changed).toBe(true);

    const finalDiags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    expect(
      finalDiags.filter((d) => d.errorCode === "SC6019" || d.errorCode === "SC6020" || d.errorCode === "SC6017"),
    ).toEqual([]);
  });

  test("Feature 6 (SC6021 CA2254): enforces static structured logging message templates while permitting structured context objects", async () => {
    const { dir, srcDir } = await scaffoldRealAppProject("sc-wave3-roslyn-log-");
    await writeFile(
      join(srcDir, "settlement.service.ts"),
      `
import { Injectable } from "@supacloud/app";

export interface StructuredLogger {
  info(msgOrObj: string | Record<string, unknown>, metaOrMsg?: Record<string, unknown> | string): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(obj: Record<string, unknown>, msg: string): void;
}

@Injectable()
export class SettlementService {
  constructor(private readonly logger: StructuredLogger) {}

  recordSettlement(orderId: string, cents: number): void {
    // Valid static message templates
    this.logger.info("Settlement completed", { orderId, cents });
    this.logger.info("Static " + "concatenation is constant", { orderId });
    this.logger.info({ orderId, cents }, "Pino static message template");

    // Invalid dynamic message templates (Roslyn CA2254 -> SC6021)
    this.logger.info(\`Settlement \${orderId} completed for \${cents}\`);
    this.logger.warn("Settlement failed for " + orderId);
    this.logger.error({ orderId }, \`Pino dynamic message \${orderId}\`);
  }
}
`,
    );

    const diags = await scanProductionSource({ rootDir: dir, include: ["src/**/*.ts"], strict: true });
    const sc6021 = diags.filter((d) => d.errorCode === "SC6021");
    expect(sc6021).toHaveLength(3);
    expect(sc6021.some((d) => d.message.includes("this.logger.info"))).toBe(true);
    expect(sc6021.some((d) => d.message.includes("this.logger.warn"))).toBe(true);
    expect(sc6021.some((d) => d.message.includes("this.logger.error"))).toBe(true);
  });
});
