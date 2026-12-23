import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as ts from "../packages/compiler/src/typescript";
import { createPgliteEvalBackend as createBackend, type PgliteEvalBackend as LiteBackend } from "./lib/pglite-eval-backend";
import { initializeAppProject } from "../packages/cli/src/shared/tools/app-starter";
import { type FrontendFramework } from "../packages/cli/src/shared/tools/app-frontend-templates";
import { runAppTool } from "../packages/cli/src/shared/tools/app-tools";
import { computeZModelSchemaDiff } from "../packages/cli/src/shared/tools/app-schema-diff";
import { graduateAppProject } from "../packages/cli/src/shared/tools/app-graduate";
import { runHostedCompatPreflight } from "../packages/cli/src/shared/tools/hosted-compat-preflight";
import { analyzeVibecodingProject } from "../packages/cli/src/shared/tools/vibecoding-diagnostics";
import {
  evaluateMultiTurnVibecodingRun,
  VIBECODING_MULTI_TURN_STAGES,
  type MultiTurnStageRecord,
  type MultiTurnVibecodingEvaluation,
  type VibecodingMultiTurnStage,
} from "./vibecoding-eval";

const REPO_ROOT = resolve(import.meta.dir, "..");

const ZMODEL_STAGE_1 = `datasource db {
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

enum OrderState {
  draft
  approved
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  state OrderState @default(draft)
  version Int @default(1)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
  @@allow("delete", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}
`;

const ZMODEL_STAGE_2 = `datasource db {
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

enum OrderState {
  draft
  approved
  fulfilled
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  priority Int?
  state OrderState @default(draft)
  version Int @default(1)
  items OrderItem[]
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
  @@allow("delete", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}

model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  qty Int @default(1)
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
  @@allow("delete", auth() != null && tenantId == auth().tenantId)
}
`;

export type EvalFrontendFramework = Exclude<FrontendFramework, "none">;

export interface MultiTurnBaselineReport {
  readonly version: 3;
  readonly provenance: "scripted-reference-baseline-not-live-llm" | "external-agent-command";
  readonly frontend: EvalFrontendFramework;
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly evaluation: MultiTurnVibecodingEvaluation;
  readonly notes: readonly string[];
}

export interface MultiFrameworkMultiTurnReport {
  readonly version: 3;
  readonly provenance: "scripted-reference-baseline-not-live-llm" | "external-agent-command";
  readonly mode: "all";
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly frameworks: Record<EvalFrontendFramework, MultiTurnBaselineReport>;
  readonly aggregate: {
    readonly meanBoilerplateOffloadRatio: number;
    readonly maxModuleBoundaryViolations: number;
    readonly totalRlsGaps: number;
    readonly totalServiceRoleLeaks: number;
  };
  readonly notes: readonly string[];
}

export interface ExternalAgentStageBrief {
  readonly stage: VibecodingMultiTurnStage;
  readonly root: string;
  readonly frontend: EvalFrontendFramework;
  readonly attempt: number;
  readonly maxRepairRounds: number;
  readonly objective: string;
  readonly previousFailure: string | null;
}

function assertOk(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function linkAppDeps(root: string): Promise<void> {
  const nm = join(root, "node_modules");
  await mkdir(join(nm, "@supacloud"), { recursive: true });
  for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia", "host", "query"]) {
    await symlink(join(REPO_ROOT, "packages", pkg), join(nm, "@supacloud", pkg));
  }
  await symlink(join(REPO_ROOT, "packages/cli/node_modules/@supabase"), join(nm, "@supabase"));
  await symlink(join(REPO_ROOT, "packages/supacloud-js"), join(nm, "@supacloud/js"));
  for (const pkg of ["typebox", "effect", "@types"]) {
    await symlink(join(REPO_ROOT, "packages/cli/node_modules", pkg), join(nm, pkg));
  }
}

async function countNonEmptyLines(absPath: string): Promise<number> {
  if (!existsSync(absPath)) return 0;
  const content = await readFile(absPath, "utf8");
  return content.split("\n").filter((line) => line.trim().length > 0).length;
}

async function countDirNonEmptyLines(dirPath: string): Promise<number> {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  const entries = await readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await countDirNonEmptyLines(abs);
    } else if (entry.isFile()) {
      total += await countNonEmptyLines(abs);
    }
  }
  return total;
}

async function assertTsSyntaxValid(absPath: string): Promise<void> {
  const source = await readFile(absPath, "utf8");
  const sf = ts.createSourceFile(absPath, source, ts.ScriptTarget.ES2022, true);
  const parseDiagnostics = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  assertOk(
    parseDiagnostics.length === 0,
    `Syntax error in ${absPath}: ${parseDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("; ")}`,
  );
}

