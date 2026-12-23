import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "../packages/compiler/src/typescript";
import { QueryClient } from "../packages/query/node_modules/@tanstack/query-core";
import {
  createPgliteEvalBackend as createBackend,
  type PgliteEvalBackend as LiteBackend,
} from "./lib/pglite-eval-backend";
import {
  createLiteDevHost,
  type CompiledModule,
  type ModelHostContextBinding,
  type ModelHostPrincipal,
} from "../packages/host/src/index";
import {
  createProcedureMutationController,
  createProcedureQuerySubscription,
  createQueryAdapter,
} from "../packages/query/src/index";
import { compileProject } from "../packages/compiler/src/index";
import { initializeAppProject } from "../packages/cli/src/shared/tools/app-starter";
import { runAppTool } from "../packages/cli/src/shared/tools/app-tools";
import { buildSliceScaffold } from "../packages/cli/src/shared/tools/app-slice";
import { computeZModelSchemaDiff } from "../packages/cli/src/shared/tools/app-schema-diff";
import { runHostedCompatPreflight } from "../packages/cli/src/shared/tools/hosted-compat-preflight";
import { createLocalMcpHandler } from "../packages/cli/src/shared/tools/mcp-stdio-server";
import {
  analyzeVibecodingProject,
  applyVibecodingFix,
} from "../packages/cli/src/shared/tools/vibecoding-diagnostics";

const REPO_ROOT = resolve(import.meta.dir, "..");

const ORDER_ZMODEL_V1 = `datasource db {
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
}
`;

const ORDER_ZMODEL_V2 = `datasource db {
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
  priority Int?
  state OrderState @default(draft)
  version Int @default(1)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
  @@allow("delete", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}
`;

export interface E2eBenchmarkScenarioResult {
  readonly name: string;
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly details: Record<string, unknown>;
}

export interface E2eBenchmarkReport {
  readonly version: 1;
  readonly ok: boolean;
  readonly totalElapsedMs: number;
  readonly scenarios: readonly E2eBenchmarkScenarioResult[];
}

