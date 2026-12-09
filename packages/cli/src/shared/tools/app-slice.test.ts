import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileOptionsFromConfig, compileProject, loadSupacloudConfig } from "@supacloud/compiler";
import { runCli } from "../cli";
import type { ToolSchema } from "../schema";
import type { ToolInvocation, ToolServer } from "../tool-server";
import { initializeAppProject } from "./app-starter";
import { registerAppTools } from "./app-tools";
import { computeZModelSchemaDiff } from "./app-schema-diff";
import { syncSliceRpcCapability, syncSliceSupacloudConfig } from "./app-slice";

const tempDirs: string[] = [];

afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
        await rm(dir, { recursive: true, force: true });
    }
});

const SAMPLE_ZMODEL = `datasource db {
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

const COMPOSITE_ZMODEL = `datasource db {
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

enum LedgerState {
  draft
  approved
}

model LedgerEntry {
  tenantId String @map("tenant_id")
  id String
  ownerId String @map("owner_id")
  amount Float
  active Boolean @default(true)
  tags String[]
  note String?
  state LedgerState @default(draft)
  version Int @default(1)
  @@id([tenantId, id])
  @@map("ledger_entries")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`;

const REPO_ROOT = resolve(import.meta.dir, "../../../../..");

async function linkWorkspaceDeps(root: string): Promise<void> {
    const nm = join(root, "node_modules");
    await mkdir(join(nm, "@supacloud"), { recursive: true });
    for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia", "query"]) {
        await symlink(join(REPO_ROOT, "packages", pkg), join(nm, "@supacloud", pkg));
    }
    await symlink(join(REPO_ROOT, "node_modules/@supabase"), join(nm, "@supabase"));
    await symlink(join(REPO_ROOT, "packages/sdk"), join(nm, "@supacloud/js"));
    for (const pkg of ["typebox", "effect", "elysia", "@types"]) {
        await symlink(join(REPO_ROOT, "packages/cli/node_modules", pkg), join(nm, pkg));
    }
}

function assertStrictTsc(root: string): void {
    const tscBin = join(REPO_ROOT, "packages/cli/node_modules/typescript/bin/tsc");
    const res = Bun.spawnSync([process.execPath, tscBin, "-p", join(root, "tsconfig.json"), "--noEmit"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (res.exitCode !== 0) {
        throw new Error(`Strict tsc --noEmit failed:\n${res.stdout.toString()}\n${res.stderr.toString()}`);
    }
    expect(res.exitCode).toBe(0);
}

async function createSliceTestWorkspace(zmodel = SAMPLE_ZMODEL): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "supacloud-slice-"));
    tempDirs.push(root);
    await mkdir(join(root, "zenstack"), { recursive: true });
    await mkdir(join(root, "src"), { recursive: true });
    await linkWorkspaceDeps(root);

    await writeFile(join(root, "zenstack/schema.zmodel"), zmodel, "utf8");
    await writeFile(join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            experimentalDecorators: true,
            exactOptionalPropertyTypes: true,
            noImplicitOverride: true,
            noPropertyAccessFromIndexSignature: true,
            noUncheckedIndexedAccess: true,
            noFallthroughCasesInSwitch: true,
            forceConsistentCasingInFileNames: true,
            useUnknownInCatchVariables: true,
            skipLibCheck: true,
            noEmit: true,
            types: ["bun"],
        },
        include: ["src/**/*.ts", "generated/**/*.ts"],
    }), "utf8");
    await writeFile(join(root, "supacloud.config.ts"), `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  commandCapabilities: {
    requirePersistentAdapters: true,
    permission: true,
    rpc: {
      existingRpc: { boundary: "database", transaction: true, idempotency: true, audit: true },
    },
  },
});
`, "utf8");
    await writeFile(join(root, "src/app.module.ts"), `import { Module } from "@supacloud/app/core";