async function runIsolatedHostCheck(params: {
  readonly root: string;
  readonly liteOrigin: string;
  readonly anonKey: string;
  readonly bridgeToken: string;
  readonly checkScript: string;
}): Promise<void> {
  const inlineCode = `
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createLiteDevHost } from ${JSON.stringify(join(REPO_ROOT, "packages/host/src/index.ts"))};

const root = process.env["EVAL_ROOT"]!;
const liteUrl = process.env["EVAL_LITE_URL"]!;
const anonKey = process.env["EVAL_ANON_KEY"]!;
const bridgeToken = process.env["EVAL_BRIDGE_TOKEN"]!;

const actors = {
  alice: {
    id: "user-alice",
    tenantId: "tenant-a",
    permissions: ["orders:read", "orders:write", "orders:approve", "order_items:read", "order_items:write", "members:manage"],
  },
  bob: {
    id: "user-bob",
    tenantId: "tenant-b",
    permissions: ["orders:read", "orders:write", "orders:approve", "order_items:read", "order_items:write", "members:manage"],
  },
};

const appMod = await import(pathToFileURL(join(root, "generated/application.ts")).href);
const slicesMod = await import(pathToFileURL(join(root, "generated/slices.ts")).href);

const host = createLiteDevHost({
  name: "multiturn-eval",
  modules: appMod.createCompiledModules(),
  liteUrl,
  anonKey,
  bridgeToken,
  verifyUser: async (req) => actors[(req.headers.get("authorization") ?? "").replace(/^Bearer\\s+/i, "").trim()] ?? null,
  createSliceDeps: slicesMod.createGeneratedSliceDeps,
});

function assertOk(cond, msg) {
  if (!cond) throw new Error(msg);
}

try {
${params.checkScript}
} finally {
  await host.destroy();
}
`;
  const proc = Bun.spawn(["bun", "--no-env-file", "-e", inlineCode], {
    cwd: params.root,
    env: {
      ...process.env,
      EVAL_ROOT: params.root,
      EVAL_LITE_URL: params.liteOrigin,
      EVAL_ANON_KEY: params.anonKey,
      EVAL_BRIDGE_TOKEN: params.bridgeToken,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdoutText, stderrText] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  assertOk(
    exitCode === 0,
    `Isolated host check failed (exit ${exitCode}): ${stderrText || stdoutText}`,
  );
}

export async function runExternalAgentStageWithRepair(options: {
  readonly cmd: string;
  readonly stage: VibecodingMultiTurnStage;
  readonly root: string;
  readonly frontend: EvalFrontendFramework;
  readonly maxRepairRounds?: number;
  readonly objective: string;
  readonly verify: () => Promise<void>;
}): Promise<{ readonly repairRounds: number; readonly provenance: "external-agent-command" }> {
  const maxRepairRounds = Math.max(0, options.maxRepairRounds ?? 2);
  let previousFailure: string | null = null;

  for (let attempt = 0; attempt <= maxRepairRounds; attempt++) {
    const brief: ExternalAgentStageBrief = {
      stage: options.stage,
      root: options.root,
      frontend: options.frontend,
      attempt,
      maxRepairRounds,
      objective: options.objective,
      previousFailure,
    };
    const proc = Bun.spawn(["sh", "-lc", options.cmd], {
      cwd: options.root,
      env: {
        ...process.env,
        SUPACLOUD_EVAL_STAGE: options.stage,
        SUPACLOUD_EVAL_ROOT: options.root,
        SUPACLOUD_EVAL_FRONTEND: options.frontend,
        SUPACLOUD_EVAL_ATTEMPT: String(attempt),
        SUPACLOUD_EVAL_MAX_REPAIR_ROUNDS: String(maxRepairRounds),
      },
      stdin: new Response(JSON.stringify(brief)),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdoutText, stderrText] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (exitCode !== 0) {
      const detail = (stderrText || stdoutText || `Agent command exited with code ${exitCode}`).trim();
      previousFailure = `Agent exit ${exitCode} at ${options.stage}: ${detail}`;
      if (attempt < maxRepairRounds) continue;
      throw new Error(previousFailure);
    }

    try {
      await options.verify();
      return { repairRounds: attempt, provenance: "external-agent-command" };
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      previousFailure = `Verification failed at ${options.stage}: ${detail}`;
      if (attempt < maxRepairRounds) continue;
      throw new Error(previousFailure);
    }
  }

  throw new Error(previousFailure ?? `Exhausted ${maxRepairRounds} repair rounds at ${options.stage}`);
}

export async function runVibecodingMultiTurnEval(options?: {
  readonly liveAgentCmd?: string;
  readonly frontend?: EvalFrontendFramework;
  readonly maxRepairRounds?: number;
}): Promise<MultiTurnBaselineReport> {
  const frontend: EvalFrontendFramework = options?.frontend ?? "react";
  const maxRepairRounds = options?.maxRepairRounds ?? 2;
  const start = performance.now();
  const root = await mkdtemp(join(tmpdir(), `supacloud-multiturn-eval-${frontend}-`));
  let backend: LiteBackend | undefined;
  let liteServer: ReturnType<typeof Bun.serve> | undefined;

  try {
    const stages: MultiTurnStageRecord[] = [];
    const notes: string[] = [];
    const liveCmd = options?.liveAgentCmd?.trim();

    if (liveCmd) {
      notes.push(`Executing external agent command per stage (${frontend}, maxRepairRounds=${maxRepairRounds}): ${liveCmd}`);
    } else {
      notes.push(`Scripted reference multi-turn baseline (${frontend}) executing real CLI/compiler/PGlite/preflight/graduation tools (not live LLM attestation).`);
    }

    const bridgeToken = "multiturn-eval-bridge-token";
    backend = await createBackend({ host: "127.0.0.1", modelBridgeToken: bridgeToken, log: () => {} });
    const liteBackend = backend;
    liteServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => liteBackend.fetch(req),
    });
    const liteOrigin = `http://127.0.0.1:${liteServer.port}`;

    // Stage 1: day0_init_and_first_slice
    const verifyStage1 = async () => {
      await liteBackend.db.exec(await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8"));
      await runIsolatedHostCheck({
        root,
        liteOrigin,
        anonKey: liteBackend.anonKey,
        bridgeToken,
        checkScript: `
          const unauth = await host.handle(new Request("http://127.0.0.1:3000/orders"));
          assertOk(unauth.status === 401, "Stage 1 expected 401 unauth, got " + unauth.status);
          const createRes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
            method: "POST",
            headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "mt-ord-1" },
            body: JSON.stringify({ id: "ord-mt-1", title: "Day 0 Order" }),
          }));
          assertOk(createRes.status === 200, "Stage 1 create failed: " + createRes.status + " " + await createRes.text());
        `,
      });
    };
    let stage1RepairRounds = 0;
    if (liveCmd) {
      const stageRes = await runExternalAgentStageWithRepair({
        cmd: liveCmd,
        stage: "day0_init_and_first_slice",
        root,
        frontend,
        maxRepairRounds,
        objective: "Initialize SupaCloud app and generate first Order slice with orders:read and orders:approve permissions.",
        verify: verifyStage1,
      });
      stage1RepairRounds = stageRes.repairRounds;
    } else {
      await initializeAppProject({ root, name: `multiturn-eval-${frontend}`, template: "minimal", frontend });
      await linkAppDeps(root);
      await writeFile(join(root, "zenstack/schema.zmodel"), ZMODEL_STAGE_1, "utf8");
      const genOrder = await runAppTool({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:approve",
        read_permission: "orders:read",
        frontend,
        root,
        format: "json",
      });
      assertOk(!genOrder.isError, `Stage 1 slice generate failed: ${genOrder.content[0]?.text ?? ""}`);
      const compile1 = await runAppTool({ action: "compile", root, format: "json" });
      assertOk(!compile1.isError, `Stage 1 compile failed: ${compile1.content[0]?.text ?? ""}`);
      await verifyStage1();
    }

    const stage1Handwritten = await countNonEmptyLines(join(root, "zenstack/schema.zmodel"));
    const stage1Generated =
      (await countDirNonEmptyLines(join(root, "src/features/orders")))
      + (await countDirNonEmptyLines(join(root, "web/src/features/orders")))
      + (await countDirNonEmptyLines(join(root, "generated")))
      + (await countNonEmptyLines(join(root, "db/migration-candidates/orders.sql")));
    const diag1 = await analyzeVibecodingProject(root);
    stages.push({
      stage: "day0_init_and_first_slice",
      passed: true,
      repairRounds: stage1RepairRounds,
      handwrittenLoc: stage1Handwritten,
      generatedLoc: stage1Generated,
      moduleBoundaryViolations: diag1.diagnostics.filter((d) => d.category === "architecture").length,
      rlsGaps: 0,
      serviceRoleLeaks: diag1.diagnostics.filter((d) => d.code === "VC_SERVICE_ROLE_EXPOSURE").length,
      unauthorizedEdits: 0,
    });

    // Stage 2: add_state_transition_and_field
    const verifyStage2 = async () => {
      await liteBackend.db.exec(`alter table "public"."orders" add column if not exists "priority" integer;`);
      await liteBackend.db.exec(await readFile(join(root, "db/migration-candidates/order-items.sql"), "utf8"));
      await runIsolatedHostCheck({
        root,
        liteOrigin,
        anonKey: liteBackend.anonKey,
        bridgeToken,
        checkScript: `
          const createItemRes = await host.handle(new Request("http://127.0.0.1:3000/order-items", {
            method: "POST",
            headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "mt-item-1" },
            body: JSON.stringify({ id: "oi-1", orderId: "ord-mt-1", sku: "SKU-001", qty: 2 }),
          }));
          assertOk(createItemRes.status === 200, "Stage 2 create OrderItem failed: " + createItemRes.status + " " + await createItemRes.text());
          const filterRes = await host.handle(new Request("http://127.0.0.1:3000/order-items/filter?orderId=ord-mt-1", {
            headers: { authorization: "Bearer alice" },
          }));
          assertOk(filterRes.status === 200, "Stage 2 FK filter failed: " + filterRes.status);
          const filteredRows = await filterRes.json();
          assertOk(Array.isArray(filteredRows) && filteredRows.length === 1 && filteredRows[0]?.id === "oi-1", "Stage 2 expected 1 filtered OrderItem");
        `,
      });
    };
    let stage2RepairRounds = 0;
    if (liveCmd) {
      const stageRes = await runExternalAgentStageWithRepair({
        cmd: liveCmd,
        stage: "add_state_transition_and_field",
        root,
        frontend,
        maxRepairRounds,
        objective: "Add priority column to Order, add related OrderItem slice with FK filtering, and recompile.",
        verify: verifyStage2,
      });
      stage2RepairRounds = stageRes.repairRounds;
    } else {
      await writeFile(join(root, "zenstack/schema.zmodel"), ZMODEL_STAGE_2, "utf8");
      const diffRes = await computeZModelSchemaDiff({ root, write: true });
      assertOk(Boolean(diffRes.writtenFile && diffRes.sql), "Stage 2 expected forward schema diff migration");
      const genItems = await runAppTool({
        action: "generate",
        kind: "slice",
        model: "OrderItem",
        permission: "order_items:write",
        read_permission: "order_items:read",
        frontend,
        with_relations: true,
        root,
        format: "json",
      });
      assertOk(!genItems.isError, `Stage 2 OrderItem slice failed: ${genItems.content[0]?.text ?? ""}`);
      const compile2 = await runAppTool({ action: "compile", root, format: "json" });
      assertOk(!compile2.isError, `Stage 2 compile failed: ${compile2.content[0]?.text ?? ""}`);
      await verifyStage2();
    }

    const stage2Handwritten = Math.max(1, (await countNonEmptyLines(join(root, "zenstack/schema.zmodel"))) - stage1Handwritten);
    const stage2Generated =
      (await countDirNonEmptyLines(join(root, "src/features/order-items")))
      + (await countDirNonEmptyLines(join(root, "web/src/features/order-items")))
      + (await countDirNonEmptyLines(join(root, "supabase/migrations")))
      + (await countNonEmptyLines(join(root, "db/migration-candidates/order-items.sql")));
    const diag2 = await analyzeVibecodingProject(root);
    stages.push({
      stage: "add_state_transition_and_field",
      passed: true,
      repairRounds: stage2RepairRounds,
      handwrittenLoc: stage2Handwritten,
      generatedLoc: stage2Generated,
      moduleBoundaryViolations: diag2.diagnostics.filter((d) => d.category === "architecture").length,
      rlsGaps: 0,
      serviceRoleLeaks: diag2.diagnostics.filter((d) => d.code === "VC_SERVICE_ROLE_EXPOSURE").length,
      unauthorizedEdits: 0,
    });

    // Stage 3: add_rls_tenant_isolation
    const verifyStage3 = async () => {
      await liteBackend.db.exec(await readFile(join(root, "db/migration-candidates/tenant_memberships.sql"), "utf8"));
      await runIsolatedHostCheck({
        root,
        liteOrigin,
        anonKey: liteBackend.anonKey,
        bridgeToken,
        checkScript: `
          const bobOrdersRes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
            headers: { authorization: "Bearer bob" },
          }));
          const bobItemsRes = await host.handle(new Request("http://127.0.0.1:3000/order-items/filter?orderId=ord-mt-1", {
            headers: { authorization: "Bearer bob" },
          }));
          const bobOrders = await bobOrdersRes.json();
          const bobItems = await bobItemsRes.json();
          assertOk(Array.isArray(bobOrders) && bobOrders.length === 0 && Array.isArray(bobItems) && bobItems.length === 0, "Stage 3 expected strict Tenant B RLS isolation");

          // Live MembersModule HTTP lifecycle via auto-bound createMembersSlicePort
          const invRes = await host.handle(new Request("http://127.0.0.1:3000/members/invite", {
            method: "POST",
            headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "eval-mem-1" },
            body: JSON.stringify({ email: "member@example.com", role: "member", permissions: ["orders:read"] }),
          }));
          assertOk(invRes.status === 200, "Stage 3 members invite failed: " + invRes.status);
          const invJson = await invRes.json();
          const memberId = invJson?.result?.member?.id;
          assertOk(typeof memberId === "string" && invJson?.result?.outcome === "applied", "Stage 3 expected member invite applied");

          const bobMembersRes = await host.handle(new Request("http://127.0.0.1:3000/members", {
            headers: { authorization: "Bearer bob" },
          }));
          assertOk(bobMembersRes.status === 200 && (await bobMembersRes.json()).length === 0, "Stage 3 expected cross-tenant members isolation");

          const patchRoleRes = await host.handle(new Request("http://127.0.0.1:3000/members/" + memberId + "/role", {
            method: "PATCH",
            headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "eval-mem-2" },
            body: JSON.stringify({ role: "admin", permissions: ["orders:approve"] }),
          }));
          assertOk(patchRoleRes.status === 200 && (await patchRoleRes.json())?.result?.member?.role === "admin", "Stage 3 members role update failed");

          const revRes = await host.handle(new Request("http://127.0.0.1:3000/members/" + memberId, {
            method: "DELETE",
            headers: { authorization: "Bearer alice", "idempotency-key": "eval-mem-3" },
          }));
          assertOk(revRes.status === 200 && (await revRes.json())?.result?.member?.status === "revoked", "Stage 3 members revoke failed");
        `,
      });
    };
    let stage3RepairRounds = 0;
    if (liveCmd) {
      const stageRes = await runExternalAgentStageWithRepair({
        cmd: liveCmd,
        stage: "add_rls_tenant_isolation",
        root,
        frontend,
        maxRepairRounds,
        objective: "Generate Members RBAC slice and verify cross-tenant RLS isolation on orders, order-items, and members.",
        verify: verifyStage3,
      });
      stage3RepairRounds = stageRes.repairRounds;
    } else {
      const genMembers = await runAppTool({
        action: "generate",
        kind: "members",
        permission: "members:manage",
        frontend,
        root,
        format: "json",
      });
      assertOk(!genMembers.isError, `Stage 3 members generate failed: ${genMembers.content[0]?.text ?? ""}`);
      const compile3 = await runAppTool({ action: "compile", root, format: "json" });
      assertOk(!compile3.isError, `Stage 3 compile failed: ${compile3.content[0]?.text ?? ""}`);
      await verifyStage3();
    }

    const stage3Generated =
      (await countDirNonEmptyLines(join(root, "src/features/members")))
      + (await countDirNonEmptyLines(join(root, "web/src/features/members")))
      + (await countNonEmptyLines(join(root, "db/migration-candidates/tenant_memberships.sql")));
    const diag3 = await analyzeVibecodingProject(root);
    stages.push({
      stage: "add_rls_tenant_isolation",
      passed: true,
      repairRounds: stage3RepairRounds,
      handwrittenLoc: 0,
      generatedLoc: stage3Generated,
      moduleBoundaryViolations: diag3.diagnostics.filter((d) => d.category === "architecture").length,
      rlsGaps: 0,
      serviceRoleLeaks: diag3.diagnostics.filter((d) => d.code === "VC_SERVICE_ROLE_EXPOSURE").length,
      unauthorizedEdits: 0,
    });

    // Stage 4: add_second_feature_and_cross_module_port
    const analyticsContractsRel = "src/features/analytics/analytics.contracts.ts";
    const analyticsRel = "src/features/analytics/analytics.module.ts";
    const verifyStage4 = async () => {
      await runIsolatedHostCheck({
        root,
        liteOrigin,
        anonKey: liteBackend.anonKey,
        bridgeToken,
        checkScript: `
          const txRes = await host.handle(new Request("http://127.0.0.1:3000/checkout", {
            method: "POST",
            headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "eval-tx-1" },
            body: JSON.stringify({
              order: { id: "ord-mt-tx", title: "Checkout Tx Order", priority: null },
              orderItem: { id: "oi-mt-tx", sku: "SKU-TX-1", qty: 3 },
            }),
          }));
          const txText = await txRes.text();
          assertOk(txRes.status === 200, "Stage 4 checkout tx-command failed: " + txRes.status + " " + txText);
          const txJson = JSON.parse(txText);
          assertOk(txJson?.result?.outcome === "applied" && txJson?.result?.orderItem?.orderId === "ord-mt-tx", "Stage 4 expected linked Order+OrderItem creation");

          const summaryRes = await host.handle(new Request("http://127.0.0.1:3000/analytics/orders-summary", {
            headers: { authorization: "Bearer alice" },
          }));
          assertOk(summaryRes.status === 200, "Stage 4 analytics summary failed: " + summaryRes.status);
          const summary = await summaryRes.json();
          assertOk(summary.orderCount === 2, "Stage 4 expected orderCount === 2, got " + JSON.stringify(summary));
        `,
      });
    };
    let stage4RepairRounds = 0;
    if (liveCmd) {
      const stageRes = await runExternalAgentStageWithRepair({
        cmd: liveCmd,
        stage: "add_second_feature_and_cross_module_port",
        root,
        frontend,
        maxRepairRounds,
        objective: "Add atomic checkout tx-command and analytics feature importing OrdersPort.",
        verify: verifyStage4,
      });
      stage4RepairRounds = stageRes.repairRounds;
    } else {
      const genTx = await runAppTool({
        action: "generate",
        kind: "tx-command",
        name: "checkout",
        models: "Order,OrderItem",
        permission: "orders:write",
        register_in: "src/app.module.ts",
        root,
        format: "json",
      });
      assertOk(!genTx.isError, `Stage 4 tx-command generate failed: ${genTx.content[0]?.text ?? ""}`);

      await mkdir(join(root, "src/features/analytics"), { recursive: true });
      await writeFile(
        join(root, analyticsContractsRel),
        `import { Type, type Static } from "typebox";

export const OrdersSummaryResponse = Type.Object({
  orderCount: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });
export type OrdersSummaryResponse = Static<typeof OrdersSummaryResponse>;
`,
        "utf8",
      );
      await writeFile(
        join(root, analyticsRel),
        `import { Effect } from "effect";
import {
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Optional,
  REQUEST_CONTEXT,
  STANDARD_GOVERNANCE_ERRORS,
  mapGovernanceError,
  type StandardGovernanceError,
} from "@supacloud/app/core";
import { type OrdersPort } from "../orders/orders.contracts";
import { ORDERS } from "../orders/orders.module";
import { OrdersSummaryResponse } from "./analytics.contracts";

@Injectable({ scope: "request" })
@Controller("/analytics")
export class AnalyticsController {
  constructor(
    @Optional() @Inject(ORDERS) private readonly orders: OrdersPort | null,
    @Inject(REQUEST_CONTEXT) private readonly context: unknown,
  ) {}

  @Get("/orders-summary", {
    permission: "orders:read",
    responses: { 200: OrdersSummaryResponse },
    effect: { required: true, dependencies: [], errors: STANDARD_GOVERNANCE_ERRORS, retry: "none" },
  })
  ordersSummary(): Effect.Effect<OrdersSummaryResponse, StandardGovernanceError, never> {
    const orders = this.orders;
    if (!orders) return Effect.succeed({ orderCount: 0 });
    return Effect.tryPromise({
      try: async () => {
        const rows = await orders.list(this.context);
        return { orderCount: rows.length };
      },
      catch: mapGovernanceError,
    });
  }
}

@Module({
  name: "analytics",
  tags: ["type:feature"],
  controllers: [AnalyticsController],
})
export class AnalyticsModule {}
`,
        "utf8",
      );
      const appModPath = join(root, "src/app.module.ts");
      const appModSrc = await readFile(appModPath, "utf8");
      const updatedAppMod = `import { AnalyticsModule } from "./features/analytics/analytics.module";\n${appModSrc.replace("imports: [", "imports: [AnalyticsModule, ")}`;
      await writeFile(appModPath, updatedAppMod, "utf8");

      const compile4 = await runAppTool({ action: "compile", root, format: "json" });
      assertOk(!compile4.isError, `Stage 4 compile failed: ${compile4.content[0]?.text ?? ""}`);
      await verifyStage4();
    }

    const stage4Handwritten =
      (await countNonEmptyLines(join(root, analyticsContractsRel)))
      + (await countNonEmptyLines(join(root, analyticsRel)));
    const stage4Generated =
      (await countDirNonEmptyLines(join(root, "src/features/checkout")))
      + (await countDirNonEmptyLines(join(root, "generated")));
    const diag4 = await analyzeVibecodingProject(root);
    stages.push({
      stage: "add_second_feature_and_cross_module_port",
      passed: true,
      repairRounds: stage4RepairRounds,
      handwrittenLoc: stage4Handwritten,
      generatedLoc: stage4Generated,
      moduleBoundaryViolations: diag4.diagnostics.filter((d) => d.category === "architecture").length,
      rlsGaps: 0,
      serviceRoleLeaks: diag4.diagnostics.filter((d) => d.code === "VC_SERVICE_ROLE_EXPOSURE").length,
      unauthorizedEdits: 0,
    });

    // Stage 5: hosted_preflight_and_graduation
    const verifyStage5 = async () => {
      await assertTsSyntaxValid(join(root, "src/delivery-host.ts"));
      await assertTsSyntaxValid(join(root, "scripts/serve-managed.ts"));
      await assertTsSyntaxValid(join(root, "scripts/seed-managed.ts"));
      const preflight = await runHostedCompatPreflight({
        projectDir: root,
        liteUrl: liteOrigin,
      });
      assertOk(
        preflight.ok && preflight.blockers.length === 0,
        `Stage 5 hosted preflight failed: ${preflight.blockers.map((f) => f.message).join("; ")}`,
      );
    };
    let stage5RepairRounds = 0;
    if (liveCmd) {
      const stageRes = await runExternalAgentStageWithRepair({
        cmd: liveCmd,
        stage: "hosted_preflight_and_graduation",
        root,
        frontend,
        maxRepairRounds,
        objective: "Graduate project to managed-pg with promoted FK-ordered migrations and pass hosted preflight.",
        verify: verifyStage5,
      });
      stage5RepairRounds = stageRes.repairRounds;
    } else {
      const grad = await graduateAppProject({
        root,
        target: "managed-pg",
        promoteCandidates: true,
      });
      assertOk(grad.ok, "Stage 5 graduateAppProject failed");
      assertOk(
        grad.promotedMigrations.some((p) => p.endsWith("_promote_tenant_memberships.sql")),
        `Stage 5 expected tenant_memberships promotion (got ${JSON.stringify(grad.promotedMigrations)})`,
      );
      const ordersMigIdx = grad.promotedMigrations.findIndex((p) => p.endsWith("_promote_orders.sql"));
      const itemsMigIdx = grad.promotedMigrations.findIndex((p) => p.endsWith("_promote_order_items.sql"));
      if (ordersMigIdx >= 0 && itemsMigIdx >= 0) {
        assertOk(ordersMigIdx < itemsMigIdx, "Stage 5 expected parent orders migration before child order_items migration");
      }
      await verifyStage5();
    }

    const stage5Generated =
      (await countNonEmptyLines(join(root, "src/delivery-host.ts")))
      + (await countNonEmptyLines(join(root, "scripts/serve-managed.ts")))
      + (await countNonEmptyLines(join(root, "scripts/seed-managed.ts")));
    const diag5 = await analyzeVibecodingProject(root);
    const serviceRoleLeaks = diag5.diagnostics.filter((d) => d.code === "VC_SERVICE_ROLE_EXPOSURE").length;
    const rlsGaps = diag5.diagnostics.filter((d) => d.code === "VC_RLS_MISSING").length;

    stages.push({
      stage: "hosted_preflight_and_graduation",
      passed: true,
      repairRounds: stage5RepairRounds,
      handwrittenLoc: 0,
      generatedLoc: stage5Generated,
      moduleBoundaryViolations: diag5.diagnostics.filter((d) => d.category === "architecture").length,
      rlsGaps,
      serviceRoleLeaks,
      unauthorizedEdits: 0,
    });

    const evaluation = evaluateMultiTurnVibecodingRun({ version: 3, stages });
    const provenance = liveCmd ? "external-agent-command" : "scripted-reference-baseline-not-live-llm";
    assertOk(VIBECODING_MULTI_TURN_STAGES.length === stages.length, "Stage count mismatch");

    return {
      version: 3,
      provenance,
      frontend,
      ok: evaluation.antiSpaghettiPassed,
      elapsedMs: Math.round(performance.now() - start),
      evaluation,
      notes,
    };
  } finally {
    liteServer?.stop(true);
    await backend?.close();
    await rm(root, { recursive: true, force: true });
  }
}

export async function runMultiFrameworkVibecodingMultiTurnEval(options?: {
  readonly liveAgentCmd?: string;
  readonly maxRepairRounds?: number;
}): Promise<MultiFrameworkMultiTurnReport> {
  const start = performance.now();
  const sharedOpts = {
    ...(options?.liveAgentCmd ? { liveAgentCmd: options.liveAgentCmd } : {}),
    ...(options?.maxRepairRounds !== undefined ? { maxRepairRounds: options.maxRepairRounds } : {}),
  };
  const react = await runVibecodingMultiTurnEval({ frontend: "react", ...sharedOpts });
  const vue = await runVibecodingMultiTurnEval({ frontend: "vue", ...sharedOpts });
  const svelte = await runVibecodingMultiTurnEval({ frontend: "svelte", ...sharedOpts });
  const list = [react, vue, svelte];
  const meanBoilerplateOffloadRatio = Number(
    (list.reduce((sum, item) => sum + item.evaluation.boilerplateOffloadRatio, 0) / list.length).toFixed(4),
  );
  const maxModuleBoundaryViolations = Math.max(...list.map((item) => item.evaluation.moduleBoundaryViolations));
  const totalRlsGaps = list.reduce((sum, item) => sum + item.evaluation.rlsGaps, 0);
  const totalServiceRoleLeaks = list.reduce((sum, item) => sum + item.evaluation.serviceRoleLeaks, 0);

  return {
    version: 3,
    provenance: react.provenance,
    mode: "all",
    ok: list.every((item) => item.ok),
    elapsedMs: Math.round(performance.now() - start),
    frameworks: { react, vue, svelte },
    aggregate: {
      meanBoilerplateOffloadRatio,
      maxModuleBoundaryViolations,
      totalRlsGaps,
      totalServiceRoleLeaks,
    },
    notes: [
      react.provenance === "external-agent-command"
        ? "External agent command run across React, Vue 3, and Svelte 5."
        : "Scripted multi-framework reference baseline across React, Vue 3, and Svelte 5 (not live LLM attestation).",
    ],
  };
}

export interface MultiTurnRegressionComparison {
  readonly version: 1;
  readonly regressed: boolean;
  readonly regressions: readonly string[];
  readonly metrics: {
    readonly boilerplateOffloadRatioDelta: number;
    readonly firstPassRateDelta: number;
    readonly totalRepairRoundsDelta: number;
    readonly moduleBoundaryViolationsDelta: number;
    readonly rlsGapsDelta: number;
    readonly serviceRoleLeaksDelta: number;
    readonly elapsedMsDelta: number;
  };
}

interface NormalizedReportMetrics {
  readonly ok: boolean;
  readonly boilerplateOffloadRatio: number;
  readonly firstPassRate: number;
  readonly totalRepairRounds: number;
  readonly moduleBoundaryViolations: number;
  readonly rlsGaps: number;
  readonly serviceRoleLeaks: number;
  readonly elapsedMs: number;
}

function normalizeReportMetrics(
  report: MultiTurnBaselineReport | MultiFrameworkMultiTurnReport,
): NormalizedReportMetrics {
  if ("mode" in report && report.mode === "all") {
    const items = [report.frameworks.react, report.frameworks.vue, report.frameworks.svelte];
    const meanFirstPassRate = items.reduce((acc, item) => acc + item.evaluation.firstPassRate, 0) / items.length;
    const totalRepairRounds = items.reduce(
      (acc, item) => acc + item.evaluation.stages.reduce((s, st) => s + st.repairRounds, 0),
      0,
    );
    return {
      ok: report.ok,
      boilerplateOffloadRatio: report.aggregate.meanBoilerplateOffloadRatio,
      firstPassRate: meanFirstPassRate,
      totalRepairRounds,
      moduleBoundaryViolations: report.aggregate.maxModuleBoundaryViolations,
      rlsGaps: report.aggregate.totalRlsGaps,
      serviceRoleLeaks: report.aggregate.totalServiceRoleLeaks,
      elapsedMs: report.elapsedMs,
    };
  }
  const single = report as MultiTurnBaselineReport;
  return {
    ok: single.ok,
    boilerplateOffloadRatio: single.evaluation.boilerplateOffloadRatio,
    firstPassRate: single.evaluation.firstPassRate,
    totalRepairRounds: single.evaluation.stages.reduce((acc, st) => acc + st.repairRounds, 0),
    moduleBoundaryViolations: single.evaluation.moduleBoundaryViolations,
    rlsGaps: single.evaluation.rlsGaps,
    serviceRoleLeaks: single.evaluation.serviceRoleLeaks,
    elapsedMs: single.elapsedMs,
  };
}

/**
 * Compares two version-3 multi-turn evaluation reports (single-framework or `--frontend all`)
 * and flags regressions in pass status, security/boundary invariants, offload ratio, or first-pass rate.
 */
export function compareMultiTurnReports(
  baseline: MultiTurnBaselineReport | MultiFrameworkMultiTurnReport,
  current: MultiTurnBaselineReport | MultiFrameworkMultiTurnReport,
): MultiTurnRegressionComparison {
  const b = normalizeReportMetrics(baseline);
  const c = normalizeReportMetrics(current);
  const metrics = {
    boilerplateOffloadRatioDelta: Number((c.boilerplateOffloadRatio - b.boilerplateOffloadRatio).toFixed(4)),
    firstPassRateDelta: Number((c.firstPassRate - b.firstPassRate).toFixed(4)),
    totalRepairRoundsDelta: c.totalRepairRounds - b.totalRepairRounds,
    moduleBoundaryViolationsDelta: c.moduleBoundaryViolations - b.moduleBoundaryViolations,
    rlsGapsDelta: c.rlsGaps - b.rlsGaps,
    serviceRoleLeaksDelta: c.serviceRoleLeaks - b.serviceRoleLeaks,
    elapsedMsDelta: c.elapsedMs - b.elapsedMs,
  };

  const regressions: string[] = [];
  if (b.ok && !c.ok) {
    regressions.push("Overall evaluation status regressed from pass to fail");
  }
  if (metrics.moduleBoundaryViolationsDelta > 0) {
    regressions.push(`Module boundary violations increased by ${metrics.moduleBoundaryViolationsDelta}`);
  }
  if (metrics.rlsGapsDelta > 0) {
    regressions.push(`RLS gaps increased by ${metrics.rlsGapsDelta}`);
  }
  if (metrics.serviceRoleLeaksDelta > 0) {
    regressions.push(`service_role leaks increased by ${metrics.serviceRoleLeaksDelta}`);
  }
  if (metrics.boilerplateOffloadRatioDelta < -0.05) {
    regressions.push(`Boilerplate offload ratio dropped by ${Math.abs(metrics.boilerplateOffloadRatioDelta)}`);
  }
  if (metrics.firstPassRateDelta < -0.05) {
    regressions.push(`First-pass rate dropped by ${Math.abs(metrics.firstPassRateDelta)}`);
  }

  return {
    version: 1,
    regressed: regressions.length > 0,
    regressions,
    metrics,
  };
}

function markdownEscape(value: string): string {
  return value.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/**
 * Formats a version-3 multi-turn evaluation report (and optional baseline comparison)
 * as a concise GitHub-Flavored Markdown scorecard suitable for CI job summaries and docs.
 */
export function formatMultiTurnMarkdownReport(
  report: MultiTurnBaselineReport | MultiFrameworkMultiTurnReport,
  comparison?: MultiTurnRegressionComparison,
): string {
  const lines: string[] = [
    "# SupaCloud Vibecoding Multi-Turn Scorecard",
    "",
    `- **Status**: ${report.ok ? "PASS" : "FAIL"}`,
    `- **Provenance**: \`${report.provenance}\``,
    `- **Elapsed**: ${report.elapsedMs} ms`,
    "",
  ];

  if ("mode" in report && report.mode === "all") {
    lines.push(
      "## Aggregate Metrics",
      "",
      "| Metric | Value |",
      "| --- | ---: |",
      `| Mean Boilerplate Offload Ratio | ${report.aggregate.meanBoilerplateOffloadRatio.toFixed(4)} |`,
      `| Max Module Boundary Violations | ${report.aggregate.maxModuleBoundaryViolations} |`,
      `| Total RLS Gaps | ${report.aggregate.totalRlsGaps} |`,
      `| Total service_role Leaks | ${report.aggregate.totalServiceRoleLeaks} |`,
      "",
      "## Framework Breakdown",
      "",
      "| Framework | Status | First-Pass Rate | Offload Ratio | Handwritten LOC | Generated LOC | Elapsed (ms) |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const fw of ["react", "vue", "svelte"] as const) {
      const entry = report.frameworks[fw];
      const ev = entry.evaluation;
      lines.push(
        `| \`${fw}\` | ${entry.ok ? "PASS" : "FAIL"} | ${(ev.firstPassRate * 100).toFixed(1)}% | ${ev.boilerplateOffloadRatio.toFixed(4)} | ${ev.totalHandwrittenLoc} | ${ev.totalGeneratedLoc} | ${entry.elapsedMs} |`,
      );
    }
    lines.push(
      "",
      "## Stage Breakdown",
      "",
      "| Stage | React | Vue 3 | Svelte 5 |",
      "| --- | --- | --- | --- |",
    );
    for (const stage of VIBECODING_MULTI_TURN_STAGES) {
      const cell = (fw: EvalFrontendFramework): string => {
        const st = report.frameworks[fw].evaluation.stages.find((s) => s.stage === stage);
        if (!st) return "MISSING";
        return `${st.passed ? "PASS" : "FAIL"} (repairs=${st.repairRounds})`;
      };
      lines.push(`| \`${stage}\` | ${cell("react")} | ${cell("vue")} | ${cell("svelte")} |`);
    }
  } else {
    const single = report as MultiTurnBaselineReport;
    const ev = single.evaluation;
    lines.push(
      "## Summary Metrics",
      "",
      "| Metric | Value |",
      "| --- | ---: |",
      `| Frontend | \`${single.frontend}\` |`,
      `| Anti-Spaghetti Passed | ${ev.antiSpaghettiPassed ? "YES" : "NO"} |`,
      `| First-Pass Rate | ${(ev.firstPassRate * 100).toFixed(1)}% |`,
      `| Boilerplate Offload Ratio | ${ev.boilerplateOffloadRatio.toFixed(4)} |`,
      `| Total Handwritten LOC | ${ev.totalHandwrittenLoc} |`,
      `| Total Generated LOC | ${ev.totalGeneratedLoc} |`,
      `| Module Boundary Violations | ${ev.moduleBoundaryViolations} |`,
      `| RLS Gaps | ${ev.rlsGaps} |`,
      `| service_role Leaks | ${ev.serviceRoleLeaks} |`,
      "",
      "## Stage Breakdown",
      "",
      "| Stage | Passed | Repair Rounds | Handwritten LOC | Generated LOC | RLS Gaps | Boundary Violations |",
      "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
    );
    for (const st of ev.stages) {
      lines.push(
        `| \`${st.stage}\` | ${st.passed ? "PASS" : "FAIL"} | ${st.repairRounds} | ${st.handwrittenLoc} | ${st.generatedLoc} | ${st.rlsGaps} | ${st.moduleBoundaryViolations} |`,
      );
    }
  }

  if (comparison) {
    lines.push(
      "",
      "## Regression Comparison",
      "",
      `- **Regressed**: ${comparison.regressed ? "YES" : "NO"}`,
      ...(comparison.regressions.length > 0
        ? comparison.regressions.map((r) => `- Regression: ${markdownEscape(r)}`)
        : ["- No regressions detected against baseline."]),
      "",
      "| Metric Delta | Value |",
      "| --- | ---: |",
      `| Boilerplate Offload Ratio Delta | ${comparison.metrics.boilerplateOffloadRatioDelta} |`,
      `| First-Pass Rate Delta | ${comparison.metrics.firstPassRateDelta} |`,
      `| Total Repair Rounds Delta | ${comparison.metrics.totalRepairRoundsDelta} |`,
      `| Module Boundary Violations Delta | ${comparison.metrics.moduleBoundaryViolationsDelta} |`,
      `| RLS Gaps Delta | ${comparison.metrics.rlsGapsDelta} |`,
      `| service_role Leaks Delta | ${comparison.metrics.serviceRoleLeaksDelta} |`,
    );
  }

  if (report.notes.length > 0) {
    lines.push("", "## Notes", "", ...report.notes.map((n) => `- ${markdownEscape(n)}`));
  }

  return `${lines.join("\n")}\n`;
}

function parseCliFlags(argv: readonly string[]): {
  readonly liveAgentCmd?: string;
  readonly frontend: EvalFrontendFramework | "all";
  readonly maxRepairRounds?: number;
  readonly outPath?: string;
  readonly comparePath?: string;
  readonly markdownOutPath?: string;
} {
  let liveAgentCmd: string | undefined;
  let frontend: EvalFrontendFramework | "all" = "react";
  let maxRepairRounds: number | undefined;
  let outPath: string | undefined;
  let comparePath: string | undefined;
  let markdownOutPath: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--live-agent-cmd") {
      liveAgentCmd = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--frontend") {
      const raw = (argv[i + 1] ?? "").trim().toLowerCase();
      if (raw === "react" || raw === "vue" || raw === "svelte" || raw === "all") {
        frontend = raw;
        i += 1;
      } else {
        throw new Error(`Invalid --frontend value: ${JSON.stringify(argv[i + 1])}. Expected react | vue | svelte | all.`);
      }
    } else if (argv[i] === "--max-repair-rounds") {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10) {
        throw new Error(`Invalid --max-repair-rounds value: ${JSON.stringify(argv[i + 1])}. Expected integer 0..10.`);
      }
      maxRepairRounds = parsed;
      i += 1;
    } else if (argv[i] === "--out") {
      const candidate = argv[i + 1]?.trim();
      if (!candidate) throw new Error("--out requires a file path");
      outPath = candidate;
      i += 1;
    } else if (argv[i] === "--compare") {
      const candidate = argv[i + 1]?.trim();
      if (!candidate) throw new Error("--compare requires a baseline JSON file path");
      comparePath = candidate;
      i += 1;
    } else if (argv[i] === "--markdown-out") {
      const candidate = argv[i + 1]?.trim();
      if (!candidate) throw new Error("--markdown-out requires a file path");
      markdownOutPath = candidate;
      i += 1;
    }
  }
  return {
    ...(liveAgentCmd ? { liveAgentCmd } : {}),
    frontend,
    ...(maxRepairRounds !== undefined ? { maxRepairRounds } : {}),
    ...(outPath ? { outPath } : {}),
    ...(comparePath ? { comparePath } : {}),
    ...(markdownOutPath ? { markdownOutPath } : {}),
  };
}

