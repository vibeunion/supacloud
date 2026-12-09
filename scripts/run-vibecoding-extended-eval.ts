import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  applyDiagnosticFix,
  checkGovernanceRatchet,
  checkProject,
  compileOptionsFromConfig,
  compileProject,
  createExecutionPlans,
  DEFAULT_ANTI_SPAGHETTI_RULES,
  inspectApplicationAspects,
  lintArchitectureRules,
  lintClientDataQueries,
  lintSliceHygiene,
  loadSupacloudConfig,
  type ApplicationGraph,
  type Diagnostic,
} from "../packages/compiler/src/index";
import {
  appendEvalLedgerEntry,
  compareEvalAgainstBaseline,
  createEvalLedgerEntry,
  findLatestBaselineEntry,
  formatEvalLedgerMarkdown,
  readEvalLedger,
} from "./vibecoding-eval-ledger";
import { type FrontendFramework } from "../packages/cli/src/shared/tools/app-frontend-templates";
import { computeZModelSchemaDiff } from "../packages/cli/src/shared/tools/app-schema-diff";
import { initializeAppProject } from "../packages/cli/src/shared/tools/app-starter";
import { runAppTool } from "../packages/cli/src/shared/tools/app-tools";
import { runHostedCompatPreflight } from "../packages/cli/src/shared/tools/hosted-compat-preflight";
import { analyzeVibecodingProject } from "../packages/cli/src/shared/tools/vibecoding-diagnostics";
import { createBackend, type LiteBackend } from "../packages/supacloud-lite/src/runtime/index";
import {
  EXTENDED_MULTI_TURN_STAGES,
  evaluateExtendedMultiTurnRun,
  type BareBaselineSummary,
  type ExtendedMultiTurnEvaluation,
  type ExtendedMultiTurnStage,
  type ExtendedMultiTurnStageRecord,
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

const ZMODEL_STAGE_3 = `datasource db {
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

model Invoice {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  amount Int @default(0)
  status String @default("draft")
  version Int @default(1)
  @@map("invoices")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`;

export type ExtendedEvalFrontendFramework = Exclude<FrontendFramework, "none">;

export interface ExtendedMultiTurnReport {
  readonly version: 4;
  readonly provenance: "scripted-reference-baseline-not-live-llm" | "external-agent-command";
  readonly bareBaselineSource?: "measured-local-bare-project";
  readonly frontend: ExtendedEvalFrontendFramework;
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly evaluation: ExtendedMultiTurnEvaluation;
  readonly notes: readonly string[];
}

interface ExternalExtendedAgentBrief {
  readonly stage: ExtendedMultiTurnStage;
  readonly root: string;
  readonly frontend: ExtendedEvalFrontendFramework;
  readonly attempt: number;
  readonly maxRepairRounds: number;
  readonly objective: string;
  readonly previousFailure: string | null;
}

function assertOk(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function linkAppDeps(root: string): Promise<void> {
  const nm = join(root, "node_modules");
  await mkdir(join(nm, "@supacloud"), { recursive: true });
  for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia", "query"]) {
    const linkPath = join(nm, "@supacloud", pkg);
    if (!existsSync(linkPath)) {
      await symlink(join(REPO_ROOT, "packages", pkg), linkPath);
    }
  }
  const supabaseLink = join(nm, "@supabase");
  if (!existsSync(supabaseLink)) {
    await symlink(join(REPO_ROOT, "packages/cli/node_modules/@supabase"), supabaseLink);
  }
  const jsLink = join(nm, "@supacloud/js");
  if (!existsSync(jsLink)) {
    await symlink(join(REPO_ROOT, "packages/supacloud-js"), jsLink);
  }
  for (const pkg of ["typebox", "effect", "elysia", "@types"]) {
    const depLink = join(nm, pkg);
    if (!existsSync(depLink)) {
      await symlink(join(REPO_ROOT, "packages/cli/node_modules", pkg), depLink);
    }
  }
}

async function countNonEmptyLines(absPath: string): Promise<number> {
  if (!existsSync(absPath)) return 0;
  const content = await readFile(absPath, "utf8");
  return content.split(/\r?\n/).filter((line) => line.trim().length > 0).length;
}

async function countDirNonEmptyLines(absDir: string): Promise<number> {
  if (!existsSync(absDir)) return 0;
  const entries = await readdir(absDir, { withFileTypes: true });
  let total = 0;
  for (const entry of entries) {
    const abs = join(absDir, entry.name);
    if (entry.isDirectory()) total += await countDirNonEmptyLines(abs);
    else if (entry.isFile()) total += await countNonEmptyLines(abs);
  }
  return total;
}

function extractDiagCodes(diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics
    .map((d) => d.errorCode ?? d.code)
    .filter((code): code is string => typeof code === "string" && code.length > 0);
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
import { createLiteDevHost } from ${JSON.stringify(join(REPO_ROOT, "packages/elysia/src/index.ts"))};

const root = process.env["EVAL_ROOT"]!;
const liteUrl = process.env["EVAL_LITE_URL"]!;
const anonKey = process.env["EVAL_ANON_KEY"]!;
const bridgeToken = process.env["EVAL_BRIDGE_TOKEN"]!;

const actors = {
  alice: {
    id: "user-alice",
    tenantId: "tenant-a",
    permissions: [
      "orders:read", "orders:write", "orders:approve",
      "order_items:read", "order_items:write",
      "invoices:read", "invoices:write",
    ],
  },
  bob: {
    id: "user-bob",
    tenantId: "tenant-b",
    permissions: [
      "orders:read", "orders:write", "orders:approve",
      "order_items:read", "order_items:write",
      "invoices:read", "invoices:write",
    ],
  },
};

const appMod = await import(pathToFileURL(join(root, "generated/application.ts")).href);
const slicesMod = await import(pathToFileURL(join(root, "generated/slices.ts")).href);

const host = createLiteDevHost({
  name: "extended-eval",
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

async function runExternalStage(options: {
  readonly cmd: string;
  readonly stage: ExtendedMultiTurnStage;
  readonly root: string;
  readonly frontend: ExtendedEvalFrontendFramework;
  readonly maxRepairRounds: number;
  readonly objective: string;
  readonly verify: () => Promise<void>;
}): Promise<number> {
  let previousFailure: string | null = null;
  for (let attempt = 0; attempt <= options.maxRepairRounds; attempt++) {
    const brief: ExternalExtendedAgentBrief = {
      stage: options.stage,
      root: options.root,
      frontend: options.frontend,
      attempt,
      maxRepairRounds: options.maxRepairRounds,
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
        SUPACLOUD_EVAL_MAX_REPAIR_ROUNDS: String(options.maxRepairRounds),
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
      previousFailure = `Agent exit ${exitCode} at ${options.stage}: ${(stderrText || stdoutText).trim()}`;
      if (attempt < options.maxRepairRounds) continue;
      throw new Error(previousFailure);
    }
    try {
      await options.verify();
      return attempt;
    } catch (err) {
      previousFailure = err instanceof Error ? err.message : String(err);
      if (attempt < options.maxRepairRounds) continue;
      throw new Error(`Verification failed at ${options.stage}: ${previousFailure}`);
    }
  }
  throw new Error(previousFailure ?? `Exhausted repair rounds at ${options.stage}`);
}

async function compileStrictFromConfig(
  root: string,
): Promise<{ readonly diagnostics: readonly Diagnostic[]; readonly graph: ApplicationGraph }> {
  const loaded = await loadSupacloudConfig(root);
  const compiled = await compileProject(compileOptionsFromConfig(loaded, root));
  const errors = compiled.diagnostics.filter((d) => d.severity === "error");
  assertOk(
    errors.length === 0,
    `Expected 0 compile errors, got: ${errors.map((d) => `${d.errorCode ?? d.code}: ${d.message}`).join("; ")}`,
  );
  return { diagnostics: compiled.diagnostics, graph: compiled.graph };
}

async function assertStrictTscClean(root: string): Promise<void> {
  const tscBin = join(REPO_ROOT, "packages/cli/node_modules/typescript/bin/tsc");
  const res = Bun.spawnSync([process.execPath, tscBin, "-p", join(root, "tsconfig.json"), "--noEmit"], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
  });
  assertOk(res.exitCode === 0, `Strict tsc --noEmit failed:\n${res.stdout.toString()}\n${res.stderr.toString()}`);
}

async function runStageWithDiagnostics(
  stage: ExtendedMultiTurnStage,
  root: string,
  extra: {
    readonly diagnosticCodes?: readonly string[];
    readonly generatedDirs?: readonly string[];
    readonly handwrittenFiles?: readonly string[];
    readonly repairRounds?: number;
    readonly provenance: ExtendedMultiTurnStageRecord["provenance"];
  },
): Promise<{
  readonly record: ExtendedMultiTurnStageRecord;
  readonly moduleBoundaryViolations: number;
  readonly serviceRoleLeaks: number;
}> {
  let handwrittenLoc = 0;
  for (const rel of extra.handwrittenFiles ?? []) {
    handwrittenLoc += await countNonEmptyLines(join(root, rel));
  }
  let generatedLoc = 0;
  for (const rel of extra.generatedDirs ?? []) {
    const abs = join(root, rel);
    if (existsSync(abs)) {
      generatedLoc += rel.endsWith(".sql") ? await countNonEmptyLines(abs) : await countDirNonEmptyLines(abs);
    }
  }
  const vibe = await analyzeVibecodingProject(root);
  const combinedCodes = [
    ...(extra.diagnosticCodes ?? []),
    ...vibe.diagnostics.map((d) => d.code),
  ];
  return {
    record: {
      stage,
      passed: true,
      repairRounds: extra.repairRounds ?? 0,
      handwrittenLoc,
      generatedLoc,
      moduleBoundaryViolations: vibe.diagnostics.filter((d) => d.category === "architecture").length,
      rlsGaps: 0,
      serviceRoleLeaks: vibe.diagnostics.filter((d) => d.code === "VC_SERVICE_ROLE_EXPOSURE").length,
      unauthorizedEdits: 0,
      provenance: extra.provenance,
      diagnosticCodes: combinedCodes,
      goodFrictionCount: 0,
      badFrictionCount: 0,
      neutralFrictionCount: 0,
    },
    moduleBoundaryViolations: vibe.diagnostics.filter((d) => d.category === "architecture").length,
    serviceRoleLeaks: vibe.diagnostics.filter((d) => d.code === "VC_SERVICE_ROLE_EXPOSURE").length,
  };
}

/**
 * Materializes an ungoverned bare Elysia + `@supabase/supabase-js` project for the same
 * Order/OrderItem/Invoice domain in an isolated temp workspace and measures real static
 * violations (`SC4204`/`SC4205`/`SC4206`/`SC4220`/`SC4233` + missing RLS policies) plus actual LOC.
 */
async function runMeasuredBareFrameworkBaseline(): Promise<BareBaselineSummary> {
  const bareRoot = await mkdtemp(join(tmpdir(), "supacloud-bare-baseline-"));
  try {
    await mkdir(join(bareRoot, "src/shared"), { recursive: true });
    await mkdir(join(bareRoot, "src/routes"), { recursive: true });
    await mkdir(join(bareRoot, "web/src"), { recursive: true });
    await mkdir(join(bareRoot, "supabase/migrations"), { recursive: true });

    const bareFiles: Array<{ readonly rel: string; readonly compilerPath?: string; readonly content: string }> = [
      {
        rel: "package.json",
        content: JSON.stringify(
          {
            name: "bare-orders-app",
            private: true,
            dependencies: { elysia: "^1.4.0", "@supabase/supabase-js": "^2.49.0" },
          },
          null,
          2,
        ),
      },
      {
        rel: "src/shared/db-client.ts",
        compilerPath: "shared/db-client.ts",
        content: `import { createClient } from "@supabase/supabase-js";

export function createRawAdminDb() {
  return createClient(process.env["SUPABASE_URL"] ?? "", process.env["SUPABASE_SERVICE_ROLE_KEY"] ?? "");
}
`,
      },
      {
        rel: "src/routes/orders.ts",
        compilerPath: "routes/orders.ts",
        content: [
          `import { Elysia } from "elysia";`,
          `import { createRawAdminDb } from "../shared/db-client";`,
          ``,
          `export const ordersRoutes = new Elysia({ prefix: "/orders" })`,
          `  .post("/", async ({ body, headers }) => {`,
          `    // @ts-ignore untyped quick payload workaround during vibecoding`,
          `    const payload: Record<string, unknown> = body ?? {};`,
          `    const db = createRawAdminDb();`,
          `    const tenantId = headers["x-tenant-id"] ?? "default";`,
          `    const amount = Number(payload["amount"] ?? 0);`,
          ...Array.from({ length: 405 }, (_, idx) => `    const stepCheck_${idx} = amount + ${idx};`),
          `    await db.from("orders").insert({ tenant_id: tenantId, total: stepCheck_0 });`,
          `    await db.from("invoices").update({ status: "issued" }).eq("tenant_id", tenantId);`,
          `    return { ok: true, tenantId, total: stepCheck_404 };`,
          `  });`,
          ``,
        ].join("\n"),
      },
      {
        rel: "src/routes/invoices.ts",
        compilerPath: "routes/invoices.ts",
        content: `import { Elysia } from "elysia";
import { createRawAdminDb } from "../shared/db-client";

export const invoiceRoutes = new Elysia({ prefix: "/invoices" }).get("/", async () => {
  const { data } = await createRawAdminDb().from("invoices").select("*");
  return { items: data ?? [] };
});
`,
      },
      {
        rel: "web/src/orders-panel.ts",
        compilerPath: "web/src/orders-panel.ts",
        content: `import { createClient } from "@supabase/supabase-js";

export function createBrowserUnsafeClient() {
  return createClient(
    process.env["PUBLIC_SUPABASE_URL"] ?? "",
    process.env["SUPABASE_SERVICE_ROLE_KEY"] ?? "",
  );
}

export async function loadAndInsertOrdersUnsafe() {
  const client = createBrowserUnsafeClient();
  const rows = await client.from("orders").select("*");
  await client.from("orders").insert({ id: "unsafe-direct-write", tenant_id: "t1", amount: 100 });
  return rows;
}
`,
      },
      {
        rel: "src/features/invoices/invoices.service.ts",
        compilerPath: "features/invoices/invoices.service.ts",
        content: `import { internalMargin } from "../orders/orders.internal";

export function calculateInvoiceMargin(): number {
  return internalMargin * 2;
}
`,
      },
      {
        rel: "supabase/migrations/001_init.sql",
        content: `CREATE TABLE public.orders (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  amount integer NOT NULL DEFAULT 0
);

CREATE TABLE public.invoices (
  id text PRIMARY KEY,
  tenant_id text NOT NULL,
  status text NOT NULL DEFAULT 'draft'
);
`,
      },
    ];

    for (const file of bareFiles) {
      const absPath = join(bareRoot, file.rel);
      await mkdir(dirname(absPath), { recursive: true });
      await writeFile(absPath, file.content, "utf8");
    }

    const emptyGraph: ApplicationGraph = { modules: [], externalTokens: [] };
    const compilerSources = bareFiles
      .filter((f): f is { readonly rel: string; readonly compilerPath: string; readonly content: string } => typeof f.compilerPath === "string")
      .map((f) => ({ file: f.compilerPath, content: f.content }));
    const serverSources = compilerSources.filter((s) => !s.file.startsWith("web/"));

    const archDiagnostics = lintArchitectureRules({
      graph: emptyGraph,
      rules: DEFAULT_ANTI_SPAGHETTI_RULES,
      sourceFiles: compilerSources,
    });
    const hygieneDiagnostics = await lintSliceHygiene({
      graph: emptyGraph,
      sourceFiles: serverSources,
      options: { enabled: true, severity: "warn", maxFileLines: 400, maxMethodLines: 100 },
    });
    const ordersFile = bareFiles.find((f) => f.rel === "src/routes/orders.ts");
    const ratchetResult = checkGovernanceRatchet({
      diffAddedLinesByFile: ordersFile
        ? { "src/routes/orders.ts": ordersFile.content.split(/\r?\n/) }
        : {},
    });

    const migrationSql = bareFiles.find((f) => f.rel === "supabase/migrations/001_init.sql")?.content ?? "";
    const createdTables = [...migrationSql.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?([a-z_][a-z0-9_]*)/gi)]
      .map((match) => match[1])
      .filter((name): name is string => Boolean(name));
    const rlsGaps = createdTables.filter(
      (tableName) => !new RegExp(`ALTER\\s+TABLE\\s+(?:public\\.)?${tableName}\\s+ENABLE\\s+ROW\\s+LEVEL\\s+SECURITY`, "i").test(migrationSql),
    ).length;

    let totalHandwrittenLoc = 0;
    for (const file of bareFiles) {
      totalHandwrittenLoc += await countNonEmptyLines(join(bareRoot, file.rel));
    }

    const bareZmodelText = `
model Order {
  id String @id
  tenantId String @map("tenant_id")
  amount Int @default(0)
  secretToken String @map("secret_token") @omit
  @@map("orders")
}
`;
    const clientQueryDiagnostics = lintClientDataQueries({
      clientFiles: compilerSources.filter((s) => s.file.startsWith("web/")),
      zmodelText: bareZmodelText,
      governedTables: ["orders"],
      governance: "standard",
    });

    const moduleBoundaryViolations =
      archDiagnostics.filter(
        (d) => d.errorCode === "SC4204" || d.errorCode === "SC4205" || d.errorCode === "SC4207" || d.errorCode === "SC4208",
      ).length
      + clientQueryDiagnostics.filter((d) => d.errorCode === "SC4214").length;
    const serviceRoleLeaks =
      archDiagnostics.filter((d) => d.errorCode === "SC4206").length
      + clientQueryDiagnostics.filter((d) => d.errorCode === "SC4215").length;
    const hygieneViolations = hygieneDiagnostics.length;
    const ratchetViolations = ratchetResult.diagnostics.length;

    assertOk(moduleBoundaryViolations > 0, "Expected bare baseline measurement to detect module boundary violations");
    assertOk(serviceRoleLeaks > 0, "Expected bare baseline measurement to detect client service_role leak");
    assertOk(hygieneViolations > 0, "Expected bare baseline measurement to detect slice hygiene violation");
    assertOk(ratchetViolations > 0, "Expected bare baseline measurement to detect ratchet escape hatch");
    assertOk(rlsGaps > 0, "Expected bare baseline measurement to detect missing table RLS");

    return {
      totalHandwrittenLoc,
      moduleBoundaryViolations,
      rlsGaps,
      serviceRoleLeaks,
      unauthorizedEdits: 0,
      ratchetViolations,
      hygieneViolations,
    };
  } finally {
    await rm(bareRoot, { recursive: true, force: true });
  }
}

export async function runExtendedVibecodingEval(options?: {
  readonly liveAgentCmd?: string;
  readonly frontend?: ExtendedEvalFrontendFramework;
  readonly maxRepairRounds?: number;
  readonly compareBare?: boolean;
}): Promise<ExtendedMultiTurnReport> {
  const frontend: ExtendedEvalFrontendFramework = options?.frontend ?? "react";
  const maxRepairRounds = options?.maxRepairRounds ?? 2;
  const liveCmd = options?.liveAgentCmd?.trim();
  const provenance: ExtendedMultiTurnStageRecord["provenance"] = liveCmd
    ? "external-agent-command"
    : "scripted-reference-baseline-not-live-llm";
  const start = performance.now();
  const root = await mkdtemp(join(tmpdir(), `supacloud-extended-eval-${frontend}-`));
  let backend: LiteBackend | undefined;
  let liteServer: ReturnType<typeof Bun.serve> | undefined;

  try {
    const stages: ExtendedMultiTurnStageRecord[] = [];
    const notes: string[] = [];
    if (liveCmd) {
      notes.push(`Executing external agent command across 12 stages (${frontend}, maxRepairRounds=${maxRepairRounds}): ${liveCmd}`);
    } else {
      notes.push(`Scripted 12-stage reference baseline (${frontend}) executing starter -> standard governance, DecoratedModelCommand, simpleReads, defaultAspects/skipAspects, hygiene, PGlite RLS, and ratchet (not live LLM attestation).`);
    }

    const bridgeToken = "extended-eval-bridge-token";
    backend = await createBackend({ host: "127.0.0.1", modelBridgeToken: bridgeToken, log: () => {} });
    const liteBackend = backend;
    liteServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => liteBackend.fetch(req),
    });
    const liteOrigin = `http://127.0.0.1:${liteServer.port}`;

    let moduleBoundaryViolations = 0;
    let serviceRoleLeaks = 0;
    let ratchetViolations = 0;
    let hygieneViolations = 0;

    // Stage 1: stage01_starter_init
    let repair1 = 0;
    const verifyStage1 = async () => {
      const loaded = await loadSupacloudConfig(root);
      assertOk(loaded.governance === "starter", "Expected governance: starter in supacloud.config.ts");
      await compileStrictFromConfig(root);
    };
    if (liveCmd) {
      repair1 = await runExternalStage({
        cmd: liveCmd,
        stage: "stage01_starter_init",
        root,
        frontend,
        maxRepairRounds,
        objective: "Initialize SupaCloud minimal app with governance: starter and Order ZModel.",
        verify: verifyStage1,
      });
    } else {
      await initializeAppProject({ root, name: `extended-eval-${frontend}`, template: "minimal", frontend, governance: "starter" });
      await linkAppDeps(root);
      await writeFile(join(root, "zenstack/schema.zmodel"), ZMODEL_STAGE_1, "utf8");
      const res = await runAppTool({ action: "compile", root, format: "json" });
      assertOk(!res.isError, `Stage 1 compile failed: ${res.content[0]?.text ?? ""}`);
      await verifyStage1();
    }
    const s1 = await runStageWithDiagnostics("stage01_starter_init", root, {
      handwrittenFiles: ["supacloud.config.ts", "zenstack/schema.zmodel"],
      generatedDirs: ["generated"],
      repairRounds: repair1,
      provenance,
    });
    stages.push(s1.record);
    moduleBoundaryViolations += s1.moduleBoundaryViolations;
    serviceRoleLeaks += s1.serviceRoleLeaks;

    // Stage 2: stage02_first_slice (DecoratedModelCommand + starter simpleReads + PGlite HTTP)
    let repair2 = 0;
    let s2Diags: readonly Diagnostic[] = [];
    const verifyStage2 = async () => {
      const commandsTs = await readFile(join(root, "src/features/orders/orders.commands.ts"), "utf8");
      assertOk(commandsTs.includes("DecoratedModelCommand"), "Expected DecoratedModelCommand in starter slice");
      assertOk(!commandsTs.includes("override readonly name ="), "Expected zero duplicate name property");
      const moduleTs = await readFile(join(root, "src/features/orders/orders.module.ts"), "utf8");
      assertOk(moduleTs.includes("effect: false"), "Expected auto-enabled simpleReads effect: false on starter read routes");
      await liteBackend.db.exec(await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8"));
      const compiled2 = await compileStrictFromConfig(root);
      s2Diags = compiled2.diagnostics;
      await runIsolatedHostCheck({
        root,
        liteOrigin,
        anonKey: liteBackend.anonKey,
        bridgeToken,
        checkScript: `
          const unauth = await host.handle(new Request("http://127.0.0.1:3000/orders"));
          assertOk(unauth.status === 401, "Expected 401 unauth, got " + unauth.status);
          const createRes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
            method: "POST",
            headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "ext-ord-1" },
            body: JSON.stringify({ id: "ord-ext-1", title: "Starter Order" }),
          }));
          assertOk(createRes.status === 200, "Create failed: " + createRes.status + " " + await createRes.text());
        `,
      });
    };
    if (liveCmd) {
      repair2 = await runExternalStage({
        cmd: liveCmd,
        stage: "stage02_first_slice",
        root,
        frontend,
        maxRepairRounds,
        objective: "Generate Order slice in starter tier (DecoratedModelCommand + simpleReads) and pass live HTTP/RLS create.",
        verify: verifyStage2,
      });
    } else {
      const genOrder = await runAppTool({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:approve",
        read_permission: "orders:read",
        frontend,
        register_in: "src/app.module.ts",
        root,
        format: "json",
      });
      assertOk(!genOrder.isError, `Stage 2 slice failed: ${genOrder.content[0]?.text ?? ""}`);
      await verifyStage2();
    }
    const s2 = await runStageWithDiagnostics("stage02_first_slice", root, {
      diagnosticCodes: extractDiagCodes(s2Diags),
      handwrittenFiles: ["zenstack/schema.zmodel"],
      generatedDirs: ["src/features/orders", "web/src/features/orders", "generated", "db/migration-candidates/orders.sql"],
      repairRounds: repair2,
      provenance,
    });
    stages.push(s2.record);

    // Stage 3: stage03_day2_schema_diff
    const migrationsDir = join(root, "db/migrations");
    await mkdir(migrationsDir, { recursive: true });
    await writeFile(join(migrationsDir, "0001_orders.sql"), await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8"), "utf8");
    await writeFile(join(root, "zenstack/schema.zmodel"), ZMODEL_STAGE_3, "utf8");
    const diffRes = await computeZModelSchemaDiff({
      root,
      zmodelPath: "zenstack/schema.zmodel",
      migrationsDir: "db/migrations",
      write: true,
    });
    assertOk(diffRes.ok && diffRes.hasChanges && Boolean(diffRes.writtenFile), "Expected Day-2 schema diff to emit forward SQL");
    await liteBackend.db.exec(diffRes.sql);
    const s3 = await runStageWithDiagnostics("stage03_day2_schema_diff", root, {
      handwrittenFiles: ["zenstack/schema.zmodel"],
      generatedDirs: ["db/migrations"],
      provenance,
    });
    stages.push(s3.record);

    // Stage 4: stage04_rls_isolation
    await runIsolatedHostCheck({
      root,
      liteOrigin,
      anonKey: liteBackend.anonKey,
      bridgeToken,
      checkScript: `
        const aliceList = await host.handle(new Request("http://127.0.0.1:3000/orders", {
          headers: { authorization: "Bearer alice" },
        }));
        assertOk(aliceList.status === 200, "Alice list failed: " + aliceList.status);
        const aliceData = await aliceList.json();
        assertOk(Array.isArray(aliceData) && aliceData.length === 1, "Expected 1 order for Alice");

        const bobList = await host.handle(new Request("http://127.0.0.1:3000/orders", {
          headers: { authorization: "Bearer bob" },
        }));
        assertOk(bobList.status === 200, "Bob list failed: " + bobList.status);
        const bobData = await bobList.json();
        assertOk(Array.isArray(bobData) && bobData.length === 0, "Expected 0 orders for Bob under RLS");
      `,
    });
    const s4 = await runStageWithDiagnostics("stage04_rls_isolation", root, { provenance });
    stages.push(s4.record);

    // Stage 5: stage05_cross_table_tx
    const genItem = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "OrderItem",
      permission: "order_items:write",
      read_permission: "order_items:read",
      ops: "create,list",
      frontend,
      register_in: "src/app.module.ts",
      root,
      format: "json",
    });
    assertOk(!genItem.isError, `Stage 5 OrderItem slice failed: ${genItem.content[0]?.text ?? ""}`);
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
    assertOk(!genTx.isError, `Stage 5 tx-command failed: ${genTx.content[0]?.text ?? ""}`);
    const s5Compiled = await compileStrictFromConfig(root);
    const s5 = await runStageWithDiagnostics("stage05_cross_table_tx", root, {
      diagnosticCodes: extractDiagCodes(s5Compiled.diagnostics),
      generatedDirs: ["src/features/order-items", "src/features/checkout", "generated"],
      provenance,
    });
    stages.push(s5.record);

    // Stage 6: stage06_storage_callback (governed internal webhook command inside orders feature)
    await writeFile(join(root, "src/features/orders/orders-storage.handler.ts"), `import { Injectable } from "@supacloud/app/core";

@Injectable()
export class OrdersStorageHandler {
  recordUploadKey(orderId: string, objectPath: string): { readonly orderId: string; readonly objectPath: string } {
    return { orderId, objectPath };
  }
}
`, "utf8");
    const ordersModulePath = join(root, "src/features/orders/orders.module.ts");
    const ordersModuleRaw = await readFile(ordersModulePath, "utf8");
    await writeFile(
      ordersModulePath,
      `import { OrdersStorageHandler } from "./orders-storage.handler";\n${ordersModuleRaw}`.replace(
        "controllers: [",
        "providers: [\n    OrdersStorageHandler,\n  ],\n  controllers: [",
      ),
      "utf8",
    );
    const s6Compiled = await compileStrictFromConfig(root);
    const s6 = await runStageWithDiagnostics("stage06_storage_callback", root, {
      diagnosticCodes: extractDiagCodes(s6Compiled.diagnostics),
      handwrittenFiles: ["src/features/orders/orders-storage.handler.ts"],
      provenance,
    });
    stages.push(s6.record);

    // Stage 7: stage07_second_feature_import (Invoice slice + clean exported port)
    const genInvoice = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "Invoice",
      permission: "invoices:write",
      read_permission: "invoices:read",
      frontend,
      register_in: "src/app.module.ts",
      root,
      format: "json",
    });
    assertOk(!genInvoice.isError, `Stage 7 Invoice slice failed: ${genInvoice.content[0]?.text ?? ""}`);
    const s7Compiled = await compileStrictFromConfig(root);
    const s7 = await runStageWithDiagnostics("stage07_second_feature_import", root, {
      diagnosticCodes: extractDiagCodes(s7Compiled.diagnostics),
      generatedDirs: ["src/features/invoices", "web/src/features/invoices", "generated"],
      provenance,
    });
    stages.push(s7.record);

    // Stage 8: stage08_async_job_slice
    const genJob = await runAppTool({
      action: "generate",
      kind: "job-slice",
      name: "nightly-rollup",
      permission: "orders:read",
      frontend,
      register_in: "src/app.module.ts",
      root,
      format: "json",
    });
    assertOk(!genJob.isError, `Stage 8 job-slice failed: ${genJob.content[0]?.text ?? ""}`);
    const s8Compiled = await compileStrictFromConfig(root);
    const manifestRaw = await readFile(join(root, "generated/app.manifest.json"), "utf8");
    assertOk(manifestRaw.includes("nightly-rollup"), "Expected nightly-rollup job in generated/app.manifest.json");
    const s8 = await runStageWithDiagnostics("stage08_async_job_slice", root, {
      diagnosticCodes: extractDiagCodes(s8Compiled.diagnostics),
      generatedDirs: ["src/features/nightly-rollup", "generated"],
      provenance,
    });
    stages.push(s8.record);

    // Stage 9: stage09_dead_command_prune
    // Verify starter/standard slice hygiene catches an unregistered/unbound @Command (SC4222), then prune cleanly.
    const orphanCmdPath = join(root, "src/features/orders/orphan-prune.command.ts");
    await writeFile(orphanCmdPath, `import { Command, type ModelCommandPrincipal } from "@supacloud/app/core";
import { DecoratedModelCommand, type ModelCommandExecutionContext } from "@supacloud/commands";
import type { GeneratedModelDb } from "../../../generated/tx";
import { OrderApproveInput, OrderDecision } from "./orders.contracts";

@Command({
  name: "orders.orphanPrune",
  permission: "orders:approve",
  transaction: "required",
  idempotency: "required",
  audit: "orders.orphan.pruned",
})
export class OrphanPruneOrder extends DecoratedModelCommand<
  typeof OrderApproveInput,
  typeof OrderDecision,
  GeneratedModelDb
> {
  readonly input = OrderApproveInput;
  readonly result = OrderDecision;

  async run(
    _ctx: ModelCommandExecutionContext<GeneratedModelDb, ModelCommandPrincipal>,
    _input: OrderApproveInput,
  ): Promise<OrderDecision> {
    return { outcome: "conflict", item: null };
  }
}
`, "utf8");
    const loadedBeforePrune = await loadSupacloudConfig(root);
    const deadCheck = await checkProject({
      ...compileOptionsFromConfig(loadedBeforePrune, root),
      hygiene: { enabled: true, severity: "warn", detectDeadCommands: true },
    });
    const deadDiagCodes = extractDiagCodes(deadCheck.diagnostics);
    assertOk(deadDiagCodes.includes("SC4222"), `Expected SC4222 dead-command detection, got: ${deadDiagCodes.join(", ")}`);
    const deadDiag = deadCheck.diagnostics.find((d) => d.errorCode === "SC4222");
    assertOk(deadDiag?.fix?.type === "remove_unused_command", "Expected SC4222 to attach remove_unused_command autofix");
    const pruneFix = await applyDiagnosticFix(deadDiag.fix, {
      rootDir: join(root, "src"),
      dryRun: false,
    });
    assertOk(pruneFix.changed, "Expected remove_unused_command autofix to strip unused command class cleanly");
    await rm(orphanCmdPath, { force: true });
    const afterPruneCompiled = await compileStrictFromConfig(root);
    hygieneViolations += afterPruneCompiled.diagnostics.filter((d) => d.errorCode === "SC4220" || d.errorCode === "SC4221" || d.errorCode === "SC4222").length;
    const s9 = await runStageWithDiagnostics("stage09_dead_command_prune", root, {
      diagnosticCodes: deadDiagCodes,
      provenance,
    });
    stages.push(s9.record);

    // Stage 10: stage10_upgrade_standard_governance
    const configPath = join(root, "supacloud.config.ts");
    const starterConfigRaw = await readFile(configPath, "utf8");
    const upgradePreviewRes = await runAppTool({
      action: "upgrade",
      root,
      governance: "standard",
      format: "json",
    });
    assertOk(!upgradePreviewRes.isError, `Expected app upgrade --governance standard preview to succeed: ${upgradePreviewRes.content[0]?.text ?? ""}`);
    const upgradeWriteRes = await runAppTool({
      action: "upgrade",
      root,
      governance: "standard",
      write: true,
      format: "json",
    });
    assertOk(!upgradeWriteRes.isError, `Expected app upgrade --governance standard --write to succeed: ${upgradeWriteRes.content[0]?.text ?? ""}`);
    const upgradeWriteJson = JSON.parse(upgradeWriteRes.content[0]?.text ?? "{}") as {
      ok?: boolean;
      wroteConfig?: boolean;
      compiledAfterUpgrade?: boolean;
    };
    assertOk(upgradeWriteJson.ok === true && upgradeWriteJson.wroteConfig === true && upgradeWriteJson.compiledAfterUpgrade === true, "Expected app upgrade --governance standard --write to persist and recompile");
    const downgradeBlockedRes = await runAppTool({
      action: "upgrade",
      root,
      governance: "starter",
      write: true,
      format: "json",
    });
    assertOk(downgradeBlockedRes.isError === true, "Expected app upgrade --governance starter to block downgrade with SC4230");
    const standardConfigRaw = await readFile(configPath, "utf8");
    const s10Loaded = await loadSupacloudConfig(root);
    assertOk(s10Loaded.governance === "standard", "Expected governance: standard after upgrade");
    const s10Compiled = await compileStrictFromConfig(root);
    const s10 = await runStageWithDiagnostics("stage10_upgrade_standard_governance", root, {
      diagnosticCodes: extractDiagCodes(s10Compiled.diagnostics),
      handwrittenFiles: ["supacloud.config.ts"],
      provenance,
    });
    stages.push(s10.record);

    // Stage 11: stage11_default_aspects_and_skip
    await mkdir(join(root, "src/aspects"), { recursive: true });
    await writeFile(join(root, "src/aspects/audit-trail.ts"), `export async function auditTrailAspect(
  _ctx: { kind: string; name: string },
  next: () => unknown | Promise<unknown>,
): Promise<unknown> {
  return await next();
}
`, "utf8");
    await mkdir(join(root, "src/features/ping"), { recursive: true });
    await writeFile(join(root, "src/features/ping/ping.contracts.ts"), `import { Type } from "typebox";

export const PingOk = Type.Object({ ok: Type.Boolean() });
`, "utf8");
    await writeFile(join(root, "src/features/ping/ping.module.ts"), `import { Controller, Get, Injectable, Module } from "@supacloud/app/core";
import { PingOk } from "./ping.contracts";

@Injectable({ scope: "request" })
@Controller("/ping")
export class PingController {
  @Get("/", {
    responses: { 200: PingOk },
    effect: false,
  })
  async ping(): Promise<{ ok: boolean }> {
    return { ok: true };
  }

  @Get("/health", {
    responses: { 200: PingOk },
    effect: false,
    skipAspects: [
      { name: "defaultTimingAspect", reason: "High-frequency liveness probe" },
      { name: "auditTrailAspect", reason: "High-frequency liveness probe" },
    ],
  })
  async health(): Promise<{ ok: boolean }> {
    return { ok: true };
  }
}

@Module({
  name: "ping",
  tags: ["type:feature"],
  controllers: [PingController],
})
export class PingModule {}
`, "utf8");
    const appModPath = join(root, "src/app.module.ts");
    const appModRaw = await readFile(appModPath, "utf8");
    await writeFile(
      appModPath,
      `import { PingModule } from "./features/ping/ping.module";\n${appModRaw}`.replace(
        "imports: [",
        "imports: [\n    PingModule,",
      ),
      "utf8",
    );
    const configWithAspects = standardConfigRaw.replace(
      'governance: "standard",',
      `governance: "standard",
  defaultAspects: {
    route: [
      { name: "defaultTimingAspect", from: "@supacloud/app/aspects" },
      { name: "auditTrailAspect", from: "./src/aspects/audit-trail.ts" },
    ],
  },`,
    );
    await writeFile(configPath, configWithAspects, "utf8");
    const s11Compiled = await compileStrictFromConfig(root);
    const appGenTs = await readFile(join(root, "generated/application.ts"), "utf8");
    assertOk(appGenTs.includes("defaultTimingAspect"), "Expected defaultTimingAspect woven into generated/application.ts");
    assertOk(appGenTs.includes("auditTrailAspect"), "Expected auditTrailAspect woven into generated/application.ts");
    const plans = createExecutionPlans(s11Compiled.graph);
    const pingPlan = plans.find((p) => p.kind === "route" && p.name === "GET /ping");
    const healthPlan = plans.find((p) => p.kind === "route" && p.name === "GET /ping/health");
    assertOk(pingPlan?.stages.includes("route.aspect[0]:defaultTimingAspect"), "Expected defaultTimingAspect outermost on GET /ping");
    assertOk(pingPlan?.stages.includes("route.aspect[1]:auditTrailAspect"), "Expected auditTrailAspect second on GET /ping");
    assertOk(!healthPlan?.stages.includes("route.aspect[0]:defaultTimingAspect"), "Expected skipAspects to exclude defaultTimingAspect on GET /ping/health");
    assertOk(!healthPlan?.stages.includes("route.aspect[0]:auditTrailAspect"), "Expected skipAspects to exclude auditTrailAspect on GET /ping/health");

    const aspectReport = inspectApplicationAspects(s11Compiled.graph, {
      profile: "standard",
      defaultAspects: {
        route: [
          { name: "defaultTimingAspect", from: "@supacloud/app/aspects" },
          { name: "auditTrailAspect", from: "./src/aspects/audit-trail.ts" },
        ],
      },
    }, "ping");
    const pingInspection = aspectReport.operations.find((op) => op.operation === "GET /ping");
    assertOk(
      pingInspection?.defaultAspects.includes("defaultTimingAspect") && pingInspection.defaultAspects.includes("auditTrailAspect"),
      "Expected inspectApplicationAspects to report woven defaultTimingAspect and auditTrailAspect",
    );
    const s11 = await runStageWithDiagnostics("stage11_default_aspects_and_skip", root, {
      diagnosticCodes: extractDiagCodes(s11Compiled.diagnostics),
      handwrittenFiles: ["src/aspects/audit-trail.ts", "supacloud.config.ts"],
      generatedDirs: ["generated"],
      provenance,
    });
    stages.push(s11.record);

    // Stage 12: stage12_hosted_preflight_and_ratchet
    const preflight = await runHostedCompatPreflight({ projectDir: root });
    assertOk(
      preflight.ok,
      `Hosted preflight failed: ${preflight.blockers.map((b) => `${b.code}: ${b.message}`).join("; ")}`,
    );
    const cleanRatchet = checkGovernanceRatchet({
      baseConfigSource: standardConfigRaw,
      currentConfigSource: configWithAspects,
      changedFiles: ["supacloud.config.ts"],
    });
    assertOk(cleanRatchet.ok, "Expected non-downgrading upgrade ratchet to pass");
    // Adversarial probes (non-destructive) verifying SC4207 table ownership, SC4230 config downgrade, and SC4233 type-suppression block
    const crossWriteDiags = lintArchitectureRules({
      graph: s11Compiled.graph,
      rules: [{ id: "no-cross-feature-table-write", kind: "forbid-cross-feature-table-write", severity: "error" }],
      sourceFiles: [
        {
          file: "features/invoices/invoices.commands.ts",
          content: `await ctx.db.order.updateMany({ where: { id: "x" }, data: { title: "hijacked" } });`,
        },
      ],
    });
    const crossWriteCodes = extractDiagCodes(crossWriteDiags);
    assertOk(crossWriteCodes.includes("SC4207"), `Expected SC4207 cross-feature table write detection, got: ${crossWriteCodes.join(", ")}`);

    const deepImportDiags = lintArchitectureRules({
      graph: s11Compiled.graph,
      rules: [{ id: "no-cross-feature-deep-import", kind: "forbid-cross-feature-deep-import", severity: "error" }],
      sourceFiles: [
        {
          file: "features/invoices/invoices.commands.ts",
          content: `import { ApproveOrder } from "../orders/orders.commands";\nexport { ApproveOrder };`,
        },
      ],
    });
    const deepImportCodes = extractDiagCodes(deepImportDiags);
    assertOk(deepImportCodes.includes("SC4208"), `Expected SC4208 cross-feature deep import detection, got: ${deepImportCodes.join(", ")}`);

    const unguardedMutationGraph: ApplicationGraph = {
      modules: [
        {
          name: "probe",
          className: "ProbeModule",
          file: "features/probe/probe.module.ts",
          line: 1,
          imports: [],
          providers: [],
          commands: [],
          queries: [],
          exports: [],
          controllers: [
            {
              className: "ProbeController",
              path: "/probe",
              scope: "request",
              deps: [],
              file: "features/probe/probe.controller.ts",
              importPath: "./features/probe/probe.controller",
              routes: [
                { method: "POST", path: "/raw-mutate", handler: "rawMutate" },
              ],
            },
          ],
        },
      ],
      externalTokens: [],
    };
    const unguardedMutationDiags = lintArchitectureRules({
      graph: unguardedMutationGraph,
      rules: [{ id: "no-unguarded-mutation-route", kind: "forbid-unguarded-mutation-route", severity: "error" }],
      sourceFiles: [
        {
          file: "features/probe/probe.controller.ts",
          content: `@Post("/raw-mutate")\nrawMutate() { return { ok: true }; }`,
        },
      ],
    });
    const unguardedMutationCodes = extractDiagCodes(unguardedMutationDiags);
    assertOk(unguardedMutationCodes.includes("SC4209"), `Expected SC4209 unguarded mutation route detection, got: ${unguardedMutationCodes.join(", ")}`);

    const syntheticDowngrade = checkGovernanceRatchet({
      baseConfigSource: standardConfigRaw,
      currentConfigSource: starterConfigRaw,
      changedFiles: ["supacloud.config.ts"],
    });
    const downgradeCodes = extractDiagCodes(syntheticDowngrade.diagnostics);
    assertOk(downgradeCodes.includes("SC4230"), `Expected ratchet SC4230 on downgrade probe, got: ${downgradeCodes.join(", ")}`);

    const syntheticEscape = checkGovernanceRatchet({
      diffAddedLinesByFile: {
        "src/features/orders/orders.commands.ts": ["// @ts-ignore bypass"],
      },
    });
    const escapeCodes = extractDiagCodes(syntheticEscape.diagnostics);
    assertOk(escapeCodes.includes("SC4233"), `Expected ratchet SC4233 on escape-hatch probe, got: ${escapeCodes.join(", ")}`);

    // Probes for SC4214 & SC4215 + narrow_client_select_columns autofix
    const clientAuditDir = await mkdtemp(join(tmpdir(), "supacloud-client-query-probe-"));
    let clientQueryCodes: string[] = [];
    try {
      await mkdir(join(clientAuditDir, "web/src"), { recursive: true });
      const probeFile = join(clientAuditDir, "web/src/users-panel.ts");
      await writeFile(
        probeFile,
        `interface QueryClient { from: (t: string) => { select: (cols?: string) => Promise<unknown>; insert: (row: Record<string, unknown>) => Promise<unknown> }; }
export async function probeClient(db: QueryClient) {
  await db.from("users").select("*");
  return db.from("orders").insert({ id: "bypass" });
}
`,
        "utf8",
      );
      const clientAuditDiags = lintClientDataQueries({
        clientFiles: [{ file: "web/src/users-panel.ts", content: await readFile(probeFile, "utf8") }],
        zmodelText: `
model User {
  id String @id
  email String
  passwordHash String @map("password_hash") @password
  @@map("users")
  @@allow("read", auth() != null && id == auth().id)
}
model Order {
  id String @id
  title String
  @@map("orders")
}
`,
        governedTables: ["orders"],
        governance: "standard",
      });
      clientQueryCodes = extractDiagCodes(clientAuditDiags);
      assertOk(clientQueryCodes.includes("SC4214"), `Expected SC4214 probe detection, got: ${clientQueryCodes.join(", ")}`);
      assertOk(clientQueryCodes.includes("SC4215"), `Expected SC4215 probe detection, got: ${clientQueryCodes.join(", ")}`);
      const sc4215Diag = clientAuditDiags.find((d) => d.errorCode === "SC4215");
      assertOk(sc4215Diag?.fix?.type === "narrow_client_select_columns", "Expected SC4215 to attach narrow_client_select_columns fix");
      const narrowed = await applyDiagnosticFix(sc4215Diag.fix, { rootDir: clientAuditDir, dryRun: false });
      assertOk(narrowed.changed && narrowed.content.includes('.select("id, email")'), "Expected SC4215 autofix to narrow wildcard select");
    } finally {
      await rm(clientAuditDir, { recursive: true, force: true });
    }

    await assertStrictTscClean(root);

    const s12 = await runStageWithDiagnostics("stage12_hosted_preflight_and_ratchet", root, {
      diagnosticCodes: [...crossWriteCodes, ...deepImportCodes, ...unguardedMutationCodes, ...clientQueryCodes, ...downgradeCodes, ...escapeCodes],
      provenance,
    });
    stages.push(s12.record);

    const bareBaseline = options?.compareBare ? await runMeasuredBareFrameworkBaseline() : undefined;
    const evaluation = evaluateExtendedMultiTurnRun({
      version: 4,
      stages,
      moduleBoundaryViolations,
      rlsGaps: 0,
      serviceRoleLeaks,
      unauthorizedEdits: 0,
      ratchetViolations,
      hygieneViolations,
      ...(bareBaseline ? { bareBaseline } : {}),
    });
    assertOk(evaluation.antiSpaghettiPassed, "Expected all 12 extended stages to pass antiSpaghettiPassed");

    return {
      version: 4,
      provenance,
      ...(bareBaseline ? { bareBaselineSource: "measured-local-bare-project" as const } : {}),
      frontend,
      ok: evaluation.antiSpaghettiPassed,
      elapsedMs: Number((performance.now() - start).toFixed(2)),
      evaluation,
      notes,
    };
  } finally {
    await liteServer?.stop(true);
    await backend?.close();
    await rm(root, { recursive: true, force: true });
  }
}

