import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FRONTEND_ARCHIVE_FORMAT, FRONTEND_ARCHIVE_RELEASE_SCHEMA } from "@supacloud/delivery/frontend-archive";
import { resolveSupaCloudContext } from "../context";
import { authorizeExecution, validateExecutionPolicyCoverage } from "../execution-policy";
import { runHttpSmokeCheck } from "./graduation-tools";
import type { ToolSchema } from "../schema";
import type { ToolInvocation } from "../tool-server";
import { HttpTransport } from "../transports/http";
import { createFrontendArchive } from "./deploy-tools";
import { registerGraduationTools } from "./graduation-tools";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";

const dirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
    for (const s of servers.splice(0)) s.stop(true);
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function makeTempDir(prefix = "supacloud-grad-"): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
}

function captureGraduationTools(options: Parameters<typeof registerGraduationTools>[1]) {
    const map: Record<string, { schema: ToolSchema; callback: ToolInvocation }> = {};
    registerGraduationTools(
        {
            tool(name, _desc, schema, callback) {
                map[name] = { schema, callback };
            },
        },
        options,
    );
    return map;
}

test("runHostedCompatPreflight catches missing RLS, frontend service_role leaks, loopback site_url, and missing secrets", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
    await mkdir(join(dir, "supabase", "functions", "notify"), { recursive: true });
    await mkdir(join(dir, "src"), { recursive: true });

    await writeFile(
        join(dir, "supabase", "migrations", "20260101000000_open.sql"),
        "CREATE EXTENSION IF NOT EXISTS my_custom_ext;\nCREATE TABLE public.orders (id uuid PRIMARY KEY);\n",
    );
    await writeFile(
        join(dir, "supabase", "config.toml"),
        'project_id = "demo"\n[auth]\nsite_url = "http://127.0.0.1:5173"\n',
    );
    await writeFile(
        join(dir, "supabase", "functions", "notify", "index.ts"),
        'const webhookSecret = Deno.env.get("RESEND_API_KEY");\n',
    );
    await writeFile(
        join(dir, "src", "leak.ts"),
        'const bad = import.meta.env.VITE_SUPABASE_SERVICE_ROLE_KEY;\n',
    );

    const mockApi = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            const path = new URL(req.url).pathname;
            if (path === "/v1/projects/proj-1/secrets") {
                return Response.json([{ name: "OTHER_SECRET" }]);
            }
            return Response.json({}, { status: 404 });
        },
    });
    servers.push(mockApi);

    const http = new HttpTransport({ baseUrl: mockApi.url.origin, token: "tok" });
    const report = await runHostedCompatPreflight({
        projectDir: dir,
        http,
        projectRef: "proj-1",
    });

    expect(report.ok).toBe(false);
    expect(report.blockers.map((b) => b.code).sort()).toEqual([
        "migration_rls_missing",
        "service_role_exposed_to_frontend",
    ]);
    expect(report.warnings.map((w) => w.code).sort()).toEqual([
        "extension_compat_warning",
        "loopback_site_url",
        "missing_hosted_secrets",
    ]);
    expect(report.discovered.requiredSecrets).toEqual(["RESEND_API_KEY"]);
});

test("runHostedCompatPreflight honors configured backend roots and rejects escaping or missing roots", async () => {
    const dir = await makeTempDir("preflight-backend-roots-");
    await mkdir(join(dir, "backend", "migrations"), { recursive: true });
    await mkdir(join(dir, "backend", "functions", "hello"), { recursive: true });
    await writeFile(
        join(dir, "backend", "migrations", "20260101000000_tasks.sql"),
        "CREATE TABLE public.tasks (id uuid PRIMARY KEY);\nALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;\n",
    );
    await writeFile(
        join(dir, "backend", "functions", "hello", "index.ts"),
        'export default { fetch: () => new Response("ok") };\n',
    );
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                migrationsRoot: "backend/migrations",
                functionsRoot: "backend/functions",
            },
        }),
    );

    const report = await runHostedCompatPreflight({ projectDir: dir });
    expect(report.ok).toBe(true);
    expect(report.discovered.backendRoots).toEqual({
        migrations: "backend/migrations",
        functions: "backend/functions",
    });
    expect(report.discovered.migrations).toEqual(["20260101000000_tasks.sql"]);
    expect(report.discovered.functions).toEqual(["hello"]);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({ backend: { migrationsRoot: "../outside" } }),
    );
    const escaping = await runHostedCompatPreflight({ projectDir: dir });
    expect(escaping.ok).toBe(false);
    expect(escaping.blockers.some((blocker) => blocker.code === "backend_config_invalid")).toBe(true);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({ backend: { migrationsRoot: "missing/migrations" } }),
    );
    const missing = await runHostedCompatPreflight({ projectDir: dir });
    expect(missing.ok).toBe(false);
    expect(missing.blockers.some((blocker) => blocker.code === "backend_root_missing")).toBe(true);

    const outside = await makeTempDir("preflight-outside-");
    await mkdir(join(outside, "migrations"), { recursive: true });
    if (process.platform !== "win32") {
        await symlink(outside, join(dir, "linked-backend"), "dir");
        await writeFile(
            join(dir, "supacloud.json"),
            JSON.stringify({ backend: { migrationsRoot: "linked-backend/migrations" } }),
        );
        const linked = await runHostedCompatPreflight({ projectDir: dir });
        expect(linked.ok).toBe(false);
        expect(linked.blockers.some((blocker) => blocker.code === "backend_root_invalid")).toBe(true);
    }
});

