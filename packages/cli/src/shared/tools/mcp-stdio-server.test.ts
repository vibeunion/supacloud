import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { encodePngRgba, readPngDimensions } from "./preview-snapshot-diff";
import {
    assertNoServiceRoleLeak,
    assertSafeLoopbackLiteUrl,
    createLocalMcpHandler,
    runLocalMcpStdioServer,
} from "./mcp-stdio-server";
import { loadLiteCreateBackend } from "./test-lite-helper.test-fixtures";
import { localMcpConfiguration } from "./mcp-tools";
import { runAppTool } from "./app-tools";

const dirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
    for (const s of servers.splice(0)) s.stop(true);
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function makeTempProject(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "supacloud-mcp-local-"));
    dirs.push(dir);
    await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
    await mkdir(join(dir, "src", "lib"), { recursive: true });
    await writeFile(
        join(dir, "supabase", "migrations", "20260101000000_init.sql"),
        "CREATE TABLE public.tasks (id uuid PRIMARY KEY, user_id uuid NOT NULL);\nALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;\n",
    );
    return dir;
}

function startMockLiteServer() {
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/health") {
                return Response.json({ name: "supacloud-lite", status: "healthy" });
            }
            if (url.pathname === "/auth/v1/health") {
                return Response.json({ version: "v2.0", name: "GoTrue" });
            }
            if (url.pathname === "/_supacloud/studio/api/overview") {
                return Response.json({ status: "healthy", trace_count: 2 });
            }
            if (url.pathname === "/_supacloud/studio/api/services") {
                return Response.json({ services: [{ name: "web", status: "running", pid: 1234 }] });
            }
            if (url.pathname === "/_supacloud/debug/schema") {
                return Response.json({
                    schema: url.searchParams.get("schema") ?? "public",
                    tables: [{ schema: "public", table: "tasks", rlsEnabled: true, policies: [] }],
                    missingRlsTables: [],
                    warnings: [],
                });
            }
            if (url.pathname === "/_supacloud/debug/apply-migrations" && req.method === "POST") {
                const body = (await req.json()) as { migrations: Array<{ name: string }> };
                return Response.json({
                    applied: body.migrations.map((m) => m.name),
                    types: "export type Database = { public: { Tables: { tasks: { Row: { id: string } } } } }\n",
                    rlsSummary: { schema: "public", tables: [{ table: "tasks" }], missingRlsTables: [], warnings: [] },
                });
            }
            if (url.pathname === "/_supacloud/debug/errors") {
                return Response.json({
                    serverLogs: [{ level: "error", msg: "POST /rest/v1/tasks -> 403" }],
                    failedTraces: [{ status: 403, path: "/rest/v1/tasks" }],
                    rlsDiagnostics: [{ reason: "rls_denied_42501", table: "tasks" }],
                    appHostServices: [{ name: "web", status: "running", stderrLines: ["[stderr] warning"] }],
                });
            }
            if (url.pathname === "/_supacloud/debug/traces") {
                return Response.json({
                    traces: [{ traceId: "trace-1", method: "POST", path: "/api/orders", status: 200 }],
                });
            }
            if (url.pathname === "/_supacloud/debug/test-as-user" && req.method === "POST") {
                const body = (await req.json()) as { role: string; userId?: string; path: string; target?: string; appUrl?: string };
                return Response.json({
                    status: 200,
                    ok: true,
                    target: body.target ?? "lite",
                    appUrl: body.appUrl ?? null,
                    role: body.role,
                    userId: body.userId ?? null,
                    body: [],
                    traceId: "trace-123",
                    spans: [],
                    rlsDiagnostic: { reason: "rls_filtered_empty" },
                });
            }
            if (url.pathname === "/_supacloud/debug/rls-matrix" && req.method === "POST") {
                return Response.json({ passed: true, total: 3, failedCount: 0, results: [] });
            }
            if (url.pathname === "/_supacloud/debug/checkpoints/capture" && req.method === "POST") {
                return Response.json({
                    format: "supacloud-logical-db-checkpoint",
                    version: 1,
                    capturedAt: "2026-12-08T00:00:00.000Z",
                    schema: "public",
                    migrations: [{ version: "20260101000000", name: "init", statements: null }],
                    tables: [{ schema: "public", table: "tasks", columns: ["id"], rows: [{ id: "1" }] }],
                });
            }
            if (url.pathname === "/_supacloud/debug/checkpoints/restore" && req.method === "POST") {
                return Response.json({ restoredTables: 1, restoredRows: 1 });
            }
            return Response.json({ error: "not found" }, { status: 404 });
        },
    });
    servers.push(server);
    return server.url.origin;
}

test("localMcpConfiguration emits stdio config without Management API context", () => {
    const config = localMcpConfiguration({ projectDir: "/tmp/demo-app" });
    expect(config).toMatchObject({
        scope: "local_workspace",
        transport: "stdio",
        lite_url: "http://127.0.0.1:54321",
        safety: { service_role_exposed: false, loopback_only: true },
    });
    expect(Array.isArray(config.tools)).toBe(true);
    expect((config.tools as string[]).length).toBe(25);
    expect(config.tools).toContain("app_generate_tx_command");
    expect(config.tools).toContain("app_generate_job_slice");
    expect(config.tools).toContain("app_graduate");
    expect(config.tools).toContain("app_heal");
    expect(config.tools).toContain("hosted_smoke_check");
    expect(config.tools).toContain("preview_snapshot");
    expect(config.tools).toContain("app_adopt_sql");
    expect(config.tools).toContain("app_sync_manifest");
});

