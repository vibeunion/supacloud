import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkProject,
  compileDataCatalog,
  compileProject,
  generateAiDigest,
  generateCommandContractsFromGraph,
  generateModelFactoriesFromCatalog,
  generateRlsMatrixTestsFromCatalog,
  generateUiCatalogFromCatalog,
  topoSortCatalogModels,
} from "./index";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

const FULLSTACK_ZMODEL = `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}
plugin policy {
  provider = "@zenstackhq/plugin-policy"
}
type Principal {
  id String
  tenantId String
  @@auth()
}
enum OrderStatus {
  draft
  submitted
  approved
  rejected
}
/// @ui.label("订单子项")
model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  quantity Int
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
/// @ui.label("销售订单")
model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  /// @ui.label("订单标题") @ui.placeholder("请输入订单标题")
  title String
  /// @ui.label("审批状态") @ui.badge("draft:neutral,submitted:warning,approved:success,rejected:danger")
  status OrderStatus @default(draft)
  amount Float
  version Int @default(1)
  items OrderItem[]
  @@map("orders")
  @@allow("read,create,update", auth() != null && tenantId == auth().tenantId)
}
model PublicBanner {
  id String @id
  title String
  isPublic Boolean @default(true) @map("is_public")
  @@map("public_banners")
  @@allow("read", isPublic == true || auth() != null)
}
`;