test("hosted preflight recognizes RLS on short and digit-containing public tables", async () => {
    const dir = await makeTempDir("preflight-rls-names-");
    await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
    await writeFile(
        join(dir, "supabase", "migrations", "20260101000000_names.sql"),
        [
            "CREATE TABLE public.t (id uuid PRIMARY KEY);",
            "ALTER TABLE public.t ENABLE ROW LEVEL SECURITY;",
            "CREATE TABLE public.a1 (id uuid PRIMARY KEY);",
            "ALTER TABLE IF EXISTS public.a1 ENABLE ROW LEVEL SECURITY;",
        ].join("\n"),
    );

    const report = await runHostedCompatPreflight({ projectDir: dir });
    expect(report.blockers.filter((blocker) => blocker.code === "migration_rls_missing")).toEqual([]);
});

test("runHostedCompatPreflight can omit the generic migration RLS heuristic", async () => {
    const dir = await makeTempDir("preflight-rls-opt-out-");
    await mkdir(join(dir, "backend", "migrations"), { recursive: true });
    await writeFile(
        join(dir, "backend", "migrations", "20260101000000_internal.sql"),
        "CREATE TABLE public.internal_state (id uuid PRIMARY KEY);\n",
    );
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                migrationsRoot: "backend/migrations",
                preflight: { requireRls: false },
            },
        }),
    );

    const report = await runHostedCompatPreflight({ projectDir: dir });
    expect(report.ok).toBe(true);
    expect(report.blockers.some((blocker) => blocker.code === "migration_rls_missing")).toBe(false);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({ backend: { migrationsRoot: "backend/migrations" } }),
    );
    const strict = await runHostedCompatPreflight({ projectDir: dir });
    expect(strict.ok).toBe(false);
    expect(strict.blockers.some((blocker) => blocker.code === "migration_rls_missing")).toBe(true);
});

test("runHostedCompatPreflight detects web/package.json frontendRoot and blocks web/ service_role leaks", async () => {
    const dir = await makeTempDir("preflight-web-");
    await mkdir(join(dir, "web", "src"), { recursive: true });
    await writeFile(
        join(dir, "web", "package.json"),
        JSON.stringify({ name: "demo-web", dependencies: { react: "^19.0.0" }, devDependencies: { vite: "^6.0.0" } }),
    );
    await writeFile(join(dir, "web", "src", "main.tsx"), "export const ok = true;\n");

    const clean = await runHostedCompatPreflight({ projectDir: dir });
    expect(clean.ok).toBe(true);
    expect(clean.discovered.hasFrontend).toBe(true);
    expect(clean.discovered.frontendRoot).toBe("web");

    await writeFile(join(dir, "web", ".env.local"), "VITE_SUPABASE_SERVICE_ROLE_KEY=secret\n");
    const dirty = await runHostedCompatPreflight({ projectDir: dir });
    expect(dirty.ok).toBe(false);
    expect(dirty.blockers.some((b) => b.code === "service_role_exposed_to_frontend" && b.file === "web/.env.local")).toBe(true);
});

