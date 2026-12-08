import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { compileOptionsFromConfig, compileProject, loadSupacloudConfig } from "@supacloud/compiler";
import type { ToolInvocation, ToolServer } from "../tool-server";
import { initializeAppProject } from "./app-starter";
import { registerAppTools } from "./app-tools";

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
    for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia"]) {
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
    await writeFile(join(root, "supacloud.config.ts"), `export default {
  compiler: {
    effectGovernance: { enabled: true },
    commandCapabilities: {
      requirePersistentAdapters: true,
      permission: true,
      rpc: {
        existingRpc: { boundary: "database", transaction: true, idempotency: true, audit: true },
      },
    },
  },
};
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
    expect(commandsText).toContain("extends ModelCommand<");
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

    const configText = await readFile(join(root, "supacloud.config.ts"), "utf8");
    expect(configText).toContain('zmodel: "zenstack/schema.zmodel"');
    expect(configText).toContain("generateFeatureManifest: true");
    expect(configText).toContain('"modelItems"');

    const loaded = await loadSupacloudConfig(root);
    const compileOpts = compileOptionsFromConfig(loaded, root);
    const compiled = await compileProject({ ...compileOpts, strict: true });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(existsSync(join(root, "generated/feature-manifest.ts"))).toBe(true);
    const manifestText = await readFile(join(root, "generated/feature-manifest.ts"), "utf8");
    expect(manifestText).toContain('"POST /items/"');
    expect(manifestText).toContain('"POST /items/:id/approve"');
    expect(manifestText).toContain('"items.list"');
    expect(manifestText).toContain('"items.detail"');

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