test("rejects non-loopback lite URLs and service_role JWT leaks", () => {
    expect(() => assertSafeLoopbackLiteUrl("https://evil.example.com")).toThrow();
    expect(() => assertSafeLoopbackLiteUrl("http://10.0.0.5:54321")).toThrow();
    expect(assertSafeLoopbackLiteUrl("http://127.0.0.1:54321")).toBe("http://127.0.0.1:54321");

    const fakeServiceJwt = [
        Buffer.from('{"alg":"HS256","typ":"JWT"}').toString("base64url"),
        Buffer.from('{"role":"service_role","ref":"local"}').toString("base64url"),
        "sig1234567890",
    ].join(".");
    expect(() => assertNoServiceRoleLeak(`token=${fakeServiceJwt}`)).toThrow(/service_role/);
});

test("JSON-RPC stdio server exposes all 7 tools and executes workflows safely", async () => {
    const projectDir = await makeTempProject();
    const liteUrl = startMockLiteServer();

    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (c: Buffer) => chunks.push(c.toString("utf8")));

    const done = runLocalMcpStdioServer({ projectDir, liteUrl, input, output });

    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "db_schema_and_rls", arguments: {} } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "debug_recent_errors", arguments: { limit: 10 } } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "test_request_as_user", arguments: { path: "/rest/v1/tasks", role: "service_role" } } })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "preflight_hosted_compat", arguments: {} } })}\n`);
    input.end();

    await done;

    const lines = chunks.join("").trim().split("\n").map((line) => JSON.parse(line) as { id: number; result?: Record<string, unknown> });
    // Notification produced no line -> 5 responses
    expect(lines.map((l) => l.id)).toEqual([1, 2, 3, 4, 5, 6]);

    const toolsList = lines[1]!.result as { tools: Array<{ name: string }> };
    expect(toolsList.tools.map((t) => t.name)).toEqual([
        "project_status_and_handoff",
        "db_schema_and_rls",
        "db_apply_migration_and_gen_types",
        "debug_recent_errors",
        "test_request_as_user",
        "run_rls_matrix",
        "preflight_hosted_compat",
        "checkpoint_create",
        "checkpoint_list",
        "checkpoint_rollback",
        "app_context",
        "app_generate_slice",
        "app_doctor",
        "app_fix",
        "app_verify",
        "app_schema_diff",
        "preview_check",
        "app_generate_tx_command",
        "app_generate_job_slice",
        "app_graduate",
        "app_heal",
        "hosted_smoke_check",
        "preview_snapshot",
        "app_adopt_sql",
        "app_sync_manifest",
    ]);

    const schemaResult = JSON.parse(((lines[2]!.result!.content as Array<{ text: string }>)[0]!).text) as { schema: string; missingRlsTables: string[] };
    expect(schemaResult.schema).toBe("public");
    expect(schemaResult.missingRlsTables).toEqual([]);

    const errorsResult = JSON.parse(((lines[3]!.result!.content as Array<{ text: string }>)[0]!).text) as { rlsDiagnostics: Array<{ reason: string }> };
    expect(errorsResult.rlsDiagnostics[0]!.reason).toBe("rls_denied_42501");

    // service_role rejected
    expect(lines[4]!.result!.isError).toBe(true);
    expect(((lines[4]!.result!.content as Array<{ text: string }>)[0]!).text).toContain("service_role");

    const preflightResult = JSON.parse(((lines[5]!.result!.content as Array<{ text: string }>)[0]!).text) as { ok: boolean; blockers: unknown[] };
    expect(preflightResult.ok).toBe(true);
    expect(preflightResult.blockers).toEqual([]);
});

test("db_apply_migration_and_gen_types writes forward migration, updates database.types.ts, and blocks path traversal", async () => {
    const projectDir = await makeTempProject();
    const liteUrl = startMockLiteServer();
    const handler = createLocalMcpHandler({
        projectDir,
        liteUrl,
        runLiteCli: async () => ({
            exitCode: 0,
            stdout: JSON.stringify({ url: liteUrl, anon_key: "anon.jwt.token", next: [] }),
            stderr: "",
        }),
    });

    const handoffRes = await handler.callTool("project_status_and_handoff", {});
    expect(handoffRes.isError).toBeUndefined();
    expect(handoffRes.content[0]!.text).toContain("anon.jwt.token");

    const applyRes = await handler.callTool("db_apply_migration_and_gen_types", {
        sql: "ALTER TABLE public.tasks ADD COLUMN done boolean DEFAULT false;",
        migration_name: "add_done",
    });
    expect(applyRes.isError).toBeUndefined();
    const parsedApply = JSON.parse(applyRes.content[0]!.text) as {
        createdMigrationPath: string;
        typesOutputPath: string;
        rlsOk: boolean;
    };
    expect(parsedApply.createdMigrationPath).toMatch(/^supabase\/migrations\/\d{14}_add_done\.sql$/);
    expect(parsedApply.typesOutputPath).toBe("src/lib/database.types.ts");
    expect(parsedApply.rlsOk).toBe(true);
    expect(await readFile(join(projectDir, "src/lib/database.types.ts"), "utf8")).toContain("export type Database");

    await expect(
        handler.callTool("db_apply_migration_and_gen_types", { types_output: "../../escape.ts" }),
    ).rejects.toThrow(/inside project directory/);

    const matrixRes = await handler.callTool("run_rls_matrix", {});
    expect(matrixRes.isError).toBeUndefined();
    expect(JSON.parse(matrixRes.content[0]!.text)).toMatchObject({ mode: "lite_rls_matrix", passed: true, total: 3 });
});

test("checkpoint_create, checkpoint_list, and checkpoint_rollback revert Git code and trigger Lite DB restore", async () => {
    const projectDir = await makeTempProject();
    const liteUrl = startMockLiteServer();
    Bun.spawnSync(["git", "-C", projectDir, "init"], { stdout: "ignore", stderr: "ignore" });
    Bun.spawnSync(["git", "-C", projectDir, "config", "user.email", "test@supacloud.local"], { stdout: "ignore", stderr: "ignore" });
    Bun.spawnSync(["git", "-C", projectDir, "config", "user.name", "Test"], { stdout: "ignore", stderr: "ignore" });
    await writeFile(join(projectDir, "src", "App.tsx"), "export const v = 1;\n");
    Bun.spawnSync(["git", "-C", projectDir, "add", "."], { stdout: "ignore", stderr: "ignore" });
    Bun.spawnSync(["git", "-C", projectDir, "commit", "-m", "init"], { stdout: "ignore", stderr: "ignore" });

    const handler = createLocalMcpHandler({ projectDir, liteUrl });
    const cpRes = await handler.callTool("checkpoint_create", { label: "v1 checkpoint", turn_id: "t1" });
    expect(cpRes.isError).toBeUndefined();
    const cp = JSON.parse(cpRes.content[0]!.text) as { id: string; dbMode: string; tablesCount: number; totalRows: number };
    expect(cp.dbMode).toBe("logical_db");
    expect(cp.tablesCount).toBe(1);
    expect(cp.totalRows).toBe(1);

    await writeFile(join(projectDir, "src", "App.tsx"), "export const v = 2;\n");

    const listRes = await handler.callTool("checkpoint_list", {});
    const listed = JSON.parse(listRes.content[0]!.text) as { total: number };
    expect(listed.total).toBe(1);

    const rollbackRes = await handler.callTool("checkpoint_rollback", { checkpoint_id: cp.id });
    expect(rollbackRes.isError).toBeUndefined();
    const rolled = JSON.parse(rollbackRes.content[0]!.text) as {
        restoredFiles: boolean;
        restoredDb: boolean;
        restoredTables: number;
        restoredRows: number;
        safetyCheckpoint: { label: string } | null;
    };
    expect(rolled.restoredFiles).toBe(true);
    expect(rolled.restoredDb).toBe(true);
    expect(rolled.restoredTables).toBe(1);
    expect(rolled.restoredRows).toBe(1);
    expect(rolled.safetyCheckpoint?.label).toBe(`pre-rollback:${cp.id}`);
    expect(await readFile(join(projectDir, "src", "App.tsx"), "utf8")).toBe("export const v = 1;\n");
});

test("MCP exposes app_context, app_generate_slice, app_doctor, app_fix, app_verify, app_schema_diff and test_request_as_user app target", async () => {
    const projectDir = await mkdtemp(join(tmpdir(), "supacloud-mcp-app-"));
    dirs.push(projectDir);
    await runAppTool({ action: "init", root: projectDir, name: "mcp-demo" });
    await mkdir(join(projectDir, "zenstack"), { recursive: true });
    await writeFile(join(projectDir, "zenstack/schema.zmodel"), `datasource db {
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
model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
}
`);
    await writeFile(join(projectDir, "src/env-sample.ts"), "export const flag = process.env.DEMO_FLAG;\n");

    const liteUrl = startMockLiteServer();
    const handler = createLocalMcpHandler({ projectDir, liteUrl });

    const reqAsUserRes = await handler.callTool("test_request_as_user", {
        path: "/orders",
        target: "app",
        app_url: "http://127.0.0.1:3000",
        role: "authenticated",
        user_id: "user-1",
    });
    expect(reqAsUserRes.isError).toBeUndefined();
    expect(JSON.parse(reqAsUserRes.content[0]!.text)).toMatchObject({
        ok: true,
        target: "app",
        appUrl: "http://127.0.0.1:3000",
        role: "authenticated",
        userId: "user-1",
    });

    const ctxRes = await handler.callTool("app_context", {});
    expect(ctxRes.isError).toBeUndefined();
    const ctxPayload = JSON.parse(ctxRes.content[0]!.text) as { modules?: unknown };
    expect(ctxPayload.modules).toBeDefined();

    const diffRes = await handler.callTool("app_schema_diff", { write: false });
    expect(diffRes.isError).toBeUndefined();
    expect(JSON.parse(diffRes.content[0]!.text)).toMatchObject({
        ok: true,
        hasChanges: true,
        addedTables: ["public.orders"],
    });

    const sliceRes = await handler.callTool("app_generate_slice", {
        model: "Order",
        permission: "orders:approve",
        ops: "list,detail,create,update,delete,approve",
        storage_bucket: "order-files",
        dry_run: true,
    });
    expect(sliceRes.isError).toBeUndefined();
    const slicePayload = JSON.parse(sliceRes.content[0]!.text) as { changes: Array<{ path: string; content: string }> };
    expect(slicePayload.changes.some((c) => c.path === "web/src/features/orders/OrdersPanel.tsx")).toBe(true);
    expect(slicePayload.changes.some((c) => c.path === "web/src/features/registry.ts")).toBe(true);
    const panelChange = slicePayload.changes.find((c) => c.path === "web/src/features/orders/OrdersPanel.tsx")!;
    expect(panelChange.content).toContain("api.orders");
    expect(panelChange.content).toContain("order-files");

    // preview_check verifies running loopback web HTML + api /health + Lite debug diagnostics
    const webServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch() {
            return new Response('<!doctype html><html><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>', {
                headers: { "content-type": "text/html" },
            });
        },
    });
    servers.push(webServer);
    const apiServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            return new URL(req.url).pathname === "/health"
                ? Response.json({ ok: true })
                : Response.json({ error: "not found" }, { status: 404 });
        },
    });
    servers.push(apiServer);

    const previewOkRes = await handler.callTool("preview_check", {
        web_url: webServer.url.origin,
        api_url: apiServer.url.origin,
        limit: 10,
    });
    expect(previewOkRes.isError).toBeUndefined();
    const previewOk = JSON.parse(previewOkRes.content[0]!.text) as {
        ok: boolean;
        liteReachable: boolean;
        web: { ok: boolean; status: number; hasViteErrorOverlay: boolean; hasRootMount: boolean };
        api: { ok: boolean; status: number };
    };
    expect(previewOk.ok).toBe(true);
    expect(previewOk.liteReachable).toBe(true);
    expect(previewOk.web.ok).toBe(true);
    expect(previewOk.web.hasRootMount).toBe(true);
    expect(previewOk.web.hasViteErrorOverlay).toBe(false);
    expect(previewOk.api.ok).toBe(true);

    // Reject non-loopback preview_check targets
    await expect(handler.callTool("preview_check", { web_url: "https://remote.example.com" })).rejects.toThrow(/loopback/);

    const doctorRes = await handler.callTool("app_doctor", {});
    const doctorPayload = JSON.parse(doctorRes.content[0]!.text) as { fixPlan: Array<{ code: string }> };
    const envFixIdx = doctorPayload.fixPlan.findIndex((f) => f.code === "VIBECODING_ENV_INDEX_ACCESS");
    expect(envFixIdx).toBeGreaterThanOrEqual(0);

    const fixPreview = await handler.callTool("app_fix", { fix_index: envFixIdx, write: false });
    expect(fixPreview.isError).toBeUndefined();
    const fixPreviewJson = JSON.parse(fixPreview.content[0]!.text) as { written: boolean; preview: string; changed: boolean };
    expect(fixPreviewJson.written).toBe(false);
    expect(fixPreviewJson.changed).toBe(true);
    expect(fixPreviewJson.preview).toContain('process.env["DEMO_FLAG"]');
    expect(await readFile(join(projectDir, "src/env-sample.ts"), "utf8")).toContain("process.env.DEMO_FLAG");

    const graduatePreview = await handler.callTool("app_graduate", { target: "managed-pg", dry_run: true });
    expect(graduatePreview.isError).toBeUndefined();
    const graduatePayload = JSON.parse(graduatePreview.content[0]!.text) as { ok: boolean; dryRun: boolean; written: string[] };
    expect(graduatePayload.ok).toBe(true);
    expect(graduatePayload.dryRun).toBe(true);
    expect(graduatePayload.written).toContain("scripts/serve-managed.ts");
    expect(graduatePayload.written).toContain("scripts/seed-managed.ts");
});

test("MCP server advertises and reads live resources with subscribe/unsubscribe change notifications", async () => {
    const projectDir = await makeTempProject();
    let errorCount = 1;
    const notifications: Array<Record<string, unknown>> = [];
    const customFetch = (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
        if (url.pathname === "/_supacloud/debug/errors") {
            return Response.json({
                previewErrors: errorCount > 0 ? [{ kind: "runtime", message: `err-${errorCount}` }] : [],
                failedTraces: [],
                rlsDiagnostics: [],
                appHostServices: [],
            });
        }
        if (url.pathname === "/_supacloud/debug/traces") {
            return Response.json({ traces: [{ id: "tr-1", status: 200 }] });
        }
        return Response.json({ error: "not found" }, { status: 404 });
    }) as typeof fetch;

    const handler = createLocalMcpHandler({
        projectDir,
        liteUrl: "http://127.0.0.1:54321",
        fetchFn: customFetch,
        onNotification: (note) => notifications.push(note),
    });

    const initRes = await handler.handleJsonRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    expect((initRes?.result as { capabilities?: { resources?: { subscribe?: boolean } } })?.capabilities?.resources?.subscribe).toBe(true);

    const listRes = await handler.handleJsonRpcMessage({ jsonrpc: "2.0", id: 2, method: "resources/list", params: {} });
    const resources = (listRes?.result as { resources: Array<{ uri: string }> }).resources;
    expect(resources.map((r) => r.uri)).toEqual([
        "supacloud://local/preview-errors",
        "supacloud://local/traces",
        "supacloud://local/doctor",
    ]);

    for (const uri of ["supacloud://local/preview-errors", "supacloud://local/traces", "supacloud://local/doctor"]) {
        const readRes = await handler.handleJsonRpcMessage({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri } });
        const contents = (readRes?.result as { contents: Array<{ uri: string; text: string }> }).contents;
        expect(contents[0]?.uri).toBe(uri);
        expect(contents[0]?.text.length).toBeGreaterThan(2);
    }

    const unknownRead = await handler.handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "supacloud://local/unknown" },
    });
    expect((unknownRead?.error as { code?: number })?.code).toBe(-32602);

    const subRes = await handler.handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 5,
        method: "resources/subscribe",
        params: { uri: "supacloud://local/preview-errors" },
    });
    expect(subRes?.error).toBeUndefined();
    expect(handler.subscribedResources()).toEqual(["supacloud://local/preview-errors"]);

    // Unchanged payload emits no notification
    expect(await handler.pollSubscribedResources()).toEqual([]);
    expect(notifications).toEqual([]);

    // Mutate error payload -> poll detects change and emits notifications/resources/updated
    errorCount = 2;
    expect(await handler.pollSubscribedResources()).toEqual(["supacloud://local/preview-errors"]);
    expect(notifications).toEqual([{
        jsonrpc: "2.0",
        method: "notifications/resources/updated",
        params: { uri: "supacloud://local/preview-errors" },
    }]);

    await handler.handleJsonRpcMessage({
        jsonrpc: "2.0",
        id: 6,
        method: "resources/unsubscribe",
        params: { uri: "supacloud://local/preview-errors" },
    });
    expect(handler.subscribedResources()).toEqual([]);
    errorCount = 3;
    expect(await handler.pollSubscribedResources()).toEqual([]);
    expect(notifications.length).toBe(1);
    handler.dispose();
});

test("MCP server pushes event-driven updates via live Lite SSE and fs.watch without polling", async () => {
    const createBackend = await loadLiteCreateBackend();
    const projectDir = await makeTempProject();
    const backend = await createBackend({ host: "127.0.0.1", log: () => {} });
    const liteHttpServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: (req) => backend.fetch(req),
    });
    servers.push(liteHttpServer);

    const notifications: Array<Record<string, unknown>> = [];
    const handler = createLocalMcpHandler({
        projectDir,
        liteUrl: liteHttpServer.url.origin,
        onNotification: (note) => notifications.push(note),
    });

    try {
        await handler.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 1,
            method: "resources/subscribe",
            params: { uri: "supacloud://local/preview-errors" },
        });
        await handler.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 2,
            method: "resources/subscribe",
            params: { uri: "supacloud://local/doctor" },
        });

        // Wait briefly so SSE + fs.watch handles settle, then trigger real runtime + filesystem events
        await new Promise((r) => setTimeout(r, 80));

        await backend.fetch("http://127.0.0.1/_supacloud/debug/preview-telemetry", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ event: { kind: "runtime_exception", message: "Push telemetry error" } }),
        });

        await writeFile(
            join(projectDir, "src/lib/push-env.ts"),
            "export const pushedFlag = process.env.PUSH_ENV_FLAG;\n",
            "utf8",
        );

        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
            const seenUris = new Set(
                notifications
                    .filter((n) => n.method === "notifications/resources/updated")
                    .map((n) => (n.params as { uri?: string } | undefined)?.uri),
            );
            if (seenUris.has("supacloud://local/preview-errors") && seenUris.has("supacloud://local/doctor")) {
                break;
            }
            await new Promise((r) => setTimeout(r, 40));
        }

        const pushedUris = notifications.map((n) => (n.params as { uri?: string } | undefined)?.uri);
        expect(pushedUris).toContain("supacloud://local/preview-errors");
        expect(pushedUris).toContain("supacloud://local/doctor");
    } finally {
        handler.dispose();
        await backend.close();
    }
}, 20_000);

test("MCP server exposes app_heal, hosted_smoke_check, and preview_snapshot with loopback safety", async () => {
    const projectDir = await makeTempProject();
    await mkdir(join(projectDir, "generated"), { recursive: true });
    await writeFile(
        join(projectDir, "generated/app.manifest.json"),
        JSON.stringify({
            modules: [{ controllers: [{ path: "/tasks", routes: [{ method: "GET", path: "" }] }] }],
        }),
        "utf8",
    );
    await writeFile(
        join(projectDir, "src/lib/leaky-env.ts"),
        "export const sampleFlag = process.env.SAMPLE_FLAG ?? '';\n",
        "utf8",
    );

    const apiServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            const url = new URL(req.url);
            if (url.pathname === "/health") return Response.json({ status: "healthy" });
            if (url.pathname === "/tasks") return Response.json({ error: "unauthorized" }, { status: 401 });
            return Response.json({ error: "not_found" }, { status: 404 });
        },
    });
    servers.push(apiServer);

    const liteUrl = startMockLiteServer();
    const capturedUrls: string[] = [];
    const handler = createLocalMcpHandler({
        projectDir,
        liteUrl,
        capturePreviewSnapshot: async ({ url, screenshotPath }) => {
            capturedUrls.push(url);
            return {
                ok: true,
                available: true,
                title: "SupaCloud Preview",
                bodyTextSnippet: "Orders Ready",
                consoleErrors: [],
                pageErrors: [],
                screenshotPath,
            };
        },
    });

    const healRes = await handler.callTool("app_heal", { write: true, max_rounds: 2 });
    expect(healRes.isError).toBeUndefined();
    const healJson = JSON.parse(healRes.content[0]!.text) as { ok: boolean; converged: boolean };
    expect(healJson.ok).toBe(true);
    expect(healJson.converged).toBe(true);

    const smokeRes = await handler.callTool("hosted_smoke_check", {
        api_url: apiServer.url.origin,
        lite_url: liteUrl,
    });
    expect(smokeRes.isError).toBeUndefined();
    const smokeJson = JSON.parse(smokeRes.content[0]!.text) as { ok: boolean; targetKind: string };
    expect(smokeJson.ok).toBe(true);
    expect(smokeJson.targetKind).toBe("local-lite");

    const snapRes = await handler.callTool("preview_snapshot", {
        url: "http://127.0.0.1:5173/orders",
        name: "orders-view",
    });
    expect(snapRes.isError).toBeUndefined();
    const snapJson = JSON.parse(snapRes.content[0]!.text) as {
        ok: boolean;
        relativeScreenshotPath: string;
        bodyTextSnippet: string;
    };
    expect(snapJson.ok).toBe(true);
    expect(snapJson.bodyTextSnippet).toBe("Orders Ready");
    expect(snapJson.relativeScreenshotPath.startsWith(".supacloud/preview-snapshots/orders-view-")).toBe(true);
    expect(capturedUrls).toEqual(["http://127.0.0.1:5173"]);

    await expect(
        handler.callTool("preview_snapshot", { url: "https://example.com" }),
    ).rejects.toThrow("loopback");

    handler.dispose();
});

test("MCP server supports app_generate_job_slice and preview_snapshot blank-screen + baseline regression diffing", async () => {
    const projectDir = await makeTempProject();
    const liteUrl = startMockLiteServer();

    let mode: "blank" | "healthy" | "regressed" = "blank";
    const handler = createLocalMcpHandler({
        projectDir,
        liteUrl,
        capturePreviewSnapshot: async ({ screenshotPath }) => {
            if (mode === "blank") {
                return {
                    ok: true,
                    available: true,
                    title: "Blank App",
                    bodyTextSnippet: "",
                    consoleErrors: [],
                    pageErrors: [],
                    screenshotPath,
                    testIds: [],
                    screenshotBytes: 64,
                    screenshotSha256: "blank000",
                    width: 1280,
                    height: 720,
                };
            }
            if (mode === "healthy") {
                return {
                    ok: true,
                    available: true,
                    title: "Orders Workspace",
                    bodyTextSnippet: "Orders Workspace Dashboard Ready with interactive filters and table rows",
                    consoleErrors: [],
                    pageErrors: [],
                    screenshotPath,
                    testIds: ["slice-panel", "slice-table"],
                    screenshotBytes: 1024,
                    screenshotSha256: "healthy111",
                    width: 1280,
                    height: 720,
                };
            }
            return {
                ok: true,
                available: true,
                title: "Orders Workspace",
                bodyTextSnippet: "Broken",
                consoleErrors: ["TypeError: undefined is not a function"],
                pageErrors: [],
                screenshotPath,
                testIds: ["slice-panel"],
                screenshotBytes: 512,
                screenshotSha256: "broken222",
                width: 1280,
                height: 720,
            };
        },
    });

    const jobSliceRes = await handler.callTool("app_generate_job_slice", {
        name: "reports",
        permission: "reports:run",
        read_permission: "reports:read",
        frontend: "react",
        dry_run: true,
    });
    expect(jobSliceRes.isError).toBeUndefined();
    const jobSlicePayload = JSON.parse(jobSliceRes.content[0]!.text) as { changes: Array<{ path: string; content: string }> };
    expect(jobSlicePayload.changes.some((c) => c.path.includes("reports.job.ts"))).toBe(true);
    expect(jobSlicePayload.changes.some((c) => c.path.includes("ReportsPanel.tsx"))).toBe(true);
    expect(jobSlicePayload.changes.some((c) => c.path === "db/migration-candidates/background_job_runs.sql")).toBe(true);

    // 1. Blank screen fails closed and does NOT persist a baseline
    const blankRes = await handler.callTool("preview_snapshot", {
        url: "http://127.0.0.1:5173/orders",
        name: "orders-smoke",
        save_baseline: true,
    });
    expect(blankRes.isError).toBe(true);
    const blankJson = JSON.parse(blankRes.content[0]!.text) as {
        ok: boolean;
        screenHealth: { isBlank: boolean };
        savedBaselinePath?: string;
    };
    expect(blankJson.ok).toBe(false);
    expect(blankJson.screenHealth.isBlank).toBe(true);
    expect(blankJson.savedBaselinePath).toBeUndefined();

    // 2. Healthy snapshot saves baseline
    mode = "healthy";
    const healthyRes = await handler.callTool("preview_snapshot", {
        url: "http://127.0.0.1:5173/orders",
        name: "orders-smoke",
        save_baseline: true,
    });
    expect(healthyRes.isError).toBeUndefined();
    const healthyJson = JSON.parse(healthyRes.content[0]!.text) as {
        ok: boolean;
        savedBaselinePath?: string;
    };
    expect(healthyJson.ok).toBe(true);
    expect(healthyJson.savedBaselinePath).toBe(".supacloud/preview-snapshots/baselines/orders-smoke.json");

    // 3. Regressed snapshot diffs automatically against saved baseline and fails closed
    mode = "regressed";
    const regressedRes = await handler.callTool("preview_snapshot", {
        url: "http://127.0.0.1:5173/orders",
        name: "orders-smoke",
    });
    expect(regressedRes.isError).toBe(true);
    const regressedJson = JSON.parse(regressedRes.content[0]!.text) as {
        ok: boolean;
        comparison?: { regressed: boolean; missingTestIds: string[]; newErrorCountDelta: number };
    };
    expect(regressedJson.ok).toBe(false);
    expect(regressedJson.comparison?.regressed).toBe(true);
    expect(regressedJson.comparison?.missingTestIds).toEqual(["slice-table"]);
    expect(regressedJson.comparison?.newErrorCountDelta).toBe(1);

    // 4. Real PNG baseline save + within-tolerance diff passes + large pixel diff fails closed
    const makeTestPng = (changedPixels: number): Uint8Array => {
        const w = 10;
        const h = 10;
        const rgba = new Uint8Array(w * h * 4);
        for (let i = 0; i < w * h; i += 1) {
            const p = i * 4;
            if (i < changedPixels) {
                rgba[p] = 250;
                rgba[p + 1] = 20;
                rgba[p + 2] = 40;
                rgba[p + 3] = 255;
            } else {
                rgba[p] = 15;
                rgba[p + 1] = 30;
                rgba[p + 2] = 60;
                rgba[p + 3] = 255;
            }
        }
        return encodePngRgba(w, h, rgba);
    };

    let changedPixels = 0;
    const pixelHandler = createLocalMcpHandler({
        projectDir,
        liteUrl,
        capturePreviewSnapshot: async ({ screenshotPath }) => {
            await mkdir(dirname(screenshotPath), { recursive: true });
            await writeFile(screenshotPath, makeTestPng(changedPixels));
            return {
                ok: true,
                available: true,
                title: "Pixel Preview",
                bodyTextSnippet: "Orders Workspace Dashboard Ready with interactive filters and table rows",
                consoleErrors: [],
                pageErrors: [],
                screenshotPath,
                testIds: ["slice-panel", "slice-table"],
            };
        },
    });

    const savedPixelBase = await pixelHandler.callTool("preview_snapshot", {
        url: "http://127.0.0.1:5173/orders",
        name: "pixel-smoke",
        save_baseline: true,
    });
    expect(savedPixelBase.isError).toBeUndefined();
    expect(existsSync(join(projectDir, ".supacloud/preview-snapshots/baselines/pixel-smoke.png"))).toBe(true);

    changedPixels = 3; // 3% within 5% max_pixel_diff_ratio
    const minorDiffRes = await pixelHandler.callTool("preview_snapshot", {
        url: "http://127.0.0.1:5173/orders",
        name: "pixel-smoke",
        max_pixel_diff_ratio: 0.05,
    });
    expect(minorDiffRes.isError).toBeUndefined();
    const minorDiffJson = JSON.parse(minorDiffRes.content[0]!.text) as {
        ok: boolean;
        comparison?: {
            regressed: boolean;
            pixelDiffPercentage?: number;
            diffImagePath?: string;
        };
    };
    expect(minorDiffJson.ok).toBe(true);
    expect(minorDiffJson.comparison?.regressed).toBe(false);
    expect(minorDiffJson.comparison?.pixelDiffPercentage).toBe(3);
    expect(minorDiffJson.comparison?.diffImagePath).toBeDefined();
    expect(readPngDimensions(await readFile(join(projectDir, minorDiffJson.comparison!.diffImagePath!)))).toEqual({ width: 10, height: 10 });

    changedPixels = 20; // 20% exceeds 5%
    const majorDiffRes = await pixelHandler.callTool("preview_snapshot", {
        url: "http://127.0.0.1:5173/orders",
        name: "pixel-smoke",
        max_pixel_diff_ratio: 0.05,
    });
    expect(majorDiffRes.isError).toBe(true);
    const majorDiffJson = JSON.parse(majorDiffRes.content[0]!.text) as {
        ok: boolean;
        comparison?: { regressed: boolean; pixelDiffPercentage?: number };
    };
    expect(majorDiffJson.ok).toBe(false);
    expect(majorDiffJson.comparison?.regressed).toBe(true);
    expect(majorDiffJson.comparison?.pixelDiffPercentage).toBe(20);

    pixelHandler.dispose();
    handler.dispose();
});

test("MCP server dynamically exposes supacloud://project/* resources, MCP prompts, and live project resource update notifications", async () => {
    const projectDir = await makeTempProject();
    const notifications: Array<Record<string, unknown>> = [];
    const customFetch = (async () =>
        new Response(JSON.stringify({ traces: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch;

    const handler = createLocalMcpHandler({
        projectDir,
        liteUrl: "http://127.0.0.1:54321",
        fetchFn: customFetch,
        onNotification: (note) => notifications.push(note),
    });

    try {
        const initRes = await handler.handleJsonRpcMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
        const caps = (initRes?.result as { capabilities?: Record<string, unknown> })?.capabilities;
        expect(caps?.["prompts"]).toEqual({});

        // 1) MCP Prompts list & get
        const promptsListRes = await handler.handleJsonRpcMessage({ jsonrpc: "2.0", id: 2, method: "prompts/list", params: {} });
        const promptNames = ((promptsListRes?.result as { prompts: Array<{ name: string }> }).prompts).map((p) => p.name);
        expect(promptNames).toEqual(["evolve_zmodel_feature", "diagnose_rls_denial", "add_governed_command"]);

        const promptGetRes = await handler.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 3,
            method: "prompts/get",
            params: { name: "evolve_zmodel_feature", arguments: { model: "PurchaseOrder", permission: "orders:approve" } },
        });
        const promptMsg = ((promptGetRes?.result as { messages: Array<{ content: { text: string } }> }).messages)[0]?.content.text ?? "";
        expect(promptMsg).toContain("PurchaseOrder");
        expect(promptMsg).toContain("orders:approve");
        expect(promptMsg).toContain("supacloud://project/ai-digest");

        const unknownPrompt = await handler.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 4,
            method: "prompts/get",
            params: { name: "nonexistent_prompt" },
        });
        expect((unknownPrompt?.error as { code?: number })?.code).toBe(-32602);

        // 2) Subscribe to supacloud://project/ai-digest BEFORE file is compiled -> graceful placeholder, then live update push!
        const subBeforeCompile = await handler.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 5,
            method: "resources/subscribe",
            params: { uri: "supacloud://project/ai-digest" },
        });
        expect(subBeforeCompile?.error).toBeUndefined();

        await mkdir(join(projectDir, ".supacloud"), { recursive: true });
        await mkdir(join(projectDir, "generated"), { recursive: true });
        await writeFile(join(projectDir, ".supacloud/ai-digest.md"), "# SupaCloud AI Vibecoding Digest\n- PurchaseOrder\n", "utf8");
        await writeFile(join(projectDir, "generated/ui-catalog.ts"), "export const GENERATED_UI_CATALOG = {};\n", "utf8");
        await writeFile(join(projectDir, "generated/rls-matrix.ts"), "export const GENERATED_RLS_EXPECTATIONS = [];\n", "utf8");
        await writeFile(join(projectDir, "generated/dev-personas.ts"), "export const GENERATED_DEV_PERSONAS = [];\n", "utf8");

        const listAfterCompile = await handler.handleJsonRpcMessage({ jsonrpc: "2.0", id: 6, method: "resources/list", params: {} });
        const uris = ((listAfterCompile?.result as { resources: Array<{ uri: string }> }).resources).map((r) => r.uri);
        expect(uris).toEqual([
            "supacloud://local/preview-errors",
            "supacloud://local/traces",
            "supacloud://local/doctor",
            "supacloud://project/ai-digest",
            "supacloud://project/ui-catalog",
            "supacloud://project/rls-matrix",
            "supacloud://project/dev-personas",
        ]);

        const readDigest = await handler.handleJsonRpcMessage({
            jsonrpc: "2.0",
            id: 7,
            method: "resources/read",
            params: { uri: "supacloud://project/ai-digest" },
        });
        const digestContents = (readDigest?.result as { contents: Array<{ mimeType: string; text: string }> }).contents;
        expect(digestContents[0]?.mimeType).toBe("text/markdown");
        expect(digestContents[0]?.text).toContain("PurchaseOrder");

        // Poll / watch detects that .supacloud/ai-digest.md transitioned from uncompiled -> compiled and emits notification
        await handler.pollSubscribedResources();
        expect(notifications).toContainEqual({
            jsonrpc: "2.0",
            method: "notifications/resources/updated",
            params: { uri: "supacloud://project/ai-digest" },
        });
    } finally {
        handler.dispose();
    }
});

test("MCP stdio server enforces strict JSON-RPC 2.0 framing via MCP SDK schema", async () => {
    const projectDir = await makeTempProject();
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on("data", (c: Buffer) => chunks.push(c.toString("utf8")));

    const done = runLocalMcpStdioServer({ projectDir, input, output });

    input.write("{broken json\n");
    input.write(`${JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }])}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "1.0", id: 2, method: "ping" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" })}\n`);
    input.end();

    await done;

    const responses = chunks
        .join("")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { jsonrpc: string; id: number | null; result?: unknown; error?: { code: number } });

    expect(responses).toHaveLength(5);
    expect(responses[0]).toMatchObject({ id: null, error: { code: -32700 } });
    expect(responses[1]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(responses[2]).toMatchObject({ id: 2, error: { code: -32600 } });
    expect(responses[3]).toMatchObject({ id: null, error: { code: -32600 } });
    expect(responses[4]).toEqual({ jsonrpc: "2.0", id: 9, result: {} });
});