test("ship preflight reports explicit backend function and schedule inventory", async () => {
    const dir = await makeTempDir("ship-preflight-inventory-");
    await mkdir(join(dir, "backend", "migrations"), { recursive: true });
    await mkdir(join(dir, "backend", "app"), { recursive: true });
    await mkdir(join(dir, "backend", "functions", "worker"), { recursive: true });
    await writeFile(
        join(dir, "backend", "migrations", "20260101000000_tasks.sql"),
        "CREATE TABLE public.tasks (id uuid PRIMARY KEY);\nALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;\n",
    );
    await writeFile(
        join(dir, "backend", "app", "api.ts"),
        'export default { fetch: () => new Response("ok") };\n',
    );
    await writeFile(
        join(dir, "backend", "functions", "worker", "index.ts"),
        'export default { fetch: () => new Response("ok") };\n',
    );
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                migrationsRoot: "backend/migrations",
                functionsRoot: "backend/functions",
                functions: [
                    { slug: "api", entrypoint: "backend/app/api.ts", verifyJwt: false, backgroundRoutes: ["/kick"] },
                    { slug: "worker", entrypoint: "backend/functions/worker/index.ts", verifyJwt: true },
                ],
                schedules: [
                    { name: "Worker", slug: "worker", cron: "* * * * *", method: "POST" },
                ],
            },
        }),
    );

    const tools = captureGraduationTools({ cwd: dir });
    const result = await tools.ship!.callback({ action: "preflight", format: "text" });
    expect(result.isError).not.toBe(true);
    const text = result.content[0]!.text;
    expect(text).toContain("Backend functions: api, worker");
    expect(text).toContain("Backend schedules: worker@* * * * *");

    const report = await runHostedCompatPreflight({ projectDir: dir });
    expect(report.discovered.functionsManaged).toBe(true);
    expect(report.discovered.schedulesManaged).toBe(true);
    expect(report.discovered.functionEntries).toEqual([
        { slug: "api", entrypoint: "backend/app/api.ts", verifyJwt: false, backgroundRoutes: ["/kick"] },
        { slug: "worker", entrypoint: "backend/functions/worker/index.ts", verifyJwt: true },
    ]);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                functions: [{ slug: "api", entrypoint: "backend/app/api.ts", backgroundRoutes: ["kick"] }],
            },
        }),
    );
    const invalidBackgroundRoute = await runHostedCompatPreflight({ projectDir: dir });
    expect(invalidBackgroundRoute.ok).toBe(false);
    expect(invalidBackgroundRoute.blockers.some((blocker) => (
        blocker.code === "backend_config_invalid" && blocker.message.includes("backgroundRoutes")
    ))).toBe(true);
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                migrationsRoot: "backend/migrations",
                functionsRoot: "backend/functions",
                functions: [
                    { slug: "api", entrypoint: "backend/app/api.ts", verifyJwt: false, backgroundRoutes: ["/kick"] },
                    { slug: "worker", entrypoint: "backend/functions/worker/index.ts", verifyJwt: true },
                ],
                schedules: [
                    { name: "Worker", slug: "worker", cron: "* * * * *", method: "POST" },
                ],
            },
        }),
    );

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                functions: [{ slug: "api", entrypoint: "backend/app/api.ts" }],
                schedules: [{ name: "Worker", slug: "api", cron: "60 * * * *", method: "POST" }],
            },
        }),
    );
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                functions: [{ slug: "api", entrypoint: "backend/app/api.ts" }],
                schedules: [{
                    name: "Worker",
                    slug: "api",
                    cron: "* * * * *",
                    method: "POST",
                    overlapPolicy: "queue_everything",
                }],
            },
        }),
    );
    const invalidOverlapPolicy = await runHostedCompatPreflight({ projectDir: dir });
    expect(invalidOverlapPolicy.ok).toBe(false);
    expect(invalidOverlapPolicy.blockers.some((blocker) => (
        blocker.code === "backend_config_invalid" && blocker.message.includes("overlapPolicy")
    ))).toBe(true);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                functions: [{ slug: "api", entrypoint: "backend/app/api.ts" }],
                schedules: [{ name: "Worker", slug: "api", cron: "60 * * * *", method: "POST" }],
            },
        }),
    );
    const invalidCron = await runHostedCompatPreflight({ projectDir: dir });
    expect(invalidCron.ok).toBe(false);
    expect(invalidCron.blockers.some((blocker) => blocker.code === "backend_config_invalid")).toBe(true);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                functions: [
                    { slug: "api", entrypoint: "backend/app/api.ts" },
                    { slug: "worker", entrypoint: "backend/functions/worker/index.ts" },
                ],
                schedules: [
                    { name: "Shared", slug: "api", cron: "* * * * *", method: "POST" },
                    { name: "Shared", slug: "worker", cron: "0 * * * *", method: "POST" },
                ],
            },
        }),
    );
    const duplicateScheduleName = await runHostedCompatPreflight({ projectDir: dir });
    expect(duplicateScheduleName.ok).toBe(false);
    expect(duplicateScheduleName.blockers.some((blocker) => blocker.code === "backend_config_invalid")).toBe(true);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({ backend: { functions: [{ slug: "api", entrypoint: "." }] } }),
    );
    const dotEntrypoint = await runHostedCompatPreflight({ projectDir: dir });
    expect(dotEntrypoint.ok).toBe(false);
    expect(dotEntrypoint.blockers.some((blocker) => blocker.code === "backend_function_missing")).toBe(true);

    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({ backend: { functions: [], schedules: [] } }),
    );
    const emptyInventory = await runHostedCompatPreflight({ projectDir: dir });
    expect(emptyInventory.ok).toBe(true);
    expect(emptyInventory.discovered.functionsManaged).toBe(true);
    expect(emptyInventory.discovered.functions).toEqual([]);
    expect(emptyInventory.discovered.schedulesManaged).toBe(true);
    expect(emptyInventory.discovered.schedules).toEqual([]);

    const outside = await makeTempDir("preflight-entrypoint-outside-");
    await writeFile(join(outside, "api.ts"), 'export default { fetch: () => new Response("ok") };\n');
    if (process.platform !== "win32") {
        await symlink(outside, join(dir, "linked-entrypoint"), "dir");
        await writeFile(
            join(dir, "supacloud.json"),
            JSON.stringify({ backend: { functions: [{ slug: "api", entrypoint: "linked-entrypoint/api.ts" }] } }),
        );
        const linkedEntrypoint = await runHostedCompatPreflight({ projectDir: dir });
        expect(linkedEntrypoint.ok).toBe(false);
        expect(linkedEntrypoint.blockers.some((blocker) => blocker.code === "backend_function_invalid")).toBe(true);
    }
});

test("ship preflight reports configured backend roots without remote writes", async () => {
    const dir = await makeTempDir("ship-preflight-roots-");
    await mkdir(join(dir, "backend", "migrations"), { recursive: true });
    await mkdir(join(dir, "backend", "functions", "hello"), { recursive: true });
    await writeFile(
        join(dir, "backend", "migrations", "20260101000000_tasks.sql"),
        "CREATE TABLE public.tasks (id uuid PRIMARY KEY);\nALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;\n",
    );
    await writeFile(
        join(dir, "backend", "functions", "hello", "index.ts"),
        'export default { fetch: () => new Response("ok") };\n',
    );
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                migrationsRoot: "backend/migrations",
                functionsRoot: "backend/functions",
            },
        }),
    );

    const tools = captureGraduationTools({ cwd: dir });
    const result = await tools.ship!.callback({ action: "preflight", format: "text" });
    expect(result.isError).not.toBe(true);
    expect(result.content[0]!.text).toContain("Backend roots: migrations=backend/migrations, functions=backend/functions");
    expect(result.content[0]!.text).toContain("1 migration(s), 1 edge function(s)");

    const dryRun = await tools.ship!.callback({ action: "deploy", dry_run: true, format: "text" });
    expect(dryRun.isError).not.toBe(true);
    expect(dryRun.content[0]!.text).toContain("Hosted compatibility preflight passed");
});