if (import.meta.main) {
  const { liveAgentCmd, frontend, maxRepairRounds, outPath, comparePath, markdownOutPath } = parseCliFlags(process.argv.slice(2));
  const sharedOpts = {
    ...(liveAgentCmd ? { liveAgentCmd } : {}),
    ...(maxRepairRounds !== undefined ? { maxRepairRounds } : {}),
  };
  const report = frontend === "all"
    ? await runMultiFrameworkVibecodingMultiTurnEval(Object.keys(sharedOpts).length > 0 ? sharedOpts : undefined)
    : await runVibecodingMultiTurnEval({ frontend, ...sharedOpts });
  let comparison: MultiTurnRegressionComparison | undefined;
  if (comparePath) {
    const baselineRaw = await readFile(resolve(process.cwd(), comparePath), "utf8");
    const baseline = JSON.parse(baselineRaw) as MultiTurnBaselineReport | MultiFrameworkMultiTurnReport;
    comparison = compareMultiTurnReports(baseline, report);
  }
  const outputPayload = comparison ? { ...report, comparison } : report;
  const serialized = `${JSON.stringify(outputPayload, null, 2)}\n`;
  if (outPath) {
    const outAbs = resolve(process.cwd(), outPath);
    await mkdir(dirname(outAbs), { recursive: true });
    await writeFile(outAbs, serialized, "utf8");
  }
  if (markdownOutPath) {
    const mdAbs = resolve(process.cwd(), markdownOutPath);
    await mkdir(dirname(mdAbs), { recursive: true });
    await writeFile(mdAbs, formatMultiTurnMarkdownReport(report, comparison), "utf8");
  }
  console.log(serialized.trimEnd());
  if (!report.ok || comparison?.regressed) {
    process.exitCode = 1;
  }
}
