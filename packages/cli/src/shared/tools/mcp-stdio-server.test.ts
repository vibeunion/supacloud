import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
    assertNoServiceRoleLeak,
    assertSafeLoopbackLiteUrl,
    createLocalMcpHandler,
    runLocalMcpStdioServer,
} from "./mcp-stdio-server";
import { localMcpConfiguration } from "./mcp-tools";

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
            if (url.pathname === "/_supacloud/debug/test-as-user" && req.method === "POST") {
                const body = (await req.json()) as { role: string; userId?: string; path: string };
                return Response.json({
                    status: 200,
                    ok: true,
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
    expect((config.tools as string[]).length).toBe(10);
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