test("preview up deploys managed backend functions as one atomic release", async () => {
    const dir = await makeTempDir("preview-managed-functions-");
    await mkdir(join(dir, "backend", "migrations"), { recursive: true });
    await mkdir(join(dir, "backend", "app"), { recursive: true });
    await writeFile(
        join(dir, "backend", "migrations", "20260101000000_tasks.sql"),
        "CREATE TABLE public.tasks (id uuid PRIMARY KEY);\nALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;\n",
    );
    await writeFile(
        join(dir, "backend", "app", "api.ts"),
        'export default { fetch: () => new Response("ok") };\n',
    );
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                migrationsRoot: "backend/migrations",
                functionsRoot: "backend/functions",
                functions: [
                    { slug: "api", entrypoint: "backend/app/api.ts", verifyJwt: false, backgroundRoutes: ["/kick"] },
                ],
                schedules: [
                    {
                        name: "API cron",
                        slug: "api",
                        cron: "* * * * *",
                        method: "POST",
                        overlapPolicy: "skip",
                        maxAttempts: 5,
                        timeoutSeconds: 45,
                    },
                ],
            },
        }),
    );

    const requests: string[] = [];
    const mgmtServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            const path = new URL(req.url).pathname;
            requests.push(`${req.method} ${path}`);
            if (req.method === "POST" && path === "/v1/projects/parent-ref/branches") {
                return Response.json({ branch_ref: "preview-br2", name: "preview-managed" });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-br2/endpoint/projection") {
                return Response.json({ endpoints: { api: { origin: "https://preview.example.test" } } });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-br2/api-keys") {
                return Response.json([{ name: "anon", api_key: "anon-preview-key" }]);
            }
            return Response.json({}, { status: 404 });
        },
    });
    servers.push(mgmtServer);

    const fnCalls: Array<Record<string, unknown>> = [];
    const scheduleCalls: Array<Record<string, unknown>> = [];
    let failScheduleUpdate = false;
    const schedules = [
        {
            id: "11111111-1111-4111-8111-111111111111",
            name: "Old API cron",
            slug: "api",
            cron: "0 * * * *",
            method: "GET",
            enabled: false,
            body_empty: false,
            header_names: ["x-legacy"],
            overlap_policy: "allow",
            max_attempts: 3,
            timeout_seconds: 60,
            updated_at: "2026-01-01T00:00:00.000Z",
        },
    ];
    const tools = captureGraduationTools({
        http: new HttpTransport({ baseUrl: mgmtServer.url.origin, token: "tok" }),
        projectRef: "parent-ref",
        cwd: dir,
        pushMigrations: async () => ({ content: [{ type: "text", text: "pushed" }] }),
        deployFunction: async (rawArgs) => {
            const args = rawArgs as Record<string, unknown>;
            fnCalls.push(args);
            const manifestPath = args.manifest as string;
            expect(JSON.parse(readFileSync(manifestPath, "utf8"))).toEqual({
                functions: [{ slug: "api", entrypoint: "backend/app/api.ts", verify_jwt: false, background_routes: ["/kick"] }],
            });
            return { content: [{ type: "text", text: "released" }] };
        },
        applySchedule: async (rawArgs) => {
            const args = rawArgs as Record<string, unknown>;
            scheduleCalls.push(args);
            if (args.action === "list") {
                return { content: [{ type: "text", text: JSON.stringify({ ok: true, schedules }) }] };
            }
            if (args.action === "create") {
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ ok: true, request_id: "req", created: true, project_ref: "preview-br2", schedule: schedules[0] }),
                    }],
                };
            }
            if (args.action === "update") {
                if (failScheduleUpdate) {
                    return { isError: true, content: [{ type: "text", text: "revision conflict" }] };
                }
                return {
                    content: [{
                        type: "text",
                        text: JSON.stringify({ ok: true, request_id: "req", updated: true, project_ref: "preview-br2", schedule: schedules[0] }),
                    }],
                };
            }
            return {
                content: [{
                    type: "text",
                    text: JSON.stringify({ ok: true, deleted: true, project_ref: "preview-br2", schedule_id: args.schedule_id }),
                }],
            };
        },
    });

    const result = await tools.preview!.callback({
        action: "up",
        skip_build: true,
        skip_smoke: true,
        format: "json",
    });

    expect(result.isError).not.toBe(true);
    const receipt = JSON.parse(result.content[0]!.text) as { functions: Array<{ slug: string }> };
    expect(receipt.functions.map((fn) => fn.slug)).toEqual(["api"]);
    expect(fnCalls).toHaveLength(1);
    expect(fnCalls[0]).toMatchObject({
        action: "deploy_manifest",
        ref: "preview-br2",
        atomic: true,
        cwd: dir,
    });
    expect(scheduleCalls.map((call) => call.action)).toEqual(["list", "update"]);
    expect(scheduleCalls[1]).toMatchObject({
        schedule_id: "11111111-1111-4111-8111-111111111111",
        expected_updated_at: "2026-01-01T00:00:00.000Z",
        enabled: true,
        body_file: expect.any(String),
        header_env: "{}",
        overlap_policy: "skip",
        max_attempts: 5,
        timeout_seconds: 45,
    });

    const config = JSON.parse(readFileSync(join(dir, "supacloud.json"), "utf8"));
    config.backend.schedules = [];
    await writeFile(join(dir, "supacloud.json"), JSON.stringify(config));
    scheduleCalls.length = 0;
    const cleared = await tools.preview!.callback({ action: "up", skip_build: true, skip_smoke: true, format: "json" });
    expect(cleared.isError).not.toBe(true);
    const clearedReceipt = JSON.parse(cleared.content[0]!.text) as { schedules: { deleted: string[] } };
    expect(clearedReceipt.schedules.deleted).toEqual(["api"]);
    expect(scheduleCalls.map((call) => call.action)).toEqual(["list", "delete"]);

    schedules.push({
        id: "22222222-2222-4222-8222-222222222222",
        name: "Moved cron",
        slug: "obsolete-worker",
        cron: "0 * * * *",
        method: "POST",
        enabled: true,
        body_empty: true,
        header_names: [],
        overlap_policy: "allow",
        max_attempts: 3,
        timeout_seconds: 60,
        updated_at: "2026-01-01T00:00:00.000Z",
    });
    config.backend.schedules = [{ name: "Moved cron", slug: "api", cron: "0 * * * *", method: "POST" }];
    await writeFile(join(dir, "supacloud.json"), JSON.stringify(config));
    scheduleCalls.length = 0;
    const moved = await tools.preview!.callback({ action: "up", skip_build: true, skip_smoke: true, format: "json" });
    expect(moved.isError).not.toBe(true);
    expect(scheduleCalls.map((call) => call.action)).toEqual(["list", "delete", "update"]);
    schedules.pop();

    config.backend.schedules = [{ name: "API cron", slug: "api", cron: "0 * * * *", method: "POST" }];
    await writeFile(join(dir, "supacloud.json"), JSON.stringify(config));
    failScheduleUpdate = true;
    scheduleCalls.length = 0;
    const failure = await tools.preview!.callback({ action: "up", skip_build: true, skip_smoke: true, format: "json" });
    expect(failure.isError).toBe(true);
    const failureReceipt = JSON.parse(failure.content[0]!.text) as {
        ok: boolean;
        phase: string;
        functions: Array<{ slug: string }>;
        schedules: { ok: boolean; phase: string; slug: string; updated: string[]; error: string };
    };
    expect(failureReceipt.ok).toBe(false);
    expect(failureReceipt.phase).toBe("schedules");
    expect(failureReceipt.functions.map((fn) => fn.slug)).toEqual(["api"]);
    expect(failureReceipt.schedules).toMatchObject({
        ok: false,
        phase: "update",
        slug: "api",
        updated: [],
    });
    expect(failureReceipt.schedules.error).toContain("revision conflict");
});

