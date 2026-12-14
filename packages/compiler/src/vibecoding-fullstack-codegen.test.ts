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
    await symlink(join(repo, "packages/elysia/node_modules/effect"), join(nodeModules, "effect"));
    await symlink(join(repo, "packages/elysia/node_modules/elysia"), join(nodeModules, "elysia"));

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
      `import { t } from "elysia";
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
});
