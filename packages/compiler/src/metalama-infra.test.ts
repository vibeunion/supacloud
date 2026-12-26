import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeProject } from "./analyze";
import { lintArchitectureRules } from "./architecture-governance";
import { compileProject } from "./compile";
import { lowerFabricsConfig } from "./config";
import type { DataCatalogDocument } from "./data-catalog";
import { runDeepGovernanceChecks } from "./deep-governance";
import { resolveDefaultAspects } from "./default-aspects";
import { checkGovernanceRatchet } from "./governance-ratchet";
import {
  renderImagePresetsModule,
  renderStorageBucketsModule,
  validateInfraDeepGovernance,
  validateInfraOperationContracts,
} from "./infra-governance";
import { SupaCloudLanguageServer } from "./lsp";
import { validateGraph } from "./validate";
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

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ES2022",
    module: "ESNext",
    moduleResolution: "bundler",
    strict: true,
    experimentalDecorators: true,
    skipLibCheck: true,
  },
  include: ["src/**/*.ts"],
});

describe("Metalama × Rust Data-Plane Infrastructure Static Governance", () => {
  test("1. Cache & RateLimit: 6-tier merge, DI ports, zero-eval bundle, tenant isolation, SC4044, and SC4045", async () => {
    const dir = await makeTempDir("supacloud-metalama-infra-cache-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");
    const out = join(dir, "generated");
    await writeFile(join(dir, "tsconfig.json"), TSCONFIG, "utf8");

    await Bun.write(
      join(src, "cache.module.ts"),
      `import {
  Controller,
  Get,
  Module,
  Post,
  RATE_LIMIT_STORE_PORT,
  READ_CACHE_STORE_PORT,
  cacheInvalidationAspect,
  defineModuleFabric,
  rateLimitAspect,
  readCacheAspect,
} from "@supacloud/app";
import { createInMemoryReadCacheStore } from "@supacloud/app/aspects";

const ItemListResponse = {
  type: "object",
  properties: { items: { type: "array", items: { type: "string" } } },
  required: ["items"],
} as const;

const OkResponse = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
} as const;

export const sharedCacheStore = createInMemoryReadCacheStore();

@Controller({
  path: "/items",
  aspects: [readCacheAspect({ ttlSeconds: 30, varyBy: "tenant" })],
})
export class ItemsController {
  @Get("/list", {
    permission: "items:read",
    tags: ["items:list"],
    responses: { 200: ItemListResponse },
    aspects: [rateLimitAspect({ limit: 5, windowMs: 60_000, varyBy: "tenant" })],
  })
  list() {
    return { items: ["one"] };
  }
}

@Controller("/items-write")
export class ItemsWriteController {
  @Post("/create", {
    permission: "items:write",
    invalidateTags: ["items:list"],
    responses: { 200: OkResponse },
    aspects: [cacheInvalidationAspect({ tags: ["items:list"] })],
  })
  create() {
    return { ok: true };
  }
}

const itemsFabric = defineModuleFabric({
  verify: {
    requireCacheGovernance: true,
  },
  weave: [
    {
      id: "items-cache-default",
      target: "route",
      httpMethods: ["GET"],
      ifEligible: true,
      aspect: {
        name: "readCacheAspect",
        from: "@supacloud/app",
        args: [{ ttlSeconds: 120, tags: ["items:list"] }],
      },
    },
  ],
});

@Module({
  name: "items",
  controllers: [ItemsController, ItemsWriteController],
  providers: [{ provide: READ_CACHE_STORE_PORT, useValue: sharedCacheStore }],
  fabric: itemsFabric,
})
export class ItemsModule {}
`,
    );

    const compiled = await compileProject({
      rootDir: src,
      outDir: out,
      generateClient: false,
      generateOpenApi: false,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const appFile = join(out, "application.ts");
    const appCode = await readFile(appFile, "utf8");
    expect(appCode).toContain("readCacheAspect");
    expect(appCode).toContain("cacheInvalidationAspect");
    expect(appCode).toContain("rateLimitAspect");
    expect(appCode).toContain(".instantiate(readCacheStorePort)");
    expect(appCode).toContain('readCompiledDependency(deps, "rateLimitStorePort", "RATE_LIMIT_STORE_PORT", true)');
    expect(appCode).toContain('"ttlSeconds": 30');
    expect(appCode).toContain('"varyBy": "tenant"');

    // Zero-eval bundle verification
    const built = await Bun.build({ entrypoints: [appFile], target: "bun", format: "esm" });
    expect(built.success).toBe(true);
    verifySelfContainedZeroEvalBundle(await built.outputs[0]!.text(), {
      label: "metalama-infra-cache",
    });

    // Live multi-tenant isolation through generated pipeline
    const mod = (await import(`${pathToFileURL(appFile).href}?t=${Date.now()}`)) as {
      createCompiledModules: () => Array<{
        name: string;
        createServices: (deps: Record<string, unknown>, imported: Record<string, Record<string, unknown>>) => Record<string, unknown>;
        controllers: Array<{
          routes: Array<{
            handler: string;
            aspectPipeline?: (ctx: Record<string, unknown>, next: () => Promise<unknown>) => Promise<unknown>;
          }>;
        }>;
      }>;
    };
    const itemsMod = mod.createCompiledModules().find((m) => m.name === "items")!;
    const services = itemsMod.createServices({}, {});
    const listRoute = itemsMod.controllers.flatMap((c) => c.routes).find((r) => r.handler === "list")!;

    const a1 = await listRoute.aspectPipeline!(
      { kind: "route", name: "GET /items/list", input: {}, services, requestContext: { tenantId: "t-a" } },
      async () => ({ items: ["secret-a"] }),
    );
    const b1 = await listRoute.aspectPipeline!(
      { kind: "route", name: "GET /items/list", input: {}, services, requestContext: { tenantId: "t-b" } },
      async () => ({ items: ["secret-b"] }),
    );
    const a2 = await listRoute.aspectPipeline!(
      { kind: "route", name: "GET /items/list", input: {}, services, requestContext: { tenantId: "t-a" } },
      async () => ({ items: ["miss"] }),
    );
    expect(a1).toEqual({ items: ["secret-a"] });
    expect(b1).toEqual({ items: ["secret-b"] });
    expect(a2).toEqual({ items: ["secret-a"] });
    await expect(
      listRoute.aspectPipeline!(
        { kind: "route", name: "GET /items/list", input: {}, services },
        async () => ({ items: ["no-tenant"] }),
      ),
    ).rejects.toThrow("ASPECT_CACHE_IDENTITY_REQUIRED");

    // Negative fixture: SC4044 (varyBy: "public" on protected route) + SC4045 (orphan tag & wildcard)
    const badDir = await makeTempDir("supacloud-metalama-infra-cache-bad-");
    linkWorkspacePackages(badDir);
    const badSrc = join(badDir, "src");
    await writeFile(join(badDir, "tsconfig.json"), TSCONFIG, "utf8");
    await Bun.write(
      join(badSrc, "bad.module.ts"),
      `import {
  Controller,
  Get,
  Module,
  Post,
  READ_CACHE_STORE_PORT,
  readCacheAspect,
} from "@supacloud/app";
import { createInMemoryReadCacheStore } from "@supacloud/app/aspects";

@Controller("/bad")
export class BadController {
  @Get("/leak", {
    permission: "bad:read",
    tags: ["bad:*"],
    aspects: [readCacheAspect({ ttlSeconds: 0, varyBy: "public" })],
  })
  leak() { return {}; }

  @Post("/write", {
    permission: "bad:write",
    invalidateTags: ["bad:typo"],
  })
  write() { return {}; }
}

@Module({
  name: "bad",
  controllers: [BadController],
  providers: [{ provide: READ_CACHE_STORE_PORT, useValue: createInMemoryReadCacheStore() }],
})
export class BadModule {}
`,
    );
    const badRaw = await analyzeProject(badSrc);
    const badWoven = await resolveDefaultAspects(badRaw, undefined, badSrc);
    const badDiags = [
      ...validateGraph(badWoven.graph),
      ...validateInfraDeepGovernance({
        graph: badWoven.graph,
        options: { cacheGovernance: { requireTagClosure: true } },
      }),
    ];
    expect(badDiags.some((d) => d.errorCode === "SC4044" && d.message.includes('varyBy: "public"'))).toBe(true);
    expect(badDiags.some((d) => d.errorCode === "SC4044" && d.message.includes("ttlSeconds"))).toBe(true);
    expect(badDiags.some((d) => d.errorCode === "SC4045" && d.message.includes("bad:*"))).toBe(true);
    expect(badDiags.some((d) => d.errorCode === "SC4045" && d.message.includes("bad:typo"))).toBe(true);
  });

  test("2. Storage: SC4046 transactional write block, SC4047 bucket RLS closure, zero-eval storage-buckets.ts, and SC4230 ratchet", async () => {
    const dir = await makeTempDir("supacloud-metalama-infra-storage-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");
    const out = join(dir, "generated");
    await writeFile(join(dir, "tsconfig.json"), TSCONFIG, "utf8");

    await Bun.write(
      join(src, "storage.module.ts"),
      `import { Command, InfraResource, Injectable, Module } from "@supacloud/app";

@InfraResource({ name: "evidence", kind: "bucket" })
export class EvidenceBucket {}

@InfraResource({ name: "missing-policy", kind: "bucket" })
export class MissingPolicyBucket {}

@Injectable()
@Command({
  name: "cases.attachEvidence",
  permission: "case:write",
  transaction: "required",
  audit: "case.attach",
  idempotency: "required",
  uses: [{ resource: EvidenceBucket, operations: ["write"] }],
})
export class AttachEvidenceCommand {
  async execute() { return { ok: true }; }
}

@Module({
  name: "cases",
  resources: [EvidenceBucket, MissingPolicyBucket],
  commands: [AttachEvidenceCommand],
})
export class CasesModule {}
`,
    );

    const raw = await analyzeProject(src);
    const diags = validateInfraOperationContracts(raw, {
      storageBuckets: [
        {
          id: "evidence",
          pathPattern: "{auth.tenantId}/*",
          fileSizeLimit: 10_485_760,
          allowedMimeTypes: ["application/pdf", "image/*"],
        },
      ],
    });
    expect(diags.some((d) => d.errorCode === "SC4046" && d.message.includes("evidence"))).toBe(true);
    expect(diags.some((d) => d.errorCode === "SC4047" && d.message.includes("missing-policy"))).toBe(true);

    // Zero-eval generated/storage-buckets.ts runtime behavior
    const code = renderStorageBucketsModule([
      {
        id: "evidence",
        pathPattern: "{auth.tenantId}/*",
        fileSizeLimit: 1024,
        allowedMimeTypes: ["application/pdf", "image/*"],
      },
    ]);
    const file = join(dir, "storage-buckets.ts");
    await writeFile(file, code, "utf8");
    const builtBuckets = await Bun.build({ entrypoints: [file], target: "bun", format: "esm" });
    expect(builtBuckets.success).toBe(true);
    verifySelfContainedZeroEvalBundle(await builtBuckets.outputs[0]!.text(), { label: "storage-buckets" });
    const mod = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as {
      STORAGE_BUCKET_RLS_SQL: string;
      buildBucketObjectPath: (id: string, ctx: { tenantId?: string }, rel: string) => string;
      assertBucketUploadAllowed: (id: string, input: { mimeType: string; sizeBytes: number }) => void;
    };
    expect(mod.STORAGE_BUCKET_RLS_SQL).toContain("storage");
    expect(mod.buildBucketObjectPath("evidence", { tenantId: "t-1" }, "case/a.pdf")).toBe("t-1/case/a.pdf");
    expect(() => mod.buildBucketObjectPath("evidence", {}, "a.pdf")).toThrow("tenantId");
    expect(() => mod.buildBucketObjectPath("evidence", { tenantId: "t-1" }, "../escape.pdf")).toThrow("traversal");
    expect(() => mod.assertBucketUploadAllowed("evidence", { mimeType: "image/png", sizeBytes: 512 })).not.toThrow();
    expect(() => mod.assertBucketUploadAllowed("evidence", { mimeType: "application/x-msdownload", sizeBytes: 10 })).toThrow();
    expect(() => mod.assertBucketUploadAllowed("evidence", { mimeType: "application/pdf", sizeBytes: 2048 })).toThrow();

    // SC4230 ratchet: widening bucket to public, dropping rls, raising fileSizeLimit
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: `export default { storageBuckets: [{ id: "evidence", pathPattern: "{auth.tenantId}/*", fileSizeLimit: 1024, allowedMimeTypes: ["application/pdf"] }] };`,
      currentConfigSource: `export default { storageBuckets: [{ id: "evidence", public: true, fileSizeLimit: 4096, allowedMimeTypes: ["application/pdf", "text/html"] }] };`,
    });
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("public: true"))).toBe(true);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("pathPattern/rls"))).toBe(true);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("fileSizeLimit"))).toBe(true);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("allowedMimeTypes"))).toBe(true);

    expect(out).toBeTruthy();
  });

  test("3. Outbox & Queues: SC4048 topology closure, SC4049 CloudEvents/@pii schema check, SC4245 requireQueueGovernance, and LSP @Job hover", async () => {
    const dir = await makeTempDir("supacloud-metalama-infra-queue-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");
    const out = join(dir, "generated");
    await writeFile(join(dir, "tsconfig.json"), TSCONFIG, "utf8");

    const zmodelText = `
model CaseRecord {
  id String @id @default(uuid())
  tenantId String @map("tenant_id")
  /// @pii
  email String @map("email")
  amount Int @map("amount")
  @@map("cases")
  @@meta("supacloud:outbox", "queue=case_events;events=insert,update")
}

model OrphanEvent {
  id String @id @default(uuid())
  tenantId String @map("tenant_id")
  @@map("orphan_events")
  @@meta("supacloud:outbox", "queue=orphan_queue;events=insert")
}
`;
    await writeFile(join(dir, "schema.zmodel"), zmodelText, "utf8");

    await Bun.write(
      join(src, "schemas.ts"),
      `export const BadCaseEnvelope = {
  type: "object",
  properties: {
    data: {
      type: "object",
      properties: {
        email: { type: "number" },
        amount: { type: "string" },
        ghost_col: { type: "string" },
      },
    },
  },
} as const;
`,
    );
    const jobFile = join(src, "jobs.module.ts");
    const jobSource = `import { Job, Module, defineModuleFabric } from "@supacloud/app";
import { BadCaseEnvelope } from "./schemas";

@Job({
  name: "cases.handleOutbox",
  queue: "case_events",
  input: BadCaseEnvelope,
  mode: "task",
  idempotency: "none",
})
export class HandleCaseOutboxJob {
  async run() { return { ok: true }; }
}

@Job({
  name: "cases.badSub",
  queue: "nonexistent_queue",
  mode: "task",
  idempotency: "required",
  timeoutSec: 30,
})
export class BadSubJob {
  async run() { return { ok: true }; }
}

const queueFabric = defineModuleFabric({
  verify: {
    requireQueueGovernance: {
      requireIdempotency: true,
      requireTimeout: true,
      requireProducerConsumerClosure: true,
      requireRoles: ["telemetry"],
    },
  },
});

@Module({
  name: "cases",
  jobs: [HandleCaseOutboxJob, BadSubJob],
  fabric: queueFabric,
})
export class CasesModule {}
`;
    await Bun.write(jobFile, jobSource);

    const catalog: DataCatalogDocument = {
      version: 1,
      schemaOwner: "zenstack",
      database: "postgresql",
      schemaPath: "schema.zmodel",
      schemaHash: "0".repeat(64),
      authType: null,
      authClaims: [],
      enums: [],
      models: [
        {
          name: "CaseRecord",
          schema: "public",
          table: "cases",
          ignored: false,
          identity: "field",
          fields: [
            { name: "id", column: "id", kind: "scalar", typeName: "String", optional: false, array: false, id: true, unique: true, ignored: false },
            { name: "tenantId", column: "tenant_id", kind: "scalar", typeName: "String", optional: false, array: false, id: false, unique: false, ignored: false },
            { name: "email", column: "email", kind: "scalar", typeName: "String", optional: false, array: false, id: false, unique: false, ignored: false },
            { name: "amount", column: "amount", kind: "scalar", typeName: "Int", optional: false, array: false, id: false, unique: false, ignored: false },
          ],
        },
        {
          name: "OrphanEvent",
          schema: "public",
          table: "orphan_events",
          ignored: false,
          identity: "field",
          fields: [
            { name: "id", column: "id", kind: "scalar", typeName: "String", optional: false, array: false, id: true, unique: true, ignored: false },
            { name: "tenantId", column: "tenant_id", kind: "scalar", typeName: "String", optional: false, array: false, id: false, unique: false, ignored: false },
          ],
        },
      ],
      authorization: {
        identity: "gotrue-jwt",
        roles: ["anon", "authenticated", "service_role"],
        clusterLoginRolesUnchanged: ["supabase_auth_admin", "supabase_admin"],
        enforcement: "postgresql-grant-and-rls",
        modelPolicyAdapter: "zenstack",
        binding: "verified-jwt-role-then-postgres",
        isolation: "one-database-per-project",
        emittedGrant: false,
        emittedRowPolicy: false,
      },
      rest: {
        schemaOwner: "zenstack",
        executionIsSchemaOwner: false,
        contract: "postgrest-compatible",
        execution: "lite",
        servesPublicRest: false,
        generatedFromCatalog: false,
        openApi: "not-emitted",
      },
      graphql: {
        schemaOwner: "zenstack",
        publicPath: "/graphql/v1",
        rewritePath: "/v1/graphql",
        acceptProfile: null,
        contentProfile: null,
        dialect: "postrust-hasura",
        generatedFromCatalog: false,
        clientDefault: "/graphql/v1",
        postrustHasuraDialect: "public-contract",
      },
      policyRls: {
        status: "no-row-policy",
        reading: "no-row-policy-declared",
        role: "authenticated",
        statementCount: 0,
        hash: "0".repeat(64),
        reason: null,
      },
      gaps: [],
    };

    const raw = await analyzeProject(src);
    const woven = await resolveDefaultAspects(raw, undefined, src);
    const deepDiags = await runDeepGovernanceChecks({
      graph: woven.graph,
      options: {
        rootDir: src,
        outDir: out,
        zmodel: join(dir, "schema.zmodel"),
      },
      catalog,
    });

    expect(deepDiags.some((d) => d.errorCode === "SC4048" && d.message.includes("nonexistent_queue"))).toBe(true);
    expect(deepDiags.some((d) => d.errorCode === "SC4048" && d.message.includes("orphan_queue"))).toBe(true);
    expect(deepDiags.some((d) => d.errorCode === "SC4049" && d.message.includes("ghost_col"))).toBe(true);
    expect(deepDiags.some((d) => d.errorCode === "SC4049" && d.message.includes("email") && d.message.includes("REDACTED"))).toBe(true);
    expect(deepDiags.some((d) => d.errorCode === "SC4049" && d.message.includes("amount"))).toBe(true);
    expect(deepDiags.some((d) => d.errorCode === "SC4245" && d.message.includes("idempotency"))).toBe(true);
    expect(deepDiags.some((d) => d.errorCode === "SC4245" && d.message.includes("timeoutSec"))).toBe(true);
    expect(deepDiags.some((d) => d.errorCode === "SC4245" && d.message.includes("telemetry"))).toBe(true);

    // LSP @Job hover includes Queue metadata
    const lsp = new SupaCloudLanguageServer({ rootDir: src });
    const lineIdx = jobSource.split("\n").findIndex((l) => l.includes("class HandleCaseOutboxJob"));
    const charIdx = jobSource.split("\n")[lineIdx]!.indexOf("HandleCaseOutboxJob") + 2;
    const hover = (await lsp.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "textDocument/hover",
      params: {
        textDocument: { uri: pathToFileURL(jobFile).href },
        position: { line: lineIdx, character: charIdx },
      },
    })) as { result?: { contents?: { value?: string } } | null };
    expect(hover.result?.contents?.value).toContain("Queue: `case_events`");
    await lsp.dispose();
  });

  test("4. Image & Media: SC4050 preset validation, zero-eval image-presets.ts, SC4244 forbidSyncHeavyMedia, and SC4230 ratchets", async () => {
    const dir = await makeTempDir("supacloud-metalama-infra-media-");
    linkWorkspacePackages(dir);
    const src = join(dir, "src");
    await writeFile(join(dir, "tsconfig.json"), TSCONFIG, "utf8");

    await Bun.write(
      join(src, "media.module.ts"),
      `import { Body, Controller, Module, Post, defineModuleFabric } from "@supacloud/app";
import sharp from "sharp";

const HugeUploadBody = {
  type: "object",
  properties: {
    content_base64: { type: "string" },
  },
} as const;

@Controller("/media")
export class MediaController {
  @Post("/upload", { permission: "media:write", body: HugeUploadBody })
  upload(@Body() body: { content_base64: string }) {
    return { sharpLoaded: Boolean(sharp), size: body.content_base64.length, process_immediately: true };
  }
}

const mediaFabric = defineModuleFabric({
  verify: {
    forbidSyncHeavyMedia: true,
  },
});

@Module({
  name: "media",
  controllers: [MediaController],
  fabric: mediaFabric,
})
export class MediaModule {}
`,
    );

    const raw = await analyzeProject(src);
    const presetDiags = validateInfraOperationContracts(raw, {
      imagePresets: [
        { name: "BAD NAME", width: 100 },
        { name: "avatar", width: 1024, maxWidth: 512, quality: 120, watermark: { text: "", opacity: 2 } },
      ],
    });
    expect(presetDiags.some((d) => d.errorCode === "SC4050" && d.message.includes("BAD NAME"))).toBe(true);
    expect(presetDiags.some((d) => d.errorCode === "SC4050" && d.message.includes("maxWidth"))).toBe(true);
    expect(presetDiags.some((d) => d.errorCode === "SC4050" && d.message.includes("quality"))).toBe(true);
    expect(presetDiags.some((d) => d.errorCode === "SC4050" && d.message.includes("watermark.text"))).toBe(true);
    expect(presetDiags.some((d) => d.errorCode === "SC4050" && d.message.includes("watermark.opacity"))).toBe(true);

    const archDiags = lintArchitectureRules({
      graph: raw,
      rules: lowerFabricsConfig([
        { id: "media-guard", match: { modules: ["media"] }, verify: { forbidSyncHeavyMedia: true } },
      ]).architectureRules,
      sourceFiles: [{ file: "media.module.ts", content: await readFile(join(src, "media.module.ts"), "utf8") }],
    });
    expect(archDiags.some((d) => d.errorCode === "SC4244" && d.message.includes("sharp"))).toBe(true);
    expect(archDiags.some((d) => d.errorCode === "SC4244" && d.message.includes("process_immediately"))).toBe(true);
    expect(archDiags.some((d) => d.errorCode === "SC4244" && d.message.includes("content_base64"))).toBe(true);

    // Zero-eval generated/image-presets.ts runtime behavior
    const code = renderImagePresetsModule([
      {
        name: "evidence_wm",
        width: 800,
        maxWidth: 1200,
        maxHeight: 1200,
        format: "webp",
        access: "authenticated",
        watermark: { text: "CONFIDENTIAL", position: "bottom-right", opacity: 0.4, required: true },
      },
    ]);
    const presetFile = join(dir, "image-presets.ts");
    await writeFile(presetFile, code, "utf8");
    const builtPresets = await Bun.build({ entrypoints: [presetFile], target: "bun", format: "esm" });
    expect(builtPresets.success).toBe(true);
    verifySelfContainedZeroEvalBundle(await builtPresets.outputs[0]!.text(), { label: "image-presets" });
    const mod = (await import(`${pathToFileURL(presetFile).href}?t=${Date.now()}`)) as {
      buildPresetImageQuery: (preset: string, overrides?: { width?: number; watermarkText?: string }) => URLSearchParams;
      buildPresetImageRenderUrl: (input: { baseUrl: string; projectRef: string; bucket: string; objectPath: string; preset: string; overrides?: { watermarkText?: string } }) => string;
    };
    const url = mod.buildPresetImageRenderUrl({
      baseUrl: "https://api.example.com",
      projectRef: "proj1",
      bucket: "evidence",
      objectPath: "t-1/doc.png",
      preset: "evidence_wm",
      overrides: { watermarkText: "REMOVED" },
    });
    expect(url).toContain("/api/v1/projects/proj1/storage/authenticated/render/image/evidence/t-1/doc.png");
    expect(url).toContain("watermarkText=CONFIDENTIAL");
    expect(() => mod.buildPresetImageQuery("evidence_wm", { width: 4000 })).toThrow("maxWidth");

    // SC4230 ratchet: removing required watermark, raising maxWidth, widening access, removing preset
    const ratchet = checkGovernanceRatchet({
      baseConfigSource: `export default {
  imagePresets: [
    { name: "evidence_wm", maxWidth: 1200, access: "authenticated", watermark: { text: "CONFIDENTIAL", required: true } },
    { name: "thumb", maxWidth: 256 },
  ],
};`,
      currentConfigSource: `export default {
  imagePresets: [
    { name: "evidence_wm", maxWidth: 2400, access: "public", watermark: { text: "CONFIDENTIAL", required: false } },
  ],
};`,
    });
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("maxWidth"))).toBe(true);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("access"))).toBe(true);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("watermark"))).toBe(true);
    expect(ratchet.diagnostics.some((d) => d.errorCode === "SC4230" && d.message.includes("thumb"))).toBe(true);
  });
});