test("preview up publishes an explicitly empty managed Function set", async () => {
    const dir = await makeTempDir("preview-empty-functions-");
    await mkdir(join(dir, "backend", "migrations"), { recursive: true });
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({ backend: { migrationsRoot: "backend/migrations", functions: [] } }),
    );
    const mgmtServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            const path = new URL(req.url).pathname;
            if (req.method === "POST" && path === "/v1/projects/parent-ref/branches") {
                return Response.json({ branch_ref: "preview-empty", name: "preview-empty" });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-empty/endpoint/projection") {
                return Response.json({ endpoints: {} });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-empty/api-keys") {
                return Response.json([]);
            }
            return Response.json({}, { status: 404 });
        },
    });
    servers.push(mgmtServer);
    const manifests: unknown[] = [];
    const tools = captureGraduationTools({
        http: new HttpTransport({ baseUrl: mgmtServer.url.origin, token: "tok" }),
        projectRef: "parent-ref",
        cwd: dir,
        deployFunction: async (rawArgs) => {
            const args = rawArgs as Record<string, unknown>;
            manifests.push(JSON.parse(readFileSync(args.manifest as string, "utf8")));
            return { content: [{ type: "text", text: "released" }] };
        },
    });
    const result = await tools.preview!.callback({ action: "up", skip_build: true, skip_smoke: true, format: "json" });
    expect(result.isError).not.toBe(true);
    expect(manifests).toEqual([{ functions: [] }]);
});