describe("vibecoding full-stack generators (@supacloud/compiler)", () => {
  test("topoSortCatalogModels & generateModelFactoriesFromCatalog order parent FK models before children without any", async () => {
    const catalog = await compileDataCatalog({
      source: FULLSTACK_ZMODEL,
      schemaPath: "zenstack/schema.zmodel",
      restExecution: "postrust",
      emitRestTypes: true,
    });
    const ordered = topoSortCatalogModels(catalog, FULLSTACK_ZMODEL).map((m) => m.name);
    expect(ordered.indexOf("Order")).toBeLessThan(ordered.indexOf("OrderItem"));

    const factoriesCode = generateModelFactoriesFromCatalog(catalog, FULLSTACK_ZMODEL);
    expect(factoriesCode).toContain(`export const MODEL_SEED_ORDER: readonly string[] = ["Order", "OrderItem", "PublicBanner"];`);
    expect(factoriesCode).toContain(`export function buildOrderFixture(`);
    expect(factoriesCode).toContain(`"orderId": rec_Order["id"]`);
    expect(factoriesCode).not.toMatch(/\bany\b/);
  });

  test("generateRlsMatrixTestsFromCatalog & generateUiCatalogFromCatalog extract policies, badges, and FK lookups", async () => {
    const catalog = await compileDataCatalog({
      source: FULLSTACK_ZMODEL,
      schemaPath: "zenstack/schema.zmodel",
      restExecution: "postrust",
      emitRestTypes: true,
    });

    const rlsMatrixCode = generateRlsMatrixTestsFromCatalog(catalog, FULLSTACK_ZMODEL);
    expect(rlsMatrixCode).toContain(`model: "Order"`);
    expect(rlsMatrixCode).toContain(`tenantIsolated: true`);
    expect(rlsMatrixCode).toContain(`model: "PublicBanner"`);
    expect(rlsMatrixCode).toContain(`allowAnonRead: true`);
    expect(rlsMatrixCode).toContain(`export async function runGeneratedRlsMatrix(`);
    expect(rlsMatrixCode).not.toMatch(/\bany\b/);

    const uiCode = generateUiCatalogFromCatalog(catalog, FULLSTACK_ZMODEL);
    expect(uiCode).toContain(`label: "销售订单"`);
    expect(uiCode).toContain(`label: "订单标题"`);
    expect(uiCode).toContain(`placeholder: "请输入订单标题"`);
    expect(uiCode).toContain(`badgeTone: "success"`);
    expect(uiCode).toContain(`relationLookup: { targetModel: "Order", targetTable: "orders", valueColumn: "id", displayColumn: "title" }`);
    expect(uiCode).toContain(`canCreate: true`);
    expect(uiCode).not.toMatch(/\bany\b/);
  });

  test("compileProject emits commands.ts, factories.ts, ui-catalog.ts, rls-matrix.ts, and <4KB .supacloud/ai-digest.md cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-vibecoding-fullstack-"));
    tempDirs.push(dir);
    const srcDir = join(dir, "src");
    const outDir = join(dir, "generated");
    await mkdir(join(dir, "zenstack"), { recursive: true });
    await mkdir(srcDir, { recursive: true });

    const repo = resolve(import.meta.dir, "../../..");
    const nodeModules = join(dir, "node_modules");
    await mkdir(join(nodeModules, "@supacloud"), { recursive: true });
    await symlink(join(repo, "packages/app"), join(nodeModules, "@supacloud/app"));
    await symlink(join(repo, "packages/compiler/node_modules/typebox"), join(nodeModules, "typebox"));
    await symlink(join(repo, "packages/host/node_modules/effect"), join(nodeModules, "effect"));
  await symlink(join(repo, "packages/host"), join(nodeModules, "@supacloud/host"));
    

    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src/**/*.ts", "generated/**/*.ts"],
      }),
      "utf8",
    );

    await writeFile(join(dir, "zenstack", "schema.zmodel"), FULLSTACK_ZMODEL, "utf8");

    await writeFile(
      join(srcDir, "app.module.ts"),
      `import { t } from "@supacloud/host";
import { Command, Controller, Get, Module, Post } from "@supacloud/app/core";

export const ApproveOrderInput = t.Object({ orderId: t.String() });
export const ApproveOrderOutput = t.Object({ ok: t.Boolean() });

@Command({
  name: "orders.approve",
  permission: "orders:approve",
  audit: "orders.approved",
  idempotency: "required",
  transaction: "required",
  rpc: "approveOrder",
})
export class ApproveOrderCommand {
  execute(_input: { orderId: string }): { ok: boolean } {
    return { ok: true };
  }
}

@Controller("/orders")
export class OrdersController {
  @Get("/", { responses: { 200: ApproveOrderOutput }, tags: ["orders:list"] })
  list(): { ok: boolean } {
    return { ok: true };
  }

  @Post("/approve", {
    body: ApproveOrderInput,
    responses: { 200: ApproveOrderOutput },
    command: ApproveOrderCommand,
    invalidateTags: ["orders:list"],
  })
  approve(): { ok: boolean } {
    return { ok: true };
  }
}

@Module({
  name: "orders",
  controllers: [OrdersController],
  commands: [ApproveOrderCommand],
})
export class AppModule {}
`,
      "utf8",
    );

    const compileOpts = {
      rootDir: srcDir,
      outDir,
      zmodel: "zenstack/schema.zmodel",
      governance: "starter" as const,
      commandCapabilities: {
        requirePersistentAdapters: true,
        permission: true,
        audit: true,
        idempotency: true,
        transaction: true,
        rpc: {
          approveOrder: {
            audit: true,
            idempotency: true,
            transaction: true,
            boundary: "database" as const,
          },
        },
      },
      generateCommandContracts: true,
      generateFactories: true,
      generateUiCatalog: true,
      generateRlsMatrixTests: true,
      generateAiDigest: true,
    };

    const compiled = await compileProject(compileOpts);
    const errors = compiled.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);

    const commandsContent = await readFile(join(outDir, "commands.ts"), "utf8");
    expect(commandsContent).toContain(`"orders.approve"`);
    expect(commandsContent).toContain(`invalidateTags: ["orders:list"]`);
    expect(commandsContent).toContain(`export function createAuthoritativeCommandScope`);

    const factoriesContent = await readFile(join(outDir, "factories.ts"), "utf8");
    expect(factoriesContent).toContain(`export async function seedCatalogFixtures(`);

    const uiCatalogContent = await readFile(join(outDir, "ui-catalog.ts"), "utf8");
    expect(uiCatalogContent).toContain(`GENERATED_UI_CATALOG`);

    const rlsMatrixContent = await readFile(join(outDir, "rls-matrix.ts"), "utf8");
    expect(rlsMatrixContent).toContain(`runGeneratedRlsMatrix`);

    const digestContent = await readFile(join(dir, ".supacloud", "ai-digest.md"), "utf8");
    expect(Buffer.byteLength(digestContent, "utf8")).toBeLessThan(4096);
    expect(digestContent).toContain("`Order` (`public.orders`)");
    expect(digestContent).toContain("orders.approve");

    const checked = await checkProject(compileOpts);
    expect(checked.upToDate).toBe(true);
    expect(checked.mismatches).toEqual([]);

    const standaloneDigest = generateAiDigest(compiled.graph, { maxBytes: 512 });
    expect(Buffer.byteLength(standaloneDigest, "utf8")).toBeLessThanOrEqual(512);
    expect(generateCommandContractsFromGraph(compiled.graph)).toContain(`"orders.approve"`);
  });

  test("Round-2 generators auto-weave /// @pii into pii.ts, emit fsm.ts, hybrid-search.ts, dev-personas.ts, contract-snapshot.json, and @Job pgmq SQL", async () => {
    const {
      extractPiiRedactorsFromZModel,
      generateDevPersonasFromCatalog,
      generateFsmFromCatalog,
      generateHybridSearchClientFromCatalog,
      generateJobInfrastructureFromGraph,
    } = await import("./index");

    const r2Zmodel = `${FULLSTACK_ZMODEL}
model SupportArticle {
  id String @id
  tenantId String @map("tenant_id")
  title String
  body String
  /// @pii.mask("email")
  contactEmail String @map("contact_email")
  /// @pii.hash
  apiToken String @map("api_token")
  status OrderStatus @default(draft)
  @@map("support_articles")
  @@meta("supacloud:transitions", "status: draft->submitted, submitted->approved|rejected")
  @@meta("supacloud:hybridSearch", "fields=title,body;dim=384")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
`;
    const catalog = await compileDataCatalog({
      source: r2Zmodel,
      schemaPath: "zenstack/schema.zmodel",
      restExecution: "postrust",
      emitRestTypes: true,
    });

    const piiSpecs = extractPiiRedactorsFromZModel(catalog, r2Zmodel);
    expect(piiSpecs).toHaveLength(1);
    expect(piiSpecs[0]?.name).toBe("SupportArticle");
    expect(piiSpecs[0]?.fields).toEqual([
      { path: "contactEmail", strategy: "mask_email" },
      { path: "apiToken", strategy: "hash_sha256" },
    ]);

    const fsmTs = generateFsmFromCatalog(catalog, r2Zmodel);
    expect(fsmTs).toContain("canTransitionSupportArticleStatus");
    expect(fsmTs).toContain("assertSupportArticleStatusTransition");
    expect(fsmTs).not.toMatch(/\bany\b/);

    const hybridTs = generateHybridSearchClientFromCatalog(catalog, r2Zmodel);
    expect(hybridTs).toContain("matchSupportArticleHybrid");
    expect(hybridTs).toContain("matchSupportArticleHybridRpc");
    expect(hybridTs).toContain("HybridSearchRpcClient");
    expect(hybridTs).toContain("Float32Array");
    expect(hybridTs).toContain("$2::vector(384)");
    expect(hybridTs).not.toMatch(/\bany\b/);

    const personasTs = generateDevPersonasFromCatalog(catalog, r2Zmodel);
    expect(personasTs).toContain("tenant_1_owner");
    expect(personasTs).toContain("tenant_2_outsider");
    expect(personasTs).not.toMatch(/\bany\b/);

    const uiTs = generateUiCatalogFromCatalog(catalog, r2Zmodel);
    expect(uiTs).toContain(`transitions: {"draft":["submitted"],"submitted":["approved","rejected"]}`);

    const jobInfra = generateJobInfrastructureFromGraph({
      modules: [
        {
          name: "OrdersModule",
          className: "OrdersModule",
          file: "src/orders.module.ts",
          line: 1,
          imports: [],
          exports: [],
          controllers: [],
          providers: [],
          commands: [],
          queries: [],
          jobs: [
            {
              className: "ReindexSupportArticlesJob",
              name: "support.reindex",
              serviceKey: "ReindexSupportArticlesJob",
              scope: "job",
              mode: "task",
              maxAttempts: 5,
              timeoutSec: 120,
              idempotency: "required",
            },
          ],
        },
      ],
      externalTokens: [],
      diagnostics: [],
    });
    expect(jobInfra.queues[0]?.queueName).toBe("support_reindex");
    expect(jobInfra.pgmqMigrationSql).toContain(`PERFORM pgmq.create('support_reindex');`);

    // Full compileProject roundtrip auto-emits pii.ts, fsm.ts, hybrid-search.ts, dev-personas.ts, and contract-snapshot.json!
    const dir = await mkdtemp(join(tmpdir(), "supacloud-vibecoding-r2-"));
    tempDirs.push(dir);
    const srcDir = join(dir, "src");
    const outDir = join(dir, "generated");
    await mkdir(join(dir, "zenstack"), { recursive: true });
    await mkdir(srcDir, { recursive: true });
    const repo = resolve(import.meta.dir, "../../..");
    const nodeModules = join(dir, "node_modules");
    await mkdir(join(nodeModules, "@supacloud"), { recursive: true });
    await symlink(join(repo, "packages/app"), join(nodeModules, "@supacloud/app"));
    await symlink(join(repo, "packages/compiler/node_modules/typebox"), join(nodeModules, "typebox"));
    await symlink(join(repo, "packages/host/node_modules/effect"), join(nodeModules, "effect"));
  await symlink(join(repo, "packages/host"), join(nodeModules, "@supacloud/host"));
    
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src/**/*.ts", "generated/**/*.ts"],
      }),
      "utf8",
    );
    await writeFile(join(dir, "zenstack", "schema.zmodel"), r2Zmodel, "utf8");
    await writeFile(
      join(srcDir, "app.module.ts"),
      `import { Module } from "@supacloud/app/core";\n@Module({ name: "core" })\nexport class CoreModule {}\n`,
      "utf8",
    );

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      zmodel: "zenstack/schema.zmodel",
      governance: "starter",
      generateDevPersonas: true,
      generateContractSnapshot: true,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(await readFile(join(outDir, "pii.ts"), "utf8")).toContain("redactSupportArticle");
    expect(await readFile(join(outDir, "fsm.ts"), "utf8")).toContain("canTransitionSupportArticleStatus");
    expect(await readFile(join(outDir, "hybrid-search.ts"), "utf8")).toContain("matchSupportArticleHybrid");
    expect(await readFile(join(outDir, "dev-personas.ts"), "utf8")).toContain("GENERATED_DEV_PERSONAS");
    expect(await readFile(join(dir, ".supacloud", "contract-snapshot.json"), "utf8")).toContain(`"SupportArticle"`);
  });

  test("Round-3 generators emit cache-tags.ts, queries.ts, events.schema.ts, approvals.ts, api-smoke.ts, i18n.ts, office-contracts.ts, and @Schedule deploy manifest convergence", async () => {
    const {
      mergeDeployManifestIntoSupacloudJson,
      projectSupacloudDeployManifestFromGraph,
    } = await import("./index");

    const r3Zmodel = `${FULLSTACK_ZMODEL}
/// @ui.i18n("zh-CN:采购申请单, en-US:Purchase Requisition")
model PurchaseReq {
  id String @id
  tenantId String @map("tenant_id")
  /// @ui.i18n("zh-CN:申请标题, en-US:Request Title")
  title String
  /// @pii.mask("email")
  applicantEmail String @map("applicant_email")
  amount Float
  status OrderStatus @default(draft)
  deletedAt DateTime? @map("deleted_at")
  version Int @default(1)
  @@map("purchase_reqs")
  @@meta("supacloud:realtimeChannel", "tenant:{tenant_id}:purchase_reqs")
  @@meta("supacloud:outbox", "queue=purchase_events;events=insert,update")
  @@meta("supacloud:softDelete", "deletedAt")
  @@meta("supacloud:transitions", "status: draft->submitted, submitted->approved|rejected")
  @@meta("supacloud:approval", "key=purchase-req-approval;version=v1;events=submit:draft->submitted[guard:canSubmit],approve:submitted->approved[guard:canApprove],reject:submitted->rejected[guard:canReject]")
  @@allow("read,create,update", auth() != null && tenantId == auth().tenantId)
}
`;

    const dir = await mkdtemp(join(tmpdir(), "supacloud-vibecoding-r3-"));
    tempDirs.push(dir);
    const srcDir = join(dir, "src");
    const outDir = join(dir, "generated");
    await mkdir(join(dir, "zenstack"), { recursive: true });
    await mkdir(srcDir, { recursive: true });
    const repo = resolve(import.meta.dir, "../../..");
    const nodeModules = join(dir, "node_modules");
    await mkdir(join(nodeModules, "@supacloud"), { recursive: true });
    await symlink(join(repo, "packages/app"), join(nodeModules, "@supacloud/app"));
    await symlink(join(repo, "packages/compiler/node_modules/typebox"), join(nodeModules, "typebox"));
    await symlink(join(repo, "packages/host/node_modules/effect"), join(nodeModules, "effect"));
  await symlink(join(repo, "packages/host"), join(nodeModules, "@supacloud/host"));
    
    await writeFile(
      join(dir, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src/**/*.ts", "generated/**/*.ts"],
      }),
      "utf8",
    );
    await writeFile(join(dir, "zenstack", "schema.zmodel"), r3Zmodel, "utf8");
    await writeFile(
      join(srcDir, "app.module.ts"),
      `import { t } from "@supacloud/host";
import { Command, Controller, Get, Job, Module, Post, Schedule } from "@supacloud/app/core";

export const SubmitReqInput = t.Object({ reqId: t.String() });
export const SubmitReqOutput = t.Object({ ok: t.Boolean() });

@Command({
  name: "purchase.submit",
  permission: "purchase:submit",
  audit: "purchase.submitted",
  idempotency: "required",
  transaction: "required",
})
export class SubmitPurchaseReqCommand {
  execute(_input: { reqId: string }): { ok: boolean } {
    return { ok: true };
  }
}

@Job({
  name: "purchase.digest",
  maxAttempts: 4,
  timeoutSec: 90,
  idempotency: "required",
})
@Schedule({
  cron: "0 8 * * *",
  overlapPolicy: "skip",
})
export class DailyPurchaseDigestJob {
  execute(): { sent: number } {
    return { sent: 1 };
  }
}

@Controller("/purchase-reqs")
export class PurchaseReqController {
  @Get("/", { responses: { 200: SubmitReqOutput }, tags: ["purchase_reqs:list"] })
  list(): { ok: boolean } {
    return { ok: true };
  }

  @Post("/submit", {
    body: SubmitReqInput,
    responses: { 200: SubmitReqOutput },
    command: SubmitPurchaseReqCommand,
    invalidateTags: ["purchase_reqs:list"],
  })
  submit(): { ok: boolean } {
    return { ok: true };
  }
}

@Module({
  name: "purchase",
  controllers: [PurchaseReqController],
  commands: [SubmitPurchaseReqCommand],
  jobs: [DailyPurchaseDigestJob],
})
export class PurchaseModule {}
`,
      "utf8",
    );

    const compileOpts = {
      rootDir: srcDir,
      outDir,
      zmodel: "zenstack/schema.zmodel",
      governance: "starter" as const,
      generateCommandContracts: true,
      generateCacheTags: true,
      generateQueryBridge: true,
      generateOutboxEvents: true,
      generateApprovals: true,
      generateApiSmoke: true,
      generateI18n: true,
      generateOfficeContracts: true,
    };

    const compiled = await compileProject(compileOpts);
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    // 1. @Schedule -> supacloud.json deploy manifest convergence
    const projectedManifest = projectSupacloudDeployManifestFromGraph(compiled.graph, {
      envSchema: {
        ERP_SIGNING_SECRET: { required: true },
        PUBLIC_SUPABASE_URL: { required: true },
      },
    });
    expect(projectedManifest.schedules).toHaveLength(1);
    expect(projectedManifest.schedules[0]).toMatchObject({
      name: "purchase.digest",
      slug: "purchase-digest",
      cron: "0 8 * * *",
      overlapPolicy: "skip",
      maxAttempts: 4,
      timeoutSeconds: 90,
    });
    expect(projectedManifest.requiredSecretNames).toEqual(["ERP_SIGNING_SECRET"]);
    const merged = mergeDeployManifestIntoSupacloudJson(
      { version: "1", default_environment: "production", context: { environments: { production: {} } } },
      projectedManifest,
    );
    expect(merged.changed).toBe(true);
    expect(merged.driftReasons).toContain("schedule:purchase.digest(0 8 * * *)");
    expect(merged.driftReasons).toContain("function:purchase-digest");
    expect(merged.driftReasons).toContain("secret:production.ERP_SIGNING_SECRET");

    // 2. Verify all 7 Round-3 generated files exist, have zero `any`, and pass checkProject
    const cacheTagsTs = await readFile(join(outDir, "cache-tags.ts"), "utf8");
    expect(cacheTagsTs).toContain(`"purchase_reqs:list"`);
    expect(cacheTagsTs).not.toMatch(/\bany\b/);

    const queriesTs = await readFile(join(outDir, "queries.ts"), "utf8");
    expect(queriesTs).toContain(`"tenant:{tenant_id}:purchase_reqs"`);
    expect(queriesTs).toContain(`"purchase.submit"`);
    expect(queriesTs).toContain(`createGeneratedRealtimeTableDispatcher`);
    expect(queriesTs).not.toMatch(/\bany\b/);

    const eventsTs = await readFile(join(outDir, "events.schema.ts"), "utf8");
    expect(eventsTs).toContain(`"purchase_reqs.insert"`);
    expect(eventsTs).toContain(`readonly "applicant_email": "[REDACTED]";`);
    expect(eventsTs).toContain(`isPurchaseReqOutboxEnvelope`);
    expect(eventsTs).not.toMatch(/\bany\b/);

    const approvalsTs = await readFile(join(outDir, "approvals.ts"), "utf8");
    expect(approvalsTs).toContain(`PURCHASEREQ_APPROVAL_DEFINITION`);
    expect(approvalsTs).toContain(`"purchase-req-approval"`);
    expect(approvalsTs).toContain(`evaluateGeneratedApprovalProposal`);
    expect(approvalsTs).not.toMatch(/\bany\b/);

    const apiSmokeTs = await readFile(join(outDir, "api-smoke.ts"), "utf8");
    expect(apiSmokeTs).toContain(`"purchase:submit"`);
    expect(apiSmokeTs).toContain(`requiresIdempotency: true`);
    expect(apiSmokeTs).toContain(`runGeneratedApiSmokeSuite`);
    expect(apiSmokeTs).not.toMatch(/\bany\b/);

    const i18nTs = await readFile(join(outDir, "i18n.ts"), "utf8");
    expect(i18nTs).toContain(`"采购申请单"`);
    expect(i18nTs).toContain(`"Purchase Requisition"`);
    expect(i18nTs).toContain(`"申请标题"`);
    expect(i18nTs).not.toMatch(/\bany\b/);

    const officeTs = await readFile(join(outDir, "office-contracts.ts"), "utf8");
    expect(officeTs).toContain(`fieldName: "applicantEmail"`);
    expect(officeTs).toContain(`exportable: false, piiRedacted: true`);
    expect(officeTs).toContain(`sanitizeRowsForOfficeExport`);
    expect(officeTs).toContain(`validateOfficeImportRows`);
    expect(officeTs).not.toMatch(/\bany\b/);

    const checked = await checkProject(compileOpts);
    expect(checked.upToDate).toBe(true);
    expect(checked.mismatches).toEqual([]);
  });
});
