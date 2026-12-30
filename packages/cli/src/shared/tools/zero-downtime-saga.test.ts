import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { executionMode } from "../execution-policy";
import type { ToolInvocation, ToolServer } from "../tool-server";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerDeployTools } from "./deploy-tools";
import { executeProjectZeroDowntimeSaga } from "./graduation-tools";
import { runHostedCompatPreflight } from "./hosted-compat-preflight";

function createTestToolServer() {
    const tools = new Map<string, ToolInvocation>();
    const server: ToolServer = {
        tool(name, _description, _schema, callback) {
            tools.set(name, callback);
        },
    };
    return {
        server,
        callTool(name: string, args: unknown) {
            const cb = tools.get(name);
            if (!cb) throw new Error(`Tool '${name}' not registered`);
            return cb(args);
        },
    };
}

describe("Unified zero-downtime supacloud deploy Saga, PL/pgSQL GUC gate, and automatic canary pointer rollback", () => {
    test("runHostedCompatPreflight blocks retired request.jwt.claim.<field> GUCs inside PL/pgSQL dollar bodies", async () => {
        const dir = await mkdtemp(join(tmpdir(), "supacloud-guc-preflight-"));
        try {
            await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
            await writeFile(
                join(dir, "supacloud.json"),
                JSON.stringify({
                    project_ref: "xigufaprodref0000001",
                    backend: { migrationsRoot: "supabase/migrations" },
                }),
            );
            await writeFile(
                join(dir, "supabase", "migrations", "20261228010000_legacy_guc.sql"),
                `
                CREATE TABLE public.items (id uuid PRIMARY KEY);
                ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;
                CREATE OR REPLACE FUNCTION public.actor_id() RETURNS uuid LANGUAGE plpgsql STABLE AS $fn$
                BEGIN
                  RETURN nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
                END;
                $fn$;
                `,
            );

            const report = await runHostedCompatPreflight({ projectDir: dir });
            expect(report.ok).toBe(false);
            expect(report.blockers.some((b) => b.code === "migration_retired_runtime_guc")).toBe(true);
            expect(report.discovered.autoRollbackEligible).toBe(true);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test("deploy --plan-only is classified as read-only and emits deterministic plan_sha256 without remote writes", async () => {
        expect(executionMode("deploy", "deploy", { plan_only: true })).toBe("read");
        expect(executionMode("deploy", "deploy", {})).toBe("write");

        const dir = await mkdtemp(join(tmpdir(), "supacloud-plan-only-"));
        try {
            await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
            await mkdir(join(dir, "supabase", "functions", "api"), { recursive: true });
            await mkdir(join(dir, "dist"), { recursive: true });
            await writeFile(join(dir, "dist", "index.html"), "<!doctype html><title>App</title>");
            await writeFile(
                join(dir, "supabase", "functions", "api", "index.ts"),
                "export default { fetch: () => new Response('ok') };",
            );
            await writeFile(
                join(dir, "supabase", "migrations", "20261228020000_expand.sql"),
                "CREATE TABLE public.notes (id uuid PRIMARY KEY); ALTER TABLE public.notes ENABLE ROW LEVEL SECURITY;",
            );
            await writeFile(
                join(dir, "supacloud.json"),
                JSON.stringify({
                    project_ref: "xigufaprodref0000001",
                    frontend: {
                        id: "web-prod",
                        root: ".",
                        outputDirectory: "dist",
                    },
                    backend: {
                        migrationsRoot: "supabase/migrations",
                        functionsRoot: "supabase/functions",
                        functions: [{ slug: "api", entrypoint: "supabase/functions/api/index.ts", verifyJwt: false }],
                        schedules: [{ name: "api-sweep", slug: "api", cron: "*/5 * * * *", method: "POST" }],
                    },
                }),
            );

            const seenRequests: string[] = [];
            const prevRelId = "1".repeat(64);
            const mockHttp = {
                async get(path: string): Promise<HttpResult<unknown>> {
                    seenRequests.push(`GET ${path}`);
                    if (path.endsWith("/database/migrations")) {
                        return { ok: true, status: 200, data: [] };
                    }
                    if (path.endsWith("/function-releases")) {
                        return {
                            ok: true,
                            status: 200,
                            data: {
                                project_ref: "xigufaprodref0000001",
                                active_release_id: "11111111-1111-4111-8111-111111111111",
                                functions: [{ slug: "api", version: "1" }],
                            },
                        };
                    }
                    if (path.endsWith("/scheduled-functions")) {
                        return { ok: true, status: 200, data: { schedules: [] } };
                    }
                    if (path.endsWith("/active-release")) {
                        return { ok: true, status: 200, data: { active_release_id: prevRelId } };
                    }
                    if (path.includes(`/releases/${prevRelId}`)) {
                        return { ok: true, status: 200, data: { release: { tree_sha256: "2".repeat(64) } } };
                    }
                    return { ok: false, status: 404, data: {} };
                },
                async post(): Promise<HttpResult<unknown>> {
                    throw new Error("Unexpected POST during --plan-only");
                },
            } as unknown as HttpTransport;

            const { server, callTool } = createTestToolServer();
            registerDeployTools(server, mockHttp, {
                projectRef: "xigufaprodref0000001",
                cwd: dir,
                environment: "production",
            });

            const res = await callTool("deploy", { plan_only: true, format: "json" });
            expect(res.isError).toBe(false);
            const parsed = JSON.parse(res.content[0]!.text) as {
                ok: boolean;
                plan_sha256: string;
                plan: { auto_rollback_eligible: boolean; schedules: { create: string[] } };
            };
            expect(parsed.ok).toBe(true);
            expect(parsed.plan_sha256).toMatch(/^[0-9a-f]{64}$/);
            expect(parsed.plan.auto_rollback_eligible).toBe(true);
            expect(parsed.plan.schedules.create).toEqual(["api"]);
            expect(seenRequests.every((r) => r.startsWith("GET "))).toBe(true);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test("zero-downtime deploy blocks destructive DDL without --allow-destructive and auto-rolls back functions pointer on canary 503", async () => {
        const dir = await mkdtemp(join(tmpdir(), "supacloud-canary-rollback-"));
        try {
            await mkdir(join(dir, "supabase", "migrations"), { recursive: true });
            await mkdir(join(dir, "supabase", "functions", "api"), { recursive: true });
            await writeFile(
                join(dir, "supabase", "functions", "api", "index.ts"),
                "export default { fetch: () => new Response('ok') };",
            );
            const migFile = join(dir, "supabase", "migrations", "20261228030000_change.sql");
            await writeFile(migFile, "ALTER TABLE public.orders DROP COLUMN legacy_note;");
            await writeFile(
                join(dir, "supacloud.json"),
                JSON.stringify({
                    project_ref: "xigufaprodref0000001",
                    backend: {
                        migrationsRoot: "supabase/migrations",
                        functionsRoot: "supabase/functions",
                        functions: [{ slug: "api", entrypoint: "supabase/functions/api/index.ts", verifyJwt: false }],
                    },
                }),
            );

            let activeFnReleaseId = "11111111-1111-4111-8111-111111111111";
            let activeFnVersion = "4";
            const functionReleaseMutations: unknown[] = [];

            const mockHttp = {
                async get(path: string): Promise<HttpResult<unknown>> {
                    if (path.endsWith("/database/migrations")) {
                        return { ok: true, status: 200, data: [] };
                    }
                    if (path.endsWith("/endpoint/projection")) {
                        return {
                            ok: true,
                            status: 200,
                            data: { endpoints: { api: { origin: "https://api.ai.xigu.team" } } },
                        };
                    }
                    if (path.endsWith("/api-keys")) {
                        return {
                            ok: true,
                            status: 200,
                            data: [
                                {
                                    name: "publishable",
                                    api_key: "sb_publishable_demo_opaque_key",
                                    type: "publishable",
                                },
                            ],
                        };
                    }
                    if (path.endsWith("/function-releases")) {
                        return {
                            ok: true,
                            status: 200,
                            data: {
                                project_ref: "xigufaprodref0000001",
                                active_release_id: activeFnReleaseId,
                                functions: [{ slug: "api", version: activeFnVersion }],
                            },
                        };
                    }
                    return { ok: false, status: 404, data: {} };
                },
                async postReleaseMutation(path: string, body?: unknown): Promise<HttpResult<unknown>> {
                    if (path.endsWith("/function-releases")) {
                        functionReleaseMutations.push(body);
                        const rec = body as { mutation_id: string; functions: Array<{ version: string }> };
                        activeFnReleaseId = rec.mutation_id;
                        activeFnVersion = rec.functions[0]?.version ?? activeFnVersion;
                        return { ok: true, status: 200, data: { active_release_id: activeFnReleaseId } };
                    }
                    return { ok: false, status: 404, data: {} };
                },
            } as unknown as HttpTransport;

            // 1. Destructive DDL is blocked before any remote mutation when allowDestructive=false
            await expect(
                executeProjectZeroDowntimeSaga({
                    http: mockHttp,
                    projectRef: "xigufaprodref0000001",
                    projectDir: dir,
                    planOnly: false,
                    backendOnly: true,
                    skipBuild: true,
                    allowDestructive: false,
                    allowRemove: false,
                    skipSmoke: false,
                    json: true,
                }),
            ).rejects.toThrow(/DESTRUCTIVE_ALTER_DROP_COLUMN/);

            // 2. Replace with Expand-safe migration, simulate function upgrade v4 -> v5, then canary 503 -> automatic rollback to v4!
            await writeFile(
                migFile,
                "CREATE TABLE public.orders (id uuid PRIMARY KEY); ALTER TABLE public.orders ENABLE ROW LEVEL SECURITY;",
            );
            const observedCanaryHeaders: Array<string | null> = [];
            const res = await executeProjectZeroDowntimeSaga({
                http: mockHttp,
                projectRef: "xigufaprodref0000001",
                projectDir: dir,
                planOnly: false,
                backendOnly: true,
                skipBuild: true,
                allowDestructive: false,
                allowRemove: false,
                apiSmokePath: "/functions/v1/api/health",
                skipSmoke: false,
                json: true,
                pushMigrations: async () => ({ content: [{ type: "text", text: "applied 1 expand migration" }] }),
                deployFunction: async () => {
                    activeFnReleaseId = "22222222-2222-4222-8222-222222222222";
                    activeFnVersion = "5";
                    return { content: [{ type: "text", text: "activated v5" }] };
                },
                fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
                    const hdrs = new Headers(init?.headers);
                    observedCanaryHeaders.push(hdrs.get("apikey"));
                    return new Response("upstream boot crash", { status: 503 });
                }) as typeof fetch,
            });

            expect(res.isError).toBe(true);
            // Verify opaque publishable key was used for post-deploy canary even without legacy HS256 anon_key!
            expect(observedCanaryHeaders[0]).toBe("sb_publishable_demo_opaque_key");

            const receipt = JSON.parse(res.content[0]!.text) as {
                ok: boolean;
                phase: string;
                rolled_back: boolean;
                rollback: {
                    triggered: boolean;
                    eligible: boolean;
                    functions_rolled_back: boolean;
                    target_function_release_id: string;
                };
            };
            expect(receipt.ok).toBe(false);
            expect(receipt.phase).toBe("rolled_back");
            expect(receipt.rolled_back).toBe(true);
            expect(receipt.rollback.functions_rolled_back).toBe(true);
            expect(receipt.rollback.target_function_release_id).toBe("11111111-1111-4111-8111-111111111111");
            // Active version was restored back to v4!
            expect(activeFnVersion).toBe("4");
            expect(functionReleaseMutations).toHaveLength(1);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });
});