test("preview up orchestrates preflight, CoW branch creation, migrations, functions, frontend publish, and smoke check", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "backend", "migrations"), { recursive: true });
    await mkdir(join(dir, "backend", "functions", "hello"), { recursive: true });
    await mkdir(join(dir, "dist", "assets"), { recursive: true });
    await writeFile(
        join(dir, "backend", "migrations", "20260101000000_tasks.sql"),
        "CREATE TABLE public.tasks (id uuid PRIMARY KEY);\nALTER TABLE public.tasks ENABLE ROW LEVEL SECURITY;\n",
    );
    await writeFile(
        join(dir, "backend", "functions", "hello", "index.ts"),
        'Deno.serve(() => new Response("ok"));\n',
    );
    await writeFile(join(dir, "dist", "index.html"), "<html><body>Preview App</body></html>\n");
    await writeFile(join(dir, "dist", "assets", "main.js"), "console.log('ok');\n");
    await writeFile(
        join(dir, "supacloud.json"),
        JSON.stringify({
            backend: {
                migrationsRoot: "backend/migrations",
                functionsRoot: "backend/functions",
            },
            frontend: {
                name: "web",
                framework: "react",
                buildCommand: "bun run build",
                outputDirectory: "dist",
                buildEnv: ["VITE_SUPABASE_URL", "VITE_SUPABASE_ANON_KEY"],
            },
        }),
    );

    const archive = await createFrontendArchive(join(dir, "dist"));
    const releaseRecord = {
        schema: FRONTEND_ARCHIVE_RELEASE_SCHEMA,
        project_ref: "preview-br1",
        deployment_id: "dep-web",
        release_id: archive.sha256,
        sha256: archive.sha256,
        tree_sha256: archive.treeSha256,
        size_bytes: archive.archiveBytes,
        file_count: archive.fileCount,
        created_at: "2026-12-08T00:00:00.000Z",
        kind: "prebuilt_static",
        archive_format: FRONTEND_ARCHIVE_FORMAT,
    };
    await archive.cleanup();

    let activeRelease: typeof releaseRecord | null = null;
    let activeActivationId: string | null = null;
    const requests: string[] = [];

    // Separate smoke server to serve preview frontend + REST root
    const smokeServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            const path = new URL(req.url).pathname;
            requests.push(`SMOKE ${req.method} ${path}`);
            if (path === "/") return new Response("<html>ok</html>", { status: 200 });
            if (path === "/rest/v1/") return Response.json({ openapi: "3.0.0" }, { status: 200 });
            return new Response("not found", { status: 404 });
        },
    });
    servers.push(smokeServer);

    const mgmtServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(req) {
            const path = new URL(req.url).pathname;
            requests.push(`${req.method} ${path}`);

            if (req.method === "POST" && path === "/v1/projects/parent-ref/branches") {
                return Response.json({ branch_ref: "preview-br1", name: "preview-test" });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-br1/endpoint/projection") {
                return Response.json({ endpoints: { api: { origin: smokeServer.url.origin } } });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-br1/api-keys") {
                return Response.json([{ name: "anon", api_key: "anon-preview-key" }]);
            }
            if (req.method === "GET" && path === "/v1/projects/preview-br1/functions/hello/config") {
                return Response.json({}, { status: 404 });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-br1/frontend/deployments") {
                return Response.json([]);
            }
            if (req.method === "POST" && path === "/v1/projects/preview-br1/frontend/deployments") {
                return Response.json({
                    id: "dep-web",
                    name: "web",
                    framework: "react",
                    build_command: "bun run build",
                    output_dir: "dist",
                    deployment_url: smokeServer.url.origin,
                });
            }
            if (req.method === "GET" && path === "/v1/projects/preview-br1/frontend/deployments/dep-web/active-release") {
                return Response.json({
                    project_ref: "preview-br1",
                    deployment_id: "dep-web",
                    active_release_id: activeRelease?.release_id ?? null,
                    active_activation_id: activeActivationId,
                    releases: activeRelease ? [activeRelease] : [],
                    next_cursor: null,
                });
            }
            if (req.method === "POST" && path === "/v1/projects/preview-br1/frontend/deployments/dep-web/releases") {
                return Response.json({
                    project_ref: "preview-br1",
                    deployment_id: "dep-web",
                    release: releaseRecord,
                }, { status: 201 });
            }
            if (req.method === "POST" && path.endsWith("/activate")) {
                const body = (await req.json()) as { mutation_id: string };
                activeRelease = releaseRecord;
                activeActivationId = body.mutation_id;
                return Response.json({
                    project_ref: "preview-br1",
                    deployment_id: "dep-web",
                    active_release_id: releaseRecord.release_id,
                    activation_id: activeActivationId,
                    release: releaseRecord,
                    mutation: { mutation_id: activeActivationId, status: "succeeded", replayed: false },
                });
            }
            return Response.json({}, { status: 404 });
        },
    });
    servers.push(mgmtServer);

    const migCalls: Array<unknown> = [];
    const fnCalls: Array<unknown> = [];
    const tools = captureGraduationTools({
        http: new HttpTransport({ baseUrl: mgmtServer.url.origin, token: "tok" }),
        projectRef: "parent-ref",
        cwd: dir,
        pushMigrations: async (args) => {
            migCalls.push(args);
            return { content: [{ type: "text", text: "pushed 1 migration" }] };
        },
        deployFunction: async (args) => {
            fnCalls.push(args);
            return { content: [{ type: "text", text: "deployed hello" }] };
        },
    });

    const result = await tools.preview!.callback({
        action: "up",
        skip_build: true,
        format: "json",
    });

    expect(result.isError).not.toBe(true);
    const receipt = JSON.parse(result.content[0]!.text) as {
        ok: boolean;
        mode: string;
        parent_ref: string;
        target_ref: string;
        preview_url: string;
        migrations: { pushed: boolean; count: number };
        functions: Array<{ slug: string }>;
        frontend: { published: boolean; releaseId: string };
        smoke_check: { ok: boolean; frontendStatus: number; apiStatus: number };
    };
    expect(receipt.ok).toBe(true);
    expect(receipt.mode).toBe("preview");
    expect(receipt.parent_ref).toBe("parent-ref");
    expect(receipt.target_ref).toBe("preview-br1");
    expect(receipt.preview_url).toBe(smokeServer.url.origin);
    expect(receipt.migrations).toMatchObject({ pushed: true, count: 1 });
    expect(receipt.functions.map((f) => f.slug)).toEqual(["hello"]);
    expect(receipt.frontend.published).toBe(true);
    expect(receipt.frontend.releaseId).toBe(releaseRecord.release_id);
    expect(receipt.smoke_check).toMatchObject({ ok: true, frontendStatus: 200, apiStatus: 200 });

    expect(migCalls[0]).toMatchObject({ action: "push_migrations", ref: "preview-br1" });
    expect((migCalls[0] as { dir: string }).dir).toBe(join(dir, "backend", "migrations"));
    expect(fnCalls[0]).toMatchObject({
        action: "deploy",
        ref: "preview-br1",
        slug: "hello",
        expected_active_version: "absent",
        expected_activation_id: "legacy",
    });
    expect((fnCalls[0] as { path: string }).path).toBe(join(dir, "backend", "functions", "hello"));
    expect(requests).toContain("SMOKE GET /");
    expect(requests).toContain("SMOKE GET /rest/v1/");
});

test("preview up aborts before creating a branch when preflight finds blockers", async () => {
    const dir = await makeTempDir();
    await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
    await writeFile(
        join(dir, "supabase", "migrations", "20260101000000_no_rls.sql"),
        "CREATE TABLE public.unsafe_items (id uuid PRIMARY KEY);\n",
    );

    const requests: string[] = [];
    const mgmtServer = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
            requests.push(`${req.method} ${new URL(req.url).pathname}`);
            return Response.json({});
        },
    });
    servers.push(mgmtServer);

    const tools = captureGraduationTools({
        http: new HttpTransport({ baseUrl: mgmtServer.url.origin, token: "tok" }),
        projectRef: "parent-ref",
        cwd: dir,
    });

    const result = await tools.preview!.callback({ action: "up", format: "json" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("migration_rls_missing");
    // Preflight may read the target project (migration ledger, secrets, OAuth
    // clients), but a blocker must stop the command before any write: no branch
    // creation, no migration push, no publish.
    expect(requests.filter((request) => !request.startsWith("GET "))).toEqual([]);
});

test("execution policy enforces readOnly and production confirmation on preview and ship", () => {
    const tools = captureGraduationTools({ cwd: process.cwd() });
    validateExecutionPolicyCoverage(tools);

    const readOnlyCtx = resolveSupaCloudContext({
        SUPACLOUD_API_URL: "https://api.example.com",
        SUPACLOUD_API_TOKEN: "tok",
        SUPACLOUD_PROJECT_REF: "proj-1",
        SUPACLOUD_READ_ONLY: "true",
    }, "/tmp");
    expect(() => authorizeExecution("ship", {}, { context: readOnlyCtx })).toThrow(/read-only/i);
    expect(() => authorizeExecution("preview", { action: "preflight" }, { context: readOnlyCtx })).not.toThrow();

    const prodCtx = resolveSupaCloudContext({
        SUPACLOUD_API_URL: "https://api.example.com",
        SUPACLOUD_API_TOKEN: "tok",
        SUPACLOUD_PROJECT_REF: "proj-1",
        SUPACLOUD_ENV: "production",
    }, "/tmp");
    expect(() => authorizeExecution("ship", {}, { context: prodCtx })).toThrow(/--confirm-production/);
    expect(() => authorizeExecution("ship", {}, { context: prodCtx, confirmProduction: "proj-1" })).not.toThrow();
});