async function linkWorkspaceDependencies(root: string): Promise<void> {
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

function assertOk(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function runScenarioSliceRealPgliteAndDay2(): Promise<readonly E2eBenchmarkScenarioResult[]> {
  const root = await mkdtemp(join(tmpdir(), "supacloud-e2e-slice-"));
  let backend: LiteBackend | undefined;
  let host: ReturnType<typeof createLiteDevHost> | undefined;

  try {
    // Scenario 1: minimal init -> ZModel -> slice generate -> compile -> real Lite PGlite + Model Bridge -> HTTP CRUD/replay/RLS/ledger
    const s1Start = performance.now();
    await initializeAppProject({ root, name: "e2e-orders", template: "minimal", frontend: "react" });
    await linkWorkspaceDependencies(root);
    await writeFile(join(root, "zenstack/schema.zmodel"), ORDER_ZMODEL_V1, "utf8");

    const genRes = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "Order",
      permission: "orders:approve",
      read_permission: "orders:read",
      root,
      format: "json",
    });
    assertOk(!genRes.isError, `Slice generate failed: ${genRes.content[0]?.text ?? ""}`);

    const compileRes = await runAppTool({ action: "compile", root, format: "json" });
    assertOk(!compileRes.isError, `Compile failed: ${compileRes.content[0]?.text ?? ""}`);

    const bridgeToken = "e2e-bench-bridge-secret-token";
    backend = await createBackend({
      host: "127.0.0.1",
      modelBridgeToken: bridgeToken,
      log: () => {},
    });

    const candidateSql = await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8");
    await backend.db.exec(candidateSql);

    const appGenMod = (await import(pathToFileURL(join(root, "generated/application.ts")).href)) as {
      createCompiledModules: () => CompiledModule[];
    };
    const slicesGenMod = (await import(pathToFileURL(join(root, "generated/slices.ts")).href)) as {
      createGeneratedSliceDeps: (
        bind: (context: unknown) => Promise<ModelHostContextBinding<ModelHostPrincipal>>,
      ) => Record<string, unknown>;
    };

    const liteBackend = backend;
    const actors: Record<string, ModelHostPrincipal> = {
      alice: { id: "user-alice", tenantId: "tenant-a", permissions: ["orders:read", "orders:approve"] },
      bob: { id: "user-bob", tenantId: "tenant-b", permissions: ["orders:read", "orders:approve"] },
    };

    const execErrors: string[] = [];
    host = createLiteDevHost({
      name: "e2e-orders",
      modules: appGenMod.createCompiledModules(),
      liteUrl: "http://127.0.0.1:54321",
      anonKey: "e2e-anon-key-1234",
      bridgeToken,
      fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        return liteBackend.fetch(req);
      }) as typeof fetch,
      verifyUser: async (req) => {
        const auth = req.headers.get("authorization") ?? "";
        const key = auth.replace(/^Bearer\s+/i, "").trim();
        return actors[key] ?? null;
      },
      onExecution: (event) => {
        if (event.outcome === "failure" && event.error !== undefined) {
          execErrors.push(
            `${event.kind}:${event.operation}:${event.stage}: ${event.error instanceof Error ? event.error.stack ?? event.error.message : String(event.error)}`,
          );
        }
      },
      createSliceDeps: slicesGenMod.createGeneratedSliceDeps,
    });

    // Unauthorized request must fail closed with 401
    const unauthRes = await host.handle(new Request("http://127.0.0.1:3000/orders"));
    assertOk(unauthRes.status === 401, `Expected 401 for unauthenticated request, got ${unauthRes.status}`);

    // Create as tenant-a (alice)
    const createRes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
      method: "POST",
      headers: {
        authorization: "Bearer alice",
        "content-type": "application/json",
        "idempotency-key": "e2e-create-1",
      },
      body: JSON.stringify({ id: "ord-1", title: "Launch checklist" }),
    }));
    assertOk(
      createRes.status === 200,
      `Create failed with ${createRes.status}: ${await createRes.clone().text()} | execErrors=${execErrors.join("; ")}`,
    );
    const createBody = (await createRes.json()) as { status: string; result: { outcome: string; item: { id: string; state: string; version: number } } };
    assertOk(createBody.status === "confirmed" && createBody.result.outcome === "applied", "Create must return confirmed/applied");

    // Idempotent replay with same key returns identical receipt
    const replayRes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
      method: "POST",
      headers: {
        authorization: "Bearer alice",
        "content-type": "application/json",
        "idempotency-key": "e2e-create-1",
      },
      body: JSON.stringify({ id: "ord-1", title: "Launch checklist" }),
    }));
    assertOk(replayRes.status === 200, "Replay must return 200");
    const replayBody = await replayRes.json();
    assertOk(JSON.stringify(replayBody) === JSON.stringify(createBody), "Idempotent replay must return identical receipt");

    // Tenant A lists 1 row; Tenant B lists 0 rows (PostgreSQL RLS isolation)
    const listARes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
      headers: { authorization: "Bearer alice" },
    }));
    const listABody = (await listARes.json()) as Array<{ id: string }>;
    assertOk(listABody.length === 1 && listABody[0]?.id === "ord-1", "Tenant A must see ord-1");

    const listBRes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
      headers: { authorization: "Bearer bob" },
    }));
    const listBBody = (await listBRes.json()) as Array<{ id: string }>;
    assertOk(listBBody.length === 0, "Tenant B must not see Tenant A rows under RLS");

    // Approve ord-1 (version 1 -> 2, state draft -> approved)
    const approveRes = await host.handle(new Request("http://127.0.0.1:3000/orders/ord-1/approve", {
      method: "POST",
      headers: {
        authorization: "Bearer alice",
        "content-type": "application/json",
        "idempotency-key": "e2e-approve-1",
      },
      body: JSON.stringify({ expectedVersion: 1 }),
    }));
    assertOk(approveRes.status === 200, `Approve failed: ${approveRes.status}`);
    const approveBody = (await approveRes.json()) as { status: string; result: { outcome: string; item: { state: string; version: number } } };
    assertOk(
      approveBody.status === "confirmed"
      && approveBody.result.outcome === "applied"
      && approveBody.result.item.state === "approved"
      && approveBody.result.item.version === 2,
      "Approve must advance state to approved and version to 2",
    );

    // Stale expectedVersion -> durable conflict
    const conflictRes = await host.handle(new Request("http://127.0.0.1:3000/orders/ord-1/approve", {
      method: "POST",
      headers: {
        authorization: "Bearer alice",
        "content-type": "application/json",
        "idempotency-key": "e2e-approve-stale",
      },
      body: JSON.stringify({ expectedVersion: 1 }),
    }));
    assertOk(conflictRes.status === 200, "Stale version must return durable conflict receipt");
    const conflictBody = (await conflictRes.json()) as { result: { outcome: string } };
    assertOk(conflictBody.result.outcome === "conflict", "Stale version must record conflict outcome");

    // Verify supacloud_commands durable ledger tables in PGlite
    const receipts = await backend.db.query<{ operation_key: string }>(
      `SELECT operation_key FROM supacloud_commands.execution_receipts ORDER BY operation_key`,
    );
    const audits = await backend.db.query<{ operation_key: string }>(
      `SELECT operation_key FROM supacloud_commands.execution_audit ORDER BY operation_key`,
    );
    assertOk(receipts.rows.length === 3, `Expected 3 execution_receipts, got ${receipts.rows.length}`);
    assertOk(audits.rows.length === 3, `Expected 3 execution_audit rows, got ${audits.rows.length}`);

    const scenario1: E2eBenchmarkScenarioResult = {
      name: "slice_real_pglite_http_rls_ledger",
      ok: true,
      elapsedMs: Math.round(performance.now() - s1Start),
      details: {
        receipts: receipts.rows.length,
        audits: audits.rows.length,
        tenantARows: listABody.length,
        tenantBRows: listBBody.length,
      },
    };

    // Scenario 2: Day-2 ZModel evolution -> app schema-diff -> live PGlite
    const s2Start = performance.now();
    await writeFile(join(root, "supabase/migrations/20261208000001_orders_init.sql"), candidateSql, "utf8");
    await writeFile(join(root, "zenstack/schema.zmodel"), ORDER_ZMODEL_V2, "utf8");
    const diff = await computeZModelSchemaDiff({
      root,
      write: true,
      outFile: "supabase/migrations/20261208000002_orders_priority.sql",
    });
    assertOk(diff.hasChanges && diff.addedColumns.includes("public.orders.priority"), "schema-diff must detect priority column");
    await backend.db.exec(diff.sql);
    const cols = await backend.db.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'orders'`,
    );
    assertOk(cols.rows.some((c) => c.column_name === "priority"), "PGlite orders table must include priority column");

    const scenario2: E2eBenchmarkScenarioResult = {
      name: "day2_zmodel_schema_diff_pglite",
      ok: true,
      elapsedMs: Math.round(performance.now() - s2Start),
      details: {
        addedColumns: diff.addedColumns,
        addedPolicies: diff.addedPolicies,
      },
    };

    return [scenario1, scenario2];
  } finally {
    await host?.destroy().catch(() => {});
    await backend?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

async function runScenarioStrictTsAutofix(): Promise<E2eBenchmarkScenarioResult> {
  const start = performance.now();
  const root = await mkdtemp(join(tmpdir(), "supacloud-e2e-fix-"));
  try {
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(
      join(root, "src/feature-flag.ts"),
      `export const demoFlag = process.env.DEMO_BENCH_FLAG ?? "off";\n`,
      "utf8",
    );

    const before = await analyzeVibecodingProject(root);
    const repair = before.repairs.find((r) => r.code === "VIBECODING_ENV_INDEX_ACCESS");
    assertOk(repair, "analyzeVibecodingProject must detect VIBECODING_ENV_INDEX_ACCESS");

    const applied = await applyVibecodingFix(repair.fix, { rootDir: root, dryRun: false });
    assertOk(applied.changed, "applyVibecodingFix must rewrite file");
    assertOk(applied.content.includes('process.env["DEMO_BENCH_FLAG"]'), "Rewritten file must use bracket access");

    const after = await analyzeVibecodingProject(root);
    assertOk(
      !after.diagnostics.some((d) => d.code === "VIBECODING_ENV_INDEX_ACCESS"),
      "VIBECODING_ENV_INDEX_ACCESS must be cleared after fix",
    );

    return {
      name: "strict_ts_env_autofix",
      ok: true,
      elapsedMs: Math.round(performance.now() - start),
      details: { fixedFile: "src/feature-flag.ts" },
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function runScenarioMultiFrameworkAndQuery(): Promise<E2eBenchmarkScenarioResult> {
  const start = performance.now();
  const root = await mkdtemp(join(tmpdir(), "supacloud-e2e-fw-"));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  try {
    const generatedPanels: Record<string, string> = {};
    for (const fw of ["react", "vue", "svelte"] as const) {
      const subRoot = join(root, fw);
      await initializeAppProject({ root: subRoot, name: `fw-${fw}`, template: "minimal", frontend: fw });
      await writeFile(join(subRoot, "zenstack/schema.zmodel"), ORDER_ZMODEL_V1, "utf8");
      const slice = await buildSliceScaffold({
        root: subRoot,
        model: "Order",
        permission: "orders:approve",
      });
      assertOk(slice.frontendPanelPath, `Expected frontendPanelPath for ${fw}`);
      const panel = slice.files.find((f) => f.path === slice.frontendPanelPath);
      assertOk(panel && panel.content.includes("createProcedureQuerySubscription"), `${fw} panel must use createProcedureQuerySubscription`);
      assertOk(!panel.content.toLowerCase().includes("service_role"), `${fw} panel must never leak service_role`);
      generatedPanels[fw] = slice.frontendPanelPath;
    }

    // Live reactive @supacloud/query cycle (query -> mutation -> cache invalidation -> subscriber update)
    const items: Array<{ id: string; title: string }> = [{ id: "1", title: "Initial" }];
    const listQuery = Object.assign(
      async () => [...items],
      {
        __supacloudInput: undefined as Record<string, never> | undefined,
        __supacloudProcedure: {
          key: "Orders.list",
          kind: "query" as const,
          method: "GET",
          path: "/orders",
          idempotency: "none" as const,
          tags: ["orders:list"] as const,
        },
      },
    );
    const createMutate = Object.assign(
      async (input: { body: { id: string; title: string } }) => {
        const next = { id: input.body.id, title: input.body.title };
        items.push(next);
        return next;
      },
      {
        __supacloudInput: undefined as { body: { id: string; title: string } } | undefined,
        __supacloudProcedure: {
          key: "Orders.create",
          kind: "mutation" as const,
          method: "POST",
          path: "/orders",
          idempotency: "required" as const,
          invalidateTags: ["orders:list"] as const,
        },
      },
    );
    const proc = createQueryAdapter(
      {
        orders: {
          list: { query: listQuery },
          create: { mutate: createMutate },
        },
      },
      { keyPrefix: ["tenant-a", "alice"] },
    );

    const sub = createProcedureQuerySubscription(queryClient, proc.orders.list.queryOptions({}));
    const snapshots: number[] = [];
    const unsub = sub.subscribe((snap) => {
      if (Array.isArray(snap.data)) snapshots.push(snap.data.length);
    });

    const waitForCount = async (expected: number) => {
      for (let i = 0; i < 40; i += 1) {
        const cur = sub.getSnapshot().data;
        if (Array.isArray(cur) && cur.length === expected) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for subscription count ${expected}`);
    };

    await waitForCount(1);
    const mut = createProcedureMutationController(
      queryClient,
      proc.orders.create.mutationOptions({ queryClient }),
    );
    await mut.mutateAsync({
      input: { body: { id: "2", title: "Reactive Added" } },
      execution: { idempotencyKey: "mut-e2e-1" },
    });
    await waitForCount(2);

    mut.destroy();
    unsub();
    sub.destroy();

    return {
      name: "multi_framework_panels_and_query_reactivity",
      ok: true,
      elapsedMs: Math.round(performance.now() - start),
      details: {
        panels: generatedPanels,
        observedCounts: snapshots,
      },
    };
  } finally {
    queryClient.clear();
    await rm(root, { recursive: true, force: true });
  }
}