@Module({
  name: "app",
  tags: ["type:app"],
  imports: [],
})
export class AppModule {}
`, "utf8");

    return root;
}

function createRunner() {
    const handlers = new Map<string, ToolInvocation>();
    const server: ToolServer = {
        tool(name, _description, _schema, handler) {
            handlers.set(name, handler);
        },
    };
    registerAppTools(server);
    const appHandler = handlers.get("app");
    if (!appHandler) throw new Error("app tool not registered");
    return appHandler;
}

test("syncSliceRpcCapability inserts rpc block into commandCapabilities when rpc property is absent", () => {
    const initial = `export default defineSupacloudConfig({
  commandCapabilities: {
    requirePersistentAdapters: true,
    permission: true,
  },
});
`;
    const first = syncSliceRpcCapability(initial, "modelOrders");
    expect(first).not.toBeNull();
    expect(first!).toContain('"modelOrders": { boundary: "database"');
    const second = syncSliceRpcCapability(first!, "modelInvoices");
    expect(second).not.toBeNull();
    expect(second!).toContain('"modelOrders"');
    expect(second!).toContain('"modelInvoices"');

    const bareConfig = `import { defineSupacloudConfig } from "@supacloud/compiler";\nexport default defineSupacloudConfig({});\n`;
    const synced = syncSliceSupacloudConfig(bareConfig, { zmodelPath: "zenstack/schema.zmodel" });
    expect(synced).not.toBeNull();
    expect(synced!).toContain("commandCapabilities: {");
    expect(synced!).toContain("requirePersistentAdapters: true");
    expect(synced!).toContain("transaction: true");
    expect(syncSliceSupacloudConfig(synced!, { zmodelPath: "zenstack/schema.zmodel" })).toBeNull();

    const partialCap = `export default defineSupacloudConfig({\n  commandCapabilities: { transaction: false, rpc: { existingRpc: { boundary: "database", transaction: true, idempotency: true, audit: true } } },\n});\n`;
    const mergedPartial = syncSliceSupacloudConfig(partialCap, { zmodelPath: "zenstack/schema.zmodel" });
    expect(mergedPartial).not.toBeNull();
    expect(mergedPartial!).toContain("transaction: false");
    expect(mergedPartial!).toContain("permission: true");
    expect(mergedPartial!).toContain("audit: true");
    expect(mergedPartial!).toContain("idempotency: true");
});

test("app generate --kind slice fails closed when permission or unknown model is missing/invalid", async () => {
    const root = await createSliceTestWorkspace();
    const run = createRunner();

    const noPerm = await run({
        action: "generate",
        kind: "slice",
        model: "Order",
        root,
        format: "json",
    });
    expect(noPerm.isError).toBe(true);
    expect(noPerm.content[0]?.text).toContain("permission");

    const badModel = await run({
        action: "generate",
        kind: "slice",
        model: "MissingModel",
        permission: "orders:approve",
        root,
        format: "json",
    });
    expect(badModel.isError).toBe(true);
    expect(badModel.content[0]?.text).toContain("MissingModel");
});

test("app generate --kind slice emits 3+1 files, aligns receipt & readPermission, passes strict compile & tsc & test", async () => {
    const root = await createSliceTestWorkspace();
    const run = createRunner();

    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:approve",
        read_permission: "orders:read",
        rpc: "modelOrders",
        root,
        format: "json",
    });
    if (res.isError) {
        throw new Error(`Slice generation failed: ${res.content[0]?.text}`);
    }
    expect(res.isError).toBe(false);
    const payload = JSON.parse(res.content[0]?.text ?? "{}") as { ok: boolean; kind: string; changes: Array<{ path: string }> };
    expect(payload.ok).toBe(true);
    expect(payload.kind).toBe("slice");

    expect(existsSync(join(root, "generated/models.schema.ts"))).toBe(true);
    expect(existsSync(join(root, "generated/tx.ts"))).toBe(true);
    expect(existsSync(join(root, "src/features/orders/orders.contracts.ts"))).toBe(true);
    expect(existsSync(join(root, "src/features/orders/orders.commands.ts"))).toBe(true);
    expect(existsSync(join(root, "src/features/orders/orders.module.ts"))).toBe(true);
    expect(existsSync(join(root, "src/features/orders/orders.test.ts"))).toBe(true);
    expect(existsSync(join(root, "db/migration-candidates/orders.sql"))).toBe(true);

    const appModule = await readFile(join(root, "src/app.module.ts"), "utf8");
    expect(appModule).toContain("OrdersModule");

    const configText = await readFile(join(root, "supacloud.config.ts"), "utf8");
    expect(configText).toContain("zmodel");
    expect(configText).toContain("generateFeatureManifest");
    expect(configText).toContain('"modelOrders"');

    const contractsText = await readFile(join(root, "src/features/orders/orders.contracts.ts"), "utf8");
    expect(contractsText).toContain("Type.Pick");
    expect(contractsText).toContain("OrderSchema");
    expect(contractsText).toContain("tenantId:");
    expect(contractsText).toContain("actorId:");
    expect(contractsText).toContain("dispatchKey:");

    const moduleText = await readFile(join(root, "src/features/orders/orders.module.ts"), "utf8");
    expect(moduleText).toContain('permission: "orders:read"');

    const commandsText = await readFile(join(root, "src/features/orders/orders.commands.ts"), "utf8");
    expect(commandsText).toContain("extends DecoratedModelCommand<");
    expect(commandsText).not.toContain("readonly auditEvent =");
    expect(commandsText).not.toContain("rawTx");

    const compiled = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        strict: true,
        zmodel: "zenstack/schema.zmodel",
        generateFeatureManifest: true,
        commandCapabilities: {
            requirePersistentAdapters: true,
            permission: true,
            rpc: {
                modelOrders: { boundary: "database", transaction: true, idempotency: true, audit: true },
            },
        },
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    assertStrictTsc(root);

    const testProc = Bun.spawnSync([process.execPath, "test", "src/features/orders/orders.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (testProc.exitCode !== 0) {
        throw new Error(`Generated slice test failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("day-0 app init -> generate --kind slice compiles strictly, typechecks, and passes generated slice test", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-day0-slice-"));
    tempDirs.push(root);
    await initializeAppProject({ root, name: "day0-demo" });
    expect(existsSync(join(root, "zenstack/schema.zmodel"))).toBe(true);
    await linkWorkspaceDeps(root);

    const run = createRunner();
    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Item",
        permission: "items:approve",
        read_permission: "items:read",
        rpc: "modelItems",
        root,
        format: "json",
    });
    if (res.isError) {
        throw new Error(`Day-0 slice generation failed: ${res.content[0]?.text}`);
    }
    expect(res.isError).toBe(false);
    const resPayload = JSON.parse(res.content[0]?.text ?? "{}") as { compiled?: { ok: boolean; errorCount: number } };
    expect(resPayload.compiled?.ok).toBe(true);
    expect(resPayload.compiled?.errorCount).toBe(0);

    const configText = await readFile(join(root, "supacloud.config.ts"), "utf8");
    expect(configText).toContain('zmodel: "zenstack/schema.zmodel"');
    expect(configText).toContain("generateFeatureManifest: true");
    expect(configText).toContain('"modelItems"');

    expect(existsSync(join(root, "generated/feature-manifest.ts"))).toBe(true);
    const manifestText = await readFile(join(root, "generated/feature-manifest.ts"), "utf8");
    expect(manifestText).toContain("FEATURE_ROUTE_INVALIDATE_TAGS");
    expect(manifestText).toContain('"POST /items/"');
    expect(manifestText).toContain('"POST /items/:id/approve"');
    expect(manifestText).toContain('"items.list"');
    expect(manifestText).toContain('"items.detail"');
    const clientText = await readFile(join(root, "generated/client.ts"), "utf8");
    expect(clientText).toContain('"invalidateTags":["items.list","items.detail"]');

    assertStrictTsc(root);

    const sandboxProc = Bun.spawnSync([process.execPath, "-e", `
      process.env.APP_ENV = "development";
      const { createDemo } = await import("./scripts/sandbox.ts");
      const sandbox = createDemo();
      const res = await sandbox.app.handle(new Request("http://127.0.0.1:3000/health"));
      if (res.status !== 200) throw new Error("Expected 200 on /health, got " + res.status);
    `], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (sandboxProc.exitCode !== 0) {
        throw new Error(`Starter sandbox boot failed:\n${sandboxProc.stdout.toString()}\n${sandboxProc.stderr.toString()}`);
    }
    expect(sandboxProc.exitCode).toBe(0);

    const moduleText = await readFile(join(root, "src/features/items/items.module.ts"), "utf8");
    expect(moduleText).toContain('export const ITEMS = new InjectionToken<ItemsPort>("items.port")');

    const checkRes = await run({ action: "check", root, format: "json" });
    if (checkRes.isError) {
        throw new Error(`app check failed: ${checkRes.content[0]?.text}`);
    }
    expect(checkRes.isError).toBe(false);
    const checkPayload = JSON.parse(checkRes.content[0]?.text ?? "{}") as { ok: boolean; upToDate: boolean };
    expect(checkPayload.ok).toBe(true);
    expect(checkPayload.upToDate).toBe(true);

    const doctorRes = await run({ action: "doctor", root, format: "json" });
    if (doctorRes.isError) {
        throw new Error(`app doctor failed: ${doctorRes.content[0]?.text}`);
    }
    expect(doctorRes.isError).toBe(false);
    const doctorPayload = JSON.parse(doctorRes.content[0]?.text ?? "{}") as { ok: boolean; errors: number };
    expect(doctorPayload.ok).toBe(true);
    expect(doctorPayload.errors).toBe(0);

    const httpE2eProc = Bun.spawnSync([process.execPath, "-e", `
      import { createModelHost, createModelSlicePort, type ModelHostPrincipal } from "@supacloud/elysia";
      import { createQueryAdapter } from "@supacloud/query";
      import type { CommandStore, OperationReference, StoredCommand } from "@supacloud/contracts";
      import { createCompiledModules } from "./generated/application";
      import { createApiClient } from "./generated/client";
      import { CreateItem, ApproveItem } from "./src/features/items/items.commands";
      import type { GeneratedCommandTx, ItemRow } from "./generated/tx";

      const PRINCIPALS: Record<string, ModelHostPrincipal> = {
        "admin-t1": { id: "user-1", tenantId: "tenant-1", permissions: ["items:read", "items:approve"] },
        "viewer-t1": { id: "user-2", tenantId: "tenant-1", permissions: ["items:read"] },
        "admin-t2": { id: "user-3", tenantId: "tenant-2", permissions: ["items:read", "items:approve"] },
      };

      let records = new Map<string, StoredCommand>();
      let rows: Record<string, unknown>[] = [];
      const refKey = (ref: OperationReference) => JSON.stringify([ref.tenantId, ref.actorId, ref.command, ref.operationId]);
      const matches = (row: Record<string, unknown>, where?: Record<string, unknown>) =>
        !where || Object.entries(where).every(([k, v]) => row[k] === v);

      const makeDelegate = (tenantId: string) => ({
        async findUnique({ where }: { readonly where: Record<string, unknown> }) {
          return rows.find((r) => r.tenantId === tenantId && matches(r, where)) ?? null;
        },
        async findUniqueOrThrow({ where }: { readonly where: Record<string, unknown> }) {
          const found = rows.find((r) => r.tenantId === tenantId && matches(r, where));
          if (!found) throw new Error("Not found");
          return found;
        },
        async findFirst(args?: { readonly where?: Record<string, unknown> }) {
          return rows.find((r) => r.tenantId === tenantId && matches(r, args?.where)) ?? null;
        },
        async findMany(args?: { readonly where?: Record<string, unknown> }) {
          return rows.filter((r) => r.tenantId === tenantId && matches(r, args?.where));
        },
        async count(args?: { readonly where?: Record<string, unknown> }) {
          return rows.filter((r) => r.tenantId === tenantId && matches(r, args?.where)).length;
        },
        async create({ data }: { readonly data: Record<string, unknown> }) {
          const next = { state: "draft", version: 1, ...data };
          rows.push(next);
          return next;
        },
        async createMany({ data }: { readonly data: readonly Record<string, unknown>[] }) {
          for (const entry of data) rows.push({ state: "draft", version: 1, ...entry });
          return { count: data.length };
        },
        async updateMany({ where, data }: { readonly where: Record<string, unknown>; readonly data: Record<string, unknown> }) {
          let count = 0;
          rows = rows.map((current) => {
            if (current.tenantId !== tenantId || !matches(current, where)) return current;
            count++;
            const next: Record<string, unknown> = { ...current };
            for (const [k, v] of Object.entries(data)) {
              next[k] = typeof v === "object" && v !== null && "increment" in v
                ? Number(current[k] ?? 0) + Number((v as { increment: number }).increment)
                : v;
            }
            return next;
          });
          return { count };
        },
      });

      const host = await createModelHost({
        name: "day0-e2e",
        modules: createCompiledModules(),
        database: {
          forIdentity(principal) {
            const delegate = makeDelegate(principal.tenantId);
            const commandStore: CommandStore<GeneratedCommandTx> = {
              async transaction(run) {
                const pending = structuredClone(records);
                const tx = {
                  db: { item: delegate },
                  lock: async () => {},
                  readFunction: async () => null,
                  readFunctionByRow: async () => null,
                  callFunction: async () => null,
                } as unknown as GeneratedCommandTx;
                const value = await run({
                  transaction: tx,
                  lock: async () => {},
                  read: async (ref) => pending.get(refKey(ref)) ?? null,
                  insert: async (record) => { pending.set(refKey(record.receipt), record); },
                  confirm: async () => { throw new Error("Not transactional"); },
                  markUnknown: async () => { throw new Error("Not transactional"); },
                  audit: async () => {},
                  completeAudit: async () => { throw new Error("Not transactional"); },
                });
                records = pending;
                return value;
              },
            };
            return { commandStore, models: { item: delegate } };
          },
          async dispose() {},
        },
        authority: {
          async verifyHttp(req) {
            const auth = req.headers.get("authorization") ?? "";
            const key = auth.replace(/^Bearer\\s+/i, "");
            return PRINCIPALS[key] ?? null;
          },
          async resolve(actor) {
            return Object.values(PRINCIPALS).find((p) => p.id === actor.id && p.tenantId === actor.tenantId) ?? null;
          },
        },
        createPorts: (bind) => ({
          items: createModelSlicePort<ItemRow, Record<string, unknown>, { expectedVersion: number; id: string }, unknown>({
            bind,
            model: "item",
            commands: { create: CreateItem, approve: ApproveItem },
          }),
        }),
      });

      const unauth = await host.app.handle(new Request("http://127.0.0.1:3000/items/"));
      if (unauth.status !== 401) throw new Error("Expected 401 unauth, got " + unauth.status);

      const createRes = await host.app.handle(new Request("http://127.0.0.1:3000/items/", {
        method: "POST",
        headers: {
          authorization: "Bearer admin-t1",
          "content-type": "application/json",
          "idempotency-key": "e2e-create-1",
        },
        body: JSON.stringify({ id: "item-e2e-1", title: "Alpha" }),
      }));
      if (createRes.status !== 200) throw new Error("Expected 200 create, got " + createRes.status + " " + await createRes.text());
      const createdJson = await createRes.json() as { status: string; result: { outcome: string } };
      if (createdJson.status !== "confirmed" || createdJson.result.outcome !== "applied") {
        throw new Error("Unexpected create result: " + JSON.stringify(createdJson));
      }

      const replayRes = await host.app.handle(new Request("http://127.0.0.1:3000/items/", {
        method: "POST",
        headers: {
          authorization: "Bearer admin-t1",
          "content-type": "application/json",
          "idempotency-key": "e2e-create-1",
        },
        body: JSON.stringify({ id: "item-e2e-1", title: "Alpha" }),
      }));
      if (replayRes.status !== 200) throw new Error("Expected 200 replay, got " + replayRes.status);

      const listT1 = await host.app.handle(new Request("http://127.0.0.1:3000/items/", {
        headers: { authorization: "Bearer admin-t1" },
      }));
      if (listT1.status !== 200) throw new Error("Expected 200 list t1, got " + listT1.status);
      const t1Rows = await listT1.json() as ItemRow[];
      if (t1Rows.length !== 1 || t1Rows[0]?.id !== "item-e2e-1") {
        throw new Error("Expected 1 tenant-1 row, got " + JSON.stringify(t1Rows));
      }

      const listT2 = await host.app.handle(new Request("http://127.0.0.1:3000/items/", {
        headers: { authorization: "Bearer admin-t2" },
      }));
      if (listT2.status !== 200) throw new Error("Expected 200 list t2, got " + listT2.status);
      const t2Rows = await listT2.json() as ItemRow[];
      if (t2Rows.length !== 0) {
        throw new Error("Expected tenant isolation (0 rows for t2), got " + JSON.stringify(t2Rows));
      }

      const deniedApprove = await host.app.handle(new Request("http://127.0.0.1:3000/items/item-e2e-1/approve", {
        method: "POST",
        headers: {
          authorization: "Bearer viewer-t1",
          "content-type": "application/json",
          "idempotency-key": "e2e-approve-denied",
        },
        body: JSON.stringify({ expectedVersion: 1 }),
      }));
      if (deniedApprove.status !== 403) {
        throw new Error("Expected 403 for viewer approve, got " + deniedApprove.status + " " + await deniedApprove.text());
      }

      const approveRes = await host.app.handle(new Request("http://127.0.0.1:3000/items/item-e2e-1/approve", {
        method: "POST",
        headers: {
          authorization: "Bearer admin-t1",
          "content-type": "application/json",
          "idempotency-key": "e2e-approve-1",
        },
        body: JSON.stringify({ expectedVersion: 1 }),
      }));
      if (approveRes.status !== 200) throw new Error("Expected 200 approve, got " + approveRes.status + " " + await approveRes.text());
      const approvedJson = await approveRes.json() as { status: string; result: { outcome: string; item: { state: string; version: number } | null } };
      if (approvedJson.result.outcome !== "applied" || approvedJson.result.item?.state !== "approved" || approvedJson.result.item?.version !== 2) {
        throw new Error("Unexpected approve result: " + JSON.stringify(approvedJson));
      }

      const apiClient = createApiClient({
        baseUrl: "http://127.0.0.1:3000",
        fetch: (input, init) => host.app.handle(input instanceof Request ? input : new Request(input, init)),
      });
      const invalidatedTags: string[][] = [];
      const queryAdapter = createQueryAdapter(apiClient, {
        keyPrefix: ["tenant-1"],
        queryClient: {
          async invalidateQueries(filters) {
            const listOpts = queryAdapter.items.list.queryOptions({});
            const detailOpts = queryAdapter.items.detail.queryOptions({ params: { id: "item-e2e-1" } });
            const matched: string[] = [];
            for (const q of [
              { queryKey: listOpts.queryKey, meta: listOpts.meta },
              { queryKey: detailOpts.queryKey, meta: detailOpts.meta },
            ]) {
              if (filters?.predicate?.(q)) {
                matched.push(...((q.meta?.tags as string[] | undefined) ?? []));
              }
            }
            invalidatedTags.push(matched);
          },
        },
      });
      const mutOpts = queryAdapter.items.create.mutationOptions();
      await mutOpts.onSuccess?.({
        tenantId: "tenant-1",
        actorId: "user-1",
        command: "items.create",
        operationId: "q-1",
        dispatchKey: "q-1",
        status: "confirmed",
        audit: "complete",
        result: { outcome: "applied", item: null },
      }, {
        input: { body: { id: "item-e2e-2", title: "Beta" }, headers: { "idempotency-key": "q-1" } },
        execution: { idempotencyKey: "q-1" },
      }, undefined);
      if (invalidatedTags.length !== 1 || !invalidatedTags[0]?.includes("items.list") || !invalidatedTags[0]?.includes("items.detail")) {
        throw new Error("Expected invalidateTags to invalidate items.list and items.detail, got " + JSON.stringify(invalidatedTags));
      }

      await host.dispose();
    `], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (httpE2eProc.exitCode !== 0) {
        throw new Error(`HTTP E2E createModelHost failed:\n${httpE2eProc.stdout.toString()}\n${httpE2eProc.stderr.toString()}`);
    }
    expect(httpE2eProc.exitCode).toBe(0);

    const testProc = Bun.spawnSync([process.execPath, "test", "src/features/items/items.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (testProc.exitCode !== 0) {
        throw new Error(`Day-0 slice test failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("day-0 SKILL.md slice command without --rpc compiles strictly and passes strict tsc", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-day0-norpc-"));
    tempDirs.push(root);
    await initializeAppProject({ root, name: "norpc-demo" });
    await linkWorkspaceDeps(root);

    const run = createRunner();
    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Item",
        permission: "items:approve",
        root,
        format: "json",
    });
    expect(res.isError).toBe(false);

    const loaded = await loadSupacloudConfig(root);
    const compileOpts = compileOptionsFromConfig(loaded, root);
    const compiled = await compileProject({ ...compileOpts, strict: true });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    assertStrictTsc(root);
}, 60_000);

test("composite-PK multi-type ZModel slice passes strict compile, strict tsc, and tests", async () => {
    const root = await createSliceTestWorkspace(COMPOSITE_ZMODEL);
    const run = createRunner();

    const res = await run({
        action: "generate",
        kind: "slice",
        model: "LedgerEntry",
        permission: "ledger:approve",
        rpc: "modelLedger",
        root,
        format: "json",
    });
    if (res.isError) {
        throw new Error(`Composite slice generation failed: ${res.content[0]?.text}`);
    }
    expect(res.isError).toBe(false);

    const migrationSql = await readFile(join(root, "db/migration-candidates/ledger-entries.sql"), "utf8");
    expect(migrationSql).toContain('primary key ("tenant_id", "id")');
    expect(migrationSql).not.toContain('"id" text not null primary key');

    const compiled = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        strict: true,
        zmodel: "zenstack/schema.zmodel",
        generateFeatureManifest: true,
        commandCapabilities: {
            requirePersistentAdapters: true,
            permission: true,
            rpc: {
                modelLedger: { boundary: "database", transaction: true, idempotency: true, audit: true },
            },
        },
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    assertStrictTsc(root);

    const testProc = Bun.spawnSync([process.execPath, "test", "src/features/ledger-entries/ledger-entries.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (testProc.exitCode !== 0) {
        throw new Error(`Composite slice test failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("multi-turn slice evolution adds a 2nd ZModel slice cleanly without corrupting supacloud.config.ts or cache", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-multi-slice-"));
    tempDirs.push(root);
    await initializeAppProject({ root, name: "multi-slice-demo" });
    await linkWorkspaceDeps(root);

    const run = createRunner();
    const first = await run({
        action: "generate",
        kind: "slice",
        model: "Item",
        permission: "items:approve",
        read_permission: "items:read",
        rpc: "modelItems",
        root,
        format: "json",
    });
    if (first.isError) throw new Error(`First slice failed: ${first.content[0]?.text}`);

    const schemaPath = join(root, "zenstack/schema.zmodel");
    const baseSchema = await readFile(schemaPath, "utf8");
    await writeFile(schemaPath, `${baseSchema}

enum InvoiceState {
  draft
  approved
}

model Invoice {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  total Float
  state InvoiceState @default(draft)
  version Int @default(1)
  @@map("invoices")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`, "utf8");

    const second = await run({
        action: "generate",
        kind: "slice",
        model: "Invoice",
        permission: "invoices:approve",
        read_permission: "invoices:read",
        rpc: "modelInvoices",
        root,
        format: "json",
    });
    if (second.isError) throw new Error(`Second slice failed: ${second.content[0]?.text}`);

    const configAfter = await readFile(join(root, "supacloud.config.ts"), "utf8");
    expect(configAfter).toContain('"modelItems"');
    expect(configAfter).toContain('"modelInvoices"');

    const invoiceSql = await readFile(join(root, "db/migration-candidates/invoices.sql"), "utf8");
    expect(invoiceSql).toContain('"public"."invoices"');
    expect(invoiceSql).not.toContain('"public"."items"');
    expect(invoiceSql.toLowerCase().match(/enable row level security/g)?.length).toBe(1);

    // Verify loadSupacloudConfig sees BOTH RPCs across repeated calls in the same process.
    const loadedA = await loadSupacloudConfig(root);
    const loadedB = await loadSupacloudConfig(root);
    expect(Object.keys(loadedA.commandCapabilities?.rpc ?? {})).toContain("modelItems");
    expect(Object.keys(loadedA.commandCapabilities?.rpc ?? {})).toContain("modelInvoices");
    expect(Object.keys(loadedB.commandCapabilities?.rpc ?? {})).toContain("modelInvoices");

    const appMod = await readFile(join(root, "src/app.module.ts"), "utf8");
    expect(appMod).toContain("ItemsModule");
    expect(appMod).toContain("InvoicesModule");

    const checkRes = await run({ action: "check", root, format: "json" });
    if (checkRes.isError) throw new Error(`Multi-slice app check failed: ${checkRes.content[0]?.text}`);
    const checkPayload = JSON.parse(checkRes.content[0]?.text ?? "{}") as { ok: boolean; upToDate: boolean };
    expect(checkPayload.ok).toBe(true);
    expect(checkPayload.upToDate).toBe(true);

    assertStrictTsc(root);

    const testProc = Bun.spawnSync(
        [process.execPath, "test", "src/features/items/items.test.ts", "src/features/invoices/invoices.test.ts"],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (testProc.exitCode !== 0) {
        throw new Error(`Multi-slice test failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("generate --kind slice supports --ops subsets on minimal 3-column model", async () => {
    const minimalNoteZModel = `datasource db {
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

model Note {
  id String @id
  tenantId String @map("tenant_id")
  body String
  @@map("notes")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
}
`;
    for (const [slug, ops] of [
        ["read-notes", ["list", "detail"]],
        ["write-notes", ["create"]],
    ] as const) {
        const root = await createSliceTestWorkspace(minimalNoteZModel);
        const run = createRunner();
        const res = await run({
            action: "generate",
            kind: "slice",
            model: "Note",
            name: slug,
            ops: ops.join(","),
            permission: "notes:write",
            read_permission: "notes:read",
            root,
            format: "json",
        });
        if (res.isError) throw new Error(`Subset slice (${ops.join(",")}) failed: ${res.content[0]?.text}`);
        const compiled = await compileProject({
            rootDir: join(root, "src"),
            outDir: join(root, "generated"),
            strict: true,
            zmodel: "zenstack/schema.zmodel",
            generateFeatureManifest: true,
        });
        expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
        assertStrictTsc(root);
        const testProc = Bun.spawnSync([process.execPath, "test", `src/features/${slug}/${slug}.test.ts`], {
            cwd: root,
            stdout: "pipe",
            stderr: "pipe",
        });
        if (testProc.exitCode !== 0) {
            throw new Error(`Subset slice test (${ops.join(",")}) failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
        }
        expect(testProc.exitCode).toBe(0);
    }
}, 60_000);

test("Int @id + DateTime + Decimal + BigInt model compiles strictly, typechecks, and passes generated tests", async () => {
    const richTypesZModel = `datasource db {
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

model Ticket {
  id Int @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  amount Decimal
  sequence BigInt
  dueAt DateTime @map("due_at")
  state String @default("draft")
  version Int @default(1)
  @@map("tickets")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`;
    const root = await createSliceTestWorkspace(richTypesZModel);
    const run = createRunner();
    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Ticket",
        permission: "tickets:approve",
        read_permission: "tickets:read",
        rpc: "modelTickets",
        root,
        format: "json",
    });
    if (res.isError) throw new Error(`Rich-type slice failed: ${res.content[0]?.text}`);

    const contractsText = await readFile(join(root, "src/features/tickets/tickets.contracts.ts"), "utf8");
    expect(contractsText).toContain("id: Type.Integer({ minimum: 1 })");
    expect(contractsText).toContain("detail(context: unknown, id: number): Promise<TicketsDetailResponse>");

    const moduleText = await readFile(join(root, "src/features/tickets/tickets.module.ts"), "utf8");
    expect(moduleText).toContain("this.port.detail(this.context, Number(id))");
    expect(moduleText).toContain("id: Number(id)");

    const compiled = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        strict: true,
        zmodel: "zenstack/schema.zmodel",
        generateFeatureManifest: true,
        commandCapabilities: {
            requirePersistentAdapters: true,
            permission: true,
            rpc: {
                modelTickets: { boundary: "database", transaction: true, idempotency: true, audit: true },
            },
        },
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    assertStrictTsc(root);

    const testProc = Bun.spawnSync([process.execPath, "test", "src/features/tickets/tickets.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (testProc.exitCode !== 0) {
        throw new Error(`Rich-type slice test failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("real runCli parser accepts kebab-case flags for app generate --kind slice", async () => {
    const root = await createSliceTestWorkspace();
    const tools: Record<string, { schema: ToolSchema; callback: ToolInvocation }> = {};
    const server: ToolServer = {
        tool(name, _description, schema, callback) {
            tools[name] = { schema, callback };
        },
    };
    registerAppTools(server);

    const captured: string[] = [];
    const origLog = console.log;
    const origExitCode = process.exitCode;
    console.log = (...args: unknown[]) => {
        captured.push(args.map((a) => String(a)).join(" "));
    };
    try {
        await runCli(tools, [
            "app",
            "generate",
            "--kind", "slice",
            "--model", "Order",
            "--permission", "orders:approve",
            "--read-permission", "orders:read",
            "--ops", "list,detail,create",
            "--dry-run",
            "--format", "json",
            "--root", root,
        ]);
        expect(process.exitCode).not.toBe(1);
    } finally {
        console.log = origLog;
        process.exitCode = origExitCode;
    }

    const payload = JSON.parse(captured.join("\n")) as { ok: boolean; kind: string; written: boolean; changes: Array<{ path: string }> };
    expect(payload.ok).toBe(true);
    expect(payload.kind).toBe("slice");
    expect(payload.written).toBe(false);
    expect(payload.changes.some((c) => c.path === "src/features/orders/orders.commands.ts")).toBe(true);
});

test("status field + relation fields and fail-closed no-@@allow model generate clean SQL, strict code, and passing tests", async () => {
    const statusAndRelationZModel = `datasource db {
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

model Category {
  id String @id
  name String
  tasks Task[]
  @@map("categories")
  @@allow("read", true)
}

enum TaskStatus {
  open
  closed
}

model Task {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  categoryId String @map("category_id")
  category Category @relation(fields: [categoryId], references: [id])
  status TaskStatus @default(open)
  version Int @default(1)
  @@map("tasks")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}

model DraftNote {
  id String @id
  body String
  @@map("draft_notes")
}
`;
    const root = await createSliceTestWorkspace(statusAndRelationZModel);
    const run = createRunner();

    const taskRes = await run({
        action: "generate",
        kind: "slice",
        model: "Task",
        permission: "tasks:approve",
        read_permission: "tasks:read",
        rpc: "modelTasks",
        root,
        format: "json",
    });
    if (taskRes.isError) throw new Error(`Task slice failed: ${taskRes.content[0]?.text}`);

    const taskCommands = await readFile(join(root, "src/features/tasks/tasks.commands.ts"), "utf8");
    expect(taskCommands).toContain('status: "open"');
    expect(taskCommands).toContain('status: "closed"');

    const taskSql = await readFile(join(root, "db/migration-candidates/tasks.sql"), "utf8");
    expect(taskSql).toContain('"status" text not null default \'open\'');
    expect(taskSql).not.toContain('"category"');

    const draftRes = await run({
        action: "generate",
        kind: "slice",
        model: "DraftNote",
        permission: "draft_notes:write",
        root,
        format: "json",
    });
    if (draftRes.isError) throw new Error(`DraftNote slice failed: ${draftRes.content[0]?.text}`);

    const draftSql = await readFile(join(root, "db/migration-candidates/draft-notes.sql"), "utf8");
    expect(draftSql).toContain('alter table "public"."draft_notes" enable row level security;');
    expect(draftSql).toContain('alter table "public"."draft_notes" force row level security;');
    expect(draftSql).toContain("No @@allow policies declared");

    assertStrictTsc(root);

    const testProc = Bun.spawnSync(
        [process.execPath, "test", "src/features/tasks/tasks.test.ts", "src/features/draft-notes/draft-notes.test.ts"],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (testProc.exitCode !== 0) {
        throw new Error(`Status/relation/no-allow slice tests failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("app verify-plan and app verify --changed include slice contracts file (schemaImports)", async () => {
    const root = await mkdtemp(join(tmpdir(), "supacloud-verify-contracts-"));
    tempDirs.push(root);
    await initializeAppProject({ root, name: "verify-contracts-demo" });
    await linkWorkspaceDeps(root);

    const run = createRunner();
    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Item",
        permission: "items:approve",
        read_permission: "items:read",
        rpc: "modelItems",
        root,
        format: "json",
    });
    if (res.isError) throw new Error(`Slice generation failed: ${res.content[0]?.text}`);

    const planRes = await run({ action: "verify-plan", target: "items", root, format: "json" });
    if (planRes.isError) throw new Error(`verify-plan failed: ${planRes.content[0]?.text}`);
    const planPayload = JSON.parse(planRes.content[0]?.text ?? "{}") as {
        ready: boolean;
        files: string[];
        tests: string[];
    };
    expect(planPayload.ready).toBe(true);
    expect(planPayload.files).toContain("src/features/items/items.contracts.ts");
    expect(planPayload.files).toContain("src/features/items/items.commands.ts");
    expect(planPayload.files).toContain("src/features/items/items.module.ts");
    expect(planPayload.tests).toEqual([
        "src/features/items/items.test.ts",
        "web/src/features/items/ItemsPanel.test.ts",
    ]);

    const gitRun = (gitArgs: string[]) => {
        const proc = Bun.spawnSync(["git", "-C", root, ...gitArgs], { stdout: "pipe", stderr: "pipe" });
        if (proc.exitCode !== 0) {
            throw new Error(`git ${gitArgs.join(" ")} failed: ${proc.stderr.toString()}`);
        }
    };
    gitRun(["init"]);
    gitRun(["add", "."]);
    gitRun(["-c", "user.email=test@example.com", "-c", "user.name=Test", "commit", "-m", "init"]);

    // Edit ONLY items.contracts.ts — verify --changed must still detect items module and execute items.test.ts.
    const contractsPath = join(root, "src/features/items/items.contracts.ts");
    const contractsText = await readFile(contractsPath, "utf8");
    await writeFile(contractsPath, `${contractsText}\nexport const ITEMS_CONTRACT_REV = 2 as const;\n`, "utf8");

    const verifyRes = await run({ action: "verify", changed: true, root, format: "json" });
    if (verifyRes.isError) throw new Error(`app verify --changed failed: ${verifyRes.content[0]?.text}`);
    const verifyPayload = JSON.parse(verifyRes.content[0]?.text ?? "{}") as {
        ok: boolean;
        affectedModules: string[];
        tests: string[];
        checks: { focusedTests: { executed: boolean; ok: boolean } };
    };
    expect(verifyPayload.ok).toBe(true);
    expect(verifyPayload.affectedModules).toContain("items");
    expect(verifyPayload.tests).toContain("src/features/items/items.test.ts");
    expect(verifyPayload.tests).toContain("web/src/features/items/ItemsPanel.test.ts");
    expect(verifyPayload.checks.focusedTests.executed).toBe(true);
    expect(verifyPayload.checks.focusedTests.ok).toBe(true);
}, 60_000);

test("full CRUD slice (--ops update,delete + --storage-bucket) and --kind delivery-host pass strict compile, tsc, and generated tests", async () => {
    const root = await createSliceTestWorkspace();
    const run = createRunner();

    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:approve",
        read_permission: "orders:read",
        ops: "list,detail,create,update,delete,approve",
        storage_bucket: "order-attachments",
        root,
        format: "json",
    });
    if (res.isError) throw new Error(`Full CRUD slice failed: ${res.content[0]?.text}`);

    const sqlText = await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8");
    expect(sqlText).toContain('create index if not exists "idx_orders_tenant_id"');
    expect(sqlText).toContain("insert into storage.buckets");
    expect(sqlText).toContain("'order-attachments'");
    expect(sqlText).toContain('"order-attachments_tenant_insert"');

    const precompiled = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        strict: true,
        zmodel: "zenstack/schema.zmodel",
        generateFeatureManifest: true,
    });
    expect(precompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const deliveryRes = await run({
        action: "generate",
        kind: "delivery-host",
        name: "orders-prod",
        root,
        format: "json",
    });
    expect(deliveryRes.isError).toBe(false);
    const deliveryText = await readFile(join(root, "src/delivery-host.ts"), "utf8");
    expect(deliveryText).toContain("createPostgresModelDatabase");
    expect(deliveryText).toContain("createModelHost");
    expect(deliveryText).toContain("createGeneratedSliceDeps");
    expect(deliveryText).toContain("createSupabaseAuthAuthority");

    const compiled = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        strict: true,
        zmodel: "zenstack/schema.zmodel",
        generateFeatureManifest: true,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const slicesGen = await readFile(join(root, "generated/slices.ts"), "utf8");
    expect(slicesGen).toContain("UpdateOrder");
    expect(slicesGen).toContain("DeleteOrder");

    assertStrictTsc(root);

    const testProc = Bun.spawnSync([process.execPath, "test", "src/features/orders/orders.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (testProc.exitCode !== 0) {
        throw new Error(`Full CRUD slice test failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("relational slice (--with-relations), --kind members, and app graduate pass strict compile, tsc, and tests", async () => {
    const root = await createSliceTestWorkspace(`${SAMPLE_ZMODEL}
model OrderItem {
  id String @id
  tenantId String @map("tenant_id")
  orderId String @map("order_id")
  order Order @relation(fields: [orderId], references: [id])
  sku String
  @@map("order_items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
}
`);
    // Provide package.json + web/src/features/registry.ts so graduate & members panel registration execute end-to-end
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "rel-demo", scripts: {}, dependencies: {} }, null, 2));
    await mkdir(join(root, "web/src/features"), { recursive: true });
    await writeFile(join(root, "web/src/features/registry.ts"), `import type { ComponentType } from "react";
export interface SlicePanelRegistration { readonly slug: string; readonly title: string; readonly component: ComponentType<{ readonly userKey: string }>; }
export const SLICE_PANELS: readonly SlicePanelRegistration[] = [];
`);
    await writeFile(join(root, "web/src/App.tsx"), "export function App() { return null; }\n");

    // Link compiler types into root/tsconfig scope by including scripts/**/*.ts too
    await writeFile(join(root, "tsconfig.json"), JSON.stringify({
        compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            experimentalDecorators: true,
            exactOptionalPropertyTypes: true,
            noImplicitOverride: true,
            noPropertyAccessFromIndexSignature: true,
            noUncheckedIndexedAccess: true,
            noFallthroughCasesInSwitch: true,
            forceConsistentCasingInFileNames: true,
            useUnknownInCatchVariables: true,
            skipLibCheck: true,
            noEmit: true,
            types: ["bun"],
        },
        include: ["src/**/*.ts", "scripts/**/*.ts", "generated/**/*.ts"],
    }));

    const run = createRunner();

    const parentRes = await run({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:approve",
        with_relations: true,
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (parentRes.isError) throw new Error(`Parent relational slice failed: ${parentRes.content[0]?.text}`);

    const childRes = await run({
        action: "generate",
        kind: "slice",
        model: "OrderItem",
        permission: "order_items:write",
        ops: "list,detail,create",
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (childRes.isError) throw new Error(`Child relational slice failed: ${childRes.content[0]?.text}`);

    const membersRes = await run({
        action: "generate",
        kind: "members",
        permission: "members:manage",
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (membersRes.isError) throw new Error(`Members slice failed: ${membersRes.content[0]?.text}`);
    expect(existsSync(join(root, "web/src/features/members/MembersPanel.tsx"))).toBe(true);
    const regText = await readFile(join(root, "web/src/features/registry.ts"), "utf8");
    expect(regText).toContain("OrdersPanel");
    expect(regText).toContain("OrderItemsPanel");
    expect(regText).toContain("MembersPanel");

    const precompiled = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        strict: true,
        generateClient: true,
        zmodel: "zenstack/schema.zmodel",
        generateFeatureManifest: true,
    });
    expect(precompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);

    const gradRes = await run({
        action: "graduate",
        target: "managed-pg",
        root,
        format: "json",
    });
    if (gradRes.isError) throw new Error(`Graduate failed: ${gradRes.content[0]?.text}`);
    const gradJson = JSON.parse(gradRes.content[0]!.text) as { ok: boolean; written: string[]; promotedMigrations: string[] };
    expect(gradJson.ok).toBe(true);
    expect(gradJson.written).toContain("src/delivery-host.ts");
    expect(gradJson.written).toContain("scripts/serve-managed.ts");
    expect(gradJson.written).toContain("scripts/seed-managed.ts");
    expect(gradJson.promotedMigrations).toEqual([]);

    const txCmdRes = await run({
        action: "generate",
        kind: "tx-command",
        name: "checkout",
        models: "Order,OrderItem",
        permission: "orders:write",
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (txCmdRes.isError) throw new Error(`tx-command failed: ${txCmdRes.content[0]?.text}`);

    const promoteRes = await run({
        action: "graduate",
        target: "managed-pg",
        promote_candidates: true,
        root,
        format: "json",
    });
    if (promoteRes.isError) throw new Error(`Graduate --promote-candidates failed: ${promoteRes.content[0]?.text}`);
    const promoteJson = JSON.parse(promoteRes.content[0]!.text) as { ok: boolean; promotedMigrations: string[] };
    expect(promoteJson.ok).toBe(true);
    const ordersMigIdx = promoteJson.promotedMigrations.findIndex((p) => p.endsWith("_promote_orders.sql"));
    const orderItemsMigIdx = promoteJson.promotedMigrations.findIndex((p) => p.endsWith("_promote_order_items.sql"));
    expect(ordersMigIdx).toBeGreaterThanOrEqual(0);
    expect(orderItemsMigIdx).toBeGreaterThan(ordersMigIdx);
    const updatedPkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    expect(updatedPkg.scripts?.["seed:managed"]).toContain("scripts/seed-managed.ts");

    const promoteAgainRes = await run({
        action: "graduate",
        target: "managed-pg",
        promote_candidates: true,
        root,
        format: "json",
    });
    expect(promoteAgainRes.isError).not.toBe(true);
    const promoteAgainJson = JSON.parse(promoteAgainRes.content[0]!.text) as { promotedMigrations: string[] };
    expect(promoteAgainJson.promotedMigrations).toEqual([]);

    const compiled = await compileProject({
        rootDir: join(root, "src"),
        outDir: join(root, "generated"),
        strict: true,
        generateClient: true,
        zmodel: "zenstack/schema.zmodel",
        generateFeatureManifest: true,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    const slicesTs = await readFile(join(root, "generated/slices.ts"), "utf8");
    expect(slicesTs).toContain('"membersPort": createMembersSlicePort');
    expect(slicesTs).toContain('"checkout": createTxCommandPort');
    expect(existsSync(join(root, "web/src/features/orders/OrdersPanel.test.ts"))).toBe(true);
    expect(existsSync(join(root, "web/src/features/members/MembersPanel.test.ts"))).toBe(true);

    for (const target of ["orders", "members", "checkout"] as const) {
        const planRes = await run({
            action: "verify-plan",
            target,
            root,
            format: "json",
        });
        if (planRes.isError) throw new Error(`verify-plan (${target}) failed: ${planRes.content[0]?.text}`);
        const planJson = JSON.parse(planRes.content[0]!.text ?? "{}") as { ready: boolean; tests: string[] };
        expect(planJson.ready).toBe(true);
        if (target === "orders") {
            expect(planJson.tests).toContain("web/src/features/orders/OrdersPanel.test.ts");
        } else if (target === "members") {
            expect(planJson.tests).toContain("web/src/features/members/MembersPanel.test.ts");
        }
    }

    assertStrictTsc(root);

    const testProc = Bun.spawnSync([
        process.execPath,
        "test",
        "src/features/order-items/order-items.test.ts",
        "src/features/members/members.test.ts",
        "src/features/checkout/checkout.test.ts",
        "web/src/features/orders/OrdersPanel.test.ts",
        "web/src/features/members/MembersPanel.test.ts",
    ], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    if (testProc.exitCode !== 0) {
        throw new Error(`Relational/Members tests failed:\n${testProc.stdout.toString()}\n${testProc.stderr.toString()}`);
    }
    expect(testProc.exitCode).toBe(0);
}, 60_000);

test("app generate --kind slice in governance starter auto-enables simpleReads and emits DecoratedModelCommand", async () => {
    const root = await createSliceTestWorkspace();
    await writeFile(join(root, "supacloud.config.ts"), `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  governance: "starter",
  commandCapabilities: {
    requirePersistentAdapters: true,
    permission: true,
    rpc: {
      existingRpc: { boundary: "database", transaction: true, idempotency: true, audit: true },
    },
  },
});
`, "utf8");

    const run = createRunner();
    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:write",
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (res.isError) throw new Error(`starter slice failed: ${res.content[0]?.text}`);

    const commandsTs = await readFile(join(root, "src/features/orders/orders.commands.ts"), "utf8");
    expect(commandsTs).toContain("DecoratedModelCommand");
    expect(commandsTs).not.toContain("override readonly name =");
    expect(commandsTs).not.toContain("override readonly auditEvent =");

    const moduleTs = await readFile(join(root, "src/features/orders/orders.module.ts"), "utf8");
    expect(moduleTs).toContain("effect: false");
    expect(moduleTs).toContain("Promise<");
    expect(moduleTs).toContain("STANDARD_GOVERNANCE_ERRORS");

    const loaded = await loadSupacloudConfig(root);
    const compiled = await compileProject(compileOptionsFromConfig(loaded, root));
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    assertStrictTsc(root);
}, 60_000);

test("app generate --kind slice --compact merges server slice into .feature.ts and app split graduates it cleanly", async () => {
    const root = await createSliceTestWorkspace();
    await writeFile(join(root, "supacloud.config.ts"), `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  governance: "starter",
  commandCapabilities: {
    requirePersistentAdapters: true,
    permission: true,
    rpc: {
      existingRpc: { boundary: "database", transaction: true, idempotency: true, audit: true },
    },
  },
});
`, "utf8");

    const run = createRunner();
    const res = await run({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:write",
        compact: true,
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (res.isError) throw new Error(`compact slice failed: ${res.content[0]?.text}`);

    expect(existsSync(join(root, "src/features/orders/orders.feature.ts"))).toBe(true);
    expect(existsSync(join(root, "src/features/orders/orders.commands.ts"))).toBe(false);
    expect(existsSync(join(root, "src/features/orders/orders.module.ts"))).toBe(false);

    const appModBefore = await readFile(join(root, "src/app.module.ts"), "utf8");
    expect(appModBefore).toContain("./features/orders/orders.feature");

    const loaded = await loadSupacloudConfig(root);
    const compactCompiled = await compileProject(compileOptionsFromConfig(loaded, root));
    expect(compactCompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    assertStrictTsc(root);

    const compactTestProc = Bun.spawnSync([process.execPath, "test", "src/features/orders/orders.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    expect(compactTestProc.exitCode).toBe(0);

    const splitRes = await run({
        action: "split",
        target: "orders",
        root,
        format: "json",
    });
    if (splitRes.isError) throw new Error(`app split failed: ${splitRes.content[0]?.text}`);
    const splitJson = JSON.parse(splitRes.content[0]!.text) as { ok: boolean; created: string[]; removed: string[] };
    expect(splitJson.ok).toBe(true);
    expect(existsSync(join(root, "src/features/orders/orders.feature.ts"))).toBe(false);
    expect(existsSync(join(root, "src/features/orders/orders.commands.ts"))).toBe(true);
    expect(existsSync(join(root, "src/features/orders/orders.module.ts"))).toBe(true);

    const splitCompiled = await compileProject(compileOptionsFromConfig(loaded, root));
    expect(splitCompiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    assertStrictTsc(root);

    const splitTestProc = Bun.spawnSync([process.execPath, "test", "src/features/orders/orders.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    expect(splitTestProc.exitCode).toBe(0);
}, 60_000);

test("Day-2 computeZModelSchemaDiff syncs SAMPLE_DEFAULTS in matching slice test and job-slice passes strict tsc", async () => {
    const root = await createSliceTestWorkspace();
    const run = createRunner();
    const sliceRes = await run({
        action: "generate",
        kind: "slice",
        model: "Order",
        permission: "orders:write",
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (sliceRes.isError) throw new Error(`slice failed: ${sliceRes.content[0]?.text}`);

    await mkdir(join(root, "supabase/migrations"), { recursive: true });
    await writeFile(
        join(root, "supabase/migrations/0001_orders.sql"),
        await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8"),
        "utf8",
    );
    const evolvedZmodel = SAMPLE_ZMODEL.replace("  title String", "  title String\n  priority Int?");
    await writeFile(join(root, "zenstack/schema.zmodel"), evolvedZmodel, "utf8");

    const diffRes = await computeZModelSchemaDiff({
        root,
        zmodelPath: "zenstack/schema.zmodel",
        migrationsDir: "supabase/migrations",
        write: true,
    });
    expect(diffRes.ok).toBe(true);
    expect(diffRes.syncedTestFiles).toEqual(["src/features/orders/orders.test.ts"]);
    const updatedOrderTest = await readFile(join(root, "src/features/orders/orders.test.ts"), "utf8");
    expect(updatedOrderTest).toContain('"priority": null');

    const jobRes = await run({
        action: "generate",
        kind: "job-slice",
        name: "nightly-rollup",
        permission: "orders:write",
        register_in: "src/app.module.ts",
        root,
        format: "json",
    });
    if (jobRes.isError) throw new Error(`job-slice failed: ${jobRes.content[0]?.text}`);

    const loaded = await loadSupacloudConfig(root);
    const compiled = await compileProject(compileOptionsFromConfig(loaded, root));
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    assertStrictTsc(root);

    const jobTestProc = Bun.spawnSync([process.execPath, "test", "src/features/nightly-rollup/nightly-rollup.test.ts"], {
        cwd: root,
        stdout: "pipe",
        stderr: "pipe",
    });
    expect(jobTestProc.exitCode).toBe(0);
}, 60_000);