test("API smoke treats auth-only REST root answers as reachable", async () => {
    const respond = (status: number) => (async () => new Response(null, { status })) as unknown as typeof fetch;
    const base = {
        frontendUrl: null,
        smokePath: "/",
        apiUrl: "https://api.example.com",
        anonKey: "anon-key",
        skip: false,
    };

    for (const status of [401, 403]) {
        const result = await runHttpSmokeCheck({ ...base, fetchFn: respond(status) });
        expect(result).toMatchObject({ ok: true, apiStatus: status, skipped: false });
        expect(result.error).toBeUndefined();
    }

    const healthy = await runHttpSmokeCheck({ ...base, fetchFn: respond(200) });
    expect(healthy).toMatchObject({ ok: true, apiStatus: 200 });

    for (const status of [404, 500, 503]) {
        const result = await runHttpSmokeCheck({ ...base, fetchFn: respond(status) });
        expect(result.ok).toBe(false);
        expect(result.apiStatus).toBe(status);
        expect(result.error).toContain(String(status));
    }

    const offline = await runHttpSmokeCheck({
        ...base,
        fetchFn: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch,
    });
    expect(offline.ok).toBe(false);
    expect(offline.error).toContain("ECONNREFUSED");
});

test("frontend smoke still fails on auth-only answers", async () => {
    const result = await runHttpSmokeCheck({
        fetchFn: (async (input: string | URL | Request) => {
            const url = String(input instanceof Request ? input.url : input);
            return new Response(null, { status: url.includes("/rest/") ? 401 : 403 });
        }) as unknown as typeof fetch,
        frontendUrl: "https://site.example.com",
        smokePath: "/",
        apiUrl: "https://api.example.com",
        anonKey: "anon-key",
        skip: false,
    });
    expect(result).toMatchObject({ ok: false, frontendStatus: 403, apiStatus: 401 });
    expect(result.error).toContain("Frontend smoke");
});

test("ship preflight reports a read-only deploy plan without writing", async () => {
    const dir = await makeTempDir("supacloud-plan-");
    await mkdir(join(dir, "supacloud", "example", "migrations"), { recursive: true });
    await mkdir(join(dir, "supacloud", "example", "functions", "api"), { recursive: true });
    await writeFile(join(dir, "supacloud", "example", "functions", "api", "index.ts"), "export default { fetch: () => new Response('ok') };\n");
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, "dist", "index.html"), "<!doctype html><title>plan</title>");
    await writeFile(join(dir, "supacloud.json"), JSON.stringify({
        frontend: { id: "daf062fa", outputDirectory: "dist" },
        backend: {
            migrationsRoot: "supacloud/example/migrations",
            functionsRoot: "supacloud/example/functions",
            functions: [{ slug: "api", entrypoint: "supacloud/example/functions/api/index.ts", verifyJwt: true }],
            schedules: [{ name: "every-minute", slug: "api", cron: "* * * * *", method: "POST" }],
        },
    }));

    const writes: string[] = [];
    const http = {
        get: async (path: string) => {
            writes.push(`GET ${path}`);
            if (path.endsWith("/function-releases")) {
                return { ok: true, status: 200, data: { project_ref: "proj", active_release_id: "r1", functions: [{ slug: "api", version: "3", activation_id: "a1" }, { slug: "legacy", version: "1", activation_id: "legacy" }] } };
            }
            if (path.endsWith("/scheduled-functions")) {
                return { ok: true, status: 200, data: { project_ref: "proj", schedules: [{ slug: "api", name: "old-name", cron: "0 * * * *", method: "POST", enabled: true, body_empty: true, header_names: [] }] } };
            }
            if (path.endsWith("/active-release")) {
                return { ok: true, status: 200, data: { project_ref: "proj", deployment_id: "daf062fa", active_release_id: "a".repeat(64), active_activation_id: "8f0a2d2f-1a57-4f6e-8f0b-19f8c5ac50f2", releases: [], next_cursor: null } };
            }
            if (path.includes("/releases/")) {
                return { ok: true, status: 200, data: { project_ref: "proj", deployment_id: "daf062fa", release: { release_id: "a".repeat(64), tree_sha256: "b".repeat(64) } } };
            }
            return { ok: false, status: 404, data: null };
        },
        post: async (path: string) => {
            writes.push(`POST ${path}`);
            return { ok: false, status: 500, data: null };
        },
    } as unknown as HttpTransport;

    const tools = captureGraduationTools({ cwd: dir, projectRef: "proj", http });
    const response = await tools.ship!.callback({
        action: "preflight", cwd: dir, ref: "proj", format: "json",
    });
    const payload = JSON.parse(response.content[0]!.text) as {
        ok: boolean;
        discovered: { functions: string[] };
        plan: {
            functions: { active: string[]; added: string[]; removed: string[]; state: string };
            schedules: { create: string[]; update: string[]; delete: string[]; state: string };
            static: { upload: string; active_release_id: string | null; local_tree_sha256: string | null };
        };
    };
    expect(payload.ok).toBe(true);
    expect(payload.plan.functions).toMatchObject({ active: ["api", "legacy"], added: [], removed: ["legacy"], state: "present" });
    expect(payload.plan.schedules).toMatchObject({ create: [], update: ["api"], delete: [], state: "present" });

    // A declared policy that the live schedule does not match is plan-visible too.
    const policyPlan = await tools.ship!.callback({ action: "preflight", cwd: dir, ref: "proj", format: "json" });
    const policyPayload = JSON.parse(policyPlan.content[0]!.text) as { plan: { schedules: { update: string[] } } };
    expect(policyPayload.plan.schedules.update).toEqual(["api"]);
    expect(payload.plan.static).toMatchObject({ upload: "archive", active_release_id: "a".repeat(64) });
    expect(payload.plan.static.local_tree_sha256).toMatch(/^[a-f0-9]{64}$/u);
    expect(writes.every((entry) => entry.startsWith("GET "))).toBe(true);
});