async function runScenarioFullCrudRegistryAndProcedureClient(): Promise<E2eBenchmarkScenarioResult> {
  const start = performance.now();
  const root = await mkdtemp(join(tmpdir(), "supacloud-e2e-crud-"));
  let backend: LiteBackend | undefined;
  let host: ReturnType<typeof createLiteDevHost> | undefined;

  try {
    await initializeAppProject({ root, name: "e2e-crud", template: "minimal", frontend: "react" });
    await linkWorkspaceDependencies(root);
    const crudZmodel = ORDER_ZMODEL_V1.replace(
      '@@allow("update", auth() != null && tenantId == auth().tenantId)',
      '@@allow("update", auth() != null && tenantId == auth().tenantId)\n  @@allow("delete", auth() != null && tenantId == auth().tenantId)',
    );
    await writeFile(join(root, "zenstack/schema.zmodel"), crudZmodel, "utf8");

    const genRes = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "Order",
      permission: "orders:approve",
      read_permission: "orders:read",
      ops: "list,detail,create,update,delete,approve",
      storage_bucket: "attachments",
      register_in: "src/app.module.ts",
      root,
      format: "json",
    });
    assertOk(!genRes.isError, `Full CRUD slice generation failed: ${genRes.content[0]?.text}`);

    const registryText = await readFile(join(root, "web/src/features/registry.ts"), "utf8");
    assertOk(registryText.includes("OrdersPanel"), "web/src/features/registry.ts must auto-register OrdersPanel");
    const panelText = await readFile(join(root, "web/src/features/orders/OrdersPanel.tsx"), "utf8");
    assertOk(panelText.includes("api.orders.") && !panelText.includes("api.order."), "Panel must use plural api.orders");
    assertOk(panelText.includes("attachments") && panelText.includes("createSignedUrl"), "Panel must include signed storage upload");
    assertOk(panelText.includes("bindSliceRealtime"), "Panel must wire bindSliceRealtime");

    const compiled = await compileProject({
      rootDir: join(root, "src"),
      outDir: join(root, "generated"),
      strict: true,
      generateClient: true,
      zmodel: "zenstack/schema.zmodel",
      generateFeatureManifest: true,
    });
    const compileErrors = compiled.diagnostics.filter((d) => d.severity === "error");
    assertOk(compileErrors.length === 0, `Compile errors: ${compileErrors.map((d) => d.message).join("; ")}`);

    // Strict TS check proving ProcedureClient omits redundant headers: { "idempotency-key": ... }
    await writeFile(
      join(root, "scripts/check-procedure-client.ts"),
      [
        'import { createApiClient, createProcedureClient } from "../generated/client";',
        "const client = createProcedureClient(createApiClient());",
        'void client.orders.create.mutate({ body: { id: "1", title: "Order" } }, { idempotencyKey: "k-1" });',
        'void client.orders.update.mutate({ params: { id: "1" }, body: { title: "Renamed" } }, { idempotencyKey: "k-2" });',
        'void client.orders.remove.mutate({ params: { id: "1" } }, { idempotencyKey: "k-3" });',
      ].join("\n"),
      "utf8",
    );
    await using program = await ts.createProgram([join(root, "scripts/check-procedure-client.ts")], {
      strict: true,
      exactOptionalPropertyTypes: true,
      noEmit: true,
      skipLibCheck: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      paths: { typebox: [join(REPO_ROOT, "packages/compiler/node_modules/typebox")] },
    });
    const tsDiags = await ts.getPreEmitDiagnostics(program);
    assertOk(
      tsDiags.length === 0,
      `ProcedureClient strict check failed: ${tsDiags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("; ")}`,
    );

    const bridgeToken = "e2e-crud-bridge-token";
    backend = await createBackend({ host: "127.0.0.1", modelBridgeToken: bridgeToken, log: () => {} });
    const candidateSql = await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8");
    await backend.db.exec(candidateSql);

    const { createCompiledModules } = (await import(pathToFileURL(join(root, "generated/application.ts")).href)) as {
      createCompiledModules: () => CompiledModule[];
    };
    const { createGeneratedSliceDeps } = (await import(pathToFileURL(join(root, "generated/slices.ts")).href)) as {
      createGeneratedSliceDeps: (
        bind: (ctx: unknown) => Promise<ModelHostContextBinding<ModelHostPrincipal>>,
      ) => Record<string, unknown>;
    };

    host = createLiteDevHost({
      name: "e2e-crud-host",
      modules: createCompiledModules(),
      liteUrl: "http://127.0.0.1:54321",
      anonKey: backend.anonKey,
      bridgeToken,
      fetchImpl: backend.fetch,
      publicPaths: ["/health"],
      verifyUser: async (req) => {
        if (req.headers.get("authorization") !== "Bearer alice") return null;
        return {
          id: "user-alice",
          tenantId: "tenant-a",
          permissions: ["orders:read", "orders:approve"],
        };
      },
      createSliceDeps: createGeneratedSliceDeps,
    });

    const cRes = await host.handle(new Request("http://127.0.0.1:3000/orders", {
      method: "POST",
      headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "crud-1" },
      body: JSON.stringify({ id: "ord-crud-1", title: "Initial Title" }),
    }));
    assertOk(cRes.status === 200, `POST /orders failed: ${cRes.status}`);

    const pRes = await host.handle(new Request("http://127.0.0.1:3000/orders/ord-crud-1", {
      method: "PATCH",
      headers: { authorization: "Bearer alice", "content-type": "application/json", "idempotency-key": "crud-2" },
      body: JSON.stringify({ title: "Updated Title", expectedVersion: 1 }),
    }));
    assertOk(pRes.status === 200, `PATCH /orders/:id failed: ${pRes.status}`);
    const pBody = (await pRes.json()) as { result: { outcome: string; item: { title: string; version: number } } };
    assertOk(
      pBody.result.outcome === "applied" && pBody.result.item.title === "Updated Title" && pBody.result.item.version === 2,
      "PATCH must update title and increment version",
    );

    const dRes = await host.handle(new Request("http://127.0.0.1:3000/orders/ord-crud-1", {
      method: "DELETE",
      headers: { authorization: "Bearer alice", "idempotency-key": "crud-3" },
    }));
    assertOk(dRes.status === 200, `DELETE /orders/:id failed: ${dRes.status}`);
    const dBody = (await dRes.json()) as { result: { outcome: string; item: { id: string } } };
    assertOk(dBody.result.outcome === "applied" && dBody.result.item.id === "ord-crud-1", "DELETE must remove row and return receipt");

    const remaining = await backend.db.query<{ id: string }>("SELECT id FROM public.orders WHERE id = 'ord-crud-1'");
    assertOk(remaining.rows.length === 0, "Row must be deleted from PGlite");

    return {
      name: "full_crud_registry_procedure_client_e2e",
      ok: true,
      elapsedMs: Math.round(performance.now() - start),
      details: {
        registryAutoMounted: true,
        procedureClientStrictTsPassed: true,
        opsExecuted: ["create", "update", "delete"],
      },
    };
  } finally {
    await host?.destroy().catch(() => {});
    await backend?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

async function runScenarioDevPersonasFkPreflightDeliveryMcp(): Promise<E2eBenchmarkScenarioResult> {
  const start = performance.now();
  const root = await mkdtemp(join(tmpdir(), "supacloud-e2e-w2-"));
  let backend: LiteBackend | undefined;
  let strictBackend: LiteBackend | undefined;
  let webServer: ReturnType<typeof Bun.serve> | undefined;
  let apiServer: ReturnType<typeof Bun.serve> | undefined;
  let liteHttp: ReturnType<typeof Bun.serve> | undefined;

  try {
    await initializeAppProject({ root, name: "e2e-w2", template: "minimal", frontend: "vue" });
    const relZmodel = `${ORDER_ZMODEL_V1}
model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
`;
    await writeFile(join(root, "zenstack/schema.zmodel"), relZmodel, "utf8");

    // Schema-diff with tenant_id index + FK -> execute on real PGlite
    const diff = await computeZModelSchemaDiff({ root, write: true });
    assertOk(diff.addedIndexes.includes("public.orders.tenant_id"), "schema-diff must emit tenant_id index");
    assertOk(
      diff.addedForeignKeys.includes("public.order_items(order_id)->public.orders(id)"),
      "schema-diff must emit foreign key",
    );

    backend = await createBackend({
      host: "127.0.0.1",
      devPersonaPermissions: ["orders:read", "orders:write", "orders:approve"],
      log: () => {},
    });
    await backend.db.exec(diff.sql);
    const fks = await backend.db.query<{ conname: string }>(
      "SELECT conname FROM pg_constraint WHERE contype = 'f' AND conrelid = 'public.order_items'::regclass",
    );
    assertOk(fks.rows.length >= 1, "PGlite must create order_items FK constraint");

    // Dev personas endpoint + strict-mode refusal
    const personasRes = await backend.fetch("http://127.0.0.1/_supacloud/debug/dev-personas", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assertOk(personasRes.status === 200, "dev-personas must succeed on loopback dev Lite");
    const personasJson = (await personasRes.json()) as {
      ok: boolean;
      personas: Array<{ label: string; tenant_id: string; permissions: string[] }>;
    };
    assertOk(personasJson.ok && personasJson.personas.length === 3, "dev-personas must emit 3 personas");

    strictBackend = await createBackend({ host: "127.0.0.1", runtimeMode: "strict", log: () => {} });
    const strictRes = await strictBackend.fetch("http://127.0.0.1/_supacloud/debug/dev-personas", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assertOk(strictRes.status === 403, "strict runtime must forbid dev-personas");

    // Delivery-host scaffold + web/ preflight leak detection
    const dhRes = await runAppTool({ action: "generate", kind: "delivery-host", name: "e2e-w2", root, format: "json" });
    assertOk(!dhRes.isError, "delivery-host generation must succeed");

    const preflightClean = await runHostedCompatPreflight({ projectDir: root });
    assertOk(preflightClean.ok && preflightClean.discovered.frontendRoot === "web", "preflight must detect web/");

    await writeFile(join(root, "web/src/leak.ts"), 'export const bad = import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY;\n');
    const preflightDirty = await runHostedCompatPreflight({ projectDir: root });
    assertOk(
      !preflightDirty.ok && preflightDirty.blockers.some((b) => b.code === "service_role_exposed_to_frontend" && b.file === "web/src/leak.ts"),
      "preflight must block web/ service_role leaks",
    );

    // preview_check MCP tool against live HTTP loopback Lite + Web + API servers
    const backendRef = backend;
    liteHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => backendRef.fetch(req),
    });
    webServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response('<html><body><div id="root"></div><script type="module" src="/src/main.ts"></script></body></html>', {
        headers: { "content-type": "text/html" },
      }),
    });
    apiServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => Response.json({ ok: true }),
    });
    const mcp = createLocalMcpHandler({ projectDir: root, liteUrl: liteHttp.url.origin });
    const previewRes = await mcp.callTool("preview_check", {
      web_url: webServer.url.origin,
      api_url: apiServer.url.origin,
    });
    assertOk(!previewRes.isError, `preview_check failed: ${previewRes.content[0]?.text}`);

    return {
      name: "dev_personas_schema_fk_preflight_mcp_preview",
      ok: true,
      elapsedMs: Math.round(performance.now() - start),
      details: {
        addedIndexes: diff.addedIndexes,
        addedForeignKeys: diff.addedForeignKeys,
        personas: personasJson.personas.map((p) => p.label),
        previewOk: true,
      },
    };
  } finally {
    liteHttp?.stop(true);
    webServer?.stop(true);
    apiServer?.stop(true);
    await strictBackend?.close().catch(() => {});
    await backend?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}

export async function runVibecodingE2eBenchmark(): Promise<E2eBenchmarkReport> {
  const started = performance.now();
  const s12 = await runScenarioSliceRealPgliteAndDay2();
  const s3 = await runScenarioStrictTsAutofix();
  const s4 = await runScenarioMultiFrameworkAndQuery();
  const s5 = await runScenarioFullCrudRegistryAndProcedureClient();
  const s6 = await runScenarioDevPersonasFkPreflightDeliveryMcp();
  const scenarios = [...s12, s3, s4, s5, s6];
  return {
    version: 1,
    ok: scenarios.every((s) => s.ok),
    totalElapsedMs: Math.round(performance.now() - started),
    scenarios,
  };
}

if (import.meta.main) {
  const report = await runVibecodingE2eBenchmark();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}