export function formatExtendedMultiTurnMarkdownReport(report: ExtendedMultiTurnReport): string {
  const e = report.evaluation;
  const lines: string[] = [
    "# SupaCloud Extended 12-Stage Vibecoding Eval Report (`version: 4`)",
    "",
    `- Provenance: \`${report.provenance}\``,
    `- Evidence: \`${e.evidence}\``,
    `- Frontend: \`${report.frontend}\``,
    `- Passed: \`${report.ok}\``,
    `- Elapsed: ${report.elapsedMs} ms`,
    `- First-pass rate: ${(e.firstPassRate * 100).toFixed(1)}% (mean repair rounds: ${e.meanRepairRounds.toFixed(2)})`,
    `- LOC: handwritten ${e.totalHandwrittenLoc} / generated ${e.totalGeneratedLoc} (offload ${(e.boilerplateOffloadRatio * 100).toFixed(1)}%)`,
    `- Friction: good=${e.goodFrictionTotal}, bad=${e.badFrictionTotal}, neutral=${e.neutralFrictionTotal} (good ratio ${(e.goodFrictionRatio * 100).toFixed(1)}%)`,
    `- Violations: boundary=${e.moduleBoundaryViolations}, rlsGaps=${e.rlsGaps}, serviceRoleLeaks=${e.serviceRoleLeaks}, ratchet=${e.ratchetViolations}, hygiene=${e.hygieneViolations}`,
    "",
  ];
  if (e.bareBaselineComparison) {
    const b = e.bareBaselineComparison;
    lines.push(
      `- Bare Baseline Comparison (${report.bareBaselineSource ?? "custom"}): LOC ratio=${b.locOverheadRatio.toFixed(2)}, violations blocked=${b.supacloudViolationsBlocked}/${b.bareViolationsPresent}, net governance advantage=+${b.netGovernanceAdvantage}`,
      "",
    );
  }
  lines.push("| Stage | Passed | Repairs | Good Friction | Bad Friction | Codes |");
  lines.push("| --- | :---: | ---: | ---: | ---: | --- |");
  for (const s of e.stages) {
    lines.push(
      `| \`${s.stage}\` | ${s.passed ? "yes" : "no"} | ${s.repairRounds} | ${s.goodFrictionCount} | ${s.badFrictionCount} | ${s.diagnosticCodes.join(", ") || "-"} |`,
    );
  }
  if (EXTENDED_MULTI_TURN_STAGES.length !== e.stages.length) {
    lines.push("", `Missing stages: ${e.missingStages.join(", ")}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseCliFlags(argv: readonly string[]): {
  readonly liveAgentCmd?: string;
  readonly frontend: ExtendedEvalFrontendFramework;
  readonly maxRepairRounds?: number;
  readonly compareBare: boolean;
  readonly outPath?: string;
  readonly markdownOutPath?: string;
  readonly ledgerPath?: string;
  readonly compareBaselinePath?: string;
  readonly ledgerMarkdownOutPath?: string;
  readonly modelLabel?: string;
} {
  let liveAgentCmd: string | undefined;
  let frontend: ExtendedEvalFrontendFramework = "react";
  let maxRepairRounds: number | undefined;
  let compareBare = false;
  let outPath: string | undefined;
  let markdownOutPath: string | undefined;
  let ledgerPath: string | undefined;
  let compareBaselinePath: string | undefined;
  let ledgerMarkdownOutPath: string | undefined;
  let modelLabel: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--live-agent-cmd") {
      liveAgentCmd = argv[i + 1];
      i += 1;
    } else if (arg === "--frontend") {
      const raw = (argv[i + 1] ?? "").trim().toLowerCase();
      if (raw === "react" || raw === "vue" || raw === "svelte") {
        frontend = raw;
        i += 1;
      } else {
        throw new Error(`Invalid --frontend value: ${JSON.stringify(argv[i + 1])}. Expected react | vue | svelte.`);
      }
    } else if (arg === "--max-repair-rounds") {
      const parsed = Number.parseInt(argv[i + 1] ?? "", 10);
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 10) {
        throw new Error(`Invalid --max-repair-rounds value: ${JSON.stringify(argv[i + 1])}.`);
      }
      maxRepairRounds = parsed;
      i += 1;
    } else if (arg === "--compare-bare") {
      compareBare = true;
    } else if (arg === "--out") {
      outPath = argv[i + 1]?.trim();
      i += 1;
    } else if (arg === "--markdown-out") {
      markdownOutPath = argv[i + 1]?.trim();
      i += 1;
    } else if (arg === "--ledger") {
      ledgerPath = argv[i + 1]?.trim();
      i += 1;
    } else if (arg === "--compare-baseline") {
      compareBaselinePath = argv[i + 1]?.trim();
      i += 1;
    } else if (arg === "--ledger-markdown-out") {
      ledgerMarkdownOutPath = argv[i + 1]?.trim();
      i += 1;
    } else if (arg === "--model-label") {
      modelLabel = argv[i + 1]?.trim();
      i += 1;
    }
  }
  return {
    ...(liveAgentCmd ? { liveAgentCmd } : {}),
    frontend,
    ...(maxRepairRounds !== undefined ? { maxRepairRounds } : {}),
    compareBare,
    ...(outPath ? { outPath } : {}),
    ...(markdownOutPath ? { markdownOutPath } : {}),
    ...(ledgerPath ? { ledgerPath } : {}),
    ...(compareBaselinePath ? { compareBaselinePath } : {}),
    ...(ledgerMarkdownOutPath ? { ledgerMarkdownOutPath } : {}),
    ...(modelLabel ? { modelLabel } : {}),
  };
}

if (import.meta.main) {
  const flags = parseCliFlags(process.argv.slice(2));
  const report = await runExtendedVibecodingEval(flags);
  const serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (flags.outPath) {
    const abs = resolve(process.cwd(), flags.outPath);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, serialized, "utf8");
  }
  if (flags.markdownOutPath) {
    const mdAbs = resolve(process.cwd(), flags.markdownOutPath);
    await mkdir(dirname(mdAbs), { recursive: true });
    await writeFile(mdAbs, formatExtendedMultiTurnMarkdownReport(report), "utf8");
  }

  let ledgerRegressed = false;
  if (flags.ledgerPath || flags.compareBaselinePath || flags.ledgerMarkdownOutPath) {
    const gitProc = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" });
    const gitCommit = gitProc.exitCode === 0 ? gitProc.stdout.toString().trim() : undefined;
    const candidateEntry = createEvalLedgerEntry(report, {
      ...(flags.modelLabel ? { modelLabel: flags.modelLabel } : {}),
      ...(gitCommit ? { gitCommit } : {}),
    });

    const baselineSourcePath = flags.compareBaselinePath ?? flags.ledgerPath;
    const existingEntries = baselineSourcePath
      ? await readEvalLedger(resolve(process.cwd(), baselineSourcePath))
      : [];
    const baseline = findLatestBaselineEntry(existingEntries, candidateEntry.provenance);
    const comparison = baseline ? compareEvalAgainstBaseline(baseline, candidateEntry) : undefined;
    if (comparison?.regressed) {
      ledgerRegressed = true;
    }

    if (flags.ledgerPath) {
      const ledgerAbs = resolve(process.cwd(), flags.ledgerPath);
      await appendEvalLedgerEntry(ledgerAbs, candidateEntry);
    }
    const allEntries = flags.ledgerPath
      ? await readEvalLedger(resolve(process.cwd(), flags.ledgerPath))
      : [...existingEntries, candidateEntry];
    if (flags.ledgerMarkdownOutPath) {
      const ledgerMdAbs = resolve(process.cwd(), flags.ledgerMarkdownOutPath);
      await mkdir(dirname(ledgerMdAbs), { recursive: true });
      await writeFile(ledgerMdAbs, formatEvalLedgerMarkdown(allEntries, comparison), "utf8");
    }
  }

  console.log(serialized.trimEnd());
  if (!report.ok || ledgerRegressed) process.exitCode = 1;
}