test("ship preflight explains an unbound frontend instead of comparing the wrong site", async () => {
    const dir = await makeTempDir("supacloud-plan-unbound-");
    await mkdir(join(dir, "dist"), { recursive: true });
    await writeFile(join(dir, "dist", "index.html"), "<!doctype html><title>staging</title>");
    await writeFile(join(dir, "supacloud.json"), JSON.stringify({
        frontend: { id: "staging-site", outputDirectory: "dist" },
        context: { environments: { production: { project_ref: "prod", frontend_id: "production-site" } } },
        backend: {
            migrationsRoot: "supacloud/example/migrations",
            functionsRoot: "supacloud/example/functions",
            functions: [],
            schedules: [],
        },
    }));
    await mkdir(join(dir, "supacloud", "example", "migrations"), { recursive: true });
    await mkdir(join(dir, "supacloud", "example", "functions"), { recursive: true });

    const previousEnv = process.env["SUPACLOUD_ENV"];
    process.env["SUPACLOUD_ENV"] = "production";
    const seen: string[] = [];
    const http = {
        get: async (path: string) => {
            seen.push(path);
            if (path.includes("/frontend/deployments/production-site/active-release")) {
                return { ok: false, status: 404, data: null };
            }
            if (path.endsWith("/function-releases")) {
                return { ok: true, status: 200, data: { project_ref: "prod", active_release_id: null, functions: [] } };
            }
            if (path.endsWith("/scheduled-functions")) {
                return { ok: true, status: 200, data: { project_ref: "prod", schedules: [] } };
            }
            return { ok: false, status: 404, data: null };
        },
        post: async () => ({ ok: false, status: 500, data: null }),
    } as unknown as HttpTransport;

    try {
        const tools = captureGraduationTools({ cwd: dir, projectRef: "prod", http });
        const response = await tools.ship!.callback({ action: "preflight", cwd: dir, ref: "prod", format: "json" });
        const payload = JSON.parse(response.content[0]!.text) as {
            plan: { static: { deployment_id: string; state: string; reason?: string; upload: string } };
        };
        // The environment binding wins over the top-level frontend id.
        expect(seen.some((path) => path.includes("/frontend/deployments/production-site/"))).toBe(true);
        expect(payload.plan.static.deployment_id).toBe("production-site");
        expect(payload.plan.static.state).toBe("unreadable");
        expect(payload.plan.static.upload).toBe("unknown");
        expect(payload.plan.static.reason).toContain("context.environments.<env>.frontend_id");
    } finally {
        if (previousEnv === undefined) delete process.env["SUPACLOUD_ENV"];
        else process.env["SUPACLOUD_ENV"] = previousEnv;
    }
});

test("runHostedCompatPreflight handles multi-action ALTER TABLE ENABLE RLS, multi-table DROP TABLE, multi-line TOML arrays, and commented TOML/YAML lines", async () => {
    const dir = await makeTempDir("preflight-ast-toml-yaml-");
    await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
    await mkdir(join(dir, ".github", "workflows"), { recursive: true });

    await writeFile(
        join(dir, "package.json"),
        JSON.stringify({ name: "ast-demo", packageManager: "bun@1.5.0" }),
    );
    await writeFile(
        join(dir, ".github", "workflows", "ci.yml"),
        [
            "name: CI",
            "# bun-version: 1.0.0",
            "jobs:",
            "  verify:",
            "    runs-on: ubuntu-latest",
            "    steps:",
            "      - uses: oven-sh/setup-bun@v2",
            "        with:",
            "          bun-version: 1.5.0",
            "",
        ].join("\n"),
    );

    await writeFile(
        join(dir, "supabase", "migrations", "20260101000000_create.sql"),
        [
            "CREATE TABLE public.items (id uuid PRIMARY KEY);",
            "ALTER TABLE public.items ADD COLUMN c int, ENABLE ROW LEVEL SECURITY;",
            "CREATE TABLE public.a (id uuid PRIMARY KEY);",
            "CREATE TABLE public.b (id uuid PRIMARY KEY);",
        ].join("\n"),
    );
    await writeFile(
        join(dir, "supabase", "migrations", "20260102000000_drop_ab.sql"),
        "DROP TABLE public.a, public.b;\n",
    );

    await writeFile(
        join(dir, "supabase", "config.toml"),
        [
            'project_id = "demo"',
            "[auth]",
            '# site_url = "http://localhost:3000"',
            'site_url = "https://app.example.com"',
            "",
            "[storage]",
            "enabled = true",
            'file_size_limit = "50MiB"',
            "",
            "[storage.buckets.uploads]",
            "public = false",
            "allowed_mime_types = [",
            '  "image/png",',
            '  "application/pdf",',
            "]",
            "",
        ].join("\n"),
    );

    const report = await runHostedCompatPreflight({ projectDir: dir, env: {} });
    expect(report.ok).toBe(true);
    expect(report.blockers).toEqual([]);
    expect(report.warnings.some((w) => w.code === "loopback_site_url")).toBe(false);
    expect(report.warnings.some((w) => w.code === "ci_runtime_version_drift")).toBe(false);
    expect(report.discovered.storageBuckets).toEqual([
        {
            id: "uploads",
            public: false,
            allowedMimeTypes: ["image/png", "application/pdf"],
        },
    ]);
});
